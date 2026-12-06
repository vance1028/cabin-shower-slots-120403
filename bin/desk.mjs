#!/usr/bin/env node
// 服务员/客舱服务台终端：通过 HTTP 参与仿真。
// 用法：
//   node bin/desk.mjs state|resources|suites|bookings|events [--json]
//   node bin/desk.mjs booking <id> [--json]
//   node bin/desk.mjs plan <id> [--suite A] [--start T] [--end T] [--at T] [--json]
//   node bin/desk.mjs book --id S53 --guest 周女士 --window 420,580 --suites A,B \
//        --min 2600 --hot 1500 --move 425,520 [--at T]
//   node bin/desk.mjs accept <id> --suite A [--start T] [--end T] [--at T] [--dry-run]
//   node bin/desk.mjs accept-bulk S50,S51,S52 [--at T]
//   node bin/desk.mjs start <id> [--at T] [--operator 林]
//   node bin/desk.mjs end <id> [--at T] [--operator 林]
//   node bin/desk.mjs expire <id> [--at T]
//   node bin/desk.mjs move <id> --start T [--end T] [--suite B] [--at T] [--dry-run]
//   node bin/desk.mjs reassign <id> --to B [--start T] [--end T] [--at T] [--dry-run]
//   node bin/desk.mjs suspend A --reason ... [--at T]
//   node bin/desk.mjs reprepare A --note ... [--at T]
//   node bin/desk.mjs resume A [--at T]
//   node bin/desk.mjs plant-on|plant-off [--at T]
//   node bin/desk.mjs tick <t>
// 不带参数进入简易 REPL（输入命令行）。

import readline from 'node:readline';
import { createClient, parseArgs, num, pair, emitJson, fail, baseFromEnv } from '../src/client.mjs';

const jsonMode = process.argv.includes('--json');
const api = createClient(baseFromEnv());

const STATE_LABEL = {
  requested: '待受理', accepted: '已受理', active: '服务中', ended: '已结束', cancelled: '已取消',
  available: '可受理', 'in-use': '使用中', cleaning: '清洁中', dirty: '待清洁', suspended: '临时停用',
  activeClean: '清洁中', receipted: '已回执', completed: '清洁完成',
};
const lab = (s) => STATE_LABEL[s] ?? s;

function fmtResources(r) {
  const lines = [];
  lines.push(`虚拟时钟 ${r.asOf}s  加热指令=${r.heatOn ? '已发' : '未发'}${r.heatCommandAt != null ? `@${r.heatCommandAt}s` : ''}`);
  lines.push('【共享水量】');
  lines.push(`  台架控制器实报总余量 ${r.tank.controllerActualMl} mL（锚点 ${r.tank.anchorAt}s，初始 ${r.tank.initialMl}）`);
  lines.push(`  台架累计消耗 ${r.tank.controllerDepletionMl} mL；计量累计实测 ${r.tank.meterMeasuredTotalMl} mL`);
  lines.push(`  台架-计量未覆盖差额 ${r.tank.meterReconciliationGapMl} mL（旧模块回绕/重启/晚到缺口，不得记 0）`);
  lines.push(`  锚点后计量 ${r.tank.measuredAfterAnchorMl} mL → 估算剩余 ${r.tank.estimatedRemainingMl} mL`);
  lines.push(`  各套间计量：${Object.entries(r.bySuiteMeteredMl).map(([k, v]) => `${k}=${v}mL`).join('，') || '无'}`);
  if (r.unattributedMl) lines.push(`  未归属计量 ${r.unattributedMl} mL（已计入总消耗，但不能派给某个预约）`);
  if (r.unresolvedByProof.length) {
    lines.push('  各凭据未确认范围：');
    for (const u of r.unresolvedByProof) lines.push(`    - ${u.proof}: 待分配上限 ${u.pendingMl} mL（${u.items.length} 段）`);
  }
  lines.push('【热水】');
  lines.push(`  控制器实报可用热水 ${r.hot.actualMl} mL@${r.hot.anchorAt}s，回温速率 ${r.hot.rateMlPerSec} mL/s；当前曲线投影 ${r.hot.projectedNowMl} mL`);
  lines.push(`  曲线：${r.hot.curve.map((c) => `${c.start}-${c.finish}s@${c.mlPerSec}mL/s`).join('，') || '无'}`);
  return lines.join('\n');
}

function fmtBooking(b, detail) {
  const u = b.usage ?? detail?.usage;
  const a = b.assignment;
  const lines = [];
  lines.push(`预约 ${b.id}${b.guest ? `（${b.guest}）` : ''} 状态=${lab(b.state)}`);
  lines.push(`  约定时段 [${b.window[0]}, ${b.window[1]}]s；可接受套间 ${b.suites.join('/')}；保障总水 ${b.minimumMl}mL / 热水 ${b.hotMinimumMl}mL`);
  if (b.moveWithin) lines.push(`  可改动窗口 [${b.moveWithin[0]}, ${b.moveWithin[1]}]s`);
  if (a) lines.push(`  已排程：套间 ${a.suite} [${a.start}, ${a.end}]s（受理@${b.acceptedAt}）`);
  lines.push(`  门禁证据：${b.evidence.doorAt != null ? `占用@${b.evidence.doorAt}` : '无'}${b.evidence.doorEmptyAt != null ? `，空置@${b.evidence.doorEmptyAt}` : ''}；实际开水证据：${b.evidence.water ? '有' : '无'}`);
  if (u) {
    lines.push(`  用水账：凭据/区间确认 ${u.confirmedMl}mL，单窗口归属 ${u.attributedMl}mL，合计 ${u.measuredTotalMl}mL`);
    if (u.pendingRange?.length) lines.push(`  未确认消耗范围：${u.pendingRange.map((p) => `${p.volumeMl}mL(${p.reason})`).join('；')}`);
    if (u.coverageGaps?.length) lines.push(`  计量覆盖缺口：${u.coverageGaps.map((g) => `[${g.from},${g.to}]=${g.sec}s`).join('，')}`);
  }
  if (detail?.assessment) lines.push(fmtAssessment(detail.assessment));
  return lines.join('\n');
}

function fmtAssessment(a) {
  const lines = [`  可兑现评估（套间 ${a.suite}，[${a.schedule.start},${a.schedule.end}]，时钟 ${a.at}s）：${a.feasible ? '✓ 可行' : '✗ 不可行'}`];
  for (const c of a.checks) lines.push(`    [${c.ok ? '通过' : '不通过'}] ${c.key}: ${c.detail}`);
  lines.push(`    水量模拟末余额 ${a.water.endBalanceMl}mL（最低 ${a.water.minBalanceMl}）；热水候选开始可用 ${a.hot.hotAtCandidateStartMl}mL（最低 ${a.hot.minBalanceMl}）`);
  return lines.join('\n');
}

function fmtSuite(s) {
  return `套间 ${s.id}（${s.meter}/${s.mode}，脉冲 ${s.pulseMl ?? '-'}mL，冲洗下限 ${s.cleanMinMl}mL，空置 ${s.emptySec}s）状态=${lab(s.status)}` +
    (s.suspendedAt != null ? ` 停用@${s.suspendedAt} 原因:${s.suspendReason}` : '') +
    (s.currentBookingId ? ` 当前预约=${s.currentBookingId}` : '') +
    (s.currentCleaningId ? ` 当前清洁=${s.currentCleaningId}` : '') +
    (s.doorState ? ` 门/占用=${s.doorState}${s.vacantSince != null ? `@${s.vacantSince}` : ''}` : '');
}

async function runCommand(argv) {
  const { positional: pos, flags: f } = parseArgs(argv);
  const cmd = pos[0];
  const at = f.at !== undefined ? Number(f.at) : undefined;
  const json = jsonMode || f.json === true;
  const out = (obj, text) => { if (json) emitJson(obj); else process.stdout.write(text + '\n'); };

  switch (cmd) {
    case 'state': {
      const s = await api.get('/api/state');
      if (json) return emitJson(s);
      process.stdout.write(s.suites.map(fmtSuite).join('\n') + '\n\n');
      process.stdout.write(s.bookings.map((b) => fmtBooking(b)).join('\n\n') + '\n\n');
      process.stdout.write(s.cleanings.map((c) => `清洁 ${c.id} 套间${c.suite} 状态=${lab(c.status)} 清洁人=${c.cleanerId}/${c.cleanShift}${c.verify ? ` 核验=${c.verify.by}/${c.verify.shift}@${c.verify.at}` : ''}`).join('\n') + '\n\n');
      process.stdout.write(fmtResources(s.resources) + '\n');
      return;
    }
    case 'resources': {
      const r = await api.get(`/api/resources${at != null ? `?at=${at}` : ''}`);
      return out(r, fmtResources(r));
    }
    case 'suites': {
      const r = await api.get('/api/suites');
      return out(r, r.suites.map(fmtSuite).join('\n'));
    }
    case 'bookings': {
      const r = await api.get('/api/bookings');
      return out(r, r.bookings.map((b) => fmtBooking(b)).join('\n\n'));
    }
    case 'cleanings': {
      const r = await api.get('/api/cleanings');
      return out(r, r.cleanings.map((c) => JSON.stringify({ id: c.id, suite: c.suite, status: c.status, startedAt: c.startedAt, completedAt: c.completedAt })).join('\n'));
    }
    case 'events': {
      const since = f.since !== undefined ? Number(f.since) : 0;
      const r = await api.get(`/api/events?since=${since}`);
      return out(r, r.events.map((e) => `#${e.seq} @${e.at} ${e.kind} ${JSON.stringify({ ...e, seq: undefined, at: undefined, kind: undefined })}`).join('\n'));
    }
    case 'booking': {
      const d = await api.get(`/api/bookings/${encodeURIComponent(pos[1])}`);
      return out(d, fmtBooking(d.booking, d));
    }
    case 'plan': {
      const id = pos[1];
      const q = new URLSearchParams();
      if (f.suite) q.set('suite', f.suite);
      if (f.start) q.set('start', String(f.start));
      if (f.end) q.set('end', String(f.end));
      if (at != null) q.set('at', String(at));
      const a = await api.post('/api/assess', {
        bookingId: id, suite: f.suite ?? undefined,
        start: f.start ? Number(f.start) : undefined, end: f.end ? Number(f.end) : undefined, at,
      });
      return out({ assessment: a }, fmtAssessment(a));
    }
    case 'reassign': {
      const id = pos[1];
      if (f['dry-run'] || f.dryRun) {
        const q = new URLSearchParams({ to: String(f.to) });
        if (f.start) q.set('start', String(f.start));
        if (f.end) q.set('end', String(f.end));
        if (at != null) q.set('at', String(at));
        const r = await api.get(`/api/reassign/${encodeURIComponent(id)}?${q}`);
        return out(r, fmtAssessment(r.assessment));
      }
      const r = await api.post(`/api/bookings/${encodeURIComponent(id)}/reassign`, { to: f.to, suite: f.to, start: f.start ? Number(f.start) : undefined, end: f.end ? Number(f.end) : undefined, at, reason: f.reason ?? '服务台改派' });
      return out(r, `${r.ok ? '✓' : '✗'} ${id} 已改派至 ${r.booking.assignment.suite} [${r.booking.assignment.start},${r.booking.assignment.end}]`);
    }
    case 'book': {
      const body = {
        id: f.id, guest: f.guest ?? null,
        window: pair(f.window), suites: String(f.suites).split(','),
        minimumMl: num(f.min, 0), hotMinimumMl: num(f.hot, 0),
        moveWithin: pair(f.move), at,
      };
      const r = await api.post('/api/bookings', body);
      return out(r, `✓ 已办理预约 ${r.booking.id}：时段 ${r.booking.window}，可接受 ${r.booking.suites.join('/')}，保障 ${r.booking.minimumMl}/${r.booking.hotMinimumMl}mL`);
    }
    case 'accept': {
      const id = pos[1];
      const body = { suite: f.suite ?? undefined, start: f.start ? Number(f.start) : undefined, end: f.end ? Number(f.end) : undefined, at, dryRun: !!f['dry-run'] };
      const r = await api.post(`/api/bookings/${encodeURIComponent(id)}/accept`, body);
      if (body.dryRun) return out(r, fmtAssessment(r.assessment));
      return out(r, `✓ 受理 ${id} → 套间 ${r.booking.assignment.suite} [${r.booking.assignment.start},${r.booking.assignment.end}]` + '\n' + fmtAssessment(r.assessment));
    }
    case 'accept-bulk': {
      const ids = String(pos[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const r = await api.post('/api/bookings/accept-bulk', { ids, at });
      return out(r, `✓ 批量受理 ${ids.join(',')}：` + r.plan.map((p) => `${p.id}→${p.suite}[${p.start},${p.end}]`).join('；'));
    }
    case 'start': {
      const r = await api.post(`/api/bookings/${encodeURIComponent(pos[1])}/start`, { at, operator: f.operator ?? null });
      return out(r, `✓ ${pos[1]} 在套间 ${r.booking.assignment.suite} 启动受理（门禁证据=${r.booking.evidence.doorAt != null}）`);
    }
    case 'end': {
      const r = await api.post(`/api/bookings/${encodeURIComponent(pos[1])}/end`, { at, operator: f.operator ?? '服务员' });
      return out(r, `✓ ${pos[1]} 人工结束@${r.booking.endedAt}s`);
    }
    case 'expire': {
      const r = await api.post(`/api/bookings/${encodeURIComponent(pos[1])}/expire`, { at, force: !!f.force });
      return out(r, `✓ ${pos[1]} 按过期无证据处理为 ${r.booking.state}`);
    }
    case 'move': {
      const r = await api.post(`/api/bookings/${encodeURIComponent(pos[1])}/move`, {
        suite: f.suite ?? undefined, start: f.start ? Number(f.start) : undefined, end: f.end ? Number(f.end) : undefined,
        at, reason: f.reason ?? null, dryRun: !!f['dry-run'],
      });
      if (r.dryRun) return out(r, fmtAssessment(r.assessment));
      return out(r, `✓ ${pos[1]} 已移动/改派 → ${r.booking.assignment.suite}[${r.booking.assignment.start},${r.booking.assignment.end}]`);
    }
    case 'suspend': {
      const r = await api.post(`/api/suites/${encodeURIComponent(pos[1])}/suspend`, { at, reason: f.reason ?? '临时停用' });
      return out(r, `✓ 套间 ${pos[1]} 已临时停用@${r.suite.suspendedAt}：${r.suite.suspendReason}`);
    }
    case 'reprepare': {
      const r = await api.post(`/api/suites/${encodeURIComponent(pos[1])}/reprepare`, { at, note: f.note ?? '实际重新准备完成', operator: f.operator ?? null });
      return out(r, `✓ 套间 ${pos[1]} 登记实际重新准备@${r.suite.reprep.at}`);
    }
    case 'resume': {
      const r = await api.post(`/api/suites/${encodeURIComponent(pos[1])}/resume`, { at });
      return out(r, `✓ 套间 ${pos[1]} 已恢复受理（清洁确认 ${r.suite.lastCleaningCompletedAt}s）`);
    }
    case 'plant-on': {
      const r = await api.post('/api/plant/command', { on: true, at });
      return out(r, `✓ 加热指令已发@${r.plant.heatCommandAt}s（注意：指令不等于可用热水，以控制器实报为准）`);
    }
    case 'plant-off': {
      const r = await api.post('/api/plant/command', { on: false, at });
      return out(r, `✓ 加热指令关闭`);
    }
    case 'tick': {
      const r = await api.post('/api/sim/tick', { at: Number(pos[1]) });
      return out(r, `时钟 → ${r.now}s`);
    }
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(readHelp());
      return;
    default:
      throw new Error(`未知命令 ${cmd}，运行 desk.mjs help 查看用法`);
  }
}

function readHelp() {
  return `客舱服务台终端（连接 ${baseFromEnv()}）
查询：state | resources | suites | bookings | booking <id> | plan <id> [--suite A] [--start T] [--end T]
预约：book --id .. --window a,b --suites A,B --min .. --hot .. [--move a,b]
      accept <id> [--suite A] [--start T] [--end T] [--dry-run] | accept-bulk S50,S51,S52
      start <id> | end <id> | expire <id>
      move <id> --start T [--suite B] [--dry-run] | reassign <id> --to B [--start T] [--dry-run]
套间：suspend A --reason .. | reprepare A --note .. | resume A
台架：plant-on | plant-off | tick <t>
所有写命令支持 --at <虚拟秒> 与 --json。无参数进入 REPL。
`;
}

if (process.argv.slice(2).length === 0) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'desk> ' });
  rl.prompt();
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed === 'exit' || trimmed === 'quit') { rl.close(); return; }
    try {
      await runCommand(trimmed.split(/\s+/));
    } catch (e) {
      process.stderr.write(`✗ ${e.code ?? 'ERROR'}: ${e.message}\n`);
      if (e.details?.assessment?.checks) for (const c of e.details.assessment.checks) process.stderr.write(`  - [${c.ok ? '通过' : '不通过'}] ${c.key}: ${c.detail}\n`);
    }
    rl.prompt();
  });
  rl.on('close', () => process.exit(0));
} else {
  runCommand(process.argv.slice(2)).catch(fail);
}
