import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Simulation, DecisionError } from '../src/engine.mjs';
import { signSegment } from '../src/metering.mjs';

const seed = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'));

function newSim() {
  const sim = new Simulation(seed);
  sim.setHeat(true, { at: 0 });
  return sim;
}
let sim;

test('旧计量：回绕解差 + 晚到按测量区间归属 S50，不污染 CL4；跨 boot 不作差；重放幂等', () => {
  sim = newSim();
  sim.tick(120);
  sim.acceptBooking('S50', { suite: 'A', start: 131, end: 180, at: 120 });
  sim.ingest({ kind: 'door', suite: 'A', at: 131, proof: 'S50', state: 'occupied' });

  // seq13 是 p4 在本仿真见到的首条 -> 基线，不计耗水
  const ack13 = sim.ingest({ meter: 'm1', boot: 'p4', seq: 13, at: 150, reading: 65480 });
  assert.equal(ack13.baseline, true);

  sim.tick(180);
  sim.ingest({ kind: 'door', suite: 'A', at: 180, proof: 'S50', state: 'empty' });
  sim.endBooking('S50', { at: 180 });

  // CL4 清洁冲洗在 243 开始，p5 新 boot 在 254 首报（非零起点 15）
  sim.startCleaning({ id: 'CL4', suite: 'A', cleanerId: 'C3', cleanShift: 'D1', at: 240 });
  sim.ingest({ kind: 'door', suite: 'A', at: 243, proof: 'CL4', state: 'flush-open' });
  const ackP5 = sim.ingest({ meter: 'm1', boot: 'p5', seq: 1, at: 254, reading: 15 });
  assert.equal(ackP5.baseline, true);

  // 晚到的 p4 seq14（测量于 189，到达节拍 284）
  sim.tick(284);
  const ackLate = sim.ingest({ meter: 'm1', boot: 'p4', seq: 14, at: 189, reading: 26, receiveAt: 284 });
  assert.equal(ackLate.volumeMl, 820);
  assert.equal(ackLate.wrap, true);

  const late = sim.measurements.find((m) => m.key === 'cnt:m1:p4:14');
  assert.equal(late.pulses, 82);
  assert.equal(late.attribution.proof, 'S50');
  assert.equal(late.attribution.status, 'attributed-straddled');
  assert.equal(sim.proofLedger.get('S50').attributedMl, 820);
  assert.equal(sim.proofLedger.get('CL4')?.confirmedMl ?? 0, 0);
  assert.ok(sim.events.some((e) => e.kind === 'meter-boot-baseline' && e.boot === 'p5'));
  assert.ok(!sim.measurements.some((m) => m.key === 'cnt:m1:p5:1'));

  // 重复送达幂等
  const dup = sim.ingest({ meter: 'm1', boot: 'p4', seq: 14, at: 189, reading: 26 });
  assert.equal(dup.duplicate, true);
  assert.equal(sim.measurements.filter((m) => m.key === 'cnt:m1:p4:14').length, 1);
});

test('过期规则：无门禁无开水可取消；已出现证据必须保留承诺与范围', () => {
  sim = newSim();
  sim.createBooking({ id: 'S55', window: [60, 100], suites: ['A', 'B'], minimumMl: 1000, hotMinimumMl: 500 });
  sim.tick(120);
  const b = sim.processExpiry('S55', { at: 120 });
  assert.equal(b.state, 'cancelled');
  assert.equal(b.cancelReason, 'expired-no-evidence');

  // 未到过期时间不能处理
  sim.createBooking({ id: 'S56', window: [200, 300], suites: ['A'], minimumMl: 100, hotMinimumMl: 50 });
  assert.throws(() => sim.processExpiry('S56', { at: 250 }), /尚未过期/);

  // S50 有门禁证据且时段已过 -> 拒绝取消，必须保留承诺与范围
  sim.ingest({ kind: 'door', suite: 'A', at: 131, proof: 'S50', state: 'occupied' });
  sim.tick(320);
  assert.throws(() => sim.processExpiry('S50', { at: 320 }), (e) => e.code === 'STARTED_PRESERVE');
  assert.equal(sim.getBooking('S50').state, 'requested');
});

test('清洁核验：空置时长/冲洗下限/回执/独立班次四条件全部满足才完成', () => {
  sim = newSim();
  sim.startCleaning({ id: 'CL5', suite: 'B', cleanerId: 'C4', cleanShift: 'D1', at: 196 });
  // 冲洗凭据分段 + 220 空置
  const rec = { meter: 'm2', boot: 't2', seq: 38, suite: 'B', proof: 'CL5', amountMl: 690, from: 201, to: 220 };
  sim.ingest({ kind: 'segment', ...rec, sig: signSegment(rec) });
  sim.ingest({ kind: 'door', suite: 'B', at: 220, proof: 'CL5', state: 'empty' });
  sim.submitCleaningReceipt('CL5', { cleanerId: 'C4', at: 225 });
  // 240 核验：空置仅 20s
  assert.throws(() => sim.verifyCleaning('CL5', { verifierId: 'V8', verifyShift: 'D2', at: 240 }),
    (e) => e.code === 'CLEANING_NOT_READY' && e.details.checklist.find((c) => c.key === 'actual-vacancy').ok === false);
  // 256 核验：36s >= 35s，全部通过
  const r = sim.verifyCleaning('CL5', { verifierId: 'V8', verifyShift: 'D2', at: 256 });
  assert.equal(r.cleaning.status, 'completed');
  assert.equal(sim.getSuite('B').status, 'available');

  // 独立性：同一清洁人/班次核验被拒
  sim.startCleaning({ id: 'CL8', suite: 'B', cleanerId: 'C4', cleanShift: 'D1', at: 300 });
  const r2 = { meter: 'm2', boot: 't2', seq: 45, suite: 'B', proof: 'CL8', amountMl: 700, from: 300, to: 320 };
  sim.ingest({ kind: 'segment', ...r2, sig: signSegment(r2) });
  sim.ingest({ kind: 'door', suite: 'B', at: 320, proof: 'CL8', state: 'empty' });
  sim.submitCleaningReceipt('CL8', { at: 325 });
  assert.throws(() => sim.verifyCleaning('CL8', { verifierId: 'C4', verifyShift: 'D1', at: 360 }),
    (e) => e.details.checklist.find((c) => c.key === 'independent-shift-check').ok === false);

  // 冲洗量不足（A 无计量证据）
  sim.startCleaning({ id: 'CL9', suite: 'A', cleanerId: 'C3', cleanShift: 'D1', at: 400 });
  sim.ingest({ kind: 'door', suite: 'A', at: 420, proof: 'CL9', state: 'empty' });
  sim.submitCleaningReceipt('CL9', { at: 430 });
  assert.throws(() => sim.verifyCleaning('CL9', { verifierId: 'V7', verifyShift: 'D2', at: 480 }),
    (e) => e.details.checklist.find((c) => c.key === 'required-rinse').ok === false);
});

test('停用恢复：必须有清洁确认 + 实际重新准备 + 停用后设备活动；停用中不能受理', () => {
  sim = newSim();
  sim.createBooking({ id: 'S53', guest: '周女士', window: [420, 580], suites: ['A', 'B'], minimumMl: 2600, hotMinimumMl: 1500, moveWithin: [425, 520] });

  // 先按真实顺序完成 A 的 CL4 清洁（含旧计量差值 800mL）
  sim.startCleaning({ id: 'CL4', suite: 'A', cleanerId: 'C3', cleanShift: 'D1', at: 240 });
  sim.ingest({ meter: 'm1', boot: 'p5', seq: 1, at: 254, reading: 15 });
  sim.tick(272);
  sim.ingest({ meter: 'm1', boot: 'p5', seq: 2, at: 272, reading: 95 }); // 800mL [254,272] 落在 CL4
  sim.ingest({ kind: 'door', suite: 'A', at: 272, proof: 'CL4', state: 'empty' });
  sim.submitCleaningReceipt('CL4', { at: 284 });
  sim.verifyCleaning('CL4', { verifierId: 'V7', verifyShift: 'D2', at: 315 });
  assert.equal(sim.getSuite('A').status, 'available');

  // 330 设备故障 → 值班员停用
  sim.suspendSuite('A', { reason: 'm1 故障待核', at: 330 });
  assert.equal(sim.getSuite('A').status, 'suspended');
  assert.throws(() => sim.acceptBooking('S53', { suite: 'A', start: 430, end: 470, at: 330 }),
    (e) => e.code === 'ACCEPT_INFEASIBLE');

  // 清洁确认已具备，但未登记重新准备
  assert.throws(() => sim.resumeSuite('A', { at: 340 }), (e) => e.code === 'RESUME_NEED_REPREP');
  sim.reprepareSuite('A', { at: 345, note: '复检' });
  // 停用后尚无设备活动证据
  assert.throws(() => sim.resumeSuite('A', { at: 346 }), (e) => e.code === 'RESUME_NEED_DEVICE_EVIDENCE');
  sim.ingest({ kind: 'device-event', suite: 'A', at: 348, type: 'meter-recovered', severity: 'info' });
  const s = sim.resumeSuite('A', { at: 350 });
  assert.equal(s.status, 'available');
});

test('移动/改派：合同套间约束、moveWithin、已有证据不可移动', () => {
  sim = newSim();
  // S51 只接受 B
  sim.acceptBooking('S51', { suite: 'B', start: 270, end: 340, at: 260 });
  assert.throws(() => sim.moveBooking('S51', { suite: 'A', start: 280, end: 330, at: 280 }),
    (e) => e.code === 'SUITE_NOT_ACCEPTABLE');

  // 自定义可移动预约
  sim.createBooking({ id: 'M1', window: [100, 400], suites: ['A', 'B'], minimumMl: 800, hotMinimumMl: 400, moveWithin: [120, 200] });
  sim.acceptBooking('M1', { suite: 'A', start: 130, end: 180, at: 100 });
  assert.throws(() => sim.moveBooking('M1', { start: 250, end: 300, at: 150 }), (e) => e.code === 'MOVE_WINDOW_VIOLATION');
  const moved = sim.moveBooking('M1', { suite: 'B', start: 150, end: 200, at: 150 });
  assert.equal(moved.booking.assignment.suite, 'B');
  assert.equal(moved.booking.assignment.start, 150);

  // 有门禁证据后不能移动
  sim.createBooking({ id: 'M2', window: [100, 400], suites: ['A'], minimumMl: 800, hotMinimumMl: 400 });
  sim.acceptBooking('M2', { suite: 'A', start: 120, end: 170, at: 100 });
  sim.ingest({ kind: 'door', suite: 'A', at: 121, proof: 'M2', state: 'occupied' });
  assert.throws(() => sim.moveBooking('M2', { start: 130, end: 180, at: 130 }), (e) => e.code === 'MOVE_NOT_ALLOWED');
});

test('批量受理竞争组原子拒绝：Σ最低保障 12400 > 水箱 12100，且不落库', () => {
  sim = newSim();
  assert.throws(() => sim.acceptBulk(['S50', 'S51', 'S52'], { at: 10 }),
    (e) => e.code === 'BULK_INFEASIBLE' && e.details.assessment.checks.some((c) => c.key === 'shared-water' && !c.ok));
  for (const id of ['S50', 'S51', 'S52']) {
    assert.equal(sim.getBooking(id).state, 'requested');
    assert.equal(sim.getBooking(id).assignment, null);
  }
});

test('无操作可解释的计量差值进入未归属账，但仍计入总消耗（不当 0）', () => {
  sim = newSim();
  sim.ingest({ meter: 'm1', boot: 'p9', seq: 1, at: 100, reading: 0 });
  sim.ingest({ meter: 'm1', boot: 'p9', seq: 2, at: 110, reading: 50 }); // 500mL，区间无任何操作
  const m = sim.measurements.find((x) => x.key === 'cnt:m1:p9:2');
  assert.equal(m.volumeMl, 500);
  assert.equal(m.attribution.status, 'unattributed');
  const r = sim.resourceView(110);
  assert.ok(r.tank.meterMeasuredTotalMl >= 500);
  assert.ok(r.unattributedMl >= 500);
});

test('同一累计差值跨多个操作时段时不强行分配：进入 ambiguous 候选范围但仍计总消耗', () => {
  sim = newSim();
  // S50：[131,180] 有门禁区间
  sim.acceptBooking('S50', { suite: 'A', start: 131, end: 180, at: 120 });
  sim.ingest({ kind: 'door', suite: 'A', at: 131, proof: 'S50', state: 'occupied' });
  sim.ingest({ kind: 'door', suite: 'A', at: 180, proof: 'S50', state: 'empty' });
  // CL4：200 开工，205 flush
  sim.startCleaning({ id: 'CL4', suite: 'A', cleanerId: 'C3', cleanShift: 'D1', at: 200 });
  sim.ingest({ kind: 'door', suite: 'A', at: 205, proof: 'CL4', state: 'flush-open' });
  sim.tick(210);
  // p7 相邻两条：差值区间 [170,210] 同时覆盖 S50 尾部与 CL4 开头
  sim.ingest({ meter: 'm1', boot: 'p7', seq: 1, at: 170, reading: 0 });
  const ack = sim.ingest({ meter: 'm1', boot: 'p7', seq: 2, at: 210, reading: 40 });
  assert.equal(ack.volumeMl, 400);
  const m = sim.measurements.find((x) => x.key === 'cnt:m1:p7:2');
  assert.equal(m.attribution.status, 'ambiguous');
  assert.deepEqual(m.attribution.candidates, ['S50', 'CL4']);
  assert.equal(sim.proofLedger.get('S50').pending[0].volumeMl, 400);
  assert.equal(sim.proofLedger.get('CL4').pending[0].volumeMl, 400);
  assert.ok(sim.proofLedger.get('__unattributed__').pending.some((p) => p.measurementId === m.id));
  // 水量已实测离开支路，计入总计量，不因为归属不明而变成 0
  assert.ok(sim.resourceView(210).tank.meterMeasuredTotalMl >= 400);
});

test('坏签名分段被拒绝且不入账', () => {
  sim = newSim();
  assert.throws(() => sim.ingest({
    meter: 'm2', boot: 't2', seq: 99, suite: 'B', proof: 'CL5', amountMl: 100, from: 1, to: 2, sig: 'deadbeef',
  }), (e) => e.code === 'SEGMENT_BAD_SIGNATURE');
  assert.equal(sim.measurements.length, 0);
});
