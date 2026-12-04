import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

function runStartProbe(cliArgs, extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-start-probe-'));
  try {
    const loader = path.join(dir, 'loader.mjs');
    const reg = path.join(dir, 'register.mjs');
    fs.writeFileSync(loader, [
      'export async function load(url, context, nextLoad) {',
      '  if (url.endsWith("/server/index.mjs")) {',
      '    return {',
      '      format: "module",',
      '      shortCircuit: true,',
      '      source: "console.log(JSON.stringify({ STATION_PORT: process.env.STATION_PORT, OFFICE_PORT: process.env.OFFICE_PORT, STATION_HOST: process.env.STATION_HOST, OFFICE_HOST: process.env.OFFICE_HOST, STATION_NO_NEXT: process.env.STATION_NO_NEXT, OFFICE_NO_NEXT: process.env.OFFICE_NO_NEXT, NODE_ENV: process.env.NODE_ENV }));",',
      '    };',
      '  }',
      '  return nextLoad(url, context);',
      '}',
      '',
    ].join('\n'));
    fs.writeFileSync(reg, `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(loader).href)});\n`);
    const env = {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      STATION_DATA_DIR: dir,
      STATION_NO_NEXT: '1',
      ...extraEnv,
    };
    for (const k of ['STATION_PORT', 'OFFICE_PORT', 'STATION_HOST', 'OFFICE_HOST', 'OFFICE_NO_NEXT']) {
      if (!(k in extraEnv)) delete env[k];
    }
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(reg).href, path.resolve('bin/cli.mjs'), ...cliArgs], {
      env,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, `cli start failed: stdout=${r.stdout} stderr=${r.stderr}`);
    return JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('CLI start forwards STATION_PORT and STATION_HOST with STATION_* taking precedence over OFFICE_*', () => {
  const fromStation = runStartProbe(['start'], { STATION_PORT: '4511', OFFICE_PORT: '4599', STATION_HOST: '127.0.0.1', OFFICE_HOST: '0.0.0.0' });
  assert.equal(fromStation.STATION_PORT, '4511');
  assert.equal(fromStation.OFFICE_PORT, '4511');
  assert.equal(fromStation.STATION_HOST, '127.0.0.1');
  assert.equal(fromStation.OFFICE_HOST, '127.0.0.1');
  assert.equal(fromStation.OFFICE_NO_NEXT, '1');
  assert.equal(fromStation.NODE_ENV, 'production');

  const fromLegacy = runStartProbe(['start'], { OFFICE_PORT: '4522', OFFICE_HOST: '127.0.0.2' });
  assert.equal(fromLegacy.STATION_PORT, '4522');
  assert.equal(fromLegacy.OFFICE_PORT, '4522');
  assert.equal(fromLegacy.STATION_HOST, '127.0.0.2');
  assert.equal(fromLegacy.OFFICE_HOST, '127.0.0.2');

  const lanOverride = runStartProbe(['start', '--lan'], { STATION_PORT: '4533', STATION_HOST: '127.0.0.1' });
  assert.equal(lanOverride.STATION_PORT, '4533');
  assert.equal(lanOverride.OFFICE_PORT, '4533');
  assert.equal(lanOverride.STATION_HOST, '0.0.0.0');
  assert.equal(lanOverride.OFFICE_HOST, '0.0.0.0');
});
