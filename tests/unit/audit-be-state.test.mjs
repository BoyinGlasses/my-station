import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('git.pollCi preserves CI and release state when pollNow replaces repo entry concurrently', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-git-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1');
  execFileSync('git', ['add', 'a.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

  const fakeGh = path.join(root, 'fake-gh.mjs');
  fs.writeFileSync(fakeGh, [
    'const args = process.argv.slice(2);',
    'setTimeout(() => {',
    "  if (args[0] === 'run') console.log(JSON.stringify([{ status: 'completed', conclusion: 'failure', workflowName: 'CI', url: 'https://ci.test/1', event: 'push' }]));",
    "  else if (args[0] === 'release') console.log(JSON.stringify([{ tagName: 'v1.0.0', isDraft: false }]));",
    "  else console.log('[]');",
    '}, 180);',
  ].join('\n'));

  const prevGh = process.env.GH_PATH;
  const prevCi = process.env.STATION_CI;
  process.env.GH_PATH = fakeGh;
  process.env.STATION_CI = '1';
  t.after(() => {
    if (prevGh === undefined) delete process.env.GH_PATH; else process.env.GH_PATH = prevGh;
    if (prevCi === undefined) delete process.env.STATION_CI; else process.env.STATION_CI = prevCi;
  });

  const { createGit } = await import(`../../server/git.mjs?race=${Date.now()}`);
  const ciAlerts = [];
  const g = createGit({ onRepo: () => {}, onCommit: () => {}, onPush: () => {}, onCi: (r, was) => ciAlerts.push([r.ci, was]) });
  await g.poll([repo]);
  // Overlap pollCi with pollNow replacing the repo object in `repos`
  const ciJob = g.pollCi();
  await new Promise((r) => setTimeout(r, 40));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v2');
  await g.poll([repo]);
  await ciJob;

  assert.equal(g.repoOf(repo)?.ci, 'red');
  assert.equal(g.repoOf(repo)?.ghRelease, 'v1.0.0');
  assert.equal(ciAlerts.length, 1);
  // A second pollCi must not re-fire the alert because live entry kept `ci: 'red'`
  await g.pollCi();
  assert.equal(ciAlerts.length, 1);
});

test('translate avoids Object.prototype lookup, guards non-object cache, and flushes atomically', async (t) => {
  const { createTranslator } = await import('../../server/translate.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-tr-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Non-object JSON in vi-cache.json must not crash load or flush
  fs.writeFileSync(path.join(root, 'vi-cache.json'), 'null');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => [[['xin chao']]] });
  t.after(() => { globalThis.fetch = origFetch; });

  const nestedDir = path.join(root, 'new-sub');
  const tr1 = createTranslator({ dataDir: root, redact: (s) => s, enabled: () => true, lang: () => 'vi' });
  t.after(() => tr1.stop());
  assert.equal(tr1.cached('constructor'), undefined);
  assert.equal(tr1.cached('toString'), undefined);
  assert.equal(await tr1.toVi('constructor'), 'constructor');

  const tr2 = createTranslator({ dataDir: nestedDir, redact: (s) => s, enabled: () => true, lang: () => 'vi' });
  t.after(() => tr2.stop());
  await tr2.toVi('hello world');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(tr2.cached('hello world'), 'xin chao');
  await tr2.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(nestedDir, 'vi-cache.json'), 'utf8'));
  assert.equal(saved['hello world'], 'xin chao');
  assert.equal(fs.readdirSync(nestedDir).filter((n) => n.endsWith('.tmp')).length, 0);
});

test('replay.range skips malformed JSON lines lacking m object without truncating later events', async (t) => {
  const { createReplay } = await import('../../server/replay.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-replay-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rp = createReplay({ dataDir: root, today: () => '2026-10-30', snapshot: () => ({ k: 'snap', sessions: [] }) });
  fs.writeFileSync(path.join(rp.dir, '2026-10-30.jsonl'), [
    JSON.stringify({ t: 1000, m: { k: 'ev', e: { id: 1 } } }),
    'null',
    '{}',
    JSON.stringify({ t: 1500, m: null }),
    JSON.stringify({ t: 2000, m: { k: 'ev', e: { id: 2 } } }),
  ].join('\n') + '\n');
  const res = await rp.range('2026-10-30', 1000, 3000);
  assert.equal(res.truncated, false);
  assert.deepEqual(res.items.map((x) => x.m.e.id), [1, 2]);
});

test('work.steerTo resolves stranded worktree dir and caps threads map at 300 in memory', async (t) => {
  const { createWork } = await import('../../server/work.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-work-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const strandedDir = path.join(root, 'wt-stranded');
  fs.mkdirSync(strandedDir, { recursive: true });
  // Pre-seed 300 completed threads so the next started thread tests >300 eviction
  const seeded = Array.from({ length: 300 }, (_, i) => [`dir:old-${i}`, { sid: `s-${i}`, at: Date.now(), running: false }]);
  fs.writeFileSync(path.join(root, 'task-threads.json'), JSON.stringify(seeded));

  const stubBin = path.join(root, 'sleep-claude.mjs');
  fs.writeFileSync(stubBin, 'setInterval(() => {}, 10000);');
  const work = createWork({
    root, dataDir: root, port: 4310, claudeDir: path.join(root, '.claude'),
    prefs: { get: () => false }, tr: (k) => k, actionLog: path.join(root, 'actions.log'),
    sessions: new Map(), bySid: () => null, sessionsIn: () => [], pub: (s) => s, broadcast: () => {},
    chat: { state: { msgs: [] }, say: () => {}, system: () => {}, workCard: () => null, setWork: () => {}, working: () => {}, photo: () => {} },
    getKnownDirs: () => [],
    getStranded: () => ({ dirOf: (w) => (path.resolve(w) === path.resolve(strandedDir) ? strandedDir : '') }),
    cacheOut: () => null, tilde: (p) => p, sameDir: (a, b) => path.resolve(a) === path.resolve(b),
    findClaude: () => ({ file: process.execPath, args: [stubBin] }),
    findCodex: () => null, findOpenCode: () => null, findAntigravity: () => null,
    getNowDir: () => '', acctOf: () => '', dirOfSlug: () => '', getPinDir: () => path.join(root, 'pin'),
    closingOnPurpose: () => {}, setEditorWrapper: () => [], setEditorsNow: () => {},
    sysSnapshot: async () => null, sysAction: async () => null,
    getPending: () => new Map(), giveBack: () => {}, taskPermission: async () => false, onHook: () => {}, pushOut: () => {},
  });

  const [code, started] = await work.giveWork({ dir: strandedDir, text: 'hello stranded' }, 'test');
  assert.equal(code, 200);
  t.after(() => { work.steerLater.clear(); work.tasks.stop(started.task.id); });
  assert.equal(work.threads.size, 300, 'threads map evicted past 300 in memory');
  assert.ok(!work.threads.has('dir:old-0'));

  // steerTo finds the running task in strandedDir even though getKnownDirs() is empty
  const [steerCode, steerOut] = await work.steerTo({ dir: strandedDir, text: 'follow up' }, 'test');
  assert.equal(steerCode, 200);
  assert.equal(steerOut.ok, true);
  work.steerLater.clear();
  work.tasks.stop(started.task.id);
  const end = Date.now() + 2000;
  while (work.tasks.list().length && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
});

test('transcripts.readLog tolerates null content blocks and imageId schedules unref atomic save', async (t) => {
  const { createTranscripts } = await import('../../server/transcripts.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-trlog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const trFile = path.join(root, 'sess.jsonl');
  fs.writeFileSync(trFile, [
    JSON.stringify({ type: 'user', timestamp: '2026-10-30T10:00:00Z', message: { content: [null, { type: 'text', text: 'hello' }, { type: 'image' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-10-30T10:00:05Z', message: { content: [null, { type: 'text', text: 'world' }] } }),
  ].join('\n') + '\n');

  const trs = createTranscripts({
    dataDir: root, claudeDir: root, home: root, tr: (k) => k,
    toVi: async (s) => s, viCached: () => null, pub: (s) => s, broadcast: () => {},
    bySid: () => null, getThreads: () => new Map(), getAgentHistory: () => ({ read: () => [] }),
  });
  const log = await trs.readLog({ transcript: trFile });
  assert.deepEqual(log.map((x) => [x.role, x.text]), [['user', 'hello'], ['claude', 'world']]);
  assert.equal(log[0].imgs, 1);

  const imgId = trs.imageId(path.join(root, 'shot.png'));
  assert.ok(imgId);
  await new Promise((r) => setTimeout(r, 2200));
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'images.json'), 'utf8'));
  assert.equal(saved[imgId], path.resolve(path.join(root, 'shot.png')));
  assert.equal(fs.readdirSync(root).filter((n) => n.endsWith('.tmp')).length, 0);
});

test('vscode extension validates port bounds and guards webview disposal across async health checks', async (t) => {
  const Module = (await import('node:module')).default;
  const http = (await import('node:http')).default;
  const extPath = path.resolve('vscode-extension/extension.js');
  let configuredPort = 99999;
  let provider = null;
  const fakeVscode = {
    env: { language: 'en' },
    workspace: { getConfiguration: () => ({ get: () => configuredPort }) },
    window: { registerWebviewViewProvider: (_id, p) => { provider = p; return { dispose() {} }; } },
  };
  const origLoad = Module._load;
  const origGet = http.get;
  const seenPorts = [];
  let releaseHealth = null;
  http.get = (opts, cb) => {
    seenPorts.push(opts.port);
    const listeners = {};
    const req = { on(ev, fn) { listeners[ev] = fn; return req; }, destroy() {} };
    releaseHealth = () => cb({ statusCode: 200, resume() {} });
    return req;
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return fakeVscode;
    return origLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = origLoad;
    http.get = origGet;
    delete Module._cache[extPath];
  });

  delete Module._cache[extPath];
  const ext = Module.createRequire(import.meta.url)(extPath);
  ext.activate({ subscriptions: [] });
  assert.ok(provider);

  // Invalid port (>65535) falls back to 4310, and disposing mid-flight blocks writing webview.html
  let htmlWrites = 0;
  let disposeCb = null;
  const view1 = {
    visible: true,
    webview: { set html(_v) { htmlWrites++; } },
    onDidChangeVisibility: () => {},
    onDidDispose: (fn) => { disposeCb = fn; },
  };
  provider.resolveWebviewView(view1);
  assert.equal(seenPorts.at(-1), 4310);
  disposeCb();
  releaseHealth();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(htmlWrites, 0, 'disposed view must not receive webview.html assignment');

  // Negative/float ports also fall back to 4310, while valid integer port is honored
  for (const [bad, exp] of [[-1, 4310], [4310.5, 4310], [0, 4310], [5123, 5123]]) {
    configuredPort = bad;
    let html = '';
    let onDispose = null;
    provider.resolveWebviewView({
      visible: true,
      webview: { set html(v) { html = v; } },
      onDidChangeVisibility: () => {},
      onDidDispose: (fn) => { onDispose = fn; },
    });
    assert.equal(seenPorts.at(-1), exp);
    releaseHealth();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(html.includes(`127.0.0.1:${exp}`));
    onDispose();
  }
});
