// 双套间淋浴预约 / 计量归属 / 共享资源 / 清洁核验 的确定性仿真内核。
// 纯 Node 标准库；时间为虚拟秒轴，所有写操作可带 at 并单调推进时钟。

import {
  U16_MODULUS,
  unwrapPulseDelta,
  verifySegmentSignature,
  intersectIntervals,
  recordKey,
  classifyRecord,
} from './metering.mjs';

export class DecisionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DecisionError';
    this.code = code;
    this.details = details;
  }
}

const round1 = (n) => Math.round(n * 10) / 10;

export class Simulation {
  /**
   * @param {object} seed data/inputs.json 同版设备资料（套件/台架/预约/历史来件）
   * @param {object} opts { hotRatio, cleanRinseSec }
   */
  constructor(seed = {}, opts = {}) {
    this.seed = seed;
    this.hotRatio = opts.hotRatio ?? 0.6; // 仿真中总用水里热水占比（台架模型假设）
    this.cleanRinseSec = opts.cleanRinseSec ?? 30; // 清洁冲洗预估时长，用于可兑现性预判
    this.now = 0;
    this.eventSeq = 0;
    this.events = [];

    this.suites = new Map();
    for (const s of seed.suites ?? []) {
      this.suites.set(s.id, {
        id: s.id,
        meter: s.meter,
        mode: s.mode, // counter | split
        pulseMl: s.pulseMl ?? 1,
        cleanMinMl: s.cleanMinMl,
        emptySec: s.emptySec,
        status: 'available', // available | in-use | cleaning | dirty | suspended
        doorState: null,
        vacantSince: null,
        currentBookingId: null,
        currentCleaningId: null,
        lastUsedBookingId: null,
        lastCleaningCompletedAt: null,
        suspendedAt: null,
        suspendReason: null,
        reprep: null,
        doorEvents: [],
      });
    }

    this.bookings = new Map();
    for (const b of seed.bookings ?? []) {
      this.bookings.set(b.id, this._initBooking(b));
    }

    this.cleanings = new Map();

    const plant0 = seed.plant ?? {};
    this.plant = {
      tankMl: plant0.tankMl ?? 0,
      hotMl: plant0.hotMl ?? 0,
      heatCurve: plant0.heatCurve ?? [],
      heatOn: false, // 加热指令是“意图”，不产生任何水量
      heatCommandAt: null,
      reports: [],
    };
    // 设备资料给出的 t=0 台架读数视为热水控制器的首条实报。
    if (plant0.tankMl != null) {
      this.plant.reports.push({
        kind: 'plant', at: 0, hotMl: plant0.hotMl, tankMl: plant0.tankMl,
        rateMlPerSec: plant0.heatCurve?.[0]?.mlPerSec ?? 0, source: 'seed',
      });
    }

    // 计量来件与推导产物
    this.seenKeys = new Set();
    this.rawRecords = [];
    this.bootReports = new Map(); // meter:boot -> Map(seq -> rec)
    this.measurements = []; // 统一的“一段实测水量”
    this.proofLedger = new Map(); // proof(预约号/清洁号) -> 归属账
    this.incidents = [];
    this._mid = 0;

    this.log('sim-init', { suites: [...this.suites.keys()], bookings: [...this.bookings.keys()] });
  }

  _initBooking(b) {
    return {
      id: b.id,
      guest: b.guest ?? null,
      suites: [...(b.suites ?? [])],
      window: [...b.window],
      minimumMl: b.minimumMl,
      hotMinimumMl: b.hotMinimumMl,
      moveWithin: b.moveWithin ? [...b.moveWithin] : null,
      state: 'requested', // requested | accepted | active | ended | cancelled
      assignment: null, // { suite, start, end }
      acceptedAt: null,
      startedAt: null,
      endedAt: null,
      cancelReason: null,
      evidence: { doorAt: null, doorEmptyAt: null, water: false },
      history: [],
    };
  }

  // ---------- 基础工具 ----------

  log(kind, data = {}) {
    const e = { seq: ++this.eventSeq, at: this.now, kind, ...data };
    this.events.push(e);
    return e;
  }

  tick(at) {
    if (Number.isFinite(at)) this.now = Math.max(this.now, at);
    return this.now;
  }

  getSuite(id) {
    const s = this.suites.get(id);
    if (!s) throw new DecisionError('SUITE_NOT_FOUND', `没有套间 ${id}`, { suite: id });
    return s;
  }

  getBooking(id) {
    const b = this.bookings.get(id);
    if (!b) throw new DecisionError('BOOKING_NOT_FOUND', `没有预约 ${id}`, { booking: id });
    return b;
  }

  ledger(proof) {
    if (!this.proofLedger.has(proof)) {
      this.proofLedger.set(proof, {
        proof, confirmedMl: 0, attributedMl: 0,
        allocations: [], pending: [],
      });
    }
    return this.proofLedger.get(proof);
  }

  /** 储热曲线在 [from,to] 内可恢复的热水毫升数（曲线外沿用末端速率）。 */
  curveRecovery(from, to) {
    if (to <= from) return 0;
    const curve = this.plant.heatCurve;
    if (!curve.length) return 0;
    let total = 0;
    for (const seg of curve) {
      const s = Math.max(from, seg.start);
      const e = Math.min(to, seg.finish);
      if (e > s) total += (e - s) * seg.mlPerSec;
    }
    const last = curve[curve.length - 1];
    if (to > last.finish) total += (to - Math.max(from, last.finish)) * last.mlPerSec;
    return total;
  }

  curveRateAt(t) {
    const curve = this.plant.heatCurve;
    for (const seg of curve) if (t >= seg.start && t < seg.finish) return seg.mlPerSec;
    return curve.length ? curve[curve.length - 1].mlPerSec : 0;
  }

  latestPlantReport() {
    return this.plant.reports[this.plant.reports.length - 1] ?? null;
  }

  // ---------- 设备来件接入（TCP 行 / HTTP 注入共用） ----------

  /**
   * 处理一条设备 JSON 记录。返回回执对象（含 key/duplicate/error）。
   * 迟到的旧累计量按“测量时间区间”归属，而不是到达时间。
   */
  ingest(rec) {
    const kind = classifyRecord(rec);
    const key = recordKey(rec);
    if (this.seenKeys.has(key) && (kind === 'counter' || kind === 'segment')) {
      this.log('device-replay-duplicate', { key, recordKind: kind });
      return { ok: true, key, duplicate: true, kind };
    }
    this.rawRecords.push({ rec, kind, receivedAt: this.now });

    let result;
    switch (kind) {
      case 'door': result = this._ingestDoor(rec, key); break;
      case 'counter': result = this._ingestCounter(rec, key); break;
      case 'segment': result = this._ingestSegment(rec, key); break;
      case 'plant': result = this._ingestPlant(rec, key); break;
      case 'device-event': result = this._ingestDeviceEvent(rec, key); break;
      default:
        this.log('device-unknown-record', { key, rec });
        return { ok: false, key, error: 'unknown-record-kind' };
    }
    // 仅在成功处理后登记幂等键：验签失败/凭据无对应操作等来件允许修正后重发。
    this.seenKeys.add(key);
    return result;
  }

  _ingestDoor(rec, key) {
    const suite = this.getSuite(rec.suite);
    const ev = { at: rec.at, state: rec.state, proof: rec.proof ?? null, raw: rec };
    suite.doorEvents.push(ev);
    suite.doorState = rec.state;
    this.log('door-event', { key, suite: suite.id, ...ev });

    if (rec.state === 'occupied' && rec.proof && this.bookings.has(rec.proof)) {
      const b = this.bookings.get(rec.proof);
      b.evidence.doorAt = rec.at;
      b.evidence.water = b.evidence.water || this._proofHasWater(rec.proof);
      suite.status = 'in-use';
      suite.currentBookingId = b.id;
      suite.currentCleaningId = null;
    } else if (rec.state === 'empty') {
      suite.vacantSince = rec.at;
      if (rec.proof && this.bookings.has(rec.proof)) {
        const b = this.bookings.get(rec.proof);
        b.evidence.doorEmptyAt = rec.at;
        if (suite.currentBookingId === b.id) suite.currentBookingId = null;
        suite.status = 'dirty';
        suite.lastUsedBookingId = b.id;
      }
      if (rec.proof && this.cleanings.has(rec.proof)) {
        const c = this.cleanings.get(rec.proof);
        c.vacantAt = rec.at;
        if (suite.currentCleaningId === c.id) {
          // 冲洗结束后的实际空置观测
          c.rinseEndedAt = c.rinseEndedAt ?? rec.at;
        }
      }
    } else if (rec.state === 'flush-open') {
      suite.vacantSince = null;
      if (rec.proof && this.cleanings.has(rec.proof)) {
        const c = this.cleanings.get(rec.proof);
        c.flushOpenAt = rec.at;
        suite.status = 'cleaning';
        suite.currentCleaningId = c.id;
      }
    }
    return { ok: true, key, kind: 'door' };
  }

  _proofHasWater(proof) {
    const l = this.proofLedger.get(proof);
    return !!l && (l.confirmedMl > 0 || l.attributedMl > 0);
  }

  _ingestCounter(rec, key) {
    const suite = [...this.suites.values()].find((s) => s.meter === rec.meter);
    if (!suite) throw new DecisionError('METER_UNKNOWN', `未知计量器 ${rec.meter}`, { meter: rec.meter });

    const bootKey = `${rec.meter}:${rec.boot}`;
    if (!this.bootReports.has(bootKey)) this.bootReports.set(bootKey, new Map());
    const boot = this.bootReports.get(bootKey);
    boot.set(rec.seq, rec);

    this.log('counter-report', {
      key, meter: rec.meter, boot: rec.boot, seq: rec.seq, at: rec.at,
      reading: rec.reading, receiveAt: rec.receiveAt ?? null,
    });

    // 同 boot 内找 seq 最大的前驱；跨 boot 绝不作差。
    let prev = null;
    for (const [seq, r] of boot) {
      if (seq < rec.seq && (!prev || seq > prev.seq)) prev = r;
    }

    if (!prev) {
      // 新 boot 首条：只是起点检查点。起点是否为 0 / 保留值未知，
      // 不能把 reading*pulseMl 当成重启后耗水，也不能与旧 boot 末值求差。
      this.log('meter-boot-baseline', {
        meter: rec.meter, boot: rec.boot, seq: rec.seq, at: rec.at, reading: rec.reading,
        note: '新 boot 起点未知，登记基线但不计耗水',
      });
      return { ok: true, key, kind: 'counter', baseline: true, boot: rec.boot };
    }

    const pulses = unwrapPulseDelta(prev.reading, rec.reading, U16_MODULUS);
    const volumeMl = round1(pulses * (suite.pulseMl ?? 1));
    const m = {
      id: `M${++this._mid}`,
      kind: 'counter',
      meter: rec.meter,
      suite: suite.id,
      boot: rec.boot,
      seq: rec.seq,
      from: prev.at,
      to: rec.at,
      pulses,
      volumeMl,
      wrap: rec.reading < prev.reading,
      prevReading: prev.reading,
      reading: rec.reading,
      receivedAt: this.now,
      key,
      attribution: null,
    };
    this.measurements.push(m);
    this._attributeMeasurement(m);

    // 门禁证据刷新：预约已有计量归属即视为“实际开水证据”。
    for (const [proof, l] of this.proofLedger) {
      const b = this.bookings.get(proof);
      if (b && b.assignment?.suite === suite.id && (l.confirmedMl > 0 || l.attributedMl > 0)) {
        b.evidence.water = true;
      }
    }
    return { ok: true, key, kind: 'counter', measurementId: m.id, volumeMl, pulses, wrap: m.wrap, attribution: m.attribution };
  }

  _ingestSegment(rec, key) {
    const suite = this.suites.get(rec.suite);
    if (!suite) throw new DecisionError('SUITE_NOT_FOUND', `分段记录引用未知套间 ${rec.suite}`);
    if (suite.meter !== rec.meter) {
      throw new DecisionError('METER_SUITE_MISMATCH', `计量器 ${rec.meter} 不属于套间 ${rec.suite}`);
    }
    if (rec.sig) {
      const v = verifySegmentSignature(rec);
      if (!v.ok) {
        this.log('segment-bad-signature', { key, reason: v.reason });
        throw new DecisionError('SEGMENT_BAD_SIGNATURE', '分段用水凭据校验失败', { key, reason: v.reason });
      }
    }
    const proofKnown = this.bookings.has(rec.proof) || this.cleanings.has(rec.proof);
    if (!proofKnown) {
      throw new DecisionError('SEGMENT_PROOF_UNKNOWN', `分段凭据 ${rec.proof} 不对应任何当前预约或清洁操作`, { proof: rec.proof });
    }
    const m = {
      id: `M${++this._mid}`,
      kind: 'segment',
      meter: rec.meter,
      suite: rec.suite,
      boot: rec.boot,
      seq: rec.seq,
      proof: rec.proof,
      from: rec.from ?? rec.at,
      to: rec.to ?? rec.at,
      volumeMl: Number(rec.amountMl),
      credentialed: !!rec.sig,
      sig: rec.sig ?? null,
      receivedAt: this.now,
      key,
      attribution: { status: 'credentialed', proof: rec.proof },
    };
    this.measurements.push(m);
    const l = this.ledger(rec.proof);
    l.confirmedMl = round1(l.confirmedMl + m.volumeMl);
    l.allocations.push({ measurementId: m.id, method: rec.sig ? 'credentialed-segment-signed' : 'credentialed-segment', volumeMl: m.volumeMl });
    const b = this.bookings.get(rec.proof);
    if (b) b.evidence.water = true;
    this.log('segment-credited', { key, proof: rec.proof, amountMl: m.volumeMl, signed: !!rec.sig });
    return { ok: true, key, kind: 'segment', measurementId: m.id, volumeMl: m.volumeMl };
  }

  _ingestPlant(rec, key) {
    const report = {
      kind: 'plant', at: rec.at,
      hotMl: Number(rec.hotMl), tankMl: Number(rec.tankMl),
      rateMlPerSec: Number(rec.rateMlPerSec ?? this.curveRateAt(rec.at)),
      source: rec.source ?? 'controller',
    };
    this.plant.reports.push(report);
    this.log('plant-report', key ? { key, ...report } : report);
    return { ok: true, key, kind: 'plant', report };
  }

  _ingestDeviceEvent(rec, key) {
    const ev = { at: rec.at, suite: rec.suite ?? null, type: rec.type, severity: rec.severity ?? 'info', detail: rec.detail ?? null };
    this.incidents.push(ev);
    this.log('device-event', { key, ...ev });
    if (rec.suite && (rec.type === 'meter-reboot' || rec.type === 'meter-fault' || rec.type === 'shower-fault')) {
      const s = this.getSuite(rec.suite);
      // 设备故障只登记事件；是否临时停用由值班员决定（也可由流程调用 suspend）。
      s.doorState = s.doorState; // no-op 保持显式
    }
    return { ok: true, key, kind: 'device-event', event: ev };
  }

  /**
   * 把一条旧模块累计差值按“测量区间”分配到可解释的操作时段。
   * 规则：
   *  - 区间完全落在单个操作内 -> 确认为该操作实测；
   *  - 只与单个已知操作相交（窗外是确认空置/无其他用水操作）-> 归属该操作但标记跨边界；
   *  - 同时跨多个操作 / 无操作可解释 -> 不强行分配，进入未归属/候选范围。
   * 到达时间（receiveAt）不参与归属。
   */
  _attributeMeasurement(m) {
    const intervals = this._operationIntervals(m.suite);
    const hits = intersectIntervals(m.from, m.to, intervals);

    if (hits.length === 0) {
      m.attribution = { status: 'unattributed', reason: '测量区间内没有可解释的用水操作', candidates: [] };
      const l = this.ledger('__unattributed__');
      l.pending.push({ measurementId: m.id, volumeMl: m.volumeMl, reason: m.attribution.reason });
      this.log('meter-unattributed', { measurementId: m.id, span: [m.from, m.to], volumeMl: m.volumeMl });
      return m.attribution;
    }

    if (hits.length === 1) {
      const h = hits[0];
      const contained = m.from >= h.start && m.to <= h.end;
      const method = contained ? 'counter-contained' : 'counter-single-window-straddle';
      const l = this.ledger(h.proof);
      if (contained) {
        l.confirmedMl = round1(l.confirmedMl + m.volumeMl);
      } else {
        l.attributedMl = round1(l.attributedMl + m.volumeMl);
      }
      l.allocations.push({
        measurementId: m.id, method, volumeMl: m.volumeMl,
        span: [m.from, m.to], operation: [h.start, h.end], overlapSec: h.overlapSec,
      });
      m.attribution = {
        status: contained ? 'confirmed' : 'attributed-straddled',
        proof: h.proof, method, overlapSec: h.overlapSec,
        operationSpan: [h.start, h.end],
        note: contained
          ? '差值区间完全处于该操作时段内'
          : '差值区间跨越操作边界，但区间内只有该操作是可解释用水源；无法在区间内再切分，按整段归属并保留跨边界标记',
      };
      this.log('meter-attributed', {
        measurementId: m.id, proof: h.proof, volumeMl: m.volumeMl, method, wrap: m.wrap,
      });
      return m.attribution;
    }

    // 多操作相交：不能凭差值猜归属
    const candidates = hits.map((h) => h.proof);
    m.attribution = {
      status: 'ambiguous',
      reason: '同一累计差值跨越多个操作时段，无法按最后差值切分',
      candidates,
      overlaps: hits.map((h) => ({ proof: h.proof, overlapSec: h.overlapSec })),
    };
    for (const proof of candidates) {
      const l = this.ledger(proof);
      l.pending.push({ measurementId: m.id, volumeMl: m.volumeMl, reason: m.attribution.reason, candidates });
    }
    const u = this.ledger('__unattributed__');
    u.pending.push({ measurementId: m.id, volumeMl: m.volumeMl, reason: 'ambiguous', candidates });
    this.log('meter-ambiguous', { measurementId: m.id, volumeMl: m.volumeMl, candidates });
    return m.attribution;
  }

  _operationIntervals(suiteId) {
    const out = [];
    for (const b of this.bookings.values()) {
      if (b.assignment?.suite !== suiteId && b._assignedSuite !== suiteId) continue;
      const start = b.evidence.doorAt ?? b.startedAt ?? b.acceptedAt;
      if (start == null) continue;
      const end = b.evidence.doorEmptyAt ?? b.endedAt ?? this.now;
      out.push({ proof: b.id, kind: 'booking', start, end: Math.max(end, start) });
    }
    for (const c of this.cleanings.values()) {
      if (c.suite !== suiteId || c.startedAt == null) continue;
      const start = c.flushOpenAt ?? c.startedAt;
      const end = c.rinseEndedAt ?? c.completedAt ?? this.now;
      out.push({ proof: c.id, kind: 'cleaning', start, end: Math.max(end, start) });
    }
    return out;
  }

  // ---------- 台架 / 资源诚实视图 ----------

  resourceView(at = this.now) {
    const anchor = this.latestPlantReport();
    const anchorAt = anchor?.at ?? 0;
    const anchorTank = anchor?.tankMl ?? this.plant.tankMl;
    const anchorHot = anchor?.hotMl ?? this.plant.hotMl;

    // 锚点之后才发生的计量水量（用测量区间末端作发生时点）。
    let measuredAfterAnchor = 0;
    let meterTotal = 0;
    const bySuite = {};
    for (const m of this.measurements) {
      meterTotal += m.volumeMl;
      bySuite[m.suite] = round1((bySuite[m.suite] ?? 0) + m.volumeMl);
      if (m.to > anchorAt) measuredAfterAnchor += m.volumeMl;
    }
    const estimatedRemaining = round1(anchorTank - measuredAfterAnchor);
    const plantDepletion = round1((this.plant.reports[0]?.tankMl ?? anchorTank) - anchorTank);
    // 台架液位累计消耗 - 计量累计实测：正值表示有水量离开台架但未被计量差值覆盖
    // （旧模块回绕/重启基线/晚到缺口）；绝不把它当作 0。
    const meterReconciliationGapMl = round1(plantDepletion - meterTotal);

    const projectedHotNow = round1(anchorHot + (this.plant.heatOn ? this.curveRecovery(anchorAt, at) : 0));

    const unresolved = [];
    for (const [proof, l] of this.proofLedger) {
      if (proof === '__unattributed__') continue;
      if (l.pending.length) {
        unresolved.push({
          proof,
          pendingMl: round1(l.pending.reduce((n, p) => n + p.volumeMl, 0)),
          items: l.pending,
        });
      }
    }
    const unattributedLedger = this.proofLedger.get('__unattributed__');
    const unattributedMl = round1(unattributedLedger?.pending.reduce((n, p) => n + p.volumeMl, 0) ?? 0);

    return {
      asOf: at,
      heatOn: this.plant.heatOn,
      heatCommandAt: this.plant.heatCommandAt,
      hot: {
        anchorAt,
        actualMl: anchorHot, // 热水控制器实报
        rateMlPerSec: anchor?.rateMlPerSec ?? this.curveRateAt(at),
        projectedNowMl: projectedHotNow,
        curve: this.plant.heatCurve,
      },
      tank: {
        initialMl: this.plant.reports[0]?.tankMl ?? this.plant.tankMl,
        anchorAt,
        controllerActualMl: anchorTank, // 液位控制器实报的总体余量
        measuredAfterAnchorMl: round1(measuredAfterAnchor),
        estimatedRemainingMl: estimatedRemaining,
        controllerDepletionMl: plantDepletion,
        meterMeasuredTotalMl: round1(meterTotal),
        // 计量累计与台架液位的差额：可能落在重启/回绕/晚到覆盖缺口里，绝不当 0。
        meterReconciliationGapMl,
      },
      bySuiteMeteredMl: bySuite,
      unattributedMl,
      unresolvedByProof: unresolved,
      note: '剩余水量以台架控制器实报液位为锚；旧计量未知/晚到部分保留为区间与差额，不按 0 消耗处理。',
    };
  }

  /** 预约在当前操作事实下的消耗与承诺视图。 */
  bookingUsage(b) {
    const l = this.proofLedger.get(b.id) ?? { confirmedMl: 0, attributedMl: 0, allocations: [], pending: [] };
    // 覆盖缺口：服务区间内没有任何计量差值覆盖的时间段（仅 counter 套间需要强调）。
    const suite = b.assignment?.suite ? this.suites.get(b.assignment.suite) : null;
    const coverageGaps = [];
    if (suite?.mode === 'counter') {
      const svcStart = b.evidence.doorAt ?? b.startedAt ?? b.assignment?.start;
      const svcEnd = b.evidence.doorEmptyAt ?? b.endedAt ?? this.now;
      if (svcStart != null) {
        const spans = this.measurements
          .filter((m) => m.suite === suite.id && m.kind === 'counter')
          .map((m) => [m.from, m.to])
          .sort((a, c) => a[0] - c[0]);
        let cursor = svcStart;
        for (const [f, t] of spans) {
          if (f > cursor) coverageGaps.push({ from: cursor, to: Math.min(f, svcEnd), sec: Math.max(0, Math.min(f, svcEnd) - cursor) });
          cursor = Math.max(cursor, t);
          if (cursor >= svcEnd) break;
        }
        if (cursor < svcEnd) coverageGaps.push({ from: cursor, to: svcEnd, sec: svcEnd - cursor });
      }
    }
    return {
      confirmedMl: round1(l.confirmedMl),
      attributedMl: round1(l.attributedMl),
      measuredTotalMl: round1(l.confirmedMl + l.attributedMl),
      pendingRange: l.pending.map((p) => ({ ...p })),
      coverageGaps,
      commitmentMl: b.minimumMl,
      hotCommitmentMl: b.hotMinimumMl,
      preserved: b.state === 'active' || b.state === 'ended',
    };
  }

  // ---------- 可兑现性评估（受理 / 改派 / 移动共用） ----------

  /**
   * 评估一个预约在某套间、某时段能否被诚实兑现。
   * 不修改状态（除非 tick 时钟）。返回 { feasible, checks, water, hot, room, ... }。
   */
  assess(opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    let terms = opts.terms ?? null;
    let booking = null;
    if (opts.bookingId) {
      booking = this.getBooking(opts.bookingId);
      terms = terms ?? {
        id: booking.id, guest: booking.guest, suites: booking.suites,
        window: booking.window, minimumMl: booking.minimumMl,
        hotMinimumMl: booking.hotMinimumMl, moveWithin: booking.moveWithin,
      };
    }
    if (!terms) throw new DecisionError('ASSESS_NO_TERMS', '评估需要预约条款或 bookingId');
    const suiteId = opts.suite ?? terms.suites?.[0];
    if (!suiteId) throw new DecisionError('ASSESS_NO_SUITE', '未指定评估套间');
    const suite = this.getSuite(suiteId);

    const start = Number(opts.start ?? terms.start ?? terms.window?.[0] ?? at);
    const end = Number(opts.end ?? terms.end ?? terms.window?.[1] ?? start + 300);
    const candidateId = booking?.id ?? terms.id ?? 'candidate';
    const pending = opts.pending ?? []; // 批量规划中已选定但尚未落库的联合承诺

    const checks = [];
    const pushCheck = (key, ok, detail, extra = {}) => checks.push({ key, ok, detail, ...extra });

    // 1) 合同可接受套间
    const acceptable = !terms.suites || terms.suites.length === 0 || terms.suites.includes(suiteId);
    pushCheck('suite-acceptable', acceptable,
      acceptable ? `${suiteId} 在旅客可接受套间列表内` : `${terms.id} 只接受 ${terms.suites.join('/')}，不能改派到 ${suiteId}`);

    // 2) 套间停用 / 故障
    const suspended = suite.status === 'suspended';
    pushCheck('suite-active', !suspended,
      suspended ? `套间 ${suiteId} 自 ${suite.suspendedAt}s 起临时停用：${suite.suspendReason ?? ''}` : `套间 ${suiteId} 处于 ${suite.status} 状态，可排程`);

    // 3) 房间日历冲突（已受理/进行中的预约 + 进行中清洁 + 批量规划中的待落位承诺）
    const conflicts = [];
    for (const b of this.bookings.values()) {
      if (b.id === candidateId && b.state !== 'requested') continue; // 已受理的同一预约按现有安排看待
      const a = b.assignment;
      if (!a || a.suite !== suiteId) continue;
      if (b.state === 'cancelled') continue;
      if (overlap(start, end, a.start, a.end) > 0) {
        conflicts.push({ type: 'booking', id: b.id, interval: [a.start, a.end], state: b.state });
      }
    }
    for (const p of pending) {
      if (p.suite !== suiteId || p.id === candidateId) continue;
      if (overlap(start, end, p.start, p.end) > 0) {
        conflicts.push({ type: 'pending-bulk', id: p.id, interval: [p.start, p.end] });
      }
    }
    for (const c of this.cleanings.values()) {
      if (c.suite !== suiteId || c.status === 'completed') continue;
      const cs = c.startedAt ?? at;
      const ce = c.rinseEndedAt ?? c.completedAt ?? Math.max(end, cs);
      if (overlap(start, end, cs, ce) > 0) conflicts.push({ type: 'cleaning', id: c.id, interval: [cs, ce] });
    }
    pushCheck('room-calendar', conflicts.length === 0,
      conflicts.length ? `时段与既有安排冲突：${conflicts.map((c) => `${c.type}:${c.id}[${c.interval}]`).join('；')}` : `[${start},${end}] 套间日历无冲突`,
      { conflicts });

    // 4) 换客清洁条件：候选开始前，上一段客人服务结束后必须有“冲洗+空置持续+独立核验”。
    //    既覆盖当前已是 dirty 的套间，也覆盖“现在还在服务、但候选排在其后”的未来交接。
    let requiredCleaning = null;
    const lastClean = [...this.cleanings.values()]
      .filter((c) => c.suite === suiteId && c.status === 'completed')
      .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))[0] ?? null;
    const activeClean = [...this.cleanings.values()].find((c) => c.suite === suiteId && c.status !== 'completed');

    let usageEnd = null;
    let usageProof = null;
    const considerEnd = (t, proof) => {
      if (t != null && Number.isFinite(Number(t)) && (usageEnd == null || Number(t) > usageEnd)) {
        usageEnd = Number(t); usageProof = proof;
      }
    };
    if (suite.lastUsedBookingId) {
      const lb = this.bookings.get(suite.lastUsedBookingId);
      considerEnd(lb?.endedAt ?? lb?.evidence.doorEmptyAt ?? lb?.assignment?.end, suite.lastUsedBookingId);
    }
    for (const b of this.bookings.values()) {
      const a = b.assignment;
      if (!a || a.suite !== suiteId || b.state === 'cancelled') continue;
      if (b.id === candidateId && b.state !== 'requested') continue; // 移动自身的旧排程不与自己冲突
      const endT = b.endedAt ?? b.evidence.doorEmptyAt
        ?? (b.state === 'active' || b.state === 'accepted' ? a.end : null);
      if (endT != null && endT <= start + 1) considerEnd(endT, b.id);
    }
    const cleanCoversUsage = !!(lastClean && (lastClean.completedAt ?? 0) >= (usageEnd ?? 0));

    if (activeClean) {
      requiredCleaning = { cleanId: activeClean.id, cleanMinMl: suite.cleanMinMl, status: activeClean.status, chargeAt: activeClean.startedAt };
      pushCheck('cleaning-before-use', true, `套间 ${suiteId} 已有清洁工单 ${activeClean.id}（${activeClean.status}）`);
    } else if (usageEnd != null && !cleanCoversUsage) {
      const earliestReady = usageEnd + this.cleanRinseSec + suite.emptySec + 10;
      requiredCleaning = {
        cleanId: null, cleanMinMl: suite.cleanMinMl, earliestReadyAt: earliestReady,
        usageEnd, usageProof, chargeAt: usageEnd + 1, emptySec: suite.emptySec,
      };
      pushCheck('cleaning-before-use', start >= earliestReady,
        `套间 ${suiteId} 上一位客人 ${usageProof} 于 ${usageEnd}s 结束后，须先完成冲洗(${suite.cleanMinMl}mL)+空置持续(${suite.emptySec}s)+独立核验，最早约 ${earliestReady}s 可再受理；拟开始 ${start}s`,
        { earliestReadyAt: earliestReady, usageEnd, usageProof });
    } else {
      pushCheck('cleaning-before-use', true, `套间 ${suiteId} 清洁确认覆盖最近使用，可直接排程`);
    }

    // 5) 共享水量 / 热水时间线仿真
    const timeline = this._buildResourceTimeline(at, candidateId, {
      candidate: { start, end, minimumMl: Number(terms.minimumMl), hotMinimumMl: Number(terms.hotMinimumMl), id: candidateId },
      requiredCleaning,
      pending,
    });
    const water = this._simulateWater(timeline.charges, timeline.anchor);
    const hot = this._simulateHot(timeline.charges, timeline.anchor, start);

    pushCheck('shared-water', water.ok,
      water.ok
        ? `共享总水量时间线最低余额 ${round1(water.minBalanceMl)}mL，候选段后余额 ${round1(water.endBalanceMl)}mL`
        : `共享水量不足：在 ${water.blocking?.label ?? water.blockingAt}s  charge ${water.blocking?.water ?? 0}mL 后余额 ${round1(water.minBalanceMl)}mL`,
      water);
    pushCheck('shared-hot', hot.ok,
      hot.ok
        ? `热水控制器实报锚点 ${timeline.anchor.hotMl}mL@${timeline.anchor.at}s（${timeline.anchor.rateMlPerSec}mL/s）；候选开始 ${start}s 预计可用热水 ${round1(hot.hotAtCandidateStartMl)}mL ≥ ${terms.hotMinimumMl}`
        : `热水不足：候选开始 ${start}s 预计 ${round1(hot.hotAtCandidateStartMl)}mL < 承诺 ${terms.hotMinimumMl}mL（加热指令本身不增加水量）`,
      hot);

    const feasible = checks.every((c) => c.ok);
    return {
      feasible,
      at,
      bookingId: candidateId,
      suite: suiteId,
      schedule: { start, end },
      checks,
      water: { ...water, anchor: timeline.anchor },
      hot: { ...hot, anchor: timeline.anchor },
      requiredCleaning,
      resourceView: this.resourceView(at),
    };
  }

  /** 构造未来资源扣费时间线（不含候选时由 assess 注入候选）。 */
  _buildResourceTimeline(at, candidateId, extra) {
    const anchorReport = this.latestPlantReport();
    const anchor = anchorReport
      ? { at: anchorReport.at, tankMl: anchorReport.tankMl, hotMl: anchorReport.hotMl, rateMlPerSec: anchorReport.rateMlPerSec }
      : { at: 0, tankMl: this.plant.tankMl, hotMl: this.plant.hotMl, rateMlPerSec: 0 };
    const charges = [];

    // 锚点之后已发生的计量实测（迟到但 to 早于锚点的不重复扣——台架实报已含）。
    for (const m of this.measurements) {
      if (m.to > anchor.at) {
        charges.push({ t: m.to, label: `计量实测 ${m.id}/${m.proof ?? m.suite}`, water: m.volumeMl, hot: round1(m.volumeMl * this.hotRatio) });
      }
    }

    // 已受理未开始：全额最低保障作为未来需求。
    for (const b of this.bookings.values()) {
      if (b.id === candidateId) continue;
      if (b.state === 'accepted' && b.assignment) {
        charges.push({ t: b.assignment.start, label: `${b.id} 已受理保障`, water: b.minimumMl, hot: b.hotMinimumMl });
      } else if (b.state === 'active') {
        const l = this.ledger(b.id);
        const used = l.confirmedMl + l.attributedMl;
        const waterRem = Math.max(0, b.minimumMl - used);
        const hotRem = Math.max(0, b.hotMinimumMl - used * this.hotRatio);
        // 已开始预约：保留当期承诺的剩余部分 + 未确认范围上限（保守立即预留）。
        const pendingHigh = l.pending.reduce((n, p) => n + p.volumeMl, 0);
        charges.push({ t: at, label: `${b.id} 进行中剩余承诺+未确认范围`, water: round1(waterRem + pendingHigh), hot: round1(hotRem) });
      }
    }

    // 清洁工单：未完成的冲洗还差多少必要水量。
    for (const c of this.cleanings.values()) {
      if (c.status === 'completed') continue;
      const l = this.ledger(c.id);
      const measured = l.confirmedMl + l.attributedMl;
      const remain = Math.max(0, c.cleanMinMl - measured);
      if (remain > 0) {
        charges.push({ t: c.rinseEndedAt ?? c.startedAt ?? at, label: `清洁 ${c.id} 必要冲洗缺口`, water: remain, hot: round1(remain * this.hotRatio) });
      }
    }

    // 评估引出的“需要先清洁”义务。
    if (extra.requiredCleaning) {
      const rc = extra.requiredCleaning;
      const l = rc.cleanId ? this.ledger(rc.cleanId) : null;
      const measured = l ? l.confirmedMl + l.attributedMl : 0;
      const remain = Math.max(0, rc.cleanMinMl - measured);
      if (remain > 0) {
        const chargeT = rc.chargeAt ?? (rc.earliestReadyAt ? at + 5 : at);
        charges.push({ t: chargeT, label: `候选前清洁冲洗 ${rc.cleanMinMl}mL`, water: remain, hot: round1(remain * this.hotRatio) });
      }
    }

    // 批量规划中已选定的联合承诺（尚未落库）。
    for (const p of extra.pending ?? []) {
      if (p.id === candidateId) continue;
      charges.push({ t: p.start, label: `同批 ${p.id} 保障`, water: p.minimumMl, hot: p.hotMinimumMl });
    }

    // 候选预约自身的保障。
    if (extra.candidate) {
      charges.push({
        t: extra.candidate.start,
        label: `候选 ${extra.candidate.id} 最低保障`,
        water: extra.candidate.minimumMl,
        hot: extra.candidate.hotMinimumMl,
        candidate: true,
      });
    }

    charges.sort((a, b) => a.t - b.t || (a.candidate ? 1 : -1));
    return { anchor, charges };
  }

  _simulateWater(charges, anchor) {
    let bal = anchor.tankMl;
    let min = bal;
    let blocking = null;
    const trace = [];
    for (const ch of charges) {
      bal = round1(bal - ch.water);
      trace.push({ t: ch.t, label: ch.label, chargeMl: ch.water, balanceMl: bal });
      if (bal < min) { min = bal; if (bal < 0 && !blocking) blocking = ch; }
    }
    return { ok: bal >= -1e-6 && min >= -1e-6, endBalanceMl: round1(bal), minBalanceMl: round1(min), blocking, trace: trace.slice(-12) };
  }

  _simulateHot(charges, anchor, candidateStart) {
    let bal = anchor.hotMl;
    let curT = anchor.at;
    let min = bal;
    let blocking = null;
    let hotAtCandidateStart = null;
    const trace = [];
    for (const ch of charges) {
      const rec = this.plant.heatOn ? this.curveRecovery(curT, ch.t) : 0;
      bal = round1(bal + rec);
      curT = ch.t;
      if (ch.candidate) hotAtCandidateStart = round1(bal);
      bal = round1(bal - ch.hot);
      trace.push({ t: ch.t, label: ch.label, recoveryMl: round1(rec), chargeHotMl: ch.hot, balanceHotMl: bal });
      if (bal < min) { min = bal; if (bal < 0 && !blocking) blocking = ch; }
    }
    if (hotAtCandidateStart == null) {
      hotAtCandidateStart = round1(bal + (this.plant.heatOn ? this.curveRecovery(curT, candidateStart) : 0));
    }
    return { ok: min >= -1e-6 && hotAtCandidateStart != null && hotAtCandidateStart >= 0, endBalanceMl: round1(bal), minBalanceMl: round1(min), hotAtCandidateStartMl: hotAtCandidateStart, blocking, trace: trace.slice(-12) };
  }

  /**
   * 批量受理一组相互竞争的安排：先在不落库的前提下逐条贪心落位并做联合时间线
   * 评估（pending 计入日历与资源），任一不过则整组拒绝、状态不变；全部可行后原子落位。
   */
  acceptBulk(ids, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    const pending = [];
    const plan = [];
    let failure = null;
    for (const id of ids) {
      const b = this.getBooking(id);
      if (b.state !== 'requested') throw new DecisionError('BOOKING_NOT_REQUESTED', `${id} 状态为 ${b.state}，不能批量受理`, { id, state: b.state });
      const start = opts.starts?.[id] ?? b.window[0];
      const end = opts.ends?.[id] ?? b.window[1];
      let chosen = null;
      let lastAssessment = null;
      for (const suiteId of b.suites) {
        const a = this.assess({ bookingId: id, suite: suiteId, start, end, at, pending });
        lastAssessment = a;
        if (a.feasible) { chosen = suiteId; break; }
      }
      if (!chosen) {
        failure = { id, assessment: lastAssessment };
        break;
      }
      pending.push({ id, suite: chosen, start, end, minimumMl: b.minimumMl, hotMinimumMl: b.hotMinimumMl });
      plan.push({ id, suite: chosen, start, end });
    }
    if (failure) {
      this.log('bulk-rejected', { ids, at, failedAt: failure.id, checks: failure.assessment?.checks });
      throw new DecisionError('BULK_INFEASIBLE',
        `竞争安排无法同时兑现：${failure.id} 在可接受套间均未通过资源/日历评估（加热指令不能替代实际热水与水量）`,
        { ids, at, failedAt: failure.id, assessment: failure.assessment });
    }
    for (const p of plan) {
      this._applyAccept(this.getBooking(p.id), p.suite, p.start, p.end, at);
    }
    this.log('bulk-accepted', { ids, plan, at });
    return { ok: true, at, plan };
  }

  // ---------- 服务员操作 ----------

  createBooking(input) {
    const id = input.id;
    if (!id) throw new DecisionError('BOOKING_ID_REQUIRED', '预约需要 id');
    if (this.bookings.has(id)) throw new DecisionError('BOOKING_EXISTS', `预约 ${id} 已存在`);
    const window = input.window;
    if (!Array.isArray(window) || window.length !== 2 || !(window[1] > window[0])) {
      throw new DecisionError('BAD_WINDOW', '时段 window 必须是 [开始, 结束] 且结束晚于开始');
    }
    const suites = input.suites ?? [];
    if (!Array.isArray(suites) || !suites.length || suites.some((s) => !this.suites.has(s))) {
      throw new DecisionError('BAD_SUITES', '可接受套间列表无效');
    }
    for (const s of suites) this.getSuite(s);
    if (!(Number(input.minimumMl) >= 0) || !(Number(input.hotMinimumMl) >= 0)) {
      throw new DecisionError('BAD_MINIMUM', '最低保障水量无效');
    }
    let moveWithin = input.moveWithin ?? null;
    if (moveWithin) {
      if (moveWithin[0] < window[0] || moveWithin[1] > window[1] || moveWithin[1] <= moveWithin[0]) {
        throw new DecisionError('BAD_MOVE_WINDOW', '可改动窗口必须落在约定时段内且顺序正确');
      }
    }
    const b = this._initBooking({
      id, guest: input.guest ?? null, suites, window,
      minimumMl: Number(input.minimumMl), hotMinimumMl: Number(input.hotMinimumMl), moveWithin,
    });
    this.bookings.set(id, b);
    this.log('booking-created', { id, ...b });
    return b;
  }

  _applyAccept(b, suiteId, start, end, at) {
    b.state = 'accepted';
    b.assignment = { suite: suiteId, start, end };
    b.acceptedAt = at;
    b.history.push({ at, action: 'accept', suite: suiteId, start, end });
    this.log('booking-accepted', { id: b.id, suite: suiteId, start, end, at });
    return b;
  }

  acceptBooking(id, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    const b = this.getBooking(id);
    if (b.state !== 'requested') {
      throw new DecisionError('BOOKING_NOT_REQUESTED', `${id} 当前状态 ${b.state}，不能受理`, { state: b.state });
    }
    const suiteId = opts.suite ?? b.suites[0];
    const start = Number(opts.start ?? b.window[0]);
    const end = Number(opts.end ?? b.window[1]);
    if (start < b.window[0] || end > b.window[1] || end <= start) {
      throw new DecisionError('SCHEDULE_OUT_OF_WINDOW', `排程 [${start},${end}] 超出约定时段 ${b.window}`);
    }
    const assessment = this.assess({ bookingId: id, suite: suiteId, start, end, at });
    if (opts.dryRun) return { dryRun: true, assessment };
    if (!assessment.feasible) {
      this.log('accept-rejected', { id, suite: suiteId, at, checks: assessment.checks });
      throw new DecisionError('ACCEPT_INFEASIBLE', `预约 ${id} 无法在 ${suiteId} 兑现：${assessment.checks.filter((c) => !c.ok).map((c) => c.detail).join('；')}`, { assessment });
    }
    this._applyAccept(b, suiteId, start, end, at);
    return { ok: true, booking: b, assessment };
  }

  startBooking(id, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    const b = this.getBooking(id);
    if (b.state !== 'accepted') throw new DecisionError('BOOKING_NOT_ACCEPTED', `${id} 状态 ${b.state}，不能启停受理`);
    b.state = 'active';
    b.startedAt = at;
    b.history.push({ at, action: 'start', operator: opts.operator ?? null });
    const s = this.getSuite(b.assignment.suite);
    s.status = 'in-use';
    s.currentBookingId = b.id;
    this.log('booking-started', { id, suite: s.id, at, operator: opts.operator ?? null, doorEvidence: !!b.evidence.doorAt });
    return b;
  }

  endBooking(id, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    const b = this.getBooking(id);
    if (b.state !== 'active' && b.state !== 'accepted') {
      throw new DecisionError('BOOKING_NOT_ACTIVE', `${id} 状态 ${b.state}，不能人工结束`);
    }
    b.state = 'ended';
    b.endedAt = at;
    b.history.push({ at, action: 'manual-end', operator: opts.operator ?? null });
    const s = this.getSuite(b.assignment.suite);
    if (s.currentBookingId === b.id) s.currentBookingId = null;
    s.status = 'dirty';
    s.lastUsedBookingId = b.id;
    this.log('booking-ended', { id, suite: s.id, at, manual: true, usage: this.bookingUsage(b) });
    return b;
  }

  /** 过期处理：无门禁+无实际开水证据可取消；已开始则必须保留承诺与未确认范围。 */
  processExpiry(id, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    const b = this.getBooking(id);
    if (b.state === 'cancelled') return b;
    const deadline = b.window[1];
    if (at < deadline && !opts.force) {
      throw new DecisionError('NOT_EXPIRED', `${id} 时段结束于 ${deadline}s，当前 ${at}s 尚未过期`);
    }
    const hasDoor = !!b.evidence.doorAt;
    const hasWater = !!b.evidence.water;
    const started = b.state === 'active' || b.state === 'ended' || hasDoor || hasWater;
    if (started) {
      const usage = this.bookingUsage(b);
      this.log('expiry-preserve-started', { id, at, hasDoor, hasWater, usage });
      throw new DecisionError('STARTED_PRESERVE',
        `${id} 已出现门禁/实际用水证据，不能按过期取消；须保留当期承诺 ${b.minimumMl}mL 与未确认消耗范围`,
        { booking: b, usage, hasDoor, hasWater });
    }
    b.state = 'cancelled';
    b.cancelReason = 'expired-no-evidence';
    b.history.push({ at, action: 'expire-cancel' });
    this.log('booking-expired-cancelled', { id, at });
    return b;
  }

  /** 移动未开始预约（可同时改派套间）。新开始时间必须落在 moveWithin 内。 */
  moveBooking(id, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    const b = this.getBooking(id);
    if (b.state !== 'accepted') {
      throw new DecisionError('MOVE_NOT_ALLOWED', `只有已受理未开始的预约可移动，${id} 当前 ${b.state}`);
    }
    if (b.evidence.doorAt || b.evidence.water) {
      throw new DecisionError('MOVE_NOT_ALLOWED', `${id} 已有门禁或用水证据，当期承诺须保留，不能移动`);
    }
    const suiteId = opts.suite ?? b.assignment.suite;
    if (!b.suites.includes(suiteId)) {
      throw new DecisionError('SUITE_NOT_ACCEPTABLE', `${id} 的可接受套间为 ${b.suites.join('/')}，不能改派到 ${suiteId}`);
    }
    const start = Number(opts.start ?? b.assignment.start);
    const end = Number(opts.end ?? b.assignment.end);
    if (start < b.window[0] || end > b.window[1] || end <= start) {
      throw new DecisionError('SCHEDULE_OUT_OF_WINDOW', `新排程 [${start},${end}] 超出约定时段 ${b.window}`);
    }
    if (b.moveWithin && (start < b.moveWithin[0] || start > b.moveWithin[1])) {
      throw new DecisionError('MOVE_WINDOW_VIOLATION', `移动后的开始 ${start}s 不在可改动窗口 ${b.moveWithin} 内`);
    }
    const assessment = this.assess({ bookingId: id, suite: suiteId, start, end, at });
    if (opts.dryRun) return { dryRun: true, assessment, current: b.assignment };
    if (!assessment.feasible) {
      throw new DecisionError('MOVE_INFEASIBLE', `移动/改派不可兑现：${assessment.checks.filter((c) => !c.ok).map((c) => c.detail).join('；')}`, { assessment });
    }
    const old = { ...b.assignment };
    b.assignment = { suite: suiteId, start, end };
    b.history.push({ at, action: 'move', from: old, to: b.assignment, reason: opts.reason ?? null });
    this.log('booking-moved', { id, from: old, to: b.assignment, at, reason: opts.reason ?? null });
    return { ok: true, booking: b, assessment };
  }

  // ---------- 套间停用 / 恢复 ----------

  suspendSuite(id, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    const s = this.getSuite(id);
    s.status = 'suspended';
    s.suspendedAt = at;
    s.suspendReason = opts.reason ?? '值班员临时停用';
    this.log('suite-suspended', { suite: id, at, reason: s.suspendReason });
    return s;
  }

  reprepareSuite(id, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    const s = this.getSuite(id);
    s.reprep = { at, note: opts.note ?? '实际重新准备完成', operator: opts.operator ?? null };
    this.log('suite-reprep', { suite: id, at, note: s.reprep.note });
    return s;
  }

  _hasDeviceActivitySince(suiteId, since) {
    if (this.measurements.some((m) => m.suite === suiteId && m.to >= since)) return true;
    const s = this.suites.get(suiteId);
    if (s.doorEvents.some((e) => e.at >= since)) return true;
    if (this.incidents.some((i) => i.suite === suiteId && i.at >= since)) return true;
    return false;
  }

  resumeSuite(id, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    const s = this.getSuite(id);
    if (s.status !== 'suspended') throw new DecisionError('NOT_SUSPENDED', `套间 ${id} 未处于停用状态（${s.status}）`);
    const lastClean = [...this.cleanings.values()].filter((c) => c.suite === id)
      .sort((a, b) => (b.completedAt ?? -1) - (a.completedAt ?? -1))[0];
    if (!lastClean || lastClean.status !== 'completed') {
      throw new DecisionError('RESUME_NEED_CLEANING', `恢复受理前必须取得 ${id} 的清洁完成确认`, { lastCleanId: lastClean?.id ?? null });
    }
    if (!s.reprep || s.reprep.at < (s.suspendedAt ?? 0)) {
      throw new DecisionError('RESUME_NEED_REPREP', `恢复受理前必须记录实际重新准备`);
    }
    if (!this._hasDeviceActivitySince(id, s.suspendedAt ?? 0)) {
      throw new DecisionError('RESUME_NEED_DEVICE_EVIDENCE', `停用后缺少设备实际上报，不能凭指令恢复`);
    }
    s.status = 'available';
    s.suspendedAt = null;
    s.suspendReason = null;
    this.log('suite-resumed', { suite: id, at, cleanId: lastClean.id, reprepAt: s.reprep.at });
    return s;
  }

  setHeat(on, opts = {}) {
    const at = this.tick(opts.at ?? this.now);
    this.plant.heatOn = !!on;
    if (on) this.plant.heatCommandAt = at;
    this.log('plant-heat-command', { on: !!on, at });
    return this.plant;
  }

  // ---------- 清洁终端流程 ----------

  startCleaning(input) {
    const at = this.tick(input.at ?? this.now);
    const id = input.id;
    if (!id) throw new DecisionError('CLEAN_ID_REQUIRED', '清洁工单需要 id（如 CL4）');
    if (this.cleanings.has(id)) throw new DecisionError('CLEAN_EXISTS', `清洁工单 ${id} 已存在`);
    const s = this.getSuite(input.suite);
    if (s.status === 'suspended') throw new DecisionError('SUITE_SUSPENDED', `套间 ${s.id} 已停用，不能新开清洁工单`);
    if (s.currentCleaningId) throw new DecisionError('CLEAN_ACTIVE', `套间 ${s.id} 已有进行中清洁 ${s.currentCleaningId}`);
    const c = {
      id, suite: s.id,
      cleanerId: input.cleanerId ?? 'cleaner',
      cleanShift: input.cleanShift ?? 'D1',
      status: 'active', // active | receipted | completed
      startedAt: at,
      flushOpenAt: null,
      vacantAt: null,
      rinseEndedAt: null,
      receipt: null,
      verify: null,
      completedAt: null,
    };
    this.cleanings.set(id, c);
    s.status = 'cleaning';
    s.currentCleaningId = id;
    this.log('cleaning-started', { id, suite: s.id, cleaner: c.cleanerId, shift: c.cleanShift, at });
    return c;
  }

  submitCleaningReceipt(id, input = {}) {
    const at = this.tick(input.at ?? this.now);
    const c = this._getCleaning(id);
    c.receipt = { by: input.cleanerId ?? c.cleanerId, at, note: input.note ?? null };
    if (c.status === 'active') c.status = 'receipted';
    this.log('cleaning-receipt', { id, by: c.receipt.by, at });
    return c;
  }

  /** 独立班次核验：实际空置持续 + 必要冲洗实测 + 清洁回执 + 核验人/班次独立。 */
  verifyCleaning(id, input = {}) {
    const at = this.tick(input.at ?? this.now);
    const c = this._getCleaning(id);
    const s = this.getSuite(c.suite);
    const checklist = [];
    const add = (key, ok, detail, extra = {}) => checklist.push({ key, ok, detail, ...extra });

    // 空置：取清洁开始后最后一次 empty 观测，且持续 emptySec，期间无 occupied。
    const emptyEvents = s.doorEvents.filter((e) => e.state === 'empty' && e.at >= c.startedAt);
    const vacantAt = c.vacantAt ?? (emptyEvents.length ? emptyEvents[emptyEvents.length - 1].at : null);
    const occupiedAfter = s.doorEvents.some((e) => e.state === 'occupied' && vacantAt != null && e.at > vacantAt);
    const vacantSec = vacantAt == null ? 0 : at - vacantAt;
    add('actual-vacancy', vacantAt != null && vacantSec >= s.emptySec && !occupiedAfter,
      vacantAt == null
        ? '没有实际空置（empty）门/占用传感器证据'
        : `实际空置自 ${vacantAt}s 起持续 ${vacantSec}s（要求 ${s.emptySec}s）${occupiedAfter ? '，期间出现占用' : ''}`,
      { vacantAt, vacantSec, requiredSec: s.emptySec });

    // 必要冲洗：只认可归属到本清洁工单的实测（凭据分段或完全/单窗口归属的累计差值）。
    const l = this.ledger(c.id);
    const rinseConfirmed = round1(l.confirmedMl);
    const rinseAttributed = round1(l.attributedMl);
    add('required-rinse', rinseConfirmed >= s.cleanMinMl,
      `归属 ${c.id} 的实测冲洗 ${rinseConfirmed}mL（另有跨边界归属 ${rinseAttributed}mL 仅参考），要求至少 ${s.cleanMinMl}mL；未确认待查 ${round1(l.pending.reduce((n, p) => n + p.volumeMl, 0))}mL`,
      { rinseConfirmedMl: rinseConfirmed, rinseAttributedMl: rinseAttributed, requiredMl: s.cleanMinMl });

    add('cleaner-receipt', !!c.receipt, c.receipt ? `清洁回执由 ${c.receipt.by} 于 ${c.receipt.at}s 提交` : '缺少清洁真实回执');

    const verifierId = input.verifierId ?? null;
    const verifyShift = input.verifyShift ?? null;
    const independent = !!verifierId && verifierId !== c.cleanerId && !!verifyShift && verifyShift !== c.cleanShift;
    add('independent-shift-check', independent,
      independent
        ? `核验人 ${verifierId}/${verifyShift} 独立于清洁人 ${c.cleanerId}/${c.cleanShift}`
        : `独立班次核验不满足：清洁 ${c.cleanerId}/${c.cleanShift}，核验 ${verifierId ?? '?'}/${verifyShift ?? '?'}（人或班次相同）`,
      { cleanerId: c.cleanerId, cleanShift: c.cleanShift, verifierId, verifyShift });

    const ok = checklist.every((x) => x.ok);
    c.verify = { by: verifierId, shift: verifyShift, at, checklist };
    if (!ok) {
      this.log('cleaning-verify-failed', { id, at, missing: checklist.filter((x) => !x.ok).map((x) => x.key) });
      throw new DecisionError('CLEANING_NOT_READY', `清洁 ${id} 核验未通过`, { checklist });
    }
    c.status = 'completed';
    c.completedAt = at;
    s.lastCleaningCompletedAt = at;
    if (s.currentCleaningId === c.id) s.currentCleaningId = null;
    if (s.status !== 'suspended') s.status = 'available';
    this.log('cleaning-completed', { id, suite: s.id, verifiedBy: verifierId, shift: verifyShift, at });
    return { ok: true, cleaning: c, checklist };
  }

  _getCleaning(id) {
    const c = this.cleanings.get(id);
    if (!c) throw new DecisionError('CLEAN_NOT_FOUND', `没有清洁工单 ${id}`);
    return c;
  }

  // ---------- 快照 / 查询 ----------

  bookingDetail(id) {
    const b = this.getBooking(id);
    const usage = this.bookingUsage(b);
    const suiteId = b.assignment?.suite ?? b.suites[0];
    let assessment = null;
    // 终态预约不再做“未来受理”评估，避免把已结束承诺重复计入时间线。
    if (b.state === 'requested' || b.state === 'accepted' || b.state === 'active') {
      try {
        assessment = this.assess({
          bookingId: id, suite: b.assignment?.suite ?? b.suites[0],
          start: b.assignment?.start ?? b.window[0],
          end: b.assignment?.end ?? b.window[1],
        });
      } catch { assessment = null; }
    }
    return { booking: b, usage, assessment, suiteStatus: this.suites.get(suiteId)?.status ?? null };
  }

  snapshot() {
    return {
      now: this.now,
      suites: [...this.suites.values()].map((s) => ({
        ...s,
        doorEvents: s.doorEvents.slice(-12),
      })),
      bookings: [...this.bookings.values()].map((b) => ({ ...b, usage: this.bookingUsage(b) })),
      cleanings: [...this.cleanings.values()].map((c) => ({ ...c })),
      plant: {
        heatOn: this.plant.heatOn,
        heatCommandAt: this.plant.heatCommandAt,
        curve: this.plant.heatCurve,
        lastReport: this.latestPlantReport(),
        reports: this.plant.reports.slice(-8),
      },
      resources: this.resourceView(),
      measurements: this.measurements.map((m) => ({ ...m })),
      ledger: [...this.proofLedger.entries()].map(([proof, l]) => ({ proof, ...l })),
      incidents: this.incidents,
      events: this.events.slice(-120),
    };
  }
}

function overlap(aStart, aEnd, bStart, bEnd) {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}
