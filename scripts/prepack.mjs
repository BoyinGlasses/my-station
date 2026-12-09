// Before `npm publish` packs the office: a fresh production build into .next (the package carries the page already
// built: an install has none of the tools a build needs), then the build machine's folder taken out of the two files
// Next.js writes it into (required-server-files.*, read by Next's standalone server, never by server/index.mjs).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function removeSourceMaps(dir) {
  let removed = 0;
  if (!fs.existsSync(dir)) return removed;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) removed += removeSourceMaps(p);
    else if (ent.isFile() && ent.name.endsWith('.map')) { fs.rmSync(p, { force: true }); removed++; }
  }
  return removed;
}

const isMain = () => {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
};

if (isMain()) {
  const nextDir = path.join(ROOT, '.next');
  fs.rmSync(nextDir, { recursive: true, force: true });
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build'],
    { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', OFFICE_DIST_DIR: '', OFFICE_STATIC: '' } });
  const rootVariants = [...new Set([ROOT, JSON.stringify(ROOT).slice(1, -1), ROOT.replace(/\\/g, '/')])];
  for (const f of ['required-server-files.json', 'required-server-files.js']) {
    const p = path.join(nextDir, f);
    try {
      let text = fs.readFileSync(p, 'utf8');
      for (const v of rootVariants) text = text.split(v).join('.');
      fs.writeFileSync(p, text);
    } catch { /* not written by this version */ }
  }
  // Turbopack chunk names contain `[...]` which bypasses npm-packlist's `!.next/**/*.map` glob negation.
  removeSourceMaps(nextDir);
}
