#!/usr/bin/env node
// 设备侧参与端：把计量/门磁/热水控制器记录通过带 \n 的 JSON TCP 行接入仿真服务。
//
// 两种模式：
//   交互模式（演练编排使用）：
//     node bin/device-sim.mjs interactive --tcp-port 18081
//     stdin 逐行命令：
//       {"op":"emit","record":{...}}                发送一行 JSON
//       {"op":"emit","record":{...},"splitAt":23}   把该行从第 23 字节切开（模拟半行）
//       {"op":"batch","records":[{...},{...}]}      一次 write 多行（同次读取几行）
//       {"op":"replay","key":"m2:t2:41"}            重发留存的未确认事实（幂等去重）
//       {"op":"ping"} / {"op":"close"}
//     stdout 逐行 JSONL：{"type":"ready",...} 与服务端回执 {"type":"server","data":{...}}
//     诊断日志走 stderr。
//
//   资料回放模式（独立验证设备接入）：
//     node bin/device-sim.mjs seed data/inputs.json --tcp-port 18081
//   按设备资料顺序发送 door/counters/segments（带随机化分片），收齐回执后退出。

import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { parseArgs } from '../src/client.mjs';
import { recordKey } from '../src/metering.mjs';

const { positional, flags } = parseArgs(process.argv.slice(2));
const mode = positional[0] ?? 'interactive';
const tcpHost = flags['tcp-host'] ?? '127.0.0.1';
const tcpPort = Number(flags['tcp-port'] ?? flags.port ?? 18081);

const log = (...a) => process.stderr.write(`[device-sim] ${a.map(String).join(' ')}\n`);
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: tcpHost, port: tcpPort });
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => { log(`已连接 ${tcpHost}:${tcpPort}`); resolve(socket); });
    socket.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try { out({ type: 'server', data: JSON.parse(line) }); } catch { out({ type: 'server-raw', line }); }
      }
    });
    socket.on('error', reject);
  });
}

async function writeLine(socket, record, splitAt) {
  const line = JSON.stringify(record) + '\n';
  if (splitAt && splitAt > 0 && splitAt < line.length) {
    socket.write(line.slice(0, splitAt));
    await sleep(40);
    socket.write(line.slice(splitAt));
    await sleep(40);
  } else {
    socket.write(line);
    await sleep(15);
  }
}

async function interactive() {
  const socket = await connect();
  const outbox = new Map(); // key -> record（留存事实，支持重放）
  out({ type: 'ready', tcpPort, pid: process.pid });

  let stdinBuf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdinBuf += chunk;
    let nl;
    (async () => {
      while ((nl = stdinBuf.indexOf('\n')) >= 0) {
        const text = stdinBuf.slice(0, nl).trim();
        stdinBuf = stdinBuf.slice(nl + 1);
        if (!text) continue;
        let cmd;
        try { cmd = JSON.parse(text); } catch (e) { log('坏命令', e.message); continue; }
        try {
          if (cmd.op === 'emit') {
            const key = recordKey(cmd.record);
            outbox.set(key, cmd.record);
            log(`emit ${key}${cmd.splitAt ? ` split@${cmd.splitAt}` : ''}`);
            await writeLine(socket, cmd.record, cmd.splitAt);
            out({ type: 'sent', key });
          } else if (cmd.op === 'batch') {
            const payload = cmd.records.map((r) => {
              const key = recordKey(r);
              outbox.set(key, r);
              return JSON.stringify(r);
            }).join('\n') + '\n';
            socket.write(payload);
            log(`batch ${cmd.records.length} 行`);
            out({ type: 'sent-batch', keys: cmd.records.map(recordKey) });
            await sleep(30);
          } else if (cmd.op === 'replay') {
            const targets = cmd.key ? [outbox.get(cmd.key)].filter(Boolean) : [...outbox.values()];
            for (const rec of targets) {
              log(`replay ${recordKey(rec)}（留存未确认事实）`);
              await writeLine(socket, rec);
            }
            out({ type: 'replayed', keys: targets.map(recordKey) });
          } else if (cmd.op === 'ping') {
            socket.write(JSON.stringify({ kind: 'ping' }) + '\n');
          } else if (cmd.op === 'close') {
            socket.end();
            await sleep(50);
            process.exit(0);
          }
        } catch (e) {
          log('命令执行失败', e.message);
          out({ type: 'command-error', error: e.message });
        }
      }
    })();
  });
  socket.on('close', () => { log('连接关闭'); process.exit(0); });
  process.on('SIGTERM', () => { try { socket.end(); } catch {} process.exit(0); });
}

async function seedMode(seedPath) {
  const path = seedPath ?? positional[1] ?? new URL('../data/inputs.json', import.meta.url).pathname;
  const data = JSON.parse(await readFile(path, 'utf8'));
  const socket = await connect();
  const records = [
    ...(data.door ?? []).map((r) => ({ kind: 'door', ...r })),
    ...(data.counters ?? []).map((r) => ({ kind: 'counter', ...r })),
    ...(data.segments ?? []).map((r) => ({ kind: 'segment', ...r })),
  ];
  for (const [i, rec] of records.entries()) {
    // 每隔几条做一次半行切分，验证服务端重组。
    const splitAt = i % 3 === 1 ? Math.floor(JSON.stringify(rec).length / 2) : undefined;
    await writeLine(socket, rec, splitAt);
    log(`已发送 ${i + 1}/${records.length} ${recordKey(rec)}`);
  }
  await sleep(500);
  socket.end();
  await new Promise((r) => socket.on('close', r));
  log('资料回放完成');
  process.exit(0);
}

if (mode === 'interactive') {
  interactive().catch((e) => { log(e.stack); process.exit(1); });
} else if (mode === 'seed') {
  seedMode(flags.path ?? positional[1]).catch((e) => { log(e.stack); process.exit(1); });
} else {
  process.stderr.write('用法: device-sim.mjs interactive [--tcp-port N] | seed <inputs.json> [--tcp-port N]\n');
  process.exit(2);
}
