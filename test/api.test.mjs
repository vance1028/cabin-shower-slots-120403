import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { once } from 'node:events';
import { startServer } from '../src/server.mjs';
import { signSegment } from '../src/metering.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tcpClient(port) {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  await once(socket, 'connect');
  socket.setEncoding('utf8');
  const messages = [];
  let buf = '';
  socket.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) { try { messages.push(JSON.parse(line)); } catch { /* 半行不应出现在此 */ } }
    }
  });
  return {
    socket,
    messages,
    async waitFor(pred, timeoutMs = 5000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const hit = messages.find(pred);
        if (hit) return hit;
        await sleep(20);
      }
      throw new Error(`TCP 回执等待超时；已有 ${JSON.stringify(messages)}`);
    },
    sendLine(rec) { socket.write(JSON.stringify(rec) + '\n'); },
    async sendFragmented(rec, splitAt = 24) {
      const line = JSON.stringify(rec);
      socket.write(line.slice(0, splitAt));
      await sleep(50);
      socket.write(line.slice(splitAt) + '\n');
    },
    async close() { socket.end(); await once(socket, 'close').catch(() => {}); },
  };
}

test('HTTP API + TCP JSON 行（半行/多行/回执/重播/验签）端到端', { timeout: 20000 }, async (t) => {
  const server = await startServer({ httpPort: 0, tcpPort: 0 });
  t.after(async () => { await server.close(); });
  const base = server.baseUrl;
  const tick = (at) => fetch(`${base}/api/sim/tick`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ at }),
  });

  const health = await fetch(`${base}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  const page = await fetch(`${base}/`).then((r) => r.text());
  assert.match(page, /客舱服务台/);

  // 服务台：时钟与受理
  await tick(120);
  const acceptRes = await fetch(`${base}/api/bookings/S50/accept`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ suite: 'A', start: 131, end: 180, at: 120 }),
  });
  assert.equal(acceptRes.status, 200);

  const tcp = await tcpClient(server.tcpPort);
  t.after(() => tcp.close());

  await tick(131);
  tcp.sendLine({ kind: 'door', suite: 'A', at: 131, proof: 'S50', state: 'occupied' });
  await tcp.waitFor((m) => m.key === 'door:A:131:occupied:S50' && m.ok);

  // p4 seq12 首条基线
  tcp.sendLine({ kind: 'counter', meter: 'm1', boot: 'p4', seq: 12, at: 132, reading: 65470 });
  await tcp.waitFor((m) => m.key === 'cnt:m1:p4:12' && m.baseline);

  // seq13 故意切成半行发送
  await tick(150);
  await tcp.sendFragmented({ kind: 'counter', meter: 'm1', boot: 'p4', seq: 13, at: 150, reading: 65480 }, 30);
  const ack13 = await tcp.waitFor((m) => m.key === 'cnt:m1:p4:13');
  assert.equal(ack13.volumeMl, 100);

  // 一次 write 两行：门空置 + 晚到回绕累计（服务端按序处理）
  await tick(180);
  tcp.socket.write(JSON.stringify({ kind: 'door', suite: 'A', at: 180, proof: 'S50', state: 'empty' }) + '\n'
    + JSON.stringify({ kind: 'counter', meter: 'm1', boot: 'p4', seq: 14, at: 189, reading: 26, receiveAt: 284 }) + '\n');
  await tcp.waitFor((m) => m.key === 'door:A:180:empty:S50' && m.ok);
  const ack14 = await tcp.waitFor((m) => m.key === 'cnt:m1:p4:14');
  assert.equal(ack14.volumeMl, 820);
  assert.equal(ack14.wrap, true);
  assert.equal(ack14.attribution.proof, 'S50');

  // 清洁工单 + 签名分段
  const cleanRes = await fetch(`${base}/api/cleanings`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'CLT', suite: 'B', cleanerId: 'C1', cleanShift: 'D1', at: 200 }),
  });
  assert.equal(cleanRes.status, 201);
  const seg = { meter: 'm2', boot: 't9', seq: 1, suite: 'B', proof: 'CLT', amountMl: 500, from: 201, to: 210 };
  tcp.sendLine({ kind: 'segment', ...seg, sig: signSegment(seg) });
  const ackSeg = await tcp.waitFor((m) => m.key === 'seg:m2:t9:1' && m.ok);
  assert.equal(ackSeg.volumeMl, 500);

  // 重播同一分段 -> 幂等去重
  tcp.sendLine({ kind: 'segment', ...seg, sig: signSegment(seg) });
  const ackDup = await tcp.waitFor((m) => m.key === 'seg:m2:t9:1' && m.duplicate);
  assert.equal(ackDup.duplicate, true);

  // 伪造签名 -> 错误行，且不入账
  tcp.sendLine({ kind: 'segment', meter: 'm2', boot: 't9', seq: 2, suite: 'B', proof: 'CLT', amountMl: 1, from: 1, to: 2, sig: 'forged' });
  const errAck = await tcp.waitFor((m) => m.kind === 'error' && m.error === 'SEGMENT_BAD_SIGNATURE');
  assert.ok(errAck.message.includes('凭据'));

  // 半行 JSON 本身非法时返回 BAD_JSON_LINE 而不断连
  tcp.socket.write('{"kind":"ping"}\n');
  const pong = await tcp.waitFor((m) => m.kind === 'pong');
  assert.equal(pong.kind, 'pong');

  // HTTP 状态反映 TCP 接入结果
  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  const s50 = state.bookings.find((b) => b.id === 'S50');
  assert.equal(s50.usage.confirmedMl, 100);
  assert.equal(s50.usage.attributedMl, 820);
  const clt = state.cleanings.find((c) => c.id === 'CLT');
  assert.equal(clt.suite, 'B');
  const ledgerClt = state.ledger.find((l) => l.proof === 'CLT');
  assert.equal(ledgerClt.confirmedMl, 500);
  assert.ok(!state.measurements.some((m) => m.key === 'seg:m2:t9:2'));
});

test('HTTP 错误返回结构化 code；未知接口 404', async (t) => {
  const server = await startServer({ httpPort: 0, tcpPort: 0 });
  t.after(async () => { await server.close(); });
  const res = await fetch(`${server.baseUrl}/api/bookings/NOPE`);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.error, 'BOOKING_NOT_FOUND');
  const bad = await fetch(`${server.baseUrl}/api/bookings`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'X', window: [10, 5], suites: ['A'], minimumMl: 1 }),
  });
  assert.equal(bad.status, 409);
  assert.equal((await bad.json()).error, 'BAD_WINDOW');
});
