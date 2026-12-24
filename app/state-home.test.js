import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { stateHome } from '../server/worker/state-paths.js';

test('keeps the state home out of the real home in the jsdom suite', () => {
  const real_state = path.join(os.homedir(), '.local', 'state');

  const result = stateHome();

  expect(result).not.toBe(real_state);
});
