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
