import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { verificationProgressFile } from './verification-progress.js';

const PIN = { request_id: 'request', attempt_id: 'attempt' };

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The state root the progress file sits under, four levels up. */
function progressStateRoot() {
  return path.resolve(
    verificationProgressFile(PIN, 'operation'),
    '../../../..'
  );
}

test.each([undefined, ''])(
  'keeps the progress file out of the real home under Vitest when XDG_STATE_HOME is %j',
  (value) => {
    vi.stubEnv('XDG_STATE_HOME', value);

    const root = progressStateRoot();

    expect(root).toBe(path.join(os.tmpdir(), 'bdui-test-no-state'));
  }
);

test.each([
  ['unset', undefined, path.join(os.homedir(), '.local', 'state')],
  ['empty', '', path.join(os.homedir(), '.local', 'state')],
  ['set', '/state', '/state'],
  ['blank', '  ', path.resolve('  ')]
])(
  'places the progress file outside Vitest when XDG_STATE_HOME is %s',
  (_case, value, expected) => {
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('XDG_STATE_HOME', value);

    const root = progressStateRoot();

    expect(root).toBe(expected);
  }
);
