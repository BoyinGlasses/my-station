import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTrophies, MILESTONES } from '../../server/trophies.mjs';

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'office-trophies-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const today = () => '2026-10-27';

test('the opening plaque is earned on the first run, without a message', (t) => {
  const sent = [];
  const tr = createTrophies({ dataDir: tmp(t), claudeDir: tmp(t), today, deployRe: /git push .*v\d/, onChange: (p, earned) => sent.push(earned) });
  assert.ok(tr.pub().earned.open);
  assert.equal(sent.length, 0);
});

test('live counts reach a milestone and announce it once', (t) => {
  const sent = [];
  const tr = createTrophies({ dataDir: tmp(t), claudeDir: tmp(t), today, deployRe: /git push .*v\d/, onChange: (p, earned) => sent.push(...earned) });
  tr.bump('deploy');
  assert.deepEqual(sent, ['d1']);
  tr.bump('deploy');
  assert.deepEqual(sent, ['d1'], 'not announced twice');
  assert.equal(tr.pub().totals.deploy, 2);
});

test('a session counts once however many prompts it gets', (t) => {
  const tr = createTrophies({ dataDir: tmp(t), claudeDir: tmp(t), today, deployRe: /x/, onChange: () => {} });
  tr.session('abc'); tr.session('abc'); tr.session('def');
  assert.equal(tr.pub().totals.sessions, 2);
});

test('every milestone has a known kind and a positive threshold', () => {
  for (const m of MILESTONES) { assert.ok(['plaque', 'cup', 'star', 'book', 'rocket', 'medal'].includes(m.kind), m.id); assert.ok(m.n > 0, m.id); }
});

test('malformed or partial totals.json does not crash startup', (t) => {
  for (const raw of ['{}', '[]', 'null', '{"live":null,"earned":[],"sids":"bad"}']) {
    const d = tmp(t);
    fs.writeFileSync(path.join(d, 'totals.json'), raw);
    const tr = createTrophies({ dataDir: d, claudeDir: tmp(t), today, deployRe: /x/, onChange: () => {} });
    assert.equal(tr.pub().totals.prompts, 0);
    tr.bump('prompts');
    assert.equal(tr.pub().totals.prompts, 1);
  }
});

test('concurrent save, bump during flight, and saveSync never lose dirty state or collide on tmp', async (t) => {
  const d = tmp(t);
  const tr = createTrophies({ dataDir: d, claudeDir: tmp(t), today, deployRe: /x/, onChange: () => {} });
  tr.bump('prompts', 1);
  const p1 = tr.save();
  const p2 = tr.save(); // single-flight no-op while p1 is in flight
  tr.bump('prompts', 2); // marks dirty while p1 is awaiting
  await Promise.all([p1, p2]);
  tr.saveSync(); // must still flush because dirty was cleared before await
  const saved = JSON.parse(fs.readFileSync(path.join(d, 'totals.json'), 'utf8'));
  assert.equal(saved.live.prompts, 3);
  assert.equal(fs.readdirSync(d).filter((n) => n.endsWith('.tmp')).length, 0);
});
