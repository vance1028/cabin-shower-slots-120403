#!/usr/bin/env node
// 车间演练编排器：
//  1. 启动真实 Node 仿真服务（HTTP + TCP 行接入，端口临时分配）；
//  2. 启动 device-sim 交互端作为“计量/设备控制器”，经真实 TCP 发送分片/半行/重播；
//  3. 每个服务员/清洁动作都以独立 CLI 子进程经 HTTP 实际参与；
//  4. 按 scenarios/workshop.mjs 的虚拟时间轴推进，逐项核验关键事实；
//  5. 输出中文演练记录并写 reports/drill-report.json，任一核验失败则退出码 1。
//
// 用法：node bin/drill.mjs [--report path]

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createClient } from '../src/client.mjs';
import { recordKey } from '../src/metering.mjs';
import { beats, SEED_PATH, TITLE, plantReportAt } from '../scenarios/workshop.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_PATH = process.env.DRILL_REPORT_PATH
  ?? (process.argv.includes('--report') ? process.argv[process.argv.indexOf('--report') + 1] : join(ROOT, 'reports', 'drill-report.json'));
const NODE = process.execPath;
const startedAt = Date.now();
const transcript = [];
const checks = [];
const opLog = [];
let failures = 0;

function say(line = '') {
  process.stdout.write(line + '\n');
  transcript.push(line);
}
function check(name, cond, detail = '') {
  checks.push({ name, ok: !!cond, detail: String(detail) });
  if (!cond) { failures++; say(`  ✗ 核验失败：${name} — ${detail}`); }
  else say(`  ✓ ${name}${detail ? `（${detail}）` : ''}`);
}

// ---------- 服务进程 ----------
function startServer() {
  const child = spawn(NODE, [join(ROOT, 'src', 'server.mjs'), '--port', '0', '--tcp-port', '0', '--seed', SEED_PATH], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buf = '';
  let ready = null;
  child.stdout.on('data', (d) => {
    buf += d.toString();
    const idx = buf.indexOf('\n');
    if (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      if (line.startsWith('READY ')) ready = JSON.parse(line.slice(6));
    }
  });
  child.stderr.on('data', (d) => { if (process.env.DRILL_VERBOSE) process.stderr.write(`[server] ${d}`); });
  return {
    child,
    ready: () => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('server READY 超时')), 15000);
      const iv = setInterval(() => { if (ready) { clearTimeout(t); clearInterval(iv); resolve(ready); } }, 50);
      child.on('exit', (code) => { clearTimeout(t); clearInterval(iv); reject(new Error(`server 提前退出 code=${code}`)); });
    }),
  };
}

// ---------- 设备 TCP 通道（device-sim 交互子进程） ----------
class DeviceChannel {
  constructor(tcpPort) {
    this.child = spawn(NODE, [join(ROOT, 'bin', 'device-sim.mjs'), 'interactive', '--tcp-port', String(tcpPort)], {
      cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.waiters = new Map();
    this.stderrBuf = '';
    this.ready = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
      setTimeout(() => reject(new Error('device-sim ready 超时')), 10000);
    });
    let buf = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === 'ready') this._readyResolve?.();
        if (msg.type === 'server' && msg.data?.key && this.waiters.has(msg.data.key)) {
          const w = this.waiters.get(msg.data.key);
          this.waiters.delete(msg.data.key);
          clearTimeout(w.timer);
          w.resolve(msg.data);
        }
      }
    });
    this.child.stderr.on('data', (d) => { this.stderrBuf += d.toString(); });
    this.child.on('exit', (code) => { if (code !== 0) this._readyReject?.(new Error(`device-sim 退出 code=${code}: ${this.stderrBuf.slice(-500)}`)); });
  }
  send(cmd) {
    return new Promise((resolve, reject) => {
      this.child.stdin.write(JSON.stringify(cmd) + '\n', (e) => (e ? reject(e) : resolve()));
    });
  }
  waitAck(key, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(key);
        reject(new Error(`等待设备回执超时：${key}`));
      }, timeoutMs);
      this.waiters.set(key, { resolve, reject, timer });
    });
  }
  async emit(record, splitAt) {
    const key = recordKey(record);
    const ackP = this.waitAck(key);
    await this.send({ op: 'emit', record, splitAt });
    return ackP;
  }
  async replay(key) {
    const ackP = this.waitAck(key);
    await this.send({ op: 'replay', key });
    return ackP;
  }
  async close() {
    try { await this.send({ op: 'close' }); } catch {}
    await once(this.child, 'exit').catch(() => {});
  }
}

// ---------- 角色 CLI 子进程 ----------
function runRole(bin, args) {
  return new Promise((resolve) => {
    const child = spawn(NODE, [join(ROOT, 'bin', bin), ...args, '--json'], {
      cwd: ROOT,
      env: { ...process.env, CABIN_HTTP_BASE: BASE },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out); } catch { /* 非 JSON */ }
      resolve({ code, json, out, err });
    });
  });
}

let BASE;

function summarizeDesk(args, r) {
  const cmd = args[0];
  if (cmd === 'resources' && r.json?.tank) {
    const t = r.json.tank, h = r.json.hot;
    return `资源：台架实报总水 ${t.controllerActualMl}mL（计量累计 ${t.meterMeasuredTotalMl}，未覆盖差额 ${t.meterReconciliationGapMl}）；热水实报 ${h.actualMl}mL@${h.anchorAt}s 速率 ${h.rateMlPerSec}mL/s`;
  }
  if (cmd === 'booking' && r.json?.booking) {
    const b = r.json.booking, u = r.json.usage ?? b.usage;
    return `预约 ${b.id}=${b.state} 排程=${b.assignment ? `${b.assignment.suite}[${b.assignment.start},${b.assignment.end}]` : '-'} 用水确认 ${u?.confirmedMl}+归属 ${u?.attributedMl}mL`;
  }
  if (cmd === 'reassign' && r.json?.assessment) {
    const a = r.json.assessment;
    const bad = a.checks.filter((c) => !c.ok).map((c) => c.key).join(',') || '无';
    return `改派评估 →${args[args.indexOf('--to') + 1]} [${args.includes('--start') ? args[args.indexOf('--start') + 1] : '?'},${args.includes('--end') ? args[args.indexOf('--end') + 1] : '?'}]：${a.feasible ? '可行' : '不可行'}（未过项 ${bad}）；水末余额 ${a.water.endBalanceMl}mL，候选开始热水 ${a.hot.hotAtCandidateStartMl}mL`;
  }
  if (cmd === 'plan' && r.json?.assessment) {
    const a = r.json.assessment;
    const bad = a.checks.filter((c) => !c.ok).map((c) => `${c.key}(${c.detail.slice(0, 40)})`).join('；') || '无';
    return `规划 ${args[1]}→${args[args.indexOf('--suite') + 1]}：${a.feasible ? '可行' : '不可行'}（${bad}）`;
  }
  if (cmd === 'accept' && r.json?.booking) return `受理成功 ${r.json.booking.id}→${r.json.booking.assignment.suite}`;
  if (cmd === 'accept-bulk') return `批量受理结果 code=${r.code} ${r.json?.error ?? 'ok'}`;
  if (cmd === 'suspend' && r.json?.suite) return `停用 ${r.json.suite.id}@${r.json.suite.suspendedAt}`;
  if (cmd === 'resume' && r.json?.suite) return `恢复 ${r.json.suite.id}`;
  if (cmd === 'reprepare' && r.json?.suite) return `重新准备登记 ${r.json.suite.id}@${r.json.suite.reprep?.at}`;
  if (cmd === 'expire' && r.json?.booking) return `过期处理 ${r.json.booking.id}=${r.json.booking.state}`;
  if (cmd === 'book' && r.json?.booking) return `新预约 ${r.json.booking.id} 已登记`;
  if (cmd === 'start' || cmd === 'end') return `${cmd} ${args[1]} code=${r.code}`;
  if (cmd === 'plant-on') return '加热指令已发（仅意图）';
  return `${cmd} code=${r.code}`;
}

function summarizeClean(args, r) {
  const cmd = args[0], id = args[1];
  if (cmd === 'verify' && r.json?.cleaning?.status === 'completed') return `核验通过 ${id}（${r.json.cleaning.verify.by}/${r.json.cleaning.verify.shift}）`;
  if (cmd === 'begin' && r.json?.cleaning) return `工单 ${id} 建立于 ${r.json.cleaning.suite}（${r.json.cleaning.cleanerId}/${r.json.cleaning.cleanShift}）`;
  if (cmd === 'receipt') return `回执 ${id}`;
  return `${cmd} ${id} code=${r.code} ${r.json?.error ?? ''}`;
}

async function main() {
  say('='.repeat(78));
  say(TITLE);
  say('='.repeat(78));

  const server = startServer();
  const ready = await server.ready();
  BASE = ready.http;
  const client = createClient(BASE);
  say(`[编排] 仿真服务已启动 ${BASE}；TCP 设备口 ${ready.tcpPort}`);

  const device = new DeviceChannel(ready.tcpPort);
  await device.ready;
  say('[编排] 计量/设备控制器（device-sim）已经 TCP 接入');

  try {
    for (const beat of beats) {
      await client.post('/api/sim/tick', { at: beat.at });
      say('');
      say(`── t=${String(beat.at).padStart(3)}s  ${beat.title}`);
      for (const op of beat.ops) {
        if (op.plant) {
          const p = plantReportAt(beat.at);
          const ack = await device.emit(p);
          opLog.push({ beat: beat.id, at: beat.at, op: 'plant', key: ack.key, ack });
          say(`  [热水控制器] 实报热水 ${p.hotMl}mL / 回温 ${p.rateMlPerSec}mL·s⁻¹ / 总余量 ${p.tankMl}mL（回执 ${ack.ok ? 'ok' : 'error'}）`);
        } else if (op.emit) {
          const key = recordKey(op.emit);
          const ack = await device.emit(op.emit, op.splitAt);
          opLog.push({ beat: beat.id, op: 'emit', key, ack, record: op.emit });
          const extra = ack.duplicate ? ' 重播去重' : ack.wrap ? ` 回绕解差 ${ack.volumeMl}mL` : ack.baseline ? ' boot基线登记' : '';
          say(`  [计量/门磁] → ${key}${op.splitAt ? `（半行@${op.splitAt}）` : ''} 回执 ${ack.ok ? 'ok' : 'ERR'}${ack.volumeMl ? ` ${ack.volumeMl}mL` : ''}${extra}${ack.error ? ` ${ack.error}:${ack.message}` : ''}`);
          if (!ack.ok) throw new Error(`设备回执错误 ${key}: ${ack.error} ${ack.message}`);
        } else if (op.replay) {
          const ack = await device.replay(op.replay);
          opLog.push({ beat: beat.id, op: 'replay', key: op.replay, ack });
          say(`  [split终端] 重播留存事实 ${op.replay} → ${ack.duplicate ? '服务端幂等去重，未重复计账' : '已受理'}（ok=${ack.ok}）`);
        } else if (op.desk) {
          const r = await runRole('desk.mjs', op.desk);
          opLog.push({ beat: beat.id, op: 'desk', args: op.desk, code: r.code, json: r.json, err: r.err });
          if (op.fail) {
            const got = r.json?.error;
            check(`预期拒绝 ${op.desk.slice(0, 2).join(' ')} → ${op.fail}`, r.code !== 0 && got === op.fail, `实际 code=${r.code} error=${got ?? r.err.slice(0, 120)}`);
          } else if (op.expectInfeasible) {
            const feas = r.json?.assessment?.feasible;
            check(`评估预期不可行 ${op.desk[1]}→${op.desk[op.desk.indexOf('--suite') + 1]}`, feas === false, `feasible=${feas}`);
          } else if (r.code !== 0) {
            throw new Error(`服务员命令失败：desk ${op.desk.join(' ')}\n${r.err}\n${r.out}`);
          }
          say(`  [服务员] ${summarizeDesk(op.desk, r)}`);
        } else if (op.clean) {
          const r = await runRole('clean-terminal.mjs', op.clean);
          opLog.push({ beat: beat.id, op: 'clean', args: op.clean, code: r.code, json: r.json, err: r.err });
          if (op.fail) {
            const got = r.json?.error;
            check(`清洁核验预期被拒 ${op.clean[1]} → ${op.fail}`, r.code !== 0 && got === op.fail, `实际 code=${r.code} error=${got ?? r.err.slice(0, 160)}`);
          } else if (r.code !== 0) {
            throw new Error(`清洁终端命令失败：clean ${op.clean.join(' ')}\n${r.err}\n${r.out}`);
          }
          say(`  [清洁终端] ${summarizeClean(op.clean, r)}`);
        }
      }
    }

    // ---------------- 全局核验 ----------------
    say('');
    say('='.repeat(78));
    say('关键事实核验');
    say('='.repeat(78));

    const state = await client.get('/api/state');
    const allEvents = (await client.get('/api/events?since=0')).events;
    const B = Object.fromEntries(state.bookings.map((b) => [b.id, b]));
    const C = Object.fromEntries(state.cleanings.map((c) => [c.id, c]));
    const S = Object.fromEntries(state.suites.map((s) => [s.id, s]));
    const M = Object.fromEntries(state.measurements.map((m) => [m.key, m]));
    const L = Object.fromEntries(state.ledger.map((l) => [l.proof, l]));
    const hasEvent = (kind, pred = () => true) => allEvents.some((e) => e.kind === kind && pred(e));

    // 1. 批量竞争受理被原子拒绝
    const bulk = opLog.find((o) => o.op === 'desk' && o.args[0] === 'accept-bulk');
    const bulkWaterFail = bulk?.json?.details?.assessment?.checks?.find((c) => c.key === 'shared-water' && !c.ok);
    check('t1 凭加热指令批量受理竞争组被拒绝（BULK_INFEASIBLE）', bulk?.json?.error === 'BULK_INFEASIBLE', bulk?.json?.error);
    check('t2 批量拒绝原因包含共享水量时间线不足', !!bulkWaterFail, bulkWaterFail?.detail?.slice(0, 120));
    check('t3 批量失败未污染状态：S50/S51/S52 最终均走完真实流程',
      ['S50', 'S51', 'S52'].every((id) => B[id]?.state === 'ended'),
      ['S50', 'S51', 'S52'].map((id) => `${id}=${B[id]?.state}`).join('，'));

    // 2. 过期处理
    check('t4 S55 无门禁无开水过期后取消', B.S55?.state === 'cancelled' && B.S55.cancelReason === 'expired-no-evidence', B.S55?.state);

    // 3. 旧机型回绕 + 晚到归属
    const late = M['cnt:m1:p4:14'];
    check('t5 回绕解差：65480→26 得 82 脉冲=820mL（不是负差值）',
      late?.pulses === 82 && late?.volumeMl === 820 && late.wrap === true,
      `pulses=${late?.pulses} volume=${late?.volumeMl} wrap=${late?.wrap}`);
    check('t6 晚到累计量按测量区间归属 S50（跨边界标记），而非到达时正在冲洗的 CL4',
      late?.attribution?.proof === 'S50' && late.attribution.status === 'attributed-straddled',
      JSON.stringify(late?.attribution));
    check('t7 S50 用水账=确认100 + 单窗口归属820 = 920mL',
      B.S50?.usage?.confirmedMl === 100 && B.S50.usage.attributedMl === 820 && B.S50.usage.measuredTotalMl === 920,
      JSON.stringify(B.S50?.usage));
    check('t8 CL4 冲洗账只含 p5 差值确认的 800mL，未被晚到 820 污染',
      L.CL4?.confirmedMl === 800 && L.CL4?.attributedMl === 0,
      `confirmed=${L.CL4?.confirmedMl} attributed=${L.CL4?.attributedMl}`);
    check('t9 跨 boot 不作差：p5 首条登记 baseline 事件且无 M 记录',
      hasEvent('meter-boot-baseline', (e) => e.boot === 'p5') && !M['cnt:m1:p5:1'], 'p5 baseline 已登记');

    // 4. 清洁核验四条件
    for (const [id, cleaner, shift, verifier, vshift, rinse] of [
      ['CL5', 'C4', 'D1', 'V8', 'D2', 690],
      ['CL4', 'C3', 'D1', 'V7', 'D2', 800],
      ['CL6', 'C5', 'D1', 'V8', 'D2', 650],
      ['CL7', 'C3', 'D2', 'V7', 'D3', 800],
    ]) {
      const c = C[id];
      check(`t10 清洁 ${id} 完成：空置+冲洗${rinse}mL+回执+独立班次 ${verifier}/${vshift}`,
        c?.status === 'completed' && c.receipt && c.verify?.by === verifier && c.verify?.shift === vshift
        && c.cleanerId === cleaner && c.cleanShift === shift && L[id]?.confirmedMl === rinse
        && c.verify.checklist.every((x) => x.ok),
        c ? `status=${c.status} rinse=${L[id]?.confirmedMl} verify=${c.verify?.by}/${c.verify?.shift} checklist=${c.verify?.checklist?.map((x) => `${x.key}:${x.ok}`).join(',')}` : 'missing');
    }
    const cl5fail = opLog.find((o) => o.beat === 'b240' && o.op === 'clean' && o.args[1] === 'CL5' && o.code !== 0);
    check('t11 CL5 在空置时长不足时核验被拒（CLEANING_NOT_READY）', !!cl5fail && cl5fail.json.error === 'CLEANING_NOT_READY', cl5fail?.json?.error);

    // 5. 停用/恢复
    check('t12 A 故障后值班员停用、重新准备、清洁确认后恢复的事件链完整',
      hasEvent('suite-suspended', (e) => e.suite === 'A' && e.at === 284)
      && hasEvent('suite-reprep', (e) => e.suite === 'A' && e.at === 335)
      && hasEvent('suite-resumed', (e) => e.suite === 'A' && e.at === 335),
      'suspend@284 / reprep@335 / resume@335');
    check('t13 b30 对停用中 A 受理 S53 被拒',
      opLog.some((o) => o.beat === 'b300' && o.op === 'desk' && o.fail === undefined && o.json?.error === 'ACCEPT_INFEASIBLE'),
      'ACCEPT_INFEASIBLE');
    check('t14 终态 A 经 CL7 确认后 available；B 在 S53 结束后诚实转为 dirty（等待下一单换客清洁）',
      S.A?.status === 'available' && S.B?.status === 'dirty', `A=${S.A?.status} B=${S.B?.status}`);
    const nextAssess = await client.post('/api/assess', {
      terms: { id: 'S54', guest: '下一位旅客', suites: ['B', 'A'], window: [560, 660], minimumMl: 2000, hotMinimumMl: 1200, moveWithin: [565, 620] },
      suite: 'B', start: 560, end: 600, at: 545,
    });
    check('t14b 终态后新旅客 S54 立即排 B 会被“先清洁（冲洗+空置+独立核验）”窗口拦截',
      nextAssess.feasible === false && !!nextAssess.checks.find((c) => c.key === 'cleaning-before-use' && !c.ok),
      nextAssess.checks.find((c) => c.key === 'cleaning-before-use')?.detail?.slice(0, 120));

    // 6. 新机型凭据分段与重播
    check('t15 S51 三段签名凭据合计 3300mL', B.S51?.usage?.confirmedMl === 3300, `confirmed=${B.S51?.usage?.confirmedMl}`);
    check('t16 S53 两段签名凭据合计 1750mL 且改派 B 后完成',
      B.S53?.state === 'ended' && B.S53.assignment.suite === 'B' && B.S53.usage.confirmedMl === 1750,
      `${B.S53?.state} ${B.S53?.assignment?.suite} ${B.S53?.usage?.confirmedMl}`);
    check('t17 split 留存事实重播被幂等去重（seq41 与 seq43 各一次）',
      hasEvent('device-replay-duplicate', (e) => e.key === 'seg:m2:t2:41')
      && hasEvent('device-replay-duplicate', (e) => e.key === 'seg:m2:t2:43'),
      allEvents.filter((e) => e.kind === 'device-replay-duplicate').map((e) => e.key).join(','));
    check('t18 设备故障事件覆盖清洁冲洗(meter-reboot)与旅客使用(link-interruption)',
      hasEvent('device-event', (e) => e.type === 'meter-reboot' && e.suite === 'A')
      && allEvents.filter((e) => e.kind === 'device-event' && e.type === 'split-link-interruption').length === 2,
      'meter-reboot@A245；split-link-interruption@B332+B520');

    // 7. 改派可行性查询的诚实结论（b412 快照）
    const reB = opLog.find((o) => o.beat === 'b412' && o.op === 'desk' && o.args.includes('--to') && o.args[o.args.indexOf('--to') + 1] === 'B' && o.args.includes('--dry-run'));
    const reA = opLog.find((o) => o.beat === 'b412' && o.op === 'desk' && o.args.includes('--to') && o.args[o.args.indexOf('--to') + 1] === 'A' && o.args.includes('--dry-run'));
    check('t19 b412 查询：S53 改派 B[500,540] 可行且水末余额 840mL',
      reB?.json?.assessment?.feasible === true && reB.json.assessment.water.endBalanceMl === 840,
      `feasible=${reB?.json?.assessment?.feasible} end=${reB?.json?.assessment?.water?.endBalanceMl}`);
    check('t20 b412 查询：S53 排 A 必须先做 CL7，冲洗挤占后水末余额仅 40mL（仍可行但余量薄）',
      reA?.json?.assessment?.feasible === true && reA.json.assessment.water.endBalanceMl === 40
      && reA.json.assessment.checks.find((c) => c.key === 'cleaning-before-use')?.ok === true,
      `feasible=${reA?.json?.assessment?.feasible} end=${reA?.json?.assessment?.water?.endBalanceMl}`);
    const planB52 = opLog.find((o) => o.beat === 'b336' && o.op === 'desk' && o.args[1] === 'S52' && o.args.includes('--suite') && o.args[o.args.indexOf('--suite') + 1] === 'B');
    const planBlock = planB52?.json?.assessment?.checks?.find((c) => !c.ok && (c.key === 'room-calendar' || c.key === 'cleaning-before-use'));
    check('t21 b336：S52 改派 B 被 S51 在服/换客清洁窗口挡住，故移动到恢复后的 A',
      planB52?.json?.assessment?.feasible === false && !!planBlock,
      planBlock?.detail?.slice(0, 140) ?? `feasible=${planB52?.json?.assessment?.feasible}`);

    // 8. 诚实剩余资源对账
    const res = state.resources;
    check('t22 终态台架实报总余量 890mL（控制器视角）', res.tank.controllerActualMl === 890, `actual=${res.tank.controllerActualMl}`);
    check('t23 计量累计 11110mL，与台架消耗 11210 的 100mL 差额正是旧 boot 覆盖缺口，未按 0 处理',
      res.tank.meterMeasuredTotalMl === 11110 && res.tank.controllerDepletionMl === 11210 && res.tank.meterReconciliationGapMl === 100,
      `meter=${res.tank.meterMeasuredTotalMl} depletion=${res.tank.controllerDepletionMl} gap=${res.tank.meterReconciliationGapMl}`);
    check('t24 热水控制器终态实报 3609mL、回温速率 3mL/s（曲线末段）',
      res.hot.actualMl === 3609 && res.hot.rateMlPerSec === 3, `hot=${res.hot.actualMl} rate=${res.hot.rateMlPerSec}`);
    check('t25 全部四个主预约终态 ended 且清洁工单 4 张 completed',
      ['S50', 'S51', 'S52', 'S53'].every((id) => B[id]?.state === 'ended') && Object.values(C).filter((c) => c.status === 'completed').length === 4,
      `bookings=${['S50', 'S51', 'S52', 'S53'].map((id) => B[id]?.state).join(',')} cleanings=${Object.values(C).map((c) => `${c.id}:${c.status}`).join(',')}`);

    // 9. 事件链可追溯
    check('t26 事件日志包含完整关键链（受理/启动/结束/归属/核验/停用恢复）',
      hasEvent('booking-accepted') && hasEvent('booking-started') && hasEvent('booking-ended')
      && hasEvent('cleaning-completed') && hasEvent('meter-attributed') && hasEvent('meter-ambiguous') === false,
      `events=${allEvents.length}`);

    const report = {
      title: TITLE,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      ok: failures === 0,
      checks,
      finalResources: state.resources,
      finalBookings: Object.values(state.bookings).map((b) => ({ id: b.id, state: b.state, assignment: b.assignment, usage: b.usage })),
      finalCleanings: Object.values(state.cleanings).map((c) => ({ id: c.id, suite: c.suite, status: c.status, cleaner: `${c.cleanerId}/${c.cleanShift}`, verify: c.verify ? `${c.verify.by}/${c.verify.shift}` : null })),
      transcript,
      opCount: opLog.length,
      opLog: opLog.map((o) => ({ ...o, record: undefined, json: o.json ? JSON.parse(JSON.stringify(o.json)) : undefined })),
    };
    mkdirSync(dirname(REPORT_PATH), { recursive: true });
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

    say('');
    say('='.repeat(78));
    say(`核验结果：${checks.filter((c) => c.ok).length}/${checks.length} 通过；报告已写入 ${REPORT_PATH}`);
    if (failures === 0) say('演练结论：新旧计量回报差异、共享资源诚实记账、故障停用/恢复与改派决策均按预期成立。');
    else say(`存在 ${failures} 项失败，请查看 reports/drill-report.json`);
    say('='.repeat(78));

    await device.close();
    await server.child.kill('SIGTERM');
    setTimeout(() => process.exit(failures === 0 ? 0 : 1), 300);
  } catch (e) {
    say(`\n[编排异常] ${e.stack ?? e.message}`);
    writeFileSync(REPORT_PATH, JSON.stringify({ title: TITLE, ok: false, fatal: String(e.stack ?? e), checks, transcript }, null, 2));
    try { await device.close(); } catch {}
    server.child.kill('SIGKILL');
    setTimeout(() => process.exit(2), 200);
  }
}

main();
