import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createApprovals } from '../../server/approvals.mjs';
import { createPrefs } from '../../server/prefs.mjs';
import { createClaudeAccounts } from '../../server/claude-accounts.mjs';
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
