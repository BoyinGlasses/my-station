import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createTasks } from '../../server/tasks.mjs';
import { createWork } from '../../server/work.mjs';
import { stopProcess } from '../../server/agent-rpc.mjs';

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

test('createTasks prunes task-images older than 24h while preserving recent files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-prune-img-'));
  const imgDir = path.join(dir, 'task-images');
  fs.mkdirSync(imgDir, { recursive: true });
  const oldFile = path.join(imgDir, 'old-1.png');
  const freshFile = path.join(imgDir, 'fresh-1.png');
  fs.writeFileSync(oldFile, 'old');
  fs.writeFileSync(freshFile, 'fresh');
  const oldTime = new Date(Date.now() - 25 * 3600e3);
  fs.utimesSync(oldFile, oldTime, oldTime);
  try {
    createTasks({ dataDir: dir, claude: () => null, env: () => process.env });
    assert.equal(fs.existsSync(oldFile), false, 'image older than 24h must be pruned on init');
    assert.equal(fs.existsSync(freshFile), true, 'recent image must be preserved');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('STATION_TASK_TIMEOUT_MS aborts hung print and RPC tasks promptly and clears running slot', { timeout: 15_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-timeout-'));
  const hangPrint = path.join(dir, 'hang-print.mjs');
  const hangRpc = path.join(dir, 'hang-rpc.mjs');
  fs.writeFileSync(hangPrint, 'setTimeout(() => {}, 30000);');
  fs.writeFileSync(hangRpc, `import readline from 'node:readline';
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    for await (const line of readline.createInterface({ input: process.stdin })) {
      const q = JSON.parse(line);
      if (q.method === 'initialize') send({ id: q.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      else if (q.method === 'session/new') send({ id: q.id, result: { sessionId: 's-hang' } });
      // Never respond to session/prompt -> must time out
    }
  `);
  const prevS = process.env.STATION_TASK_TIMEOUT_MS, prevO = process.env.OFFICE_TASK_TIMEOUT_MS;
  process.env.STATION_TASK_TIMEOUT_MS = '350';
  delete process.env.OFFICE_TASK_TIMEOUT_MS;
  let tp = null, tr = null;
  try {
    let finishPrint;
    const printDone = new Promise((r) => { finishPrint = r; });
    const tasks1 = createTasks({
      dataDir: dir,
      claude: () => ({ file: process.execPath, args: [hangPrint] }),
      env: () => process.env,
      onDone: finishPrint,
    });
    assert.equal(tasks1.start({ dir, text: 'hang print' }).ok, true);
    tp = await printDone;
    assert.match(tp.error, /timed out/i);
    assert.deepEqual(tasks1.list(), []);

    let finishRpc;
    const rpcDone = new Promise((r) => { finishRpc = r; });
    const tasks2 = createTasks({
      dataDir: dir,
      claude: () => null,
      opencode: () => ({ file: process.execPath, args: [hangRpc], protocol: 'acp' }),
      env: () => process.env,
      onDone: finishRpc,
    });
    assert.equal(tasks2.start({ dir, text: 'hang rpc', from: { agent: 'opencode' } }).ok, true);
    tr = await rpcDone;
    assert.match(tr.error, /timed out/i);
    assert.deepEqual(tasks2.list(), []);
  } finally {
    if (prevS === undefined) delete process.env.STATION_TASK_TIMEOUT_MS; else process.env.STATION_TASK_TIMEOUT_MS = prevS;
    if (prevO === undefined) delete process.env.OFFICE_TASK_TIMEOUT_MS; else process.env.OFFICE_TASK_TIMEOUT_MS = prevO;
    for (const p of [tp?.proc, tr?.proc]) {
      if (p && p.exitCode === null && p.signalCode === null) {
        try { p.kill(); } catch { /* already gone */ }
        await Promise.race([once(p, 'exit'), new Promise((r) => setTimeout(r, 2000))]);
      }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('work.stepOf formats PowerShell commands with shell prefix like Bash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-work-ps-'));
  try {
    const work = createWork({
      root: dir, dataDir: dir, port: 4310, claudeDir: path.join(dir, '.claude'),
      prefs: { get: () => false }, tr: (k) => k, actionLog: path.join(dir, 'actions.log'),
      sessions: new Map(), bySid: () => null, sessionsIn: () => [], pub: (s) => s, broadcast: () => {},
      chat: { state: { msgs: [] }, say: () => {}, photo: () => {}, system: () => {}, working: () => {}, workCard: () => null, setWork: () => {} },
      getKnownDirs: () => [], getStranded: () => ({ dirOf: () => null }), cacheOut: () => null,
      tilde: (p) => p, sameDir: (a, b) => a === b,
      findClaude: () => null, findCodex: () => null, findOpenCode: () => null, findAntigravity: () => null,
      getNowDir: () => '', acctOf: () => '', dirOfSlug: () => '', getPinDir: () => dir,
      closingOnPurpose: () => {}, setEditorWrapper: () => [], setEditorsNow: () => {},
      sysSnapshot: async () => null, sysAction: async () => null,
      getPending: () => new Map(), giveBack: () => {}, taskPermission: async () => false,
      onHook: () => {}, pushOut: () => {},
    });
    assert.equal(work.stepOf('PowerShell', { command: 'Get-Process' }), '▶ Get-Process');
    assert.equal(work.stepOf('PowerShell', { description: 'List procs', command: 'Get-Process' }), '▶ List procs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runPrint places all CLI flags before -- separator so dash-prefixed prompts stay positional', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-print-args-'));
  const dumpArgs = path.join(dir, 'dump-args.mjs');
  const outArgs = path.join(dir, 'args.json');
  fs.writeFileSync(dumpArgs, `import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(outArgs)}, JSON.stringify(process.argv.slice(2)));
    console.log(JSON.stringify({ type: 'result', result: 'ok' }));
  `);
  try {
    let finish;
    const done = new Promise((r) => { finish = r; });
    const tasks = createTasks({
      dataDir: dir,
      claude: () => ({ file: process.execPath, args: [dumpArgs] }),
      env: () => process.env,
      onDone: finish,
    });
    const prompt = '--permission-mode=bypassPermissions - bullet prompt';
    assert.equal(tasks.start({ dir, text: prompt, model: 'sonnet', system: 'be brief' }).ok, true);
    const t = await done;
    assert.equal(t.result, 'ok');
    const argv = JSON.parse(fs.readFileSync(outArgs, 'utf8'));
    const sep = argv.indexOf('--');
    assert.ok(sep > 0, 'args must include -- separator before prompt');
    assert.equal(argv[sep + 1], prompt);
    assert.equal(argv.length, sep + 2, 'prompt must be the only argument after --');
    assert.ok(argv.indexOf('--output-format') < sep);
    assert.ok(argv.indexOf('--model') < sep);
    assert.ok(argv.indexOf('--append-system-prompt') < sep);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('server /api/panel uses tightest non-expired Antigravity quota bucket and blocks panel allow on >400-char risky command', { timeout: 25_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-panel-ag-'));
  const port = await freePort();
  const futureReset = new Date(Date.now() + 3600e3).toISOString();
  const pastReset = new Date(Date.now() - 3600e3).toISOString();
  const fakeAgy = path.join(dir, 'fake-agy.mjs');
  fs.writeFileSync(fakeAgy, `if (process.argv[2] === 'usage') console.log(JSON.stringify({
    command: { data: { groups: [
      { name: 'Gemini', buckets: [{ id: 'g1', window: '5h', remaining_fraction: 0.9, reset_time: ${JSON.stringify(futureReset)} }] },
      { name: 'Claude', buckets: [{ id: 'c1', window: '5h', remaining_fraction: 0.04, reset_time: ${JSON.stringify(futureReset)} }] },
      { name: 'Expired', buckets: [{ id: 'e1', window: '5h', remaining_fraction: 0.0, reset_time: ${JSON.stringify(pastReset)} }] },
    ] } },
  }));`);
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
    STATION_TRANSLATE: '0',
    STATION_USAGE: '0',
    STATION_CI: '0',
    STATION_VAULT: '0',
    STATION_CODEX_PROCS: '0',
    STATION_AG_RUNS: '0',
    STATION_ANTIGRAVITY_BIN: fakeAgy,
    STATION_CODEX_BIN: path.join(dir, 'missing-codex'),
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

    // Wait for agy usage --json initial read -> row[1] is 96% -> panel level must be 'critical'
    let panel = null;
    for (let i = 0; i < 60; i++) {
      panel = await (await fetch(`${base}/api/panel`)).json();
      if (panel.level === 'critical') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(panel.level, 'critical', 'panelOut must pick max non-expired pct across all agy rows');

    // Register focused page so /hook/permission holds a >400-char risky command
    await post('/api/presence', { page: 'p1', focused: true });
    const longCmd = `echo ${'a'.repeat(420)} && rm -rf /`;
    const hookReq = new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/hook/permission', method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ session_id: 's-risky', tool_name: 'Bash', tool_input: { command: longCmd } }));
    });
    let held = null;
    for (let i = 0; i < 60 && !held; i++) {
      held = (await (await fetch(`${base}/api/panel`)).json()).held[0];
      if (!held) await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(held, 'permission held');
    assert.equal(held.risky, true, 'panel held entry must flag unclipped >400-char command as risky');

    const allowRes = await post('/api/panel/answer', { id: held.id, choice: 'allow' });
    assert.equal(allowRes.status, 403, '/api/panel/answer must reject allow for unclipped risky command');
    const denyRes = await post('/api/panel/answer', { id: held.id, choice: 'deny' });
    assert.equal(denyRes.status, 200);
    assert.match(await hookReq, /"behavior":"deny"/);
  } finally {
    if (srv.exitCode === null && srv.signalCode === null) { const ended = once(srv, 'exit'); stopProcess(srv); await ended; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
