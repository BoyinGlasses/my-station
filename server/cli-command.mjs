// Resolve npm and Windows command shims without invoking a shell or choosing another installed CLI,
// plus cached CLI discovery across Claude Code, Codex, OpenCode, and Antigravity.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EDITORS } from './editors.mjs';

const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
export const verNum = (f) => (/(?:^|[\\/-])(\d+)\.(\d+)\.(\d+)/.exec(f) || [0, 0, 0, 0]).slice(1).reduce((x, n) => x * 100000 + Number(n), 0);
const envPath = (env) => String(env?.PATH ?? env?.Path ?? env?.path ?? '');
const envGet = (env, ...keys) => {
  for (const k of keys) if (env?.[k]) return String(env[k]);
  return '';
};
const envInsensitive = (env, name) => {
  if (!env) return '';
  if (Object.hasOwn(env, name) && env[name] != null) return String(env[name]);
  const lo = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) if (k.toLowerCase() === lo && v != null) return String(v);
  return '';
};
const expandWinVars = (s, dir, env) => s
  .replace(/%dp0%|%~dp0/gi, dir + path.sep)
  .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (full, name) => envInsensitive(env, name) || full);

export function cliCommand(file, depth = 0, env = process.env) {
  try {
    if (!fs.statSync(file).isFile() || depth > 4) return null;
    if (/\.(cmd|bat)$/i.test(file)) {
      const text = fs.readFileSync(file, 'utf8'), dir = path.dirname(file);
      for (const match of text.matchAll(/"([^"\r\n]+)"/g)) {
        const target = expandWinVars(match[1], dir, env);
        if (/%/.test(target) || !path.isAbsolute(target) || /(?:^|[\\/])node(?:\.exe)?$/i.test(target)) continue;
        const result = cliCommand(path.normalize(target), depth + 1, env);
        if (result) return result;
      }
      return null;
    }
    const buf = Buffer.alloc(100), fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    return /\.[cm]?js$/i.test(file) || /^#!.*\bnode\b/.test(buf.toString('utf8')) ? { file: process.execPath, args: [file] } : { file };
  } catch { return null; }
}

function openCodeDesktopExe(env) {
  const appData = envInsensitive(env, 'APPDATA');
  if (!appData) return null;
  const base = path.join(appData, 'ai.opencode.desktop', 'cli');
  let dirs = [];
  try { dirs = fs.readdirSync(base); } catch { return null; }
  const found = dirs.map((d) => path.join(base, d, 'opencode-cli.exe')).filter(isFile);
  return found.sort((a, b) => verNum(path.basename(path.dirname(b))) - verNum(path.basename(path.dirname(a))))[0] || null;
}

export function openCodeCommand(env = process.env, { home = os.homedir() } = {}) {
  const override = envGet(env, 'STATION_OPENCODE_BIN', 'OFFICE_OPENCODE_BIN');
  if (override) { const b = cliCommand(override, 0, env); return b && { ...b, protocol: 'acp' }; }
  const names = process.platform === 'win32' ? ['opencode.exe', 'opencode.cmd', 'opencode.bat'] : ['opencode'];
  for (const dir of envPath(env).split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (isFile(file)) { const b = cliCommand(file, 0, env); if (b) return { ...b, protocol: 'acp' }; }
    }
  }
  const desktop = openCodeDesktopExe(env);
  if (desktop) return { file: desktop, protocol: 'acp' };
  const appData = envInsensitive(env, 'APPDATA'), localApp = envInsensitive(env, 'LOCALAPPDATA');
  const fallbacks = [
    path.join(home, '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode'),
    path.join(home, '.bun', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode'),
    ...(appData ? [path.join(appData, 'npm', 'opencode.cmd'), path.join(appData, 'npm', 'opencode.exe')] : []),
    ...(localApp ? [path.join(localApp, 'pnpm', 'opencode.cmd'), path.join(localApp, 'pnpm', 'opencode.exe')] : []),
    '/opt/homebrew/bin/opencode', '/usr/local/bin/opencode',
  ];
  for (const f of fallbacks) {
    if (isFile(f)) { const b = cliCommand(f, 0, env); if (b) return { ...b, protocol: 'acp' }; }
  }
  return null;
}

export function createBinFinder({ home = os.homedir(), env = process.env } = {}) {
  const binCache = new Map();
  const cachedBin = (key, envVars, resolve) => {
    const envVal = envVars.map((v) => env[v] || '').join('\0');
    const hit = binCache.get(key), now = Date.now();
    if (hit && hit.envVal === envVal && now - hit.at < 60_000 && (!hit.val || fs.existsSync(hit.val.file))) return hit.val;
    const val = resolve();
    binCache.set(key, { envVal, val, at: now });
    return val;
  };
  const asProto = (f, protocol) => {
    const cmd = cliCommand(f, 0, env) || (/\.[cm]?js$/i.test(f) ? { file: process.execPath, args: [f] } : { file: f });
    return protocol ? { ...cmd, protocol } : cmd;
  };

  const findOpenCode = () => cachedBin('opencode', ['STATION_OPENCODE_BIN', 'OFFICE_OPENCODE_BIN'], () => openCodeCommand(env, { home }));

  const findCodex = () => cachedBin('codex', ['STATION_CODEX_BIN', 'OFFICE_CODEX_BIN'], () => {
    const override = envGet(env, 'STATION_CODEX_BIN', 'OFFICE_CODEX_BIN');
    if (override) { const b = cliCommand(override, 0, env); return b && { ...b, protocol: 'codex' }; }
    const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const codexInDir = (d) => {
      if (isFile(path.join(d, exe))) return asProto(path.join(d, exe), 'codex');
      if (process.platform === 'win32' && isFile(path.join(d, 'codex.cmd'))) {
        const b = cliCommand(path.join(d, 'codex.cmd'), 0, env);
        if (b) return { ...b, protocol: 'codex' };
      }
      const npm = path.join(d, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (isFile(npm)) return asProto(npm, 'codex');
      return null;
    };
    for (const d of envPath(env).split(path.delimiter).filter(Boolean)) {
      const hit = codexInDir(d); if (hit) return hit;
    }
    const appData = envInsensitive(env, 'APPDATA'), localApp = envInsensitive(env, 'LOCALAPPDATA');
    for (const d of [
      ...(appData ? [path.join(appData, 'npm')] : []),
      ...(localApp ? [path.join(localApp, 'pnpm')] : []),
      path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin'), path.join(home, '.local', 'bin'),
      '/opt/homebrew/bin', '/usr/local/bin',
    ]) {
      const hit = codexInDir(d); if (hit) return hit;
    }
    const found = [];
    for (const { dot } of EDITORS) {
      const base = path.join(home, dot, 'extensions');
      let names = []; try { names = fs.readdirSync(base).filter((e) => /^openai\.chatgpt-/.test(e)); } catch { /* not installed */ }
      for (const e of names) { try { for (const p of fs.readdirSync(path.join(base, e, 'bin'))) if (isFile(path.join(base, e, 'bin', p, exe))) found.push(path.join(base, e, 'bin', p, exe)); } catch { /* no programs */ } }
    }
    const latest = found.sort((a, b) => verNum(b) - verNum(a))[0];
    return latest ? asProto(latest, 'codex') : null;
  });

  const findAntigravity = () => cachedBin('antigravity', ['STATION_ANTIGRAVITY_BIN', 'OFFICE_ANTIGRAVITY_BIN'], () => {
    const override = envGet(env, 'STATION_ANTIGRAVITY_BIN', 'OFFICE_ANTIGRAVITY_BIN');
    if (override) { const b = cliCommand(override, 0, env); return b && { ...b, protocol: 'acp' }; }
    const exe = process.platform === 'win32' ? 'agy.exe' : 'agy';
    for (const d of envPath(env).split(path.delimiter).filter(Boolean)) {
      if (isFile(path.join(d, exe))) return asProto(path.join(d, exe), 'acp');
      if (process.platform === 'win32' && isFile(path.join(d, 'agy.cmd'))) {
        const b = cliCommand(path.join(d, 'agy.cmd'), 0, env);
        if (b) return { ...b, protocol: 'acp' };
      }
    }
    const localApp = envInsensitive(env, 'LOCALAPPDATA');
    for (const f of [
      path.join(localApp || path.join(home, '.local'), 'agy', 'bin', exe),
      path.join(home, '.local', 'bin', exe), '/opt/homebrew/bin/agy', '/usr/local/bin/agy',
    ]) {
      if (isFile(f)) return asProto(f, 'acp');
    }
    return null;
  });

  const findClaude = () => cachedBin('claude', ['STATION_CLAUDE_BIN', 'OFFICE_CLAUDE_BIN'], () => {
    const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const override = envGet(env, 'STATION_CLAUDE_BIN', 'OFFICE_CLAUDE_BIN');
    if (override) {
      const cmd = cliCommand(override, 0, env);
      return cmd ? { ...cmd, onPath: false } : null;
    }
    const npmExe = (d) => path.join(d, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', exe);
    const npmCli = (d) => path.join(d, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    const claudeInDir = (d, onPath) => {
      if (!d) return null;
      if (isFile(path.join(d, exe))) return { file: path.join(d, exe), onPath };
      if (process.platform === 'win32') {
        if (isFile(path.join(d, 'claude.cmd'))) { const b = cliCommand(path.join(d, 'claude.cmd'), 0, env); if (b) return { ...b, onPath }; }
        if (isFile(npmExe(d))) return { file: npmExe(d), onPath };
        if (isFile(npmCli(d))) return { file: process.execPath, args: [npmCli(d)], onPath };
      }
      return null;
    };
    for (const d of envPath(env).split(path.delimiter).filter(Boolean)) {
      const hit = claudeInDir(d, true); if (hit) return hit;
    }
    const appData = envInsensitive(env, 'APPDATA'), localApp = envInsensitive(env, 'LOCALAPPDATA');
    for (const d of [...(appData ? [path.join(appData, 'npm')] : []), ...(localApp ? [path.join(localApp, 'pnpm')] : [])]) {
      const hit = claudeInDir(d, false); if (hit) return hit;
    }
    for (const f of [path.join(home, '.local', 'bin', exe), path.join(home, '.claude', 'local', exe), '/opt/homebrew/bin/claude', '/usr/local/bin/claude', path.join(home, '.npm-global', 'bin', exe), path.join(home, '.bun', 'bin', exe)]) {
      if (isFile(f)) return { file: f, onPath: false };
    }
    const found = [];
    for (const { dot } of EDITORS) {
      try { for (const e of fs.readdirSync(path.join(home, dot, 'extensions'))) if (/^anthropic\.claude-code-/.test(e)) found.push(path.join(home, dot, 'extensions', e, 'resources', 'native-binary', exe)); } catch { /* not installed */ }
    }
    const best = found.filter(isFile).sort((a, b) => verNum(b) - verNum(a))[0];
    return best ? { file: best, onPath: false } : null;
  });

  return { findClaude, findCodex, findOpenCode, findAntigravity };
}
