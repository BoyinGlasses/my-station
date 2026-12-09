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
