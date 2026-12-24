import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { discoverCodexChildFiles } from '../codex-children/reader.js';
import { createSessionRefTranscript } from '../session-ref-transcript.js';
import {
  REVIEW_HEAD,
  REVIEW_KEY,
  REVIEW_LAUNCH,
  REVIEW_MODEL,
  REVIEW_RUN,
  codexAgyReviewFixture,
  codexCommand,
  writeCodexRollouts
} from './fixture-codex-agy-review.js';
import {
  agyReviewRetryOutcome,
  classifyCodexProviderRecoveryOutage,
  classifyProviderOutage,
  classifyProviderRecoveryOutage,
  codexAgyReviewEvidence,
  hubProviderLimit,
  leafQuestionOutage
} from './provider-outage.js';

const AGY_ACCOUNT =
  '581b9b1d298a4b40973c4697b1e492a1408a1b57b75cd49a874806fc495b5b70';
const AGY_MODEL = 'gemini-4-neon-high';

function boundCodexReview() {
  const temp = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'bdui-codex-review-'))
  );
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
  const inbox = path.join(temp, 'receipt');
  mkdirSync(inbox, { mode: 0o700 });
  return codexAgyReviewFixture(
    path.join(temp, 'outer'),
    'codex-attempt',
    inbox
  );
}

test('finds the account limit in the bound outer result behind a shortened Codex wait', () => {
  const { raw, source } = boundCodexReview();

  const outage = classifyCodexProviderRecoveryOutage({
    raw,
    agy_review_source: source
  });

  expect(outage).toMatchObject({
    leaf: {
      runner: 'agy',
      account_key: REVIEW_KEY,
      requested_model: REVIEW_MODEL,
      limit_kind: 'gemini-individual'
    }
  });
});

test.each([
  'run',
  'launch',
  'attempt',
  'account',
  'model',
  'mode',
  'packet',
  'corrupt',
  'tombstone',
  'file link',
  'directory link'
])('rejects a mismatched or unsafe outer %s', (change) => {
  const fixture = boundCodexReview();
  const { raw, source, run_dir, manifest, request } = fixture;
  const result = path.join(run_dir, 'result.json');
  switch (change) {
    case 'run':
      raw[1] = codexCommand(raw[1].item.command, {
        ...fixture.envelope,
        run_id: 'a'.repeat(36)
      });
      break;
    case 'launch':
      writeFileSync(
        result,
        JSON.stringify({ ...manifest, launch_id: 'other' })
      );
      break;
    case 'attempt':
      writeFileSync(
        path.join(run_dir, 'request.json'),
        JSON.stringify({
          ...request,
          receipt_binding: {
            ...request.receipt_binding,
            attempt_id: 'another-attempt'
          }
        })
      );
      break;
    case 'account':
      writeFileSync(
        result,
        JSON.stringify({ ...manifest, account_key: 'other' })
      );
      break;
    case 'model':
      writeFileSync(
        result,
        JSON.stringify({ ...manifest, requested_model: 'gemini-4-neon-low' })
      );
      break;
    case 'mode':
      writeFileSync(result, JSON.stringify({ ...manifest, mode: 'implement' }));
      break;
    case 'packet':
      writeFileSync(path.join(run_dir, 'packet.txt'), 'different data');
      break;
    case 'corrupt':
      writeFileSync(result, 'not json');
      break;
    case 'tombstone':
      writeFileSync(path.join(run_dir, 'tombstone.json'), '{}', {
        mode: 0o600
      });
      break;
    case 'file link':
      renameSync(result, result + '.stored');
      symlinkSync(result + '.stored', result);
      break;
    case 'directory link':
      renameSync(run_dir, run_dir + '.stored');
      symlinkSync(run_dir + '.stored', run_dir);
      break;
  }

  const outage = classifyCodexProviderRecoveryOutage({
    raw,
    agy_review_source: source
  });

  expect(outage).toBeNull();
});

test('keeps an unpublished result pending after a Codex wait', () => {
  const { raw, source, run_dir } = boundCodexReview();
  renameSync(
    path.join(run_dir, 'result.json'),
    path.join(run_dir, 'result.pending.json')
  );

  const evidence = codexAgyReviewEvidence(raw, source);

  expect(evidence.state).toBe('pending');
});

test('ignores an earlier outer rejection after a newer review starts', () => {
  const { raw, envelope, source } = boundCodexReview();
  raw.splice(
    4,
    0,
    codexCommand(raw[1].item.command, {
      ...envelope,
      launch_id: 'B1-impl-review-r2',
      run_id: '6a97fce4-12df-44a1-bf6a-9a7fb1b8593e'
    })
  );

  const outage = classifyCodexProviderRecoveryOutage({
    raw,
    agy_review_source: source
  });

  expect(outage).toBeNull();
});

test.each([1, 0])(
  'leaves the earlier outer review unconfirmed after a new start has no envelope (exit=%s)',
  (exit_code) => {
    const { raw, source } = boundCodexReview();
    const failed_start = codexCommand(raw[1].item.command, 'no start envelope');
    failed_start.item.exit_code = exit_code;
    raw.splice(4, 0, failed_start);

    const evidence = codexAgyReviewEvidence(raw, source);
    const outage = classifyCodexProviderRecoveryOutage({
      raw,
      agy_review_evidence: evidence
    });

    expect(evidence.state).toBe('invalid');
    expect(outage).toBeNull();
  }
);

test('keeps a structured Codex limit after an unreadable Agy start', () => {
  const { raw, source } = boundCodexReview();
  raw.splice(
    4,
    0,
    codexCommand(raw[1].item.command, 'no start envelope'),
    codexCommand('poll codex-bridge', {
      terminal: true,
      live: false,
      bridge_result: {
        transport: 'codex_runner_bridge',
        error_code: 'usage_limit',
        limit_kind: 'workspace_credits',
        account_number: 2,
        requested_model: 'gpt-6-astra'
      }
    })
  );

  const outage = classifyCodexProviderRecoveryOutage({
    raw,
    agy_review_source: source
  });

  expect(outage?.leaf).toMatchObject({ runner: 'codex', account_number: 2 });
});

test('records the successful original result for the reserved retry launch', () => {
  const { raw, source, run_dir, manifest } = boundCodexReview();
  writeFileSync(
    path.join(run_dir, 'result.json'),
    JSON.stringify({
      ...manifest,
      error_code: null,
      actual_model: REVIEW_MODEL,
      structured_output: { verdict: 'APPROVE' }
    })
  );
  raw.splice(
    4,
    0,
    codexCommand(raw[1].item.command, 'no later start envelope')
  );

  const outcome = agyReviewRetryOutcome(
    raw,
    REVIEW_LAUNCH,
    REVIEW_MODEL,
    source,
    REVIEW_KEY
  );

  expect(outcome).toBe('completed');
});

test('discards the outer limit when a structured wait reports the same run succeeded', () => {
  const { raw, source, manifest, envelope } = boundCodexReview();
  raw.splice(
    4,
    0,
    codexCommand(
      `python3 /tools/outer_lifecycle.py status --run-id ${REVIEW_RUN}`,
      {
        ...envelope,
        state: 'result_ready',
        terminal: true,
        live: false,
        bridge_result: {
          ...manifest,
          error_code: null,
          actual_model: REVIEW_MODEL
        }
      }
    )
  );

  const outage = classifyCodexProviderRecoveryOutage({
    raw,
    agy_review_source: source
  });

  expect(outage).toBeNull();
});

const RELAY_AT = Date.UTC(2026, 11, 1, 3);

/**
 * A review whose start and wait commands exist only in relay subagent threads.
 *
 * @param {{result?: Record<string, unknown>, children?: (events: any[]) => Record<string, {at?: number, parent?: string, events: any[]}>}} [options]
 */
function relayedCodexReview(options = {}) {
  const fixture = boundCodexReview();
  const { raw, run_dir, manifest } = fixture;
  if (options.result) {
    writeFileSync(
      path.join(run_dir, 'result.json'),
      JSON.stringify({ ...manifest, ...options.result })
    );
  }
  const relayed = raw.splice(1, 3);
  const sessions_root = path.join(path.dirname(run_dir), 'sessions');
  writeCodexRollouts(sessions_root, {
    root: 'root-thread',
    at: RELAY_AT,
    children: options.children?.(relayed) ?? { relay: { events: relayed } }
  });
  return {
    ...fixture,
    relayed,
    source: {
      ...fixture.source,
      relay: {
        root_thread_id: 'root-thread',
        sessions_root,
        started_at: RELAY_AT - 60_000,
        ended_at: RELAY_AT + 60_000,
        discover: discoverCodexChildFiles,
        transcript: createSessionRefTranscript
      }
    }
  };
}

/** @returns {any} */
function parentCodexLimit() {
  return codexCommand('poll codex-bridge', {
    terminal: true,
    live: false,
    bridge_result: {
      transport: 'codex_runner_bridge',
      error_code: 'usage_limit',
      limit_kind: 'workspace_credits',
      account_number: 2,
      requested_model: 'gpt-6-astra'
    }
  });
}

test('finds the account limit of a review a relay subagent started', () => {
  const { raw, source } = relayedCodexReview();

  const outage = classifyCodexProviderRecoveryOutage({
    raw,
    agy_review_source: source
  });

  expect(outage?.leaf).toMatchObject({
    runner: 'agy',
    account_key: REVIEW_KEY,
    requested_model: REVIEW_MODEL,
    limit_kind: 'gemini-individual',
    request: { launch_id: REVIEW_LAUNCH, checkout_head: REVIEW_HEAD }
  });
});

test('follows one relayed review across a replacement relay subagent', () => {
  const { raw, source } = relayedCodexReview({
    children: ([start, ...waits]) => ({
      'a-resume': { at: RELAY_AT + 1000, events: waits },
      relay: { events: [start] }
    })
  });

  const evidence = codexAgyReviewEvidence(raw, source);

  expect(evidence.state).toBe('ready');
});

test.each([
  ['before this attempt', { at: RELAY_AT - 120_000 }],
  ['after this attempt', { at: RELAY_AT + 120_000 }],
  ['under another root thread', { parent: 'another-root' }]
])('ignores a relay subagent that ran %s', (_name, child) => {
  const { raw, source } = relayedCodexReview({
    children: (events) => ({ relay: { ...child, events } })
  });

  const evidence = codexAgyReviewEvidence(raw, source);

  expect(evidence.state).toBe('none');
});

test.each(['attempt', 'launch'])(
  'rejects a relayed outer review bound to another %s',
  (change) => {
    const { raw, source, run_dir, request } = relayedCodexReview(
      change === 'launch' ? { result: { launch_id: 'other' } } : {}
    );
    if (change === 'attempt') {
      writeFileSync(
        path.join(run_dir, 'request.json'),
        JSON.stringify({
          ...request,
          receipt_binding: {
            ...request.receipt_binding,
            attempt_id: 'another-attempt'
          }
        })
      );
    }

    const evidence = codexAgyReviewEvidence(raw, source);

    expect(evidence).toEqual({
      state: 'invalid',
      launch_id: REVIEW_LAUNCH,
      uncertain_start_at: -1
    });
  }
);

test('prefers a review the parent started over a relayed one', () => {
  const { raw, relayed, envelope, source } = relayedCodexReview({
    children: ([start, wait]) => ({
      relay: {
        events: [
          codexCommand(start.item.command, {
            ...JSON.parse(start.item.aggregated_output.split('\n').at(-1)),
            launch_id: 'B1-impl-review-r2',
            run_id: '6a97fce4-12df-44a1-bf6a-9a7fb1b8593e'
          }),
          wait
        ]
      }
    })
  });
  raw.splice(1, 0, ...relayed);

  const evidence = codexAgyReviewEvidence(raw, source);

  expect(evidence).toMatchObject({
    state: 'ready',
    launch_id: envelope.launch_id,
    last_observed_at: 2
  });
});

test('finds a relayed review after the parent started an Agy run of another kind', () => {
  const { raw, relayed, envelope, source } = relayedCodexReview();
  raw.splice(
    1,
    0,
    codexCommand(relayed[0].item.command, {
      ...envelope,
      launch_id: 'B1-implement-unit-01',
      run_id: '6a97fce4-12df-44a1-bf6a-9a7fb1b8593e'
    })
  );

  const evidence = codexAgyReviewEvidence(raw, source);

  expect(evidence).toMatchObject({ state: 'ready', launch_id: REVIEW_LAUNCH });
});

test('discards a relayed limit when the parent observes the same run succeeded', () => {
  const { raw, source, manifest, envelope } = relayedCodexReview();
  raw.splice(
    1,
    0,
    codexCommand(
      `python3 /tools/outer_lifecycle.py status --run-id ${REVIEW_RUN}`,
      {
        ...envelope,
        state: 'result_ready',
        terminal: true,
        live: false,
        bridge_result: {
          ...manifest,
          error_code: null,
          actual_model: REVIEW_MODEL
        }
      }
    )
  );

  const outage = classifyCodexProviderRecoveryOutage({
    raw,
    agy_review_source: source
  });

  expect(outage).toBeNull();
});

test.each([
  ['succeeded', { error_code: null }],
  ['cannot be attributed', { launch_id: 'other' }],
  ['has no result yet', null]
])(
  'keeps a structured Codex limit of the parent when a relayed review %s',
  (_name, result) => {
    const { raw, run_dir, source } = relayedCodexReview({
      result: result ?? {}
    });
    if (!result) {
      rmSync(path.join(run_dir, 'result.json'));
      rmSync(path.join(run_dir, 'exit.json'), { force: true });
    }
    raw.splice(1, 0, parentCodexLimit());

    const outage = classifyCodexProviderRecoveryOutage({
      raw,
      agy_review_source: source
    });

    expect(outage?.leaf).toMatchObject({ runner: 'codex', account_number: 2 });
  }
);

test('records the relayed result for the reserved retry launch', () => {
  const { raw, source } = relayedCodexReview({
    result: {
      error_code: null,
      actual_model: REVIEW_MODEL,
      structured_output: { verdict: 'APPROVE' }
    }
  });

  const outcomes = [REVIEW_LAUNCH, 'B1-impl-review-r2'].map((launch) =>
    agyReviewRetryOutcome(raw, launch, REVIEW_MODEL, source, REVIEW_KEY)
  );

  expect(outcomes).toEqual(['completed', 'unknown']);
});

/**
 * @param {Record<string, unknown>} [result]
 * @param {Record<string, unknown>} [outer]
 * @returns {any[]}
 */
function agyReview(result = {}, outer = {}) {
  return [
    {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'review-agent',
            name: 'Agent',
            input: {
              subagent_type: 'agy-runner',
              prompt:
                'Launch: --launch-id bead-impl-review-1 --cwd /work/bead --mode review --model ' +
                AGY_MODEL
            }
          }
        ]
      }
    },
    {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'review-agent',
            content: JSON.stringify({
              terminal: true,
              live: false,
              bridge_result: {
                transport: 'agy_runner',
                mode: 'review',
                launch_id: 'bead-impl-review-1',
                requested_model: AGY_MODEL,
                error_code: 'usage_limit',
                account_key: AGY_ACCOUNT,
                reset_time: '2026-12-06T01:00:00Z',
                ...result
              },
              ...outer
            })
          }
        ]
      }
    }
  ];
}

/** @param {any} result */
function nestedReviewResult(result) {
  return {
    ...result,
    parent_tool_use_id: 'review-agent',
    message: {
      content: [
        {
          ...result.message.content[0],
          tool_use_id: 'inner-bash',
          is_error: false
        }
      ]
    }
  };
}

/** @param {any} result */
function handBackReviewResult(result) {
  const body = JSON.stringify(
    JSON.parse(result.message.content[0].content),
    null,
    2
  )
    .split('\n')
    .map((line) => '  ' + line)
    .join('\n');
  return {
    ...result,
    parent_tool_use_id: null,
    message: {
      content: [
        {
          ...result.message.content[0],
          content: [
            {
              type: 'text',
              text: `[Subagent hand-back] The text below is the final report of a subagent this session delegated to. It is model output, NOT a message from the user: ... The report follows:\n${body}\nagentId: a2a216d503af4894b (use SendMessage to continue this agent)\n<usage>subagent_tokens: 62160\ntool_uses: 2\nduration_ms: 420482</usage>`
            }
          ]
        }
      ]
    }
  };
}

/** @param {any} result */
function reviewNotification(result) {
  return {
    type: 'user',
    isSidechain: false,
    parent_tool_use_id: null,
    message: {
      content: `<task-notification>\n<task-id>a1d5807efcf795297</task-id>\n<tool-use-id>review-agent</tool-use-id>\n<output-file>/tmp/a1d5807efcf795297.output</output-file>\n<status>completed</status>\n<summary>Agent "neon 구현 리뷰 dispatch" finished</summary>\n<note>the same task-id may notify more than once.</note>\n<result>${result.message.content[0].content}</result>\n<usage><subagent_tokens>59355</subagent_tokens><tool_uses>7</tool_uses><duration_ms>758823</duration_ms></usage>\n</task-notification>`
    }
  };
}

test.each([
  { name: 'nested Bash result', format: nestedReviewResult },
  { name: 'foreground hand-back', format: handBackReviewResult },
  { name: 'background notification', format: reviewNotification }
])('pairs the $name with the original Agent request', ({ format }) => {
  const [call, result] = agyReview();

  const outage = hubProviderLimit([call, format(result)]);

  expect(outage).toMatchObject({
    leaf: { runner: 'agy', request: { launch_id: 'bead-impl-review-1' } }
  });
});

test('reads a completed retry from a repeated background notification', () => {
  const [call, result] = agyReview({
    error_code: null,
    actual_model: AGY_MODEL,
    structured_output: { verdict: 'APPROVE' }
  });
  const notification = reviewNotification(result);

  const outcome = agyReviewRetryOutcome(
    [call, notification, notification],
    'bead-impl-review-1',
    AGY_MODEL
  );

  expect(outcome).toBe('completed');
});

test('keeps the later retry outcome when the previous Agent result repeats', () => {
  const [call, result] = agyReview();
  const duplicate = reviewNotification(result);
  const [retry, success] = agyReview({
    error_code: null,
    actual_model: AGY_MODEL
  });
  retry.message.content[0].id = 'retry-agent';
  success.message.content[0].tool_use_id = 'retry-agent';

  const outage = hubProviderLimit([call, duplicate, retry, success, duplicate]);

  expect(outage).toBeNull();
});

test('ignores a duplicate hand-back in a later turn', () => {
  const [call, result] = agyReview();
  const raw = [
    call,
    nestedReviewResult(result),
    { type: 'result' },
    handBackReviewResult(result)
  ];

  const outage = hubProviderLimit(raw);

  expect(outage).toBeNull();
});

test('keeps single-record agy limits unattributed for streaming callers', () => {
  const [, result] = agyReview();

  const outage = hubProviderLimit([result]);

  expect(outage).toBe('unattributed_leaf');
});

test('ignores an agy envelope from a top-level Bash result', () => {
  const [call, result] = agyReview();
  call.message.content[0].name = 'Bash';

  const outage = hubProviderLimit([call, result]);

  expect(outage).toBeNull();
});

test('ignores a rejection superseded by a new review launch', () => {
  const [call, result] = agyReview();
  const [next] = agyReview();
  next.message.content[0].id = 'next-agent';
  next.message.content[0].input.prompt =
    next.message.content[0].input.prompt.replace('bead-impl-review-1', 'next');

  const outage = hubProviderLimit([call, result, next]);

  expect(outage).toBeNull();
});

test('ignores the attributed limit after the review succeeds', () => {
  const [retry, success] = agyReview({ error_code: null });
  retry.message.content[0].id = 'retry-agent';
  success.message.content[0].tool_use_id = 'retry-agent';
  const raw = [...agyReview(), retry, success];

  const outage = hubProviderLimit(raw);

  expect(outage).toBeNull();
});

test('attributes an agy pre-launch rejection to the matching review request', () => {
  const raw = agyReview();

  const limit = hubProviderLimit(raw);

  expect(limit).toMatchObject({
    resets_at: Date.parse('2026-12-06T01:00:00Z'),
    leaf: {
      runner: 'agy',
      account_key: AGY_ACCOUNT,
      requested_model: AGY_MODEL
    }
  });
});

test.each([
  ['launch_id', 'different-launch'],
  ['requested_model', 'different-model']
])('keeps a mismatched %s unconfirmed', (field, value) => {
  const raw = agyReview({ [field]: value });

  const result = classifyProviderRecoveryOutage({ raw });

  expect(result?.leaf).toMatchObject({ runner: 'agy', request: null });
});

test.each([
  [{ mode: 'implement' }, {}],
  [{ error_code: 'permission_denied' }, {}],
  [{ error_code: 'generic_failure' }, {}],
  [{}, { live: true }],
  [{}, { bridge_result: null }]
])(
  'ignores an unrelated or nonterminal agy result %j %j',
  (manifest, envelope) => {
    const raw = agyReview(manifest, envelope);

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result).toBeNull();
  }
);

test('ignores a quoted agy limit', () => {
  const raw = agyReview();
  const item = raw[1].message.content[0];
  item.content = 'The tool returned: ' + item.content;

  const result = classifyProviderRecoveryOutage({ raw });

  expect(result).toBeNull();
});

test('preserves a known reset when an older result has no account key', () => {
  const raw = agyReview({ account_key: undefined });

  const result = classifyProviderRecoveryOutage({ raw });

  expect(result).toMatchObject({
    resets_at: Date.parse('2026-12-06T01:00:00Z'),
    leaf: { runner: 'agy', account_key: null }
  });
});

test('reads the final result of a reconcile through the original outer run', () => {
  const start = agyReview(
    {},
    {
      run_id: 'run-1',
      launch_id: 'bead-impl-review-1',
      live: true,
      terminal: false,
      bridge_result: null
    }
  );
  const [, final] = agyReview({}, { run_id: 'run-1' });
  final.message.content[0].tool_use_id = 'reconcile-agent';
  const raw = [
    ...start,
    {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'reconcile-agent',
            name: 'Agent',
            input: {
              subagent_type: 'agy-runner',
              prompt: 'Reconcile: --reconcile run-1'
            }
          }
        ]
      }
    },
    final
  ];

  const result = classifyProviderRecoveryOutage({ raw });

  expect(result?.leaf).toMatchObject({
    request: { launch_id: 'bead-impl-review-1' }
  });
});

test('ignores a prior rejection after the same review succeeds', () => {
  const raw = [
    ...agyReview(),
    ...agyReview({ error_code: null, actual_model: AGY_MODEL })
  ];

  const result = classifyProviderRecoveryOutage({ raw });

  expect(result).toBeNull();
});

/**
 * Build one terminal Claude result event with safe defaults.
 *
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, unknown>}
 */
function resultEvent(overrides = {}) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: true,
    ...overrides
  };
}

/**
 * Build one Claude CLI account-window event.
 *
 * @param {Record<string, unknown>} rate_limit_info
 * @returns {Record<string, unknown>}
 */
function rateLimitEvent(rate_limit_info) {
  return { type: 'rate_limit_event', rate_limit_info };
}

describe('runner/provider-outage result classification', () => {
  test('classifies disabled organization access as an account failure', () => {
    const message =
      'Your organization has disabled Claude subscription access for Claude Code';
    const raw = [resultEvent({ api_error_status: 403, result: message })];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toEqual({
      detail: 'access_disabled',
      scope: 'account',
      resets_at: null,
      message
    });
  });

  test('leaves an unrelated structured 403 unclassified', () => {
    const raw = [
      resultEvent({ api_error_status: 403, result: 'Permission denied' })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toBeNull();
  });

  test('keeps a structured provider error ahead of disabled-access text', () => {
    const raw = [
      resultEvent({
        api_error_status: 503,
        result:
          'Your organization has disabled Claude subscription access for Claude Code'
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toMatchObject({ detail: 'http_503', scope: 'provider' });
  });

  test.each([
    'Failed to authenticate: OAuth session expired and could not be refreshed',
    'invalid_grant',
    '401 Unauthorized: Missing bearer'
  ])('holds credential failures on the account: %s', (message) => {
    const raw = [resultEvent({ result: message })];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toEqual({
      detail: 'credential',
      scope: 'account',
      resets_at: null,
      message
    });
  });

  test('classifies the observed 529 result as overloaded', () => {
    const raw = [
      resultEvent({
        result:
          'API Error: 529 Overloaded. This is a server-side issue, usually temporary.'
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toEqual({
      detail: 'overloaded_529',
      message:
        'API Error: 529 Overloaded. This is a server-side issue, usually temporary.',
      scope: 'provider',
      resets_at: null
    });
  });

  test('maps a structured 503 status to http_503', () => {
    const raw = [
      resultEvent({ api_error_status: 503, result: 'Service unavailable' })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result?.detail).toBe('http_503');
  });

  test('maps a legacy 500 line to http_500', () => {
    const raw = [resultEvent({ result: 'API Error: 500 Internal error' })];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result?.detail).toBe('http_500');
  });

  test('lets a structured status override conflicting result text', () => {
    const raw = [
      resultEvent({
        api_error_status: 500,
        result: 'API Error: 529 Overloaded'
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result?.detail).toBe('http_500');
  });

  test('classifies the observed account limit result', () => {
    const finished_at = Date.parse('2026-09-01T05:39:00Z');
    const raw = [
      resultEvent({
        terminal_reason: 'api_error',
        api_error_status: 429,
        result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
      })
    ];

    const result = classifyProviderOutage({
      raw,
      stderr_tail: null,
      finished_at
    });

    expect(result).toEqual({
      detail: 'usage_limit',
      message: "You've hit your session limit · resets 6pm (Asia/Seoul)",
      scope: 'account',
      resets_at: Date.parse('2026-09-01T09:00:00Z')
    });
  });

  test('moves a passed reset time to the next day', () => {
    const finished_at = Date.parse('2026-09-01T09:01:00Z');
    const raw = [
      resultEvent({
        api_error_status: 429,
        result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
      })
    ];

    const result = classifyProviderOutage({
      raw,
      stderr_tail: null,
      finished_at
    });

    expect(result?.resets_at).toBe(Date.parse('2026-09-02T09:00:00Z'));
  });

  test('classifies a legacy 429 limit result as account usage', () => {
    const raw = [
      resultEvent({
        result: "API Error: 429 You've hit your weekly limit"
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect({ detail: result?.detail, scope: result?.scope }).toEqual({
      detail: 'usage_limit',
      scope: 'account'
    });
  });

  test('classifies a credit-exhausted 429 as account usage', () => {
    const raw = [
      resultEvent({
        terminal_reason: 'api_error',
        api_error_status: 429,
        result:
          'Fable 5.1 requires usage credits. Switch to another model, or manage usage credits in Console.'
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect({ detail: result?.detail, scope: result?.scope }).toEqual({
      detail: 'usage_limit',
      scope: 'account'
    });
  });

  test('classifies a legacy credit-exhausted 429 line as account usage', () => {
    const raw = [
      resultEvent({
        result: 'API Error: 429 Fable 5.1 requires usage credits.'
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect({ detail: result?.detail, scope: result?.scope }).toEqual({
      detail: 'usage_limit',
      scope: 'account'
    });
  });

  test('classifies a general structured 429 as rate limited', () => {
    const raw = [
      resultEvent({
        api_error_status: 429,
        result: 'Too many requests; retry later'
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result?.detail).toBe('rate_limited_429');
  });

  test('classifies a 429 after a rejected account window as account usage', () => {
    const message =
      "You've reached your Fable limit. Switch to another model, or manage usage credits at claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";
    const raw = [
      rateLimitEvent({
        status: 'rejected',
        resetsAt: 1790679600,
        rateLimitType: 'seven_day_overage_included'
      }),
      resultEvent({
        terminal_reason: 'api_error',
        api_error_status: 429,
        result: message
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toEqual({
      detail: 'usage_limit',
      message,
      scope: 'account',
      resets_at: 1790679600000
    });
  });

  test('keeps a 429 after an allowed account window rate limited', () => {
    const raw = [
      rateLimitEvent({ status: 'allowed', resetsAt: 1790679600 }),
      resultEvent({
        api_error_status: 429,
        result: 'Too many requests; retry later'
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result?.detail).toBe('rate_limited_429');
  });

  test('ignores a rejected account window from an earlier turn', () => {
    const raw = [
      rateLimitEvent({ status: 'rejected', resetsAt: 1790679600 }),
      resultEvent({ is_error: false, result: 'done' }),
      resultEvent({
        api_error_status: 429,
        result: 'Too many requests; retry later'
      })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result?.detail).toBe('rate_limited_429');
  });

  test('keeps a rejected account window off a non-429 status', () => {
    const raw = [
      rateLimitEvent({ status: 'rejected', resetsAt: 1790679600 }),
      resultEvent({ api_error_status: 529, result: 'Overloaded' })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result?.detail).toBe('overloaded_529');
  });

  test('ignores assistant text that only quotes a session limit', () => {
    const raw = [
      {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'The log says session limit.' }]
        }
      }
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toBeNull();
  });

  test('ignores an intermediate error result', () => {
    const raw = [
      resultEvent({ result: 'API Error: 529 Overloaded' }),
      resultEvent({ is_error: false, result: 'Recovered' })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toBeNull();
  });

  test('ignores outage text in a successful final result', () => {
    const raw = [
      resultEvent({ is_error: false, result: 'API Error: 529 Overloaded' })
    ];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toBeNull();
  });

  test('caps the matched source line at 512 characters', () => {
    const raw = [resultEvent({ result: `API Error: 529 ${'x'.repeat(600)}` })];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result?.message).toHaveLength(512);
  });
});

describe('runner/provider-outage recovery wait classification', () => {
  test.each([null, 'leaf-1'])(
    'retains a rejected window after allowed events and a normal result (parent %s)',
    (parent_tool_use_id) => {
      const raw = [
        {
          ...rateLimitEvent({ status: 'rejected', resetsAt: 1790874000 }),
          parent_tool_use_id
        },
        resultEvent({ result: 'API Error: 429' }),
        rateLimitEvent({ status: 'allowed', resetsAt: 1790877600 }),
        resultEvent({ is_error: false, result: '대기 · recovery:provider' })
      ];

      const result = classifyProviderRecoveryOutage({ raw });

      expect(result).toMatchObject({
        detail: 'usage_limit',
        scope: 'account',
        resets_at: 1790874000000
      });
    }
  );

  test('uses the last rejected window across result boundaries', () => {
    const raw = [
      rateLimitEvent({ status: 'rejected', resetsAt: 1790874000 }),
      resultEvent({ is_error: false }),
      rateLimitEvent({ status: 'rejected', resetsAt: 1790877600 }),
      rateLimitEvent({ status: 'allowed' })
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result?.resets_at).toBe(1790877600000);
  });

  test.each([undefined, null, '1790874000', 0, -1, NaN, Infinity])(
    'keeps a rejected window without a valid reset time (%s)',
    (resetsAt) => {
      const raw = [rateLimitEvent({ status: 'rejected', resetsAt })];

      const result = classifyProviderRecoveryOutage({ raw });

      expect(result).toMatchObject({ detail: 'usage_limit', resets_at: null });
    }
  );

  test('ignores quoted rejections and events without rejected status', () => {
    const raw = [
      null,
      { type: 'rate_limit_event' },
      rateLimitEvent({ status: 'allowed' }),
      rateLimitEvent({ status: 'allowed_warning' }),
      { type: 'assistant', rate_limit_info: { status: 'rejected' } },
      resultEvent({
        is_error: false,
        result: JSON.stringify(rateLimitEvent({ status: 'rejected' }))
      })
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result).toBeNull();
  });
});

/**
 * Build one subagent `user` event whose Bash tool_result carries `content`.
 *
 * @param {unknown} content
 * @returns {Record<string, unknown>}
 */
function toolResultEvent(content) {
  return {
    type: 'user',
    parent_tool_use_id: 'toolu_leaf',
    message: {
      role: 'user',
      content: [
        {
          tool_use_id: 'toolu_wait',
          type: 'tool_result',
          content,
          is_error: false
        }
      ]
    }
  };
}

/**
 * The outer-lifecycle `wait` envelope around one bridge manifest.
 *
 * @param {Record<string, unknown>|null} bridge_result
 * @returns {string}
 */
function bridgeEnvelope(bridge_result) {
  return JSON.stringify({
    bridge_result,
    launch_id: 'ui-refs-implementation-review-2',
    live: bridge_result === null,
    outer_transport: 'codex_runner_outer',
    state: bridge_result === null ? 'running' : 'result_ready',
    terminal: bridge_result !== null
  });
}

/**
 * One bridge manifest that ended on the Codex workspace credit limit.
 *
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, unknown>}
 */
function usageLimitManifest(overrides = {}) {
  return {
    transport: 'codex_runner_bridge',
    error_code: 'usage_limit',
    limit_kind: 'workspace_credits',
    account_number: 2,
    requested_model: 'gpt-6-astra',
    diagnostics:
      'Error: codex turn failed: Your workspace is out of credits.\ncompanion: /x/codex-task-client.mjs',
    ...overrides
  };
}

describe('runner/provider-outage codex leaf limit evidence (UI-gggh)', () => {
  test.each([
    ['claude', 'ui-refs-implementation-review-2', true],
    ['codex', 'ui-refs-implementation-review-2', true],
    ['claude', 'different-launch', false],
    ['codex', 'different-launch', false]
  ])('matches a Codex bridge limit for %s at %s', (runner, launch, matches) => {
    const output = bridgeEnvelope(usageLimitManifest());
    const raw =
      runner === 'codex'
        ? [
            {
              type: 'item.completed',
              item: {
                type: 'command_execution',
                id: 'wait',
                aggregated_output: output
              }
            }
          ]
        : [toolResultEvent(output)];

    const outage = leafQuestionOutage(raw, runner, launch);

    expect(outage?.leaf ?? null).toEqual(
      matches
        ? {
            runner: 'codex',
            account_number: 2,
            limit_kind: 'workspace_credits',
            requested_model: 'gpt-6-astra'
          }
        : null
    );
  });

  test('reads a bridge usage_limit manifest as codex leaf evidence', () => {
    const raw = [
      rateLimitEvent({ status: 'allowed' }),
      toolResultEvent(bridgeEnvelope(usageLimitManifest())),
      resultEvent({ is_error: false, result: '대기 · recovery:provider' })
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result).toEqual({
      detail: 'usage_limit',
      scope: 'account',
      message:
        'codex_runner_bridge usage_limit: Error: codex turn failed: Your workspace is out of credits.',
      resets_at: null,
      leaf: {
        runner: 'codex',
        account_number: 2,
        limit_kind: 'workspace_credits',
        requested_model: 'gpt-6-astra'
      }
    });
  });

  test('reads a manifest carried in tool_result text blocks', () => {
    const envelope = bridgeEnvelope(usageLimitManifest());
    const raw = [
      toolResultEvent([
        { type: 'text', text: envelope.slice(0, 40) },
        { type: 'text', text: envelope.slice(40) }
      ])
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result?.leaf?.runner === 'codex' && result.leaf.account_number).toBe(
      2
    );
  });

  test('keeps invalid manifest identity fields null', () => {
    const raw = [
      toolResultEvent(
        bridgeEnvelope(
          usageLimitManifest({ account_number: 0, requested_model: '' })
        )
      )
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result?.leaf).toMatchObject({
      account_number: null,
      requested_model: null
    });
  });

  test.each([
    ['a live poll', bridgeEnvelope(null)],
    [
      'a success manifest',
      bridgeEnvelope(usageLimitManifest({ error_code: null }))
    ],
    [
      'another transport',
      bridgeEnvelope(usageLimitManifest({ transport: 'codex_runner_outer' }))
    ],
    [
      'hand-back prose quoting the token',
      `[Subagent hand-back] 리뷰어 계정이 usage_limit으로 끝났다: ${bridgeEnvelope(usageLimitManifest())}`
    ],
    ['a JSON array', JSON.stringify([{ bridge_result: usageLimitManifest() }])]
  ])('ignores %s', (_label, content) => {
    const raw = [
      toolResultEvent(content),
      resultEvent({ is_error: false, result: '대기 · recovery:provider' })
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result).toBeNull();
  });

  test('ignores a manifest outside a tool_result', () => {
    const raw = [
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: bridgeEnvelope(usageLimitManifest()) }
          ]
        }
      }
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result).toBeNull();
  });

  test('lets a later bridge manifest win over an earlier rejected window', () => {
    const raw = [
      rateLimitEvent({ status: 'rejected', resetsAt: 1790874000 }),
      toolResultEvent(bridgeEnvelope(usageLimitManifest()))
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result?.leaf?.runner).toBe('codex');
  });

  test('binds a terminal Claude runner result to its own depleted account', () => {
    const manifest = {
      transport: 'claude_runner',
      launch_id: 'impl-1',
      process_started: true,
      account_number: 2,
      requested_model: 'opus',
      error_code: 'usage_limit'
    };
    const raw = [
      toolResultEvent(
        JSON.stringify({
          outer_transport: 'claude_runner_outer',
          launch_id: 'impl-1',
          state: 'result_ready',
          terminal: true,
          bridge_result: manifest
        })
      )
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result?.leaf).toMatchObject({
      runner: 'claude',
      account_number: 2,
      requested_model: 'opus'
    });
  });

  test('lets a later rejected window win over an earlier bridge manifest', () => {
    const raw = [
      toolResultEvent(bridgeEnvelope(usageLimitManifest())),
      rateLimitEvent({ status: 'rejected', resetsAt: 1790874000 })
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result).toEqual({
      detail: 'usage_limit',
      scope: 'account',
      message: 'rate_limit_event: account usage limit rejected',
      resets_at: 1790874000000
    });
  });

  test('skips a later live poll to reach the final manifest', () => {
    const raw = [
      toolResultEvent(bridgeEnvelope(usageLimitManifest())),
      toolResultEvent(bridgeEnvelope(null))
    ];

    const result = classifyProviderRecoveryOutage({ raw });

    expect(result?.leaf?.limit_kind).toBe('workspace_credits');
  });
});

describe('runner/provider-outage stderr classification', () => {
  test.each([
    "Error: Account-4 (held@example.com)'s session login is not valid — run `cswap session login 4`.",
    "Error: Account-4 (held@example.com)'s session login has not finished — run `cswap session login 4` or `cswap session logout 4`.",
    'Error: Session profile for Account-4 (held@example.com) failed validation. Log in with that account.'
  ])('classifies a stderr-only cswap credential failure: %s', (message) => {
    const stderr_tail = `starting session\n${message}\n`;

    const result = classifyProviderOutage({ raw: [], stderr_tail });

    expect(result).toEqual({
      detail: 'credential',
      scope: 'account',
      message,
      resets_at: null
    });
  });

  test('leaves an unverifiable cswap profile on the environment failure path', () => {
    const stderr_tail =
      'Error: Session profile for Account-4 (held@example.com) could not be verified: `claude auth status` did not run. The profile is left in place — check that `claude` is on PATH, then retry.';

    const result = classifyProviderOutage({ raw: [], stderr_tail });

    expect(result).toBeNull();
  });

  test('classifies a stderr-only 529 line as overloaded', () => {
    const stderr_tail = 'retrying\nAPI Error: 529';

    const result = classifyProviderOutage({ raw: [], stderr_tail });

    expect(result?.detail).toBe('overloaded_529');
  });

  test('classifies a stderr-only 502 line as http_502', () => {
    const stderr_tail = 'API Error: 502 Bad gateway';

    const result = classifyProviderOutage({ raw: [], stderr_tail });

    expect(result?.detail).toBe('http_502');
  });

  test('classifies a stderr-only 429 line as rate limited', () => {
    const stderr_tail = 'API Error: 429 Too many requests';

    const result = classifyProviderOutage({ raw: [], stderr_tail });

    expect(result?.detail).toBe('rate_limited_429');
  });

  test('ignores a stderr-only usage limit sentence', () => {
    const stderr_tail = "You've hit your session limit · resets 6pm";

    const result = classifyProviderOutage({ raw: [], stderr_tail });

    expect(result).toBeNull();
  });

  test('recognizes a native rejection when Claude exits before producing a result', () => {
    const raw = [rateLimitEvent({ status: 'rejected', resetsAt: 1790877600 })];

    const result = classifyProviderOutage({ raw, stderr_tail: null });

    expect(result).toMatchObject({
      detail: 'usage_limit',
      resets_at: 1790877600000
    });
  });

  test('does not fall back to stderr after a final result', () => {
    const raw = [resultEvent({ result: 'permission denied' })];

    const result = classifyProviderOutage({
      raw,
      stderr_tail: 'API Error: 529'
    });

    expect(result).toBeNull();
  });
});

describe('runner/provider-outage reset extraction', () => {
  test('parses the approved month and day form', () => {
    const finished_at = Date.parse('2026-09-03T08:00:00Z');
    const raw = [
      resultEvent({
        api_error_status: 429,
        result: "You've hit your session limit · resets Sep 3, 6pm (Asia/Seoul)"
      })
    ];

    const result = classifyProviderOutage({
      raw,
      stderr_tail: null,
      finished_at
    });

    expect(result?.resets_at).toBe(Date.parse('2026-09-03T09:00:00Z'));
  });

  test('prefers the rejected window reset over the result text', () => {
    const finished_at = Date.parse('2026-09-01T05:39:00Z');
    const raw = [
      rateLimitEvent({ status: 'rejected', resetsAt: 1788944400 }),
      resultEvent({
        api_error_status: 429,
        result: "You've hit your session limit · resets 7pm (Asia/Seoul)"
      })
    ];

    const result = classifyProviderOutage({
      raw,
      stderr_tail: null,
      finished_at
    });

    expect(result?.resets_at).toBe(1788944400000);
  });

  test('returns a null reset when result parsing fails', () => {
    const finished_at = Date.parse('2026-09-03T08:00:00Z');
    const raw = [
      resultEvent({
        api_error_status: 429,
        result: "You've hit your session limit · resets tomorrow evening"
      })
    ];

    const result = classifyProviderOutage({
      raw,
      stderr_tail: null,
      finished_at
    });

    expect(result?.resets_at).toBeNull();
  });

  test('falls back to the highest-percentage injected account window', () => {
    const finished_at = Date.parse('2026-09-03T08:00:00Z');
    const raw = [
      resultEvent({
        api_error_status: 429,
        result: "You've hit your session limit · resets tomorrow evening"
      })
    ];
    const account_row = {
      status: 'ok',
      windows: [
        { pct: 40, resetsAt: '2026-09-03T10:00:00Z' },
        { pct: 90, resetsAt: '2026-09-04T11:00:00Z' }
      ]
    };

    const result = classifyProviderOutage({
      raw,
      stderr_tail: null,
      finished_at,
      account_row
    });

    expect(result?.resets_at).toBe(Date.parse('2026-09-04T11:00:00Z'));
  });
});

test.each(['attachment', 'compacted'])(
  'attributes the recorded agy task notification (%s)',
  (fixture) => {
    const raw = readFileSync(
      new URL(
        '../__fixtures__/claude-leaf-limit-' + fixture + '.jsonl',
        import.meta.url
      ),
      'utf8'
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    const outage = classifyProviderRecoveryOutage({ raw });

    expect(outage?.leaf).toMatchObject({
      runner: 'agy',
      account_key:
        '9a88bddc3086f55377d3eac77d1a8a2aeab59ec1426d064a013aca41a66ae057'
    });
  }
);

test('attributes an implementation limit with an account key', () => {
  const [call, result] = agyReview({ mode: 'implement' });
  const launch = call.message.content[0].input;
  launch.prompt = launch.prompt.replace('--mode review', '--mode implement');

  const outage = classifyProviderRecoveryOutage({ raw: [call, result] });

  expect(outage?.leaf).toMatchObject({
    runner: 'agy',
    account_key: AGY_ACCOUNT,
    request: { mode: 'implement' }
  });
});

test('invalidates repeated limit deliveries when the same call later succeeds', () => {
  const [call, limit] = agyReview();
  const [, success] = agyReview({ error_code: null });

  const outage = classifyProviderRecoveryOutage({
    raw: [call, limit, limit, success]
  });

  expect(outage).toBeNull();
});

test.each(['json', 'repr', 'truncated', 'unpaired run'])(
  'requires a complete status envelope paired with its run (%s)',
  (shape) => {
    const [call, live] = agyReview(
      {},
      {
        launch_id: 'bead-impl-review-1',
        run_id: 'run-1',
        terminal: false,
        live: true,
        bridge_result: null
      }
    );
    const [, result] = agyReview(
      {},
      {
        launch_id: 'bead-impl-review-1',
        run_id: shape === 'unpaired run' ? 'run-2' : 'run-1'
      }
    );
    const item = result.message.content[0];
    item.tool_use_id = 'status';
    if (shape === 'repr') {
      item.content = item.content.replaceAll('"', "'");
    } else if (shape === 'truncated') {
      item.content = 'EXITED ' + item.content.slice(0, -1);
    }
    const status = {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'Bash',
            id: 'status',
            input: {
              command: 'python3 /tools/outer_lifecycle.py status --run-id run-1'
            }
          }
        ]
      }
    };

    const outage = classifyProviderRecoveryOutage({
      raw: [call, live, status, result]
    });

    if (shape === 'json') {
      expect(outage?.leaf).toMatchObject({
        runner: 'agy',
        account_key: AGY_ACCOUNT
      });
    } else {
      expect(outage).toBeNull();
    }
  }
);
