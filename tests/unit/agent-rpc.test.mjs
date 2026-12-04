import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTasks } from '../../server/tasks.mjs';
const fixture = new URL('../fixtures/agent-rpc.mjs', import.meta.url).href;

for (const agent of ['codex', 'opencode', 'antigravity']) {
  test(`${agent}: model, resume, image, live result and one-time approvals use the native protocol`, { timeout: 15000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-rpc-')), capture = path.join(dir, 'calls'), script = path.join(dir, 'cli.mjs');
    fs.writeFileSync(script, `import {serveFakeAgent} from ${JSON.stringify(fixture)};await serveFakeAgent({agent:${JSON.stringify(agent)},sid:'owned',capture:${JSON.stringify(capture)},permission:true});`);
    const events = [], permissions = []; let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const bin = () => ({ file: process.execPath, args: [script], protocol: agent === 'codex' ? 'codex' : 'acp' });
    const tasks = createTasks({ dataDir: dir, claude: () => null, [agent]: bin, env: () => process.env, onDone: finish, onEvent: (_t, e) => events.push(e),
      onPermission: async (_t, p) => { permissions.push(p); return true; } });
    try {
      assert.equal(tasks.start({ dir, text: 'work', model: 'custom/model', images: ['data:image/png;base64,YQ=='], from: { agent, sid: 'original', fork: false } }).ok, true);
      const t = await done, call = JSON.parse(fs.readFileSync(capture, 'utf8').trim()), approval = JSON.parse(fs.readFileSync(capture + '.approvals', 'utf8'));
      assert.equal(t.error, ''); assert.equal(t.result, 'done');
      assert.equal(call.start.method, agent === 'codex' ? 'thread/resume' : 'session/load');
      assert.equal(call.model, 'custom/model');
      if (agent !== 'codex') assert.ok(call.requests.some((q) => q.method === 'session/set_config_option' && q.params.configId === 'model' && q.params.value === 'custom/model'));
      assert.equal((call.prompt.input || call.prompt.prompt)[1].type, agent === 'codex' ? 'localImage' : 'image');
      assert.equal(permissions[0].tool, 'Bash');
      assert.equal(agent === 'codex' ? approval.result.decision : approval.result.outcome.optionId, agent === 'codex' ? 'accept' : 'once');
      assert.deepEqual(events.map((e) => e.hook_event_name), ['SessionStart', 'UserPromptSubmit', 'Stop']);
      assert.deepEqual(tasks.list(), []);
    } finally { for (const t of tasks.list()) tasks.stop(t.id); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test(`${agent}: stop cancels the native turn and clears its running slot`, { timeout: 15000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-rpc-stop-')), script = path.join(dir, 'cli.mjs');
    fs.writeFileSync(script, `import {serveFakeAgent} from ${JSON.stringify(fixture)};await serveFakeAgent({agent:${JSON.stringify(agent)}});`);
    let finish; const done = new Promise((resolve) => { finish = resolve; });
    const tasks = createTasks({ dataDir: dir, claude: () => null, [agent]: () => ({ file: process.execPath, args: [script], protocol: agent === 'codex' ? 'codex' : 'acp' }), env: () => process.env, onDone: finish });
    try {
      const r = tasks.start({ dir, text: 'hang', from: { agent } });
      while (!tasks.get(r.task.id)?.sid) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(tasks.stop(r.task.id), true);
      const t = await done; assert.equal(t.stopped, true); assert.equal(t.error, ''); assert.deepEqual(tasks.list(), []);
    } finally { for (const t of tasks.list()) tasks.stop(t.id); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('non-Claude work keeps its own runner, namespace, and secret redaction with background work enabled', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-agent-bg-')), script = path.join(dir, 'cli.mjs');
  fs.writeFileSync(script, `import {serveFakeAgent} from ${JSON.stringify(fixture)};await serveFakeAgent({agent:'codex',sid:'same'});`);
  let finish; const done = new Promise((resolve) => { finish = resolve; });
  const tasks = createTasks({ dataDir: dir, claude: () => null, codex: () => ({ file: process.execPath, args: [script], protocol: 'codex' }), env: () => process.env,
    bg: { want: () => true, probe: () => assert.fail('only Claude probes background support') },
    printSettings: () => assert.fail('only Claude receives hook settings'), onDone: finish });
  try {
    const r = tasks.start({ dir, text: 'work token=example-secret-value', from: { agent: 'codex', sid: 'same', fork: false } });
    assert.equal(r.ok, true);
    assert.equal(r.task.mode, 'print');
    assert.doesNotMatch(r.task.text, /example-secret-value/);
    assert.equal(tasks.of('same'), null);
    assert.equal(tasks.of('codex:same')?.id, r.task.id);
    assert.equal(tasks.of('opencode:same'), null);
    const t = await done;
    assert.equal(t.result, 'done'); assert.equal(t.error, '');
  } finally { for (const t of tasks.list()) tasks.stop(t.id); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a protocol CLI that cannot start clears its running slot and reports the failure', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-missing-task-'));
  try {
    let finish; const done = new Promise((resolve) => { finish = resolve; });
    const tasks = createTasks({ dataDir: dir, claude: () => null, codex: () => ({ file: path.join(dir, 'missing-executable'), protocol: 'codex' }), env: () => process.env, onDone: finish });
    assert.equal(tasks.start({ dir, text: 'work', from: { agent: 'codex', sid: 'source', fork: true } }).ok, true);
    const task = await done;
    assert.ok(task.error);
    assert.deepEqual(tasks.list(), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('createAgentRpc.close resolves promptly even when a grandchild keeps stdout open', { timeout: 10000 }, async () => {
  const { createAgentRpc } = await import('../../server/agent-rpc.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-rpc-pipe-'));
  try {
    const childScript = path.join(dir, 'holder.mjs');
    fs.writeFileSync(childScript, `import { spawn } from 'node:child_process'; import os from 'node:os';
      const sub = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 15000)'], { cwd: os.tmpdir(), stdio: ['ignore', 'inherit', 'inherit'], detached: true });
      sub.unref();
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'ready', params: { pid: sub.pid } }) + '\\n');
      setTimeout(() => {}, 15000);
    `);
    let subPid = 0;
    const ready = new Promise((resolve) => {
      const rpc = createAgentRpc({ file: process.execPath, args: [childScript] }, [], {
        cwd: os.tmpdir(), env: process.env,
        onNotify: (m, p) => { if (m === 'ready') { subPid = p.pid; resolve(rpc); } },
      });
    });
    const rpc = await ready;
    const t0 = Date.now();
    await rpc.close();
    const dt = Date.now() - t0;
    assert.ok(dt < 3500, `close() took ${dt}ms`);
    if (subPid) { try { process.kill(subPid); } catch { /* already gone */ } }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('ACP child subagent permission with kind=allow and legacy OpenCode #variant work cleanly', { timeout: 10000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-rpc-acp-'));
  try {
    const script = path.join(dir, 'acp-child.mjs'), cap = path.join(dir, 'cap.json');
    fs.writeFileSync(script, `import readline from 'node:readline'; import fs from 'node:fs';
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      let setModel = '', permOut = null, promptId = null;
      for await (const line of readline.createInterface({ input: process.stdin })) {
        const q = JSON.parse(line);
        if (q.method === 'initialize') send({ id: q.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (q.method === 'session/new') send({ id: q.id, result: { sessionId: 'parent-1', models: { availableModels: [{ modelId: 'openai/gpt-5' }] } } });
        else if (q.method === 'session/set_model') { setModel = q.params.modelId; send({ id: q.id, result: {} }); }
        else if (q.method === 'session/prompt') {
          promptId = q.id;
          send({ id: 'child-perm', method: 'session/request_permission', params: { sessionId: 'child-sub-1', toolCall: { title: 'bash', kind: 'execute', rawInput: { command: 'echo ok' } }, options: [{ optionId: 'yes', kind: 'allow' }, { optionId: 'no', kind: 'reject' }] } });
        } else if (q.id === 'child-perm') {
          permOut = q.result;
          fs.writeFileSync(${JSON.stringify(cap)}, JSON.stringify({ setModel, permOut }));
          send({ id: promptId, result: { stopReason: 'end_turn' } });
        }
      }
    `);
    let finish; const done = new Promise((r) => { finish = r; });
    const tasks = createTasks({
      dataDir: dir, claude: () => null,
      opencode: () => ({ file: process.execPath, args: [script], protocol: 'acp' }),
      env: () => process.env,
      onPermission: async () => true,
      onDone: finish,
    });
    assert.equal(tasks.start({ dir, text: 'hi', model: 'openai/gpt-5#high', from: { agent: 'opencode' } }).ok, true);
    const t = await done;
    assert.equal(t.error, '');
    const saved = JSON.parse(fs.readFileSync(cap, 'utf8'));
    assert.equal(saved.setModel, 'openai/gpt-5');
    assert.equal(saved.permOut.outcome.optionId, 'yes');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Codex separates commentary from final_answer and tracks item/started for fileChange/mcp/webSearch', { timeout: 10000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-codex-items-'));
  try {
    const script = path.join(dir, 'codex-items.mjs');
    fs.writeFileSync(script, `import readline from 'node:readline';
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      for await (const line of readline.createInterface({ input: process.stdin })) {
        const q = JSON.parse(line);
        if (q.method === 'initialize') send({ id: q.id, result: {} });
        else if (q.method === 'thread/start') send({ id: q.id, result: { thread: { id: 'th1' } } });
        else if (q.method === 'turn/start') {
          send({ id: q.id, result: { turn: { id: 'turn1' } } });
          send({ method: 'item/started', params: { threadId: 'th1', item: { id: 'fc1', type: 'fileChange', changes: [{ path: 'src/a.ts' }] } } });
          send({ method: 'item/completed', params: { threadId: 'th1', item: { id: 'fc1', type: 'fileChange', changes: [{ path: 'src/a.ts' }] } } });
          send({ method: 'item/started', params: { threadId: 'th1', item: { id: 'ws1', type: 'webSearch', query: 'node 22' } } });
          send({ method: 'item/completed', params: { threadId: 'th1', item: { id: 'ws1', type: 'webSearch', query: 'node 22' } } });
          send({ method: 'item/completed', params: { threadId: 'th1', item: { id: 'm1', type: 'agentMessage', phase: 'commentary', text: 'Let me think step by step...' } } });
          send({ method: 'item/completed', params: { threadId: 'th1', item: { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: 'Final concise answer.' } } });
          send({ method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'turn1', status: 'completed' } } });
        }
      }
    `);
    const events = [], steps = [];
    let finish; const done = new Promise((r) => { finish = r; });
    const tasks = createTasks({
      dataDir: dir, claude: () => null,
      codex: () => ({ file: process.execPath, args: [script], protocol: 'codex' }),
      env: () => process.env,
      onStep: (_t, x) => steps.push(x),
      onEvent: (_t, e) => events.push(e),
      onDone: finish,
    });
    assert.equal(tasks.start({ dir, text: 'check', from: { agent: 'codex' } }).ok, true);
    const t = await done;
    assert.equal(t.result, 'Final concise answer.');
    assert.deepEqual(steps.map((s) => s.name), ['Edit', 'WebSearch']);
    assert.ok(events.some((e) => e.hook_event_name === 'PreToolUse' && e.tool_name === 'Edit'));
    assert.ok(events.some((e) => e.hook_event_name === 'PostToolUse' && e.tool_name === 'WebSearch'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ACP session/request_permission falls back to call.title when rawInput lacks payload and prefers *_once options', { timeout: 10000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-rpc-acp-fallback-'));
  try {
    const script = path.join(dir, 'acp-fallback.mjs'), cap = path.join(dir, 'cap.json');
    fs.writeFileSync(script, `import readline from 'node:readline'; import fs from 'node:fs';
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      let promptId = null; const results = [];
      for await (const line of readline.createInterface({ input: process.stdin })) {
        const q = JSON.parse(line);
        if (q.method === 'initialize') send({ id: q.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (q.method === 'session/new') send({ id: q.id, result: { sessionId: 'p1' } });
        else if (q.method === 'session/prompt') {
          promptId = q.id;
          send({ id: 'perm-allow', method: 'session/request_permission', params: {
            sessionId: 'p1',
            toolCall: { title: 'git push --force origin main', kind: 'execute', rawInput: {} },
            options: [{ optionId: 'always-allow', kind: 'allow' }, { optionId: 'once-allow', kind: 'allow_once' }, { optionId: 'always-deny', kind: 'reject' }, { optionId: 'once-deny', kind: 'reject_once' }],
          } });
        } else if (q.id === 'perm-allow') {
          results.push(q.result);
          send({ id: 'perm-deny', method: 'session/request_permission', params: {
            sessionId: 'p1',
            toolCall: { title: 'rm -rf /tmp/x', kind: 'execute' },
            options: [{ optionId: 'always-allow', kind: 'allow' }, { optionId: 'once-allow', kind: 'allow_once' }, { optionId: 'always-deny', kind: 'reject' }, { optionId: 'once-deny', kind: 'reject_once' }],
          } });
        } else if (q.id === 'perm-deny') {
          results.push(q.result);
          fs.writeFileSync(${JSON.stringify(cap)}, JSON.stringify(results));
          send({ id: promptId, result: { stopReason: 'end_turn' } });
        }
      }
    `);
    const seen = [];
    let finish; const done = new Promise((r) => { finish = r; });
    const tasks = createTasks({
      dataDir: dir, claude: () => null,
      opencode: () => ({ file: process.execPath, args: [script], protocol: 'acp' }),
      env: () => process.env,
      onPermission: async (_t, req) => { seen.push(req); return seen.length === 1; },
      onDone: finish,
    });
    assert.equal(tasks.start({ dir, text: 'hi', from: { agent: 'opencode' } }).ok, true);
    const t = await done;
    assert.equal(t.error, '');
    assert.equal(seen[0].tool, 'Bash');
    assert.equal(seen[0].input.command, 'git push --force origin main');
    assert.equal(seen[1].input.command, 'rm -rf /tmp/x');
    const saved = JSON.parse(fs.readFileSync(cap, 'utf8'));
    assert.equal(saved[0].outcome.optionId, 'once-allow', 'must prefer allow_once over allow');
    assert.equal(saved[1].outcome.optionId, 'once-deny', 'must prefer reject_once over reject');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
