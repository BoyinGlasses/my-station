import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

function runStartProbe(cliArgs, extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-start-probe-'));
  try {
    const loader = path.join(dir, 'loader.mjs');
    const reg = path.join(dir, 'register.mjs');
    fs.writeFileSync(loader, [
      'export async function load(url, context, nextLoad) {',
      '  if (url.endsWith("/server/index.mjs")) {',
      '    return {',
      '      format: "module",',
      '      shortCircuit: true,',
      '      source: "console.log(JSON.stringify({ STATION_PORT: process.env.STATION_PORT, OFFICE_PORT: process.env.OFFICE_PORT, STATION_HOST: process.env.STATION_HOST, OFFICE_HOST: process.env.OFFICE_HOST, STATION_NO_NEXT: process.env.STATION_NO_NEXT, OFFICE_NO_NEXT: process.env.OFFICE_NO_NEXT, NODE_ENV: process.env.NODE_ENV }));",',
      '    };',
      '  }',
      '  return nextLoad(url, context);',
      '}',
      '',
    ].join('\n'));
    fs.writeFileSync(reg, `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(loader).href)});\n`);
    const env = {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      STATION_DATA_DIR: dir,
      STATION_NO_NEXT: '1',
      ...extraEnv,
    };
    for (const k of ['STATION_PORT', 'OFFICE_PORT', 'STATION_HOST', 'OFFICE_HOST', 'OFFICE_NO_NEXT']) {
      if (!(k in extraEnv)) delete env[k];
    }
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(reg).href, path.resolve('bin/cli.mjs'), ...cliArgs], {
      env,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, `cli start failed: stdout=${r.stdout} stderr=${r.stderr}`);
    return JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('CLI start forwards STATION_PORT and STATION_HOST with STATION_* taking precedence over OFFICE_*', () => {
  const fromStation = runStartProbe(['start'], { STATION_PORT: '4511', OFFICE_PORT: '4599', STATION_HOST: '127.0.0.1', OFFICE_HOST: '0.0.0.0' });
  assert.equal(fromStation.STATION_PORT, '4511');
  assert.equal(fromStation.OFFICE_PORT, '4511');
  assert.equal(fromStation.STATION_HOST, '127.0.0.1');
  assert.equal(fromStation.OFFICE_HOST, '127.0.0.1');
  assert.equal(fromStation.OFFICE_NO_NEXT, '1');
  assert.equal(fromStation.NODE_ENV, 'production');

  const fromLegacy = runStartProbe(['start'], { OFFICE_PORT: '4522', OFFICE_HOST: '127.0.0.2' });
  assert.equal(fromLegacy.STATION_PORT, '4522');
  assert.equal(fromLegacy.OFFICE_PORT, '4522');
  assert.equal(fromLegacy.STATION_HOST, '127.0.0.2');
  assert.equal(fromLegacy.OFFICE_HOST, '127.0.0.2');

  const lanOverride = runStartProbe(['start', '--lan'], { STATION_PORT: '4533', STATION_HOST: '127.0.0.1' });
  assert.equal(lanOverride.STATION_PORT, '4533');
  assert.equal(lanOverride.OFFICE_PORT, '4533');
  assert.equal(lanOverride.STATION_HOST, '0.0.0.0');
  assert.equal(lanOverride.OFFICE_HOST, '0.0.0.0');
});

test('Antigravity installer migrates and uninstalls legacy my-office hooks from another install ROOT', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-agy-migrate-'));
  const file = path.join(dir, 'hooks.json');
  const cli = path.resolve('bin/cli.mjs');
  const run = (op) => spawnSync(process.execPath, [cli, op, '--agent', 'antigravity', '--settings', file], {
    env: { ...process.env, STATION_DATA_DIR: dir },
    encoding: 'utf8',
  });
  const makeLegacyHook = (fakeSendPath, events) => {
    const hook = {};
    for (const ev of events) {
      const h = {
        type: 'command',
        command: `node "${fakeSendPath}" http://127.0.0.1:4310/event --async --agent=antigravity --event=${ev} --response-json`,
        timeout: 3,
      };
      hook[ev] = ev.includes('ToolUse') ? [{ matcher: '*', hooks: [h] }] : [h];
    }
    return hook;
  };
  try {
    const legacyEvents = ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'];
    const preserved = { 'context-guard': { PreInvocation: [{ type: 'command', command: 'node ./scripts/checkpoint-hook.mjs', timeout: 3 }] } };
    fs.writeFileSync(file, JSON.stringify({
      ...preserved,
      'my-office': makeLegacyHook('C:/other-checkout/old-my-office/hooks/send.mjs', legacyEvents),
    }));

    const resInstall = run('install');
    assert.equal(resInstall.status, 0, resInstall.stdout + resInstall.stderr);
    const afterInstall = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(afterInstall['my-office'], undefined, 'legacy my-office key should be removed on migration');
    assert.ok(afterInstall['my-station'], 'my-station key should be written');
    assert.equal(afterInstall['my-station'].PreToolUse, undefined);
    assert.deepEqual(afterInstall['context-guard'], preserved['context-guard']);

    // Cross-ROOT uninstall of legacy my-office (with backslashes too)
    fs.writeFileSync(file, JSON.stringify({
      ...preserved,
      'my-office': makeLegacyHook('D:\\legacy\\my-office\\hooks\\send.mjs', ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop']),
    }));
    const resUninstall = run('uninstall');
    assert.equal(resUninstall.status, 0, resUninstall.stdout + resUninstall.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), preserved);

    // Non-owned my-office hook must still be refused and preserved
    const foreign = { ...preserved, 'my-office': { Stop: [{ type: 'command', command: 'echo custom', timeout: 3 }] } };
    fs.writeFileSync(file, JSON.stringify(foreign));
    assert.notEqual(run('install').status, 0);
    assert.equal(run('uninstall').status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), foreign);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode installer migrates and uninstalls legacy my-office.js from another install ROOT', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-oc-migrate-'));
  const plugins = path.join(dir, 'plugins');
  fs.mkdirSync(plugins, { recursive: true });
  const target = path.join(plugins, 'my-station.js');
  const legacy = path.join(plugins, 'my-office.js');
  const cli = path.resolve('bin/cli.mjs');
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    LOCALAPPDATA: path.join(dir, 'localapp'),
    APPDATA: path.join(dir, 'appdata'),
    PATH: '',
    Path: '',
    STATION_DATA_DIR: dir,
    STATION_OPENCODE_BIN: path.join(dir, 'no-opencode'),
  };
  const run = (op) => spawnSync(process.execPath, [cli, op, '--agent', 'opencode', '--settings', target], { env, encoding: 'utf8' });
  const legacyBody = 'import { createOfficePlugin, createOpenCode2Plugin } from "file:///C:/other-checkout/old-my-office/hooks/opencode.mjs";\nexport default createOfficePlugin(4310);\n';
  try {
    // Install with cross-ROOT legacy my-office.js present should remove my-office.js
    fs.writeFileSync(legacy, legacyBody);
    const r1 = run('install');
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    assert.equal(fs.existsSync(target), true, 'my-station.js should be installed');
    assert.equal(fs.existsSync(legacy), false, 'cross-ROOT legacy my-office.js should be removed');

    // Upgrade existing my-station.js coming from another ROOT should succeed
    fs.writeFileSync(target, 'import { createOfficePlugin, createOpenCode2Plugin } from "file:///opt/old-station/hooks/opencode.mjs";\nexport default process.env.OFFICE_OPENCODE_V1 === \'1\' ? createOfficePlugin(4310) : createOpenCode2Plugin(4310);\n');
    const r2 = run('install');
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.match(fs.readFileSync(target, 'utf8'), /hooks\/opencode\.mjs/);

    // Uninstall should remove both my-station.js and cross-ROOT legacy my-office.js
    fs.writeFileSync(legacy, legacyBody);
    const r3 = run('uninstall');
    assert.equal(r3.status, 0, r3.stdout + r3.stderr);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(legacy), false);

    // Foreign user my-office.js must never be deleted
    const foreignBody = 'export default () => ({ custom: true });\n';
    fs.writeFileSync(legacy, foreignBody);
    assert.equal(run('install').status, 0);
    assert.equal(fs.readFileSync(legacy, 'utf8'), foreignBody);
    assert.equal(run('uninstall').status, 0);
    assert.equal(fs.readFileSync(legacy, 'utf8'), foreignBody);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
