import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createT, LANGS, DEFAULT_LANG } from '../../src/i18n/index.js';

const dicts = Object.fromEntries(Object.entries(LANGS).map(([k, v]) => [k, v.dict]));
const isBranch = (v) => v && typeof v === 'object' && !Array.isArray(v) && !('other' in v);

function walkLeaves(obj, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isBranch(v)) walkLeaves(v, key, out);
    else out.set(key, v);
  }
  return out;
}

const hasKey = (dict, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), dict) !== undefined;

test('en, vi, and th locales have 100% recursive key parity', () => {
  assert.deepEqual(Object.keys(LANGS).sort(), ['en', 'th', 'vi']);
  const enLeaves = walkLeaves(dicts[DEFAULT_LANG]);
  for (const [code, dict] of Object.entries(dicts)) {
    if (code === DEFAULT_LANG) continue;
    const leaves = walkLeaves(dict);
    const extra = [...leaves.keys()].filter((k) => !enLeaves.has(k));
    const missing = [...enLeaves.keys()].filter((k) => !leaves.has(k));
    assert.deepEqual(extra, [], `${code} has unexpected keys`);
    assert.deepEqual(missing, [], `${code} is missing keys from ${DEFAULT_LANG}`);
  }
});

test('required contract and WebGL keys exist in en, vi, and th', () => {
  const required = [
    'server.ai.readOnly',
    'server.tunnel.offline',
    'world.noWebgl',
    'settings.privacyLocalOnly',
    'settings.privacyFailed',
    'lite.setup.checking',
    'lite.setup.failed',
    'lite.setup.retry',
    'lite.setup.title',
    'lite.setup.refresh',
    'lite.setup.cli',
    'lite.setup.bridge',
    'lite.setup.copy',
    'lite.setup.copied',
    'lite.attn.title',
    'lite.attn.stuck',
    'lite.attn.waiting',
    'ai.ag.readOnly',
    'ai.ag.noCli',
    'ai.ag.refresh',
    'chat.task.modelFilter',
    'chat.task.modelFilterLabel',
    'chat.task.modelCount',
    'chat.steer.queued',
  ];
  for (const code of ['en', 'vi', 'th']) {
    const t = createT(code);
    for (const key of required) {
      assert.ok(hasKey(dicts[code], key), `${code} missing ${key}`);
      const val = t(key, { name: 'Agent', n: 2, mark: '✓' });
      assert.notEqual(val, key, `${code} returned raw key for ${key}`);
      assert.ok(String(val).trim().length > 0, `${code} empty value for ${key}`);
    }
  }
});

test('Vietnamese steer hint and sent copy are agent-agnostic', () => {
  const vi = createT('vi');
  assert.doesNotMatch(vi('chat.steer.hint'), /\bClaude\b/i);
  assert.doesNotMatch(vi('chat.steer.sent', { name: 'Codex' }), /\bClaude\b/i);
});

test('every literal translation key in src/panel exists across all locales', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const files = fs.readdirSync(path.join(root, 'src/panel'), { recursive: true })
    .map((f) => path.join('src/panel', String(f)))
    .filter((f) => /\.(m?js|tsx?)$/.test(f));
  const missing = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8').split(/\r?\n/)
      .filter((l) => !/^\s*(\/\/|\/?\*)/.test(l))
      .map((l) => l.replace(/\s\/\/\s.*$/, ''))
      .join('\n');
    for (const m of text.matchAll(/\b(?:tr|t)\(\s*'([a-zA-Z][\w]*(?:\.[\w]+)+)'\s*[,)]/g)) {
      for (const code of ['en', 'vi', 'th']) {
        if (!hasKey(dicts[code], m[1])) missing.push(`${code} ${f}: ${m[1]}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});
