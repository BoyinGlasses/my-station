import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

async function startServer({ host = '127.0.0.1', extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-audit-'));
  const port = await freePort();
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('OFFICE_') || k.startsWith('STATION_')) delete env[k];
  Object.assign(env, {
    HOME: dir,
    USERPROFILE: dir,
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
    CODEX_HOME: path.join(dir, 'codex'),
    STATION_DATA_DIR: dir,
    STATION_HOST: host,
    STATION_PORT: String(port),
    STATION_NO_NEXT: '1',
    STATION_AI_ACCOUNTS: '0',
    STATION_TRANSLATE: '0',
    STATION_USAGE: '0',
    STATION_CI: '0',
    STATION_VAULT: '0',
    STATION_OPEN_URL: '0',
    ...extraEnv,
  });
  const srv = spawn(process.execPath, ['server/index.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let errLog = '';
  srv.stderr.on('data', (c) => { errLog += c; });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await fetch(`${base}/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 50)); }
  }
  assert.ok(up, `server started: ${errLog}`);
  const stop = async () => {
    if (srv.exitCode === null && srv.signalCode === null) {
      const ended = once(srv, 'exit');
      srv.kill();
      await Promise.race([ended, new Promise((r) => setTimeout(r, 4000))]);
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return { dir, port, base, srv, stop };
}

function remoteAddr() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) if (n && n.family === 'IPv4' && !n.internal) return n.address;
  }
  return '127.0.0.2';
}

test('PIN lockout re-checks after body read to block concurrent TOCTOU bursts on /pin and /api/pin', { timeout: 25_000 }, async () => {
  const addr = remoteAddr();
  const s1 = await startServer({ host: '0.0.0.0' });
  try {
    const pin = fs.readFileSync(path.join(s1.dir, 'pin'), 'utf8').trim();
    const wrong = pin === '135791' ? '246802' : '135791';

    // Open 6 concurrent POST /pin requests from non-loopback addr and hold bodies until all pass initial lockout check.
    const openFormReq = () => {
      let req;
      const done = new Promise((resolve, reject) => {
        req = http.request({
          host: addr, port: s1.port, path: '/pin', method: 'POST',
          headers: { Host: `${addr}:${s1.port}`, Origin: `http://${addr}:${s1.port}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.flushHeaders();
      });
      return { req, done };
    };

    const formReqs = Array.from({ length: 6 }, () => openFormReq());
    await new Promise((r) => setTimeout(r, 80));
    // Flush 5 wrong guesses sequentially so lockout engages, then flush the 6th with the real PIN.
    for (let i = 0; i < 5; i++) {
      formReqs[i].req.end(`pin=${wrong}`);
      await formReqs[i].done;
    }
    formReqs[5].req.end(`pin=${pin}`);
    const sixth = await formReqs[5].done;
    assert.equal(sixth.status, 429, 'held 6th /pin request must hit 429 lockout instead of testing currentPin()');
    assert.equal(sixth.headers['set-cookie'], undefined);
  } finally {
    await s1.stop();
  }

  // Fresh server instance for /api/pin so lockout state is independent and portable across macOS/Linux/Windows.
  const s2 = await startServer({ host: '0.0.0.0' });
  try {
    const pin = fs.readFileSync(path.join(s2.dir, 'pin'), 'utf8').trim();
    const wrong = pin === '135791' ? '246802' : '135791';
    const login = await new Promise((resolve, reject) => {
      const req = http.request({
        host: addr, port: s2.port, path: '/pin', method: 'POST',
        headers: { Host: `${addr}:${s2.port}`, Origin: `http://${addr}:${s2.port}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] })); });
      req.on('error', reject);
      req.end(`pin=${pin}`);
    });
    assert.equal(login.status, 303);
    assert.ok(login.cookie);

    const apiReqs = Array.from({ length: 6 }, () => {
      let req;
      const done = new Promise((resolve, reject) => {
        req = http.request({
          host: addr, port: s2.port, path: '/api/pin', method: 'POST',
          headers: { Host: `${addr}:${s2.port}`, Origin: `http://${addr}:${s2.port}`, Cookie: login.cookie, 'Content-Type': 'application/json' },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
        });
        req.on('error', reject);
        req.flushHeaders();
      });
      return { req, done };
    });
    await new Promise((r) => setTimeout(r, 80));
    for (let i = 0; i < 5; i++) {
      apiReqs[i].req.end(JSON.stringify({ current: wrong, pin: '482913' }));
      assert.equal((await apiReqs[i].done).ok, false);
    }
    apiReqs[5].req.end(JSON.stringify({ current: pin, pin: '482913' }));
    const sixthApi = await apiReqs[5].done;
    assert.equal(sixthApi.ok, false, 'held 6th /api/pin request must be blocked by lockout instead of rotating PIN');
    assert.equal(fs.readFileSync(path.join(s2.dir, 'pin'), 'utf8').trim(), pin);
  } finally {
    await s2.stop();
  }
});

test('PIN rotation disconnects remote /stream and /api/live under --lan and on-disk PIN overwrite while keeping local streams', { timeout: 25_000 }, async () => {
  const addr = remoteAddr();
  const s = await startServer({ host: '0.0.0.0' });
  const openSockets = [];
  const remoteLogin = (pin) => new Promise((resolve, reject) => {
    const req = http.request({
      host: addr, port: s.port, path: '/pin', method: 'POST',
      headers: { Host: `${addr}:${s.port}`, Origin: `http://${addr}:${s.port}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.headers['set-cookie']?.[0]?.split(';')[0] || '')); });
    req.on('error', reject);
    req.end(`pin=${pin}`);
  });
  const openStream = (host, cookie) => new Promise((resolve, reject) => {
    const req = http.request({
      host, port: s.port, path: '/stream', method: 'GET',
      headers: { Host: `${host}:${s.port}`, ...(cookie ? { Cookie: cookie } : {}) },
    }, (res) => {
      let data = '', ended = false, resolveEnd;
      const onEnd = new Promise((r) => { resolveEnd = r; });
      res.on('data', (c) => { data += c.toString('utf8'); });
      res.on('end', () => { ended = true; resolveEnd(data); });
      res.on('close', () => { ended = true; resolveEnd(data); });
      openSockets.push(req);
      resolve({ status: res.statusCode, getData: () => data, isEnded: () => ended, onEnd, destroy: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
  const openLive = (cookie, since) => new Promise((resolve, reject) => {
    const req = http.request({
      host: addr, port: s.port, path: `/api/live?since=${since}`, method: 'GET',
      headers: { Host: `${addr}:${s.port}`, Cookie: cookie },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c.toString('utf8'); });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    openSockets.push(req);
    req.end();
  });

  try {
    const pin1 = fs.readFileSync(path.join(s.dir, 'pin'), 'utf8').trim();
    const cookie1 = await remoteLogin(pin1);
    assert.ok(cookie1);

    const localSse = await openStream('127.0.0.1', null);
    const remoteSse1 = await openStream(addr, cookie1);
    const snap1 = await (await fetch(`${s.base}/api/live`)).json();
    const remoteLive1 = openLive(cookie1, snap1.seq);
    await new Promise((r) => setTimeout(r, 100));

    // Rotate PIN via loopback POST /api/pin under --lan (HOST=0.0.0.0).
    const rot = await (await fetch(`${s.base}/api/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '482913' }),
    })).json();
    assert.equal(rot.ok, true);

    await Promise.race([remoteSse1.onEnd, new Promise((_, rej) => setTimeout(() => rej(new Error('remote SSE stayed open')), 3000))]);
    const live1Res = await Promise.race([remoteLive1, new Promise((_, rej) => setTimeout(() => rej(new Error('remote /api/live stayed open')), 3000))]);
    assert.equal(remoteSse1.isEnded(), true);
    assert.equal(live1Res.status, 401);
    assert.equal(localSse.isEnded(), false, 'local SSE must stay connected across PIN rotation');

    // Now test on-disk PIN overwrite (simulating `my-station pin --new`).
    const cookie2 = await remoteLogin('482913');
    assert.ok(cookie2);
    const remoteSse2 = await openStream(addr, cookie2);
    const snap2 = await (await fetch(`${s.base}/api/live`)).json();
    const remoteLive2 = openLive(cookie2, snap2.seq);
    await new Promise((r) => setTimeout(r, 100));

    fs.writeFileSync(path.join(s.dir, 'pin'), '739152');
    await new Promise((r) => setTimeout(r, 2200)); // exceed 2s pinCache TTL
    await fetch(`${s.base}/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: 'after-pin-rotate', hook_event_name: 'SessionStart', cwd: s.dir }),
    });

    await Promise.race([remoteSse2.onEnd, new Promise((_, rej) => setTimeout(() => rej(new Error('remote SSE stayed open after disk pin change')), 3000))]);
    const live2Res = await Promise.race([remoteLive2, new Promise((_, rej) => setTimeout(() => rej(new Error('remote /api/live stayed open after disk pin change')), 3000))]);
    assert.equal(remoteSse2.isEnded(), true);
    assert.doesNotMatch(remoteSse2.getData(), /after-pin-rotate/, 'revoked remote SSE must not receive post-rotation events');
    assert.equal(live2Res.status, 401);
    assert.equal(localSse.isEnded(), false);
    localSse.destroy();
  } finally {
    for (const req of openSockets) try { req.destroy(); } catch { /* gone */ }
    await s.stop();
  }
});

test('openUrl validates URLs, uses rundll32 on win32 without cmd.exe, and survives missing opener binary', { timeout: 15_000 }, async () => {
  const src = fs.readFileSync(new URL('../../server/index.mjs', import.meta.url), 'utf8');
  const m = /function openUrl\(u\)\s*\{([\s\S]*?)^\}/m.exec(src);
  assert.ok(m, 'openUrl exists');
  assert.match(m[1], /new URL\(/);
  assert.match(m[1], /\[\\r\\n\]/);
  assert.match(m[1], /rundll32\.exe/);
  assert.match(m[1], /FileProtocolHandler/);
  assert.doesNotMatch(m[1], /'cmd'/);
  assert.match(m[1], /\.on\('error'/);

  // On POSIX, empty PATH guarantees opener spawn emits ENOENT without opening a browser; server must stay alive.
  if (process.platform !== 'win32') {
    const s = await startServer({ extraEnv: { STATION_OPEN_URL: '1', PATH: '' } });
    try {
      const r = await fetch(`${s.base}/api/panel/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ what: '2d' }),
      });
      assert.equal(r.status, 200);
      await new Promise((r2) => setTimeout(r2, 150));
      assert.equal((await fetch(`${s.base}/health`)).status, 200);
    } finally {
      await s.stop();
    }
  }
});

test('hooks/send.mjs uses node:http without undici headersTimeout and honors explicit timeout/status', { timeout: 15_000 }, async () => {
  const src = fs.readFileSync(new URL('../../hooks/send.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\bfetch\s*\(/, 'hooks/send.mjs must not use undici fetch()');
  assert.match(src, /http\.request\(/);
  assert.match(src, /timeout:\s*0/);

  let seenWait = '';
  const srv = http.createServer((req, res) => {
    seenWait = String(req.headers['x-office-wait'] || '');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/ok') {
        setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"allow":true}'); }, 40);
      } else if (req.url === '/err') {
        res.writeHead(500).end('nope');
      } else if (req.url === '/hang') {
        // Hold without headers until client times out
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const runSend = (urlPath, args = []) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['hooks/send.mjs', `http://127.0.0.1:${port}${urlPath}`, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end('{"session_id":"s1"}');
  });
  try {
    const ok = await runSend('/ok', ['--wait', '600']);
    assert.equal(ok.code, 0);
    assert.equal(ok.out, '{"allow":true}');
    assert.equal(seenWait, '600');

    const fail = await runSend('/err', ['--wait', '5']);
    assert.equal(fail.code, 0);
    assert.equal(fail.out, '');

    const t0 = Date.now();
    const hung = await runSend('/hang', ['--wait', '0.2']);
    assert.equal(hung.code, 0);
    assert.equal(hung.out, '');
    assert.ok(Date.now() - t0 < 3000, 'explicit timeout must abort hung request promptly');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});

test('tunnel kills starting cloudflared on stopTunnel and resets download state after failure', { timeout: 15_000 }, async () => {
  const { createTunnel } = await import('../../server/tunnel.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-tunnel-audit-'));
  const slowCf = path.join(dir, 'slow-cf.mjs');
  fs.writeFileSync(slowCf, 'setTimeout(() => {}, 30000);');
  const port = await freePort();
  const tPort = await freePort();
  const srv = http.createServer((_req, res) => res.end('ok'));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const store = new Map([['tunnel', true]]);
  const prefs = { get: (k) => store.get(k), set: (k, v) => (v === undefined ? store.delete(k) : store.set(k, v)) };
  const prevCmd = process.env.STATION_TUNNEL_CMD, prevOfficeCmd = process.env.OFFICE_TUNNEL_CMD, prevPort = process.env.STATION_TUNNEL_PORT, prevPath = process.env.PATH, prevFetch = globalThis.fetch;
  process.env.STATION_TUNNEL_CMD = slowCf;
  process.env.STATION_TUNNEL_PORT = String(tPort);
  try {
    const t = createTunnel({
      dataDir: dir, port, host: '127.0.0.1', prefs, server: srv,
      osAdapter: { processes: async () => ({ procs: new Map() }) }, alive,
      actionLog: path.join(dir, 'actions.log'), tr: (k) => k, currentPin: () => '482913',
      rcAtStartup: () => false, bgOut: () => null, pushOut: () => {}, isOffline: () => false,
    });
    const starting = t.startTunnel();
    let pid = 0;
    for (let i = 0; i < 60 && !pid; i++) {
      try { pid = Number(fs.readFileSync(path.join(dir, 'tunnel.pid'), 'utf8').trim()); } catch { /* wait */ }
      if (!pid) await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(pid > 0 && alive(pid), 'cloudflared child started');
    assert.equal(t.tunnel.pid, 0, 'still in starting phase before tunnelUp');

    t.stopTunnel();
    await starting;
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 30));
    assert.equal(alive(pid), false, 'stopTunnel must kill startingPid instead of leaking orphan');
    assert.equal(t.tunnel.state, 'off');

    // Now test setTunnelDomain when cloudflared is absent and download fails: state must not wedge at 'download'.
    delete process.env.STATION_TUNNEL_CMD;
    delete process.env.OFFICE_TUNNEL_CMD;
    process.env.PATH = dir;
    globalThis.fetch = async () => ({ ok: false, status: 503 });
    const res = t.setTunnelDomain('station.example.com');
    assert.equal(res.ok, true);
    for (let i = 0; i < 60 && t.tunnelOut().domain?.state !== 'error'; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(t.tunnelOut().domain?.state, 'error');
    assert.equal(t.tunnel.state, 'off', 'tunnel.state must reset from download on failure');
  } finally {
    if (prevCmd === undefined) delete process.env.STATION_TUNNEL_CMD; else process.env.STATION_TUNNEL_CMD = prevCmd;
    if (prevOfficeCmd === undefined) delete process.env.OFFICE_TUNNEL_CMD; else process.env.OFFICE_TUNNEL_CMD = prevOfficeCmd;
    if (prevPort === undefined) delete process.env.STATION_TUNNEL_PORT; else process.env.STATION_TUNNEL_PORT = prevPort;
    process.env.PATH = prevPath;
    globalThis.fetch = prevFetch;
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('POST /api/todos is allowed over Cloudflare tunnel while Mac-only endpoints stay blocked', { timeout: 20_000 }, async () => {
  const tPort = await freePort();
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-cf-todo-'));
  const fakeCf = path.join(fakeDir, 'fake-cf.mjs');
  fs.writeFileSync(fakeCf, 'console.log("https://todo-audit.trycloudflare.com"); setTimeout(() => {}, 30000);');
  const s = await startServer({ extraEnv: { STATION_TUNNEL_CMD: fakeCf, STATION_TUNNEL_PORT: String(tPort) } });
  try {
    const pin = fs.readFileSync(path.join(s.dir, 'pin'), 'utf8').trim();
    const startRes = await (await fetch(`${s.base}/api/tunnel`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: true }),
    })).json();
    assert.equal(startRes.ok, true);
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      const st = await (await fetch(`${s.base}/api/tunnel`)).json();
      ready = st.state === 'on';
      if (!ready) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(ready, 'tunnel came up');

    const tReq = (reqPath, { method = 'POST', headers = {}, body } = {}) => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: tPort, path: reqPath, method,
        headers: { Host: 'todo-audit.trycloudflare.com', Origin: 'https://todo-audit.trycloudflare.com', ...headers },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(body);
    });

    const login = await tReq('/pin', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `pin=${pin}` });
    assert.equal(login.status, 303);
    const cookie = login.headers['set-cookie']?.[0]?.split(';')[0];
    assert.ok(cookie);

    const todoRes = await tReq('/api/todos', {
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'add', text: 'Buy coffee' }),
    });
    assert.equal(todoRes.status, 200);
    assert.equal(JSON.parse(todoRes.body).todos.some((x) => x.text === 'Buy coffee'), true);

    const blocked = await tReq('/api/lan', {
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: true }),
    });
    assert.equal(blocked.status, 403);
  } finally {
    await fetch(`${s.base}/api/tunnel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: false }) }).catch(() => {});
    await s.stop();
    fs.rmSync(fakeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('prepack removeSourceMaps deletes nested Turbopack bracketed .map files while preserving bundles', async () => {
  const { removeSourceMaps } = await import('../../scripts/prepack.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-prepack-'));
  try {
    const chunks = path.join(dir, 'server', 'chunks');
    fs.mkdirSync(chunks, { recursive: true });
    const map1 = path.join(chunks, '[root-of-the-server]__abc.js.map');
    const map2 = path.join(chunks, '[turbopack]_runtime.js.map');
    const keepJs = path.join(chunks, '[turbopack]_runtime.js');
    fs.writeFileSync(map1, '{}');
    fs.writeFileSync(map2, '{}');
    fs.writeFileSync(keepJs, 'console.log(1);');
    assert.equal(removeSourceMaps(dir), 2);
    assert.equal(fs.existsSync(map1), false);
    assert.equal(fs.existsSync(map2), false);
    assert.equal(fs.existsSync(keepJs), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server creates missing LOG_FILE parent directories without crashing on startup', { timeout: 15_000 }, async () => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'station-logdir-'));
  const logFile = path.join(logRoot, 'nested', 'logs', 'server.log');
  const s = await startServer({ extraEnv: { STATION_LOG: logFile } });
  try {
    assert.equal((await fetch(`${s.base}/health`)).status, 200);
    assert.equal(fs.existsSync(logFile), true, 'LOG_FILE should be created inside nested directory');
  } finally {
    await s.stop();
    fs.rmSync(logRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('tasks.stop() stops all active task processes and server shutdown flushes tenure and tasks', { timeout: 15_000 }, async () => {
  const { createTasks } = await import('../../server/tasks.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-stopall-'));
  const hang = path.join(dir, 'hang.mjs');
  fs.writeFileSync(hang, 'setTimeout(() => {}, 30000);');
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  let stoppedTask = null;
  try {
    let doneResolve;
    const done = new Promise((r) => { doneResolve = r; });
    const tasks = createTasks({
      dataDir: dir,
      claude: () => ({ file: process.execPath, args: [hang] }),
      env: () => process.env,
      onDone: (t) => { stoppedTask = t; doneResolve(); },
    });
    const r = tasks.start({ dir, text: 'wait forever' });
    assert.equal(r.ok, true);
    const pid = tasks.get(r.task.id).pid;
    assert.ok(pid > 0 && alive(pid));
    assert.equal(tasks.stop(''), false, 'empty id must not stop all tasks');
    assert.equal(alive(pid), true);
    assert.equal(tasks.stop(), true, 'tasks.stop() with no args stops all active tasks');
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('task did not exit')), 4000))]);
    assert.equal(stoppedTask.stopped, true);
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r2) => setTimeout(r2, 25));
    assert.equal(alive(pid), false);

    const src = fs.readFileSync(new URL('../../server/index.mjs', import.meta.url), 'utf8');
    assert.match(src, /process\.on\('exit',[\s\S]*tenure\.save\(\)/);
    assert.match(src, /for \(const sig of \['SIGTERM', 'SIGINT'\]\)[\s\S]*tasks\.stop\(\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('guards undoAct rejects concurrent in-flight undo for the same sid with 409', async () => {
  const { createGuards } = await import('../../server/guards.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-guards-undo-'));
  const target = path.join(dir, 'file.txt');
  fs.writeFileSync(target, 'before');
  try {
    const sess = { id: 'sess-u1', sid: 'sid-u1', name: 'u1', status: 'rest', busy: false };
    const sessions = new Map([['u1', sess]]);
    const guards = createGuards({
      dataDir: dir, prefs: { get: () => null }, tr: (k) => k, sessions, bySid: () => sess,
      chat: { system: () => {}, byId: () => null, setLoop: () => {}, loopCard: () => null },
      tasks: { list: () => [], stop: () => false }, runOf: () => null, giveWork: async () => [200, {}], steerTo: async () => [200, {}],
      pub: (s) => s, broadcast: () => {}, pushOut: () => {}, sysSnapshot: async () => null, sysDur: () => '',
      tilde: (p) => p, actionLog: path.join(dir, 'actions.log'),
    });
    guards.undo.prompt('sid-u1', 'edit file');
    guards.undo.before('sid-u1', target);
    fs.writeFileSync(target, 'after');
    guards.undo.confirm('sid-u1', target);
    guards.undo.stop('sid-u1');

    // Slow down undo.apply to deterministically overlap two concurrent undoAct calls.
    const realApply = guards.undo.apply.bind(guards.undo);
    let release;
    const gate = new Promise((r) => { release = r; });
    guards.undo.apply = async (sid) => { await gate; return realApply(sid); };

    const p1 = guards.undoAct({ id: 'sess-u1' }, 'mac');
    const p2 = guards.undoAct({ id: 'sess-u1' }, 'mac');
    const [code2, out2] = await p2;
    assert.equal(code2, 409, 'concurrent undoAct must immediately reject with 409');
    assert.equal(out2.ok, false);
    release();
    const [code1, out1] = await p1;
    assert.equal(code1, 200);
    assert.equal(out1.ok, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'before');
    // Backup must still preserve the "after" content, not be overwritten with "before".
    const backupFile = fs.readdirSync(out1.after).find((f) => f.endsWith('file.txt'));
    assert.ok(backupFile);
    assert.equal(fs.readFileSync(path.join(out1.after, backupFile), 'utf8'), 'after');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('readJson and readForm reject oversized Content-Length and streamed overflow while destroying req', async () => {
  const { EventEmitter } = await import('node:events');
  const { readJson, readForm } = await import('../../server/auth.mjs');

  const mkReq = (headers = {}) => {
    const req = new EventEmitter();
    req.headers = headers;
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    return req;
  };

  // Content-Length > max destroys immediately
  const r1 = mkReq({ 'content-length': '100' });
  assert.equal(await readJson(r1, 32), null);
  assert.equal(r1.destroyed, true);

  // Streamed valid JSON prefix + oversized trailing bytes must NOT parse truncated prefix
  const r2 = mkReq({});
  const p2 = readJson(r2, 32);
  r2.emit('data', Buffer.from('{"ok":true}'));
  r2.emit('data', Buffer.from(' '.repeat(40)));
  r2.emit('end');
  assert.equal(await p2, null);
  assert.equal(r2.destroyed, true);

  // Valid JSON within limit succeeds
  const r3 = mkReq({ 'content-length': '11' });
  const p3 = readJson(r3, 32);
  r3.emit('data', Buffer.from('{"ok":true}'));
  r3.emit('end');
  assert.deepEqual(await p3, { ok: true });
  assert.equal(r3.destroyed, false);

  // readForm Content-Length > max destroys immediately and resolves empty
  const f1 = mkReq({ 'content-length': '100' });
  const out1 = await readForm(f1, 20);
  assert.equal(out1.toString(), '');
  assert.equal(f1.destroyed, true);

  // readForm streamed overflow destroys and resolves empty instead of returning truncated prefix
  const f2 = mkReq({});
  const fp2 = readForm(f2, 20);
  f2.emit('data', Buffer.from('pin=482913'));
  f2.emit('data', Buffer.from(`&pad=${'a'.repeat(30)}`));
  f2.emit('end');
  const out2 = await fp2;
  assert.equal(out2.get('pin'), null);
  assert.equal(f2.destroyed, true);

  // Valid form within limit succeeds
  const f3 = mkReq({});
  const fp3 = readForm(f3, 32);
  f3.emit('data', Buffer.from('pin=482913&keep=1'));
  f3.emit('end');
  const out3 = await fp3;
  assert.equal(out3.get('pin'), '482913');
  assert.equal(out3.get('keep'), '1');
});
