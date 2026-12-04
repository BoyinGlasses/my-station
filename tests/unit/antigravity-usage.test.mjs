import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAgyUsage, createAntigravityUsage } from '../../server/antigravity-usage.mjs';

test('parseAgyUsage converts agy usage --json buckets into used percentages and reset times', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const raw = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.94, reset_time: '2026-12-04T15:00:00Z' },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.01, reset_time: '2026-12-10T18:00:00Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', window: '5h', remaining_fraction: 0.2, reset_time: '2026-12-04T11:00:00Z' },
            ],
          },
        ],
      },
    },
  });
  const parsed = parseAgyUsage(raw, now);
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0].pct, 6);
  assert.equal(parsed.rows[0].label, 'Gemini Models · 5h');
  assert.equal(parsed.rows[1].pct, 99);
  assert.equal(parsed.rows[2].pct, 0, 'expired window resets to 0% used');
  assert.equal(parsed.until, Date.parse('2026-12-10T18:00:00Z'));
});

test('createAntigravityUsage runs agy usage --json and returns read-only quota output', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-agy-usage-'));
  try {
    const script = path.join(dir, 'agy.mjs');
    const reset = new Date(Date.now() + 3600e3).toISOString();
    fs.writeFileSync(script, `if (process.argv[2] === 'usage') console.log(JSON.stringify({ command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'g5', window: '5h', remaining_fraction: 0.75, reset_time: ${JSON.stringify(reset)} }] }] } } }));`);
    const u = createAntigravityUsage({ bin: () => ({ file: process.execPath, args: [script] }) });
    const out = await u.refresh();
    assert.equal(out.readOnly, true);
    assert.equal(out.cli, true);
    assert.equal(out.rows[0].pct, 25);
    assert.equal(out.list[0].rows[0].label, 'Gemini Models · 5h');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
