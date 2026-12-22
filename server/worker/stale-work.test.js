import { describe, expect, test, vi } from 'vitest';
import {
  staleResidueIntact,
  staleResidueIntactAcrossBases
} from './stale-work.js';

const IDENTITY = {
  worktree_realpath: '/repo/.worktrees/UI-1',
  branch: 'UI-1',
  head_sha: 'a'.repeat(40),
  branch_head_sha: 'a'.repeat(40),
  base_oid: 'b'.repeat(40),
  status_digest: 'status-1'
};

/**
 * @param {Record<string, unknown>} overrides
 */
function observation(overrides = {}) {
  return { state: 'unique', owned: true, identity: IDENTITY, ...overrides };
}

describe('staleResidueIntact', () => {
  test('accepts a matching residue with unique content', () => {
    expect(staleResidueIntact(IDENTITY, observation())).toBe(true);
  });

  test('accepts a clean residue promoted by a resumable session', () => {
    expect(
      staleResidueIntact(IDENTITY, observation({ state: 'discardable' }))
    ).toBe(true);
    expect(
      staleResidueIntact(IDENTITY, observation({ state: 'base_contained' }))
    ).toBe(true);
  });

  test('refuses a residue whose observation failed', () => {
    expect(
      staleResidueIntact(IDENTITY, observation({ state: 'unknown' }))
    ).toBe(false);
  });

  test('refuses a residue that is gone', () => {
    expect(staleResidueIntact(IDENTITY, observation({ state: 'absent' }))).toBe(
      false
    );
  });

  test('refuses a residue we do not own', () => {
    expect(staleResidueIntact(IDENTITY, observation({ owned: false }))).toBe(
      false
    );
  });

  test('refuses a residue whose working content moved', () => {
    const moved = { ...IDENTITY, status_digest: 'status-2' };

    expect(staleResidueIntact(IDENTITY, observation({ identity: moved }))).toBe(
      false
    );
  });

  test('refuses an observation carrying no identity', () => {
    expect(staleResidueIntact(IDENTITY, observation({ identity: null }))).toBe(
      false
    );
  });
});

describe('staleResidueIntactAcrossBases', () => {
  const NEXT_BASE = 'c'.repeat(40);
  const AT_NEXT_BASE = {
    ...IDENTITY,
    base_oid: NEXT_BASE,
    status_digest: 'status-1-at-next-base'
  };

  test('accepts an untouched residue after the base moved', async () => {
    const observeAt = vi.fn(async () => observation());

    const intact = await staleResidueIntactAcrossBases(
      IDENTITY,
      observation({ identity: AT_NEXT_BASE }),
      NEXT_BASE,
      observeAt
    );

    expect(intact).toBe(true);
    expect(observeAt).toHaveBeenCalledExactlyOnceWith(IDENTITY.base_oid);
  });

  test('refuses content that differs at the recorded base', async () => {
    const changed = { ...IDENTITY, status_digest: 'status-2' };

    const intact = await staleResidueIntactAcrossBases(
      IDENTITY,
      observation({ identity: AT_NEXT_BASE }),
      NEXT_BASE,
      async () => observation({ identity: changed })
    );

    expect(intact).toBe(false);
  });

  test('refuses a moved HEAD without observing the recorded base', async () => {
    const observeAt = vi.fn(async () => observation());

    const intact = await staleResidueIntactAcrossBases(
      IDENTITY,
      observation({
        identity: { ...AT_NEXT_BASE, head_sha: 'd'.repeat(40) }
      }),
      NEXT_BASE,
      observeAt
    );

    expect(intact).toBe(false);
    expect(observeAt).not.toHaveBeenCalled();
  });

  test('compares directly when the base did not move', async () => {
    const observeAt = vi.fn(async () => observation());

    const intact = await staleResidueIntactAcrossBases(
      IDENTITY,
      observation(),
      IDENTITY.base_oid,
      observeAt
    );

    expect(intact).toBe(true);
    expect(observeAt).not.toHaveBeenCalled();
  });

  test('refuses a record that carries no base', async () => {
    const intact = await staleResidueIntactAcrossBases(
      { ...IDENTITY, base_oid: null },
      observation({ identity: AT_NEXT_BASE }),
      NEXT_BASE,
      async () => observation()
    );

    expect(intact).toBe(false);
  });
});
