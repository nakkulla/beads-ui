import { describe, expect, test } from 'vitest';
import { createLockManager } from './locks.js';
import { staleResidueIntactAcrossBases } from './stale-work.js';
import { createWorktreeManager } from './worktree.js';

describe('stored residue digest', () => {
  test('accepts a record written before the base moved (UI-z9me)', async () => {
    // A real failure record: the digest hashes these exact inputs, so the
    // recorded checkout path is part of the fixture.
    const recorded = {
      worktree_realpath:
        '/Users/isy_macstudio/GitHub/beads-ui/.worktrees/UI-1jpk',
      branch: 'UI-1jpk',
      head_sha: '4d65bbe0666eb344d0893e2773ddbd8dd0d4984e',
      branch_head_sha: '4d65bbe0666eb344d0893e2773ddbd8dd0d4984e',
      base_oid: '61e4ceb48c7a4ac88678e7053fc1cececb820af5',
      status_digest:
        'a70971f4fcd54ef1c9be3526081e6ea76a5f7c5ce05f17271a84f3afa298b643'
    };
    const moved_base = '939f36a80b70e93fe156a59cad151a457b01ecce';
    const run = async (/** @type {string[]} */ args) => {
      let stdout = '';
      if (args[0] === 'rev-parse') {
        stdout =
          [recorded.base_oid, moved_base].find((base) =>
            args.includes(`${base}^{commit}`)
          ) ?? recorded.head_sha;
      } else if (args[0] === 'symbolic-ref') {
        stdout = recorded.branch;
      } else if (args[0] === 'rev-list') {
        stdout = '1';
      }
      return { code: 0, stdout, stderr: '' };
    };
    const worktree = createWorktreeManager({
      locks: createLockManager(),
      run,
      fs: /** @type {any} */ ({
        existsSync: () => true,
        realpathSync: (/** @type {string} */ file) => file
      })
    });

    const observeAt = (/** @type {string} */ base) =>
      worktree.removeIfDiscardable({
        repo: '/Users/isy_macstudio/GitHub/beads-ui',
        bead_id: 'UI-1jpk',
        base,
        preserve: true
      });

    const observed = await observeAt(moved_base);
    const intact = await staleResidueIntactAcrossBases(
      recorded,
      observed,
      moved_base,
      observeAt
    );

    expect(observed.identity?.base_oid).toBe(moved_base);
    expect(observed.identity?.status_digest).not.toBe(recorded.status_digest);
    expect(intact).toBe(true);
  });
});
