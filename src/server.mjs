// 本地仿真服务：HTTP 服务台/清洁终端 API + TCP JSON 行设备接入（旧计量/新分段/门磁/热水控制器）。
// 纯 Node 标准库。可作为模块被测试调用 startServer()，也可直接 node src/server.mjs 运行。

import http from 'node:http';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, extname } from 'node:path';
import { once } from 'node:events';
import { Simulation, DecisionError } from './engine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PUBLIC_DIR = join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export async function loadSeed(seedPath) {
  const p = seedPath ?? join(ROOT, 'data', 'inputs.json');
  return JSON.parse(await readFile(p, 'utf8'));
}

function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length });
  res.end(buf);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2_000_000) throw new DecisionError('BODY_TOO_LARGE', '请求体过大');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DecisionError('BAD_JSON', '请求体不是合法 JSON');
  }
}

async function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  const filePath = normalize(join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { 'content-type': MIME[extname(filePath)] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    // 单页回退到 index.html（仪表盘为纯静态）
    try {
      const idx = await readFile(join(PUBLIC_DIR, 'index.html'));
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(idx);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  }
}

/**
 * 启动仿真服务。
 * @returns {Promise<{sim:Simulation, httpServer:http.Server, tcpServer:net.Server,
 *   httpPort:number, tcpPort:number, baseUrl:string, close:()=>Promise<void>}>}
 */
export async function startServer(options = {}) {
  const seed = options.seed ?? (await loadSeed(options.seedPath));
  const sim = new Simulation(seed, options.engineOptions ?? {});

  // ---- TCP 设备行接入：按 \n 重组，容忍一次读取多行 / 半行 ----
  const tcpSockets = new Set();
  const tcpServer = net.createServer((socket) => {
    socket.setEncoding('utf8');
    tcpSockets.add(socket);
    socket.on('close', () => tcpSockets.delete(socket));
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch (e) {
          socket.write(JSON.stringify({ kind: 'error', error: 'BAD_JSON_LINE', message: e.message }) + '\n');
          continue;
        }
        if (rec.kind === 'ping' || rec.op === 'ping') {
          socket.write(JSON.stringify({ kind: 'pong', at: sim.now }) + '\n');
          continue;
        }
        try {
          const ack = sim.ingest(rec);
          socket.write(JSON.stringify({ kind: 'ack', ...ack }) + '\n');
        } catch (e) {
          socket.write(JSON.stringify({
            kind: 'error',
            key: safeKey(rec),
            error: e.code ?? 'INGEST_FAILED',
            message: e.message,
            details: e.details ?? undefined,
          }) + '\n');
        }
      }
    });
    socket.on('error', () => { /* 设备侧断连不影响服务 */ });
  });

  await new Promise((resolve, reject) => {
    tcpServer.once('error', reject);
    tcpServer.listen(options.tcpPort ?? 0, options.tcpHost ?? '127.0.0.1', resolve);
  });
  const tcpPort = tcpServer.address().port;

  // ---- HTTP API ----
  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;
      const q = url.searchParams;
      if (req.method === 'GET' && (p === '/' || p === '/index.html' || p.startsWith('/app.') || p.startsWith('/styles.'))) {
        return await serveStatic(req, res, p);
      }
      if (!p.startsWith('/api/')) {
        return await serveStatic(req, res, p);
      }

      // 健康检查
      if (p === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, now: sim.now, suites: [...sim.suites.keys()], tcpPort });
      }

      // 时钟
      if (p === '/api/sim/tick' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, now: sim.tick(body.at) });
      }

      if (p === '/api/state' && req.method === 'GET') return sendJson(res, 200, sim.snapshot());
      if (p === '/api/resources' && req.method === 'GET') {
        return sendJson(res, 200, sim.resourceView(Number(q.get('at') ?? sim.now)));
      }
      if (p === '/api/suites' && req.method === 'GET') {
        return sendJson(res, 200, { suites: [...sim.suites.values()] });
      }
      if (p === '/api/bookings' && req.method === 'GET') {
        return sendJson(res, 200, { bookings: [...sim.bookings.values()] });
      }
      if (p === '/api/cleanings' && req.method === 'GET') {
        return sendJson(res, 200, { cleanings: [...sim.cleanings.values()] });
      }
      if (p === '/api/events' && req.method === 'GET') {
        const since = Number(q.get('since') ?? 0);
        return sendJson(res, 200, { events: sim.events.filter((e) => e.seq > since) });
      }

      // 台架加热指令
      if (p === '/api/plant/command' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, plant: sim.setHeat(body.on !== false, body) });
      }

      // 预约
      let m;
      if (p === '/api/bookings' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, { ok: true, booking: sim.createBooking(body) });
      }
      if ((m = p.match(/^\/api\/bookings\/([^/]+)$/)) && req.method === 'GET') {
        return sendJson(res, 200, sim.bookingDetail(decodeURIComponent(m[1])));
      }
      if ((m = p.match(/^\/api\/bookings\/([^/]+)\/accept$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, sim.acceptBooking(decodeURIComponent(m[1]), body));
      }
      if (p === '/api/bookings/accept-bulk' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, sim.acceptBulk(body.ids ?? [], body));
      }
      if ((m = p.match(/^\/api\/bookings\/([^/]+)\/start$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, booking: sim.startBooking(decodeURIComponent(m[1]), body) });
      }
      if ((m = p.match(/^\/api\/bookings\/([^/]+)\/end$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, booking: sim.endBooking(decodeURIComponent(m[1]), body) });
      }
      if ((m = p.match(/^\/api\/bookings\/([^/]+)\/expire$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, booking: sim.processExpiry(decodeURIComponent(m[1]), body) });
      }
      if ((m = p.match(/^\/api\/bookings\/([^/]+)\/move$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, sim.moveBooking(decodeURIComponent(m[1]), body));
      }
      if ((m = p.match(/^\/api\/bookings\/([^/]+)\/reassign$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = sim.moveBooking(decodeURIComponent(m[1]), { ...body, suite: body.to ?? body.suite });
        return sendJson(res, 200, result);
      }
      if ((m = p.match(/^\/api\/reassign\/([^/]+)$/)) && req.method === 'GET') {
        const id = decodeURIComponent(m[1]);
        const assessment = sim.assess({
          bookingId: id,
          suite: q.get('to') ?? undefined,
          start: q.get('start') ? Number(q.get('start')) : undefined,
          end: q.get('end') ? Number(q.get('end')) : undefined,
          at: q.get('at') ? Number(q.get('at')) : undefined,
        });
        return sendJson(res, 200, { bookingId: id, to: q.get('to'), dryRun: true, assessment });
      }
      if (p === '/api/assess' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, sim.assess(body));
      }

      // 套间停用 / 重新准备 / 恢复
      if ((m = p.match(/^\/api\/suites\/([^/]+)\/suspend$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, suite: sim.suspendSuite(decodeURIComponent(m[1]), body) });
      }
      if ((m = p.match(/^\/api\/suites\/([^/]+)\/reprepare$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, suite: sim.reprepareSuite(decodeURIComponent(m[1]), body) });
      }
      if ((m = p.match(/^\/api\/suites\/([^/]+)\/resume$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, suite: sim.resumeSuite(decodeURIComponent(m[1]), body) });
      }

      // 清洁终端
      if (p === '/api/cleanings' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, { ok: true, cleaning: sim.startCleaning(body) });
      }
      if ((m = p.match(/^\/api\/cleanings\/([^/]+)$/)) && req.method === 'GET') {
        return sendJson(res, 200, { cleaning: sim._getCleaning(decodeURIComponent(m[1])) });
      }
      if ((m = p.match(/^\/api\/cleanings\/([^/]+)\/receipt$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, cleaning: sim.submitCleaningReceipt(decodeURIComponent(m[1]), body) });
      }
      if ((m = p.match(/^\/api\/cleanings\/([^/]+)\/verify$/)) && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, sim.verifyCleaning(decodeURIComponent(m[1]), body));
      }

      return sendJson(res, 404, { error: 'NOT_FOUND', message: `未知接口 ${req.method} ${p}` });
    } catch (e) {
      const status = e instanceof DecisionError
        ? (e.code === 'BOOKING_NOT_FOUND' || e.code === 'SUITE_NOT_FOUND' || e.code === 'CLEAN_NOT_FOUND' || e.code === 'METER_UNKNOWN' ? 404 : 409)
        : 500;
      if (status === 500) console.error('[server]', e);
      return sendJson(res, status, { error: e.code ?? 'INTERNAL', message: e.message, details: e.details ?? undefined });
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.httpPort ?? 0, options.httpHost ?? '127.0.0.1', resolve);
  });
  const httpPort = httpServer.address().port;
  const baseUrl = `http://127.0.0.1:${httpPort}`;

  const close = async () => {
    // 仿真测试/演练中可能仍有设备 TCP 连接与 fetch keep-alive 连接；
    // 先强制断开全部连接，避免 close 回调因空闲连接悬挂。
    httpServer.closeAllConnections?.();
    for (const socket of tcpSockets) socket.destroy();
    tcpSockets.clear();
    await new Promise((r) => httpServer.close(r));
    await new Promise((r) => tcpServer.close(r));
  };

  return { sim, httpServer, tcpServer, httpPort, tcpPort, baseUrl, close };
}

function safeKey(rec) {
  try {
    return rec?.meter ? `${rec.meter}:${rec.boot ?? ''}:${rec.seq ?? ''}` : rec?.suite ? `${rec.suite}:${rec.at ?? ''}` : null;
  } catch { return null; }
}

// 直接运行：node src/server.mjs [--port 18080] [--tcp-port 18081] [--seed path]
if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const args = process.argv.slice(2);
  const opt = (name, def) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const port = Number(opt('port', 18080));
  const tcpPort = Number(opt('tcp-port', 18081));
  const seedPath = opt('seed', null);
  const server = await startServer({ httpPort: port, tcpPort, seedPath });
  process.stdout.write(`READY ${JSON.stringify({ ok: true, http: server.baseUrl, httpPort: server.httpPort, tcpPort: server.tcpPort })}\n`);
  console.error(`[cabin-shower] HTTP 服务台 ${server.baseUrl}；TCP 设备接入 127.0.0.1:${server.tcpPort}`);
  const shutdown = async () => { await server.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await once(process, 'SIGINT').catch(() => {});
}
