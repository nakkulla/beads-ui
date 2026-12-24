import { afterEach, describe, expect, test, vi } from 'vitest';
import { groupMembers } from './repo-operation-runner-watchdog.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('groupMembers without a process list', () => {
  test('throws for a caller that takes an empty list as proof', () => {
    vi.stubEnv('PATH', '');

    expect(() => groupMembers(1, true)).toThrow();
  });

  test('names no member otherwise', () => {
    vi.stubEnv('PATH', '');

    expect(groupMembers(1)).toEqual([]);
  });
});
