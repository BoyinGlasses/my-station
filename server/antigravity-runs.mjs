import fs from 'node:fs/promises';
import path from 'node:path';

// Antigravity keeps one <uuid>.db per conversation. Its format is undocumented and private, so the office reads only
// file names and modification times: a file that just changed means that agent is working.
export async function changedConversations(dirs, since) {
  const byId = new Map();
  for (const dir of dirs) {
    let names; try { names = await fs.readdir(dir); } catch { continue; }
    const candidates = names.filter((n) => n.endsWith('.db') || n.endsWith('.db-wal'));
    for (let i = 0; i < candidates.length; i += 64) {
      const stats = await Promise.all(candidates.slice(i, i + 64).map(async (n) => {
        const st = await fs.stat(path.join(dir, n)).catch(() => null);
        return st && st.mtimeMs > since ? { id: n.replace(/\.db(?:-wal)?$/, ''), dir, mtime: st.mtimeMs } : null;
      }));
      for (const hit of stats) {
        if (!hit) continue;
        const prev = byId.get(hit.id);
        if (!prev || hit.mtime > prev.mtime) byId.set(hit.id, hit);
      }
    }
  }
  return [...byId.values()];
}

export function watchAntigravity({ dirs, onActive, everyMs = 3000, now = Date.now, watching = () => true }) {
  let since = now(), busy = false, lastScan = 0;
  const idleMs = Math.max(everyMs * 10, 30_000);
  const t = setInterval(async () => {
    const cur = now();
    if (busy || (!watching() && lastScan && cur - lastScan < idleMs)) return;
    busy = true; lastScan = cur;
    try {
      const hits = await changedConversations(dirs, since);
      for (const h of hits) { since = Math.max(since, h.mtime); onActive(h); }
    } finally { busy = false; }
  }, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}
