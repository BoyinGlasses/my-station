import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createApprovals } from '../../server/approvals.mjs';
import { createPrefs } from '../../server/prefs.mjs';
import { createClaudeAccounts } from '../../server/claude-accounts.mjs';
import { createCodexAccounts } from '../../server/codex-accounts.mjs';
import { createPush } from '../../server/push.mjs';
import { createGit } from '../../server/git.mjs';
import { createTunnel } from '../../server/tunnel.mjs';
import { createTranslator } from '../../server/translate.mjs';
import { createAntigravityUsage } from '../../server/antigravity-usage.mjs';
import { normalizeTool } from '../../server/agent-events.mjs';
import { stopProcess } from '../../server/agent-rpc.mjs';

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

test('server/index.mjs honors STATION_PORT, STATION_HOST, STATION_NO_NEXT, STATION_LANG without OFFICE_*', { timeout: 25_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-env-srv-'));
  const port = await freePort();
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('OFFICE_') || k.startsWith('STATION_')) delete env[k];
  Object.assign(env, {
    HOME: dir,
    USERPROFILE: dir,
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
    CODEX_HOME: path.join(dir, 'codex'),
    STATION_DATA_DIR: dir,
    STATION_HOST: '127.0.0.1',
    STATION_PORT: String(port),
    STATION_NO_NEXT: '1',
    STATION_AI_ACCOUNTS: '0',
    STATION_TRANSLATE: '0',
    STATION_USAGE: '0',
    STATION_CI: '0',
    STATION_VAULT: '0',
    STATION_LANG: 'th',
  });
  const srv = spawn(process.execPath, ['server/index.mjs'], { env, stdio: 'ignore', windowsHide: true });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 120 && !up; i++) {
      try { up = (await fetch(`${base}/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    assert.ok(up, 'server should listen on STATION_PORT');
    const live = await (await fetch(`${base}/api/live`)).json();
    assert.equal(live.msgs[0].lang, 'th', 'STATION_LANG should configure server language');
    assert.equal(live.msgs[0].ai, null, 'STATION_AI_ACCOUNTS=0 should disable AI accounts');
    const vault = await (await fetch(`${base}/api/vault`)).json();
    assert.equal(vault.off, true, 'STATION_VAULT=0 should disable vault');
  } finally {
    if (srv.exitCode === null && srv.signalCode === null) { const ended = once(srv, 'exit'); stopProcess(srv); await ended; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('createPrefs reads STATION_LANG before OFFICE_LANG', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-prefs-lang-'));
  const prevS = process.env.STATION_LANG, prevO = process.env.OFFICE_LANG;
  try {
    process.env.OFFICE_LANG = 'vi';
    process.env.STATION_LANG = 'th';
    assert.equal(createPrefs(dir).lang(), 'th');
    delete process.env.STATION_LANG;
    assert.equal(createPrefs(dir).lang(), 'vi');
  } finally {
    if (prevS === undefined) delete process.env.STATION_LANG; else process.env.STATION_LANG = prevS;
    if (prevO === undefined) delete process.env.OFFICE_LANG; else process.env.OFFICE_LANG = prevO;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createApprovals barWatch reads STATION_IDLE_SEC before OFFICE_IDLE_SEC', async () => {
  const prevS = process.env.STATION_IDLE_SEC, prevO = process.env.OFFICE_IDLE_SEC;
  try {
    process.env.OFFICE_IDLE_SEC = '999';
    process.env.STATION_IDLE_SEC = '42';
    const approvals = createApprovals({
      prefs: { get: () => false },
      push: { count: () => 0, notify: async () => [] },
      tasks: { of: () => null, list: () => [] },
      cards: new Map(),
      chat: { setWork: () => {}, denyCard: () => null, setDeny: () => {} },
      sessions: new Map(),
      bySid: () => null,
      scanSessions: async () => {},
      pub: (s) => s,
      broadcast: () => {},
      classifyVi: async (name) => ({ type: 'other', label: name }),
      normalizeTool,
      undo: { reject: () => {} },
      undoTools: new Set(),
      fileOf: () => '',
      loopLabel: () => '',
      actionLog: path.join(os.tmpdir(), 'station-idle-test.log'),
      tr: (k) => k,
      idleSeconds: () => 5,
    });
    assert.equal(await approvals.barWatch.fresh(0), 42);
    delete process.env.STATION_IDLE_SEC;
    assert.equal(await approvals.barWatch.fresh(0), 999);
  } finally {
    if (prevS === undefined) delete process.env.STATION_IDLE_SEC; else process.env.STATION_IDLE_SEC = prevS;
    if (prevO === undefined) delete process.env.OFFICE_IDLE_SEC; else process.env.OFFICE_IDLE_SEC = prevO;
  }
});

test('createClaudeAccounts prepareAccount forwards STATION_PORT and OFFICE_PORT and loginMissingNote works without explicit home', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-claude-prep-'));
  const fakeRoot = path.join(dir, 'root');
  const fakeBin = path.join(fakeRoot, 'bin');
  const outFile = path.join(dir, 'captured-env.json');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, 'cli.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ STATION_PORT: process.env.STATION_PORT, OFFICE_PORT: process.env.OFFICE_PORT }));`);
  const prevUsage = process.env.STATION_USAGE, prevOfficeUsage = process.env.OFFICE_USAGE;
  delete process.env.STATION_USAGE;
  delete process.env.OFFICE_USAGE;
  try {
    const acct = createClaudeAccounts({
      root: fakeRoot,
      dataDir: path.join(dir, 'data'),
      port: 4999,
      // Intentionally omit `home` to verify `userHome` fallback in loginMissingNote (Finding #19)
      claudeDir: path.join(dir, 'missing-claude'),
      prefs: { get: () => false, set: () => {} },
      osAdapter: { claudeLogin: async () => null },
      findClaude: () => null,
      sysSnapshot: async () => null,
      sysAction: async () => null,
      sessions: new Map(),
      pending: new Map(),
      chat: { system: () => {} },
      pub: (s) => s,
      broadcast: () => {},
      watching: () => false,
      actionLog: path.join(dir, 'actions.log'),
      tr: (k) => k,
    });
    await acct.fetchPlanUsage(true);
    assert.ok(acct.noteText(), 'loginMissingNote should produce a note without throwing when home is omitted');

    const prepHome = path.join(dir, 'home');
    fs.mkdirSync(prepHome, { recursive: true });
    const acct2 = createClaudeAccounts({
      root: fakeRoot,
      dataDir: path.join(dir, 'data2'),
      port: 4999,
      home: prepHome,
      claudeDir: path.join(prepHome, '.claude'),
      prefs: { get: () => false, set: () => {} },
      osAdapter: { claudeLogin: async () => null },
      findClaude: () => null,
      sysSnapshot: async () => null,
      sysAction: async () => null,
      sessions: new Map(),
      pending: new Map(),
      chat: { system: () => {} },
      pub: (s) => s,
      broadcast: () => {},
      watching: () => false,
      actionLog: path.join(dir, 'actions.log'),
      tr: (k) => k,
    });
    const res = await acct2.prepareAccount('work');
    assert.equal(res.ok, true);
    const envCaptured = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(envCaptured.STATION_PORT, '4999');
    assert.equal(envCaptured.OFFICE_PORT, '4999');
  } finally {
    if (prevUsage === undefined) delete process.env.STATION_USAGE; else process.env.STATION_USAGE = prevUsage;
    if (prevOfficeUsage === undefined) delete process.env.OFFICE_USAGE; else process.env.OFFICE_USAGE = prevOfficeUsage;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offlineMode blocks push notify and test without calling fetch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-offline-push-'));
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error('network should not be called'); };
  try {
    const push = createPush({ dataDir: dir, isOffline: () => true });
    const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/offline-test', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
    assert.equal(push.add(sub, 'test'), true);
    assert.deepEqual(await push.notify({ title: 't', body: 'b' }), []);
    assert.deepEqual(await push.test(sub.endpoint, { title: 't', body: 'b' }), []);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offlineMode blocks Claude OAuth usage polling and refreshLogin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-offline-claude-'));
  const secDir = path.join(dir, '.claude-work');
  fs.mkdirSync(secDir, { recursive: true });
  fs.writeFileSync(path.join(secDir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'w@example.com' } }));
  let loginCalls = 0, binCalls = 0;
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error('network should not be called'); };
  const prevS = process.env.STATION_USAGE, prevO = process.env.OFFICE_USAGE;
  delete process.env.STATION_USAGE; delete process.env.OFFICE_USAGE;
  try {
    const acct = createClaudeAccounts({
      root: dir,
      dataDir: path.join(dir, 'data'),
      port: 4310,
      home: dir,
      claudeDir: path.join(dir, '.claude'),
      prefs: { get: (k) => (k === 'offlineMode' ? true : false), set: () => {} },
      isOffline: () => true,
      osAdapter: { claudeLogin: async () => { loginCalls++; return { accessToken: 'tok', expiresAt: 1 }; } },
      findClaude: () => { binCalls++; return { file: process.execPath }; },
      sysSnapshot: async () => null,
      sysAction: async () => null,
      sessions: new Map(),
      pending: new Map(),
      chat: { system: () => {} },
      pub: (s) => s,
      broadcast: () => {},
      watching: () => true,
      actionLog: path.join(dir, 'actions.log'),
      tr: (k) => k,
    });
    await acct.fetchPlanUsage(true);
    await acct.fetchOtherUsage(secDir, true);
    assert.equal(await acct.refreshLogin(secDir), false);
    assert.equal(loginCalls, 0);
    assert.equal(binCalls, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (prevS === undefined) delete process.env.STATION_USAGE; else process.env.STATION_USAGE = prevS;
    if (prevO === undefined) delete process.env.OFFICE_USAGE; else process.env.OFFICE_USAGE = prevO;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offlineMode blocks Codex app-server usage reads and tick polling', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-offline-codex-'));
  const seatDir = path.join(dir, 'seat');
  fs.mkdirSync(seatDir, { recursive: true });
  const payload = Buffer.from(JSON.stringify({ email: 'a@example.com', sub: 'u1' })).toString('base64url');
  fs.writeFileSync(path.join(seatDir, 'auth.json'), JSON.stringify({ tokens: { id_token: `h.${payload}.s`, access_token: `h.${payload}.s` } }));
  let binCalls = 0;
  try {
    const cx = createCodexAccounts({
      dir: path.join(dir, 'store'),
      seat: () => seatDir,
      bin: () => { binCalls++; return path.join(dir, 'should-not-run.mjs'); },
      isOffline: () => true,
    });
    await cx.syncSeat();
    const id = cx.seatNow();
    assert.ok(id, 'local seat discovery still works offline');
    await cx.read(id);
    await cx.tick();
    assert.equal(binCalls, 0, 'Codex RPC must not run in offlineMode');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offlineMode blocks git.pollCi without invoking gh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-offline-git-'));
  const marker = path.join(dir, 'gh-ran.txt');
  const fakeGh = path.join(dir, 'fake-gh.mjs');
  fs.writeFileSync(fakeGh, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`);
  const script = `
    import { createGit } from ${JSON.stringify(new URL('../../server/git.mjs', import.meta.url).href)};
    const g = createGit({ onRepo: () => {}, onCommit: () => {}, onPush: () => {}, onCi: () => {}, isOffline: () => true });
    await g.poll([process.cwd()]);
    await g.pollCi();
  `;
  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, GH_PATH: fakeGh, STATION_CI: '1' },
      stdio: 'ignore',
      windowsHide: true,
    });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    assert.equal(fs.existsSync(marker), false, 'gh must not be spawned when offlineMode is true');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offlineMode blocks createTunnel startTunnel and setTunnelDomain', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-offline-tunnel-'));
  const marker = path.join(dir, 'ran.txt');
  const fakeCmd = path.join(dir, 'fake-cf.mjs');
  fs.writeFileSync(fakeCmd, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`);
  const prevCmd = process.env.STATION_TUNNEL_CMD;
  process.env.STATION_TUNNEL_CMD = fakeCmd;
  const dummySrv = http.createServer((_req, res) => res.end());
  try {
    const t = createTunnel({
      dataDir: dir,
      port: 4310,
      host: '127.0.0.1',
      prefs: { get: (k) => (k === 'tunnel' ? true : k === 'offlineMode' ? true : undefined), set: () => {} },
      server: dummySrv,
      osAdapter: { processes: async () => ({ procs: new Map() }) },
      alive: () => false,
      actionLog: path.join(dir, 'actions.log'),
      tr: (k) => k,
      currentPin: () => '123456',
      rcAtStartup: () => false,
      bgOut: () => ({}),
      pushOut: () => {},
      isOffline: () => true,
    });
    await t.startTunnel();
    assert.equal(t.tunnel.state, 'off');
    const dom = t.setTunnelDomain('office.example.com');
    assert.equal(dom.ok, false);
    assert.equal(dom.message, 'server.tunnel.offline');
    assert.equal(fs.existsSync(marker), false);
    t.cleanup();
  } finally {
    dummySrv.close();
    if (prevCmd === undefined) delete process.env.STATION_TUNNEL_CMD; else process.env.STATION_TUNNEL_CMD = prevCmd;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offlineMode blocks approvals phonePush, translator fetches, and agy usage CLI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-offline-misc-'));
  let pushCalls = 0, fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error('network should not be called'); };
  try {
    const approvals = createApprovals({
      prefs: { get: (k) => (k === 'offlineMode' || k === 'phoneApprove' ? true : false) },
      push: { count: () => 1, notify: async () => { pushCalls++; return [201]; } },
      tasks: { of: () => null, list: () => [] },
      cards: new Map(),
      chat: { setWork: () => {}, denyCard: () => null, setDeny: () => {} },
      sessions: new Map(),
      bySid: () => null,
      scanSessions: async () => {},
      pub: (s) => s,
      broadcast: () => {},
      classifyVi: async () => ({ type: 'bash', label: 'cmd' }),
      normalizeTool,
      undo: { reject: () => {} },
      undoTools: new Set(),
      fileOf: () => '',
      loopLabel: () => '',
      actionLog: path.join(dir, 'actions.log'),
      tr: (k) => k,
      idleSeconds: () => 500,
    });
    const res = { writeHead() { return this; }, end() {}, on() {} };
    const prevIdle = process.env.STATION_IDLE_SEC;
    process.env.STATION_IDLE_SEC = '500';
    try {
      await approvals.onPermission({ agent: 'claude', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } }, res, false, 600_000);
      for (const id of [...approvals.pending.keys()]) approvals.settlePerm(id);
    } finally {
      if (prevIdle === undefined) delete process.env.STATION_IDLE_SEC; else process.env.STATION_IDLE_SEC = prevIdle;
    }
    assert.equal(pushCalls, 0, 'phonePush must not send when offlineMode is true');

    const tr = createTranslator({ dataDir: dir, redact: (s) => s, enabled: () => false, lang: () => 'vi', onTranslated: () => {} });
    try {
      assert.equal(await tr.toVi('Run tests now'), 'Run tests now');
      assert.equal(fetchCalls, 0, 'translator must not fetch when offline');
    } finally { tr.stop(); }

    const agyMarker = path.join(dir, 'agy-ran.txt');
    const fakeAgy = path.join(dir, 'fake-agy.mjs');
    fs.writeFileSync(fakeAgy, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(agyMarker)}, 'ran');`);
    const ag = createAntigravityUsage({
      bin: () => ({ file: process.execPath, args: [fakeAgy] }),
      isOffline: () => true,
    });
    await ag.refresh();
    assert.equal(fs.existsSync(agyMarker), false, 'agy usage must not spawn CLI in offlineMode');
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server/index.mjs enforces offlineMode on boot tunnel, /api/tunnel, /api/tunnel/domain, and /api/push test', { timeout: 25_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-offline-srv-'));
  const port = await freePort();
  const marker = path.join(dir, 'tunnel-ran.txt');
  const pushLog = path.join(dir, 'push.jsonl');
  const fakeTunnel = path.join(dir, 'fake-tunnel.mjs');
  fs.writeFileSync(fakeTunnel, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`);
  fs.writeFileSync(path.join(dir, 'prefs.json'), JSON.stringify({ offlineMode: true, tunnel: true, translate: true }));
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('OFFICE_') || k.startsWith('STATION_')) delete env[k];
  Object.assign(env, {
    HOME: dir,
    USERPROFILE: dir,
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
    CODEX_HOME: path.join(dir, 'codex'),
    STATION_DATA_DIR: dir,
    STATION_HOST: '127.0.0.1',
    STATION_PORT: String(port),
    STATION_NO_NEXT: '1',
    STATION_AI_ACCOUNTS: '0',
    STATION_USAGE: '0',
    STATION_CI: '0',
    STATION_VAULT: '0',
    STATION_TUNNEL_CMD: fakeTunnel,
    STATION_PUSH_FAKE: pushLog,
  });
  const srv = spawn(process.execPath, ['server/index.mjs'], { env, stdio: 'ignore', windowsHide: true });
  const base = `http://127.0.0.1:${port}`;
  const post = (p, b) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  try {
    let up = false;
    for (let i = 0; i < 120 && !up; i++) {
      try { up = (await fetch(`${base}/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    assert.ok(up, 'server started');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(fs.existsSync(marker), false, 'boot must not start tunnel when offlineMode is true');

    const tOn = await post('/api/tunnel', { on: true });
    assert.equal(tOn.status, 403);
    const tDom = await post('/api/tunnel/domain', { host: 'office.example.com' });
    assert.equal(tDom.status, 403);
    const pTest = await post('/api/push', { op: 'test' });
    assert.equal(pTest.status, 403);
    assert.equal(fs.existsSync(pushLog), false, 'push test must not fire in offlineMode');
    assert.equal(fs.existsSync(marker), false, 'tunnel domain must not spawn cloudflared in offlineMode');
  } finally {
    if (srv.exitCode === null && srv.signalCode === null) { const ended = once(srv, 'exit'); stopProcess(srv); await ended; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
