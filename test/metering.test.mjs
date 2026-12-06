import assert from 'node:assert/strict';
import test from 'node:test';
import {
  unwrapPulseDelta, signSegment, verifySegmentSignature,
  classifyRecord, recordKey, intersectIntervals,
} from '../src/metering.mjs';

test('16 位累计脉冲自然回绕：65480→26 解出 82 脉冲', () => {
  assert.equal(unwrapPulseDelta(65480, 26), 82);
  assert.equal(82 * 10, 820);
  // 未回绕的普通差值
  assert.equal(unwrapPulseDelta(65470, 65480), 10);
  // 同值（零耗水）
  assert.equal(unwrapPulseDelta(95, 95), 0);
  // 朴素减法会得到负数，证明不能凭“最后一个差值”直接算
  assert.ok(26 - 65480 < 0);
});

test('凭据分段 HMAC 签名可验，篡改金额即失败', () => {
  const rec = { meter: 'm2', boot: 't2', seq: 41, suite: 'B', proof: 'S51', amountMl: 950, from: 314, to: 332 };
  const sig = signSegment(rec);
  assert.equal(verifySegmentSignature({ ...rec, sig }).ok, true);
  const tampered = { ...rec, amountMl: 1950, sig };
  assert.equal(verifySegmentSignature(tampered).ok, false);
  assert.equal(verifySegmentSignature(rec).reason, 'unsigned');
});

test('记录分类与幂等键覆盖五类设备来件', () => {
  assert.equal(classifyRecord({ kind: 'door', suite: 'A', at: 1, state: 'occupied', proof: 'S50' }), 'door');
  assert.equal(classifyRecord({ meter: 'm1', boot: 'p4', seq: 1, at: 2, reading: 10 }), 'counter');
  assert.equal(classifyRecord({ meter: 'm2', boot: 't2', seq: 1, suite: 'B', proof: 'CL5', amountMl: 10 }), 'segment');
  assert.equal(classifyRecord({ at: 3, hotMl: 100, tankMl: 200, rateMlPerSec: 8 }), 'plant');
  assert.equal(classifyRecord({ suite: 'A', at: 4, type: 'meter-reboot', severity: 'fault' }), 'device-event');
  assert.equal(recordKey({ meter: 'm1', boot: 'p4', seq: 14, reading: 26 }), 'cnt:m1:p4:14');
  assert.equal(recordKey({ meter: 'm2', boot: 't2', seq: 41, amountMl: 1 }), 'seg:m2:t2:41');
});

test('区间相交只返回正重叠并按时长排序', () => {
  const hits = intersectIntervals(150, 189, [
    { proof: 'S50', start: 131, end: 180 },
    { proof: 'CL4', start: 243, end: 272 },
  ]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].proof, 'S50');
  assert.equal(hits[0].overlapSec, 30);
  assert.deepEqual(intersectIntervals(200, 260, [
    { proof: 'a', start: 180, end: 220 },
    { proof: 'b', start: 240, end: 280 },
  ]).map((h) => h.proof), ['a', 'b']);
});
