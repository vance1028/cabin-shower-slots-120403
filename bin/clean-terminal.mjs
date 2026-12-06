#!/usr/bin/env node
// 清洁终端：清洁工单、真实清洁回执、独立班次核验。通过 HTTP 参与仿真。
//   node bin/clean-terminal.mjs begin CL4 --suite A --cleaner C3 --shift D1 [--at T]
//   node bin/clean-terminal.mjs receipt CL4 --cleaner C3 [--at T] [--note ..]
//   node bin/clean-terminal.mjs verify CL4 --verifier V7 --shift D2 [--at T]
//   node bin/clean-terminal.mjs status CL4 | list [--json]

import { createClient, parseArgs, emitJson, fail, baseFromEnv } from '../src/client.mjs';

const jsonMode = process.argv.includes('--json');
const api = createClient(baseFromEnv());

function fmtChecklist(r) {
  const c = r.cleaning ?? r;
  const lines = [`清洁 ${c.id}（套间 ${c.suite}）状态=${c.status}`,
    `  清洁人 ${c.cleanerId}/${c.cleanShift}，开始@${c.startedAt}${c.completedAt != null ? `，完成@${c.completedAt}` : ''}`];
  if (c.receipt) lines.push(`  回执：${c.receipt.by} @${c.receipt.at} ${c.receipt.note ?? ''}`);
  if (c.verify?.checklist) {
    for (const x of c.verify.checklist) lines.push(`  [${x.ok ? '通过' : '不通过'}] ${x.key}: ${x.detail}`);
  } else {
    lines.push('  尚未提交独立班次核验');
  }
  return lines.join('\n');
}

async function main() {
  const { positional: pos, flags: f } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  const at = f.at !== undefined ? Number(f.at) : undefined;
  const json = jsonMode || f.json === true;
  const out = (obj, text) => (json ? emitJson(obj) : process.stdout.write(text + '\n'));

  if (cmd === 'begin') {
    const id = pos[1];
    const r = await api.post('/api/cleanings', {
      id, suite: f.suite, cleanerId: f.cleaner ?? 'cleaner', cleanShift: f.shift ?? 'D1', at,
    });
    return out(r, `✓ 清洁工单 ${id} 已建立：套间 ${f.suite}，清洁人 ${r.cleaning.cleanerId}/${r.cleaning.cleanShift}`);
  }
  if (cmd === 'receipt') {
    const id = pos[1];
    const r = await api.post(`/api/cleanings/${encodeURIComponent(id)}/receipt`, {
      cleanerId: f.cleaner, at, note: f.note ?? null,
    });
    return out(r, `✓ ${id} 清洁回执已提交（${r.cleaning.receipt.by}@${r.cleaning.receipt.at}）`);
  }
  if (cmd === 'verify') {
    const id = pos[1];
    const r = await api.post(`/api/cleanings/${encodeURIComponent(id)}/verify`, {
      verifierId: f.verifier ?? 'verifier', verifyShift: f.shift ?? 'D2', at,
    });
    return out(r, `✓ ${id} 独立班次核验通过，清洁完成\n${fmtChecklist(r)}`);
  }
  if (cmd === 'status') {
    const r = await api.get(`/api/cleanings/${encodeURIComponent(pos[1])}`);
    return out(r, fmtChecklist(r));
  }
  if (cmd === 'list' || !cmd) {
    const r = await api.get('/api/cleanings');
    return out(r, r.cleanings.map((c) => `${c.id} 套间${c.suite} ${c.status} ${c.cleanerId}/${c.cleanShift}${c.completedAt ? ` 完成@${c.completedAt}` : ''}`).join('\n') || '暂无清洁工单');
  }
  throw new Error('用法: begin|receipt|verify|status|list ...');
}

main().catch(fail);
