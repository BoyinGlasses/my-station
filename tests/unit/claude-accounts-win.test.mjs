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
