import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cliCommand, openCodeCommand, createBinFinder } from '../../server/cli-command.mjs';

test('the explicit OpenCode executable wins and Node launchers without extensions keep their runtime', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-cli-'));
  try {
    const script = path.join(dir, 'opencode'); fs.writeFileSync(script, '#!/usr/bin/env node\n');
    assert.deepEqual(openCodeCommand({ OFFICE_OPENCODE_BIN: script, PATH: '' }), { file: process.execPath, args: [script], protocol: 'acp' });
    assert.equal(openCodeCommand({ OFFICE_OPENCODE_BIN: path.join(dir, 'missing'), PATH: process.env.PATH }), null);
    const inner = path.join(dir, 'inner.cmd'), outer = path.join(dir, 'opencode.cmd');
    fs.writeFileSync(inner, `@echo off\nnode "%dp0%opencode" %*\n`);
    fs.writeFileSync(outer, `@echo off\n"${inner}" %*\n`);
    assert.deepEqual(cliCommand(outer), { file: process.execPath, args: [script] });
    fs.writeFileSync(inner, `@echo off\n"${outer}" %*\n`);
    assert.equal(cliCommand(outer), null, 'cycles never invoke a shell');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('OpenCode installs the bridge for the selected CLI version without touching provider settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-opencode-version-'));
  try {
    const script = path.join(dir, 'cli.mjs'), plugin = path.join(dir, 'my-office.js');
    const run = () => execFileSync(process.execPath, ['bin/cli.mjs', 'install', '--agent', 'opencode', '--settings', plugin], { env: { ...process.env, OFFICE_OPENCODE_BIN: script, OFFICE_OPENCODE_V1: '' }, stdio: 'pipe' });
    fs.writeFileSync(script, "console.log('1.5.0');"); run();
    assert.match(fs.readFileSync(plugin, 'utf8'), /export default createOfficePlugin\(/);
    fs.writeFileSync(script, "console.log('opencode v2.2.7');"); run();
    assert.match(fs.readFileSync(plugin, 'utf8'), /export default createOpenCode2Plugin\(/);
    assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('my-office.js.backup-')).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('broken PATH shim falls through to OpenCode Desktop CLI and %VAR% shims expand', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-cli-fallback-'));
  try {
    const badBin = path.join(dir, 'bad-bin'); fs.mkdirSync(badBin, { recursive: true });
    fs.writeFileSync(path.join(badBin, 'opencode.cmd'), `@echo off\n"${path.join(dir, 'gone', 'opencode-cli.exe')}" %*\n`);
    const appData = path.join(dir, 'AppData');
    const oldExe = path.join(appData, 'ai.opencode.desktop', 'cli', '2.3.0-x64', 'opencode-cli.exe');
    const newExe = path.join(appData, 'ai.opencode.desktop', 'cli', '2.4.4-x64', 'opencode-cli.exe');
    fs.mkdirSync(path.dirname(oldExe), { recursive: true }); fs.writeFileSync(oldExe, 'stub');
    fs.mkdirSync(path.dirname(newExe), { recursive: true }); fs.writeFileSync(newExe, 'stub');
    const found = openCodeCommand({ Path: badBin, APPDATA: appData }, { home: dir });
    assert.deepEqual(found, { file: newExe, protocol: 'acp' });

    const varShim = path.join(dir, 'var.cmd');
    fs.writeFileSync(varShim, '@echo off\n"%APPDATA%\\ai.opencode.desktop\\cli\\2.4.4-x64\\opencode-cli.exe" %*\n');
    assert.deepEqual(cliCommand(varShim, 0, { APPDATA: appData }), { file: newExe });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('createBinFinder discovers Codex and Claude via APPDATA npm fallback and STATION_* overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-bin-finder-'));
  try {
    const appData = path.join(dir, 'AppData');
    const codexJs = path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    fs.mkdirSync(path.dirname(codexJs), { recursive: true }); fs.writeFileSync(codexJs, '#!/usr/bin/env node\n');
    const codexShim = path.join(appData, 'npm', 'codex.cmd');
    fs.writeFileSync(codexShim, '@echo off\nnode "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\n');
    const finder = createBinFinder({ home: dir, env: { PATH: '', APPDATA: appData } });
    assert.deepEqual(finder.findCodex(), { file: process.execPath, args: [codexJs], protocol: 'codex' });

    const overrideFinder = createBinFinder({ home: dir, env: { PATH: '', STATION_CODEX_BIN: codexShim } });
    assert.deepEqual(overrideFinder.findCodex(), { file: process.execPath, args: [codexJs], protocol: 'codex' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
