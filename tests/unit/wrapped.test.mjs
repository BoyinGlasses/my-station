import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { weekSummary } from '../../server/wrapped.mjs';
import { buildTimeline } from '../../src/shared/timeline.js';

// two days of replay logs, one session each, in local time like the server writes them
const at = (day, hh, mm) => new Date(`${day}T${hh}:${mm}:00`).getTime();
const ev = (t, sess, name, dir, type, extra = {}) => ({ t, m: { k: 'ev', e: { sess, type, ts: t, ...extra }, s: { id: sess, name, dir, status: type === 'stop' ? 'idle' : 'work', usage: { cost: 2.5 } }, stats: { prompts: 1, edit: type === 'edit' ? 1 : 0 } } });
const day = (d, sess, name, dir) => [
  ev(at(d, '10', '00'), sess, name, dir, 'prompt', { label: 'add cart' }),
  ev(at(d, '10', '05'), sess, name, dir, 'edit', { label: 'cart.ts' }),
  ev(at(d, '10', '40'), sess, name, dir, 'commit', { label: 'add cart' }),
  ev(at(d, '11', '00'), sess, name, dir, 'stop'),
];

test('a week summary adds up hours, commits, cost and the busiest project', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-wrapped-'));
  try {
    const write = (d, items) => fs.writeFileSync(path.join(dir, `${d}.jsonl`), items.map((x) => JSON.stringify(x)).join('\n') + '\n');
    write('2026-10-25', day('2026-10-25', 'a', 'shop-api', '~/code/shop-api'));
    write('2026-10-26', [...day('2026-10-26', 'b', 'landing', '~/code/landing'), ...day('2026-10-26', 'c', 'landing 2', '~/code/landing')]);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a log');
    const w = await weekSummary({ replayDir: dir, buildTimeline });
    assert.equal(w.days, 2);
    assert.equal(w.from, '2026-10-25');
    assert.equal(w.to, '2026-10-26');
    assert.equal(w.commits, 3);
    assert.equal(w.sessions, 3);
    assert.equal(w.cost, 7.5);
    assert.ok(w.hoursSum > 1.5 && w.hoursSum <= 3, `three one-hour sessions, got ${w.hoursSum}`);
    assert.ok(w.hoursWall <= w.hoursSum, 'two sessions at the same time count once on the clock');
    assert.equal(w.projects[0].name, 'landing');
    assert.equal(w.busiest.day, '2026-10-26');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('weekSummary ignores malformed JSONL lines lacking an m object', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-wrapped-bad-'));
  try {
    const valid = day('2026-10-27', 'a', 'shop-api', '~/code/shop-api');
    const lines = ['null', '{}', JSON.stringify({ t: 1, m: null }), ...valid.map((x) => JSON.stringify(x))];
    fs.writeFileSync(path.join(dir, '2026-10-27.jsonl'), lines.join('\n') + '\n');
    const { weekSummary: freshSummary } = await import(`../../server/wrapped.mjs?bad=${Date.now()}`);
    const w = await freshSummary({ replayDir: dir, buildTimeline });
    assert.equal(w.days, 1);
    assert.equal(w.commits, 1);
    assert.equal(w.sessions, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('weekSummary keys cache by replayDir+days and deduplicates concurrent cold reads', async () => {
  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'office-wrapped-k1-'));
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'office-wrapped-k2-'));
  try {
    const write = (dir, d, items) => fs.writeFileSync(path.join(dir, `${d}.jsonl`), items.map((x) => JSON.stringify(x)).join('\n') + '\n');
    write(d1, '2026-10-25', day('2026-10-25', 'a', 'one', '~/code/one'));
    write(d1, '2026-10-26', day('2026-10-26', 'b', 'one', '~/code/one'));
    write(d2, '2026-10-26', day('2026-10-26', 'c', 'two', '~/code/two'));

    let calls = 0;
    const counted = (...args) => { calls++; return buildTimeline(...args); };
    const [r1, r2] = await Promise.all([
      weekSummary({ replayDir: d1, buildTimeline: counted, days: 7 }),
      weekSummary({ replayDir: d1, buildTimeline: counted, days: 7 }),
    ]);
    assert.equal(r1.days, 2);
    assert.equal(r2.days, 2);
    assert.equal(calls, 2, 'concurrent cold requests share one read pass (2 days, not 4)');

    const oneDay = await weekSummary({ replayDir: d1, buildTimeline, days: 1 });
    assert.equal(oneDay.days, 1);
    const otherDir = await weekSummary({ replayDir: d2, buildTimeline, days: 7 });
    assert.equal(otherDir.days, 1);
    assert.equal(otherDir.projects[0].name, 'two');
  } finally {
    fs.rmSync(d1, { recursive: true, force: true });
    fs.rmSync(d2, { recursive: true, force: true });
  }
});
