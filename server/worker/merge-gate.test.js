import { describe, expect, test, vi } from 'vitest';
import {
  createAncestryProbe,
  evaluateMergeGate,
  implementationReviewState,
  mergeDecisionOf,
  observedReviewReceiptState,
  prHoldOf,
  reviewReceiptState,
  verifyReceiptMatches
} from './merge-gate.js';
import { checkReceipts, receiptGateState } from './receipt-check.js';

const SHA = 'a'.repeat(40);
const OLD_SHA = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const BLOB = 'd'.repeat(40);

function verifyKey(overrides = {}) {
  return {
    effective_base_sha: OLD_SHA,
    head_sha: SHA,
    candidate_tree_sha: TREE,
    script_object_type: 'blob',
    script_mode: '100755',
    script_blob_sha: BLOB,
    ...overrides
  };
}

/**
 * @param {Partial<import('./gh.js').PrDetail>} [pr]
 * @returns {import('./gh.js').PrDetail}
 */
function prOf(pr = {}) {
  return {
    number: 304,
    url: 'https://github.com/o/r/pull/304',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    merge_state_status: 'CLEAN',
    head_ref: 'UI-1',
    base_ref: 'main',
    head_sha: SHA,
    ...pr
  };
}

/**
 * @param {Partial<import('./pr-observations.js').PrObservationEntry>} [entry]
 * @returns {import('./pr-observations.js').PrObservationEntry}
 */
function entryOf(entry = {}) {
  return {
    bead_id: 'UI-1',
    observed_at: 1000,
    error: null,
    pr: prOf(),
    review_receipt: null,
    verify: null,
    ...entry
  };
}

/**
 * @param {Partial<import('./merge-gate.js').MergeGateInput>} [input]
 * @returns {import('./merge-gate.js').MergeGateInput}
 */
function inputOf(input = {}) {
  return {
    review_receipt_state: 'current',
    verify_receipt_state: {
      declaration_state: 'absent',
      receipt: null
    },
    ...input
  };
}

describe('worker/merge-gate — no-CI eligibility', () => {
  test('enables a clean reviewed PR when verify is absent', () => {
    const gate = evaluateMergeGate(entryOf(), inputOf());

    expect(gate).toMatchObject({
      enabled: true,
      tier: 'eligible',
      gate_badge: '머지 가능',
      reason: null
    });
  });

  test('rejects a conflicting PR', () => {
    const entry = entryOf({
      pr: prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })
    });

    const gate = evaluateMergeGate(entry, inputOf());

    expect(gate).toMatchObject({
      enabled: false,
      tier: 'mergeability',
      base_badge: '충돌',
      reason: 'merge_conflicting'
    });
  });

  test.each([
    { mergeable: 'MERGEABLE', merge_state_status: 'CLEAN' },
    { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' },
    { mergeable: 'UNKNOWN', merge_state_status: 'UNKNOWN' }
  ])(
    'holds a draft PR ahead of its $merge_state_status mergeability',
    (observed) => {
      const entry = entryOf({ pr: prOf({ ...observed, is_draft: true }) });

      const gate = evaluateMergeGate(entry, inputOf());

      expect(gate).toEqual({
        enabled: false,
        tier: 'pr_hold',
        gate_badge: '초안 PR',
        base_badge: '',
        reason: 'pr_draft'
      });
    }
  );

  test.each([
    { name: 'clean', pr: {} },
    {
      name: 'conflicting',
      pr: { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }
    },
    { name: 'draft', pr: { is_draft: true } }
  ])('holds a $name PR whose merge the user still has to decide', ({ pr }) => {
    const entry = entryOf({
      pr: prOf(pr),
      merge_decision: { pending: true, reason: '배포 창 확인' }
    });

    const gate = evaluateMergeGate(entry, inputOf());

    expect(gate).toEqual({
      enabled: false,
      tier: 'pr_hold',
      gate_badge: '병합 결정 대기',
      base_badge: '',
      reason: 'merge_decision_pending'
    });
  });

  test('keeps the draft fact beside a pending decision', () => {
    const hold = prHoldOf(prOf({ is_draft: true }), {
      pending: true,
      reason: null
    });

    expect(hold).toEqual({ reason: 'merge_decision_pending', draft: true });
  });

  test('rejects a behind PR', () => {
    const entry = entryOf({ pr: prOf({ merge_state_status: 'BEHIND' }) });

    const gate = evaluateMergeGate(entry, inputOf());

    expect(gate).toMatchObject({
      enabled: false,
      base_badge: 'base 뒤처짐',
      reason: 'base_behind'
    });
  });

  test('rejects unknown mergeability', () => {
    const entry = entryOf({ pr: prOf({ mergeable: 'UNKNOWN' }) });

    const gate = evaluateMergeGate(entry, inputOf());

    expect(gate).toMatchObject({
      enabled: false,
      reason: 'mergeability_unknown'
    });
  });

  test('rejects missing review receipts', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({ review_receipt_state: 'missing' })
    );

    expect(gate).toMatchObject({
      enabled: false,
      tier: 'review',
      gate_badge: '리뷰 확인 필요',
      reason: 'review_receipt_missing'
    });
  });

  test('holds an undetermined review verdict with an empty badge', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({ review_receipt_state: 'undetermined' })
    );

    expect(gate).toMatchObject({
      enabled: false,
      tier: 'review',
      gate_badge: '',
      reason: 'review_receipt_undetermined'
    });
  });

  test('rejects an absent native spec_id under its own reason', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({ review_receipt_state: 'spec_id_missing' })
    );

    expect(gate).toMatchObject({
      enabled: false,
      tier: 'review',
      gate_badge: '스펙 ID 누락',
      reason: 'spec_id_missing'
    });
  });

  test('requires a current green receipt when verify is declared', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        verify_receipt_state: {
          declaration_state: 'present',
          receipt: { head_sha: SHA, ok: true, reason: 'ok', at: 2000 }
        }
      })
    );

    expect(gate).toMatchObject({
      enabled: true,
      tier: 'eligible',
      gate_badge: '검증 완료'
    });
  });

  test('rejects a missing declared verify receipt', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        verify_receipt_state: {
          declaration_state: 'present',
          receipt: null
        }
      })
    );

    expect(gate).toMatchObject({
      enabled: false,
      tier: 'verify',
      reason: 'verify_missing'
    });
  });

  test('rejects a verify receipt bound to an old head', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        verify_receipt_state: {
          declaration_state: 'present',
          receipt: { head_sha: OLD_SHA, ok: true, reason: 'ok', at: 2000 }
        }
      })
    );

    expect(gate).toMatchObject({
      enabled: false,
      reason: 'verify_sha_stale'
    });
  });

  test('rejects a failed verify receipt', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        verify_receipt_state: {
          declaration_state: 'present',
          receipt: {
            head_sha: SHA,
            ok: false,
            reason: 'verify_cmd_failed',
            at: 2000
          }
        }
      })
    );

    expect(gate).toMatchObject({
      enabled: false,
      gate_badge: '검증 실패',
      reason: 'verify_cmd_failed'
    });
  });

  test('rejects an invalid verify declaration', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        verify_receipt_state: {
          declaration_state: 'invalid',
          receipt: null
        }
      })
    );

    expect(gate).toMatchObject({
      enabled: false,
      tier: 'undecidable',
      reason: 'verify_config_invalid'
    });
  });
});

describe('worker/merge-gate — receipt backing (UI-bu6d §4)', () => {
  test('holds a PR whose execution receipt is unbacked', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        receipt_state: { state: 'unbacked', codes: ['unit_plan_mismatch'] }
      })
    );

    expect(gate.enabled).toBe(false);
    expect(gate.tier).toBe('receipt');
    expect(gate.reason).toBe('receipt_unbacked:unit_plan_mismatch');
  });

  test('names an ancestry probe the gate could not take', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        receipt_state: { state: 'unbacked', codes: ['ancestry_probe_error'] }
      })
    );

    expect(gate.enabled).toBe(false);
    expect(gate.reason).toBe('receipt_unbacked:ancestry_probe_error');
  });

  test('merges a PR whose only receipt findings are the badge grade', async () => {
    const observed = await checkReceipts({
      metadata: { exec_receipt: `main:bead@${SHA}` },
      baseline: null
    });

    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({ receipt_state: receiptGateState(observed) })
    );

    expect(gate.enabled).toBe(true);
    expect(gate.tier).toBe('eligible');
  });

  test('merges a PR that recorded no execution receipt at all', async () => {
    const observed = await checkReceipts({ metadata: {}, baseline: null });

    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({ receipt_state: receiptGateState(observed) })
    );

    expect(gate.enabled).toBe(true);
    expect(gate.tier).toBe('eligible');
  });

  test('names the first blocking code in the refusal reason', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        receipt_state: {
          state: 'unbacked',
          codes: ['dispatch_forged', 'approval_forged']
        }
      })
    );

    expect(gate.reason).toBe('receipt_unbacked:dispatch_forged');
  });

  test('holds fail-closed when the receipt observation itself failed', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({ receipt_state: { state: 'probe_error', codes: [] } })
    );

    expect(gate.enabled).toBe(false);
    expect(gate.reason).toBe('receipt_unbacked:probe_error');
  });

  test('lifts the hold once the observation comes back clean', () => {
    const held = evaluateMergeGate(
      entryOf(),
      inputOf({
        receipt_state: { state: 'unbacked', codes: ['approval_forged'] }
      })
    );
    const repaired = evaluateMergeGate(
      entryOf(),
      inputOf({ receipt_state: { state: 'ok', codes: [] } })
    );

    expect(held.enabled).toBe(false);
    expect(repaired.enabled).toBe(true);
  });

  test('holds on a fresh violation even after a clean earlier evaluation', () => {
    const clean = evaluateMergeGate(
      entryOf(),
      inputOf({ receipt_state: { state: 'ok', codes: [] } })
    );
    const worsened = evaluateMergeGate(
      entryOf(),
      inputOf({
        receipt_state: {
          state: 'unbacked',
          codes: ['mode_authority_forged']
        }
      })
    );

    expect(clean.enabled).toBe(true);
    expect(worsened.enabled).toBe(false);
    expect(worsened.reason).toBe('receipt_unbacked:mode_authority_forged');
  });

  test('creates no verdict from a caller with no authority to observe', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({ receipt_state: { state: 'undecidable', codes: [] } })
    );

    expect(gate.enabled).toBe(true);
    expect(gate.tier).toBe('eligible');
  });

  test('refuses the review tier before it ever reaches the receipt', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        review_receipt_state: 'missing',
        receipt_state: { state: 'unbacked', codes: ['approval_forged'] }
      })
    );

    expect(gate.tier).toBe('review');
  });

  test('settles the receipt before spending a verify run', () => {
    const gate = evaluateMergeGate(
      entryOf({ pr: prOf() }),
      inputOf({
        receipt_state: { state: 'unbacked', codes: ['dispatch_forged'] },
        verify_receipt_state: { declaration_state: 'present', receipt: null }
      })
    );

    expect(gate.tier).toBe('receipt');
  });
});

describe('worker/merge-gate — candidate-tree verify receipt', () => {
  test('inherits a receipt only for the exact candidate key', () => {
    const matches = verifyReceiptMatches(verifyKey(), verifyKey());

    expect(matches).toBe(true);
  });

  test.each([
    ['base', { effective_base_sha: 'e'.repeat(40) }],
    ['head', { head_sha: 'f'.repeat(40) }],
    ['tree', { candidate_tree_sha: '1'.repeat(40) }],
    ['script type', { script_object_type: 'commit' }],
    ['script mode', { script_mode: '100644' }],
    ['script bytes', { script_blob_sha: '2'.repeat(40) }]
  ])('marks a %s change stale', (_label, changed) => {
    const matches = verifyReceiptMatches(verifyKey(), verifyKey(changed));

    expect(matches).toBe(false);
  });
});

describe('worker/merge-gate — shared review receipt state', () => {
  /** @type {import('./merge-gate.js').AncestryProbe} */
  const ancestor = async () => 'ancestor';
  /** @type {import('./merge-gate.js').AncestryProbe} */
  const nonAncestor = async () => 'non_ancestor';
  /** @type {import('./merge-gate.js').AncestryProbe} */
  const probeError = async () => 'probe_error';

  test.each([
    [undefined, 'missing'],
    ['invalid', 'invalid'],
    ['self@' + OLD_SHA, 'stale'],
    ['self@' + SHA, 'current']
  ])(
    'reads implementation receipt %s independently of shared approval',
    async (impl_review, state) => {
      const issue = issueOf({ shared_spec: {}, impl_review });

      const actual = await implementationReviewState(issue, SHA, nonAncestor);

      expect(actual).toBe(state);
    }
  );

  /**
   * @param {Record<string, any>} [metadata]
   */
  function issueOf(metadata = {}) {
    return {
      spec_id: 'docs/spec.md',
      metadata: {
        route: 'spec_backed',
        spec_review: `codex@${OLD_SHA}`,
        impl_review: `self@${SHA}`,
        ...metadata
      }
    };
  }

  test('accepts a spec-backed receipt bound to the current head', async () => {
    const state = await reviewReceiptState(issueOf(), SHA, nonAncestor);

    expect(state).toBe('current');
  });

  test('accepts a receipt the observed head descends from', async () => {
    const state = await reviewReceiptState(
      issueOf({ impl_review: `codex@${OLD_SHA}` }),
      SHA,
      ancestor
    );

    expect(state).toBe('current');
  });

  test('accepts the head a queue-owned resolution pushed on its ancestry alone', async () => {
    // UI-d7fy §2: the retired head-review layer demanded a `resolver-self:`
    // receipt for a resolution head and refused it as `mutation_unproven`
    // without one. There is one rule now — the original `impl_review` is an
    // ancestor of the resolved head, so it is current.
    const state = await reviewReceiptState(
      issueOf({ impl_review: `codex@${OLD_SHA}` }),
      SHA,
      ancestor
    );

    expect(state).toBe('current');
  });

  test('marks a receipt the observed head does not descend from stale', async () => {
    const state = await reviewReceiptState(
      issueOf({ impl_review: `codex@${OLD_SHA}` }),
      SHA,
      nonAncestor
    );

    expect(state).toBe('stale');
  });

  test('reports an erroring ancestry probe as undetermined, not stale', async () => {
    const state = await reviewReceiptState(
      issueOf({ impl_review: `codex@${OLD_SHA}` }),
      SHA,
      probeError
    );

    expect(state).toBe('undetermined');
  });

  test('reports a throwing ancestry probe as undetermined', async () => {
    const state = await reviewReceiptState(
      issueOf({ impl_review: `codex@${OLD_SHA}` }),
      SHA,
      /** @type {import('./merge-gate.js').AncestryProbe} */ (
        () => Promise.reject(new Error('git gone'))
      )
    );

    expect(state).toBe('undetermined');
  });

  test('reports an absent ancestry probe as undetermined', async () => {
    const state = await reviewReceiptState(
      issueOf({ impl_review: `codex@${OLD_SHA}` }),
      SHA
    );

    expect(state).toBe('undetermined');
  });

  test('answers a quick_fix route without probing ancestry', async () => {
    const probe = vi.fn();

    const state = await reviewReceiptState(
      { metadata: { route: 'quick_fix' } },
      SHA,
      probe
    );

    expect(state).toBe('current');
    expect(probe).not.toHaveBeenCalled();
  });

  test('marks a cached review stale when the observed head moves', () => {
    const state = observedReviewReceiptState(
      entryOf({
        review_receipt: { state: 'current', head_sha: OLD_SHA }
      })
    );

    expect(state).toBe('stale');
  });

  test('fails closed on an unreadable issue', async () => {
    const state = await reviewReceiptState(null, SHA, ancestor);

    expect(state).toBe('invalid');
  });

  test('separates an absent native spec_id from a missing receipt', async () => {
    const state = await reviewReceiptState(
      {
        metadata: {
          route: 'spec_backed',
          spec_review: `codex@${OLD_SHA}`,
          impl_review: `self@${SHA}`
        }
      },
      SHA,
      ancestor
    );

    expect(state).toBe('spec_id_missing');
  });
});

describe('worker/merge-gate — shared ancestry probe (UI-vzyh §2)', () => {
  /**
   * @param {(args: string[]) => { code: number, stdout?: string }} handler
   */
  function probeWith(handler) {
    const calls = /** @type {string[][]} */ ([]);
    const gitRun = vi.fn(async (/** @type {string[]} */ args) => {
      calls.push(args);
      const result = handler(args);
      return { code: result.code, stdout: result.stdout || '', stderr: '' };
    });

    return {
      calls,
      gitRun,
      probe: createAncestryProbe({ gitRun, repo: '/r' })
    };
  }

  test('answers equal without touching git', async () => {
    const h = probeWith(() => ({ code: 0 }));

    const state = await h.probe(SHA, SHA.toUpperCase());

    expect(state).toBe('equal');
    expect(h.gitRun).not.toHaveBeenCalled();
  });

  test('reports ancestor for a receipt the head descends from', async () => {
    const h = probeWith(() => ({ code: 0 }));

    const state = await h.probe(OLD_SHA, SHA);

    expect(state).toBe('ancestor');
  });

  test('reports non_ancestor on the merge-base refusal exit code', async () => {
    const h = probeWith((args) => ({ code: args[0] === 'merge-base' ? 1 : 0 }));

    const state = await h.probe(OLD_SHA, SHA);

    expect(state).toBe('non_ancestor');
  });

  test('fetches the exact observed head before judging it', async () => {
    let head_present = false;
    const h = probeWith((args) => {
      if (args[0] === 'fetch') {
        head_present = true;
        return { code: 0 };
      }
      if (args[0] === 'rev-parse') {
        const wants_head = args[3].startsWith(SHA);
        return { code: wants_head && !head_present ? 1 : 0 };
      }
      return { code: 0 };
    });

    const state = await h.probe(OLD_SHA, SHA);

    expect(state).toBe('ancestor');
    expect(h.calls).toContainEqual(['fetch', '--no-tags', 'origin', SHA]);
  });

  test('reports probe_error when the observed head cannot be fetched', async () => {
    const h = probeWith((args) => ({ code: args[0] === 'rev-parse' ? 1 : 1 }));

    const state = await h.probe(OLD_SHA, SHA);

    expect(state).toBe('probe_error');
  });

  test('bounds the head fetch at the per-call GitHub ceiling (UI-aui8 §3.1)', async () => {
    const h = probeWith((args) => ({ code: args[0] === 'rev-parse' ? 1 : 0 }));

    await h.probe(OLD_SHA, SHA);

    expect(h.gitRun).toHaveBeenCalledWith(
      ['fetch', '--no-tags', 'origin', SHA],
      {
        cwd: '/r',
        timeout_ms: 60_000
      }
    );
  });

  test('reports the GitHub class of a head fetch that failed (UI-aui8 §3.1)', async () => {
    const gitRun = vi.fn(async (/** @type {string[]} */ args) =>
      args[0] === 'fetch'
        ? {
            code: 128,
            stdout: '',
            stderr:
              'fatal: unable to access https://github.com/o/r/: Could not resolve host: github.com'
          }
        : { code: 1, stdout: '', stderr: '' }
    );
    const report = vi.fn();

    await createAncestryProbe({ gitRun, repo: '/r' })(OLD_SHA, SHA, report);

    expect(report).toHaveBeenCalledWith('network');
  });

  test('reports probe_error when merge-base itself fails', async () => {
    const h = probeWith((args) => ({
      code: args[0] === 'merge-base' ? 128 : 0
    }));

    const state = await h.probe(OLD_SHA, SHA);

    expect(state).toBe('probe_error');
  });

  test('reports probe_error when git throws', async () => {
    const gitRun = vi.fn(() => Promise.reject(new Error('spawn failed')));

    const state = await createAncestryProbe({ gitRun, repo: '/r' })(
      OLD_SHA,
      SHA
    );

    expect(state).toBe('probe_error');
  });

  test('reports probe_error on a malformed sha', async () => {
    const h = probeWith(() => ({ code: 0 }));

    const state = await h.probe('nope', SHA);

    expect(state).toBe('probe_error');
  });
});

describe('worker/merge-gate — the merge decision of an issue (UI-yvny §3)', () => {
  const PR = 'https://github.com/o/r/pull/304';

  test.each([
    { name: 'no key', metadata: {}, pending: false, reason: null },
    {
      name: 'the user',
      metadata: { merge_decision: 'user' },
      pending: true,
      reason: null
    },
    {
      name: 'the user and a reason',
      metadata: {
        merge_decision: 'user',
        merge_decision_reason: ' 배포 창을 확인한 뒤 '
      },
      pending: true,
      reason: '배포 창을 확인한 뒤'
    },
    {
      name: 'an unknown value',
      metadata: { merge_decision: 'later' },
      pending: true,
      reason: null
    },
    {
      name: 'an empty value',
      metadata: { merge_decision: '' },
      pending: true,
      reason: null
    },
    {
      name: 'a reason without the key',
      metadata: { merge_decision_reason: '남은 사유' },
      pending: false,
      reason: null
    }
  ])('reads $name', ({ metadata, pending, reason }) => {
    expect(mergeDecisionOf({ metadata }, PR, null)).toEqual({
      pending,
      reason
    });
  });

  test.each([
    { name: 'the same PR', url: PR, pending: false },
    {
      name: 'the same PR in another spelling',
      url: 'https://github.com/O/r/pull/304/',
      pending: false
    },
    {
      name: 'an earlier PR',
      url: 'https://github.com/o/r/pull/300',
      pending: true
    }
  ])('judges a release of $name', ({ url, pending }) => {
    const issue = { metadata: { merge_decision: 'user' } };

    const decision = mergeDecisionOf(issue, PR, { pr_url: url, at: 1 });

    expect(decision?.pending).toBe(pending);
  });

  test('judges nothing for an issue nobody read', () => {
    expect(mergeDecisionOf(null, PR, null)).toBeNull();
  });
});

describe('worker/merge-gate — hold reason strings and verify config cause', () => {
  test.each([
    'unit_plan_mismatch',
    'approval_forged',
    'dispatch_forged',
    'mode_authority_forged',
    'non_ancestor',
    'ancestry_probe_error'
  ])('keeps the receipt hold reason for %s unchanged', (code) => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        receipt_state: { state: 'unbacked', codes: [code], details: ['why'] }
      })
    );

    expect(gate.reason).toBe(`receipt_unbacked:${code}`);
  });

  test('appends the declaration error to an invalid verify config', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        verify_receipt_state: {
          declaration_state: 'invalid',
          receipt: null,
          error: 'verify_candidate_mismatch'
        }
      })
    );

    expect(gate.reason).toBe('verify_config_invalid:verify_candidate_mismatch');
  });

  test('keeps the bare reason when no error was carried', () => {
    const gate = evaluateMergeGate(
      entryOf(),
      inputOf({
        verify_receipt_state: { declaration_state: 'invalid', receipt: null }
      })
    );

    expect(gate.reason).toBe('verify_config_invalid');
  });
});
