import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function makeEl(tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const node = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    innerHTML: '',
    value: '',
    hidden: false,
    disabled: false,
    isConnected: false,
    dataset: {},
    style: {},
    children: [],
    childNodes: [],
    parentNode: null,
    classList: {
      add: (...xs) => xs.forEach((x) => classes.add(x)),
      remove: (...xs) => xs.forEach((x) => classes.delete(x)),
      toggle: (x, f) => (f === undefined ? (classes.has(x) ? classes.delete(x) : classes.add(x)) : (f ? classes.add(x) : classes.delete(x))),
      contains: (x) => classes.has(x),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    contains(child) {
      if (child === node) return true;
      return node.children.some((c) => c === child || c.contains?.(child));
    },
    append(...kids) {
      for (const k of kids) {
        if (k && typeof k === 'object') {
          if (k.parentNode) {
            const idx = k.parentNode.children.indexOf(k);
            if (idx >= 0) k.parentNode.children.splice(idx, 1);
          }
          k.parentNode = node;
          node.children.push(k);
          node.childNodes.push(k);
        }
      }
    },
    insertBefore(child, ref) {
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = node;
      const i = node.children.indexOf(ref);
      if (i >= 0) node.children.splice(i, 0, child);
      else node.children.push(child);
    },
    after(...kids) {
      node._after = (node._after || []).concat(kids);
      for (const k of kids) {
        if (k.parentNode) {
          const idx = k.parentNode.children.indexOf(k);
          if (idx >= 0) k.parentNode.children.splice(idx, 1);
        }
        k.parentNode = node.parentNode;
      }
    },
    replaceChildren(...kids) {
      node.children.length = 0;
      node.childNodes.length = 0;
      node.append(...kids);
    },
    remove() { node.parentNode = null; },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    getContext: () => ({ createRadialGradient: () => ({ addColorStop() {} }), fillRect() {}, clearRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, fillText() {}, measureText: () => ({ width: 10 }) }),
  };
  return node;
}

const byId = new Map();
const winListeners = new Map();
globalThis.location ??= { search: '', hostname: '127.0.0.1', origin: 'http://127.0.0.1:4173', reload() {} };
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {} });
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: () => null, setItem() {}, removeItem() {} },
});
globalThis.addEventListener = (ev, fn) => {
  if (!winListeners.has(ev)) winListeners.set(ev, []);
  winListeners.get(ev).push(fn);
};
globalThis.document ??= {
  documentElement: { lang: 'en', classList: makeEl('html').classList },
  body: makeEl('body'),
  hidden: false,
  visibilityState: 'visible',
  createElement: (tag) => makeEl(tag),
  createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
  getElementById: (id) => byId.get(id) ?? null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
};
globalThis.window ??= globalThis;
globalThis.window.isSecureContext = true;

test('public/sw.js notificationclick restricts schemes to http(s) and catches malformed URLs', async () => {
  const code = fs.readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
  const handlers = new Map();
  const opened = [];
  const posted = [];
  let clientList = [];
  const self = {
    location: { origin: 'https://office.example' },
    skipWaiting() {},
    registration: { showNotification: async () => {} },
    clients: {
      claim: async () => {},
      openWindow: async (u) => { opened.push(u); },
      matchAll: async () => clientList,
    },
    addEventListener(name, fn) { handlers.set(name, fn); },
  };
  vm.runInNewContext(code, { self, URL });
  const click = handlers.get('notificationclick');
  assert.equal(typeof click, 'function');

  async function fire(url, clients = []) {
    opened.length = 0;
    posted.length = 0;
    clientList = clients;
    const waits = [];
    click({ notification: { close() {}, data: { url } }, waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  }

  await fire('javascript:alert(1)');
  assert.deepEqual(opened, ['https://office.example/']);

  await fire('data:text/html,<h1>x</h1>');
  assert.deepEqual(opened, ['https://office.example/']);

  await fire('http://[');
  assert.deepEqual(opened, ['https://office.example/']);

  await fire('https://tunnel.trycloudflare.com/?chat=1');
  assert.deepEqual(opened, ['https://tunnel.trycloudflare.com/?chat=1']);

  let focused = false;
  await fire('/?chat=1', [
    { url: 'not a valid url', postMessage() {}, focus() {} },
    { url: 'https://office.example/', postMessage: (m) => posted.push(m), focus: async () => { focused = true; } },
  ]);
  assert.equal(focused, true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].k, 'open');
  assert.equal(posted[0].url, 'https://office.example/?chat=1');
});

test('sfx.getAudioCtx lazily creates at most one AudioContext and only while sound is on', async () => {
  let created = 0;
  class FakeAudioContext {
    constructor() { created++; this.state = 'suspended'; }
    resume() { this.state = 'running'; return Promise.resolve(); }
  }
  globalThis.window.AudioContext = FakeAudioContext;
  const mod = await import('../../src/office/audio/sfx.js');
  mod.setup();

  mod.sfx.set(false);
  assert.equal(mod.getAudioCtx(), null);
  assert.equal(created, 0);

  mod.sfx.set(true);
  const a = mod.getAudioCtx();
  const b = mod.getAudioCtx();
  assert.ok(a instanceof FakeAudioContext);
  assert.equal(a, b);
  assert.equal(created, 1);
});

test('drawPortraits returns cleanly without WebGL renderer', async () => {
  let queried = false;
  const origQsa = globalThis.document.querySelectorAll;
  globalThis.document.querySelectorAll = () => { queried = true; return [makeEl('div')]; };
  try {
    const { drawPortraits } = await import('../../src/office/ui/portraits.js');
    assert.doesNotThrow(() => drawPortraits());
    assert.equal(queried, false);
  } finally {
    globalThis.document.querySelectorAll = origQsa;
  }
});

test('notify push helpers swallow serviceWorker.register rejections without unhandled errors', async () => {
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevNotif = globalThis.Notification;
  const prevPush = globalThis.PushManager;
  const prevFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: 'Mozilla/5.0 Chrome/120',
      platform: 'Win32',
      maxTouchPoints: 0,
      serviceWorker: {
        register: () => Promise.reject(new Error('sw blocked')),
        addEventListener() {},
      },
    },
  });
  globalThis.Notification = { permission: 'default' };
  globalThis.PushManager = function PushManager() {};
  globalThis.fetch = async () => ({ json: async () => ({ ok: false }) });
  try {
    const { pushState, pushOff, pushTest } = await import('../../src/office/ui/notify.js');
    assert.equal(await pushState(), 'off');
    assert.equal(await pushOff(), true);
    assert.equal(await pushTest(), false);
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    globalThis.Notification = prevNotif;
    globalThis.PushManager = prevPush;
    globalThis.fetch = prevFetch;
  }
});

test('denyCard schedules initial countdown before mount and stops if detached', async () => {
  const timers = [];
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  try {
    const { denyCard } = await import('../../src/office/ui/denied-card.js');
    const card = denyCard({ id: 'd1', name: 'Dev', deny: { state: 'held', until: Date.now() + 5000, cmd: 'echo hi' } }, () => {});
    assert.ok(card);
    assert.equal(timers.length, 1, 'initial tick schedules 1s timer before DOM insertion');
    assert.equal(timers[0].ms, 1000);
    // Firing while still disconnected stops scheduling further timers
    timers[0].fn();
    assert.equal(timers.length, 1, 'disconnected card does not reschedule');
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('phone-home setHome(false) restores perm-stack to 2D lite host when is-lite is active', async () => {
  const app = makeEl('div');
  const lite = makeEl('div');
  const v2Perms = makeEl('div');
  const stack = makeEl('div');
  lite.append(v2Perms);
  byId.set('app', app);
  byId.set('lite', lite);
  byId.set('perm-stack', stack);
  const origQs = globalThis.document.querySelector;
  globalThis.document.querySelector = (sel) => (sel === '#lite .v2-perms' ? v2Perms : null);
  try {
    const { setupHome, setHome } = await import('../../src/office/ui/phone-home.js');
    setupHome();

    globalThis.document.body.classList.add('is-lite');
    setHome(true);
    setHome(false);
    assert.equal(stack.parentNode, v2Perms, 'restored into #lite .v2-perms in 2D mode');

    globalThis.document.body.classList.remove('is-lite');
    lite._after = [];
    setHome(true);
    setHome(false);
    assert.deepEqual(lite._after, [stack], 'restored after #lite in 3D mode');
  } finally {
    globalThis.document.querySelector = origQs;
    globalThis.document.body.classList.remove('is-lite');
  }
});

test('setLedMood does not lock ledMood while 3D rack leds are empty', async () => {
  const { setLedMood } = await import('../../src/office/world/room-update.js');
  const { leds } = await import('../../src/office/world/furniture/server-racks.js');
  leds.length = 0;
  setLedMood('critical');
  let applied = null;
  leds.push({ userData: { base: '#00FF00' }, emissive: { set: (c) => { applied = c; } } });
  setLedMood('critical');
  assert.equal(applied, '#FF5A4E');
  leds.length = 0;
});

test('dictate fires onEnd once on natural end and does not re-fire on subsequent error/stop', async () => {
  let recInst = null;
  class FakeSR {
    constructor() { recInst = this; }
    start() {}
    stop() {}
  }
  globalThis.window.SpeechRecognition = FakeSR;
  const { dictate } = await import('../../src/office/ui/task-sheet.js?test=dictate');
  const btn = makeEl('button');
  const field = makeEl('textarea');
  let ends = 0;
  const stop = dictate(btn, field, () => {}, () => { ends++; });
  assert.equal(typeof stop, 'function');
  assert.equal(btn.classList.contains('is-rec'), true);
  recInst.onend();
  recInst.onerror({ error: 'aborted' });
  stop();
  assert.equal(ends, 1);
  assert.equal(btn.classList.contains('is-rec'), false);
});
