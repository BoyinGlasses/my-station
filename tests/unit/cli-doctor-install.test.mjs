import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('doctor --agent runs offline without failing when CLI is detected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-doctor-'));
  try {
    const fakeCli = path.join(dir, 'fake-codex.mjs');
    fs.writeFileSync(fakeCli, '#!/usr/bin/env node\nconsole.log("0.172.0");\n');
    const settings = path.join(dir, 'hooks.json');
    const env = { ...process.env, OFFICE_PORT: '1', OFFICE_DATA_DIR: dir, STATION_CODEX_BIN: fakeCli };
    const r = spawnSync(process.execPath, ['bin/cli.mjs', 'doctor', '--agent', 'codex', '--settings', settings], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Codex: CLI detected/);
    assert.match(r.stdout, /Activity bridge missing/);

    const missing = spawnSync(process.execPath, ['bin/cli.mjs', 'doctor', '--agent', 'codex', '--settings', settings], {
      env: { ...env, STATION_CODEX_BIN: path.join(dir, 'missing') },
      encoding: 'utf8',
    });
    assert.equal(missing.status, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('install --all installs bridges only for detected CLIs without touching missing ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-install-all-'));
  try {
    const fakeCodex = path.join(dir, 'codex.mjs');
    fs.writeFileSync(fakeCodex, '#!/usr/bin/env node\n');
    const codexHome = path.join(dir, 'codex-home');
    const claudeDir = path.join(dir, 'claude-home');
    const xdg = path.join(dir, 'xdg');
    const env = {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      LOCALAPPDATA: path.join(dir, 'localapp'),
      APPDATA: path.join(dir, 'appdata'),
      PATH: '',
      Path: '',
      OFFICE_DATA_DIR: path.join(dir, 'data'),
      CLAUDE_CONFIG_DIR: claudeDir,
      CODEX_HOME: codexHome,
      XDG_CONFIG_HOME: xdg,
      STATION_CLAUDE_BIN: path.join(dir, 'no-claude'),
      STATION_CODEX_BIN: fakeCodex,
      STATION_OPENCODE_BIN: path.join(dir, 'no-opencode'),
      STATION_ANTIGRAVITY_BIN: path.join(dir, 'no-agy'),
    };
    const r = spawnSync(process.execPath, ['bin/cli.mjs', 'install', '--all', '--no-panel', '--no-menubar'], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(fs.existsSync(path.join(codexHome, 'hooks.json')));
    assert.equal(fs.existsSync(path.join(claudeDir, 'settings.json')), false);
    assert.match(r.stdout, /Codex:/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
