import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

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

    // Re-install when my-station.js is already up to date must still remove a lingering cross-ROOT my-office.js
    fs.writeFileSync(legacy, legacyBody);
    const rReinstall = run('install');
    assert.equal(rReinstall.status, 0, rReinstall.stdout + rReinstall.stderr);
    assert.equal(fs.existsSync(legacy), false, 'lingering legacy my-office.js should be removed even when my-station.js is unchanged');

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

test('Codex and Antigravity hooks use absolute node invocation and resist Windows CWD decoy hijack', { timeout: 25_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-hook-sec-'));
  const decoyCwd = path.join(dir, 'cwd with spaces');
  fs.mkdirSync(decoyCwd, { recursive: true });
  const codexFile = path.join(dir, 'codex-hooks.json');
  const agyFile = path.join(dir, 'agy-hooks.json');
  const cli = path.resolve('bin/cli.mjs');

  const received = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { received.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { /* ignore */ }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  try {
    const env = { ...process.env, STATION_PORT: String(port), STATION_DATA_DIR: dir };
    const rCodex = spawnSync(process.execPath, [cli, 'install', '--agent', 'codex', '--settings', codexFile], { env, encoding: 'utf8' });
    assert.equal(rCodex.status, 0, rCodex.stdout + rCodex.stderr);
    const rAgy = spawnSync(process.execPath, [cli, 'install', '--agent', 'antigravity', '--settings', agyFile], { env, encoding: 'utf8' });
    assert.equal(rAgy.status, 0, rAgy.stdout + rAgy.stderr);

    const codexCmd = JSON.parse(fs.readFileSync(codexFile, 'utf8')).hooks.UserPromptSubmit[0].hooks[0].command;
    const agyCmd = JSON.parse(fs.readFileSync(agyFile, 'utf8'))['my-station'].Stop[0].command;

    for (const [label, cmd] of [['codex', codexCmd], ['antigravity', agyCmd]]) {
      assert.doesNotMatch(cmd, /^node(?:\.exe)?\s/i, `${label} hook must not invoke bare node: ${cmd}`);
      const firstToken = cmd.startsWith('"') ? cmd.slice(1, cmd.indexOf('"', 1)) : cmd.split(/\s+/)[0];
      assert.equal(path.isAbsolute(firstToken), true, `${label} hook executable must be absolute: ${firstToken}`);
      assert.equal(fs.existsSync(firstToken), true, `${label} hook executable must exist: ${firstToken}`);
    }

    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(decoyCwd, 'node.cmd'), '@echo HIJACKED_CMD\r\n@exit /b 99\r\n');
      fs.writeFileSync(path.join(decoyCwd, 'node.bat'), '@echo HIJACKED_BAT\r\n@exit /b 99\r\n');
      fs.writeFileSync(path.join(decoyCwd, 'node.exe'), 'not-a-valid-windows-binary');

      const splitCmd = (c) => [...c.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
      const execAsync = (child, input) => new Promise((resolve, reject) => {
        let stdout = '', stderr = '';
        child.stdout.on('data', (c) => { stdout += c; });
        child.stderr.on('data', (c) => { stderr += c; });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
        child.stdin.end(input);
      });
      const runShell = async (label, child, input) => {
        const before = received.length;
        const r = await execAsync(child, input);
        assert.equal(r.status, 0, `${label} failed (status=${r.status}): stdout=${r.stdout} stderr=${r.stderr}`);
        assert.doesNotMatch(`${r.stdout}${r.stderr}`, /HIJACKED/, `${label} executed CWD decoy`);
        assert.equal(received.length, before + 1, `${label} did not deliver hook event`);
        return r;
      };

      const codexPayload = JSON.stringify({ session_id: 'sec-codex', hook_event_name: 'UserPromptSubmit', prompt: 'ok' });
      await runShell('codex cmd-shell', spawn(codexCmd, { cwd: decoyCwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'] }), codexPayload);
      assert.equal(received.at(-1).agent, 'codex');
      await runShell('codex powershell', spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', codexCmd], { cwd: decoyCwd, stdio: ['pipe', 'pipe', 'pipe'] }), codexPayload);
      assert.equal(received.at(-1).agent, 'codex');

      const agyPayload = JSON.stringify({ session_id: 'sec-agy' });
      const [agyExe, ...agyArgv] = splitCmd(agyCmd);
      for (const [label, makeChild] of [
        ['agy cmd-shell', () => spawn(agyCmd, { cwd: decoyCwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'] })],
        ['agy cmd /c', () => spawn('cmd.exe', ['/c', agyCmd], { cwd: decoyCwd, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'pipe'] })],
        ['agy powershell', () => spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', agyCmd], { cwd: decoyCwd, stdio: ['pipe', 'pipe', 'pipe'] })],
        ['agy CreateProcess argv', () => spawn(agyExe, agyArgv, { cwd: decoyCwd, stdio: ['pipe', 'pipe', 'pipe'] })],
      ]) {
        const res = await runShell(label, makeChild(), agyPayload);
        assert.deepEqual(JSON.parse(res.stdout), { decision: '' }, `${label} must print clean Stop JSON`);
        assert.equal(received.at(-1).agent, 'antigravity');
        assert.equal(received.at(-1).hook_event_name, 'Stop');
      }
    }
  } finally {
    srv.closeAllConnections();
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('single-agent uninstall runs shared cleanup only when no other bridge remains', { timeout: 25_000 }, () => {
  const cli = path.resolve('bin/cli.mjs');
  for (const agent of ['codex', 'opencode', 'antigravity']) {
    const other = agent === 'codex' ? 'antigravity' : 'codex';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `station-uninst-${agent}-`));
    const appdata = path.join(dir, 'appdata');
    const dataDir = path.join(dir, 'data');
    const env = {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      APPDATA: appdata,
      LOCALAPPDATA: path.join(dir, 'localapp'),
      XDG_CONFIG_HOME: path.join(dir, 'xdg'),
      CODEX_HOME: path.join(dir, 'codex'),
      CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
      STATION_DATA_DIR: dataDir,
      OFFICE_DATA_DIR: dataDir,
      STATION_OPENCODE_BIN: path.join(dir, 'no-opencode'),
      PATH: '',
      Path: '',
    };
    const editorBase = process.platform === 'darwin' ? path.join(dir, 'Library', 'Application Support')
      : process.platform === 'win32' ? appdata : path.join(dir, '.config');
    const editorSettings = path.join(editorBase, 'Code', 'User', 'settings.json');
    const wrapperPath = path.join(dataDir, 'claude-switch.sh');
    const nodeWrap = path.join(dataDir, 'node-hook.cmd');
    const winVbs = path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'My Station.vbs');
    const seedShared = () => {
      fs.mkdirSync(path.dirname(editorSettings), { recursive: true });
      fs.writeFileSync(editorSettings, JSON.stringify({ 'claudeCode.claudeProcessWrapper': wrapperPath, keep: true }));
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(nodeWrap, '@echo off\r\n');
      if (process.platform === 'win32') {
        fs.mkdirSync(path.dirname(winVbs), { recursive: true });
        fs.writeFileSync(winVbs, "' test startup\r\n");
      }
    };
    const run = (...cliArgs) => {
      const r = spawnSync(process.execPath, [cli, ...cliArgs], { env, encoding: 'utf8' });
      assert.equal(r.status, 0, `${cliArgs.join(' ')} failed: ${r.stdout}${r.stderr}`);
      return r;
    };
    try {
      // 1. Both agent and another bridge installed -> uninstalling agent must SKIP shared cleanup
      run('install', '--agent', agent, '--no-panel', '--no-menubar');
      run('install', '--agent', other, '--no-panel', '--no-menubar');
      seedShared();
      run('uninstall', '--agent', agent);
      assert.equal(JSON.parse(fs.readFileSync(editorSettings, 'utf8'))['claudeCode.claudeProcessWrapper'], wrapperPath, `${agent}: must skip shared cleanup while ${other} remains`);
      assert.equal(fs.existsSync(nodeWrap), true, `${agent}: must keep node-hook.cmd while ${other} remains`);
      if (process.platform === 'win32') assert.equal(fs.existsSync(winVbs), true, `${agent}: must keep startup service while ${other} remains`);

      // 2. Remove the other bridge, re-install only target agent -> uninstalling agent MUST run shared cleanup
      run('uninstall', '--agent', other);
      run('install', '--agent', agent, '--no-panel', '--no-menubar');
      seedShared();
      run('uninstall', '--agent', agent);
      const afterEditor = JSON.parse(fs.readFileSync(editorSettings, 'utf8'));
      assert.equal(afterEditor['claudeCode.claudeProcessWrapper'], undefined, `${agent}: must unwrap editors when last bridge is uninstalled`);
      assert.equal(afterEditor.keep, true);
      assert.equal(fs.existsSync(nodeWrap), false, `${agent}: must remove node-hook.cmd when last bridge is uninstalled`);
      if (process.platform === 'win32') assert.equal(fs.existsSync(winVbs), false, `${agent}: must remove startup service when last bridge is uninstalled`);

      // 3. Passing --settings must skip shared cleanup even when no other bridge exists
      const custom = path.join(dir, `custom-${agent}${agent === 'opencode' ? '.js' : '.json'}`);
      run('install', '--agent', agent, '--settings', custom);
      seedShared();
      run('uninstall', '--agent', agent, '--settings', custom);
      assert.equal(JSON.parse(fs.readFileSync(editorSettings, 'utf8'))['claudeCode.claudeProcessWrapper'], wrapperPath, `${agent}: --settings must skip shared cleanup`);
      if (process.platform === 'win32') assert.equal(fs.existsSync(winVbs), true, `${agent}: --settings must keep startup service`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
