import nodeCrypto from 'node:crypto';
import nodeFs from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  REPO_OPERATION_POLICY_PATH,
  classifyRepoOperationFailure,
  conditionWaitPolicy,
  failureSelfRepairEnabled,
  loadRepoOperationPolicy,
  projectRepoOperationPolicy
} from './repo-operation-policy.js';

/**
 * The APPROVED dotfiles artifact this runtime copy is pinned to. Changing the
 * copy without re-pinning here (or re-pinning without the approved artifact)
 * fails the contract, which is the whole point of the pin.
 */
const APPROVED_SOURCE_COMMIT = '9c7b472baed92cfa87fb44e6d0fba18ec15ba7d8';
const APPROVED_BLOB = '4f44f0bf268d0d93401ab51afbe0c111bd617323';
const APPROVED_BYTES = 4138;
const APPROVED_DIGEST =
  '7dbd2920f4feccb2c5637f3528d793db1de32d84fa9a11d996214bf8148d8b5d';

/**
 * The pinned artifact as the schema-4 pin read before dotfiles-rnyd9: no
 * exit-75 code, no recheck item, no exception and its own
 * `consumer_schema_required`.
 *
 * @returns {Record<string, any>}
 */
function schema4Policy() {
  const policy = JSON.parse(
    nodeFs.readFileSync(REPO_OPERATION_POLICY_PATH, 'utf8')
  );
  delete policy.after_ladder_recovery.deploy_exit_75;
  delete policy.condition_wait_deploy_recheck;
  delete policy.never_automatic_exceptions;
  delete policy.unrelated_baseline_failure_warning;
  policy.schema_version = 4;
  policy.after_ladder_recovery.consumer_schema_required = 4;
  policy.worker_automatic = policy.worker_automatic.filter(
    (/** @type {string} */ item) => item !== 'condition_wait_deploy_recheck'
  );
  return policy;
}

/**
 * @param {number} schema_version
 * @param {Record<string, any>} [provenance_patch]
 * @param {Record<string, any>} [policy_patch]
 */
function pinnedAt(schema_version, provenance_patch = {}, policy_patch = {}) {
  const base =
    schema_version === 4
      ? schema4Policy()
      : JSON.parse(nodeFs.readFileSync(REPO_OPERATION_POLICY_PATH, 'utf8'));
  const bytes = Buffer.from(
    JSON.stringify({
      ...base,
      schema_version,
      ...policy_patch
    })
  );
  const provenance = {
    source_repo: 'dotfiles',
    source_commit: 'a'.repeat(40),
    source_path: 'generated/contracts/repo-operation-policy.json',
    bytes: bytes.length,
    sha256: nodeCrypto.createHash('sha256').update(bytes).digest('hex'),
    source_blob_sha: nodeCrypto
      .createHash('sha1')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex'),
    ...provenance_patch
  };
  return {
    readFileSync: (/** @type {any} */ file, /** @type {any} */ encoding) => {
      const value = String(file).endsWith('.provenance.json')
        ? JSON.stringify(provenance)
        : bytes.toString('utf8');
      return encoding ? value : Buffer.from(value);
    }
  };
}

describe('pinned repo-operation policy contract', () => {
  test.each([
    { sha256: 'wrong' },
    { source_blob_sha: '0'.repeat(40) },
    { bytes: 0 },
    { source_repo: '' },
    { source_path: ' ' },
    { source_commit: '' }
  ])('rejects mismatched provenance %j', (patch) => {
    const loaded = loadRepoOperationPolicy({
      fs: /** @type {any} */ (pinnedAt(5, patch))
    });

    expect(loaded.supported).toBe(false);
  });

  test.each([
    { resolution_ladder: [] },
    { worker_automatic: [''] },
    { after_ladder_recovery: null },
    { after_ladder_recovery: { consumer_schema_required: 5 } }
  ])('rejects unusable operation structure %j', (patch) => {
    const loaded = loadRepoOperationPolicy({
      fs: /** @type {any} */ (pinnedAt(5, {}, patch))
    });

    expect(loaded.supported).toBe(false);
  });

  test.each([
    ['a recheck item without an interval', { interval_ms: 0 }],
    ['a recheck item without a deadline', { deadline_ms: undefined }]
  ])('rejects a schema 5 pin with %s', (_name, patch) => {
    const policy = JSON.parse(
      nodeFs.readFileSync(REPO_OPERATION_POLICY_PATH, 'utf8')
    );

    const loaded = loadRepoOperationPolicy({
      fs: /** @type {any} */ (
        pinnedAt(
          5,
          {},
          {
            condition_wait_deploy_recheck: {
              ...policy.condition_wait_deploy_recheck,
              ...patch
            }
          }
        )
      )
    });

    expect(loaded.supported).toBe(false);
  });

  test('rejects a schema 5 pin naming another exit-75 code', () => {
    const policy = JSON.parse(
      nodeFs.readFileSync(REPO_OPERATION_POLICY_PATH, 'utf8')
    );

    const loaded = loadRepoOperationPolicy({
      fs: /** @type {any} */ (
        pinnedAt(
          5,
          {},
          {
            after_ladder_recovery: {
              ...policy.after_ladder_recovery,
              deploy_exit_75: 'other_wait'
            }
          }
        )
      )
    });

    expect(loaded.supported).toBe(false);
  });

  test('marks the pinned schema 6 artifact supported', () => {
    const loaded = loadRepoOperationPolicy();

    expect([loaded.policy.schema_version, loaded.supported]).toEqual([6, true]);
  });

  test('keeps early diagnosis disabled under a schema 5 pin', () => {
    expect(
      failureSelfRepairEnabled({ fs: /** @type {any} */ (pinnedAt(5)) })
    ).toBe(false);
    expect(failureSelfRepairEnabled()).toBe(true);
  });

  test('reads the condition-wait interval and deadline from the pin', () => {
    const policy = conditionWaitPolicy();

    expect(policy).toEqual({
      failure_code: 'condition_wait',
      interval_ms: 1_800_000,
      deadline_ms: 86_400_000
    });
  });

  test('grants no condition wait under a schema 4 pin', () => {
    const policy = conditionWaitPolicy({
      fs: /** @type {any} */ (pinnedAt(4))
    });

    expect(policy).toBeNull();
  });

  test('grants no condition wait under an unsupported pin', () => {
    const policy = conditionWaitPolicy({
      fs: /** @type {any} */ (pinnedAt(5, { sha256: 'wrong' }))
    });

    expect(policy).toBeNull();
  });

  test.each(['read', 'parse'])(
    'withholds support after a %s failure',
    (kind) => {
      const fs = {
        readFileSync: () => {
          if (kind === 'read') {
            throw new Error('missing');
          }
          return Buffer.from('{');
        }
      };

      expect(
        loadRepoOperationPolicy({ fs: /** @type {any} */ (fs) }).supported
      ).toBe(false);
    }
  );
  test('matches the approved artifact digest', () => {
    const bytes = nodeFs.readFileSync(REPO_OPERATION_POLICY_PATH);

    const digest = nodeCrypto.createHash('sha256').update(bytes).digest('hex');

    expect(digest).toBe(APPROVED_DIGEST);
  });

  test('records the approved dotfiles source commit', () => {
    const { provenance } = loadRepoOperationPolicy();

    expect(provenance.source_commit).toBe(APPROVED_SOURCE_COMMIT);
  });

  test('records the same digest in the provenance file', () => {
    const { provenance, digest } = loadRepoOperationPolicy();

    expect(provenance.sha256).toBe(digest);
  });

  test('records the pinned artifact byte length', () => {
    const { provenance } = loadRepoOperationPolicy();

    expect(provenance.bytes).toBe(
      nodeFs.readFileSync(REPO_OPERATION_POLICY_PATH).length
    );
    expect(provenance.bytes).toBe(APPROVED_BYTES);
  });

  test('proves the approved Git blob from the copied bytes', () => {
    const bytes = nodeFs.readFileSync(REPO_OPERATION_POLICY_PATH);

    const blob = nodeCrypto
      .createHash('sha1')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex');

    expect(blob).toBe(APPROVED_BLOB);
    expect(loadRepoOperationPolicy().provenance.source_blob_sha).toBe(blob);
  });

  test('projects an independent deep copy of after-ladder recovery', () => {
    const projected = projectRepoOperationPolicy();
    const original = structuredClone(
      loadRepoOperationPolicy().policy.after_ladder_recovery
    );

    projected.after_ladder_recovery?.diagnosis.requires.push('changed');

    expect(loadRepoOperationPolicy().policy.after_ladder_recovery).toEqual(
      original
    );
    expect(projectRepoOperationPolicy().after_ladder_recovery).toEqual(
      original
    );
  });

  test('names the dotfiles artifact path it was rendered from', () => {
    const { provenance } = loadRepoOperationPolicy();

    expect(provenance.source_path).toBe(
      'generated/contracts/repo-operation-policy.json'
    );
  });

  test('projects the policy lists from the pinned artifact', () => {
    const projected = projectRepoOperationPolicy();

    expect({
      worker_automatic: projected.worker_automatic.length,
      resolution_ladder: projected.resolution_ladder.map((entry) => entry.id),
      never_automatic: projected.never_automatic.length
    }).toEqual({
      worker_automatic: 8,
      resolution_ladder: ['script_retry'],
      never_automatic: 7
    });
  });

  test('carries no auto-repair surface into the projection', () => {
    const projected = projectRepoOperationPolicy();

    expect(Object.hasOwn(projected, 'auto_repair')).toBe(false);
    expect(Object.hasOwn(projected, 'repair_session_packet')).toBe(false);
    expect(Object.hasOwn(projected, 'completion_chain')).toBe(false);
    expect(projected.after_ladder).toBe(
      'preserve_failed_operation_then_classify_wait_or_workflow_repair_handoff'
    );
  });

  test('drops repair-session dispatch from the never-automatic enum', () => {
    const projected = projectRepoOperationPolicy();

    expect(projected.never_automatic).not.toContain('repair_session_dispatch');
  });

  test('keeps the bounded retry ceiling in the never-automatic enum', () => {
    const projected = projectRepoOperationPolicy();

    expect(projected.never_automatic).toContain(
      'bounded_single_script_retry_exceeded'
    );
  });

  test('projects the approved source commit and digest', () => {
    const projected = projectRepoOperationPolicy();

    expect([projected.source_commit, projected.digest]).toEqual([
      APPROVED_SOURCE_COMMIT,
      APPROVED_DIGEST
    ]);
  });

  test('classifies a failed verify script as verify_script_failure', () => {
    const classified = classifyRepoOperationFailure({
      kind: 'verify',
      failure: { code: 'script_failed', interrupted: false }
    });

    expect(classified).toBe('verify_script_failure');
  });

  test('classifies a failed deploy script as deploy_script_failure', () => {
    const classified = classifyRepoOperationFailure({
      kind: 'deploy',
      failure: { code: 'script_failed', interrupted: false }
    });

    expect(classified).toBe('deploy_script_failure');
  });

  // UI-i60a: without its own token a post-merge job would classify as
  // `deploy_script_failure` and every client surface would call it 배포 실패.
  test('classifies a failed post-merge job as job_script_failure', () => {
    const classified = classifyRepoOperationFailure({
      kind: 'job',
      failure: { code: 'script_failed', interrupted: false }
    });

    expect(classified).toBe('job_script_failure');
  });

  test('classifies a timed-out post-merge job as job_script_failure', () => {
    const classified = classifyRepoOperationFailure({
      kind: 'job',
      failure: { code: 'timeout', interrupted: false }
    });

    expect(classified).toBe('job_script_failure');
  });

  test('classifies a marker-less operation as interrupted', () => {
    const classified = classifyRepoOperationFailure({
      kind: 'deploy',
      failure: { code: 'interrupted', interrupted: true }
    });

    expect(classified).toBe('interrupted_without_terminal_exit');
  });

  test('marks schema version 4 supported', () => {
    const loaded = loadRepoOperationPolicy({
      fs: /** @type {any} */ (pinnedAt(4))
    });

    expect(loaded.supported).toBe(true);
  });

  test.each([1, 2, 3, 7])(
    'marks schema version %s unsupported',
    (schema_version) => {
      const loaded = loadRepoOperationPolicy({
        fs: /** @type {any} */ (pinnedAt(schema_version))
      });

      expect(loaded.supported).toBe(false);
    }
  );
});
