/* 客舱服务台仪表盘：轮询 /api/state，所有操作经 HTTP API 实际驱动仿真内核。 */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let state = null;
const assessCache = new Map(); // bookingId -> Map(suiteKey -> assessment)
let pollTimer = null;

const STATE_TEXT = {
  requested: '待受理', accepted: '已受理', active: '服务中', ended: '已结束', cancelled: '已取消',
  available: '可受理', 'in-use': '使用中', cleaning: '清洁中', dirty: '待清洁', suspended: '临时停用',
  receipted: '已回执', completed: '清洁完成',
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const badge = (s) => `<span class="badge ${s}">${STATE_TEXT[s] ?? s}</span>`;

async function apiGet(path) {
  const res = await fetch(path);
  return parse(res);
}
async function apiPost(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return parse(res);
}
async function parse(res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `HTTP ${res.status}`);
    err.data = data;
    throw err;
  }
  return data;
}

function toast(msg, kind = 'err', details) {
  const el = $('#toast');
  el.className = `toast ${kind}`;
  el.innerHTML = `${esc(msg)}${details?.assessment?.checks ? renderChecks(details.assessment.checks) : ''}`;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 6000);
}

function renderChecks(checks) {
  return `<div class="assess-box">${checks.map((c) => `
    <div class="check-line ${c.ok ? 'ok' : 'bad'}"><span class="mark">${c.ok ? '✓' : '✗'}</span><span><b>${esc(c.key)}</b><br><span class="detail">${esc(c.detail)}</span></span></div>`).join('')}</div>`;
}
function renderAssessment(a) {
  const cls = a.feasible ? 'good' : 'bad';
  return `<div class="assess-summary ${cls}">评估：套间 ${esc(a.suite)} [${a.schedule.start},${a.schedule.end}] @t=${a.at}s —— ${a.feasible ? '✓ 可兑现' : '✗ 不可兑现'}
      （水末余额 ${a.water.endBalanceMl}mL / 最低 ${a.water.minBalanceMl}；候选开始热水 ${a.hot.hotAtCandidateStartMl}mL）</div>` + renderChecks(a.checks);
}

// ---------------- 渲染 ----------------
function renderResources() {
  const r = state.resources;
  const t = r.tank, h = r.hot;
  const waterPct = Math.max(0, Math.min(100, (t.controllerActualMl / t.initialMl) * 100));
  const hotPct = Math.max(0, Math.min(100, (h.actualMl / 10000) * 100));
  $('#resourceGrid').innerHTML = `
    <div class="res-card">
      <h3>共享总水量（台架液位实报）<span class="muted">t=${r.asOf}s</span></h3>
      <div class="res-value water">${t.controllerActualMl} <small style="font-size:13px">mL</small></div>
      <div class="bar"><i class="water-fill" style="width:${waterPct}%"></i></div>
      <div class="res-meta"><span>初始 ${t.initialMl}mL · 累计消耗 ${t.controllerDepletionMl}mL</span>
      <span>估算剩余（锚点后计量扣减）${t.estimatedRemainingMl}mL</span></div>
    </div>
    <div class="res-card">
      <h3>计量诚实账（新旧模块合计）</h3>
      <div class="res-value" style="color:var(--accent2)">${t.meterMeasuredTotalMl} <small style="font-size:13px">mL 已测</small></div>
      <div class="res-meta">
        <span>台架−计量未覆盖差额：<b style="color:${t.meterReconciliationGapMl > 0 ? 'var(--warn)' : 'var(--ok)'}">${t.meterReconciliationGapMl}mL</b>（回绕/重启/晚到缺口，不当 0）</span>
        <span>未归属计量 ${r.unattributedMl}mL；待分配凭据 ${r.unresolvedByProof.reduce((n, u) => n + u.pendingMl, 0)}mL</span>
        <span>各支路上报：${Object.entries(r.bySuiteMeteredMl).map(([k, v]) => `${k}=${v}mL`).join('，') || '无'}</span>
      </div>
    </div>
    <div class="res-card">
      <h3>可用热水（控制器实报 + 回温）</h3>
      <div class="res-value hot">${h.actualMl} <small style="font-size:13px">mL</small></div>
      <div class="bar"><i class="hot-fill" style="width:${hotPct}%"></i></div>
      <div class="res-meta"><span>锚点 t=${h.anchorAt}s · 回温速率 ${h.rateMlPerSec}mL/s · 当前曲线投影 ${h.projectedNowMl}mL</span>
      <span>加热指令：${r.heatOn ? `已发@${r.heatCommandAt}s（指令≠可用）` : '未发'}</span>
      <span>恢复曲线：${h.curve.map((c) => `${c.start}-${c.finish}s@${c.mlPerSec}/s`).join('，') || '无'}</span></div>
    </div>
    <div class="res-card">
      <h3>调度口径</h3>
      <div class="res-meta" style="font-size:12.5px;line-height:1.7">
        <span>受理/改派按<b>时间线仿真</b>校验：套间日历、换客清洁窗口、共享水量与热水余额。</span>
        <span>已开始预约保留合同承诺 + 未确认消耗范围；过期且无门禁/开水证据才可取消。</span>
        <span>设备证据走 TCP 行接入；角色 CLI 见页脚。</span>
      </div>
    </div>`;
}

function renderSuites() {
  $('#suiteGrid').innerHTML = state.suites.map((s) => {
    const doorTrail = s.doorEvents.slice(-5).map((e) => `@${e.at} ${e.state}${e.proof ? ' ' + e.proof : ''}`).join(' ｜ ');
    let actions = '';
    if (s.status === 'suspended') {
      actions = `
        <div class="inline-form">
          <input id="reprepNote-${s.id}" placeholder="重新准备说明" value="设备恢复并实际复检" />
          <button class="btn teal sm" data-act="reprepare" data-suite="${s.id}">登记重新准备</button>
          <button class="btn primary sm" data-act="resume" data-suite="${s.id}">恢复受理</button>
        </div>`;
    } else {
      actions = `
        <div class="inline-form">
          <input id="suspendReason-${s.id}" placeholder="停用原因" value="设备故障待核" />
          <button class="btn warn sm" data-act="suspend" data-suite="${s.id}">临时停用</button>
        </div>`;
    }
    return `<article class="suite-card ${s.status}">
      <div class="suite-head">
        <div><div class="suite-title">套间 ${s.id}</div>
        <div class="suite-meter">计量 ${s.meter} · ${s.mode === 'split' ? '凭据分段' : `16位累计脉冲 ${s.pulseMl}mL/脉冲`} · 冲洗下限 ${s.cleanMinMl}mL · 空置持续 ${s.emptySec}s</div></div>
        ${badge(s.status)}
      </div>
      <div class="suite-facts">
        <span>当前预约：<b>${s.currentBookingId ?? '—'}</b></span>
        <span>当前清洁：<b>${s.currentCleaningId ?? '—'}</b></span>
        <span>门/占用：<b>${s.doorState ?? '无上报'}</b>${s.vacantSince != null ? `（空置@${s.vacantSince}）` : ''}</span>
        <span>上次清洁完成：<b>${s.lastCleaningCompletedAt ?? '—'}s</b></span>
        ${s.suspendedAt != null ? `<span style="grid-column:1/-1;color:var(--bad)">停用@${s.suspendedAt}s：${esc(s.suspendReason ?? '')}</span>` : ''}
        ${s.reprep ? `<span style="grid-column:1/-1;color:var(--ok)">重新准备@${s.reprep.at}s：${esc(s.reprep.note ?? '')}</span>` : ''}
      </div>
      ${actions}
      <div class="door-trail">${esc(doorTrail) || '暂无门磁事件'}</div>
    </article>`;
  }).join('');
}

function bookingActions(b) {
  const id = b.id;
  const at = state.now;
  const acc = b.assignment;
  const acceptable = b.suites;
  const suiteBtns = acceptable.map((su) =>
    `<button class="btn sm" data-act="assess" data-id="${id}" data-suite="${su}">评估→${su}</button>
     <button class="btn primary sm" data-act="accept" data-id="${id}" data-suite="${su}">受理→${su}</button>`).join(' ');
  if (b.state === 'requested') {
    return `<div class="bc-actions">${suiteBtns}
      <button class="btn danger sm" data-act="expire" data-id="${id}">过期处理</button></div>`;
  }
  if (b.state === 'accepted') {
    const start = acc?.start ?? b.window[0];
    const end = acc?.end ?? b.window[1];
    const moveBtns = acceptable.map((su) =>
      `<button class="btn sm" data-act="move" data-id="${id}" data-suite="${su}">${su === acc?.suite ? '移动' : `改派→${su}`}</button>`).join(' ');
    return `<div class="bc-actions">
      <button class="btn teal sm" data-act="start" data-id="${id}">启动受理</button>
      <button class="btn warn sm" data-act="end" data-id="${id}">人工结束</button>
      <span class="inline-form" style="margin:0">
        <input id="mv-${id}-start" type="number" value="${start}" title="新开始(s)" />
        <input id="mv-${id}-end" type="number" value="${end}" title="新结束(s)" />
        ${moveBtns}
      </span></div>`;
  }
  if (b.state === 'active') {
    return `<div class="bc-actions"><button class="btn warn sm" data-act="end" data-id="${id}">人工结束</button></div>`;
  }
  return `<div class="bc-actions"><span class="muted">终态：${STATE_TEXT[b.state]}</span></div>`;
}

function renderBookings() {
  $('#bookingList').innerHTML = state.bookings.map((b) => {
    const u = b.usage;
    const evDoor = b.evidence.doorAt != null ? `占用@${b.evidence.doorAt}${b.evidence.doorEmptyAt != null ? `→空置@${b.evidence.doorEmptyAt}` : ''}` : '无门禁';
    const cache = assessCache.get(b.id);
    const assessHtml = cache ? [...cache.values()].map(renderAssessment).join('') : '';
    return `<article class="booking-card">
      <div class="bc-head">
        <div><span class="bc-id">${esc(b.id)}</span><span class="bc-guest">${esc(b.guest ?? '散客')}</span></div>
        ${badge(b.state)}
      </div>
      <div class="bc-terms">
        <span>时段 [${b.window[0]}, ${b.window[1]}]s</span>
        <span>可接受 ${b.suites.join('/')}</span>
        <span>保障水 ${b.minimumMl}mL / 热水 ${b.hotMinimumMl}mL</span>
        ${b.moveWithin ? `<span>可改动 [${b.moveWithin[0]},${b.moveWithin[1]}]s</span>` : ''}
        ${b.assignment ? `<span style="color:var(--accent)">排程 ${b.assignment.suite}[${b.assignment.start},${b.assignment.end}]</span>` : ''}
      </div>
      <div class="bc-evidence">门禁：<span class="${b.evidence.doorAt != null ? 'ev-yes' : 'ev-no'}">${esc(evDoor)}</span>
        ｜ 实际开水证据：<span class="${b.evidence.water ? 'ev-yes' : 'ev-no'}">${b.evidence.water ? '有' : '无'}</span></div>
      <div class="usage-line">用水账：确认 ${u.confirmedMl}mL ＋ 单窗口归属 ${u.attributedMl}mL ＝ ${u.measuredTotalMl}mL</div>
      ${u.pendingRange?.length ? `<div class="gap-line">未确认范围：${u.pendingRange.map((p) => `${p.volumeMl}mL（${esc(p.reason)}）`).join('；')}</div>` : ''}
      ${u.coverageGaps?.length ? `<div class="gap-line">计量覆盖缺口：${u.coverageGaps.map((g) => `[${g.from},${g.to}]${g.sec}s`).join('，')}</div>` : ''}
      ${b.cancelReason ? `<div class="gap-line">取消原因：${esc(b.cancelReason)}</div>` : ''}
      ${bookingActions(b)}
      <div data-assess-box="${b.id}">${assessHtml}</div>
    </article>`;
  }).join('');
}

function renderCleanings() {
  $('#cleaningList').innerHTML = state.cleanings.slice().reverse().map((c) => {
    const checks = c.verify?.checklist ?? [];
    return `<article class="clean-card">
      <div class="bc-head">
        <div><span class="bc-id">${esc(c.id)}</span><span class="bc-guest">套间 ${c.suite}</span></div>
        ${badge(c.status)}
      </div>
      <div class="bc-terms">
        <span>清洁 ${esc(c.cleanerId)}/${esc(c.cleanShift)} @${c.startedAt}s</span>
        ${c.receipt ? `<span class="ev-yes">回执 ${esc(c.receipt.by)}@${c.receipt.at}</span>` : '<span class="ev-no">无回执</span>'}
        ${c.completedAt ? `<span class="ev-yes">完成@${c.completedAt}</span>` : ''}
      </div>
      ${checks.length ? `<div class="checklist">${checks.map((x) => `
        <div class="check-line ${x.ok ? 'ok' : 'bad'}"><span class="mark">${x.ok ? '✓' : '✗'}</span><span class="detail">${esc(x.detail)}</span></div>`).join('')}</div>` : ''}
      <div class="bc-actions">
        ${c.status !== 'completed' ? `
          <button class="btn sm" data-act="clean-receipt" data-id="${c.id}">提交清洁回执</button>
          <span class="inline-form" style="margin:0">
            <input id="vf-${c.id}" placeholder="核验人" value="V8" style="width:70px" />
            <input id="vs-${c.id}" placeholder="班次" value="D2" style="width:60px" />
            <button class="btn teal sm" data-act="clean-verify" data-id="${c.id}">独立班次核验</button>
          </span>` : `<span class="muted">核验人 ${esc(c.verify?.by)}/${esc(c.verify?.shift)}</span>`}
      </div>
    </article>`;
  }).join('') || '<p class="muted">暂无清洁工单（演练脚本会产生 CL4–CL7）。</p>';
}

const EVENT_LABEL = {
  'sim-init': '初始化', 'door-event': '门磁', 'counter-report': '旧计量来件', 'meter-boot-baseline': 'boot基线',
  'meter-attributed': '计量归属', 'meter-unattributed': '未归属', 'meter-ambiguous': '归属歧义',
  'segment-credited': '凭据分段', 'segment-bad-signature': '凭据验签失败', 'plant-report': '热水控制器',
  'device-event': '设备事件', 'device-replay-duplicate': '重播去重', 'booking-created': '办理预约',
  'booking-accepted': '受理', 'booking-started': '启动', 'booking-ended': '人工结束',
  'booking-expired-cancelled': '过期取消', 'booking-moved': '移动改派', 'accept-rejected': '受理拒绝',
  'bulk-rejected': '批量拒绝', 'bulk-accepted': '批量受理', 'suite-suspended': '停用',
  'suite-reprep': '重新准备', 'suite-resumed': '恢复受理', 'plant-heat-command': '加热指令',
  'cleaning-started': '清洁开始', 'cleaning-receipt': '清洁回执', 'cleaning-verify-failed': '核验拒绝',
  'cleaning-completed': '清洁完成',
};
function renderEvents() {
  const evs = state.events.slice(-70).reverse();
  $('#eventCount').textContent = `共 ${state.events.length} 条，显示最近 ${evs.length}`;
  $('#eventLog').innerHTML = evs.map((e) => {
    const detail = e.key ?? e.proof ?? e.id ?? e.type ?? e.reason ?? '';
    return `<div class="event-row"><span class="t">#${e.seq} @${e.at}s</span> <span class="k">${esc(EVENT_LABEL[e.kind] ?? e.kind)}</span> <span class="d">${esc(detail)}${e.volumeMl ? ` ${e.volumeMl}mL` : ''}${e.error ? ` [${esc(e.error)}]` : ''}</span></div>`;
  }).join('');
}

function renderClock() {
  $('#clock').textContent = `t=${state.now}s`;
  if (document.activeElement !== $('#tickInput') && !$('#tickInput').value) $('#tickInput').placeholder = `推进到秒（当前 ${state.now}）`;
  $('#health').classList.remove('off');
  $('#health').innerHTML = '<i></i>已连接';
}

function renderAll() {
  if (!state) return;
  renderClock(); renderResources(); renderSuites(); renderBookings(); renderCleanings(); renderEvents();
}

async function refresh() {
  try {
    state = await apiGet('/api/state');
    // 仅当用户正在动态列表的输入框/下拉框中键入时跳过重绘，避免丢失光标；
    // 按钮点击后焦点在按钮上，应照常重绘以反映状态变化。
    const ae = document.activeElement;
    const typing = ae && ['INPUT', 'SELECT', 'TEXTAREA'].includes(ae.tagName)
      && ($('#bookingList').contains(ae) || $('#cleaningList').contains(ae));
    if (!typing) renderAll();
  } catch (e) {
    $('#health').classList.add('off');
    $('#health').innerHTML = '<i></i>连接断开';
  }
}

// ---------------- 动作 ----------------
async function withError(promise, okMsg) {
  try { const r = await promise; if (okMsg) toast(okMsg, 'ok'); await refresh(); return r; }
  catch (e) { toast(e.message, 'err', e.data); await refresh(); return null; }
}

function cacheAssessment(id, a) {
  if (!assessCache.has(id)) assessCache.set(id, new Map());
  assessCache.get(id).set(`${a.suite}|${a.schedule.start}|${a.schedule.end}`, a);
}

document.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const id = btn.dataset.id;
  const suite = btn.dataset.suite;
  const at = state?.now ?? 0;

  if (act === 'assess') {
    const b = state.bookings.find((x) => x.id === id);
    const start = b.assignment?.start ?? b.window[0];
    const end = b.assignment?.end ?? b.window[1];
    const a = await withError(apiPost('/api/assess', { bookingId: id, suite, start, end, at }));
    if (a) { cacheAssessment(id, a); renderBookings(); }
  } else if (act === 'accept') {
    const b = state.bookings.find((x) => x.id === id);
    await withError(apiPost(`/api/bookings/${encodeURIComponent(id)}/accept`, {
      suite, start: b.window[0], end: b.window[1], at,
    }), `已受理 ${id} → ${suite}`);
  } else if (act === 'start') {
    await withError(apiPost(`/api/bookings/${id}/start`, { at, operator: '服务台' }), `${id} 已启动`);
  } else if (act === 'end') {
    await withError(apiPost(`/api/bookings/${id}/end`, { at, operator: '服务台' }), `${id} 已人工结束`);
  } else if (act === 'expire') {
    await withError(apiPost(`/api/bookings/${id}/expire`, { at }), `${id} 已按过期处理`);
  } else if (act === 'move') {
    const start = Number($(`#mv-${id}-start`).value);
    const end = Number($(`#mv-${id}-end`).value);
    await withError(apiPost(`/api/bookings/${id}/move`, { suite, start, end, at, reason: '服务台改派/移动' }),
      `${id} 已移动/改派 → ${suite}[${start},${end}]`);
  } else if (act === 'suspend') {
    const reason = $(`#suspendReason-${suite}`).value || '临时停用';
    await withError(apiPost(`/api/suites/${suite}/suspend`, { at, reason }), `套间 ${suite} 已停用`);
  } else if (act === 'reprepare') {
    const note = $(`#reprepNote-${suite}`).value || '实际重新准备';
    await withError(apiPost(`/api/suites/${suite}/reprepare`, { at, note }), `套间 ${suite} 重新准备已登记`);
  } else if (act === 'resume') {
    await withError(apiPost(`/api/suites/${suite}/resume`, { at }), `套间 ${suite} 已恢复受理`);
  } else if (act === 'clean-receipt') {
    const c = state.cleanings.find((x) => x.id === id);
    await withError(apiPost(`/api/cleanings/${id}/receipt`, { cleanerId: c.cleanerId, at, note: '终端提交清洁回执' }), `${id} 回执已提交`);
  } else if (act === 'clean-verify') {
    const verifier = $(`#vf-${id}`).value || 'V8';
    const shift = $(`#vs-${id}`).value || 'D2';
    await withError(apiPost(`/api/cleanings/${id}/verify`, { verifierId: verifier, verifyShift: shift, at }), `${id} 独立班次核验通过`);
  }
});

$('#newBookingBtn').addEventListener('click', () => $('#bookingForm').classList.toggle('hidden'));
$('#cancelBookingFormBtn').addEventListener('click', () => $('#bookingForm').classList.add('hidden'));
$('#createBookingBtn').addEventListener('click', async () => {
  const suites = [];
  if ($('#fSA').checked) suites.push('A');
  if ($('#fSB').checked) suites.push('B');
  const body = {
    id: $('#fId').value.trim(), guest: $('#fGuest').value.trim() || null,
    window: [Number($('#fW0').value), Number($('#fW1').value)],
    suites, minimumMl: Number($('#fMin').value), hotMinimumMl: Number($('#fHot').value),
    moveWithin: [Number($('#fM0').value), Number($('#fM1').value)], at: state.now,
  };
  if (!body.id) return toast('请填写预约号');
  const r = await withError(apiPost('/api/bookings', body), `预约 ${body.id} 已办理`);
  if (r) { $('#bookingForm').classList.add('hidden'); $('#fId').value = ''; }
});

$('#beginCleanBtn').addEventListener('click', async () => {
  const body = { id: $('#cId').value.trim(), suite: $('#cSuite').value, cleanerId: $('#cCleaner').value, cleanShift: $('#cShift').value, at: state.now };
  if (!body.id) return toast('请填写工单号');
  const r = await withError(apiPost('/api/cleanings', body), `清洁工单 ${body.id} 已建立`);
  if (r) $('#cId').value = '';
});

$('#tickBtn').addEventListener('click', async () => {
  const at = Number($('#tickInput').value);
  if (!Number.isFinite(at)) return toast('请输入要推进到的虚拟秒数');
  await apiPost('/api/sim/tick', { at });
  $('#tickInput').value = '';
  await refresh();
});
$('#tickInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#tickBtn').click(); });

$('#autoRefresh').addEventListener('change', (e) => {
  clearInterval(pollTimer);
  if (e.target.checked) pollTimer = setInterval(refresh, 2000);
});

refresh().then(() => { pollTimer = setInterval(refresh, 2000); });
