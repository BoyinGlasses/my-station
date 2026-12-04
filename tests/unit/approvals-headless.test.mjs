import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createApprovals } from '../../server/approvals.mjs';
import { normalizeTool } from '../../server/agent-events.mjs';

function makeApprovals({ tasksList = [] } = {}) {
  const broadcasts = [];
  const approvals = createApprovals({
    prefs: { get: () => false },
    push: { count: () => 0, notify: async () => {} },
    tasks: { of: () => null, list: () => tasksList },
    cards: new Map(),
    chat: { setWork: () => {}, denyCard: () => null, setDeny: () => {} },
    sessions: new Map(),
    bySid: () => null,
    scanSessions: async () => {},
    pub: (s) => s,
    broadcast: (m) => broadcasts.push(m),
    classifyVi: async (name) => ({ type: name === 'Bash' ? 'bash' : 'edit', label: name }),
    normalizeTool,
    undo: { reject: () => {} },
    undoTools: new Set(),
    fileOf: () => '',
    loopLabel: () => '',
    actionLog: path.join(os.tmpdir(), 'station-approvals-test.log'),
    tr: (k) => k,
    idleSeconds: () => Infinity,
  });
  return { approvals, broadcasts };
}

test('headless RPC taskPermission survives keepForPhone blur and stays pending until settled', async () => {
  const { approvals } = makeApprovals();
  const task = { id: 't1', agent: 'codex', sid: 's1', from: { name: 'codex' }, stopped: false, ended: false };
  const decision = approvals.taskPermission(task, { tool: 'Bash', input: { command: 'npm test' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(approvals.pending.size, 1);
  const [id, entry] = [...approvals.pending][0];
  assert.equal(entry.headless, true);
  assert.ok(entry.limit >= 60_000, 'headless task permission has long hold limit');
  // Simulate tab blur -> keepForPhone must NOT auto-decline
  await approvals.keepForPhone(id, 'blur');
  assert.equal(approvals.pending.has(id), true, 'blur must not auto-decline RPC permission');
  approvals.settlePerm(id, JSON.stringify(approvals.permDecision(entry, 'allow')));
  assert.equal(await decision, true);
});

test('onPermission holds claude -p headless run even when no page is focused and skips duplicate codex RPC hook', async () => {
  const { approvals } = makeApprovals({
    tasksList: [
      { id: 'c1', agent: 'claude', mode: 'print', sid: 'cl-1', from: { agent: 'claude' } },
      { id: 'x1', agent: 'codex', mode: 'print', sid: 'cx-1', from: { agent: 'codex' } },
    ],
  });
  const makeRes = () => {
    const out = { body: null, ended: false, listeners: {} };
    out.writeHead = () => out;
    out.end = (b = '') => { out.body = b; out.ended = true; };
    out.on = (ev, fn) => { out.listeners[ev] = fn; };
    return out;
  };
  const codexRes = makeRes();
  await approvals.onPermission({ agent: 'codex', session_id: 'cx-1', tool_name: 'shell_command', tool_input: { command: 'ls' } }, codexRes);
  assert.equal(codexRes.ended, true);
  assert.equal(codexRes.body, '', 'Office-owned codex run skips duplicate hook permission');

  const claudeRes = makeRes();
  await approvals.onPermission({ agent: 'claude', session_id: 'cl-1', tool_name: 'Bash', tool_input: { command: 'ls' } }, claudeRes, false, 600_000);
  assert.equal(claudeRes.ended, false, 'claude -p run stays pending even without focused browser tab');
  assert.equal(approvals.pending.size, 1);
  const [id, entry] = [...approvals.pending][0];
  assert.equal(entry.headless, true);
  await approvals.keepForPhone(id, 'blur');
  assert.equal(approvals.pending.has(id), true);
  approvals.settlePerm(id, JSON.stringify(approvals.permDecision(entry, 'allow')));
  assert.equal(claudeRes.ended, true);
  assert.match(claudeRes.body, /"behavior":"allow"/);
});

test('approvals computes risky on unclipped >400-char commands and MCP payloads and exposes risky in permPub', async () => {
  const { approvals, broadcasts } = makeApprovals({
    tasksList: [{ id: 'c1', agent: 'claude', mode: 'print', sid: 'cl-long', from: { agent: 'claude' } }],
  });
  const makeRes = () => {
    const out = { body: null, ended: false, listeners: {} };
    out.writeHead = () => out;
    out.end = (b = '') => { out.body = b; out.ended = true; };
    out.on = (ev, fn) => { out.listeners[ev] = fn; };
    return out;
  };
  const longCmd = `echo ${'a'.repeat(420)} && rm -rf /`;
  const res = makeRes();
  try {
    await approvals.onPermission({ agent: 'claude', session_id: 'cl-long', tool_name: 'Bash', tool_input: { command: longCmd } }, res, false, 600_000);
    const [id, entry] = [...approvals.pending][0];
    assert.ok(entry.detail.length <= 400, 'displayed detail remains clipped to 400 chars');
    assert.equal(entry.risky, 'rmRf', 'entry.risky computed on unclipped command');
    assert.equal(approvals.permPub(entry).risky, 'rmRf', 'permPub exposes risky key');
    assert.equal(broadcasts.find((m) => m.k === 'perm')?.p?.risky, 'rmRf');
    approvals.settlePerm(id);

    // Also check taskPermission with >400-char command
    const task = { id: 't-long', agent: 'codex', sid: 's-long', from: { name: 'codex' }, stopped: false, ended: false };
    const p = approvals.taskPermission(task, { tool: 'Bash', input: { command: longCmd } });
    await new Promise((r) => setTimeout(r, 20));
    const [tid, tentry] = [...approvals.pending][0];
    assert.equal(tentry.risky, 'rmRf');
    assert.equal(approvals.permPub(tentry).risky, 'rmRf');
    approvals.settlePerm(tid, JSON.stringify(approvals.permDecision(tentry, 'deny')));
    assert.equal(await p, false);
  } finally {
    for (const pid of [...approvals.pending.keys()]) approvals.settlePerm(pid);
  }
});
