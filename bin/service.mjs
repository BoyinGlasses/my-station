// Running the office in the background from login, one way per operating system:
//   macOS:   a launchd agent (~/Library/LaunchAgents/com.my-office.plist), restarted if it stops
//   Linux:   a systemd user service (~/.config/systemd/user/my-office.service), restarted on failure
//   Windows: a script in the Startup folder that starts the server without a window at sign-in
// Each returns the same shape: { file, install(), uninstall(), state() → 'running' | 'stopped' | 'missing', restart }.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { return e.stdout || ''; } };
const has = (cmd) => { try { execFileSync(cmd, ['--version'], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; } };

const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export const serviceEnv = ({ host, port }) => ({ STATION_HOST: host, STATION_PORT: String(port), OFFICE_HOST: host, OFFICE_PORT: String(port), NODE_ENV: 'production' });

export function macPlist({ label, node, server, env, root, log }) {
  const xmlEnv = Object.entries(env).map(([k, v]) => `<key>${escXml(k)}</key><string>${escXml(v)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escXml(label)}</string>
  <key>ProgramArguments</key><array><string>${escXml(node)}</string><string>${escXml(server)}</string></array>
  <key>EnvironmentVariables</key><dict>${xmlEnv}</dict>
  <key>WorkingDirectory</key><string>${escXml(root)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${escXml(log)}</string>
  <key>StandardErrorPath</key><string>${escXml(log)}</string>
</dict>
</plist>
`;
}

/** @param {{ root: string, server: string, log: string, host: string, port: number }} o */
export function serviceFor({ root, server, log, host, port }) {
  const node = process.execPath, home = os.homedir();
  const env = serviceEnv({ host, port });
  const up = async () => { try { return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; } };

  if (process.platform === 'darwin') {
    const plist = (l) => path.join(home, 'Library', 'LaunchAgents', `${l}.plist`), OLD_LABELS = ['com.claude-office', 'com.my-office'], dom = `gui/${process.getuid()}`;
    const CURRENT = 'com.my-station';
    const activeLabel = () => (fs.existsSync(plist(CURRENT)) ? CURRENT : OLD_LABELS.find((l) => fs.existsSync(plist(l))) || CURRENT);
    return {
      get file() { return plist(activeLabel()); },
      get restart() { return `launchctl kickstart -k ${dom}/${activeLabel()}`; },
      async install() {
        for (const old of OLD_LABELS) if (fs.existsSync(plist(old))) { run('launchctl', ['bootout', `${dom}/${old}`]); await fsp.rm(plist(old), { force: true }); }
        const file = plist(CURRENT);
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(file, macPlist({ label: CURRENT, node, server, env, root, log }));
        run('launchctl', ['bootout', `${dom}/${CURRENT}`]);
        run('launchctl', ['bootstrap', dom, file]);
        return true;
      },
      async uninstall() { let any = false; for (const l of [...OLD_LABELS, CURRENT]) if (fs.existsSync(plist(l))) { run('launchctl', ['bootout', `${dom}/${l}`]); await fsp.rm(plist(l)); any = true; } return any; },
      async state() { const label = activeLabel(); if (/state = running/.test(run('launchctl', ['print', `${dom}/${label}`]))) return 'running'; return fs.existsSync(plist(label)) ? 'stopped' : 'missing'; },
    };
  }

  if (process.platform === 'win32') {
    const startup = path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const file = path.join(startup, 'My Station.vbs'), oldFiles = [path.join(startup, 'My Office.vbs'), path.join(startup, 'Claude Office.vbs')], q = (s) => s.replace(/"/g, '""');
    return {
      file, restart: `wscript "${file}"`,
      async install() {
        await fsp.mkdir(startup, { recursive: true });
        for (const o of oldFiles) await fsp.rm(o, { force: true });
        await fsp.writeFile(file, [
          "' My Station: starts the server at sign-in, without a window. Remove this file to stop that.",
          'Set sh = CreateObject("WScript.Shell")',
          'Set env = sh.Environment("Process")',
          ...Object.entries({ ...env, STATION_LOG: log, OFFICE_LOG: log }).map(([k, v]) => `env("${k}") = "${q(v)}"`),
          `sh.CurrentDirectory = "${q(root)}"`,
          `sh.Run """${q(node)}"" ""${q(server)}""", 0, False`,
          '',
        ].join('\r\n'));
        if (!(await up())) spawn('wscript.exe', [file], { detached: true, stdio: 'ignore', windowsHide: true }).unref();   // and start it now
        return true;
      },
      async uninstall() {
        let removed = false;
        for (const o of oldFiles) if (fs.existsSync(o)) { await fsp.rm(o, { force: true }); removed = true; }
        if (fs.existsSync(file)) { await fsp.rm(file); removed = true; }
        return removed;
      },
      async state() { if (await up()) return 'running'; return fs.existsSync(file) ? 'stopped' : 'missing'; },
    };
  }

  // Linux and the rest: systemd's per-user manager
  const unit = 'my-station.service', dir = path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user'), file = path.join(dir, unit);
  const OLD_UNITS = ['claude-office.service', 'my-office.service'];
  const sysd = (...a) => run('systemctl', ['--user', ...a]);
  return {
    file, restart: `systemctl --user restart ${unit}`,
    async install() {
      if (!has('systemctl')) return false;   // no systemd (a container, WSL without it): run it by hand
      for (const old of OLD_UNITS) if (fs.existsSync(path.join(dir, old))) { sysd('disable', '--now', old); await fsp.rm(path.join(dir, old), { force: true }); }
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, [
        '[Unit]', 'Description=My Station (3D AI office for coding agents)', 'After=network.target', '',
        '[Service]', `ExecStart="${node}" "${server}"`, `WorkingDirectory=${root}`,
        ...Object.entries(env).map(([k, v]) => `Environment=${k}=${v}`),
        'Restart=on-failure', 'RestartSec=3', `StandardOutput=append:${log}`, `StandardError=append:${log}`, '',
        '[Install]', 'WantedBy=default.target', '',
      ].join('\n'));
      sysd('daemon-reload'); sysd('enable', '--now', unit);
      return true;
    },
    async uninstall() {
      let any = false;
      for (const old of OLD_UNITS) if (fs.existsSync(path.join(dir, old))) { sysd('disable', '--now', old); await fsp.rm(path.join(dir, old), { force: true }); any = true; }
      if (fs.existsSync(file)) { sysd('disable', '--now', unit); await fsp.rm(file); any = true; }
      if (any) sysd('daemon-reload');
      return any;
    },
    async state() { if (sysd('is-active', unit).trim() === 'active') return 'running'; return fs.existsSync(file) ? 'stopped' : 'missing'; },
  };
}
