import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeAccounts } from '../../server/claude-accounts.mjs';

test('shareWithMain preserves secondary settings.json without EPERM data loss on Windows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-claude-share-'));
  try {
    const mainDir = path.join(dir, '.claude');
    const secDir = path.join(dir, '.claude-work');
    fs.mkdirSync(mainDir, { recursive: true });
    fs.mkdirSync(secDir, { recursive: true });
    const mainSettings = JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: 'http://127.0.0.1:4310/event' }] }] } });
    fs.writeFileSync(path.join(mainDir, 'settings.json'), mainSettings);
    fs.writeFileSync(path.join(secDir, 'settings.json'), JSON.stringify({ hooks: {} }));
    fs.writeFileSync(path.join(secDir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'work@example.com' } }));

    const acct = createClaudeAccounts({
      root: dir, dataDir: path.join(dir, 'data'), port: 4310, home: dir, claudeDir: mainDir,
      prefs: { get: () => false, set: () => {} },
      osAdapter: { claudeLogin: async () => null },
      findClaude: () => null,
      sysSnapshot: async () => null, sysAction: async () => null,
      sessions: new Map(), pending: new Map(),
      chat: { system: () => {} }, pub: (s) => s, broadcast: () => {},
      watching: () => false, actionLog: path.join(dir, 'actions.log'), tr: (k) => k,
    });

    acct.scanAccounts();
    acct.shareWithMain(secDir);
    const secSettings = path.join(secDir, 'settings.json');
    assert.equal(fs.existsSync(secSettings), true, 'secondary settings.json must exist after shareWithMain');
    assert.equal(fs.readFileSync(secSettings, 'utf8'), mainSettings);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('fetchPlanUsage broadcasts missing-login, 401, and 429 retry-after notices', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-claude-usage-'));
  const origFetch = globalThis.fetch;
  try {
    const sent = [];
    let token = null;
    const acct = createClaudeAccounts({
      root: dir, dataDir: path.join(dir, 'data'), port: 4310, home: dir, claudeDir: path.join(dir, '.claude'),
      prefs: { get: () => false, set: () => {} },
      osAdapter: { claudeLogin: async () => (token ? { accessToken: token } : null) },
      findClaude: () => null,
      sysSnapshot: async () => null, sysAction: async () => null,
      sessions: new Map(), pending: new Map(),
      chat: { system: () => {} }, pub: (s) => s, broadcast: (m) => sent.push(m),
      watching: () => false, actionLog: path.join(dir, 'actions.log'),
      tr: (k, v) => (v ? `${k}:${JSON.stringify(v)}` : k),
    });

    // Missing login broadcasts notice
    await acct.fetchPlanUsage(true);
    assert.ok(sent.some((m) => m.k === 'limits' && m.note.startsWith('server.usage.mainSignedOut')));

    // 401 expired broadcasts notice
    sent.length = 0;
    token = 'tok-1';
    globalThis.fetch = async () => ({ ok: false, status: 401, headers: new Headers() });
    await acct.fetchPlanUsage(true);
    assert.ok(sent.some((m) => m.k === 'limits' && m.note === 'server.usage.expired'));

    // 429 with Retry-After: 600 (10 min > 5 min default backoff) broadcasts ceil(ms/60e3) = 10
    sent.length = 0;
    globalThis.fetch = async () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '600' }) });
    await acct.fetchPlanUsage(true);
    assert.ok(sent.some((m) => m.k === 'limits' && m.note === 'server.usage.rateLimited:{"n":10}'));
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startLogin spawn error cleans up timers and broadcasts failed state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-claude-login-err-'));
  try {
    const sent = [];
    const acct = createClaudeAccounts({
      root: dir, dataDir: path.join(dir, 'data'), port: 4310, home: dir, claudeDir: path.join(dir, '.claude'),
      prefs: { get: () => false, set: () => {} },
      osAdapter: { claudeLogin: async () => null },
      findClaude: () => ({ file: path.join(dir, 'missing-claude-bin-xyz'), args: [] }),
      sysSnapshot: async () => null, sysAction: async () => null,
      sessions: new Map(), pending: new Map(),
      chat: { system: () => {} }, pub: (s) => s, broadcast: (m) => sent.push(m),
      watching: () => false, actionLog: path.join(dir, 'actions.log'), tr: (k) => k,
    });
    const L = acct.startLogin('broken');
    const deadline = Date.now() + 2000;
    while (L.state === 'waiting' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(L.state, 'failed');
    assert.equal(L.note, 'server.account.noCli');
    assert.ok(sent.some((m) => m.k === 'acctlogin' && m.name === 'broken' && m.state === 'failed'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('concurrent setLimits and fetchOtherUsage write valid JSON atomically without leftover tmp files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-claude-atomic-'));
  const dataDir = path.join(dir, 'data');
  const secA = path.join(dir, '.claude-a'), secB = path.join(dir, '.claude-b');
  fs.mkdirSync(secA, { recursive: true }); fs.mkdirSync(secB, { recursive: true });
  fs.writeFileSync(path.join(secA, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'a' } }));
  fs.writeFileSync(path.join(secB, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'b' } }));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ five_hour: { utilization: 25, resets_at: new Date(Date.now() + 3600e3).toISOString() } }) });
  try {
    const acct = createClaudeAccounts({
      root: dir, dataDir, port: 4310, home: dir, claudeDir: path.join(dir, '.claude'),
      prefs: { get: () => false, set: () => {} },
      osAdapter: { claudeLogin: async () => ({ accessToken: 'tok' }) },
      findClaude: () => null,
      sysSnapshot: async () => null, sysAction: async () => null,
      sessions: new Map(), pending: new Map(),
      chat: { system: () => {} }, pub: (s) => s, broadcast: () => {},
      watching: () => false, actionLog: path.join(dir, 'actions.log'), tr: (k) => k,
    });
    for (let i = 1; i <= 5; i++) acct.setLimits([{ key: 'session', label: '5h', pct: i * 10, resetsAt: null }], 'api');
    await Promise.all([acct.fetchOtherUsage(secA, true), acct.fetchOtherUsage(secB, true)]);
    await new Promise((r) => setTimeout(r, 150));
    const lim = JSON.parse(fs.readFileSync(path.join(dataDir, 'limits.json'), 'utf8'));
    assert.equal(lim.windows[0].pct, 50);
    const oth = JSON.parse(fs.readFileSync(path.join(dataDir, 'others-usage.json'), 'utf8'));
    assert.ok(oth[secA] && oth[secB]);
    assert.equal(fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp')).length, 0);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows path normalization, switchAlias, moveSession PowerShell cmd, and unpark guards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-claude-winpath-'));
  try {
    const mainDir = path.join(dir, '.claude');
    const secDir = path.join(dir, '.claude-work');
    fs.mkdirSync(path.join(mainDir, 'projects'), { recursive: true });
    fs.mkdirSync(secDir, { recursive: true });
    fs.writeFileSync(path.join(secDir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'w@example.com' } }));

    const prefStore = new Map();
    const acct = createClaudeAccounts({
      root: dir, dataDir: path.join(dir, 'data'), port: 4310, home: dir, claudeDir: mainDir,
      prefs: { get: (k) => prefStore.get(k), set: (k, v) => (v === undefined ? prefStore.delete(k) : prefStore.set(k, v)) },
      osAdapter: { claudeLogin: async () => null },
      findClaude: () => ({ file: 'claude', onPath: true }),
      sysSnapshot: async () => null, sysAction: async () => null,
      sessions: new Map(), pending: new Map(),
      chat: { system: () => {} }, pub: (s) => s, broadcast: () => {},
      watching: () => false, actionLog: path.join(dir, 'actions.log'), tr: (k) => k,
    });
    acct.scanAccounts();

    // acctOf matches different drive/directory casing and forward slashes on win32
    const trPath = `${secDir}/projects/demo/abc.jsonl`;
    const altCase = process.platform === 'win32' ? trPath.toUpperCase() : trPath;
    assert.equal(acct.acctOf({ transcript: altCase }), 'work');

    // setSwitch leaves switchAlias empty on win32
    const sw = acct.setSwitch({ auto: true });
    if (process.platform === 'win32') assert.equal(sw.alias, '');

    // moveSession emits PowerShell syntax on win32
    const sid = '11111111-2222-3333-4444-555555555555';
    const moved = await acct.moveSession({
      id: 's1', pid: 123, sid, status: 'rest', busy: false, entry: 'terminal',
      cwd: path.join(dir, "proj's"), transcript: path.join(mainDir, 'projects', 'x', `${sid}.jsonl`),
    }, 'work');
    assert.equal(moved.ok, true);
    assert.equal(moved.terminal, true);
    if (process.platform === 'win32') {
      assert.ok(moved.cmd.includes('Set-Location -LiteralPath'));
      assert.ok(moved.cmd.includes('$env:CLAUDE_CONFIG_DIR='));
      assert.ok(moved.cmd.includes("proj''s"));
    }

    // unpark guards empty cwd and falls back to claudeDir when parked target slug is gone
    const sNoCwd = { sid, cwd: '', parked: { to: 'deleted-slug', at: Date.now() }, transcript: 'keep' };
    acct.unpark(sNoCwd);
    assert.equal(sNoCwd.parked, undefined);
    assert.equal(sNoCwd.transcript, 'keep');

    const sFallback = { sid, cwd: path.join(dir, 'app'), parked: { to: 'deleted-slug', at: Date.now() } };
    acct.unpark(sFallback);
    assert.ok(sFallback.transcript.startsWith(path.join(mainDir, 'projects')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
