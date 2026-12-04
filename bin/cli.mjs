#!/usr/bin/env node
// My Office command line: start the server, add/remove the Claude Code hooks, install the login service, and
// check that everything is wired ("doctor"). Settings are backed up before every change and written atomically.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPrefs } from '../server/prefs.mjs';
import { serviceFor } from './service.mjs';
import { openCodeCommand, createBinFinder } from '../server/cli-command.mjs';
import { allEditorSettings } from '../server/editors.mjs';
import { addOtel, collectorSnippet, managedEnvs, otelOwner, removeOtel } from '../server/otel-setup.mjs';
import { dataDir } from '../server/data-dir.mjs';
import { buildVsix, installPanel, uninstallPanel, panelIn } from '../server/vsix.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = os.homedir();
const envOf = (k) => process.env[`STATION_${k}`] ?? process.env[`OFFICE_${k}`];
const PORT = Number(envOf('PORT')) || 4310;
// Words in the office's language (data/prefs.json, picked in Settings; OFFICE_LANG until then), same folder as the server's.
// the server's data folder (OFFICE_DATA_DIR for a second copy; the background service and the hooks always use the default
// one: data/ here, or ~/.my-office when npm installed the office: server/data-dir.mjs)
const DATA_DIR = dataDir(ROOT);
const { tr } = createPrefs(DATA_DIR);
const minutesAgo = (ms) => tr('time.ago', { time: tr('time.min', { n: Math.max(0, Math.round((Date.now() - ms) / 60000)) }) });
const args = process.argv.slice(2), cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'start';
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] || true : null; };
const ALL_AGENTS = ['claude', 'codex', 'opencode', 'antigravity'];
const AGENT = opt('--agent') || 'claude';
if (!ALL_AGENTS.includes(AGENT)) throw new Error(`Unsupported agent: ${AGENT}`);
const ALL = args.includes('--all');
const defaultSettingsFor = (agent) => (agent === 'opencode' ? path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'opencode', 'plugins', 'my-station.js') : agent === 'antigravity' ? path.join(HOME, '.gemini', 'config', 'hooks.json') : agent === 'codex' ? path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'hooks.json') : path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'settings.json'));
const settingsFor = (agent) => path.resolve(String((!ALL && opt('--settings')) || defaultSettingsFor(agent)));
const SETTINGS = settingsFor(AGENT);
const EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest',
  'Notification', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure', 'PreCompact'];
// The hooks post each event to the office: curl where the shell has it (macOS, Linux), a small node script on Windows.
// Paths use forward slashes there, which both cmd and Git Bash accept.
const WIN = process.platform === 'win32', fwd = (p) => p.replace(/\\/g, '/');
const SHELL_UNSAFE = /[\s&|<>^%()'"`!$]/;
function winShortPath(p) {
  if (!WIN || !SHELL_UNSAFE.test(p)) return p;
  try {
    const out = execFileSync('cmd.exe', ['/d', '/c', 'for %I in ("%_MS_PATH%") do @echo %~sI'], {
      env: { ...process.env, _MS_PATH: p },
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: 3000,
    }).trim();
    if (out && !SHELL_UNSAFE.test(out) && fs.existsSync(out)) return out;
  } catch { /* fall through */ }
  return p;
}
// Windows hook hosts use cmd, PowerShell, and CreateProcess; resolve an absolute space-safe executable so CWD node.exe/cmd cannot hijack hooks.
function hookNodeBin({ allowWrapper = false } = {}) {
  if (!WIN) return `"${fwd(process.execPath)}"`;
  const short = winShortPath(process.execPath);
  if (!SHELL_UNSAFE.test(short)) return fwd(short);
  if (allowWrapper) {
    try {
      const wrap = path.join(DATA_DIR, 'node-hook.cmd');
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(wrap, `@echo off\r\n"${process.execPath}" %*\r\n`);
      const shortWrap = winShortPath(wrap);
      if (!SHELL_UNSAFE.test(shortWrap)) return fwd(shortWrap);
    } catch { /* fall through */ }
  }
  return `"${fwd(process.execPath)}"`;
}
const hookSend = (opts) => `${hookNodeBin(opts)} "${fwd(path.join(ROOT, 'hooks', 'send.mjs'))}"`;
const SEND = WIN ? `"${fwd(process.execPath)}" "${fwd(path.join(ROOT, 'hooks', 'send.mjs'))}"` : '';
// `wait`: the seconds a hook waits for the office's answer (0: fire and forget). The approval and question hooks say how
// long in an X-Office-Wait header: the office holds a request 45 s while a page looks, and up to this long only while
// you're away from the Mac and a phone may answer (server/mac-hold.mjs); otherwise it answers at once.
const WAIT_S = 600;
const hookCmd = (route, wait, header = false) => (WIN ? `${SEND} http://127.0.0.1:${PORT}${route}${wait ? ` --wait ${wait}` : ' --async'}`
  : wait ? `curl -s --max-time ${wait}${header ? ` -H 'X-Office-Wait: ${wait}'` : ''} -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:${PORT}${route} || true`
    : `curl -s -m 2 -o /dev/null -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:${PORT}${route} || true`);
const EVENT_CMD = hookCmd('/event', 0);
const PERM_CMD = hookCmd('/hook/permission', WAIT_S, true);
// Claude's questions (AskUserQuestion) and plans (ExitPlanMode) are answered through PreToolUse, the documented way.
const ASK_CMD = hookCmd('/hook/question', WAIT_S, true);
const ASK_MATCHER = 'AskUserQuestion|ExitPlanMode';
// A call auto mode refused (PermissionDenied): a card in the office, and while one is open, a moment to let Claude retry.
const DENY_CMD = hookCmd('/hook/denied', 50);
// Before each step, a quick word with the office (server/loops.mjs): a call that keeps failing the same way is blocked.
// 0.3 s at most, and nothing printed when the office is down or slow: the call goes ahead as if there were no hook.
const LOOP_CMD = WIN ? `${SEND} http://127.0.0.1:${PORT}/hook/loop --fast`
  : `curl -s -m 0.3 -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:${PORT}/hook/loop || true`;
// After Claude Code compacts a conversation (SessionStart, source "compact"): what you pinned for it, said again. A few
// seconds at most, nothing printed when the office is down: the conversation goes on as if there were no hook.
const START_CMD = WIN ? `${SEND} http://127.0.0.1:${PORT}/hook/start --wait 3`
  : `curl -s -m 3 -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:${PORT}/hook/start || true`;
// The status line feeds the plan's 5-hour / 7-day usage; an existing status line keeps running through ours.
const STATUS_SCRIPT = path.join(ROOT, 'hooks', 'status-line.mjs'), STATUS_PREV = path.join(dataDir(ROOT, {}), 'statusline-prev.json');
const STATUS_PORT_ARG = PORT !== 4310 ? ` --port ${PORT}` : '';
const STATUS_CMD = `${WIN ? `"${fwd(process.execPath)}" "${fwd(STATUS_SCRIPT)}"` : `"${process.execPath}" "${STATUS_SCRIPT}"`}${STATUS_PORT_ARG}`;
const oursStatus = (s) => typeof s?.command === 'string' && s.command.includes('status-line.mjs') && (s.command.includes(ROOT) || s.command.includes(fwd(ROOT)));
const ours = (h) => typeof h?.command === 'string' && h.command.includes(`127.0.0.1:${PORT}/`);
// --lan opens the server to the home wifi so a phone can watch (QR code or PIN). Off by default.
const LAN = args.includes('--lan');
const service = () => serviceFor({ root: ROOT, server: path.join(ROOT, 'server', 'index.mjs'), log: path.join(dataDir(ROOT, {}), 'server.log'), host: LAN ? '0.0.0.0' : '127.0.0.1', port: PORT });
const ok = (s) => console.log(`  ✓ ${s}`), warn = (s) => console.log(`  ⚠ ${s}`), bad = (s) => console.log(`  ✗ ${s}`);

async function readSettings(file = SETTINGS) { try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(tr('cli.readFailed', { file, error: e.message })); } }
async function writeSettings(cfg, file = SETTINGS) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) { const bak = `${file}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`; await fsp.copyFile(file, bak); console.log(`  ${tr('cli.backedUp', { file: bak })}`); }
  const tmp = `${file}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(cfg, null, 2) + '\n'); await fsp.rename(tmp, file);
}
const SERVER = path.join(ROOT, 'server', 'index.mjs');
// The page is a Next.js build: make it once (and after an update) before the server can show the office.
function ensureBuild() {
  if (envOf('NO_NEXT') === '1' || fs.existsSync(path.join(ROOT, '.next', 'BUILD_ID'))) return;
  if (!fs.existsSync(path.join(ROOT, 'app'))) throw new Error('Prebuilt UI (.next/BUILD_ID) is missing from this installation. Reinstall or run `npm run build` from a source checkout.');
  console.log(tr('cli.building'));
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build'], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' } });
}
async function finishInstall() {
  if (args.includes('--service') && !opt('--settings')) {
    await fsp.mkdir(dataDir(ROOT, {}), { recursive: true });
    ensureBuild();
    const svc = service();
    if (await svc.install()) ok(tr('cli.install.service', { file: svc.file })); else warn(tr('cli.install.noService'));
    LAN ? warn(tr('cli.install.lan')) : ok(tr('cli.install.local'));
  }
  if (!args.includes('--no-panel') && !opt('--settings')) await panel();
  if (!args.includes('--no-menubar') && !opt('--settings') && process.platform === 'darwin') menubar();
}

async function install() {
  if (ALL) return installAll();
  if (AGENT === 'opencode') return installOpenCode();
  if (AGENT === 'codex') return installCodex();
  if (AGENT === 'antigravity') return installAntigravity();
  return installClaude();
}
async function installAll() {
  const finder = createBinFinder({ home: HOME, env: process.env });
  const detected = [
    ['claude', finder.findClaude()],
    ['codex', finder.findCodex()],
    ['opencode', finder.findOpenCode()],
    ['antigravity', finder.findAntigravity()],
  ];
  let installedAny = 0;
  for (const [agent, bin] of detected) {
    if (!bin) { warn(`${agent}: CLI not detected — skipped.`); continue; }
    if (agent === 'claude') await installClaude({ skipFinish: true, file: settingsFor('claude') });
    else if (agent === 'codex') await installCodex({ skipFinish: true, file: settingsFor('codex') });
    else if (agent === 'opencode') await installOpenCode({ skipFinish: true, file: settingsFor('opencode') });
    else if (agent === 'antigravity') await installAntigravity({ skipFinish: true, file: settingsFor('antigravity') });
    installedAny++;
  }
  if (installedAny) await finishInstall();
  else warn('No supported agent CLI detected on this machine.');
}
async function installClaude({ skipFinish = false, file = SETTINGS } = {}) {
  console.log(tr('cli.install.title'));
  const cfg = await readSettings(file); cfg.hooks ||= {};
  let added = 0;
  for (const ev of EVENTS) {
    const list = (cfg.hooks[ev] ||= []);
    if (!list.some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/event')))) { list.push({ hooks: [{ type: 'command', command: EVENT_CMD, timeout: 5, async: true }] }); added++; }
  }
  const perm = (cfg.hooks.PermissionRequest ||= []);
  if (!args.includes('--no-approve') && !perm.some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/permission')))) { perm.push({ hooks: [{ type: 'command', command: PERM_CMD, timeout: WAIT_S + 5 }] }); added++; }
  const pre = (cfg.hooks.PreToolUse ||= []);
  if (!args.includes('--no-approve') && !pre.some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/question')))) { pre.push({ matcher: ASK_MATCHER, hooks: [{ type: 'command', command: ASK_CMD, timeout: WAIT_S + 5 }] }); added++; }
  // an earlier install's approval and question hooks waited 50 s at most: brought up to what a phone needs
  for (const [list, route, command] of [[perm, '/hook/permission', PERM_CMD], [pre, '/hook/question', ASK_CMD]]) {
    for (const e of list) for (const h of e.hooks || []) if (ours(h) && h.command.includes(route) && h.command !== command) { h.command = command; h.timeout = WAIT_S + 5; added++; }
  }
  if (!args.includes('--no-loop-guard') && !pre.some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/loop')))) { pre.push({ hooks: [{ type: 'command', command: LOOP_CMD, timeout: 2 }] }); added++; }
  const start = (cfg.hooks.SessionStart ||= []);
  if (!args.includes('--no-pins') && !start.some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/start')))) { start.push({ matcher: 'compact', hooks: [{ type: 'command', command: START_CMD, timeout: 5 }] }); added++; }
  const denied = (cfg.hooks.PermissionDenied ||= []);
  if (!args.includes('--no-approve') && !denied.some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/denied')))) { denied.push({ hooks: [{ type: 'command', command: DENY_CMD, timeout: 55 }] }); added++; }
  if (!args.includes('--no-status') && !oursStatus(cfg.statusLine)) {
    if (cfg.statusLine?.command) { await fsp.mkdir(path.dirname(STATUS_PREV), { recursive: true }); await fsp.writeFile(STATUS_PREV, JSON.stringify(cfg.statusLine)); ok(tr('cli.install.statusKept')); }
    cfg.statusLine = { type: 'command', command: STATUS_CMD, ...(cfg.statusLine?.padding != null ? { padding: cfg.statusLine.padding } : {}) };
    added++;
  }
  // "What eats the plan": Claude Code's own telemetry, to this office only, unless you already send it somewhere
  let otel = { added: 0, theirs: null };
  if (!args.includes('--no-otel')) otel = addOtel(cfg, PORT, { names: !args.includes('--no-otel-names'), shell: process.env, managed: managedEnvs(), file });
  if (added || otel.added) { await writeSettings(cfg, file); if (added) ok(tr('cli.install.added', { n: added, file })); } else ok(tr('cli.install.already'));
  if (otel.added) ok(tr('cli.install.otel', { file }));
  if (otel.theirs) { warn(tr('cli.install.otelTheirs', { where: otel.theirs.join('; ') })); console.log(`\n${collectorSnippet(PORT).replace(/^/gm, '    ')}\n`); }
  if (!skipFinish) {
    await finishInstall();
    console.log(`\n${tr('cli.install.next', { port: PORT })}`);
  }
}
/* The Mac's menu bar icon (menubar/MyOfficeBar.swift): built here with the Swift compiler of Xcode's command line tools
   into an app of its own in the data folder (no Dock icon; it may talk to 127.0.0.1), signed for this Mac only, and
   started; the office starts it again each time it starts. Its logo (menubar/AppIcon.icns, the building of app/icon.svg)
   is what macOS shows on its notifications. macOS remembers an app's logo for notifications by its identifier the first
   time it meets it: the first builds had no logo, so it kept a blank square under com.my-office.menubar however the
   app changed. Hence a new identifier; changing the logo again later needs another one. */
const MENUBAR_APP = path.join(dataDir(ROOT, {}), 'menubar', 'My Station.app'), MENUBAR_BIN = 'My Station.app/Contents/MacOS/MyOfficeBar';
const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.my-station.bar</string>
  <key>CFBundleName</key><string>My Station</string>
  <key>CFBundleDisplayName</key><string>My Station</string>
  <key>CFBundleExecutable</key><string>MyOfficeBar</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
`;
function menubar() {
  try { execFileSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' }); } catch { warn(tr('cli.install.noSwift')); return; }
  const mac = path.join(MENUBAR_APP, 'Contents', 'MacOS');
  try {
    fs.mkdirSync(mac, { recursive: true });
    execFileSync('xcrun', ['swiftc', '-O', '-o', path.join(mac, 'MyOfficeBar'), path.join(ROOT, 'menubar', 'MyOfficeBar.swift')], { stdio: 'ignore', timeout: 300_000 });
    fs.writeFileSync(path.join(MENUBAR_APP, 'Contents', 'Info.plist'), PLIST);
    fs.mkdirSync(path.join(MENUBAR_APP, 'Contents', 'Resources'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'menubar', 'AppIcon.icns'), path.join(MENUBAR_APP, 'Contents', 'Resources', 'AppIcon.icns'));
    execFileSync('codesign', ['-s', '-', '--force', MENUBAR_APP], { stdio: 'ignore' });
  } catch { warn(tr('cli.install.menubarFailed')); return; }
  // tell macOS the app changed, so notifications pick up the new logo instead of the blank one it remembered
  try { execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', MENUBAR_APP], { stdio: 'ignore', timeout: 15_000 }); } catch { /* only the logo waits */ }
  try { execFileSync('pkill', ['-f', MENUBAR_BIN], { stdio: 'ignore' }); } catch { /* not running */ }
  // `open` right after pkill fails (-600) while the old copy is still quitting, which left no icon at all: wait it out
  const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  for (let i = 0; i < 25; i++) { try { execFileSync('pgrep', ['-f', MENUBAR_BIN], { stdio: 'ignore' }); nap(200); } catch { break; } }
  for (let i = 0; i < 3; i++) {
    try { execFileSync('open', ['-g', MENUBAR_APP, '--args', String(PORT)], { stdio: 'ignore', timeout: 15_000 }); break; } catch { nap(1000); }   // else the office starts it next time
  }
  ok(tr('cli.install.menubar'));
}
// the small panel in the side bar of each editor on this computer (vscode-extension/, packed by server/vsix.mjs)
async function panel() {
  let vsix;
  try { vsix = buildVsix(path.join(ROOT, 'vscode-extension'), path.join(dataDir(ROOT, {}), 'my-station-panel.vsix')); } catch { warn(tr('cli.install.noPanel')); return; }
  const done = await installPanel(vsix);
  for (const e of done) e.ok ? ok(tr('cli.install.panel', { app: e.app })) : warn(tr('cli.install.panelFailed', { app: e.app }));
}
async function uninstallShared() {
  if (await service().uninstall()) ok(tr('cli.uninstall.service'));
  if (unwrapEditors()) ok(tr('cli.uninstall.editors'));
  for (const e of await uninstallPanel()) if (e.ok) ok(tr('cli.uninstall.panel', { app: e.app }));
  if (fs.existsSync(MENUBAR_APP)) {
    try { execFileSync('pkill', ['-f', MENUBAR_BIN], { stdio: 'ignore' }); } catch { /* not running */ }
    fs.rmSync(path.dirname(MENUBAR_APP), { recursive: true, force: true }); ok(tr('cli.uninstall.menubar'));
  }
  await fsp.rm(path.join(DATA_DIR, 'node-hook.cmd'), { force: true });
}
async function hasOtherBridgeInstalled(exceptAgent) {
  for (const a of ALL_AGENTS) {
    if (a === exceptAgent) continue;
    if (await isAgentBridgeInstalled(a, defaultSettingsFor(a))) return true;
  }
  return false;
}
async function uninstall() {
  if (ALL) {
    await uninstallClaude({ file: settingsFor('claude') });
    await uninstallCodex({ file: settingsFor('codex') });
    await uninstallOpenCode({ file: settingsFor('opencode') });
    await uninstallAntigravity({ file: settingsFor('antigravity') });
    await uninstallShared();
    return;
  }
  if (AGENT === 'opencode') await uninstallOpenCode();
  else if (AGENT === 'codex') await uninstallCodex();
  else if (AGENT === 'antigravity') await uninstallAntigravity();
  else await uninstallClaude();
  // Only remove machine-wide service/VSIX/menubar when working on real settings and no other harness bridge remains.
  if (!opt('--settings') && !(await hasOtherBridgeInstalled(AGENT))) await uninstallShared();
}
async function uninstallClaude({ file = SETTINGS } = {}) {
  console.log(tr('cli.uninstall.title'));
  const cfg = await readSettings(file); let removed = 0;
  for (const [ev, list] of Object.entries(cfg.hooks || {})) {
    const kept = list.map((e) => ({ ...e, hooks: (e.hooks || []).filter((h) => !ours(h)) })).filter((e) => e.hooks.length);
    removed += list.reduce((n, e) => n + (e.hooks || []).filter(ours).length, 0);
    if (kept.length) cfg.hooks[ev] = kept; else delete cfg.hooks[ev];
  }
  if (oursStatus(cfg.statusLine)) {
    let prev = null; try { prev = JSON.parse(await fsp.readFile(STATUS_PREV, 'utf8')); } catch { /* none */ }
    if (prev?.command) cfg.statusLine = prev; else delete cfg.statusLine;
    await fsp.rm(STATUS_PREV, { force: true }); removed++;
  }
  const otel = removeOtel(cfg);   // (only the keys install added, still as it wrote them)
  if (otel.kept.length) warn(tr('cli.uninstall.otelKept', { keys: otel.kept.join(', ') }));
  if (removed || otel.removed) { await writeSettings(cfg, file); ok(tr('cli.uninstall.removed', { n: removed + otel.removed, file })); } else ok(tr('cli.uninstall.none'));
}
const AGY_EVENTS = ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop'];
const AGY_LEGACY_EVENTS = ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'];
const agyCommand = (event, send = hookSend()) => `${send} http://127.0.0.1:${PORT}/event --fast --agent=antigravity --event=${event} --response-json`;
const AGY_SEND_MARKER = /(?:^|["'/\s])hooks\/send\.mjs(?:["'\s]|$)/i;
const agyMatchesShape = (hook, events) => !!hook && Object.keys(hook).length === events.length && events.every((ev) => {
  const handlers = hook?.[ev];
  const h = ev.includes('ToolUse') ? handlers?.[0]?.hooks?.[0] : handlers?.[0];
  return handlers?.length === 1 && (!ev.includes('ToolUse') || (handlers[0].matcher === '*' && handlers[0].hooks?.length === 1 && Object.keys(handlers[0]).length === 2))
    && h?.type === 'command' && h.timeout === 3 && Object.keys(h).length === 3
    && typeof h.command === 'string'
    && AGY_SEND_MARKER.test(fwd(h.command))
    && h.command.endsWith(`--agent=antigravity --event=${ev} --response-json`);
});
const agyOwned = (hook) => agyMatchesShape(hook, AGY_EVENTS) || agyMatchesShape(hook, AGY_LEGACY_EVENTS);
async function installAntigravity({ skipFinish = false, file = SETTINGS } = {}) {
  const cfg = await readSettings(file);
  if (cfg['my-station'] && !agyOwned(cfg['my-station'])) throw new Error(`Refusing to overwrite existing my-station hook in ${file}`);
  if (cfg['my-office'] && !agyOwned(cfg['my-office'])) throw new Error(`Refusing to overwrite existing my-office hook in ${file}`);
  const send = hookSend({ allowWrapper: true });
  const hook = {};
  for (const ev of AGY_EVENTS) {
    const handler = { type: 'command', command: agyCommand(ev, send), timeout: 3 };
    hook[ev] = ev.includes('ToolUse') ? [{ matcher: '*', hooks: [handler] }] : [handler];
  }
  const migrated = !!(cfg['my-office'] && agyOwned(cfg['my-office']));
  if (migrated) delete cfg['my-office'];
  if (migrated || JSON.stringify(cfg['my-station']) !== JSON.stringify(hook)) { cfg['my-station'] = hook; await writeSettings(cfg, file); }
  console.log(`Antigravity: hooks installed in ${file}.`);
  if (!skipFinish) await finishInstall();
}
async function uninstallAntigravity({ file = SETTINGS } = {}) {
  const cfg = await readSettings(file);
  let changed = false;
  if (agyOwned(cfg['my-station'])) { delete cfg['my-station']; changed = true; }
  if (agyOwned(cfg['my-office'])) { delete cfg['my-office']; changed = true; }
  if (changed) await writeSettings(cfg, file);
  console.log('Antigravity: station hooks removed if present.');
}
const OPEN_CODE_IMPORT = `import { createOfficePlugin, createOpenCode2Plugin } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'hooks', 'opencode.mjs')).href)};\n`;
const OFFICE_PLUGIN_RE = /^import \{[^}\r\n]*create(?:Office|OpenCode2)Plugin[^}\r\n]*\} from ['"][^'"\r\n]*hooks\/opencode\.mjs['"];\r?\nexport default (?:process\.env\.(?:STATION|OFFICE)_OPENCODE_V1 === '1' \? createOfficePlugin\(\d+\) : createOpenCode2Plugin\(\d+\)|create(?:Office|OpenCode2)Plugin\(\d+\));\r?\n$/;
const officePlugin = (text) => typeof text === 'string' && OFFICE_PLUGIN_RE.test(text);
async function installOpenCode({ skipFinish = false, file = SETTINGS } = {}) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const bin = openCodeCommand();
  const forceV1 = envOf('OPENCODE_V1') === '1';
  let major = forceV1 ? 1 : 2;
  if (bin && !forceV1) {
    const version = execFileSync(bin.file, [...(bin.args || []), '--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const match = /(?:^|\s)v?(\d+)\.\d+\.\d+/.exec(version);
    if (!match) throw new Error('Cannot identify the OpenCode version. Set OFFICE_OPENCODE_V1=1 for OpenCode 1.');
    major = Number(match[1]);
  }
  const text = `${OPEN_CODE_IMPORT}export default ${major < 2 ? 'createOfficePlugin' : 'createOpenCode2Plugin'}(${PORT});\n`;
  let unchanged = false;
  try {
    const old = await fsp.readFile(file, 'utf8');
    if (!officePlugin(old)) throw new Error(`Refusing to overwrite existing plugin: ${file}`);
    if (old === text) unchanged = true;
    else {
      await fsp.copyFile(file, `${file}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      await fsp.writeFile(file, text);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    await fsp.writeFile(file, text, { flag: 'wx' });
  }
  let migrated = false;
  if (path.basename(file) === 'my-station.js') {
    const legacy = path.join(path.dirname(file), 'my-office.js');
    try { if (officePlugin(await fsp.readFile(legacy, 'utf8'))) { await fsp.unlink(legacy); migrated = true; } } catch { /* none */ }
  }
  console.log(unchanged && !migrated ? 'OpenCode: plugin already installed.' : `OpenCode: installed ${file}. Restart OpenCode to load it.`);
  if (!skipFinish) await finishInstall();
}
async function uninstallOpenCode({ file = SETTINGS } = {}) {
  try { if (officePlugin(await fsp.readFile(file, 'utf8'))) await fsp.unlink(file); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (path.basename(file) === 'my-station.js') {
    const legacy = path.join(path.dirname(file), 'my-office.js');
    try { if (officePlugin(await fsp.readFile(legacy, 'utf8'))) await fsp.unlink(legacy); } catch { /* none */ }
  }
  console.log('OpenCode: station plugin removed if present.');
}
const CODEX_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt', 'PreCompact'];
const oursCodex = (h) => typeof h?.command === 'string' && h.command.includes(fwd(path.join(ROOT, 'hooks', 'send.mjs'))) && h.command.includes('--agent=codex');
async function installCodex({ skipFinish = false, file = SETTINGS } = {}) {
  const cfg = await readSettings(file); cfg.hooks ||= {}; let added = 0;
  const send = hookSend({ allowWrapper: true });
  const codexCmd = `${send} http://127.0.0.1:${PORT}/event --async --agent=codex`;
  const definitions = CODEX_EVENTS.map((ev) => ({ ev, command: codexCmd, timeout: 3, route: '/event', async: true }));
  if (!args.includes('--no-approve')) definitions.push({ ev: 'PermissionRequest', command: `${send} http://127.0.0.1:${PORT}/hook/permission --wait ${WAIT_S} --agent=codex`, timeout: WAIT_S + 5, route: '/hook/permission', async: false });
  for (const { ev, command, timeout, route, async: isAsync } of definitions) {
    const list = (cfg.hooks[ev] ||= []);
    const owned = list.flatMap((e) => e.hooks || []).filter((h) => oursCodex(h) && h.command.includes(route));
    if (!owned.length) { list.push({ hooks: [{ type: 'command', command, timeout, ...(isAsync ? { async: true } : {}) }] }); added++; }
    else for (const h of owned) {
      if (h.command !== command || h.timeout !== timeout || !!h.async !== !!isAsync) {
        h.command = command; h.timeout = timeout;
        if (isAsync) h.async = true; else delete h.async;
        added++;
      }
    }
  }
  if (added) await writeSettings(cfg, file);
  console.log(`Codex: ${added ? `installed ${added} hooks in ${file}` : 'hooks already installed'}. Codex may require trusting these hooks.`);
  if (!skipFinish) await finishInstall();
}
async function uninstallCodex({ file = SETTINGS } = {}) {
  const cfg = await readSettings(file); let removed = 0;
  for (const [ev, list] of Object.entries(cfg.hooks || {})) {
    if (!Array.isArray(list)) continue;
    const kept = list.flatMap((e) => {
      if (!Array.isArray(e.hooks)) return [e];
      const own = e.hooks.filter(oursCodex).length; removed += own;
      if (!own) return [e];
      const hooks = e.hooks.filter((h) => !oursCodex(h));
      return hooks.length ? [{ ...e, hooks }] : [];
    });
    if (kept.length) cfg.hooks[ev] = kept; else delete cfg.hooks[ev];
  }
  if (removed) await writeSettings(cfg, file);
  console.log(`Codex: removed ${removed} hooks.`);
}
// the editors' Claude Code started through the office's account script (the plan card's "Use" / switching): taken out,
// or Claude Code wouldn't start once the office is gone
function unwrapEditors() {
  const script = path.join(DATA_DIR, 'claude-switch.sh'), key = 'claudeCode.claudeProcessWrapper';
  let n = 0;
  for (const file of allEditorSettings()) {
    try {
      const f = fs.realpathSync(file), cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (cfg[key] !== script) continue;
      delete cfg[key]; fs.writeFileSync(f, `${JSON.stringify(cfg, null, 4)}\n`); n++;
    } catch { /* no such editor, or a file with comments */ }
  }
  try { fs.writeFileSync(path.join(DATA_DIR, 'account-now'), '\n'); } catch { /* none */ }
  return n;
}
async function isAgentBridgeInstalled(agent, file = settingsFor(agent)) {
  if (agent === 'opencode') {
    const files = path.basename(file) === 'my-station.js' ? [file, path.join(path.dirname(file), 'my-office.js')] : [file];
    for (const f of files) { try { if (officePlugin(await fsp.readFile(f, 'utf8'))) return true; } catch { /* none */ } }
    return false;
  }
  const cfg = await readSettings(file).catch(() => ({}));
  if (agent === 'claude') return EVENTS.every((ev) => (cfg.hooks?.[ev] || []).some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/event'))));
  if (agent === 'antigravity') return !!(agyOwned(cfg['my-station']) || agyOwned(cfg['my-office']));
  if (agent === 'codex') return CODEX_EVENTS.every((ev) => (cfg.hooks?.[ev] || []).some((e) => e.hooks?.some(oursCodex)));
  return false;
}
async function doctor() {
  if (ALL) {
    await doctorClaude();
    for (const a of ['codex', 'opencode', 'antigravity']) { console.log(''); await doctorAgent(a, settingsFor(a)); }
    return;
  }
  if (AGENT !== 'claude') return doctorAgent(AGENT, SETTINGS);
  return doctorClaude();
}
async function doctorClaude() {
  console.log(`${tr('cli.doctor.title')}\n`);
  const major = Number(process.versions.node.split('.')[0]);
  major >= 20 ? ok(`Node ${process.versions.node}`) : bad(tr('cli.doctor.nodeOld', { version: process.versions.node }));
  if (!WIN) { try { execFileSync('curl', ['--version'], { stdio: 'ignore' }); ok(tr('cli.doctor.curl')); } catch { bad(tr('cli.doctor.noCurl')); } }
  let info = null;
  try { const r = await fetch(`http://127.0.0.1:${PORT}/api/doctor`); info = await r.json(); ok(tr('cli.doctor.serverUp', { port: PORT, time: tr('time.min', { n: Math.round(info.uptime / 60) }) })); }
  catch { bad(tr('cli.doctor.serverDown', { port: PORT })); }
  const cfg = await readSettings().catch((e) => (bad(e.message), {}));
  const have = EVENTS.filter((ev) => (cfg.hooks?.[ev] || []).some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/event'))));
  have.length === EVENTS.length ? ok(tr('cli.doctor.hooksAll', { n: EVENTS.length, file: SETTINGS })) : warn(tr('cli.doctor.hooksSome', { have: have.length, total: EVENTS.length, missing: EVENTS.filter((e) => !have.includes(e)).join(', ') }));
  const perm = (cfg.hooks?.PermissionRequest || []).some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/permission')));
  perm ? ok(tr('cli.doctor.perm')) : warn(tr('cli.doctor.noPerm'));
  const ask = (cfg.hooks?.PreToolUse || []).some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/question')));
  ask ? ok(tr('cli.doctor.ask')) : warn(tr('cli.doctor.noAsk'));
  const loop = (cfg.hooks?.PreToolUse || []).some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/loop')));
  loop ? ok(tr('cli.doctor.loop')) : warn(tr('cli.doctor.noLoop'));
  const pinsHook = (cfg.hooks?.SessionStart || []).some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/start')));
  pinsHook ? ok(tr('cli.doctor.pins')) : warn(tr('cli.doctor.noPins'));
  const deny = (cfg.hooks?.PermissionDenied || []).some((e) => (e.hooks || []).some((h) => ours(h) && h.command.includes('/hook/denied')));
  deny ? ok(tr('cli.doctor.denied')) : warn(tr('cli.doctor.noDenied'));
  oursStatus(cfg.statusLine) ? ok(tr('cli.doctor.status')) : warn(tr('cli.doctor.noStatus'));
  const own = otelOwner({ settings: cfg, file: SETTINGS, shell: process.env, managed: managedEnvs() });
  if (own.state === 'ours') ok(tr('cli.doctor.otel'));
  else if (own.state === 'theirs') warn(tr('cli.doctor.otelTheirs', { where: own.where.join('; ') }));
  else warn(tr('cli.doctor.noOtel'));
  if (info) {
    if (!info.lastEventAt) warn(tr('cli.doctor.noEvents'));
    else ok(tr('cli.doctor.lastEvent', { ago: minutesAgo(info.lastEventAt), n: info.sessions }));
    const otelAt = Math.max(info.otel?.lastMetricsAt || 0, info.otel?.lastLogsAt || 0);
    if (own.state !== 'none') otelAt ? ok(tr('cli.doctor.otelAt', { ago: minutesAgo(otelAt) })) : warn(tr('cli.doctor.otelSilent'));
    if (oursStatus(cfg.statusLine)) {
      if (info.limitsAt) ok(tr('cli.doctor.limits', { ago: minutesAgo(info.limitsAt) }));
      else if (info.statusAt) warn(tr('cli.doctor.noLimits'));
      else warn(tr('cli.doctor.statusSilent'));
    }
  }
  const inEditors = panelIn();
  inEditors.length ? ok(tr('cli.doctor.panel', { apps: inEditors.join(', ') })) : warn(tr('cli.doctor.noPanel'));
  if (process.platform === 'darwin') fs.existsSync(MENUBAR_APP) ? ok(tr('cli.doctor.menubar')) : warn(tr('cli.doctor.noMenubar'));
  const svc = service(), st = await svc.state();
  if (st === 'running') ok(tr('cli.doctor.serviceUp'));
  else if (st === 'stopped') warn(tr('cli.doctor.serviceDown', { restart: svc.restart }));
  else warn(tr('cli.doctor.noService'));
}
async function doctorAgent(targetAgent = AGENT, file = SETTINGS) {
  const AGENT_LABEL = { codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', claude: 'Claude Code' };
  const label = AGENT_LABEL[targetAgent] || targetAgent;
  console.log(`${tr('cli.doctor.title')} · ${label}\n`);
  const finder = createBinFinder({ home: HOME, env: process.env });
  const localBin = targetAgent === 'codex' ? finder.findCodex() : targetAgent === 'opencode' ? finder.findOpenCode() : targetAgent === 'antigravity' ? finder.findAntigravity() : finder.findClaude();
  let info = null;
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/doctor`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) { info = await r.json(); ok(tr('cli.doctor.serverUp', { port: PORT, time: tr('time.min', { n: Math.round(info.uptime / 60) }) })); }
  } catch { warn(tr('cli.doctor.serverDown', { port: PORT })); }
  const agent = info?.agents?.find((a) => a.id === targetAgent);
  const detected = !!(agent || localBin);
  if (!detected) { bad(`${label}: CLI not detected. Check PATH or STATION_${targetAgent.toUpperCase()}_BIN.`); process.exitCode = 1; }
  else ok(`${label}: CLI detected${localBin ? ` (${localBin.file})` : ''}${agent ? `; ${agent.sessions} observed sessions` : ''}.`);
  const installed = await isAgentBridgeInstalled(targetAgent, file);
  installed ? ok(`Activity bridge found in ${file}.`) : warn(`Activity bridge missing: my-station install --agent ${targetAgent}`);
  if (info) {
    agent?.lastEventAt ? ok(`Last activity: ${minutesAgo(agent.lastEventAt)}.`) : warn('No activity observed for this agent since server started.');
  }
}
async function pin() {
  const file = path.join(DATA_DIR, 'pin');
  if (args.includes('--new') || !fs.existsSync(file)) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const { randomInt } = await import('node:crypto');
    await fsp.writeFile(file, String(randomInt(0, 1e6)).padStart(6, '0'), { mode: 0o600 });
    if (args.includes('--new')) ok(tr('cli.pin.changed'));
  }
  const p = (await fsp.readFile(file, 'utf8')).trim();
  const shown = p.length % 4 === 0 && p.length % 3 ? p.match(/\d{4}/g).join(' ') : p.replace(/\d{3}(?=\d{2})/g, '$& ');   // (as the phone window shows it)
  console.log(`  ${tr('cli.pin.show', { pin: shown })}`);
}
function start() {
  const host = LAN ? '0.0.0.0' : envOf('HOST');
  if (host) process.env.STATION_HOST = process.env.OFFICE_HOST = host;
  const port = envOf('PORT');
  if (port) process.env.STATION_PORT = process.env.OFFICE_PORT = String(port);
  const noNext = envOf('NO_NEXT');
  if (noNext !== undefined) process.env.STATION_NO_NEXT = process.env.OFFICE_NO_NEXT = noNext;
  ensureBuild();
  process.env.NODE_ENV ||= 'production';
  return import(pathToFileURL(SERVER).href);
}
const run = { start, install, uninstall, doctor, pin }[cmd];
if (!run) { console.log(tr('cli.usage')); process.exit(1); }
Promise.resolve(run()).catch((e) => { console.error(tr('cli.error', { message: e.message })); process.exit(1); });
