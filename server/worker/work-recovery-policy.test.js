import crypto from 'node:crypto';
import fs from 'node:fs';
import { describe, expect, test, vi } from 'vitest';
import * as operationPolicy from './repo-operation-policy.js';
import {
  WORK_RECOVERY_POLICY_PATH,
  WORK_RECOVERY_POLICY_PROVENANCE_PATH,
  hasTaggedLeafLimitQuestion,
  leafLimitQuestionPolicy,
  leafLimitResumeLine,
  loadWorkRecoveryPolicy,
  parseLeafLimitQuestionTag,
  recoveryResultLineReasons,
  workRecoveryClassification,
  workRecoveryPolicySchema,
  workRecoveryPolicySupported,
  workRecoveryReadinessEnv,
  workRecoveryReady
} from './work-recovery-policy.js';

const APPROVED_SOURCE_COMMIT = '10bbd481180759fb131a33004776a4bf1213c5ce';
const APPROVED_BLOB = '9c6e7bd616493ae7eda08c52eb46d5dcef809fb8';
const APPROVED_DIGEST =
  '1100204f836ace26cffe80f078094ecc799038cc65650e6e73eaeec7a32e8bc3';
const APPROVED_BYTES = 17615;

/**
 * @param {Record<string, any>} [artifact_patch]
 * @param {Record<string, any>} [provenance_patch]
 */
function fixture(artifact_patch = {}, provenance_patch = {}) {
  const artifact = {
    ...JSON.parse(fs.readFileSync(WORK_RECOVERY_POLICY_PATH, 'utf8')),
    ...artifact_patch
  };
  const bytes = Buffer.from(JSON.stringify(artifact));
  const provenance = {
    source_repo: 'dotfiles',
    source_path: 'generated/contracts/work-recovery-policy.json',
    source_commit: APPROVED_SOURCE_COMMIT,
    bytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    source_blob_sha: crypto
      .createHash('sha1')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex'),
    ...provenance_patch
  };
  return {
    readFileSync: vi.fn((/** @type {string} */ file) =>
      file.endsWith('.provenance.json') ? JSON.stringify(provenance) : bytes
    )
  };
}

describe('pinned work-recovery policy', () => {
  test('withholds shared readiness when the operation contract is unsupported', () => {
    const support = vi
      .spyOn(operationPolicy, 'repoOperationPolicySupported')
      .mockReturnValue(false);
    try {
      expect(workRecoveryPolicySupported()).toBe(true);
      expect(workRecoveryReady()).toBe(false);
      expect(workRecoveryReadinessEnv()).toEqual({});
    } finally {
      support.mockRestore();
    }
  });
  test('proves the approved byte copy and provenance', () => {
    const bytes = fs.readFileSync(WORK_RECOVERY_POLICY_PATH);
    const provenance = JSON.parse(
      fs.readFileSync(WORK_RECOVERY_POLICY_PROVENANCE_PATH, 'utf8')
    );

    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const blob = crypto
      .createHash('sha1')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex');

    expect({ bytes: bytes.length, digest, blob }).toEqual({
      bytes: APPROVED_BYTES,
      digest: APPROVED_DIGEST,
      blob: APPROVED_BLOB
    });
    expect(provenance).toEqual({
      source_repo: 'dotfiles',
      source_path: 'generated/contracts/work-recovery-policy.json',
      source_commit: APPROVED_SOURCE_COMMIT,
      source_blob_sha: blob,
      sha256: digest,
      bytes: bytes.length
    });
  });

  test('supports the validated schema through an injected filesystem', () => {
    const injected = fixture();

    const loaded = loadWorkRecoveryPolicy({ fs: injected });

    expect(loaded).toMatchObject({
      supported: true,
      schema_version: 3,
      source_commit: APPROVED_SOURCE_COMMIT,
      policy: { readiness_value: '1' }
    });
  });

  test('rejects a schema 1 pin despite valid provenance', () => {
    const injected = fixture({ schema_version: 1 });

    const loaded = loadWorkRecoveryPolicy({ fs: injected });

    expect(loaded).toMatchObject({
      supported: false,
      schema_version: 1,
      policy: null
    });
  });

  test('rejects the schema 1 derived result-line token', () => {
    const policy = loadWorkRecoveryPolicy().policy;
    const injected = fixture({
      work_recovery: {
        ...policy,
        result_line_reasons: 'wait_reasons_plus_reconcile'
      }
    });

    const loaded = loadWorkRecoveryPolicy({ fs: injected });

    expect(loaded).toMatchObject({ supported: false, policy: null });
  });

  test('accepts a reconcile entry that names only its next step', () => {
    const policy = loadWorkRecoveryPolicy().policy;
    const injected = fixture({
      work_recovery: {
        ...policy,
        classification: {
          probe: { disposition: 'reconcile', next: 'confirm_effects_by_read' }
        }
      }
    });

    const loaded = loadWorkRecoveryPolicy({ fs: injected });

    expect(loaded.supported).toBe(true);
  });

  test('rejects an unknown schema despite valid provenance', () => {
    const injected = fixture({ schema_version: 9 });

    const loaded = loadWorkRecoveryPolicy({ fs: injected });

    expect(loaded).toMatchObject({
      supported: false,
      schema_version: 9,
      policy: null
    });
  });

  test.each([
    { sha256: 'wrong' },
    { source_blob_sha: '0'.repeat(40) },
    { bytes: 0 }
  ])('rejects mismatched provenance %j', (patch) => {
    const injected = fixture({}, patch);

    const loaded = loadWorkRecoveryPolicy({ fs: injected });

    expect(loaded.supported).toBe(false);
  });

  test.each([
    { classification: [] },
    { classification: { broken: { disposition: 'invented' } } },
    { classification: { broken: { disposition: 'wait' } } },
    { classification: { broken: { disposition: 'reconcile', reason: 'x' } } },
    { dispositions: [] },
    { wait_reasons: [''] },
    { readiness_env: '' },
    { readiness_value: ' ' },
    { result_line_reasons: 'other' },
    { result_line_reasons: [] },
    { result_line_reasons: ['provider', 'reconcile'] }
  ])('rejects malformed contract structure %j', (patch) => {
    const policy = loadWorkRecoveryPolicy().policy;
    const injected = fixture({ work_recovery: { ...policy, ...patch } });

    const loaded = loadWorkRecoveryPolicy({ fs: injected });

    expect(loaded).toMatchObject({ supported: false, policy: null });
  });

  test('preserves the process cache across injected failures', () => {
    const cached = loadWorkRecoveryPolicy();

    loadWorkRecoveryPolicy({ fs: fixture({ schema_version: 9 }) });

    expect(loadWorkRecoveryPolicy()).toBe(cached);
    expect(workRecoveryPolicySupported()).toBe(true);
  });

  test.each(['read', 'parse'])('fails quiet on a %s failure', (kind) => {
    const injected = {
      readFileSync: () => {
        if (kind === 'read') {
          throw new Error('missing');
        }
        return '{';
      }
    };

    const loaded = loadWorkRecoveryPolicy({ fs: injected });

    expect(loaded).toMatchObject({ supported: false, policy: null });
  });

  test('reads classifications without inventing unknown keys', () => {
    const known = workRecoveryClassification('finished_without_result_line');

    expect(known).toEqual({
      classification: 'finished_without_result_line',
      disposition: 'wait',
      reason: 'unclassified',
      next: null
    });
    expect(workRecoveryClassification('not_a_key')).toBeNull();
    expect(workRecoveryClassification('toString')).toBeNull();
  });

  test('derives readiness from the supported contract', () => {
    const policy = loadWorkRecoveryPolicy().policy;

    expect(workRecoveryReadinessEnv()).toEqual({
      [policy?.readiness_env]: policy?.readiness_value
    });
  });

  test('advertises the explicit result-line reason list verbatim', () => {
    const reasons = recoveryResultLineReasons();

    expect(reasons).toEqual([
      'provider',
      'credential',
      'prerequisite',
      'authority',
      'no_progress'
    ]);
  });

  test('stamps the supported schema version', () => {
    const schema = workRecoveryPolicySchema();

    expect(schema).toBe(3);
  });

  test('reads condition_wait as a condition wait', () => {
    const entry = workRecoveryClassification('condition_wait');

    expect(entry).toEqual({
      classification: 'condition_wait',
      disposition: 'wait',
      reason: 'condition',
      next: 'recheck_by_retry_successor_within_automation_policy_limits'
    });
  });

  test('keeps a schema 2 pin supported', () => {
    const policy = loadWorkRecoveryPolicy().policy;
    const classification = { ...policy?.classification };
    delete classification.condition_wait;
    const injected = fixture({
      schema_version: 2,
      work_recovery: {
        ...policy,
        wait_reasons: policy?.wait_reasons.filter(
          (/** @type {string} */ reason) => reason !== 'condition'
        ),
        classification
      }
    });

    const loaded = loadWorkRecoveryPolicy({ fs: injected });

    expect(loaded).toMatchObject({ supported: true, schema_version: 2 });
    expect(Object.hasOwn(loaded.policy?.classification, 'condition_wait')).toBe(
      false
    );
  });

  test('reads verification_failure as an in-session repair', () => {
    const entry = workRecoveryClassification('verification_failure');

    expect(entry).toEqual({
      classification: 'verification_failure',
      disposition: 'repair',
      reason: null,
      next: 'correct_in_session_including_fix_now'
    });
  });
});

test('reads the producer readiness signal, question tag, and resume line', () => {
  const policy = leafLimitQuestionPolicy();
  const parsed = parseLeafLimitQuestionTag(
    'UI-kfu5',
    '기다릴까요?\n한도 질문 태그: leaf_limit · UI-kfu5 · q=a91ba22a · launch=leaf-1'
  );

  expect([
    policy?.readiness_env,
    policy?.readiness_value,
    parsed,
    leafLimitResumeLine('UI-kfu5', 'a91ba22a', 'leaf-1')
  ]).toEqual([
    'BDUI_LEAF_LIMIT_QUESTION',
    '1',
    { q: 'a91ba22a', launch: 'leaf-1' },
    '한도 회복 재개: leaf_limit · UI-kfu5 · q=a91ba22a · launch=leaf-1'
  ]);
});

test.each([
  ['UI-kfu5', true],
  ['UI-other', false]
])(
  'checks whether the AskUserQuestion tag belongs to %s',
  (bead_id, tagged) => {
    const raw = {
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'AskUserQuestion',
            input: {
              questions: [
                {
                  question:
                    '한도 질문 태그: leaf_limit · UI-kfu5 · q=a91ba22a · launch=leaf-1'
                }
              ]
            }
          }
        ]
      }
    };

    const found = hasTaggedLeafLimitQuestion(raw, bead_id);

    expect(found).toBe(tagged);
  }
);
