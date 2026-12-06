// 计量原语：16 位累计脉冲回绕、boot 纪元、凭据分段签名、时段相交。
// 纯函数，不依赖网络与时钟，便于单测与各端复用。

export const U16_MODULUS = 65536;

// 本地演练用设备凭据（仅仿真；真实部署应由设备预置密钥下发）。
export const DEVICE_SECRETS = {
  m1: 'local-drill-secret-m1',
  m2: 'local-drill-secret-m2',
};

/**
 * 同一 boot 内两条相邻 seq 的 16 位累计读数 -> 正脉冲差。
 * 自然回绕时 reading 小于 prevReading，补一个模数。
 * 注意：这只解决“一次回绕”的数值问题；归属哪个时段必须由调用方结合
 * boot/seq 连续性与操作区间判断，不能凭最后一个差值猜。
 */
export function unwrapPulseDelta(prevReading, reading, modulus = U16_MODULUS) {
  const prev = Number(prevReading);
  const cur = Number(reading);
  let delta = cur - prev;
  if (delta < 0) delta += modulus;
  return delta;
}

/** 稳定的规范化签名串：只覆盖分段事实的核心字段，字段顺序固定。 */
export function canonicalSegmentPayload(rec) {
  return [rec.meter, rec.boot, rec.seq, rec.suite, rec.proof, Number(rec.amountMl), rec.from, rec.to].join('|');
}

import { createHmac, timingSafeEqual } from 'node:crypto';

export function signSegment(rec, secret = DEVICE_SECRETS[rec.meter]) {
  if (!secret) throw new Error(`no device secret for meter ${rec.meter}`);
  return createHmac('sha256', secret).update(canonicalSegmentPayload(rec)).digest('hex');
}

export function verifySegmentSignature(rec, secret = DEVICE_SECRETS[rec.meter]) {
  if (!rec.sig) return { ok: false, reason: 'unsigned' };
  if (!secret) return { ok: false, reason: 'unknown-secret' };
  const expected = signSegment(rec, secret);
  const a = Buffer.from(rec.sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad-signature' };
  return { ok: true };
}

/** 设备来件的幂等键 / 回执键。 */
export function recordKey(rec) {
  if (rec.kind === 'plant' || (rec.hotMl != null && !rec.reading && !rec.amountMl)) {
    return `plant:${rec.at}`;
  }
  if (rec.kind === 'device-event' || (rec.type && rec.suite && rec.severity)) {
    return `event:${rec.suite}:${rec.at}:${rec.type}`;
  }
  if (rec.kind === 'door' || (rec.state && rec.proof && rec.suite && rec.at && rec.hotMl == null && rec.reading == null && rec.amountMl == null)) {
    return `door:${rec.suite}:${rec.at}:${rec.state}:${rec.proof ?? '-'}`;
  }
  if (rec.amountMl != null) return `seg:${rec.meter}:${rec.boot}:${rec.seq}`;
  if (rec.reading != null && rec.boot) return `cnt:${rec.meter}:${rec.boot}:${rec.seq}`;
  return `raw:${JSON.stringify(rec).slice(0, 64)}`;
}

/** 判定一条线路记录的类型。 */
export function classifyRecord(rec) {
  if (!rec || typeof rec !== 'object') return 'invalid';
  if (rec.kind === 'plant' || (rec.hotMl != null && rec.tankMl != null && rec.reading == null && rec.amountMl == null)) return 'plant';
  if (rec.kind === 'device-event' || (rec.type && rec.suite && (rec.severity || rec.detail))) return 'device-event';
  if (rec.kind === 'door' || (rec.state && rec.proof && rec.suite && rec.at != null && rec.reading == null && rec.amountMl == null && rec.hotMl == null)) return 'door';
  if (rec.amountMl != null && rec.proof) return 'segment';
  if (rec.reading != null && rec.boot && rec.meter) return 'counter';
  return 'unknown';
}

export function overlapSec(aStart, aEnd, bStart, bEnd) {
  const s = Math.max(aStart, bStart);
  const e = Math.min(aEnd, bEnd);
  return Math.max(0, e - s);
}

export function clamp01(x) {
  return Math.min(1, Math.max(0, x));
}

/**
 * 把一个计量区间 [from,to] 与已知操作区间列表求交。
 * intervals: [{proof, kind:'booking'|'cleaning', start, end}]
 * 返回按重叠时长降序的命中列表。
 */
export function intersectIntervals(from, to, intervals) {
  return intervals
    .map((iv) => ({ ...iv, overlapSec: overlapSec(from, to, iv.start, iv.end) }))
    .filter((iv) => iv.overlapSec > 0)
    .sort((a, b) => b.overlapSec - a.overlapSec);
}
