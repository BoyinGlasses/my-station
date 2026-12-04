import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { dataDir } from '../../server/data-dir.mjs';

// a clone keeps data/ beside the code; an npm install (global, or npx's cache) keeps ~/.my-station, which an upgrade
// leaves alone; STATION_DATA_DIR / OFFICE_DATA_DIR wins
test('where My Station keeps its data', () => {
  const clone = path.join(os.homedir(), 'code', 'my-station'), npm = path.join('/opt', 'homebrew', 'lib', 'node_modules', 'my-station');
  assert.equal(dataDir(clone, {}), path.join(clone, 'data'));
  assert.equal(dataDir(npm, {}), path.join(os.homedir(), '.my-station'));
  assert.equal(dataDir(path.join(os.homedir(), '.npm', '_npx', 'ab12', 'node_modules', 'my-station'), {}), path.join(os.homedir(), '.my-station'));
  assert.equal(dataDir(npm, { OFFICE_DATA_DIR: '/tmp/office-test' }), path.resolve('/tmp/office-test'));
  assert.equal(dataDir(npm, { STATION_DATA_DIR: '/tmp/station-test', OFFICE_DATA_DIR: '/tmp/office-test' }), path.resolve('/tmp/station-test'));
});
