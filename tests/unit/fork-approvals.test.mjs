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
import { createApprovals } from '../../server/approvals.mjs';
import { createWork } from '../../server/work.mjs';
import { normalizeTool } from '../../server/agent-events.mjs';
import { stopProcess } from '../../server/agent-rpc.mjs';

const makeRes = () => {
  const out = { body: null, ended: false, listeners: {} };
  out.writeHead = () => out;
  out.end = (b = '') => { out.body = b; out.ended = true; };
  out.on = (ev, fn) => { out.listeners[ev] = fn; };
  return out;
};

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

test('tasks.of isolates forked tasks from parent from.sid and only falls back when !from.fork && !t.sid', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-tasks-fork-'));
  const script = path.join(dir, 'hold.mjs');
  fs.writeFileSync(script, 'setTimeout(() => {}, 10000);');
  const tasks = createTasks({
    dataDir: dir,
    claude: () => ({ file: process.execPath, args: [script] }),
    env: () => process.env,
  });
  try {
    const forked = tasks.start({ dir, text: 'fork work', from: { agent: 'claude', sid: 'parent-ide', fork: true } });
    assert.equal(forked.ok, true);
    assert.equal(tasks.of('parent-ide'), null, 'forked task must never claim live parent from.sid');
    tasks.bind({ task: forked.task.id, sid: 'fork-child' });
    assert.equal(tasks.of('parent-ide'), null, 'forked task still must not claim parent from.sid after bind');
    assert.equal(tasks.of('fork-child')?.id, forked.task.id);

    const direct = tasks.start({ dir, text: 'direct work', from: { agent: 'claude', sid: 'direct-orig', fork: false } });
    assert.equal(direct.ok, true);
    assert.equal(tasks.of('direct-orig')?.id, direct.task.id, 'non-forked task falls back to from.sid while !t.sid');
    tasks.bind({ task: direct.task.id, sid: 'direct-bound' });
    assert.equal(tasks.of('direct-bound')?.id, direct.task.id);
    assert.equal(tasks.of('direct-orig'), null, 'once t.sid is bound, from.sid fallback stops');
  } finally {
    const exiting = tasks.list().map((t) => {
      const proc = tasks.get(t.id)?.proc;
      return proc && proc.exitCode === null && proc.signalCode === null ? once(proc, 'close').catch(() => {}) : null;
    }).filter(Boolean);
    for (const t of tasks.list()) tasks.stop(t.id);
    await Promise.all(exiting);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('onPermission and onQuestion ignore live parent IDE session of a forked task, resolve folded fork parent session, and bind headless onQuestion card/push', async () => {
  const parentSess = { id: 'sess-parent-1', sid: 'ide-live', name: 'my-app', status: 'rest' };
  const sessions = new Map([['p100', parentSess]]);
  const workUpdates = [];
  const pushes = [];
  const cards = new Map([['t-fork', { id: 'card-1', steps: [], n: 0 }]]);
  const forkTask = { id: 't-fork', agent: 'claude', mode: 'print', sid: 'fork-sid-9', from: { id: parentSess.id, sid: 'ide-live', agent: 'claude', fork: true } };
  const approvals = createApprovals({
    prefs: { get: (k) => (k === 'phoneApprove' ? true : false) },
    push: { count: () => 1, notify: async (m) => { pushes.push(m); return [201]; } },
    tasks: {
      of: (sid) => (sid === 'fork-sid-9' ? forkTask : null),
      list: () => [forkTask],
    },
    cards,
    chat: { setWork: (id, patch) => workUpdates.push({ id, patch }), denyCard: () => null, setDeny: () => {} },
    sessions,
    bySid: (sid) => (sid === 'ide-live' ? parentSess : null),
    scanSessions: async () => {},
    pub: (s) => s,
    broadcast: () => {},
    classifyVi: async () => ({ type: 'bash', label: 'cmd' }),
    normalizeTool,
    undo: { reject: () => {} },
    undoTools: new Set(),
    fileOf: () => '',
    loopLabel: () => '',
    actionLog: path.join(os.tmpdir(), 'station-fork-approvals.log'),
    tr: (k) => k,
    idleSeconds: () => 10,
  });
  const prevIdle = process.env.STATION_IDLE_SEC;
  process.env.STATION_IDLE_SEC = '10';
  try {
    // 1. Live IDE parent session must NOT be hijacked by the forked headless task
    const idePermRes = makeRes();
    await approvals.onPermission({ agent: 'claude', session_id: 'ide-live', tool_name: 'Bash', tool_input: { command: 'ls' } }, idePermRes, false, 600_000);
    assert.equal(idePermRes.ended, true, 'live IDE permission must not be held as headless by forked task');
    assert.equal(idePermRes.body, '');

    const ideAskRes = makeRes();
    await approvals.onQuestion({
      agent: 'claude', session_id: 'ide-live', tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Pick one?', options: [{ label: 'A' }] }] },
    }, ideAskRes, false, 600_000);
    assert.equal(ideAskRes.ended, true, 'live IDE question must not be held as headless by forked task');
    assert.equal(ideAskRes.body, '');

    // 2. Folded fork child sid resolves parent session via tasks.of(sid).from.id on onPermission
    const forkPermRes = makeRes();
    await approvals.onPermission({ agent: 'claude', session_id: 'fork-sid-9', tool_name: 'Bash', tool_input: { command: 'npm test' } }, forkPermRes, false, 600_000);
    assert.equal(forkPermRes.ended, false);
    const [permId, permEntry] = [...approvals.pending][0];
    assert.equal(permEntry.sess, parentSess.id, 'folded fork permission resolves parent session id');
    assert.equal(permEntry.name, parentSess.name);
    approvals.settlePerm(permId);

    // 3. Headless claude -p onQuestion resolves parent session, updates work card, and sends pushOut
    workUpdates.length = 0;
    pushes.length = 0;
    const forkAskRes = makeRes();
    await approvals.onQuestion({
      agent: 'claude', session_id: 'fork-sid-9', tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Ship now?', options: [{ label: 'Yes' }] }] },
    }, forkAskRes, false, 600_000);
    assert.equal(forkAskRes.ended, false);
    const [askId, askEntry] = [...approvals.pending][0];
    assert.equal(askEntry.sess, parentSess.id, 'folded fork question resolves parent session id');
    assert.equal(askEntry.headless, true);
    assert.ok(workUpdates.some((u) => u.id === 'card-1' && u.patch.state === 'wait'), 'headless onQuestion updates work card');
    assert.ok(pushes.length >= 1, 'headless onQuestion sends pushOut when phoneApprove is enabled');
    approvals.settlePerm(askId);
  } finally {
    for (const id of [...approvals.pending.keys()]) approvals.settlePerm(id);
    if (prevIdle === undefined) delete process.env.STATION_IDLE_SEC; else process.env.STATION_IDLE_SEC = prevIdle;
  }
});

test('startBg passes --fork-session and does not stop parent bg session when t.from.fork is true', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-bg-fork-'));
  let capturedArgs = null, stopCalls = 0;
  let resolveRun;
  const runDone = new Promise((r) => { resolveRun = r; });
  const bg = {
    want: () => true,
    probe: async () => ({ ok: true }),
    settings: () => path.join(dir, 'bg-settings.json'),
    list: async () => [{ id: 'job-parent', sessionId: 'parent-sid', pid: 1234, state: 'idle' }],
    stop: async () => { stopCalls++; return true; },
    run: async (_bin, args) => {
      capturedArgs = args;
      resolveRun();
      return { code: 0, out: 'Backgrounded · abcdef12', err: '' };
    },
  };
  const tasks = createTasks({
    dataDir: dir,
    claude: () => ({ file: 'claude' }),
    env: () => process.env,
    bg,
  });
  try {
    const r = tasks.start({ dir, text: 'branch task', from: { agent: 'claude', sid: 'parent-sid', fork: true } });
    assert.equal(r.ok, true);
    await runDone;
    await new Promise((r2) => setTimeout(r2, 20));
    assert.ok(Array.isArray(capturedArgs), 'bg.run should be called');
    assert.ok(capturedArgs.includes('--resume'), 'passes --resume');
    assert.ok(capturedArgs.includes('parent-sid'), 'passes parent sid');
    assert.ok(capturedArgs.includes('--fork-session'), 'passes --fork-session when t.from.fork is true');
    assert.equal(stopCalls, 0, 'must not stop parent bg session when forking');
  } finally {
    for (const t of tasks.list()) tasks.stop(t.id);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('work.mjs restores prevSid on failed fork/branch start before t.sid is obtained', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-work-prevsid-'));
  const failScript = path.join(dir, 'fail.mjs');
  fs.writeFileSync(failScript, 'process.exit(1);');
  const sessions = new Map();
  const work = createWork({
    root: dir, dataDir: dir, port: 4310, claudeDir: path.join(dir, '.claude'),
    prefs: { get: () => false }, tr: (k) => k, actionLog: path.join(dir, 'actions.log'),
    sessions, bySid: () => null, sessionsIn: () => [], pub: (s) => s, broadcast: () => {},
    chat: {
      state: { msgs: [] },
      say: () => {}, photo: () => {}, system: () => {}, working: () => {},
      workCard: () => ({ id: 'c1' }), setWork: () => {},
    },
    getKnownDirs: () => [dir], getStranded: () => ({ dirOf: () => null }),
    cacheOut: () => null, tilde: (p) => p, sameDir: (a, b) => path.resolve(a) === path.resolve(b),
    findClaude: () => ({ file: process.execPath, args: [failScript] }),
    findCodex: () => null, findOpenCode: () => null, findAntigravity: () => null,
    getNowDir: () => '', acctOf: () => '', dirOfSlug: () => '', getPinDir: () => dir,
    closingOnPurpose: () => {}, setEditorWrapper: () => [], setEditorsNow: () => {},
    sysSnapshot: async () => null, sysAction: async () => null,
    getPending: () => new Map(), giveBack: () => {}, taskPermission: async () => false,
    onHook: () => {}, pushOut: () => {},
  });
  try {
    const key = `dir:${dir}`;
    const prevAt = Date.now() - 10_000;
    work.threads.set(key, { sid: 'good-prev-sid', at: prevAt, running: false });
    const [code] = await work.giveWork({ dir, text: 'try fresh branch', fresh: true }, 'mac');
    assert.equal(code, 200);
    for (let i = 0; i < 60 && work.tasks.list().length; i++) await new Promise((r) => setTimeout(r, 50));
    const restored = work.threads.get(key);
    assert.equal(restored?.sid, 'good-prev-sid', 'prevSid must be restored when task exits without obtaining a new sid');
    assert.equal(restored?.running, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server folds stray SessionStart into parent on /hook/bind and returns explicit PreToolUse deny JSON for headless ask deny', { timeout: 25_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-fork-srv-'));
  const port = await freePort();
  const holdClaude = path.join(dir, 'hold-claude.mjs');
  fs.writeFileSync(holdClaude, 'setTimeout(() => {}, 20000);');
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
    STATION_CLAUDE_BIN: holdClaude,
  });
  const srv = spawn(process.execPath, ['server/index.mjs'], { env, stdio: 'ignore', windowsHide: true });
  const base = `http://127.0.0.1:${port}`;
  const post = (p, b) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const snap = async () => (await (await fetch(`${base}/api/live`)).json()).msgs[0];
  try {
    let up = false;
    for (let i = 0; i < 120 && !up; i++) {
      try { up = (await fetch(`${base}/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    assert.ok(up, 'server started');

    // Register a parent Claude session
    await post('/event', { session_id: 'parent-1', hook_event_name: 'SessionStart', cwd: dir });
    let s0 = null;
    for (let i = 0; i < 40 && !s0; i++) {
      s0 = (await snap()).sessions.find((x) => x.sid === 'parent-1');
      if (!s0) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(s0, 'parent session created');

    // Start a task from parent-1 (produces a forked or child task bound to parent-1)
    const startRes = await (await post('/api/tasks', { sid: 'parent-1', text: 'do work' })).json();
    assert.equal(startRes.ok, true);
    const taskId = startRes.task.id;

    // Race: /event SessionStart arrives for forked child sid BEFORE /hook/bind!
    await post('/event', { session_id: 'fork-race-1', hook_event_name: 'SessionStart', cwd: dir });
    for (let i = 0; i < 40; i++) {
      if ((await snap()).sessions.some((x) => x.sid === 'fork-race-1')) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal((await snap()).sessions.some((x) => x.sid === 'fork-race-1'), true, 'stray session existed before /hook/bind');

    // Now /hook/bind arrives -> stray session must be folded/dropped immediately
    await post(`/hook/bind?task=${encodeURIComponent(taskId)}`, { session_id: 'fork-race-1' });
    const afterBind = (await snap()).sessions;
    assert.equal(afterBind.some((x) => x.sid === 'fork-race-1'), false, 'stray forked session must be dropped on /hook/bind');
    assert.equal(afterBind.some((x) => x.sid === 'parent-1'), true, 'parent session remains');

    // Send a headless AskUserQuestion hook for fork-race-1 and deny it via /api/perm
    const hookReq = new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/hook/question', method: 'POST',
        headers: { 'content-type': 'application/json', 'x-office-wait': '60' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      req.on('error', reject);
      req.end(JSON.stringify({
        session_id: 'fork-race-1',
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }] },
      }));
    });
    let askPerm = null;
    for (let i = 0; i < 60 && !askPerm; i++) {
      askPerm = (await snap()).perms.find((p) => p.kind === 'ask');
      if (!askPerm) await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(askPerm, 'headless AskUserQuestion is held');
    assert.equal(askPerm.headless, true);
    assert.equal(askPerm.sess, s0.id, 'folded fork question maps to parent session');

    const denyRes = await post('/api/perm', { id: askPerm.id, choice: 'deny' });
    assert.equal(denyRes.status, 200);
    const hookBody = await hookReq;
    assert.deepEqual(JSON.parse(hookBody), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Denied from My Station',
      },
    });
  } finally {
    if (srv.exitCode === null && srv.signalCode === null) { const ended = once(srv, 'exit'); stopProcess(srv); await ended; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
