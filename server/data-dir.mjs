// Where My Station keeps its data (prefs, phone PIN, history vault, AI accounts, logs):
// data/ in the folder it runs from, for a clone of the repository; ~/.my-station when npm installed it (in a node_modules
// folder, which `npm install -g my-station@latest` or npx's cache replaces whole). STATION_DATA_DIR / OFFICE_DATA_DIR wins.
import os from 'node:os';
import path from 'node:path';

export function dataDir(root, env = process.env) {
  const override = env.STATION_DATA_DIR || env.OFFICE_DATA_DIR;
  if (override) return path.resolve(override);
  return path.resolve(root).split(/[\\/]/).includes('node_modules') ? path.join(os.homedir(), '.my-station') : path.join(root, 'data');
}
