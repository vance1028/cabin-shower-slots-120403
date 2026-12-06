// 角色终端共用的 HTTP 客户端（Node 全局 fetch）。

export function baseFromEnv() {
  return process.env.CABIN_HTTP_BASE ?? `http://127.0.0.1:${process.env.CABIN_HTTP_PORT ?? 18080}`;
}

export function createClient(base = baseFromEnv()) {
  async function request(method, path, body) {
    const res = await fetch(base.replace(/\/$/, '') + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const err = new Error(data?.message ?? `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data?.error ?? 'HTTP_ERROR';
      err.details = data?.details ?? null;
      err.body = data;
      throw err;
    }
    return data;
  }
  return {
    base,
    get: (p) => request('GET', p),
    post: (p, b) => request('POST', p, b ?? {}),
  };
}

/** 极简参数解析：--flag value / --flag=value / 位置参数。 */
export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith('--')) { flags[key] = next; i++; }
      else flags[key] = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

export function num(v, d) {
  if (v === undefined || v === true) return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

export function pair(v) {
  if (v == null || v === true) return undefined;
  const [a, b] = String(v).split(',').map(Number);
  return [a, b];
}

export function emitJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

export function fail(err) {
  if (process.env.CABIN_CLI_JSON === '1' || process.argv.includes('--json')) {
    emitJson({ ok: false, error: err.code ?? 'CLI_ERROR', message: err.message, details: err.details ?? null });
  } else {
    process.stderr.write(`✗ ${err.code ?? 'ERROR'}: ${err.message}\n`);
    if (err.details?.assessment?.checks) {
      for (const c of err.details.assessment.checks) {
        process.stderr.write(`  - [${c.ok ? '通过' : '不通过'}] ${c.key}: ${c.detail}\n`);
      }
    }
  }
  process.exit(1);
}
