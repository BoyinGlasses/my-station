// Cross-platform read-only Antigravity quota powered by the official `agy usage --json` CLI command.
import { execFile } from 'node:child_process';

const FULL = 98;

export function parseAgyUsage(raw, now = Date.now()) {
  let doc;
  try { doc = JSON.parse(String(raw || '')); } catch { return null; }
  const groups = doc?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const rows = [];
  for (const g of groups) {
    const gName = String(g?.name || 'Antigravity').trim();
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      if (typeof b?.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue;
      const resetsAt = b.reset_time ? Date.parse(b.reset_time) || 0 : 0;
      const expired = resetsAt > 0 && resetsAt <= now;
      const left = expired ? 1 : Math.max(0, Math.min(1, b.remaining_fraction));
      const pct = Math.round((1 - left) * 100);
      const win = b.window === '5h' ? '5h' : b.window === 'weekly' ? '7d' : String(b.window || b.name || '').trim();
      rows.push({
        key: String(b.id || `${gName}:${win}`),
        group: gName,
        window: win,
        label: win ? `${gName} · ${win}` : gName,
        left,
        pct,
        resetsAt,
      });
    }
  }
  const until = rows.reduce((u, r) => (r.pct >= FULL && r.resetsAt > now ? Math.max(u, r.resetsAt) : u), 0);
  return { rows, until, at: now };
}

export function createAntigravityUsage({
  bin,
  everyMs = 3 * 60_000,
  idleEveryMs = 15 * 60_000,
  watching = () => true,
  isOffline = () => false,
  now = Date.now,
  onChange = () => {},
} = {}) {
  let state = { rows: [], until: 0, at: 0, note: '' };
  let busy = null, timer = null, lastRead = 0;

  function runCli(b) {
    return new Promise((resolve) => {
      execFile(b.file, [...(b.args || []), 'usage', '--json'], { timeout: 15_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        if (err) { resolve(null); return; }
        resolve(parseAgyUsage(stdout, now()));
      });
    });
  }

  function refresh() {
    if (busy) return busy;
    if (isOffline()) return Promise.resolve(out());
    const b = bin?.();
    if (!b?.file) {
      if (state.note !== 'noCli' || state.rows.length) { state = { rows: [], until: 0, at: 0, note: 'noCli' }; onChange(); }
      return Promise.resolve(out());
    }
    busy = runCli(b).then((parsed) => {
      lastRead = now();
      if (parsed) {
        state = { ...parsed, note: '' };
      } else {
        state = { ...state, note: 'readFailed' };
      }
      onChange();
      return out();
    }).finally(() => { busy = null; });
    return busy;
  }

  function out() {
    const hasCli = !!bin?.();
    const t = now();
    const rows = state.rows.map((r) => (r.resetsAt > 0 && r.resetsAt <= t ? { ...r, left: 1, pct: 0 } : r));
    const until = rows.reduce((u, r) => (r.pct >= FULL && r.resetsAt > t ? Math.max(u, r.resetsAt) : u), 0);
    const note = !hasCli ? 'noCli' : state.note;
    const list = hasCli ? [{ id: 'current', name: 'Antigravity', label: 'Antigravity CLI', rows, at: state.at, until }] : [];
    return { mode: 'cli', readOnly: true, app: 'Antigravity', cli: hasCli, now: hasCli ? 'current' : null, list, rows, at: state.at, note };
  }

  function start() {
    if (timer) return;
    if (bin?.()) refresh().catch(() => {});
    timer = setInterval(() => {
      const gap = watching() ? everyMs : idleEveryMs;
      if (now() - lastRead >= gap) refresh().catch(() => {});
    }, 30_000);
    timer.unref?.();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { start, stop, refresh, out };
}
