// 车间演练脚本：两台套间的完整经历（旧机型 m1 回绕/重启/晚到归属 + 新机型 m2 凭据分段/重播）。
// 时间为虚拟秒轴。beats 由 bin/drill.mjs 驱动：先 tick 到 beat.at，再顺序执行 ops。
// 设备记录通过 bin/device-sim.mjs 的真实 TCP 连接逐行送入服务。

import { readFile } from 'node:fs/promises';
import { signSegment } from '../src/metering.mjs';

const seed = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'));

export const SEED_PATH = new URL('../data/inputs.json', import.meta.url).pathname;
export const TITLE = '双套间新旧计量回报差异 · 车间演练';

const curve = seed.plant.heatCurve;
const HOT_RATIO = 0.6; // 仿真台架模型：总用水中热水占比（仅用于热水控制器实报生成）

/** 物理真实流水（演练“上帝视角”）：设备回报是对它的不完美观测。 */
export const truthFlows = [
  { suite: 'A', proof: 'S50', from: 132, to: 189, amountMl: 920 },   // p4 两段差值 100+820
  { suite: 'A', proof: 'CL4', from: 243, to: 272, amountMl: 900 },  // 800 被 p5 差值确认；100 落在重启覆盖缺口
  { suite: 'A', proof: 'S52', from: 345, to: 410, amountMl: 2200 },  // p5 差值 1800+400
  { suite: 'A', proof: 'CL7', from: 418, to: 448, amountMl: 800 },   // p5 差值 800
  { suite: 'B', proof: 'CL5', from: 201, to: 220, amountMl: 690 },   // 种子凭据分段
  { suite: 'B', proof: 'S51', from: 272, to: 332, amountMl: 3300 },  // 三段签名凭据 1200+1150+950
  { suite: 'B', proof: 'CL6', from: 349, to: 366, amountMl: 650 },   // 签名凭据
  { suite: 'B', proof: 'S53', from: 502, to: 538, amountMl: 1750 },  // 两段签名凭据 900+850
];

function recoveryAt(t) {
  let total = 0;
  let cur = 0;
  for (const seg of curve) {
    const s = Math.max(cur, seg.start);
    const e = Math.min(t, seg.finish);
    if (e > s) total += (e - s) * seg.mlPerSec;
    cur = seg.finish;
  }
  const last = curve[curve.length - 1];
  if (t > last.finish) total += (t - last.finish) * last.mlPerSec;
  return total;
}

function rateAt(t) {
  for (const seg of curve) if (t >= seg.start && t < seg.finish) return seg.mlPerSec;
  return curve[curve.length - 1].mlPerSec;
}

const clamp01 = (x) => Math.min(1, Math.max(0, x));

/** 热水控制器在 t 时点的“实际”读数（由真实流水 + 热恢复曲线生成）。 */
export function plantReportAt(t) {
  let used = 0;
  let hotUsed = 0;
  for (const f of truthFlows) {
    const p = clamp01((t - f.from) / (f.to - f.from));
    const a = f.amountMl * p;
    used += a;
    hotUsed += a * HOT_RATIO;
  }
  return {
    kind: 'plant',
    at: t,
    hotMl: Math.round(seed.plant.hotMl + recoveryAt(t) - hotUsed),
    tankMl: Math.round(seed.plant.tankMl - used),
    rateMlPerSec: rateAt(t),
    source: 'hot-controller',
  };
}

// ---- 记录构造器 ----
const counter = (meter, boot, seq, at, reading, extra = {}) =>
  ({ kind: 'counter', meter, boot, seq, at, reading, ...extra });
const door = (suite, at, proof, state) => ({ kind: 'door', suite, at, proof, state });
const devEvent = (suite, at, type, detail, severity = 'fault') =>
  ({ kind: 'device-event', suite, at, type, severity, detail });
function signedSegment(meter, boot, seq, suite, proof, amountMl, from, to) {
  const rec = { meter, boot, seq, suite, proof, amountMl, from, to };
  return { kind: 'segment', ...rec, sig: signSegment(rec) };
}
const seedCounter = (i) => ({ kind: 'counter', ...seed.counters[i] });
const seedDoor = (i) => ({ kind: 'door', ...seed.door[i] });
const seedSegment = (i) => ({ kind: 'segment', ...seed.segments[i] });

export const beats = [
  {
    id: 'b0', at: 0, title: '开台：值班员发出加热指令；热水控制器首报实际 6300mL / 8mL·s⁻¹',
    ops: [
      { desk: ['plant-on', '--at', '0'] },
      { plant: true },
    ],
  },
  {
    id: 'b10', at: 10, title: '误区重演：加热指令刚发，就想把 S50/S51/S52 三组竞争安排一次性受理',
    ops: [
      { plant: true },
      { desk: ['accept-bulk', 'S50,S51,S52', '--at', '10'], fail: 'BULK_INFEASIBLE' },
    ],
  },
  {
    id: 'b30', at: 30, title: '短时段预备旅客 S55 到店办理；服务台查看诚实资源总览',
    ops: [
      { plant: true },
      { desk: ['book', '--id', 'S55', '--guest', '预备旅客', '--window', '60,100', '--suites', 'A,B', '--min', '1000', '--hot', '500', '--move', '60,90', '--at', '30'] },
      { desk: ['resources', '--at', '30'] },
    ],
  },
  {
    id: 'b120', at: 120, title: 'S55 已过期且无门禁/开水证据 → 按过期处理；随后按证据节奏受理 S50→A[131,180]',
    ops: [
      { plant: true },
      { desk: ['expire', 'S55', '--at', '120'] },
      { desk: ['accept', 'S50', '--suite', 'A', '--start', '131', '--end', '180', '--at', '120'] },
    ],
  },
  {
    id: 'b131', at: 131, title: 'A 套间门磁实际占用（proof=S50）；服务员做启动受理',
    ops: [
      { plant: true },
      { emit: door('A', 131, 'S50', 'occupied') },
      { desk: ['start', 'S50', '--at', '131', '--operator', '林岚'] },
    ],
  },
  {
    id: 'b132', at: 132, title: '旧计量 m1（p4）seq12=65470：boot 内检查点',
    ops: [
      { plant: true },
      { emit: counter('m1', 'p4', 12, 132, 65470) },
    ],
  },
  {
    id: 'b150', at: 150, title: '种子来件 seq13=65480：与 seq12 正常作差 10 脉冲=100mL（半行分片发送）',
    ops: [
      { plant: true },
      { emit: seedCounter(0), splitAt: 46 },
    ],
  },
  {
    id: 'b180', at: 180, title: 'A 门实际空置（S50）；服务员人工结束 S50；[150,180] 尚无闭合计量覆盖',
    ops: [
      { plant: true },
      { emit: seedDoor(1) },
      { desk: ['end', 'S50', '--at', '180', '--operator', '林岚'] },
      { desk: ['booking', 'S50'] },
    ],
  },
  {
    id: 'b196', at: 196, title: 'B 清洁终端建立 CL5 工单（清洁人 C4 / 班次 D1）',
    ops: [
      { plant: true },
      { clean: ['begin', 'CL5', '--suite', 'B', '--cleaner', 'C4', '--shift', 'D1', '--at', '196'] },
    ],
  },
  {
    id: 'b201', at: 201, title: 'B 门状态 flush-open（CL5 冲洗实际开始）',
    ops: [
      { plant: true },
      { emit: door('B', 201, 'CL5', 'flush-open') },
    ],
  },
  {
    id: 'b220', at: 220, title: '新机型 m2 带凭据分段 CL5=690mL[201,220]（设备资料原记录）；B 门回到实际空置',
    ops: [
      { plant: true },
      { emit: seedSegment(0), splitAt: 60 },
      { emit: door('B', 220, 'CL5', 'empty') },
    ],
  },
  {
    id: 'b225', at: 225, title: '清洁终端提交 CL5 真实清洁回执',
    ops: [
      { plant: true },
      { clean: ['receipt', 'CL5', '--cleaner', 'C4', '--at', '225', '--note', '冲洗690mL，洁具复位'] },
    ],
  },
  {
    id: 'b240', at: 240, title: 'CL5 提前申请独立核验被拒：空置仅 20s<35s；同时 A 建立 CL4 工单',
    ops: [
      { plant: true },
      { clean: ['verify', 'CL5', '--verifier', 'V8', '--shift', 'D2', '--at', '240'], fail: 'CLEANING_NOT_READY' },
      { clean: ['begin', 'CL4', '--suite', 'A', '--cleaner', 'C3', '--shift', 'D1', '--at', '240'] },
    ],
  },
  {
    id: 'b243', at: 243, title: 'A 门 flush-open（CL4 冲洗；种子门事件，晚到读数 receiveAt=284 晚于此刻）',
    ops: [
      { plant: true },
      { emit: seedDoor(2) },
    ],
  },
  {
    id: 'b245', at: 245, title: '设备故障发生在清洁冲洗中：m1 重启，boot p4→p5，累计通道中断',
    ops: [
      { plant: true },
      { emit: devEvent('A', 245, 'meter-reboot', 'm1 冲洗中重启，boot p4→p5，累计通道中断') },
    ],
  },
  {
    id: 'b254', at: 254, title: '新 boot p5 首条 seq1 读数=15（非零起点）：只登记基线，绝不与 p4 末值作差',
    ops: [
      { plant: true },
      { emit: seedCounter(2) },
    ],
  },
  {
    id: 'b256', at: 256, title: 'CL5 独立班次核验通过（空置 36s≥35、冲洗 690≥650、C4/D1→V8/D2）→ B 恢复可受理',
    ops: [
      { plant: true },
      { clean: ['verify', 'CL5', '--verifier', 'V8', '--shift', 'D2', '--at', '256'] },
    ],
  },
  {
    id: 'b260', at: 260, title: '受理 S51→B[270,340]（S51 合同只接受 B；资源时间线通过）',
    ops: [
      { plant: true },
      { desk: ['accept', 'S51', '--suite', 'B', '--start', '270', '--end', '340', '--at', '260'] },
    ],
  },
  {
    id: 'b270', at: 270, title: 'B 门实际占用 S51；服务员启动 S51',
    ops: [
      { plant: true },
      { emit: door('B', 270, 'S51', 'occupied') },
      { desk: ['start', 'S51', '--at', '270', '--operator', '林岚'] },
    ],
  },
  {
    id: 'b272', at: 272, title: 'p5 seq2=95 与 seq1 作差 80 脉冲=800mL[254,272]，完全落在 CL4 冲洗区间 → 实测冲洗达标；A 门空置',
    ops: [
      { plant: true },
      { emit: counter('m1', 'p5', 2, 272, 95) },
      { emit: door('A', 272, 'CL4', 'empty') },
    ],
  },
  {
    id: 'b284', at: 284, title: '关键差异：p4 seq14 晚到（测量于189、receiveAt=284、读数26 相对65480 回绕）→ 解回绕 820mL，按测量区间归属 S50，不得因到达时 CL4 在冲洗就记给 CL4',
    ops: [
      { plant: true },
      { emit: seedCounter(1), splitAt: 31 },
      { clean: ['receipt', 'CL4', '--cleaner', 'C3', '--at', '284', '--note', '冲洗完成；晚到累计量经时段核对属 S50'] },
      { desk: ['suspend', 'A', '--reason', 'm1 冲洗中重启且累计量晚到，待归属核验', '--at', '284'] },
      { desk: ['resources', '--at', '284'] },
    ],
  },
  {
    id: 'b292', at: 292, title: '新机型 S51 凭据分段 1/3：签名 1200mL[272,292]',
    ops: [
      { plant: true },
      { emit: signedSegment('m2', 't2', 39, 'B', 'S51', 1200, 272, 292), splitAt: 70 },
    ],
  },
  {
    id: 'b300', at: 300, title: '下一位旅客 S53（周女士）到店，首选 A：A 正临时停用 → 受理被拒',
    ops: [
      { plant: true },
      { desk: ['book', '--id', 'S53', '--guest', '周女士', '--window', '420,580', '--suites', 'A,B', '--min', '2600', '--hot', '1500', '--move', '425,520', '--at', '300'] },
      { desk: ['accept', 'S53', '--suite', 'A', '--start', '430', '--end', '470', '--at', '300'], fail: 'ACCEPT_INFEASIBLE' },
    ],
  },
  {
    id: 'b314', at: 314, title: 'S51 凭据分段 2/3：签名 1150mL[292,314]',
    ops: [
      { plant: true },
      { emit: signedSegment('m2', 't2', 40, 'B', 'S51', 1150, 292, 314) },
    ],
  },
  {
    id: 'b315', at: 315, title: 'CL4 独立班次核验通过（空置43s≥40、确认冲洗800=下限、C3/D1→V7/D2）；A 仍停用，等待实际重新准备',
    ops: [
      { plant: true },
      { clean: ['verify', 'CL4', '--verifier', 'V7', '--shift', 'D2', '--at', '315'] },
    ],
  },
  {
    id: 'b330', at: 330, title: 'p5 心跳 seq3=95（零差，证明通道持续上报）；设备上报计量恢复',
    ops: [
      { plant: true },
      { emit: counter('m1', 'p5', 3, 330, 95) },
      { emit: devEvent('A', 330, 'meter-recovered', 'p5 持续上报，计量通道恢复', 'info') },
    ],
  },
  {
    id: 'b332', at: 332, title: 'S51 凭据分段 3/3：950mL[314,332]；远侧 split 终端重播留存的 seq41（服务端幂等去重，用量不翻倍）；B 链路中断事件',
    ops: [
      { plant: true },
      { emit: signedSegment('m2', 't2', 41, 'B', 'S51', 950, 314, 332) },
      { emit: devEvent('B', 332, 'split-link-interruption', '远侧 split 终端链路中断，留存分段待重播', 'info') },
      { replay: 'seg:m2:t2:41' },
    ],
  },
  {
    id: 'b335', at: 335, title: '值班员登记“实际重新准备”，并在清洁确认+设备活动齐备时恢复 A 受理',
    ops: [
      { plant: true },
      { desk: ['reprepare', 'A', '--note', '计量通道恢复且 p5 连续上报，套间实际重新准备', '--at', '335'] },
      { desk: ['resume', 'A', '--at', '335'] },
    ],
  },
  {
    id: 'b336', at: 336, title: 'S52 排程抉择：改派 B 会撞上 S51 在服与其后必须的换客清洁窗口（评估留档）；将可调整的 S52 排入恢复后的 A[345,410]，开始时间在 moveWithin[325,390] 内',
    ops: [
      { plant: true },
      { desk: ['plan', 'S52', '--suite', 'B', '--start', '345', '--end', '410', '--at', '336'], expectInfeasible: true },
      { desk: ['accept', 'S52', '--suite', 'A', '--start', '345', '--end', '410', '--at', '336'] },
    ],
  },
  {
    id: 'b340', at: 340, title: 'B 门空置 S51；人工结束 S51：新机型三段凭据合计 3300mL，逐段可核验',
    ops: [
      { plant: true },
      { emit: door('B', 340, 'S51', 'empty') },
      { desk: ['end', 'S51', '--at', '340', '--operator', '林岚'] },
    ],
  },
  {
    id: 'b345', at: 345, title: 'A 门 occupied S52 并启动；p5 seq4=95 检查点（[330,345] 零耗水）',
    ops: [
      { plant: true },
      { emit: door('A', 345, 'S52', 'occupied') },
      { desk: ['start', 'S52', '--at', '345', '--operator', '林岚'] },
      { emit: counter('m1', 'p5', 4, 345, 95) },
    ],
  },
  {
    id: 'b348', at: 348, title: 'B 建立 CL6 清洁工单（C5/D1）并 flush-open',
    ops: [
      { plant: true },
      { clean: ['begin', 'CL6', '--suite', 'B', '--cleaner', 'C5', '--shift', 'D1', '--at', '348'] },
      { emit: door('B', 348, 'CL6', 'flush-open') },
    ],
  },
  {
    id: 'b366', at: 366, title: 'CL6 签名分段 650mL[349,366]（达到 B 冲洗下限）；B 门空置',
    ops: [
      { plant: true },
      { emit: signedSegment('m2', 't2', 42, 'B', 'CL6', 650, 349, 366) },
      { emit: door('B', 366, 'CL6', 'empty') },
    ],
  },
  {
    id: 'b370', at: 370, title: 'CL6 清洁回执',
    ops: [
      { plant: true },
      { clean: ['receipt', 'CL6', '--cleaner', 'C5', '--at', '370'] },
    ],
  },
  {
    id: 'b380', at: 380, title: 'A 上 S52 用水：p5 seq5=275 与 seq4 差 1800mL[345,380]，完全处于 S52 时段',
    ops: [
      { plant: true },
      { emit: counter('m1', 'p5', 5, 380, 275) },
    ],
  },
  {
    id: 'b405', at: 405, title: 'CL6 独立班次核验通过（空置39s≥35；C5/D1→V8/D2）→ B 干净可受理',
    ops: [
      { plant: true },
      { clean: ['verify', 'CL6', '--verifier', 'V8', '--shift', 'D2', '--at', '405'] },
    ],
  },
  {
    id: 'b410', at: 410, title: 'p5 seq6=315 差 400mL[380,410] → S52 合计 2200mL；A 门空置并人工结束，A 转为待清洁',
    ops: [
      { plant: true },
      { emit: counter('m1', 'p5', 6, 410, 315) },
      { emit: door('A', 410, 'S52', 'empty') },
      { desk: ['end', 'S52', '--at', '410', '--operator', '林岚'] },
    ],
  },
  {
    id: 'b412', at: 412, title: '服务台高潮查询：把下一位 S53 改派到另一房间是否可行？B 已清洁余量厚；A 必须先做 CL7 冲洗，冲洗消耗挤占保障余量',
    ops: [
      { plant: true },
      { desk: ['resources', '--at', '412'] },
      { desk: ['reassign', 'S53', '--to', 'B', '--start', '500', '--end', '540', '--at', '412', '--dry-run'] },
      { desk: ['reassign', 'S53', '--to', 'A', '--start', '500', '--end', '540', '--at', '412', '--dry-run'] },
      { desk: ['accept', 'S53', '--suite', 'B', '--start', '500', '--end', '540', '--at', '412'] },
    ],
  },
  {
    id: 'b418', at: 418, title: '选择“先清洁一间”：A 建立 CL7（清洁 C3/班次 D2，与上次核验班次不同），flush-open；p5 seq7=315 零差',
    ops: [
      { plant: true },
      { clean: ['begin', 'CL7', '--suite', 'A', '--cleaner', 'C3', '--shift', 'D2', '--at', '418'] },
      { emit: door('A', 418, 'CL7', 'flush-open') },
      { emit: counter('m1', 'p5', 7, 418, 315) },
    ],
  },
  {
    id: 'b448', at: 448, title: 'CL7 冲洗：p5 seq8=395 与 seq7 差 80 脉冲=800mL[418,448] 达标；A 门空置',
    ops: [
      { plant: true },
      { emit: counter('m1', 'p5', 8, 448, 395) },
      { emit: door('A', 448, 'CL7', 'empty') },
    ],
  },
  {
    id: 'b455', at: 455, title: 'CL7 清洁回执',
    ops: [
      { plant: true },
      { clean: ['receipt', 'CL7', '--cleaner', 'C3', '--at', '455', '--note', '二次换客冲洗 800mL'] },
    ],
  },
  {
    id: 'b495', at: 495, title: 'CL7 独立班次核验通过（清洁 C3/D2 → 核验 V7/D3，人、班次均独立；空置47s≥40）→ A 干净可用',
    ops: [
      { plant: true },
      { clean: ['verify', 'CL7', '--verifier', 'V7', '--shift', 'D3', '--at', '495'] },
    ],
  },
  {
    id: 'b500', at: 500, title: 'S53 在 B 实际开门占用并启动（改派后的可独立确认旅客继续）',
    ops: [
      { plant: true },
      { emit: door('B', 500, 'S53', 'occupied') },
      { desk: ['start', 'S53', '--at', '500', '--operator', '林岚'] },
    ],
  },
  {
    id: 'b502', at: 502, title: 'S53 新机型凭据分段 1/2：签名 900mL[502,520]（分片发送）',
    ops: [
      { plant: true },
      { emit: signedSegment('m2', 't2', 43, 'B', 'S53', 900, 502, 520), splitAt: 64 },
    ],
  },
  {
    id: 'b520', at: 520, title: 'S53 凭据分段 2/2：850mL[520,538]；旅客使用中 B 链路中断（设备故障情形二），分段已本地留存',
    ops: [
      { plant: true },
      { emit: signedSegment('m2', 't2', 44, 'B', 'S53', 850, 520, 538) },
      { emit: devEvent('B', 520, 'split-link-interruption', 'S53 使用中 split 链路中断，分段已本地留存', 'fault') },
    ],
  },
  {
    id: 'b538', at: 538, title: 'split 终端重放留存的 seq43：服务端按 meter/boot/seq 幂等去重，S53 用量保持 1750mL',
    ops: [
      { plant: true },
      { replay: 'seg:m2:t2:43' },
    ],
  },
  {
    id: 'b540', at: 540, title: 'B 门空置 S53；人工结束 S53',
    ops: [
      { plant: true },
      { emit: door('B', 540, 'S53', 'empty') },
      { desk: ['end', 'S53', '--at', '540', '--operator', '林岚'] },
    ],
  },
  {
    id: 'b545', at: 545, title: '终态：服务台查询 S53 兑现条件、诚实剩余资源、两套间状态与完整事件链',
    ops: [
      { plant: true },
      { desk: ['booking', 'S53'] },
      { desk: ['resources', '--at', '545'] },
      { desk: ['suites'] },
      { desk: ['events'] },
    ],
  },
];
