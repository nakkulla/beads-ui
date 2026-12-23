import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { sinceSeatWait } from './verification-records.js';

const TARGET = 'a'.repeat(40);
/** @type {string} */
let home;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'verification-records-'));
  vi.stubEnv('HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(home);
});

/** @param {number} at_ms */
function writeWaiting(at_ms) {
  const directory = path.join(
    home,
    '.local/state/verification-resources/v1/runs'
  );
  const name = createHash('sha256')
    .update('beads-ui\nrun-1/test')
    .digest('hex');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(directory, `${name}.json`),
    JSON.stringify({
      version: 1,
      at_ms,
      workspace: 'beads-ui',
      run_id: 'run-1/test',
      target_sha: TARGET,
      state: 'waiting',
      since_ms: 1000
    }),
    { mode: 0o600 }
  );
}

test('sees a wait whose record the host replaces during the lookup', () => {
  let now_ms = 5000;
  writeWaiting(now_ms);
  // Every reading of the clock is followed by a newer record.
  const clock = () => {
    const at_ms = now_ms;
    now_ms += 10;
    writeWaiting(now_ms);
    return at_ms;
  };

  const waited = sinceSeatWait({
    workspace: 'beads-ui',
    run_id: 'run-1',
    target_sha: TARGET,
    clock
  });

  expect(waited).toBe(0);
});
