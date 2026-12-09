import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUndo } from '../../server/undo.mjs';

// the office's own copies: made by before() as each file tool is about to write, per turn
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'office-undo-')), work = path.join(root, 'work');
  fs.mkdirSync(work);
  t?.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let t0 = 1_000_000;
  const u = createUndo({ dir: path.join(root, 'undo'), now: () => t0, maxBytes: 100 });
  return { u, f: (n) => path.join(work, n), tick: (ms) => { t0 += ms; return t0; }, root };
}

test('a turn: an edited file back as it was, a new one removed, one changed since left alone, a big one left alone', async (t) => {
  const { u, f, tick, root } = setup(t);
  for (const [n, s] of [['a.txt', 'a before'], ['c.txt', 'c before'], ['big.txt', 'x'.repeat(200)]]) fs.writeFileSync(f(n), s);
  u.prompt('sess-one', 'tidy the files');
  // Claude's file tools, each asked first (the copy is made before the write)
  for (const n of ['a.txt', 'b.txt', 'c.txt', 'big.txt']) u.before('sess-one', f(n));
  u.before('sess-one', f('a.txt'));   // (touched again in the same turn: the first copy stays)
  fs.writeFileSync(f('a.txt'), 'a after'); fs.writeFileSync(f('b.txt'), 'b new'); fs.writeFileSync(f('c.txt'), 'c after'); fs.writeFileSync(f('big.txt'), 'y'.repeat(200));
  const end = tick(10_000) / 1000; u.stop('sess-one');
  for (const n of ['a.txt', 'b.txt', 'big.txt']) fs.utimesSync(f(n), end - 1, end - 1);
  fs.writeFileSync(f('c.txt'), 'c changed by you'); fs.utimesSync(f('c.txt'), end + 3600, end + 3600);   // (an hour later)
  const p = await u.plan('sess-one');
  assert.equal(p.prompt, 'tidy the files');
  assert.deepEqual(Object.fromEntries(p.files.map((x) => [path.basename(x.file), x.action])), { 'a.txt': 'restore', 'b.txt': 'delete', 'c.txt': 'changedAfter', 'big.txt': 'big' });
  const r = await u.apply('sess-one');
  assert.equal(r.done.length, 2);
  assert.equal(fs.readFileSync(f('a.txt'), 'utf8'), 'a before');
  assert.ok(!fs.existsSync(f('b.txt')));
  assert.equal(fs.readFileSync(f('c.txt'), 'utf8'), 'c changed by you');
  // what was there is kept, so the undo can be undone
  const m = JSON.parse(fs.readFileSync(path.join(r.after, 'manifest.json'), 'utf8'));
  assert.deepEqual(m.files.map((x) => fs.readFileSync(path.join(r.after, x.kept), 'utf8')).sort(), ['a after', 'b new']);
  // once is enough
  assert.ok((await u.plan('sess-one')).undone);
  assert.deepEqual((await u.apply('sess-one')).done, []);
  assert.ok(root);
});

test('only the last turn, only after a prompt; the oldest turns\' copies go', async (t) => {
  const { u, f, tick } = setup(t);
  u.before('sess-two', f('x.txt'));   // (no turn yet: nothing kept)
  assert.equal(await u.plan('sess-two'), null);
  fs.writeFileSync(f('x.txt'), 'one');
  for (let i = 0; i < 5; i++) { u.prompt('sess-two', `turn ${i}`); u.before('sess-two', f('x.txt')); fs.writeFileSync(f('x.txt'), `v${i}`); const at = tick(1000) / 1000; fs.utimesSync(f('x.txt'), at, at); u.stop('sess-two'); }   // (written within the turn, by the test's clock)
  const p = await u.plan('sess-two');
  assert.equal(p.prompt, 'turn 4');
  await u.apply('sess-two');
  assert.equal(fs.readFileSync(f('x.txt'), 'utf8'), 'v3');   // (as before the last turn, not before the first)
  assert.equal(fs.readdirSync(path.join(path.dirname(path.dirname(f('x.txt'))), 'undo', 'sess-two')).length, 3);   // (3 turns kept)
});

test('reject drops denied PreToolUse writes so a later human file is not deleted', async (t) => {
  const { u, f, tick } = setup(t);
  u.prompt('sess-deny', 'try writing secret.txt');
  u.before('sess-deny', f('denied.txt'));
  u.reject('sess-deny', f('denied.txt'));
  u.stop('sess-deny');
  // User later creates denied.txt manually within the turn window
  fs.writeFileSync(f('denied.txt'), 'user file');
  const at = tick(100) / 1000;
  fs.utimesSync(f('denied.txt'), at, at);
  assert.equal(await u.plan('sess-deny'), null);
  assert.equal(fs.readFileSync(f('denied.txt'), 'utf8'), 'user file');
});

test('confirmed writes stay tracked even if a subsequent attempt fails', async (t) => {
  const { u, f, tick } = setup(t);
  fs.writeFileSync(f('ok.txt'), 'before');
  u.prompt('sess-ok', 'edit ok.txt');
  u.before('sess-ok', f('ok.txt'));
  fs.writeFileSync(f('ok.txt'), 'after');
  u.confirm('sess-ok', f('ok.txt'));
  u.reject('sess-ok', f('ok.txt'));
  const end = tick(1000) / 1000;
  fs.utimesSync(f('ok.txt'), end - 1, end - 1);
  u.stop('sess-ok');
  const r = await u.apply('sess-ok');
  assert.equal(r.done.length, 1);
  assert.equal(fs.readFileSync(f('ok.txt'), 'utf8'), 'before');
});

test('rejecting an earlier snapshot never reuses or overwrites another file backup', async (t) => {
  const { u, f, tick } = setup(t);
  fs.writeFileSync(f('a.txt'), 'orig-a');
  fs.writeFileSync(f('b.txt'), 'orig-b');
  fs.writeFileSync(f('c.txt'), 'orig-c');
  u.prompt('sess-seq', 'parallel edits');
  u.before('sess-seq', f('a.txt'));
  u.before('sess-seq', f('b.txt'));
  u.reject('sess-seq', f('a.txt'));
  u.before('sess-seq', f('c.txt'));
  fs.writeFileSync(f('b.txt'), 'mod-b');
  fs.writeFileSync(f('c.txt'), 'mod-c');
  const end = tick(1000) / 1000;
  fs.utimesSync(f('b.txt'), end - 1, end - 1);
  fs.utimesSync(f('c.txt'), end - 1, end - 1);
  u.stop('sess-seq');
  const r = await u.apply('sess-seq');
  assert.equal(r.done.length, 2);
  assert.equal(fs.readFileSync(f('b.txt'), 'utf8'), 'orig-b');
  assert.equal(fs.readFileSync(f('c.txt'), 'utf8'), 'orig-c');
});

test('LRU-caps tracked sessions and removes stale startup dirs older than 24h', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'office-undo-lru-'));
  const undoDir = path.join(root, 'undo'), work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  const staleDir = path.join(undoDir, 'stale-sess'), freshDir = path.join(undoDir, 'fresh-sess');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.mkdirSync(freshDir, { recursive: true });
  const oldSec = (Date.now() - 25 * 3600e3) / 1000;
  fs.utimesSync(staleDir, oldSec, oldSec);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const u = createUndo({ dir: undoDir, maxSessions: 2 });
  const wf = path.join(work, 'x.txt');
  fs.writeFileSync(wf, 'v0');
  u.prompt('sess-a', 'a'); u.before('sess-a', wf);
  u.prompt('sess-b', 'b'); u.before('sess-b', wf);
  u.prompt('sess-c', 'c'); u.before('sess-c', wf);
  assert.equal(u.info('sess-a'), null);
  assert.ok(u.info('sess-b'));
  assert.ok(u.info('sess-c'));
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(!fs.existsSync(path.join(undoDir, 'sess-a')));
  assert.ok(!fs.existsSync(staleDir));
  assert.ok(fs.existsSync(freshDir));
});

test('failed restore leaves turn retryable instead of marking undone', async (t) => {
  const { u, f } = setup(t);
  fs.writeFileSync(f('retry.txt'), 'original');
  u.prompt('sess-retry', 'edit');
  u.before('sess-retry', f('retry.txt'));
  // Replace target file with a directory to force writeFile EISDIR failure
  fs.unlinkSync(f('retry.txt'));
  fs.mkdirSync(f('retry.txt'));
  const r1 = await u.apply('sess-retry');
  assert.equal(r1.done.length, 0);
  assert.equal((await u.plan('sess-retry')).undone, 0);
  // Clear blocker and retry restore
  fs.rmdirSync(f('retry.txt'));
  const r2 = await u.apply('sess-retry');
  assert.equal(r2.done.length, 1);
  assert.equal(fs.readFileSync(f('retry.txt'), 'utf8'), 'original');
  assert.ok((await u.plan('sess-retry')).undone);
});

test('dedupes paths case-insensitively on win32', (t) => {
  if (process.platform !== 'win32') return;
  const { u, f } = setup(t);
  fs.writeFileSync(f('MixedCase.txt'), 'v1');
  u.prompt('sess-win', 'case test');
  u.before('sess-win', f('MixedCase.txt'));
  u.before('sess-win', f('mixedcase.txt'));
  assert.equal(u.info('sess-win').n, 1);
  u.confirm('sess-win', f('MIXEDCASE.TXT'));
  u.reject('sess-win', f('mixedcase.txt'));
  assert.equal(u.info('sess-win').n, 1);
});
