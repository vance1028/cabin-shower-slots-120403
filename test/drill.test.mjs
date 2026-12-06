import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT = join(ROOT, 'reports', 'drill-report.test.json');

test('车间演练端到端：三个角色真实参与且 34 项核验全部通过', { timeout: 180000 }, async () => {
  await rm(REPORT, { force: true });
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'drill.mjs'), '--report', REPORT], {
    cwd: ROOT,
    env: { ...process.env, DRILL_REPORT_PATH: REPORT },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { err += d.toString(); });
  const code = await new Promise((resolve) => child.on('close', resolve));
  if (code !== 0) {
    console.error('--- drill stdout tail ---\n', out.slice(-4000));
    console.error('--- drill stderr tail ---\n', err.slice(-4000));
  }
  assert.equal(code, 0, `drill 退出码 ${code}`);
  const report = JSON.parse(await readFile(REPORT, 'utf8'));
  assert.equal(report.ok, true);
  const failed = report.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `存在失败核验：${failed.map((f) => f.name).join('；')}`);
  assert.ok(report.checks.length >= 30, `核验项数量 ${report.checks.length}`);
  // 报告里应包含关键诚实数字
  assert.equal(report.finalResources.tank.controllerActualMl, 890);
  assert.equal(report.finalResources.tank.meterReconciliationGapMl, 100);
  assert.ok(out.includes('核验结果：'));
});
