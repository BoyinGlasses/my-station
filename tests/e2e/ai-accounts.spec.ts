import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { test, expect } from '@playwright/test';
import { fakeAuth } from './fake-codex.mjs';

// Codex accounts + Antigravity read-only CLI quota (`agy usage --json`) in the plan card.
const OUT = path.resolve(process.env.E2E_OUT || 'test-results', 'ai-accounts');
const PORT = (Number(process.env.E2E_PORT) || 4399) + 36, BASE = `http://127.0.0.1:${PORT}`;
const HOME = path.join(OUT, 'home'), FAKE = path.join(OUT, 'fake-codex'), FAKE_AGY = path.join(OUT, 'fake-agy.mjs');
let server: ChildProcess | null = null;
const seatEmail = () => JSON.parse(Buffer.from(JSON.parse(fs.readFileSync(path.join(HOME, '.codex', 'auth.json'), 'utf8')).tokens.id_token.split('.')[1], 'base64url').toString()).email;

test.beforeAll(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true }); fs.mkdirSync(FAKE, { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'auth.json'), JSON.stringify(fakeAuth('ana@example.com')));
  fs.writeFileSync(path.join(FAKE, 'next-login'), 'binh@example.com');
  fs.writeFileSync(path.join(FAKE, 'ana@example.com.json'), JSON.stringify({ primary: 42, secondary: 12 }));
  const future = new Date(Date.now() + 4 * 3600e3).toISOString();
  fs.writeFileSync(FAKE_AGY, `if (process.argv[2] === 'usage') { console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.4, reset_time: ${JSON.stringify(future)} }] }] } } })); process.exit(0); }\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME, USERPROFILE: HOME, NODE_ENV: 'production', OFFICE_PORT: String(PORT), OFFICE_DATA_DIR: path.join(OUT, 'office-data'), OFFICE_LANG: 'en',
    OFFICE_TRANSLATE: '0', OFFICE_USAGE: '0', OFFICE_CI: '0', OFFICE_CLAUDE_BIN: path.resolve('tests/e2e/fake-claude.mjs'),
    OFFICE_CODEX_BIN: path.resolve('tests/e2e/fake-codex.mjs'), OFFICE_ANTIGRAVITY_BIN: FAKE_AGY, FAKE_CODEX_DIR: FAKE, OFFICE_CODEX_PROCS: '0', OFFICE_OPEN_URL: '0' };
  delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;   // (never the real ~/.claude or ~/.codex)
  server = spawn(process.execPath, ['server/index.mjs'], { env, stdio: 'ignore' });
  await expect.poll(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { timeout: 60_000 }).toBe(true);
});
test.afterAll(() => { server?.kill(); });
test.beforeEach(async ({ page }) => { await page.addInitScript(() => { try { localStorage.setItem('office-tips', 'seen'); localStorage.setItem('office-lite', 'on'); } catch { /* private mode */ } }); });

test('Codex: the account signed in shows with its usage, another is added through the sign-in page, "Use" swaps the seat', async ({ page }) => {
  await page.goto(BASE);
  await page.locator('#btn-plan').click();
  // the card's tabs: Claude's accounts first, Codex's a tap away, with the account in use's tightest limit on its tab
  const tabs = page.locator('#plan-tabs');
  await expect(tabs.locator('[data-tab="claude"]')).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.locator('[data-tab="codex"]')).toContainText('42%');
  await expect(page.locator('#plan-pane-claude')).toBeVisible();
  await tabs.locator('[data-tab="codex"]').click();
  await expect(page.locator('#plan-pane-claude')).toBeHidden();
  const sec = page.locator('#plan-ai .ai-sec[data-tool="codex"]');
  const ana = sec.locator('.ai-acct', { hasText: 'ana' });
  await expect(ana.locator('.acct-badge--on')).toBeVisible();
  await expect(ana.locator('.hl-m')).toHaveCount(2);
  await expect(ana.locator('.hl-m').first()).toContainText('42%');
  // adding: the sign-in page (here: the fake's) and the account once Codex says it is done
  await sec.locator('.ai-add').click();
  await expect(sec.locator('.pa-done')).toContainText('binh@example.com');
  await sec.locator('.ai-step .btn--confirm').click();
  const binh = sec.locator('.ai-acct', { hasText: 'binh' });
  await expect(binh).toBeVisible();
  expect(seatEmail()).toBe('ana@example.com');   // (adding doesn't sign the one in use out)
  await binh.hover(); await binh.locator('.acct-use', { hasText: 'Use' }).click();
  await expect(binh.locator('.acct-badge--on')).toBeVisible();
  expect(seatEmail()).toBe('binh@example.com');
  await expect(page.locator('#toast')).toContainText('binh');
  // forgetting one: not the one in use; a second click to be sure
  await ana.hover(); await ana.locator('.ai-remove').click();
  await ana.locator('.ai-remove.is-sure').click();
  await expect(sec.locator('.ai-acct')).toHaveCount(1);
});

test('Antigravity: displays read-only quota from agy usage --json across platforms', async ({ page }) => {
  await page.goto(BASE);
  await page.locator('#btn-plan').click();
  await expect(page.locator('#plan-tabs [data-tab="ag"]')).toContainText('Gemini 60%');
  await page.locator('#plan-tabs [data-tab="ag"]').click();
  const sec = page.locator('#plan-ai .ai-sec[data-tool="ag"]');
  await expect(sec.locator('.ai-head')).toContainText('Antigravity');
  await expect(sec.locator('.hl-m').first()).toContainText('Gemini Models · 5h');
  await expect(sec.locator('.hl-m').first()).toContainText('60%');
  await expect(sec.locator('.ai-add')).toHaveCount(0);
});
