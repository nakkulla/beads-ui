import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_PROBLEM_CRITERIA,
  PROBLEM_KEYS,
  normalizeProblemCriteria
} from '../../app/utils/compare-problem-criteria.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createExecPresetStore } from '../exec-preset-store.js';
import { createBeadTimeline } from './bead-timeline.js';
import { codexRolloutDateDirs } from './codex-effort-observer.js';
import {
  compareTranscriptStats,
  createCompareSources
} from './compare-direct-sessions.js';
import {
  buildCompareModel,
  collectCompareWorkspaces,
  compareIssueIndex,
  compareSnapshot,
  compareVerifyReceipts,
  executedOf,
  implActorOf,
  isRetryAttempt,
  medianOf,
  normalizeCompareFilters,
  passCaret,
  prepareCompareSnapshot,
  retryKindOf
} from './compare-projection.js';
import { createExecPresetCoordinator } from './exec-preset-coordinator.js';
import { TERMINAL_ATTEMPT_STATUSES, createQueueStore } from './queue-store.js';
import { resolveCatalog } from './runner-catalog.js';
import * as worker_runtime from './runtime.js';
import { createWorkerSessionObservationStore } from './session-observation.js';

const SHA = 'a'.repeat(40);

test.each([true, false])(
  'retained role facts ignore an unrecorded strength beside an observed actor (direct=%s)',
  (direct) => {
    const model = 'claude-opus-5';
    const actors = [null, 'high', 'high', ' '].map((effort) => ({
      model,
      effort,
      proof: 'edit',
      delegated: !direct
    }));
    const attempt = makeAttempt({
      receipt_check: null,
      model_observations: [
        { provider: 'claude', turn_id: 'one', model, source: 'response' }
      ],
      implementation: { executors: actors, efforts: ['high'] }
    });

    const result = buildCompareModel({
      workspaces: [makeWorkspace({ attempts: [attempt] })]
    });

    expect(result.tasks[0].attribution.effort_pair).toBe(
      direct ? '직접 구현 · high' : 'high → high'
    );
  }
);
describe('retained role facts', () => {
  const response = {
    provider: 'claude',
    turn_id: 'one',
    model: 'claude-opus-5',
    source: 'response'
  };
  test.each([
    ['source_missing', 'insufficient_change', true],
    ['read_failure', 'conflict', false],
    ['source_missing', 'link_missing', false],
    ['read_failure', 'insufficient_change', false]
  ])(
    'keeps the settled classification after %s for %s',
    async (failure, reason, verified) => {
      const attempt = makeAttempt({
        session_id: 'missing-source',
        receipt_check: null,
        observation_checked: true,
        model_observations: [response],
        role_evidence: {
          version: 1,
          implementation: {
            executors: [],
            reason,
            non_implementation: verified
          }
        }
      });
      const workspaces = [makeWorkspace({ attempts: [attempt] })];

      const snapshot = await prepareCompareSnapshot(
        {},
        {
          workspaces,
          observations: createWorkerSessionObservationStore(),
          direct: {
            locate: async () => {
              if (failure === 'read_failure') {
                throw new Error('read failure');
              }
              return null;
            }
          },
          presets: [],
          catalog: null
        }
      );

      const attribution = {
        status: verified ? 'verification_only' : 'unconfirmed',
        reason: verified ? null : reason
      };
      expect(snapshot.tasks[0]).toMatchObject({
        attribution,
        sessions: [{ attribution }]
      });
    }
  );

  test('keeps verification across an empty reread while accepting a later edit', () => {
    const attempt = makeAttempt({
      receipt_check: null,
      model_observations: [response],
      role_evidence: {
        version: 1,
        implementation: { executors: [], non_implementation: true }
      }
    });
    const attempts = [
      { ...attempt, implementation: { executors: [] } },
      {
        ...attempt,
        bead_id: 'UI-2',
        attempt_id: 'other',
        implementation: {
          executors: [
            { model: response.model, proof: 'edit', delegated: false }
          ]
        }
      }
    ];

    const tasks = buildCompareModel({
      workspaces: [makeWorkspace({ attempts })]
    }).tasks;

    expect(tasks.map((task) => task.attribution.status)).toEqual([
      'verification_only',
      'confirmed'
    ]);
  });

  test('counts only unique known strengths in live and retained evidence', () => {
    const attempts = [
      [null, 'high', 'high', ' '],
      [null, '', null],
      ['high', 'medium']
    ].map((efforts, index) =>
      makeAttempt({
        bead_id: 'UI-' + index,
        attempt_id: 'attempt-' + index,
        model_observations: [response],
        role_evidence: { implementation: { efforts } },
        implementation: { efforts: index === 1 ? ['medium'] : [] },
        usage_legs: [
          {
            role: 'implementation',
            model: 'claude-sonnet-5',
            provider: 'claude',
            effort: 'low'
          }
        ]
      })
    );

    const snapshot = buildCompareModel({
      workspaces: [makeWorkspace({ attempts })]
    });

    expect(snapshot.tasks.map((task) => task.attribution.effort_pair)).toEqual([
      'high → low',
      'medium → low',
      '여러 강도 → low'
    ]);
  });

  test('stores one recorded strength after a previously unrecorded interval is supplemented', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-strength-'));
    try {
      const { directEvidenceStore } =
        await import('./compare-evidence-store.js');
      const store = directEvidenceStore(dir);
      await store.activate(1000);
      const attempt = makeAttempt({
        session_id: 'same',
        direct_sha: SHA,
        attempt_id: 'direct-test'
      });
      await store.save({ ...attempt, implementation: { efforts: [null, ''] } });

      await store.save({
        ...attempt,
        implementation: { efforts: [null, 'high', 'high', ' '] }
      });
      const records = await store.read(attempt.bead_id);

      expect(records[0].implementation.efforts).toEqual(['high']);
    } finally {
      removeTempDir(dir);
    }
  });

  test('extracts one known effort from turns with blank or missing strength', async () => {
    const root_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-turns-'));
    try {
      const file = path.join(root_dir, 'turns.jsonl');
      const attempt = makeAttempt({ session_id: 'local', receipt_check: null });
      const rows = [undefined, 'high', 'high', ' '].map((effort, i) =>
        JSON.stringify({
          type: 'assistant',
          sessionId: 'local',
          cwd: root_dir,
          timestamp: new Date(2000 + i).toISOString(),
          effort,
          message: {
            id: 'turn-' + i,
            model: response.model,
            content: [{ type: 'tool_use', name: 'Read', id: 'call-' + i }]
          }
        })
      );
      fs.writeFileSync(file, rows.join('\n'));

      const result = await createCompareSources({
        locate: async () => file
      }).implementation(attempt, { root_dir, attempts: [attempt] }, root_dir);

      expect(result).toMatchObject({ efforts: ['high'] });
    } finally {
      removeTempDir(root_dir);
    }
  });
});
describe('role evidence repair sources', () => {
  test.each(['verified', 'shared', 'failed', 'quoted', 'different'])(
    'binds a structured Bash change only to the successful writing call (%s)',
    async (kind) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-bash-'));
      try {
        const file = path.join(dir, 'source.jsonl');
        const filePath = path.join(dir, 'src', 'owned.js');
        const command =
          "python3 - <<'PY'\nfrom pathlib import Path\np = Path('src/owned.js')\np.write_text('ok')\nPY";
        const rows = [
          {
            type: 'assistant',
            message: {
              id: 'm',
              model: 'claude-opus-5',
              content: [
                {
                  type: 'tool_use',
                  name: 'Bash',
                  id: 'command',
                  input: {
                    command:
                      kind === 'quoted'
                        ? 'echo ' + JSON.stringify(command)
                        : command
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
                  tool_use_id: 'command',
                  is_error: kind === 'failed'
                }
              ]
            },
            toolUseResult: {
              stdout: '',
              stderr: '',
              interrupted: false,
              bashEditDiff: {
                files: [
                  {
                    filePath,
                    hunks: [
                      {
                        oldStart: 1,
                        oldLines: 1,
                        newStart: 1,
                        newLines: 1,
                        lines: ['-old', '+ok']
                      }
                    ]
                  }
                ],
                changedFiles: kind === 'different' ? [] : [filePath],
                shared: kind === 'shared',
                moreFiles: 0
              }
            }
          }
        ];
        fs.writeFileSync(
          file,
          rows
            .map((row, i) =>
              JSON.stringify({
                ...row,
                timestamp: new Date(1500 + i).toISOString(),
                sessionId: 'owned',
                cwd: dir
              })
            )
            .join('\n')
        );
        const attempt = makeAttempt({
          session_id: 'owned',
          receipt_check: null,
          model_observations: [
            {
              provider: 'claude',
              source: 'response',
              turn_id: 'm',
              model: 'claude-opus-5'
            }
          ]
        });

        const model = await prepareCompareSnapshot(
          {},
          {
            workspaces: [makeWorkspace({ root_dir: dir, attempts: [attempt] })],
            direct: { locate: async () => file },
            observations: createWorkerSessionObservationStore(),
            catalog: null,
            presets: []
          }
        );

        expect(model.tasks[0].attribution.sources).toEqual(
          kind === 'verified' ? ['command'] : []
        );
      } finally {
        removeTempDir(dir);
      }
    }
  );

  test.each(['local', 'split', 'unrelated', 'ambiguous'])(
    'binds a completed Codex command and its commit within the right scope (%s)',
    async (kind) => {
      const { evidenceKey } = await import('./compare-evidence-store.js');
      const child = {
        thread_id: 'child',
        parent_thread_id: kind === 'unrelated' ? 'another' : 'parent',
        model: 'gpt-6.3-astra',
        effort: 'high',
        status: 'done',
        agent_path: '/root/worker'
      };
      const target = evidenceKey('file');
      const origin = makeAttempt({
        runner: 'codex',
        session_id: 'parent',
        status: 'waiting',
        attempt_id: 'prior',
        finished_at: 4000,
        receipt_check: null,
        codex_children:
          kind === 'ambiguous'
            ? [child, { ...child, thread_id: 'sibling' }]
            : [child],
        implementation: {
          commands: [
            {
              execution: evidenceKey('child'),
              at: 2000,
              model: child.model,
              effort: child.effort,
              targets: [target]
            }
          ],
          changes: [{ at: 2500, paths: [target] }],
          commits: [{ at: 3000, commit: evidenceKey(SHA), paths: [target] }]
        }
      });
      const final = makeAttempt({
        runner: 'codex',
        session_id: 'parent',
        started_at: 5000,
        resumed_from: 'prior',
        head_oid: SHA,
        receipt_check:
          kind === 'split'
            ? {
                ok: true,
                checks: {
                  exec_receipt: {
                    kind: 'delegated',
                    actor: child.model,
                    effort: 'high',
                    sha: SHA
                  }
                }
              }
            : null
      });
      const issues = {
        'UI-1': makeIssue({
          exec_receipt: 'delegated:' + child.model + ':high@' + SHA
        })
      };

      const model = buildCompareModel({
        workspaces: [
          makeWorkspace({
            attempts: kind === 'local' ? [origin] : [origin, final],
            issues
          })
        ]
      });

      expect(model.tasks[0].attribution.status).toBe(
        ['split', 'local'].includes(kind) ? 'confirmed' : 'unconfirmed'
      );
      expect(model.tasks[0].attribution.scope).toBe('session');
      expect(model.tasks[0].sessions[0].attribution.status).toBe(
        kind === 'local' ? 'confirmed' : 'unconfirmed'
      );
    }
  );
});
test('role evidence repair keeps tied valid pairs out of best marks while counting mixed incomplete roles once', () => {
  const attempts = [
    'claude-sonnet-5',
    'claude-haiku-5',
    'claude-fable-5'
  ].flatMap((model, index) =>
    Array.from({ length: 5 }, (_, n) =>
      makeAttempt({
        attempt_id: 'a' + index + n,
        bead_id: 'UI-' + index + n,
        finished_at: index === 2 ? 3000 : 7000,
        model_observations: [
          {
            provider: 'claude',
            source: 'response',
            turn_id: 'm',
            model: 'claude-opus-5'
          }
        ],
        usage_legs: [{ provider: 'claude', role: 'implementation', model }],
        ...(index === 2
          ? {
              receipt_check: {
                ok: true,
                checks: {
                  units: [
                    {
                      unit: 'missing',
                      malformed: true,
                      kind: 'delegated',
                      actor: model,
                      sha: SHA,
                      effort: 'high'
                    }
                  ]
                }
              }
            }
          : {})
      })
    )
  );

  const model = buildCompareModel({
    workspaces: [makeWorkspace({ attempts })]
  });

  expect(model.summary).toMatchObject({ n: 15, session_count: 15 });
  expect(model.pairs).toHaveLength(2);
  expect(model.pairs.flatMap((item) => item.best)).not.toContain('duration');
  expect(
    model.tasks.find((task) => task.bead_id === 'UI-20')?.attribution
  ).toMatchObject({
    comparable: false,
    reason: 'conflict',
    implementers: ['fable'],
    sources: ['observation']
  });
});
describe('role evidence repair', () => {
  test('keeps independent receipt, observed edit and review details without promoting requested effort', () => {
    const attempt = makeAttempt({
      receipt_check: { ok: true, checks: { exec_receipt: 'main:bead@' + SHA } },
      effort: 'xhigh',
      usage_legs: [
        {
          provider: 'claude',
          role: 'review-consult',
          receipt_id: 'impl-review:1',
          model: 'claude-sonnet-5',
          effort: 'medium'
        }
      ],
      model_observations: [
        {
          provider: 'claude',
          model: 'claude-opus-5',
          turn_id: 'one',
          source: 'response'
        }
      ],
      implementation: {
        executors: [
          {
            model: 'claude-opus-5',
            proof: 'edit',
            delegated: false,
            effort: null
          }
        ]
      }
    });

    const model = buildCompareModel({
      workspaces: [makeWorkspace({ attempts: [attempt] })]
    });

    expect(model.tasks[0].attribution).toMatchObject({
      sources: expect.arrayContaining(['receipt', 'edit']),
      reviewers: [
        {
          versions: ['claude-sonnet-5'],
          effort: 'medium',
          source: 'observation'
        }
      ]
    });
    expect(model.pairs[0].effort_groups[0].name).not.toContain('xhigh');
  });

  test.each(['fork', 'overlap', 'account', 'duplicate'])(
    'respects a paused boundary with %s',
    (kind) => {
      const prior = makeAttempt({
        attempt_id: 'prior',
        runner: 'agy',
        agy_slot_key: 'owner',
        status: 'paused',
        session_id: 'first',
        finished_at: 3000,
        usage_legs: [
          {
            provider: 'agy',
            role: 'implementation',
            model: 'gemini-3',
            effort: 'medium'
          }
        ]
      });
      const last = makeAttempt({
        runner: 'agy',
        agy_slot_key: kind === 'account' ? 'wrong' : 'owner',
        session_id: kind === 'fork' ? 'second' : 'first',
        started_at: 4000,
        ...(kind === 'fork'
          ? {
              forked_from_session_id: 'first',
              retry: { origin_attempt_id: 'prior', attempts: 1 }
            }
          : { resumed_from: 'prior' }),
        model_observations: [
          {
            provider: 'agy',
            turn_id: 't',
            model: 'gemini-3',
            source: 'response'
          }
        ]
      });
      const attempts = [prior, last];
      if (kind === 'overlap' || kind === 'duplicate') {
        attempts.push({
          ...last,
          attempt_id: 'other',
          status: 'paused',
          started_at: kind === 'overlap' ? 2500 : 3500,
          finished_at: 4500
        });
      }

      const model = buildCompareModel({
        workspaces: [makeWorkspace({ attempts })]
      });

      expect(model.tasks[0]).toMatchObject({
        session_count: 1,
        duration_ms: 57000,
        attribution: { status: kind === 'fork' ? 'confirmed' : 'unconfirmed' }
      });
    }
  );

  test.each(['status', 'unmatched', 'no_exit', 'agy'])(
    'does not infer verification or editing from %s',
    async (kind) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-readonly-'));
      try {
        const file = path.join(dir, 'source.jsonl');
        const provider = kind === 'agy' ? 'agy' : 'claude';
        const rows =
          kind === 'agy'
            ? [
                {
                  type: 'PLANNER_RESPONSE',
                  step_index: 1,
                  status: 'DONE',
                  source: 'MODEL',
                  model: 'gemini-3',
                  tool_calls: [
                    {
                      name: 'edit_file',
                      args: { Path: 'f', Target: 'a', Replacement: 'b' }
                    }
                  ]
                },
                {
                  type: 'GENERIC',
                  status: 'DONE',
                  content: { filePath: 'f', changed: true }
                }
              ]
            : [
                {
                  type: 'assistant',
                  message: {
                    id: 'm',
                    model: 'claude-opus-5',
                    content: [
                      {
                        type: 'tool_use',
                        name: 'Bash',
                        id: 'cmd',
                        input: {
                          command:
                            kind === 'status'
                              ? 'git status --short'
                              : 'npm run lint'
                        }
                      },
                      ...(kind === 'unmatched'
                        ? [
                            {
                              type: 'tool_use',
                              name: 'Edit',
                              id: 'pending',
                              input: { file_path: 'f' }
                            }
                          ]
                        : [])
                    ]
                  }
                },
                {
                  type: 'user',
                  message: {
                    content: [{ type: 'tool_result', tool_use_id: 'cmd' }]
                  },
                  toolUseResult: {
                    interrupted: false,
                    stdout: '',
                    ...(kind !== 'no_exit' ? { exitCode: 0 } : {})
                  }
                }
              ];
        fs.writeFileSync(
          file,
          rows
            .map((row, i) =>
              JSON.stringify({
                ...row,
                timestamp: new Date(1500 + i).toISOString(),
                sessionId: 'owned',
                conversation_id: 'owned',
                cwd: dir
              })
            )
            .join('\n')
        );
        const attempt = makeAttempt({
          runner: provider,
          session_id: 'owned',
          receipt_check: null,
          model_observations: [
            {
              provider,
              source: 'response',
              turn_id: 'm',
              model: provider === 'agy' ? 'gemini-3' : 'claude-opus-5'
            }
          ]
        });

        const model = await prepareCompareSnapshot(
          {},
          {
            workspaces: [makeWorkspace({ root_dir: dir, attempts: [attempt] })],
            direct: { locate: async () => file },
            observations: createWorkerSessionObservationStore(),
            catalog: null,
            presets: []
          }
        );

        expect(model.tasks[0].attribution).toMatchObject({
          status: 'unconfirmed',
          reason: kind === 'agy' ? 'link_missing' : 'insufficient_change'
        });
      } finally {
        removeTempDir(dir);
      }
    }
  );

  test('upgrades the same direct interval once after late evidence and refuses a different receipt actor', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-upgrade-'));
    try {
      const { directEvidenceStore } =
        await import('./compare-evidence-store.js');
      const store = directEvidenceStore(dir);
      const attempt = makeAttempt({
        session_id: 'same',
        direct_sha: SHA,
        attempt_id: 'direct-test',
        receipt_check: {
          checks: { exec_receipt: { kind: 'main', actor: 'bead', sha: SHA } }
        }
      });
      await store.activate(1000);
      await store.save(attempt);
      const edit = {
        model: 'claude-opus-5',
        proof: 'edit',
        effort: null,
        delegated: false
      };

      await store.save({ ...attempt, implementation: { executors: [edit] } });
      await store.save({
        ...attempt,
        receipt_check: {
          checks: {
            exec_receipt: { kind: 'delegated', actor: 'other', sha: SHA }
          }
        },
        implementation: {
          executors: [edit, { ...edit, model: 'claude-sonnet-5' }]
        }
      });
      const records = await store.read('UI-1');

      expect(records).toMatchObject([
        { implementation: { executors: [edit] }, direct: true }
      ]);
    } finally {
      removeTempDir(dir);
    }
  });

  test('retries a failed boundary on changed state with the first generation time', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-activate-'));
    vi.stubEnv('XDG_STATE_HOME', dir);
    try {
      const { recordDirectChanges, directHistoryWarning } =
        await import('./compare-direct-history.js');
      const { workspaceStateDir } = await import('./state-paths.js');
      const floor = path.join(
        workspaceStateDir(dir),
        'compare-direct-start.json'
      );
      fs.mkdirSync(path.dirname(floor), { recursive: true });
      fs.writeFileSync(floor, 'bad');
      await recordDirectChanges(dir, 2000, new Map(), null);
      expect(directHistoryWarning(dir)).toBeTruthy();
      fs.unlinkSync(floor);

      await recordDirectChanges(
        dir,
        3000,
        new Map([['UI-1', { status: 'closed' }]]),
        new Map()
      );

      expect(directHistoryWarning(dir)).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(floor, 'utf8')).start).toBe(2000);
    } finally {
      vi.unstubAllEnvs();
      removeTempDir(dir);
    }
  });
});
describe('comparison role evidence', () => {
  test('keeps a restart-stable, inclusive recording boundary for direct evidence', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-floor-'));
    try {
      const { directEvidenceStore } =
        await import('./compare-evidence-store.js');
      const store = directEvidenceStore(dir);
      const attempt = makeAttempt({
        attempt_id: 'direct-a',
        session_id: 'secret',
        direct_sha: SHA,
        started_at: 1,
        finished_at: 2000,
        implementation: {
          executors: [
            {
              model: 'claude-opus-5',
              delegated: false,
              proof: 'edit',
              effort: null
            }
          ]
        }
      });
      await store.activate(2000);

      const restarted = directEvidenceStore(dir);
      await restarted.activate(9000);
      await restarted.save({
        ...attempt,
        attempt_id: 'direct-b',
        finished_at: 1999
      });
      await restarted.save(attempt);
      await restarted.save({ ...attempt, implementation: null });
      const records = await restarted.read(attempt.bead_id);

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        finished_at: 2000,
        implementation: { executors: [{ proof: 'edit' }] }
      });
      expect(JSON.stringify(records)).not.toContain('secret');
    } finally {
      removeTempDir(dir);
    }
  });
  test.each([false, true])(
    'binds a Claude edit to its own tool result (blocked=%s)',
    async (blocked) => {
      const root_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-edit-'));
      try {
        const file = path.join(root_dir, 'source.jsonl');
        const session_id = 'private-source-id';
        const target = path.join(root_dir, 'src', 'change.js');
        const rows = [
          {
            type: 'assistant',
            message: {
              id: 'msg-private',
              model: 'claude-opus-5',
              content: [
                {
                  type: 'tool_use',
                  name: 'Edit',
                  id: 'edit-1',
                  input: {
                    file_path: target,
                    old_string: 'private-code',
                    new_string: 'new'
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
                  tool_use_id: 'edit-1',
                  is_error: blocked
                }
              ]
            },
            toolUseResult: {
              filePath: target,
              oldString: 'private-code',
              newString: 'new',
              structuredPatch: [{ lines: ['-private-code', '+new'] }]
            }
          }
        ];
        fs.writeFileSync(
          file,
          rows
            .map((row, index) =>
              JSON.stringify({
                ...row,
                cwd: root_dir,
                sessionId: session_id,
                timestamp: new Date(2000 + index).toISOString()
              })
            )
            .join('\n')
        );
        const attempt = makeAttempt({
          session_id,
          receipt_check: null,
          observation_checked: true,
          model_observations: [
            {
              provider: 'claude',
              model: 'claude-opus-5',
              turn_id: 'msg-private',
              source: 'response'
            }
          ]
        });

        const snapshot = await prepareCompareSnapshot(
          {},
          {
            workspaces: [makeWorkspace({ root_dir, attempts: [attempt] })],
            direct: { locate: async () => file },
            observations: createWorkerSessionObservationStore(),
            presets: [],
            catalog: null
          }
        );

        expect(snapshot.tasks[0]).toMatchObject({
          attribution: {
            status: blocked ? 'unconfirmed' : 'confirmed',
            sources: blocked ? [] : ['edit']
          }
        });
        expect(JSON.stringify(snapshot)).not.toMatch(
          /private-source-id|msg-private|private-code|source\.jsonl/
        );
      } finally {
        removeTempDir(root_dir);
      }
    }
  );

  test('keeps paused role evidence on the task without charging another session', () => {
    const prior = makeAttempt({
      attempt_id: 'prior',
      status: 'paused',
      session_id: 'same',
      finished_at: 3000,
      usage_legs: [
        {
          provider: 'claude',
          role: 'implementation',
          model: 'claude-sonnet-5',
          effort: 'medium'
        }
      ]
    });
    const last = makeAttempt({
      session_id: 'same',
      started_at: 4000,
      resumed_from: 'prior',
      model_observations: [
        {
          provider: 'claude',
          turn_id: 't',
          model: 'claude-opus-5',
          source: 'response'
        }
      ]
    });

    const model = buildCompareModel({
      workspaces: [makeWorkspace({ attempts: [prior, last] })]
    });

    expect(model.tasks[0]).toMatchObject({
      session_count: 1,
      duration_ms: 57000,
      impl_model: 'sonnet',
      attribution: { scope: 'task' },
      sessions: [{ executed: { implementation_status: 'unconfirmed' } }]
    });
  });

  test('separates direct and delegated work from single-model pairs', () => {
    const attempt = makeAttempt({
      implementation: {
        executors: [
          {
            model: 'claude-opus-5',
            effort: 'high',
            delegated: false,
            proof: 'edit'
          }
        ]
      },
      usage_legs: [
        { provider: 'claude', role: 'implementation', model: 'claude-sonnet-5' }
      ]
    });

    const model = buildCompareModel({
      workspaces: [makeWorkspace({ attempts: [attempt] })]
    });

    expect(model).toMatchObject({
      pairs: [],
      summary: { n: 1 },
      tasks: [{ attribution: { status: 'mixed' } }]
    });
  });

  test('filters observed versions before aggregating effort pairs', () => {
    const attempts = ['claude-sonnet-5', 'claude-sonnet-6'].map(
      (model, index) =>
        makeAttempt({
          attempt_id: String(index),
          bead_id: 'UI-' + index,
          model_observations: [
            {
              provider: 'claude',
              turn_id: 't',
              model: 'claude-opus-5',
              source: 'response'
            }
          ],
          usage_legs: [
            {
              provider: 'claude',
              role: 'implementation',
              model,
              effort: 'medium'
            }
          ]
        })
    );

    const model = buildCompareModel({
      workspaces: [makeWorkspace({ attempts })],
      filters: { implementation_versions: ['claude-sonnet-6'] }
    });

    expect(model).toMatchObject({
      pairs: [
        {
          orchestrator: 'opus',
          implementation: 'sonnet',
          n: 1,
          effort_groups: [{ n: 1 }]
        }
      ],
      tasks: [{ bead_id: 'UI-1' }]
    });
  });
});
const VERIFIED_MAIN = {
  ok: true,
  checks: { exec_receipt: `main:bead@${SHA}` }
};

describe('historical compare reviewer evidence', () => {
  const stats = {
    round: 2,
    blocking: 0,
    minor: 1,
    verdict: 'APPROVE',
    anchor: SHA
  };
  const evidence = {
    bead_id: 'UI-1',
    attempt_ids: ['at-1', 'at-2'],
    anchor: 'b'.repeat(40),
    reviewer: 'neon',
    verdict: 'REVISE',
    stats: `r2:b0/m1:APPROVE@${SHA}`,
    receipt: `self@${SHA}`
  };

  /**
   * @param {object} [options]
   * @param {any[]} [options.rows]
   * @param {string} [options.contents]
   * @param {any[]} [options.attempts]
   * @param {Record<string, any>} [options.issue]
   * @param {Record<string, any>} [options.filters]
   * @param {boolean} [options.other]
   * @param {boolean} [options.audit]
   * @param {() => void} [options.onProgress]
   * @param {'evidence'|'other'} [options.incomplete]
   */
  async function snapshot({
    rows,
    contents,
    attempts = [makeAttempt(), makeAttempt({ attempt_id: 'at-2' })],
    issue = {},
    filters = {},
    other = false,
    audit = false,
    onProgress,
    incomplete
  } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-review-'));
    try {
      const filename = path.join(dir, 'evidence.json');
      if (rows || contents !== undefined) {
        fs.writeFileSync(
          filename,
          contents ?? JSON.stringify({ version: 1, rows })
        );
      }
      const input = makeWorkspace({
        root_dir: path.join(dir, 'repo'),
        attempts,
        issues: {
          'UI-1': makeIssue({
            impl_review_stats: stats,
            impl_review: evidence.receipt,
            ...issue
          }),
          'UI-2': makeIssue({
            impl_review_stats: stats,
            impl_review: evidence.receipt
          })
        }
      });
      return await prepareCompareSnapshot(filters, {
        workspaces: other
          ? [input, { ...input, root_dir: path.join(dir, 'other') }]
          : [input],
        ...(incomplete
          ? {
              roots: [
                input.root_dir,
                ...(other ? [path.join(dir, 'other')] : [])
              ],
              requestSnapshot: async (/** @type {string} */ root) => ({
                ok:
                  incomplete === 'evidence'
                    ? root !== input.root_dir
                    : root === input.root_dir
              })
            }
          : {}),
        evidencePath: (/** @type {string} */ root) =>
          root === input.root_dir ? filename : path.join(dir, 'missing.json'),
        auditHistoricalReview: audit,
        onProgress,
        presets: [],
        catalog: null
      });
    } finally {
      removeTempDir(dir);
    }
  }

  test('marks completed preparation and each selected session without changing the audit', async () => {
    const onProgress = vi.fn();
    const options = { rows: [evidence], audit: true };

    const observed = await snapshot({ ...options, onProgress });

    expect(onProgress).toHaveBeenCalledTimes(3);
    expect(observed.historical_review_audit).toMatchObject({
      preserved: true,
      rows: [{ result: 'applied' }]
    });
  });

  test('restores only the matching workspace and bead even when the SHA is shared', async () => {
    const attempts = [
      makeAttempt(),
      makeAttempt({ attempt_id: 'at-2' }),
      makeAttempt({ bead_id: 'UI-2' }),
      makeAttempt({ bead_id: 'UI-2', attempt_id: 'at-2' })
    ];

    const result = await snapshot({ rows: [evidence], attempts, other: true });

    expect(result.tasks.filter((task) => task.reviewer_source)).toEqual([
      expect.objectContaining({
        root_dir: result.workspaces[0].root_dir,
        bead_id: 'UI-1',
        reviewer: 'neon',
        reviewer_source: 'historical_evidence',
        first_review: expect.objectContaining({ reviewer: null })
      })
    ]);
  });

  test.each([
    ['a missing Worker attempt', { attempts: [makeAttempt()] }],
    [
      'a changed latest review',
      { issue: { impl_review_stats: { ...stats, minor: 3 } } }
    ],
    ['a changed receipt', { issue: { impl_review: `self@${'c'.repeat(40)}` } }],
    [
      'a malformed receipt',
      {
        issue: { impl_review: 'malformed' },
        rows: [{ ...evidence, receipt: null }]
      }
    ],
    [
      'a conflicting duplicate',
      { rows: [evidence, { ...evidence, reviewer: 'opus' }] }
    ],
    [
      'an unsupported reviewer',
      { rows: [{ ...evidence, reviewer: 'unknown' }] }
    ],
    ['a broken file', { rows: undefined, contents: '{torn' }],
    ['an absent file', { rows: undefined }]
  ])('keeps the reviewer unconfirmed after %s', async (_label, options) => {
    const result = await snapshot({ rows: [evidence], ...options });

    expect(result.tasks[0].reviewer).toBe('리뷰어 미확인');
  });

  test('keeps a newly available first record ahead of the historical reviewer', async () => {
    const issue = { impl_review_first: `opus:b0/m0:APPROVE@${SHA}` };

    const result = await snapshot({ rows: [evidence], issue });

    expect(result.tasks[0].reviewer).toBe('opus');
  });

  test.each([
    `self@${SHA.slice(0, 7)}`,
    `self@${SHA.toUpperCase()}`,
    `unknown@${SHA}`,
    `skipped@${SHA}`,
    ` self@${SHA}`
  ])(
    'keeps the reviewer unconfirmed when both receipts use invalid evidence %s',
    async (receipt) => {
      const result = await snapshot({
        rows: [{ ...evidence, receipt }],
        issue: { impl_review: receipt }
      });

      expect(result.tasks[0].reviewer).toBe('리뷰어 미확인');
    }
  );

  test('audits both projections from the same input without changing quality values', async () => {
    const result = await snapshot({ rows: [evidence], audit: true });

    expect(result.historical_review_audit).toEqual({
      preserved: true,
      rows: [
        { key: expect.stringMatching(/^[a-f0-9]{64}$/), result: 'applied' }
      ]
    });
    expect(result.summary.reviewers).toEqual([{ name: 'neon', count: 1 }]);
    expect(result.filter_options.reviewers).toEqual([
      { name: 'neon', count: 1 }
    ]);
    expect(result.tasks[0].review).toEqual(stats);
  });

  test.each(
    /** @type {const} */ ([
      ['evidence', 'workspace_snapshot_incomplete'],
      ['other', 'applied']
    ])
  )(
    'detects an incomplete snapshot from the %s workspace',
    async (incomplete, result) => {
      const model = await snapshot({
        rows: [evidence],
        audit: true,
        other: true,
        incomplete
      });

      expect(model.historical_review_audit?.rows).toEqual([
        { key: expect.stringMatching(/^[a-f0-9]{64}$/), result }
      ]);
      expect(model.warnings).toContain('workspace_snapshot_incomplete');
    }
  );

  test('accepts the same evidence twice and preserves attribution after a direct session is added', async () => {
    const attempts = [
      makeAttempt(),
      makeAttempt({ attempt_id: 'at-2' }),
      makeAttempt({ attempt_id: 'direct-session', direct_sha: SHA })
    ];

    const result = await snapshot({
      rows: [
        evidence,
        { ...evidence, attempt_ids: [...evidence.attempt_ids].reverse() }
      ],
      attempts,
      filters: { reviewers: ['neon'] }
    });

    expect(result.tasks).toEqual([
      expect.objectContaining({ reviewer: 'neon', session_count: 3 })
    ]);
  });
});

/**
 * @param {Record<string, any>} [overrides]
 * @returns {Record<string, any>}
 */
function makeAttempt(overrides = {}) {
  return {
    attempt_id: 'at-1',
    bead_id: 'UI-1',
    kind: 'implementation',
    status: 'done',
    started_at: 1_000,
    finished_at: 61_000,
    runner: 'claude',
    model: 'claude-opus-5',
    effort: 'high',
    exec_values: {
      impl_review_model: 'gpt-5.6-sol',
      impl_review_effort: 'high',
      impl_review_speed: 'default'
    },
    receipt_check: {
      checks: {
        exec_receipt: {
          kind: 'delegated',
          actor: 'gpt-5.6-sol',
          effort: 'high',
          sha: SHA
        }
      }
    },
    usage: null,
    usage_legs: [],
    ...overrides
  };
}

/**
 * @param {Record<string, any>} [overrides]
 * @returns {any}
 */
function makeIssue(overrides = {}) {
  return {
    title: '제목',
    issue_type: 'task',
    route: 'quick_fix',
    labels: [],
    impl_review_stats: null,
    ...overrides
  };
}

/**
 * @param {Record<string, any>} [overrides]
 * @returns {any}
 */
function makeWorkspace(overrides = {}) {
  return {
    root_dir: '/repo/one',
    name: 'one',
    attempts: [],
    issues: {},
    verify_receipts: {},
    ...overrides
  };
}

/** @type {any} */
const CATALOG = {
  runners: {
    claude: { models: { opus: { id: 'claude-opus-5' } } },
    codex: {
      models: { sol: { id: 'gpt-5.6-sol' }, terra: { id: 'gpt-5.6-terra' } }
    }
  },
  model_index: { opus: 'claude', sol: 'codex', terra: 'codex' }
};

/**
 * A multi-unit receipt whose units name the given actors in order, each at
 * effort `high` so only the actor axis splits.
 *
 * @param {string[]} actors
 * @returns {Record<string, any>}
 */
function mixedReceipt(actors) {
  return {
    checks: {
      units: actors.map((actor, index) => ({
        unit: `u${index + 1}`,
        kind: 'delegated',
        actor,
        effort: 'high',
        sha: SHA
      }))
    }
  };
}

/** @param {Record<string, any>} [settings] */
function makePreset(settings = {}) {
  return {
    id: 'p1',
    name: '기본',
    settings: {
      orchestration_model: 'opus',
      orchestration_effort: 'high',
      impl_runtime: 'codex',
      impl_model: 'sol',
      ...settings
    }
  };
}

/**
 * Every session row the model carries, newest finish first and then by
 * attempt id, the order the comparison table lists a task's sessions in.
 *
 * @param {{ tasks: Array<Record<string, any>> }} model
 * @returns {Array<Record<string, any>>}
 */
function rowsOf(model) {
  return model.tasks
    .flatMap((task) => task.sessions)
    .sort(
      (left, right) =>
        (right.finished_at ?? 0) - (left.finished_at ?? 0) ||
        left.attempt_id.localeCompare(right.attempt_id)
    );
}

/**
 * The task row of one bead.
 *
 * @param {{ tasks: Array<Record<string, any>> }} model
 * @param {string} bead_id
 * @returns {Record<string, any>}
 */
function taskOf(model, bead_id) {
  const task = model.tasks.find((entry) => entry.bead_id === bead_id);
  if (!task) {
    throw new Error(`no task ${bead_id}`);
  }
  return task;
}

describe('worker/compare-projection executor', () => {
  test('reads the preserved executor from a parsed receipt', () => {
    const actor = implActorOf(makeAttempt().receipt_check);

    expect(actor).toEqual({
      kind: 'delegated',
      model: 'gpt-5.6-sol',
      effort: 'high',
      label: 'gpt-5.6-sol/high'
    });
  });

  test('parses a legacy receipt in the same slot', () => {
    const actor = implActorOf({
      checks: { exec_receipt: `delegated:gpt-5.6-sol:high@${SHA}` }
    });

    expect(actor.label).toBe('gpt-5.6-sol/high');
  });

  test('collapses main receipt reasons into main', () => {
    const actor = implActorOf({
      checks: { exec_receipt: { kind: 'main', actor: 'quick_fix_default' } }
    });

    expect(actor).toEqual({
      kind: 'main',
      model: null,
      effort: null,
      label: 'main'
    });
  });

  test('keeps missing receipts unrecorded', () => {
    const actor = implActorOf(null);

    expect(actor.kind).toBe('missing');
  });

  test('keeps agreeing multi-unit executors as one delegated actor', () => {
    const actor = implActorOf({
      checks: {
        units: [
          { unit: 'u1', kind: 'delegated', actor: 'sol', effort: 'high' },
          { unit: 'u2', kind: 'delegated', actor: 'sol', effort: 'high' }
        ]
      }
    });

    expect(actor).toEqual({
      kind: 'delegated',
      model: 'sol',
      effort: 'high',
      label: 'sol/high'
    });
  });

  test('names a main and delegated split as two-kind mixed', () => {
    const actor = implActorOf({
      checks: {
        units: [
          { unit: 'u1', kind: 'delegated', actor: 'sol', effort: 'high' },
          { unit: 'u2', kind: 'main', actor: 'bead' }
        ]
      }
    });

    expect(actor).toEqual({
      kind: 'mixed',
      model: null,
      effort: null,
      label: '혼합 2종',
      parts: [
        { unit: 'u1', label: 'sol/high' },
        { unit: 'u2', label: 'main' }
      ]
    });
  });

  test('keeps the shared model when only effort splits', () => {
    const actor = implActorOf({
      checks: {
        units: [
          { unit: 'u1', kind: 'delegated', actor: 'sol', effort: 'high' },
          { unit: 'u2', kind: 'delegated', actor: 'sol', effort: 'xhigh' },
          { unit: 'u3', kind: 'delegated', actor: 'sol', effort: 'high' }
        ]
      }
    });

    expect(actor).toMatchObject({
      kind: 'mixed',
      model: 'sol',
      effort: null,
      label: 'sol/혼합'
    });
  });

  test('counts distinct unit executors when models split', () => {
    const actor = implActorOf({
      checks: {
        units: [
          { unit: 'u1', kind: 'delegated', actor: 'sol', effort: 'high' },
          { unit: 'u2', kind: 'delegated', actor: 'terra', effort: 'medium' },
          { unit: 'u3', kind: 'delegated', actor: 'opus', effort: 'default' },
          { unit: 'u4', kind: 'delegated', actor: 'opus', effort: 'default' }
        ]
      }
    });

    expect(actor.label).toBe('혼합 3종');
    expect(actor.parts).toHaveLength(4);
  });

  test('keeps a malformed unit unrecorded rather than mixed', () => {
    const actor = implActorOf({
      checks: {
        units: [
          { unit: 'u1', kind: 'delegated', actor: 'sol', effort: 'high' },
          { unit: 'u2', malformed: true }
        ]
      }
    });

    expect(actor.kind).toBe('missing');
  });
});

describe('worker/compare-projection recorded preset', () => {
  test('keeps an unobserved implementation role out of the direct version rows', () => {
    const attempt = makeAttempt({
      runner: 'codex',
      model: 'sol',
      receipt_check: null
    });

    const model = buildCompareModel({
      workspaces: [makeWorkspace({ attempts: [attempt] })]
    });

    expect(rowsOf(model)[0].version_composition).toBe('구현 미확인');
  });

  test('keeps a version-like alias out of the concrete version rows', () => {
    const attempt = makeAttempt({
      runner: 'codex',
      model: 'sol',
      model_observations: [
        {
          provider: 'codex',
          source: 'response',
          turn_id: 'turn-1',
          model: 'sol-6.2'
        }
      ]
    });

    const model = buildCompareModel({
      workspaces: [makeWorkspace({ attempts: [attempt] })]
    });

    expect(rowsOf(model)[0].version_composition).not.toContain('sol-6.2');
  });

  test('partitions one family pair into exact, mixed and unobserved versions', () => {
    /**
     * @param {string} bead_id
     * @param {string[]} orchestrators
     * @param {string} leaf
     */
    function withVersions(bead_id, orchestrators, leaf) {
      return makeAttempt({
        bead_id,
        attempt_id: bead_id,
        runner: 'codex',
        model: 'astra',
        model_observations: orchestrators.map((model, index) => ({
          provider: 'codex',
          source: 'turn_context',
          turn_id: `turn-${index}`,
          model
        })),
        usage_legs: [
          { provider: 'claude', role: 'implementation', model: leaf }
        ]
      });
    }
    const attempts = [
      withVersions('UI-exact', ['gpt-6.3-astra'], 'claude-fable-5-1'),
      withVersions('UI-other', ['gpt-6.2-astra'], 'claude-fable-5-2'),
      withVersions(
        'UI-mixed',
        ['gpt-6.2-astra', 'gpt-6.3-astra'],
        'claude-fable-5-1'
      ),
      withVersions('UI-unknown', [], 'claude-fable-5-1')
    ];

    const { groups } = buildCompareModel({
      workspaces: [makeWorkspace({ attempts })]
    });

    expect(groups.map((group) => group.name)).toEqual(['astra → fable']);
    const [group] = groups;
    expect(
      group.version_groups.map((/** @type {any} */ row) => row.name).sort()
    ).toEqual([
      'gpt-6.2-astra → claude-fable-5-2',
      'gpt-6.3-astra → claude-fable-5-1',
      '버전 근거 부족',
      '혼합'
    ]);
    expect(
      group.version_groups
        .flatMap((/** @type {any} */ row) => row.task_keys)
        .sort()
    ).toEqual([...group.task_keys].sort());
    expect(
      group.version_groups
        .flatMap((/** @type {any} */ row) =>
          row.children.flatMap((/** @type {any} */ child) => child.task_keys)
        )
        .sort()
    ).toEqual([...group.task_keys].sort());
  });

  test('reconciles additive metrics across selected version and effort rows', () => {
    const attempts = [
      makeAttempt({
        bead_id: 'UI-a',
        status: 'failed',
        started_at: null,
        finished_at: 900,
        cause: 'spawn_failed',
        model: 'astra',
        runner: 'codex'
      }),
      ...[1, 2, 3].map((index) =>
        makeAttempt({
          bead_id: ['UI-a', 'UI-b', 'UI-c'][index - 1],
          attempt_id: `opus-${index}`,
          model: 'opus',
          effort: index === 1 ? 'high' : 'low',
          model_observations: [
            {
              provider: 'claude',
              source: 'response',
              turn_id: 'response',
              model: index === 1 ? 'claude-opus-5-5' : 'claude-opus-5-6'
            }
          ],
          usage: index === 3 ? null : { total_cost_usd: index },
          usage_legs: [
            {
              provider: 'codex',
              role: 'implementation',
              model: index === 1 ? 'gpt-6.2-sol' : 'gpt-6.3-sol',
              usage: { input_tokens: 1 }
            }
          ]
        })
      )
    ];
    const workspaces = [
      makeWorkspace({
        attempts,
        issues: {
          'UI-a': makeIssue({
            status: 'closed',
            impl_review_first: `codex:b1/m1:c4/p0/x1:REVISE@${SHA}`
          }),
          'UI-b': makeIssue({
            status: 'closed',
            impl_review_first: `codex:b0/m0:c3/p0/x0:APPROVE@${SHA}`
          }),
          'UI-c': makeIssue({ impl_review_first: `opus:b0/m0:APPROVE@${SHA}` })
        }
      }),
      makeWorkspace({ root_dir: '/repo/two', attempts })
    ];

    const { groups } = buildCompareModel({
      workspaces,
      filters: {
        root_dirs: ['/repo/one'],
        since: 1000,
        reviewers: ['codex']
      }
    });

    expect(groups.map((group) => group.name)).toEqual(['opus → sol']);
    const [group] = groups;
    const keys = ['n', 'landed', 'judged', 'problem_count'];
    /** @param {any} row */
    function additive(row) {
      return [
        ...keys.map((key) => row[key]),
        row.first_review.sample,
        row.first_review.passed,
        row.coverage.sample,
        row.coverage.met,
        row.coverage.partial,
        row.coverage.missing,
        row.duration_ms.sample,
        row.duration_ms.mean * row.duration_ms.sample,
        row.cost_usd.sample,
        row.cost_usd.mean * row.cost_usd.sample,
        row.cost_usd.partial_count
      ];
    }
    expect(
      group.version_groups.map((/** @type {any} */ row) => row.name).sort()
    ).toEqual([
      'claude-opus-5-5 → gpt-6.2-sol',
      'claude-opus-5-6 → gpt-6.3-sol'
    ]);
    for (const units of [
      group.version_groups,
      group.version_groups.flatMap((/** @type {any} */ row) => row.children)
    ]) {
      const totals = additive(group).map((_, index) =>
        units.reduce(
          (/** @type {number} */ sum, /** @type {any} */ row) =>
            sum + additive(row)[index],
          0
        )
      );
      expect(totals).toEqual(additive(group));
      expect(
        units.flatMap((/** @type {any} */ row) => row.task_keys).sort()
      ).toEqual([...group.task_keys].sort());
    }
  });

  test('uses recorded identity and current name despite execution deviations', () => {
    const model = buildCompareModel({
      catalog: CATALOG,
      presets: [makePreset()],
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({
              model: 'other',
              exec_preset: {
                id: 'p1',
                name: '옛 이름',
                revision: 1,
                deviated_keys: ['impl_model']
              }
            })
          ]
        })
      ]
    });

    expect(model.tasks[0].preset).toEqual({
      id: 'p1',
      name: '기본',
      basis: 'recorded',
      deviated_keys: ['impl_model']
    });
  });

  test('labels a deleted recorded preset without inferring another identity', () => {
    const model = buildCompareModel({
      catalog: CATALOG,
      presets: [makePreset()],
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({
              exec_preset: {
                id: 'deleted',
                name: '삭제된 이름',
                revision: 1,
                deviated_keys: []
              }
            })
          ]
        })
      ]
    });

    expect(model.tasks[0].preset).toEqual({
      id: 'deleted',
      name: '삭제된 이름(삭제됨)',
      basis: 'recorded',
      deviated_keys: []
    });
  });

  test('infers no preset for a session that recorded none', () => {
    const model = buildCompareModel({
      catalog: CATALOG,
      presets: [makePreset()],
      workspaces: [makeWorkspace({ attempts: [makeAttempt()] })]
    });

    expect(model.tasks[0].preset).toBeNull();
    expect(model.tasks[0].sessions[0].preset).toBeNull();
  });

  test('takes the first recorded preset across a task sessions', () => {
    const model = buildCompareModel({
      catalog: CATALOG,
      presets: [makePreset(), { ...makePreset(), id: 'p2', name: '둘째' }],
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({ attempt_id: 'a1', started_at: 1, finished_at: 2 }),
            makeAttempt({
              attempt_id: 'a2',
              started_at: 3,
              finished_at: 4,
              exec_preset: { id: 'p2', name: '둘째', deviated_keys: [] }
            }),
            makeAttempt({
              attempt_id: 'a3',
              started_at: 5,
              finished_at: 6,
              exec_preset: { id: 'p1', name: '기본', deviated_keys: [] }
            })
          ]
        })
      ]
    });

    expect(model.tasks[0].preset?.id).toBe('p2');
  });

  test('groups tasks without a recorded preset as 프리셋 기록 없음 in the preset view', () => {
    const model = buildCompareModel({
      catalog: CATALOG,
      presets: [makePreset()],
      filters: { group_by: 'preset' },
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({ bead_id: 'UI-1', attempt_id: 'a1' }),
            makeAttempt({
              bead_id: 'UI-2',
              attempt_id: 'a2',
              exec_preset: { id: 'p1', name: '기본', deviated_keys: [] }
            })
          ]
        })
      ]
    });

    expect(model.groups.map((group) => group.name).sort()).toEqual([
      '기본',
      '프리셋 기록 없음'
    ]);
    expect(
      model.groups.find((group) => group.name === '프리셋 기록 없음')?.eligible
    ).toBe(false);
  });

  test('disables even recorded matches when the preset store is unreadable', () => {
    const model = buildCompareModel({
      warnings: ['preset_store_unreadable'],
      presets: [makePreset()],
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({
              exec_preset: {
                id: 'p1',
                name: '기본',
                revision: 1,
                deviated_keys: []
              }
            })
          ]
        })
      ]
    });

    expect(model.tasks[0].preset).toBeNull();
    expect(model.warnings).toEqual(['preset_store_unreadable']);
  });
});

describe('worker/compare-projection merge-candidate verify receipts', () => {
  /** @type {{ declaration_state: 'present'|'absent'|'invalid', base_sha: string|null }} */
  const PRESENT = { declaration_state: 'present', base_sha: 'b'.repeat(40) };

  /**
   * @param {Record<string, any>} entry
   * @param {{ declaration_state: 'present'|'absent'|'invalid', base_sha: string|null }} [policy]
   */
  function receipts(entry, policy = PRESENT) {
    return compareVerifyReceipts('/repo', {
      prObservations: { snapshot: () => ({ 'UI-1': entry }) },
      verifyPolicy: policy
    });
  }

  test('takes a receipt bound to the current base and head', () => {
    expect(
      receipts({
        pr: { head_sha: 'c'.repeat(40) },
        verify: {
          ok: true,
          effective_base_sha: 'b'.repeat(40),
          head_sha: 'c'.repeat(40)
        }
      })
    ).toEqual({ 'UI-1': { ok: true } });
  });

  test('drops a receipt produced at a different base', () => {
    expect(
      receipts({
        pr: { head_sha: 'c'.repeat(40) },
        verify: {
          ok: true,
          effective_base_sha: 'd'.repeat(40),
          head_sha: 'c'.repeat(40)
        }
      })
    ).toEqual({});
  });

  test('drops a receipt whose head is no longer the candidate head', () => {
    expect(
      receipts({
        pr: { head_sha: 'e'.repeat(40) },
        verify: {
          ok: true,
          effective_base_sha: 'b'.repeat(40),
          head_sha: 'c'.repeat(40)
        }
      })
    ).toEqual({});
  });

  test('reports nothing when the workspace declares no verify lane', () => {
    expect(
      receipts(
        {
          pr: { head_sha: 'c'.repeat(40) },
          verify: {
            ok: true,
            effective_base_sha: 'b'.repeat(40),
            head_sha: 'c'.repeat(40)
          }
        },
        { declaration_state: 'absent', base_sha: null }
      )
    ).toEqual({});
  });
});

describe('worker/compare-projection verify source', () => {
  test('takes 통과 from the merge candidate [verify] receipt of the last success', () => {
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [makeAttempt()],
          issues: { 'UI-1': makeIssue() },
          verify_receipts: { 'UI-1': { ok: true } }
        })
      ],
      filters: { since: null }
    });

    expect(rowsOf(model)[0].verify).toBe('pass');
    expect(rowsOf(model)[0]).not.toHaveProperty('verify_source');
  });

  test('keeps verification evidence separate from landing evidence', () => {
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt(),
            makeAttempt({
              attempt_id: 'at-2',
              bead_id: 'UI-2',
              finished_at: 71_000
            })
          ],
          issues: { 'UI-1': makeIssue(), 'UI-2': makeIssue() },
          verify_receipts: { 'UI-1': { ok: true } }
        })
      ]
    });

    expect(model.groups).toHaveLength(1);
    expect(model.groups[0].landing_rate).toBeNull();
    expect(model.groups[0].judged).toBe(0);
    expect(model.groups[0].in_flight).toBe(2);
  });

  test('excludes review_session and retired_kind attempts entirely', () => {
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({ attempt_id: 'at-r', kind: 'review_session' }),
            makeAttempt({ attempt_id: 'at-x', kind: 'retired_kind' }),
            makeAttempt({ attempt_id: 'at-run', status: 'running' })
          ]
        })
      ]
    });

    expect(rowsOf(model)).toEqual([]);
  });
});

describe('worker/compare-projection retries', () => {
  test.each([
    [{ retry: { origin_attempt_id: 'origin' } }, 'env_ladder'],
    [
      { resumed_from: 'origin', auto_resume_kind: 'provider_outage' },
      'auto_resume'
    ],
    [
      { resumed_from: 'origin', auto_resume_kind: 'account_switch' },
      'auto_resume'
    ],
    [{ resumed_from: 'origin' }, 'resume'],
    [{}, null]
  ])('classifies retry kind from %j', (fields, expected) => {
    const attempt = makeAttempt(fields);

    expect(retryKindOf(attempt)).toBe(expected);
    expect(isRetryAttempt(attempt)).toBe(expected !== null);
  });

  test('includes environmental retry evidence only when enabled', () => {
    const attempt = makeAttempt({
      retry: { origin_attempt_id: 'origin', cause: 'capacity' }
    });
    const excluded = projectAttempts([attempt]);
    const included = projectAttempts(
      [attempt],
      {},
      {
        problem_criteria: { retry: { include_env: true } }
      }
    );

    expect(excluded.tasks[0].problems.retry).toBe(false);
    expect(included.tasks[0].problems.evidence.retry).toEqual({
      origin: 'origin',
      kind: 'env_ladder',
      cause: 'capacity',
      env: true
    });
  });

  test('marks a row a retry from its own origin, not the lineage rung count', () => {
    expect(
      isRetryAttempt(
        makeAttempt({ retry: { attempts: 3, origin_attempt_id: 'at-0' } })
      )
    ).toBe(true);
    expect(isRetryAttempt(makeAttempt({ resumed_from: 'at-0' }))).toBe(true);
    expect(isRetryAttempt(makeAttempt({ retry: { attempts: 3 } }))).toBe(false);
  });

  test('counts a task with retried sessions once rather than summing retry.attempts', () => {
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({ attempt_id: 'at-1' }),
            makeAttempt({
              attempt_id: 'at-2',
              finished_at: 62_000,
              resumed_from: 'at-1',
              retry: { attempts: 2 }
            }),
            makeAttempt({
              attempt_id: 'at-3',
              finished_at: 63_000,
              resumed_from: 'at-2',
              retry: { attempts: 3 }
            })
          ]
        })
      ]
    });

    expect(model.groups[0].problems.retry).toBe(1);
    expect(
      rowsOf(model)
        .filter((row) => row.problems.retry)
        .map((row) => row.attempt_id)
    ).toEqual(['at-3', 'at-2']);
  });
});

describe('worker/compare-projection configurable problems', () => {
  test('uses each review threshold independently', () => {
    const issue = makeIssue({
      impl_review_stats: { round: 1, blocking: 0, minor: 3 }
    });
    const model = projectAttempts(
      [makeAttempt()],
      { issues: { 'UI-1': issue } },
      {
        problem_criteria: {
          review: { round_min: null, blocking_min: null, minor_min: 3 }
        }
      }
    );

    expect(model.tasks[0].problems.review).toBe(true);
  });

  test('copies verify source into evidence before wiring rows', () => {
    const model = projectAttempts([makeAttempt()], {
      issues: { 'UI-1': makeIssue() },
      verify_receipts: { 'UI-1': { ok: false } }
    });

    expect(model.tasks[0]).not.toHaveProperty('verify_source');
    expect(rowsOf(model)[0]).not.toHaveProperty('verify_source');
    expect(model.tasks[0].problems.evidence.verify).toBe('merge_verify');
  });

  test('activates relative baselines at five samples and keeps strict boundary', () => {
    const attempts = [1, 1, 1, 1, 3].map((factor, index) =>
      makeAttempt({
        attempt_id: `at-${index}`,
        bead_id: `UI-${index}`,
        started_at: 0,
        finished_at: factor * 1000
      })
    );
    const equal = projectAttempts(
      attempts,
      {},
      {
        problem_criteria: { duration: { factor: 3 } }
      }
    );
    const above = projectAttempts(
      attempts.map((attempt, index) =>
        index === 4 ? { ...attempt, finished_at: 3001 } : attempt
      ),
      {},
      { problem_criteria: { duration: { factor: 3 } } }
    );

    expect(equal.criteria.baselines.duration_ms).toMatchObject({
      median: 1000,
      sample: 5,
      active: true
    });
    expect(taskOf(equal, 'UI-4').problems.duration).toBe(false);
    expect(taskOf(above, 'UI-4').problems.duration).toBe(true);
  });

  test('keeps every problem false and rate null when every criterion is off', () => {
    const problem_criteria = Object.fromEntries(
      PROBLEM_KEYS.map((key) => [key, { on: false }])
    );
    const model = projectAttempts(
      [makeAttempt({ status: 'failed', resumed_from: 'origin' })],
      {},
      { problem_criteria }
    );

    expect(
      PROBLEM_KEYS.every((key) => model.tasks[0].problems[key] === false)
    ).toBe(true);
    expect(model.summary.problem_rate).toBeNull();
  });

  test('keeps relative criteria false below the minimum sample', () => {
    const attempts = [0, 1, 2, 3].map((index) =>
      makeAttempt({
        attempt_id: `at-${index}`,
        bead_id: `UI-${index}`,
        started_at: 0,
        finished_at: index === 3 ? 90_000 : 1000
      })
    );
    const model = projectAttempts(attempts);

    expect(model.criteria.baselines.duration_ms.active).toBe(false);
    expect(model.criteria.baselines.cost_usd.active).toBe(false);
    expect(
      model.tasks.every(
        (task) =>
          task.problems.duration === false && task.problems.cost === false
      )
    ).toBe(true);
  });

  test('stays active on a zero median and judges any positive row', () => {
    const attempts = [0, 1, 2, 3, 4].map((index) =>
      makeAttempt({
        attempt_id: `at-${index}`,
        bead_id: `UI-${index}`,
        started_at: 0,
        finished_at: index === 4 ? 5000 : 0
      })
    );
    const model = projectAttempts(attempts);

    expect(model.criteria.baselines.duration_ms).toMatchObject({
      median: 0,
      active: true
    });
    expect(taskOf(model, 'UI-4').problems.duration).toBe(true);
  });

  test('follows the factor a request asks for', () => {
    const attempts = [0, 1, 2, 3, 4].map((index) =>
      makeAttempt({
        attempt_id: `at-${index}`,
        bead_id: `UI-${index}`,
        started_at: 0,
        finished_at: index === 4 ? 5000 : 1000
      })
    );
    const tight = projectAttempts(
      attempts,
      {},
      {
        problem_criteria: { duration: { factor: 3 } }
      }
    );
    const loose = projectAttempts(
      attempts,
      {},
      {
        problem_criteria: { duration: { factor: 6 } }
      }
    );

    expect(taskOf(tight, 'UI-4').problems.duration).toBe(true);
    expect(taskOf(loose, 'UI-4').problems.duration).toBe(false);
  });

  test('keeps the cost boundary strict and judges a partial row too', () => {
    const catalog = resolveCatalog({
      overrides: {
        codex: { models: { priced: { price: { input: 1, output: 1 } } } }
      },
      warn: () => {}
    });
    /**
     * @param {number} index - Row ordinal.
     * @param {number} dollars - Priced leg cost in USD.
     * @param {boolean} partial - Adds an unpriced leg when true.
     */
    const costRow = (index, dollars, partial) =>
      makeAttempt({
        attempt_id: `at-${index}`,
        bead_id: `UI-${index}`,
        runner: 'codex',
        usage_segments: [
          { model: 'priced', usage: { input_tokens: dollars * 1_000_000 } },
          ...(partial
            ? [{ model: 'known-unpriced', usage: { input_tokens: 10 } }]
            : [])
        ]
      });
    /**
     * @param {number} last_cost - Cost of the fifth row in USD.
     * @param {boolean} partial - Makes that row partial when true.
     */
    const project = (last_cost, partial) =>
      buildCompareModel({
        catalog,
        workspaces: [
          makeWorkspace({
            attempts: [
              ...[0, 1, 2, 3].map((index) => costRow(index, 1, false)),
              costRow(4, last_cost, partial)
            ]
          })
        ]
      });
    const at_boundary = project(3, false);
    const above = project(4, true);

    expect(taskOf(at_boundary, 'UI-4').problems.cost).toBe(false);
    const above_row = taskOf(above, 'UI-4');
    expect(above_row?.problems.cost).toBe(true);
    expect(above_row?.problems.evidence.cost.partial).toBe(true);
  });

  test('excludes an auto resume until the environment toggle is on', () => {
    const attempt = makeAttempt({
      resumed_from: 'origin',
      auto_resume_kind: 'provider_outage'
    });
    const excluded = projectAttempts([attempt]);
    const included = projectAttempts(
      [attempt],
      {},
      {
        problem_criteria: { retry: { include_env: true } }
      }
    );

    expect(excluded.tasks[0].problems.retry).toBe(false);
    expect(included.tasks[0].problems.evidence.retry).toEqual({
      origin: 'origin',
      kind: 'auto_resume',
      cause: 'provider_outage',
      env: true
    });
  });

  test('keeps verify false for a passing or missing receipt', () => {
    const passing = projectAttempts([makeAttempt()], {
      issues: { 'UI-1': makeIssue() },
      verify_receipts: { 'UI-1': { ok: true } }
    });
    const missing = projectAttempts([makeAttempt()], {
      issues: { 'UI-1': makeIssue() }
    });

    expect(passing.tasks[0].problems.verify).toBe(false);
    expect(missing.tasks[0].problems.verify).toBe(false);
  });

  test('judges pin deviation only when its criterion is on', () => {
    const attempt = makeAttempt({
      exec_preset: { id: 'p1', name: '프리셋', deviated_keys: ['impl_model'] }
    });
    const off = projectAttempts([attempt]);
    const on = projectAttempts(
      [attempt],
      {},
      {
        problem_criteria: { pin: { on: true } }
      }
    );

    expect(off.tasks[0].problems.pin).toBe(false);
    expect(on.tasks[0].problems.evidence.pin).toEqual(['impl_model']);
  });

  test('counts a session once when several criteria hold', () => {
    const model = projectAttempts([
      makeAttempt({ status: 'failed', resumed_from: 'origin' })
    ]);

    expect(model.summary.problems).toMatchObject({ failed: 1, retry: 1 });
    expect(model.summary.problem_count).toBe(1);
  });

  test('counts priced-but-partial rows inside the baseline sample', () => {
    const catalog = resolveCatalog({
      overrides: {
        codex: { models: { priced: { price: { input: 1, output: 1 } } } }
      },
      warn: () => {}
    });
    const attempts = [0, 1, 2, 3, 4].map((index) =>
      makeAttempt({
        attempt_id: `at-${index}`,
        bead_id: `UI-${index}`,
        runner: 'codex',
        usage_segments: [
          { model: 'priced', usage: { input_tokens: 1_000_000 } },
          ...(index < 2
            ? [{ model: 'known-unpriced', usage: { input_tokens: 10 } }]
            : [])
        ]
      })
    );
    const model = buildCompareModel({
      catalog,
      workspaces: [makeWorkspace({ attempts })]
    });

    expect(model.criteria.baselines.cost_usd).toMatchObject({
      median: 1,
      sample: 5,
      active: true,
      partial_count: 2
    });
  });

  test('recomputes the baseline from the filtered rows', () => {
    const attempts = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((index) =>
      makeAttempt({
        attempt_id: `at-${index}`,
        bead_id: `UI-${index}`,
        started_at: 0,
        finished_at: index < 5 ? 1000 : 9000
      })
    );
    const all = projectAttempts(attempts);
    const recent = projectAttempts(attempts, {}, { since: 5000 });

    expect(all.criteria.baselines.duration_ms.median).toBe(5000);
    expect(recent.criteria.baselines.duration_ms.median).toBe(9000);
  });

  test('returns normalized effective criteria and default state', () => {
    const model = projectAttempts(
      [makeAttempt()],
      {},
      {
        problem_criteria: { cost: { factor: 4 } }
      }
    );

    expect(model.criteria.effective).toEqual(
      normalizeProblemCriteria({ cost: { factor: 4 } })
    );
    expect(model.criteria.is_default).toBe(false);
    expect(normalizeCompareFilters({}).problem_criteria).toEqual(
      DEFAULT_PROBLEM_CRITERIA
    );
  });
});

describe('worker/compare-projection aggregates', () => {
  test('takes the median over the rows that have the value', () => {
    expect(medianOf([3, 1, 2])).toEqual({ median: 2, sample: 3, total: 3 });
    expect(medianOf([4, 2])).toEqual({ median: 3, sample: 2, total: 2 });
  });

  test('reports the sample apart from the row count when values are missing', () => {
    expect(medianOf([1, null, 3, undefined, 5])).toEqual({
      median: 3,
      sample: 3,
      total: 5
    });
  });

  test('reports no median at all when no row carries the value', () => {
    expect(medianOf([null, null])).toEqual({
      median: null,
      sample: 0,
      total: 2
    });
  });

  test('medians the duration and prices the tokens through the shared module', () => {
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({
              usage: {
                input_tokens: 1000,
                output_tokens: 500,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                total_cost_usd: 1.5
              }
            })
          ]
        })
      ]
    });

    expect(rowsOf(model)[0].usage).toEqual({
      tokens: 1500,
      total_cost_usd: 1.5,
      unpriced_leg_count: 0,
      cost_estimated: false,
      partial: false,
      partial_reasons: []
    });
    expect(model.groups[0].duration_ms.median).toBe(60_000);
    expect(model.groups[0].cost_usd.median).toBe(1.5);
  });

  test('sorts landed groups before failed groups', () => {
    const cheap_loser = makeAttempt({
      attempt_id: 'at-lose',
      bead_id: 'UI-9',
      model: 'loser-model',
      status: 'failed',
      finished_at: 40_000
    });
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [makeAttempt({ done_kind: 'no_delta' }), cheap_loser],
          verify_receipts: { 'UI-1': { ok: true }, 'UI-9': { ok: false } }
        })
      ]
    });

    expect(model.groups.map((group) => group.landing_rate)).toEqual([1, 0]);
  });

  test('keeps partial cost evidence on the comparison median', () => {
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({
              usage_segments: [
                {
                  model: 'opus',
                  partial: true,
                  partial_reasons: ['attempt_boundary_unproven'],
                  usage: { input_tokens: 100, total_cost_usd: 1 }
                }
              ]
            })
          ]
        })
      ]
    });

    expect(rowsOf(model)[0].usage).toMatchObject({ partial: true });
    expect(model.groups[0].cost_usd).toMatchObject({
      median: null,
      partial_count: 1
    });
  });

  test('marks a comparison median partial when one known model has no price', () => {
    const catalog = resolveCatalog({
      overrides: {
        codex: {
          models: { priced: { price: { input: 1, output: 1 } } }
        }
      },
      warn: () => {}
    });
    const model = buildCompareModel({
      catalog,
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({
              runner: 'codex',
              usage_segments: [
                {
                  model: 'priced',
                  usage: { input_tokens: 1_000_000, output_tokens: 0 }
                },
                {
                  model: 'known-unpriced',
                  usage: { input_tokens: 10, output_tokens: 0 }
                }
              ]
            })
          ]
        })
      ]
    });

    expect(rowsOf(model)[0].usage).toMatchObject({
      total_cost_usd: 1,
      unpriced_leg_count: 1,
      partial: true,
      partial_reasons: ['price_unknown']
    });
    expect(model.groups[0].cost_usd).toMatchObject({
      median: 1,
      partial_count: 1
    });
  });
});

describe('worker/compare-projection pass^k', () => {
  test('is the share of beads whose first k judged attempts all passed', () => {
    const rows = [
      { bead_id: 'UI-1', verify: 'pass', finished_at: 1 },
      { bead_id: 'UI-1', verify: 'pass', finished_at: 2 },
      { bead_id: 'UI-2', verify: 'pass', finished_at: 1 },
      { bead_id: 'UI-2', verify: 'fail', finished_at: 2 }
    ];

    expect(passCaret(/** @type {any} */ (rows))).toEqual({ k: 2, value: 0.5 });
  });

  test('is null when some bead was judged only once', () => {
    const rows = [
      { bead_id: 'UI-1', verify: 'pass', finished_at: 1 },
      { bead_id: 'UI-1', verify: 'pass', finished_at: 2 },
      { bead_id: 'UI-2', verify: 'pass', finished_at: 1 }
    ];

    expect(passCaret(/** @type {any} */ (rows))).toBeNull();
  });

  test('ignores 미상 rows when counting the repeats', () => {
    const rows = [
      { bead_id: 'UI-1', verify: 'pass', finished_at: 1 },
      { bead_id: 'UI-1', verify: null, finished_at: 2 }
    ];

    expect(passCaret(/** @type {any} */ (rows))).toBeNull();
  });
});

describe('worker/compare-projection review attribution', () => {
  test('puts the review column on the bead LAST successful attempt only', () => {
    const stats = {
      round: 2,
      blocking: 0,
      minor: 3,
      verdict: 'APPROVE',
      anchor: SHA
    };
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({
              attempt_id: 'at-1',
              status: 'failed',
              cause: 'timeout'
            }),
            makeAttempt({ attempt_id: 'at-2', finished_at: 62_000 }),
            makeAttempt({ attempt_id: 'at-3', finished_at: 63_000 })
          ],
          issues: { 'UI-1': makeIssue({ impl_review_stats: stats }) }
        })
      ]
    });

    const by_id = Object.fromEntries(
      rowsOf(model).map((row) => [row.attempt_id, row])
    );
    expect(by_id['at-3'].review).toEqual({
      round: 2,
      blocking: 0,
      minor: 3,
      verdict: 'APPROVE',
      anchor: SHA
    });
    expect(by_id['at-2'].review).toBeNull();
    expect(by_id['at-1'].review).toBeNull();
  });

  test('keeps an earlier out-of-period session inside an in-period task', () => {
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({ attempt_id: 'at-1', started_at: 5, finished_at: 10 }),
            makeAttempt({ attempt_id: 'at-2', finished_at: 90_000 })
          ],
          issues: {
            'UI-1': makeIssue({
              impl_review_stats: {
                round: 1,
                blocking: 1,
                minor: 0,
                verdict: 'REVISE',
                anchor: SHA
              }
            })
          }
        })
      ],
      filters: { since: 50_000 }
    });

    expect(model.tasks).toHaveLength(1);
    expect(rowsOf(model).map((row) => row.attempt_id)).toEqual([
      'at-2',
      'at-1'
    ]);
    expect(model.tasks[0].session_count).toBe(2);
    expect(model.tasks[0].review?.blocking).toBe(1);
  });
});

describe('worker/compare-projection filters', () => {
  test('preserves Worker history and reports an incomplete snapshot when collection fails', async () => {
    const root_dir = '/repo/one';
    const attempt = makeAttempt({ observation_checked: true });
    const model = await prepareCompareSnapshot(
      {},
      {
        roots: [root_dir],
        queueStore: {
          snapshot: () => ({ attempts: { 'at-1': attempt } }),
          readAttemptsForBead: () => [attempt]
        },
        peek: () => null,
        requestSnapshot: async () => ({ ok: false }),
        presets: [],
        catalog: null,
        observations: createWorkerSessionObservationStore()
      }
    );

    expect(model).toMatchObject({
      warnings: ['workspace_snapshot_incomplete'],
      tasks: [{ bead_id: 'UI-1', session_count: 1 }]
    });
  });

  test.each([false, true])('bounds Claude work, resume=%s', async (resume) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-claude-'));
    const file = path.join(dir, 'sample.jsonl');
    const sessionId = 'claude-sample';
    const session_ref = `claude:${sessionId}@test`;
    const exec_receipt = `main:bead@${SHA}`;
    /**
     * @param {number} at
     * @param {string} id
     * @param {number} input_tokens
     * @param {string} effort
     * @param {any[]} [content]
     */
    const assistant = (at, id, input_tokens, effort, content = []) => ({
      type: 'assistant',
      sessionId,
      cwd: dir,
      timestamp: new Date(at).toISOString(),
      effort,
      message: {
        id,
        model: 'claude-opus-5-5',
        content,
        usage: {
          input_tokens,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0
        }
      }
    });
    /**
     * @param {number} at
     * @param {string} id
     * @param {any} evidence
     */
    const result = (at, id, evidence) => ({
      type: 'user',
      sessionId,
      timestamp: new Date(at).toISOString(),
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            is_error: false,
            content: JSON.stringify(evidence)
          }
        ]
      }
    });
    /**
     * @param {string} id
     * @param {string} command
     */
    const call = (id, command) => [
      { type: 'tool_use', id, name: 'Bash', input: { command } }
    ];
    const rows = [
      assistant(0, 'design', 100, 'max'),
      assistant(
        1000,
        'claim',
        100,
        'max',
        call('claim', 'bd update UI-1 --status in_progress --json')
      ),
      result(2000, 'claim', {
        id: 'UI-1',
        status: 'in_progress',
        metadata: { session_ref }
      }),
      assistant(2500, 'write', 2, 'medium'),
      assistant(2500, 'write', 2, 'medium'),
      assistant(
        3000,
        'receipt',
        3,
        'high',
        call(
          'receipt',
          `python3 write-exec-receipt.py --bead UI-1 --receipt main:bead --repo ${dir}`
        )
      ),
      result(4000, 'receipt', {
        bead: 'UI-1',
        session_ref,
        exec_receipt,
        head: SHA
      }),
      assistant(
        4300,
        'review',
        4,
        'high',
        call('review', 'python3 record-review.py --bead UI-1 --review final')
      ),
      result(5000, 'review', {
        bead: 'UI-1',
        anchor: SHA,
        impl_review: `self@${SHA}`,
        verdict: 'APPROVE'
      }),
      assistant(6000, 'merge', 100, 'max'),
      ...(resume
        ? [
            assistant(
              7000,
              'resume',
              100,
              'max',
              call('resume', 'bd update UI-1 --status in_progress --json')
            ),
            result(8000, 'resume', {
              id: 'UI-1',
              status: 'in_progress',
              metadata: { session_ref }
            }),
            assistant(9000, 'unfinished', 1000, 'max')
          ]
        : [])
    ];
    fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n'));
    try {
      const model = await prepareCompareSnapshot(
        resume ? {} : { since: 4500, until: 5100 },
        {
          workspaces: [
            makeWorkspace({
              root_dir: dir,
              issues: {
                'UI-1': makeIssue({
                  status: 'closed',
                  session_ref,
                  exec_receipt
                })
              }
            })
          ],
          presets: [],
          catalog: null,
          direct: { locate: async () => file }
        }
      );

      expect(model.tasks).toMatchObject([
        {
          session_count: 1,
          finished_at: 5000,
          duration_ms: 3000,
          model_pair: 'opus 직접 구현',
          effort_combo: '여러 강도',
          usage: { tokens: 12 }
        }
      ]);
    } finally {
      removeTempDir(dir);
    }
  });

  test('shows an undated completed agy interval only in an unrestricted comparison', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-agy-'));
    const file = path.join(dir, 'sample.jsonl');
    const conversation_id = 'agy-sample';
    const session_ref = `agy:${conversation_id}@test`;
    const exec_receipt = `main:bead@${SHA}`;
    /**
     * @param {number} step_index
     * @param {string} id
     * @param {string} CommandLine
     */
    const planner = (step_index, id, CommandLine) => ({
      conversation_id,
      step_index,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-pro',
      tool_calls: [{ id, name: 'run_command', args: { CommandLine, Cwd: dir } }]
    });
    /**
     * @param {string} tool_call_id
     * @param {any} evidence
     */
    const result = (tool_call_id, evidence) => ({
      conversation_id,
      type: 'GENERIC',
      status: 'DONE',
      tool_call_id,
      content: { exit_code: 0, stdout: JSON.stringify(evidence) }
    });
    fs.writeFileSync(
      file,
      [
        planner(1, 'claim', 'bd update UI-1 --status in_progress --json'),
        result('claim', {
          id: 'UI-1',
          status: 'in_progress',
          metadata: { session_ref }
        }),
        planner(
          3,
          'receipt',
          `python3 write-exec-receipt.py --bead UI-1 --receipt main:bead --repo ${dir}`
        ),
        result('receipt', {
          bead: 'UI-1',
          session_ref,
          exec_receipt,
          head: SHA
        })
      ]
        .map((row) => JSON.stringify(row))
        .join('\n')
    );
    const options = {
      workspaces: [
        makeWorkspace({
          root_dir: dir,
          issues: {
            'UI-1': makeIssue({ status: 'closed', session_ref, exec_receipt })
          }
        })
      ],
      presets: [],
      catalog: null,
      direct: { locate: async () => file }
    };
    try {
      const all = await prepareCompareSnapshot({}, options);
      const dated = await prepareCompareSnapshot({ until: 10000 }, options);

      expect(all.tasks).toMatchObject([
        {
          finished_at: null,
          duration_ms: null,
          model_pair: 'gemini-4-pro 직접 구현',
          effort_combo: '미기록',
          usage: null
        }
      ]);
      expect(dated.tasks).toEqual([]);
    } finally {
      removeTempDir(dir);
    }
  });

  test('loads a cold workspace generation and counts only the confirmed direct Codex interval', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-direct-'));
    const session_id = 'sample-direct-session';
    const ref = `codex:${session_id}@test`;
    const receipt = `main:quick_fix_default@${SHA}`;
    const file = path.join(dir, 'direct.jsonl');
    const issue = {
      ...makeIssue(),
      id: 'UI-1',
      status: 'closed',
      metadata: {
        route: 'quick_fix',
        session_ref: `${ref}; ${ref}`,
        exec_receipt: receipt
      }
    };
    /** @type {Record<string, any>[]} */
    const records = [
      { type: 'session_meta', payload: { id: session_id, cwd: dir } },
      {
        type: 'turn_context',
        payload: {
          turn_id: 'turn',
          model: 'gpt-6.2-sol',
          effort: 'high',
          cwd: dir
        }
      },
      ...[0, 2, 4, 6].map((index) => ({
        type: 'token_usage_record',
        timestamp: new Date(index * 1000).toISOString(),
        payload: {
          turn_id: 'turn',
          thread_id: session_id,
          model: 'gpt-6.2-sol',
          response_id: `r${index}`,
          usage: { input_tokens: index, output_tokens: 0 }
        }
      })),
      ...[
        [
          'claim',
          `bd update UI-1 --status in_progress --set-metadata session_ref=${ref} --json`,
          { id: 'UI-1', status: 'in_progress', metadata: { session_ref: ref } }
        ],
        [
          'receipt',
          `python3 write-exec-receipt.py --bead UI-1 --receipt main:quick_fix_default --repo ${dir}`,
          {
            bead: 'UI-1',
            head: SHA,
            exec_receipt: receipt,
            session_ref: ref,
            session_ref_readback: ref
          }
        ]
      ].flatMap(([call_id, cmd, result], index) => [
        {
          type: 'response_item',
          timestamp: new Date((index * 4 + 0.5) * 1000).toISOString(),
          payload: {
            type: 'function_call',
            name: 'exec_command',
            call_id,
            arguments: JSON.stringify({ cmd, workdir: dir })
          }
        },
        {
          type: 'response_item',
          timestamp: new Date((index * 4 + 1) * 1000).toISOString(),
          payload: {
            type: 'function_call_output',
            call_id,
            output: `Process exited with code 0\nOutput:\n${JSON.stringify(result)}`
          }
        }
      ])
    ];
    records.sort((a, b) =>
      String(a.timestamp ?? '').localeCompare(String(b.timestamp ?? ''))
    );
    fs.writeFileSync(
      file,
      records.map((row) => JSON.stringify(row)).join('\n')
    );
    try {
      const model = await prepareCompareSnapshot(
        {},
        {
          roots: [dir],
          queueStore: { snapshot: () => ({}), readAttemptsForBead: () => [] },
          peek: () => null,
          requestSnapshot: async () => ({
            ok: true,
            snapshot: { id_index: new Map([[issue.id, issue]]) }
          }),
          direct: { locate: async () => file },
          presets: [],
          catalog: null
        }
      );

      expect(model.tasks).toMatchObject([
        {
          bead_id: 'UI-1',
          session_count: 1,
          duration_ms: 4000,
          model_pair: 'sol 직접 구현',
          effort_combo: 'high',
          usage: { tokens: 6 }
        }
      ]);
    } finally {
      removeTempDir(dir);
    }
  });

  test('recovers model versions from a checked attempt log without changing usage', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-model-'));
    const file = path.join(dir, 'attempt.jsonl.gz');
    const attempt = makeAttempt({
      log_path: file,
      session_id: 'sample-session',
      model: 'opus',
      receipt_check: VERIFIED_MAIN,
      observation_checked: true,
      usage_segments: [
        {
          model: 'opus',
          provider: 'claude',
          turn_id: 'at-1',
          usage: { input_tokens: 7, total_cost_usd: 3 }
        }
      ]
    });
    /**
     * @param {string} id
     * @param {string} model
     * @param {string} sessionId
     */
    const assistant = (id, model, sessionId) =>
      JSON.stringify({
        type: 'assistant',
        sessionId,
        message: { id, model }
      });
    const text = [
      assistant('in-run', 'claude-opus-5-5', attempt.session_id),
      assistant('foreign', 'claude-sonnet-5-1', 'foreign-session'),
      '{broken'
    ].join('\n');
    try {
      fs.writeFileSync(file, gzipSync(text));
      const workspaces = [
        makeWorkspace({ root_dir: dir, attempts: [attempt] })
      ];
      const options = {
        workspaces,
        presets: [],
        observations: createWorkerSessionObservationStore()
      };
      const before = buildCompareModel({ workspaces });

      const [first, second] = await Promise.all([
        prepareCompareSnapshot({}, options),
        prepareCompareSnapshot({}, options)
      ]);

      expect(first).toEqual(second);
      expect(first.groups[0].version_groups[0].name).toBe(
        'claude-opus-5-5 직접 구현'
      );
      expect(first.summary.cost_usd).toEqual(before.summary.cost_usd);
      expect(JSON.stringify(first)).not.toContain(file);
      expect(JSON.stringify(first)).not.toContain(attempt.session_id);
      expect(attempt.model_observations).toBeUndefined();
    } finally {
      removeTempDir(dir);
    }
  });

  test('reuses a durably folded observation without reading its transcript again', async () => {
    const prepareHistorical = vi.fn(async () => null);
    const attempt = makeAttempt({
      runner: 'codex',
      observation_checked: true,
      usage_segments: [
        { model: 'sol', usage: { input_tokens: 40, output_tokens: 4 } }
      ]
    });

    const model = await prepareCompareSnapshot(
      {},
      {
        workspaces: [makeWorkspace({ attempts: [attempt] })],
        observations: /** @type {any} */ ({
          prepareHistorical,
          get: () => ({ usage_segments: [] })
        }),
        presets: [],
        catalog: null
      }
    );

    expect(prepareHistorical).not.toHaveBeenCalled();
    expect(rowsOf(model)[0].usage.tokens).toBe(44);
  });

  test('prepares ended attempts before projecting comparison rows', async () => {
    const attempt = makeAttempt({
      runner: 'codex',
      model: 'gpt-5.6-sol',
      session_id: 'history-session'
    });
    const prepared = {
      usage_segments: [
        {
          runtime: 'codex',
          role: 'parent',
          model: 'gpt-5.6-sol',
          usage: { input_tokens: 40, output_tokens: 4 }
        }
      ]
    };
    const prepareHistorical = vi.fn(async () => prepared);
    const observations = {
      prepareHistorical,
      get: () => prepared
    };

    const model = await prepareCompareSnapshot(
      {},
      {
        workspaces: [
          makeWorkspace({
            attempts: [attempt],
            issues: { 'UI-1': makeIssue() }
          })
        ],
        observations: /** @type {any} */ (observations),
        presets: [],
        catalog: null
      }
    );

    expect(rowsOf(model)[0].usage.tokens).toBe(44);
    expect(prepareHistorical).toHaveBeenCalledTimes(1);
  });

  test('keeps durable Codex usage when fresh history preparation returns no supplement', async () => {
    const attempt = makeAttempt({
      runner: 'codex',
      session_id: 'history-session',
      usage_segments: [
        { model: 'sol', usage: { input_tokens: 40, output_tokens: 4 } }
      ]
    });

    const model = await prepareCompareSnapshot(
      {},
      {
        workspaces: [makeWorkspace({ attempts: [attempt] })],
        observations: /** @type {any} */ ({
          prepareHistorical: async () => null,
          get: () => ({
            usage_segments: [
              { model: 'sol', usage: { input_tokens: 90, output_tokens: 9 } }
            ]
          })
        }),
        presets: [],
        catalog: null
      }
    );

    expect(rowsOf(model)[0].usage.tokens).toBe(44);
  });

  test('does not prepare an ended attempt excluded by compare filters', async () => {
    const prepareHistorical = vi.fn(async () => null);

    await prepareCompareSnapshot(
      { root_dirs: ['/repo/two'] },
      {
        workspaces: [
          makeWorkspace({
            attempts: [makeAttempt({ runner: 'codex', session_id: 's1' })],
            issues: { 'UI-1': makeIssue() }
          })
        ],
        observations: /** @type {any} */ ({
          prepareHistorical,
          get: () => null
        }),
        presets: [],
        catalog: null
      }
    );

    expect(prepareHistorical).not.toHaveBeenCalled();
  });

  test('prepares and counts an out-of-period session of an in-period task', async () => {
    /** @type {Record<string, any>} */
    const prepared = {
      early: {
        usage: { input_tokens: 1, total_cost_usd: 3 },
        // Shape of a real usage leg record (receipt, session, turn, usage).
        usage_legs: [
          {
            receipt_id: 'ui-1-implementation-review-1',
            provider: 'claude',
            role: 'review-consult',
            session_id: 's-early',
            turn_id: 't-early',
            model: 'opus',
            effort: 'high',
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              reasoning_output_tokens: 0
            },
            completed_at: '2026-12-01T00:00:00Z'
          }
        ]
      },
      late: { usage: { input_tokens: 1, total_cost_usd: 1 } }
    };
    const prepareHistorical = vi.fn(async () => null);

    const model = await prepareCompareSnapshot(
      { since: 50 },
      {
        workspaces: [
          makeWorkspace({
            attempts: [
              makeAttempt({
                attempt_id: 'early',
                started_at: 0,
                finished_at: 10
              }),
              makeAttempt({
                attempt_id: 'late',
                started_at: 60,
                finished_at: 100
              })
            ],
            issues: { 'UI-1': makeIssue() }
          })
        ],
        observations: /** @type {any} */ ({
          prepareHistorical,
          get: (/** @type {string} */ _root, /** @type {string} */ id) =>
            prepared[id] ?? null
        }),
        presets: [],
        catalog: null
      }
    );

    expect(prepareHistorical).toHaveBeenCalledTimes(2);
    expect(model.tasks[0]).toMatchObject({
      session_count: 2,
      reviewer: 'opus · high',
      usage: { total_cost_usd: 4 }
    });
  });

  test('narrows tasks by orchestrator while keeping the option counts', () => {
    const attempts = [
      makeAttempt({ bead_id: 'UI-opus', attempt_id: 'a1' }),
      makeAttempt({
        bead_id: 'UI-sol',
        attempt_id: 'a2',
        model: 'gpt-5.6-sol'
      })
    ];

    const all = projectAttempts(attempts);
    const picked = projectAttempts(attempts, {}, { orchestrators: ['opus'] });

    expect(picked.tasks.map((task) => task.bead_id)).toEqual(['UI-opus']);
    expect(picked.filter_options.orchestrators).toEqual(
      all.filter_options.orchestrators
    );
    expect(
      picked.filter_options.orchestrators
        .map((/** @type {any} */ option) => `${option.name}:${option.count}`)
        .sort()
    ).toEqual(['opus:1', 'sol:1']);
  });

  test('narrows tasks by reviewer', () => {
    const model = projectAttempts(
      [
        makeAttempt({ bead_id: 'UI-1', attempt_id: 'a1' }),
        makeAttempt({ bead_id: 'UI-2', attempt_id: 'a2' })
      ],
      { issues: { 'UI-1': makeIssue({ impl_review: `codex@${SHA}` }) } },
      { reviewers: ['리뷰 기록 없음'] }
    );

    expect(model.tasks.map((task) => task.bead_id)).toEqual(['UI-2']);
  });

  test('normalizes orchestrator and reviewer picks into deduplicated lists', () => {
    const filters = normalizeCompareFilters({
      orchestrators: ['opus', 'opus', 3, 'sol'],
      reviewers: 'codex'
    });

    expect(filters).toMatchObject({
      orchestrators: ['opus', 'sol'],
      reviewers: []
    });
  });

  test('drops an include_bench filter from the normalized filters', () => {
    const filters = normalizeCompareFilters({ include_bench: true });

    expect(filters).not.toHaveProperty('include_bench');
  });

  test('keeps a bench-labelled bead as an ordinary row', () => {
    const workspace = makeWorkspace({
      attempts: [makeAttempt()],
      issues: { 'UI-1': makeIssue({ labels: ['bench'] }) }
    });

    const tasks = buildCompareModel({ workspaces: [workspace] }).tasks;

    expect(tasks).toHaveLength(1);
    expect(tasks[0].bead_id).toBe('UI-1');
  });

  test('omits the experiment fields from the model', () => {
    const workspace = makeWorkspace({
      attempts: [makeAttempt({ bench_verify: { ok: true } })],
      issues: { 'UI-1': makeIssue({ labels: ['bench'] }) }
    });

    const model = buildCompareModel({
      workspaces: [workspace],
      filters: { include_bench: true }
    });

    expect(model).not.toHaveProperty('bench_rows');
    expect(rowsOf(model)[0]).not.toHaveProperty('is_bench');
    expect(rowsOf(model)[0].verify).toBeNull();
  });

  test('filters by workspace and route while ignoring issue type', () => {
    const workspaces = [
      makeWorkspace({
        attempts: [makeAttempt()],
        issues: { 'UI-1': makeIssue({ issue_type: 'bug', route: 'quick_fix' }) }
      }),
      makeWorkspace({
        root_dir: '/repo/two',
        name: 'two',
        attempts: [makeAttempt({ attempt_id: 'at-2', bead_id: 'UI-2' })],
        issues: {
          'UI-2': makeIssue({ issue_type: 'task', route: 'spec_backed' })
        }
      })
    ];

    expect(
      buildCompareModel({ workspaces, filters: { root_dirs: ['/repo/two'] } })
        .tasks
    ).toHaveLength(1);
    expect(
      buildCompareModel({ workspaces, filters: { issue_types: ['bug'] } }).tasks
    ).toHaveLength(2);
    expect(
      buildCompareModel({ workspaces, filters: { routes: ['full_plan'] } })
        .tasks
    ).toEqual([]);
  });

  test('bounds the period on finished_at', () => {
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({
          attempts: [
            makeAttempt({
              attempt_id: 'at-old',
              bead_id: 'UI-old',
              finished_at: 10
            }),
            makeAttempt({
              attempt_id: 'at-new',
              bead_id: 'UI-new',
              finished_at: 100_000
            })
          ]
        })
      ],
      filters: { since: 1_000 }
    });

    expect(model.tasks.map((task) => task.bead_id)).toEqual(['UI-new']);
  });

  test('excludes a row exactly at the upper bound', () => {
    const model = projectAttempts(
      [makeAttempt({ finished_at: 100 })],
      {},
      { until: 100 }
    );

    expect(rowsOf(model)).toEqual([]);
  });

  test('keeps a row immediately before the upper bound', () => {
    const model = projectAttempts(
      [makeAttempt({ finished_at: 99 })],
      {},
      { until: 100 }
    );

    expect(rowsOf(model)).toHaveLength(1);
  });

  test('filters with an upper bound and no lower bound', () => {
    const model = projectAttempts(
      [
        makeAttempt({
          attempt_id: 'inside',
          bead_id: 'UI-in',
          finished_at: 99
        }),
        makeAttempt({
          attempt_id: 'outside',
          bead_id: 'UI-out',
          finished_at: 101
        })
      ],
      {},
      { until: 100 }
    );

    expect(model.tasks.map((task) => task.bead_id)).toEqual(['UI-in']);
  });

  test('excludes a row without finished_at when only an upper bound is set', () => {
    const model = projectAttempts(
      [makeAttempt({ finished_at: null })],
      {},
      { until: 100 }
    );

    expect(rowsOf(model)).toEqual([]);
  });
});

describe('direct implementation evidence', () => {
  test('uses explicit repository arguments for Bead updates and receipts despite the shell directory', async () => {
    await withDirectCodex(async ({ source, run, issue, root_dir }) => {
      source.turn(1000, 'first');
      source.tool(
        2000,
        `cd /tmp && bd -C '${root_dir}' update UI-1 --status in_progress --json`,
        {
          id: 'UI-1',
          status: 'in_progress',
          metadata: { session_ref: source.ref }
        }
      );
      source.tokens(3000, 'implementation', 5);
      source.tool(
        4000,
        `cd /tmp && python3 write-exec-receipt.py --bead UI-1 --receipt main:bead --repo '${root_dir}'`,
        {
          bead: 'UI-1',
          head: SHA,
          exec_receipt: `main:bead@${SHA}`,
          session_ref: source.ref
        }
      );
      const model = await run({ issues: { 'UI-1': issue() } });

      expect(model.tasks).toMatchObject([
        { bead_id: 'UI-1', finished_at: 4000, usage: { tokens: 5 } }
      ]);
    });
  });

  test.each(
    /** @type {const} */ ([
      'foreign explicit repository',
      'conflicting explicit repositories',
      'unverified subdirectory',
      'unverified external worktree',
      'conflicting shell directories'
    ])
  )('keeps the claim unconfirmed with %s', async (kind) => {
    await withDirectCodex(async ({ source, run, issue, root_dir }) => {
      source.turn(1000, 'first');
      const update = 'update UI-1 --status in_progress --json';
      const commands = {
        'foreign explicit repository': `cd '${root_dir}' && bd -C /other ${update}`,
        'conflicting explicit repositories': `bd -C '${root_dir}' ${update} && bd -C /other ${update}`,
        'unverified subdirectory': `cd '${root_dir}/unverified' && bd ${update}`,
        'unverified external worktree': `cd /other/UI-1 && bd ${update}`,
        'conflicting shell directories': `cd '${root_dir}' && cd /other && bd ${update}`
      };
      source.tool(2000, commands[kind], {
        id: 'UI-1',
        status: 'in_progress',
        metadata: { session_ref: source.ref }
      });
      source.tokens(3000, 'implementation', 5);
      source.complete(4000);
      const model = await run({ issues: { 'UI-1': issue() } });

      expect(model.tasks).toEqual([]);
    });
  });

  test('leaves an interval open when its receipt explicitly targets another repository', async () => {
    await withDirectCodex(async ({ source, run, issue, root_dir }) => {
      source.turn(1000, 'first');
      source.claim(2000);
      source.tokens(3000, 'implementation', 5);
      source.tool(
        4000,
        `cd '${root_dir}' && python3 write-exec-receipt.py --bead UI-1 --receipt main:bead --repo /other`,
        {
          bead: 'UI-1',
          head: SHA,
          exec_receipt: `main:bead@${SHA}`,
          session_ref: source.ref
        }
      );
      const model = await run({ issues: { 'UI-1': issue() } });

      expect(model.tasks).toEqual([]);
    });
  });

  test('extends a Codex interval through the same commit’s implementation review', async () => {
    await withDirectCodex(async ({ source, run, issue }) => {
      source.turn(1000, 'implementation');
      source.claim(2000);
      source.tokens(3000, 'implementation', 5);
      source.complete(4000);
      source.turn(4500, 'review');
      source.tokens(5000, 'review', 7);
      source.tool(6000, 'python3 record-review.py --bead UI-1 --review final', {
        bead: 'UI-1',
        anchor: SHA,
        impl_review: `self@${SHA}`,
        verdict: 'APPROVE'
      });
      source.tokens(7000, 'post-implementation', 100);
      const model = await run(
        { issues: { 'UI-1': issue() } },
        { since: 5900, until: 6100 }
      );

      expect(model.tasks).toMatchObject([
        {
          session_count: 1,
          finished_at: 6000,
          duration_ms: 4000,
          usage: { tokens: 12 }
        }
      ]);
    });
  });

  test('combines distinct direct and Worker sessions in the same model group', async () => {
    await withDirectCodex(async (fixture) => {
      const { source, run, issue } = fixture;
      source.turn(1000, 'first');
      source.claim(2000);
      source.tokens(3000, 'r1', 5);
      source.complete(4000);
      const model = await run({
        attempts: [
          makeAttempt({
            bead_id: 'UI-2',
            runner: 'codex',
            model: 'gpt-6.2-sol',
            effort: 'high',
            receipt_check: VERIFIED_MAIN,
            observation_checked: true,
            started_at: 5000,
            finished_at: 7000,
            usage_segments: [
              {
                model: 'gpt-6.2-sol',
                usage: { input_tokens: 7, output_tokens: 0 }
              }
            ]
          })
        ],
        issues: { 'UI-1': issue(), 'UI-2': makeIssue() }
      });

      expect(model.groups).toMatchObject([
        { name: 'sol 직접 구현', n: 2, session_count: 2 }
      ]);
    });
  });

  test('keeps a partially overlapping direct interval and gives shared responses to Worker', async () => {
    await withDirectCodex(async ({ source, run, issue }) => {
      source.turn(1000, 'first');
      source.claim(2000);
      source.tokens(3000, 'r1', 5);
      source.tokens(5000, 'r2', 9);
      source.complete(6000);
      const model = await run({
        attempts: [
          makeAttempt({
            bead_id: 'UI-2',
            runner: 'codex',
            session_id: source.id,
            observation_checked: true,
            started_at: 500,
            finished_at: 3500,
            usage_segments: [
              {
                turn_id: 'first',
                observed_from: 3000,
                observed_through: 3000,
                model: 'gpt-6.2-sol',
                usage: { input_tokens: 5, output_tokens: 0 }
              }
            ]
          })
        ],
        issues: { 'UI-1': issue(), 'UI-2': makeIssue() }
      });

      expect(model.tasks).toMatchObject([
        {
          bead_id: 'UI-1',
          duration_ms: 4000,
          usage: { tokens: 9, partial: true }
        },
        { bead_id: 'UI-2', usage: { tokens: 5 } }
      ]);
    });
  });

  test('preserves separated runs of the same conversation and drops the exact Worker duplicate', async () => {
    await withDirectCodex(async ({ source, run, issue }) => {
      source.turn(1000, 'first');
      source.claim(2000);
      source.tokens(3000, 'r1', 5);
      source.complete(4000);
      source.turn(5000, 'resumed', 'gpt-6.2-astra', 'medium');
      source.claim(6000);
      source.tokens(7000, 'r2', 9);
      source.complete(8000);
      source.turn(9000, 'unfinished');
      source.claim(10000);
      source.tokens(11000, 'out', 1000);
      const model = await run(
        {
          attempts: [
            makeAttempt({
              runner: 'codex',
              session_id: source.id,
              observation_checked: true,
              started_at: 2000,
              finished_at: 4000,
              model: 'gpt-6.2-sol',
              effort: 'high',
              receipt_check: null,
              usage_segments: [
                {
                  model: 'gpt-6.2-sol',
                  usage: { input_tokens: 5, output_tokens: 0 }
                }
              ]
            })
          ],
          issues: {
            'UI-1': issue({ session_ref: `${source.ref}; ${source.ref}` })
          }
        },
        { since: 7900, until: 8100 }
      );

      expect(model.tasks).toMatchObject([
        {
          session_count: 2,
          duration_ms: 4000,
          finished_at: 8000,
          orchestrator: '여러 오케스트레이터',
          effort_combo: '여러 강도',
          usage: { tokens: 14 }
        }
      ]);
    });
  });

  test('does not extend the interval through landing and still preserves first and final review evidence', async () => {
    await withDirectCodex(async ({ source, run, issue }) => {
      const pr_url = 'https://github.com/sample/project/pull/10';
      source.turn(1000, 'first');
      source.claim(2000);
      source.tokens(3000, 'r1', 5);
      source.complete(4000);
      source.tool(5000, 'gh pr create --base main', pr_url);
      source.tokens(6000, 'review', 50);
      source.tool(7000, 'python3 record-review.py --bead UI-1 --review final', {
        bead: 'UI-1',
        anchor: SHA,
        impl_review: `self@${SHA}`,
        verdict: 'APPROVE'
      });
      const model = await run({
        issues: {
          'UI-1': issue({
            pr_url,
            impl_review_first: `codex:b1/m2:c3/p1/x0:REVISE@${SHA}`,
            impl_review: `self@${SHA}`,
            impl_review_stats: {
              round: 2,
              blocking: 0,
              minor: 0,
              verdict: 'APPROVE',
              anchor: SHA
            }
          })
        },
        merge_observations: { 'UI-1': { pr_url, merge_sha: 'b'.repeat(40) } }
      });

      expect(model.tasks).toMatchObject([
        {
          finished_at: 4000,
          outcome: { kind: 'landed', pr_url },
          usage: { tokens: 5 },
          first_review: { verdict: 'revise', reviewer: 'codex' },
          review: { verdict: 'APPROVE' }
        }
      ]);
    });
  });

  test('omits usage and duration for two Beads that shared an unassigned turn', async () => {
    await withDirectCodex(async ({ source, run, issue }) => {
      source.turn(1000, 'shared');
      source.claim(2000);
      source.claim(3000, 'UI-2');
      source.tokens(4000, 'shared-response', 99);
      source.complete(5000);
      source.complete(6000, 'UI-2');
      const model = await run({ issues: { 'UI-1': issue(), 'UI-2': issue() } });

      expect(model.tasks).toMatchObject([
        { bead_id: 'UI-2', duration_ms: null, usage: null },
        { bead_id: 'UI-1', duration_ms: null, usage: null }
      ]);
    });
  });

  test('does not count an earlier end when the same task finished again after the requested period', async () => {
    await withDirectCodex(async ({ makeSource, run, issue }) => {
      const at = Date.UTC(2026, 11, 1);
      const first = makeSource('first-session');
      first.turn(at - 10000, 'first');
      first.claim(at - 9000);
      first.complete(at - 5000);
      const second = makeSource(
        `${at
          .toString(16)
          .padStart(12, '0')
          .replace(/^(.{8})(.{4})$/u, '$1-$2')}-7001-8000-000000000001`
      );
      second.turn(at + 1000, 'second');
      second.claim(at + 2000);
      second.complete(at + 3000);
      const model = await run(
        {
          issues: {
            'UI-1': issue({ session_ref: `${first.ref}; ${second.ref}` })
          }
        },
        { until: at }
      );

      expect(model.tasks).toEqual([]);
    });
  });

  test('refreshes a damaged or replaced source and counts only committed, owned response records', async () => {
    await withDirectCodex(async ({ source, run, issue }) => {
      const input = { issues: { 'UI-1': issue() } };
      source.turn(1000, 'first');
      source.claim(2000);
      source.tokens(3000, 'r1', 0);
      source.tokens(3200, 'copied', 999, 'other-session');
      source.push({
        type: 'event_msg',
        timestamp: new Date(3300).toISOString(),
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 9999 } }
        }
      });
      source.complete(4000, 'UI-1', 'b'.repeat(40));
      const mismatched = await run(input);
      source.complete(5000);
      const recovered = await run(input);
      const missing = await run(input, {}, async () => null);

      expect(mismatched.tasks).toEqual([]);
      expect(recovered.tasks).toMatchObject([
        { finished_at: 5000, usage: { tokens: 0 } }
      ]);
      expect(missing.tasks).toEqual([]);
    });
  });

  test('counts a fork only from its own claim after creation', async () => {
    await withDirectCodex(async ({ makeSource, run, issue }) => {
      const at = Date.UTC(2026, 11, 1);
      const fork = makeSource(
        `${at
          .toString(16)
          .padStart(12, '0')
          .replace(/^(.{8})(.{4})$/u, '$1-$2')}-7001-8000-000000000002`
      );
      fork.turn(at - 10000, 'copied');
      fork.claim(at - 9000);
      fork.tokens(at - 8000, 'copied', 1000);
      fork.complete(at - 7000);
      fork.turn(at + 1000, 'new');
      fork.claim(at + 2000);
      fork.tokens(at + 3000, 'new', 12);
      fork.complete(at + 4000);
      const model = await run({
        issues: { 'UI-1': issue({ session_ref: fork.ref }) }
      });

      expect(model.tasks).toMatchObject([
        { session_count: 1, duration_ms: 2000, usage: { tokens: 12 } }
      ]);
    });
  });

  test.each(['complete', 'partial', 'unavailable'])(
    'checks the direct readback against the %s unit plan',
    async (kind) => {
      await withDirectCodex(async ({ source, run, issue, root_dir }) => {
        const value =
          'one:delegated:gpt-6.3-astra:high@' +
          'b'.repeat(40) +
          '; two:main:bead@' +
          SHA;
        source.turn(1000, 'one');
        source.claim(2000);
        source.tool(
          3000,
          `python3 write-exec-receipt.py --bead UI-1 --receipt "${value}" --repo ${root_dir}`,
          {
            bead: 'UI-1',
            head: SHA,
            exec_receipt: value,
            session_ref: source.ref
          }
        );

        const result = await run({
          issues: {
            'UI-1': issue({
              exec_receipt: value,
              unit_plan:
                kind === 'unavailable'
                  ? null
                  : 'split | one:first; two:second' +
                    (kind === 'partial' ? '; three:third' : '')
            })
          }
        });

        expect(result.tasks).toMatchObject([
          {
            attribution: {
              status: kind === 'complete' ? 'mixed' : 'unconfirmed',
              implementers: kind === 'complete' ? ['astra', 'sol'] : []
            }
          }
        ]);
      });
    }
  );

  test('selects the sole completed receipt-matched child when an equally configured review child also ran', async () => {
    await withDirectCodex(async ({ makeSource, run, issue }) => {
      const at = Date.UTC(2026, 11, 1);
      const root = makeSource('root-session', undefined, undefined, at);
      const actor = 'delegated:gpt-6.2-sol:xhigh';
      root.turn(at + 100, 'root');
      root.claim(at + 1000);
      root.tokens(at + 1500, 'root-first', 7);
      for (const [offset, name] of [
        [2000, 'review'],
        [3000, 'unit-01']
      ]) {
        const created = at + Number(offset);
        const id = `${created
          .toString(16)
          .padStart(12, '0')
          .replace(/^(.{8})(.{4})$/u, '$1-$2')}-7001-8000-000000000003`;
        root.event(created - 100, 'response_item', {
          type: 'function_call',
          name: 'spawn_agent',
          call_id: `spawn-${offset}`,
          arguments: JSON.stringify({ task_name: name, model: 'gpt-6.2-sol' })
        });
        const child = makeSource(id, root.id, `/root/${name}`, created);
        child.turn(created + 100, `child-${offset}`, 'gpt-6.2-sol', 'xhigh');
        child.tokens(created + 200, `child-response-${offset}`, 3);
        child.event(created + 300, 'event_msg', { type: 'task_complete' });
      }
      root.complete(at + 5000, 'UI-1', SHA, actor);
      const model = await run({
        issues: {
          'UI-1': issue({
            session_ref: root.ref,
            exec_receipt: `${actor}@${SHA}`
          })
        }
      });

      expect(model.tasks).toMatchObject([
        {
          model_pair: 'sol → sol',
          effort_combo: 'high → xhigh',
          usage: { tokens: 13 }
        }
      ]);
    });
  });
});

describe('implementation recovery from original Codex turns', () => {
  /** @param {{ failed?: boolean, foreign?: boolean, repaired?: boolean, unlinked?: boolean, quoted?: boolean, unchanged?: boolean, wrong_turn?: boolean, direct?: boolean, unreachable?: boolean, context_conflict?: boolean, account?: boolean, verify_only?: boolean, writer?: string }} [options] */
  async function recover(options = {}) {
    const root_dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'compare-original-')
    );
    try {
      const at = Date.UTC(2026, 11, 1, 12);
      const sessions_root = path.join(root_dir, 'sessions');
      const workspace = path.join(root_dir, 'repository');
      const cwd = path.join(workspace, '.worktrees', 'UI-1');
      /**
       * @param {number} offset
       * @param {string} type
       * @param {Record<string, any>} payload
       */
      const row = (offset, type, payload) => ({
        timestamp: new Date(at + offset).toISOString(),
        type,
        payload
      });
      /** @param {number} offset */
      const id = (offset) =>
        `${(at + offset)
          .toString(16)
          .padStart(12, '0')
          .replace(/^(.{8})(.{4})$/u, '$1-$2')}-7000-8000-000000000001`;
      const root = id(0);
      const child = id(200);
      const directory = path.join(sessions_root, codexRolloutDateDirs(at)[0]);
      fs.mkdirSync(directory, { recursive: true });
      const root_file = path.join(directory, `rollout-test-${root}.jsonl`);
      const child_file = path.join(directory, `rollout-test-${child}.jsonl`);
      /**
       * @param {number} offset
       * @param {string} turn_id
       */
      const context = (offset, turn_id) =>
        row(offset, 'turn_context', {
          turn_id,
          model: 'gpt-6.2-sol',
          effort: 'medium'
        });
      /**
       * @param {number} offset
       * @param {'started'|'interacted'} kind
       */
      const link = (offset, kind) =>
        row(offset, 'event_msg', {
          type: 'item_completed',
          item: { type: 'SubAgentActivity', agent_thread_id: child, kind }
        });
      const write_line = "p.write_text('export {};')";
      const body = options.quoted
        ? `message = """\n${write_line}\n"""`
        : options.unreachable
          ? `import sys\nsys.exit(0)\n${write_line}`
          : write_line;
      const command = `python3 - <<'PY'\nfrom pathlib import Path\np = Path('src/bounded.js')\n${body}\nPY`;
      /**
       * @param {number} offset
       * @param {string} output
       */
      const status = (offset, output) =>
        row(offset, 'event_msg', {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            status: 'completed',
            cwd: `file://${cwd}`,
            command: ['/bin/zsh', '-lc', 'git status --short'],
            exit_code: 0,
            aggregated_output: output
          }
        });
      /**
       * @param {number} offset
       * @param {string} command
       * @param {string} output
       */
      function verifyCommand(offset, command, output) {
        const call_id = 'verify-' + offset;
        return [
          row(offset, 'response_item', {
            type: 'custom_tool_call',
            name: 'exec',
            call_id,
            input:
              'text(await tools.exec_command({cmd:' +
              JSON.stringify(command) +
              '}))'
          }),
          row(offset + 1, 'event_msg', {
            type: 'item_completed',
            turn_id: 'b',
            item: {
              type: 'CommandExecution',
              id: 'command-' + offset,
              status: 'completed',
              cwd: 'file://' + cwd,
              command: ['/bin/zsh', '-lc', command],
              exit_code: 0,
              aggregated_output: output
            }
          }),
          row(offset + 2, 'response_item', {
            type: 'custom_tool_call_output',
            call_id,
            output: [
              {
                type: 'input_text',
                text: 'Script completed\nWall time 0.1 seconds\nOutput:\n'
              },
              {
                type: 'input_text',
                text: JSON.stringify({ exit_code: 0, output })
              }
            ]
          })
        ];
      }
      /**
       * @param {number} offset
       * @param {boolean} patch
       */
      function write(offset, patch) {
        const call_id = `edit-${offset}`;
        const path_to_file = path.join(
          cwd,
          offset === 400 ? 'src/parent.js' : 'src/bounded.js'
        );
        const input = patch
          ? `text(await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: ${path_to_file}\n+export {};\n*** End Patch`)}))`
          : `text(await tools.exec_command({cmd:${JSON.stringify(command)}}))`;
        return [
          row(offset, 'response_item', {
            type: 'custom_tool_call',
            name: 'exec',
            call_id,
            input
          }),
          row(offset + 1, 'event_msg', {
            type: 'item_completed',
            ...(options.wrong_turn ? { turn_id: 'other-turn' } : {}),
            item: patch
              ? {
                  type: 'FileChange',
                  id: 'nested-patch',
                  status: 'completed',
                  changes: {
                    [path_to_file]: { type: 'add', content: 'export {};' }
                  }
                }
              : {
                  type: 'CommandExecution',
                  id: 'nested-command',
                  status: 'completed',
                  cwd: `file://${cwd}`,
                  command: ['/bin/zsh', '-lc', command],
                  exit_code: 0
                }
          }),
          row(offset + 2, 'response_item', {
            type: 'custom_tool_call_output',
            call_id,
            output: [
              {
                type: 'input_text',
                text: `Script ${options.failed ? 'failed' : 'completed'}\nWall time 0.1 seconds\nOutput:\n`
              },
              {
                type: 'input_text',
                text: patch ? '{}' : '{"exit_code":0,"output":""}'
              }
            ]
          })
        ];
      }
      const root_rows = [
        row(0, 'session_meta', { id: root, cwd }),
        row(80, 'turn_context', {
          turn_id: 'initial',
          model: 'gpt-6.3-astra',
          effort: 'high'
        }),
        ...(!options.repaired ? [link(190, 'started')] : []),
        ...(options.direct ? write(400, true) : []),
        ...(options.writer
          ? [
              row(500, 'event_msg', {
                type: 'item_completed',
                thread_id: root,
                item: {
                  type: 'CommandExecution',
                  cwd: `file://${cwd}`,
                  status: 'completed',
                  exit_code: options.writer === 'failed' ? 1 : 0,
                  command: [
                    '/bin/zsh',
                    '-lc',
                    'python3 write-exec-receipt.py --bead UI-1 --receipt delegated:gpt-6.3-astra:medium --repo "$PWD"'
                  ],
                  aggregated_output: JSON.stringify({
                    bead: options.writer === 'other' ? 'UI-2' : 'UI-1',
                    head: options.writer === 'mismatch' ? 'b'.repeat(40) : SHA,
                    exec_receipt:
                      (options.writer === 'partial' ? 'one:' : '') +
                      'delegated:gpt-6.3-astra:medium@' +
                      SHA,
                    session_ref_readback: true
                  })
                }
              })
            ]
          : []),
        row(1110, 'turn_context', {
          turn_id: 'later',
          model: 'gpt-6.3-astra',
          effort: 'high'
        }),
        link(1190, options.repaired ? 'started' : 'interacted')
      ];
      const child_rows = [
        row(200, 'session_meta', {
          id: child,
          cwd,
          thread_source: 'subagent',
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: options.foreign ? id(20) : root,
                agent_path: '/root/unit_01'
              }
            }
          }
        }),
        ...(!options.repaired
          ? [
              context(210, 'a'),
              status(250, ''),
              ...write(300, false),
              status(350, options.unchanged ? '' : ' M src/bounded.js\n')
            ]
          : []),
        options.verify_only
          ? row(1210, 'turn_context', {
              turn_id: 'b',
              model: 'gpt-6.3-astra',
              effort: 'high'
            })
          : context(1210, 'b'),
        ...(options.context_conflict
          ? [
              row(1211, 'turn_context', {
                turn_id: 'b',
                model: 'gpt-6.3-astra',
                effort: 'high'
              })
            ]
          : []),
        ...(options.verify_only
          ? [
              ...verifyCommand(
                1250,
                'git status --short',
                'M  src/bounded.js\n'
              ),
              ...verifyCommand(
                1300,
                "git commit -m 'Record staged changes'",
                '[UI-1 aaaaaaa] Record staged changes\n 1 file changed, 1 insertion(+)\n'
              )
            ]
          : [
              status(1250, ''),
              ...write(1300, !!options.repaired),
              status(1350, options.unchanged ? '' : ' M src/bounded.js\n')
            ])
      ];
      fs.writeFileSync(
        root_file,
        root_rows.map((record) => JSON.stringify(record)).join('\n')
      );
      fs.writeFileSync(
        child_file,
        child_rows.map((record) => JSON.stringify(record)).join('\n')
      );
      const first = makeAttempt({
        attempt_id: 'initial',
        receipt_baseline:
          options.writer === 'partial'
            ? { unit_plan: 'split | one:a; two:b' }
            : null,
        session_id: root,
        runner: 'codex',
        codex_account: 'original-account',
        started_at: at + 100,
        finished_at: at + 900,
        status: 'waiting',
        receipt_check: null,
        usage: { input_tokens: 10, total_cost_usd: 1.25 },
        cause: 'session_recovery_wait'
      });
      const second = makeAttempt({
        attempt_id: 'later',
        session_id: root,
        runner: 'codex',
        codex_account: options.account ? 'other-account' : 'original-account',
        started_at: at + 1100,
        finished_at: at + 1900,
        receipt_check: null,
        usage: { input_tokens: 20, total_cost_usd: 2.5 },
        resumed_from: options.unlinked ? null : 'initial',
        verify_repair: !!options.repaired
      });
      const request = {
        workspaces: [
          makeWorkspace({ root_dir: workspace, attempts: [first, second] })
        ],
        presets: [],
        observations: createWorkerSessionObservationStore({
          sessionsRootFor: () => sessions_root
        })
      };
      const result = await prepareCompareSnapshot({}, request);
      return result.tasks[0];
    } finally {
      removeTempDir(root_dir);
    }
  }

  test.each(['success', 'failed', 'other', 'mismatch', 'partial'])(
    'binds the writer result only in its own Worker interval (%s)',
    async (writer) => {
      const task = await recover({ writer, unchanged: true });

      expect(
        task.sessions.map(
          (/** @type {any} */ session) => session.attribution.implementation
        )
      ).toEqual([writer === 'success' ? 'astra' : null, null]);
    }
  );

  test('attributes each successful command to the attempt that ran it across a resume', async () => {
    const task = await recover();

    expect(
      task.sessions.map(
        (/** @type {any} */ session) => session.executed.implementation_source
      )
    ).toEqual([['command'], ['command']]);
  });

  test('attributes a successful repair patch even when its outer tool returns an empty object', async () => {
    const task = await recover({ repaired: true });

    expect(task.sessions[1].executed.implementation_source).toEqual(['patch']);
  });

  test('preserves both parent and child writes when a parent turn began before its attempt', async () => {
    const task = await recover({ direct: true });

    expect(task.sessions[0].executed.implementation_source).toEqual([
      'command',
      'patch'
    ]);
    expect(task.sessions[0].version_composition).toContain('gpt-6.3-astra');
    expect(task.sessions[0].version_composition).toContain('gpt-6.2-sol');
  });

  test('rejects otherwise valid resumed writes when the previous attempt used another account', async () => {
    const task = await recover({ account: true });

    expect(
      task.sessions.map(
        (/** @type {any} */ session) => session.executed.implementation_status
      )
    ).toEqual(['confirmed', 'unconfirmed']);
  });

  test('keeps verification and commit time and cost while excluding that turn from implementation', async () => {
    const task = await recover({ verify_only: true });

    expect(task).toMatchObject({
      session_count: 2,
      duration_ms: 1600,
      usage: { total_cost_usd: 3.75 },
      impl_model: 'sol',
      sessions: [
        { executed: { implementation_status: 'confirmed' } },
        {
          duration_ms: 800,
          usage: { total_cost_usd: 2.5 },
          executed: { implementation_status: 'non_implementation', leaves: [] },
          version_composition: expect.stringContaining('검증·정리')
        }
      ]
    });
    expect(task.sessions[1].executed.direct).toBeUndefined();
  });

  test.each([
    { failed: true },
    { foreign: true },
    { unlinked: true },
    { quoted: true },
    { unchanged: true },
    { wrong_turn: true },
    { unreachable: true },
    { context_conflict: true }
  ])('rejects unproven implementation evidence with %j', async (options) => {
    const task = await recover(options);

    expect(task.sessions[1].executed.implementation_status).toBe('unconfirmed');
  });
});

test('reuses one log version and rereads it after replacement', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-version-'));
  try {
    const file = path.join(directory, 'log.jsonl');
    const attempt = { runner: 'claude', session_id: 'owned' };
    /** @param {string} model */
    const body = (model) =>
      JSON.stringify({
        type: 'assistant',
        sessionId: 'owned',
        message: { id: 'turn', model }
      });
    fs.writeFileSync(file, body('claude-opus-5-5'));
    const read = () =>
      createCompareSources().models(
        attempt,
        file,
        directory,
        false,
        true,
        true
      );
    const cold = compareTranscriptStats().body_reads;
    const [original, concurrent] = await Promise.all([read(), read()]);
    expect(concurrent).toEqual(original);
    expect(compareTranscriptStats().body_reads - cold).toBe(1);
    const before = compareTranscriptStats().body_reads;

    const warm = await read();
    const warm_reads = compareTranscriptStats().body_reads - before;
    const replacement = path.join(directory, 'replacement.jsonl');
    fs.writeFileSync(replacement, body('claude-fable-5-2'));
    fs.renameSync(replacement, file);
    const changed = await read();

    expect({ warm_reads, warm, changed: changed[0].model }).toEqual({
      warm_reads: 0,
      warm: original,
      changed: 'claude-fable-5-2'
    });
    fs.unlinkSync(file);
    expect(await read()).toEqual([]);
    fs.writeFileSync(file, body('claude-opus-5-5'));
    expect((await read())[0].model).toBe('claude-opus-5-5');
  } finally {
    removeTempDir(directory);
  }
});

test('evicts the oldest version at the shared log cache entry limit', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-limit-'));
  try {
    const attempt = { runner: 'claude', session_id: 'owned' };
    const body = JSON.stringify({
      type: 'assistant',
      sessionId: 'owned',
      message: { id: 'turn', model: 'claude-opus-5-5' }
    });
    const source = createCompareSources();
    /** @param {number} index */
    function read(index) {
      const file = path.join(directory, index + '.jsonl');
      return source.models(attempt, file, directory, false, true, true);
    }
    for (let index = 0; index < 513; index += 1) {
      fs.writeFileSync(path.join(directory, index + '.jsonl'), body);
    }
    await read(0);
    for (let index = 1; index < 513; index += 16) {
      await Promise.all(
        Array.from({ length: 16 }, (_, offset) => read(index + offset))
      );
    }
    const capped = compareTranscriptStats();

    await read(0);

    expect(capped.entries).toBe(512);
    expect(capped.bytes).toBeLessThanOrEqual(64 * 1024 * 1024);
    expect(compareTranscriptStats().body_reads - capped.body_reads).toBe(1);
  } finally {
    removeTempDir(directory);
  }
});

test('discards a pending read of a replaced log even when the new version finishes first', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-race-'));
  const file = path.join(directory, 'log.jsonl');
  /** @param {string} model */
  const record = (model) =>
    JSON.stringify({
      type: 'assistant',
      sessionId: 'owned',
      message: { id: 'turn', model }
    });
  fs.writeFileSync(file, record('claude-opus-5-5'));
  const inode = fs.statSync(file).ino;
  const original = fs.read;
  /** @type {() => void} */
  let observed = () => {};
  const reading = new Promise((resolve) => {
    observed = () => resolve(undefined);
  });
  /** @type {() => void} */
  let release = () => {};
  const read_spy = vi.spyOn(fs, 'read').mockImplementation(
    /** @type {typeof fs.read} */ (
      /** @param {[number, ...any[]]} args */
      (...args) => {
        if (fs.fstatSync(args[0]).ino !== inode) {
          return Reflect.apply(original, fs, args);
        }
        release = () => {
          release = () => {};
          Reflect.apply(original, fs, args);
        };
        observed();
        return undefined;
      }
    )
  );
  const read = () =>
    createCompareSources().models(
      { runner: 'claude', session_id: 'owned' },
      file,
      directory,
      false,
      true,
      true
    );
  try {
    const previous = read();
    await reading;
    const incoming = path.join(directory, 'new.jsonl');
    fs.writeFileSync(incoming, record('claude-fable-5-2'));
    fs.renameSync(incoming, file);
    const current = await read();
    read_spy.mockRestore();
    release();

    expect(current[0]?.model).toBe('claude-fable-5-2');
    expect(await previous).toEqual(current);
  } finally {
    read_spy.mockRestore();
    release();
    removeTempDir(directory);
  }
});

/**
 * @param {(fixture: ReturnType<typeof directCodexFixture>) => Promise<void>} check
 */
async function withDirectCodex(check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-codex-'));
  try {
    await check(directCodexFixture(dir));
  } finally {
    removeTempDir(dir);
  }
}

/** @param {string} dir */
function directCodexFixture(dir) {
  /** @type {Map<string, { file: string, rows: Record<string, any>[] }>} */
  const transcripts = new Map();
  /**
   * @param {string} id
   * @param {string} [parent]
   * @param {string} [agent_path]
   * @param {number} [created_at]
   */
  function makeSource(id, parent, agent_path, created_at) {
    const ref = `codex:${id}@test`;
    const file =
      created_at === undefined
        ? path.join(dir, `${id}.jsonl`)
        : path.join(
            dir,
            'sessions',
            codexRolloutDateDirs(created_at)[0],
            `rollout-fake-${id}.jsonl`
          );
    /** @type {Record<string, any>[]} */
    const rows = [
      {
        type: 'session_meta',
        payload: { id, cwd: dir, parent_thread_id: parent, agent_path }
      }
    ];
    transcripts.set(id, { file, rows });
    let turn_id = '';
    let index = 0;
    /**
     * @param {number} at
     * @param {string} type
     * @param {Record<string, any>} payload
     */
    const event = (at, type, payload) =>
      rows.push({ type, timestamp: new Date(at).toISOString(), payload });
    /**
     * @param {number} at
     * @param {string} cmd
     * @param {any} result
     */
    const tool = (at, cmd, result) => {
      const call_id = `call-${index++}`;
      event(at - 100, 'response_item', {
        type: 'function_call',
        name: 'exec_command',
        call_id,
        arguments: JSON.stringify({ cmd, workdir: dir })
      });
      event(at, 'response_item', {
        type: 'function_call_output',
        call_id,
        output: `Process exited with code 0\nOutput:\n${JSON.stringify(result)}`
      });
    };
    return {
      id,
      ref,
      tool,
      event,
      /** @param {Record<string, any>} row */
      push(row) {
        rows.push(row);
      },
      /**
       * @param {number} at
       * @param {string} value
       * @param {string} [model]
       * @param {string} [effort]
       */
      turn(at, value, model = 'gpt-6.2-sol', effort = 'high') {
        turn_id = value;
        event(at, 'turn_context', { turn_id, model, effort });
      },
      /**
       * @param {number} at
       * @param {string} response_id
       * @param {number} input_tokens
       * @param {string} [owner]
       */
      tokens(at, response_id, input_tokens, owner = id) {
        event(at, 'token_usage_record', {
          turn_id,
          thread_id: owner,
          response_id,
          usage: { input_tokens, output_tokens: 0 }
        });
      },
      /**
       * @param {number} at
       * @param {string} [bead]
       */
      claim(at, bead = 'UI-1') {
        tool(at, `bd update ${bead} --status in_progress --json`, {
          id: bead,
          status: 'in_progress',
          metadata: { session_ref: ref }
        });
      },
      /**
       * @param {number} at
       * @param {string} [bead]
       * @param {string} [head]
       * @param {string} [actor]
       */
      complete(at, bead = 'UI-1', head = SHA, actor = 'main:bead') {
        tool(
          at,
          `python3 write-exec-receipt.py --bead ${bead} --receipt ${actor} --repo ${dir}`,
          { bead, head, exec_receipt: `${actor}@${head}`, session_ref: ref }
        );
      }
    };
  }
  const source = makeSource('local-codex');
  return {
    source,
    makeSource,
    root_dir: dir,
    /** @param {Record<string, any>} [overrides] */
    issue(overrides = {}) {
      return makeIssue({
        status: 'closed',
        session_ref: source.ref,
        exec_receipt: `main:bead@${SHA}`,
        ...overrides
      });
    },
    /**
     * @param {Record<string, any>} workspace
     * @param {Record<string, any>} [filters]
     * @param {(entry: { session_id: string }) => Promise<string|null>} [locate]
     */
    async run(
      workspace,
      filters = {},
      locate = async (entry) => transcripts.get(entry.session_id)?.file ?? null
    ) {
      for (const { file, rows } of transcripts.values()) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          `${rows.map((row) => JSON.stringify(row)).join('\n')}\n{torn`
        );
      }
      return prepareCompareSnapshot(filters, {
        workspaces: [makeWorkspace({ root_dir: dir, ...workspace })],
        presets: [],
        catalog: null,
        direct: { locate }
      });
    }
  };
}

/**
 * @param {Record<string, any>[]} attempts
 * @param {Record<string, any>} [workspace_overrides]
 * @param {Record<string, any>} [filters]
 */
function projectAttempts(attempts, workspace_overrides = {}, filters = {}) {
  return buildCompareModel({
    workspaces: [makeWorkspace({ attempts, ...workspace_overrides })],
    filters
  });
}

describe('worker/compare-projection unnamed Codex implementation', () => {
  const receipt = {
    kind: 'delegated',
    actor: 'gpt-6.2-sol',
    effort: 'medium',
    sha: SHA
  };
  const passed_check = { ok: true, checks: { exec_receipt: receipt } };
  const child = {
    agent_path: '/root/p1',
    model: 'gpt-6.2-sol',
    effort: 'medium',
    status: 'done'
  };
  const pr_url = 'https://github.com/example/repo/pull/826';

  /** @param {Record<string, any>} [overrides] */
  function makeCodexAttempt(overrides = {}) {
    return makeAttempt({
      runner: 'codex',
      model: 'gpt-6.2-astra',
      effort: 'high',
      codex_children: [child],
      receipt_check: passed_check,
      ...overrides
    });
  }

  const workspace = {
    issues: {
      'UI-1': makeIssue({
        status: 'closed',
        impl_review_first: `codex:b1/m1:REVISE@${SHA}`,
        impl_review: `codex@${SHA}`,
        impl_review_stats: {
          round: 2,
          blocking: 0,
          minor: 0,
          verdict: 'APPROVE',
          anchor: SHA
        }
      })
    },
    pr_urls: { 'UI-1': pr_url }
  };
  const review_leg = {
    provider: 'agy',
    role: 'review-consult',
    receipt_id: 'impl-review:1',
    model: 'neon',
    effort: 'high'
  };

  test.each([
    { form: 'parsed', entry: receipt, model: 'gpt-6.2-sol' },
    {
      form: 'legacy',
      entry: `delegated:codex:gpt-6.2-sol:medium@${SHA}`,
      model: 'gpt-6.2-sol'
    },
    { form: 'prefixed observation', entry: receipt, model: 'codex:gpt-6.2-sol' }
  ])(
    'attributes the completed child with $form evidence',
    ({ entry, model }) => {
      const attempt = makeCodexAttempt({
        codex_children: [{ ...child, model }],
        receipt_check: { ok: true, checks: { exec_receipt: entry } },
        usage_legs: [review_leg]
      });

      const comparison = projectAttempts([attempt], workspace);

      expect(comparison.groups).toMatchObject([
        { name: 'astra → sol', n: 1, children: [{ name: 'high', n: 1 }] }
      ]);
      expect(comparison.tasks).toMatchObject([
        {
          impl_model: 'sol',
          effort_combo: 'high → medium',
          sessions: [{ composition: 'astra · high → sol · medium' }]
        }
      ]);
    }
  );

  test('preserves the recorded reviews and PR for the attributed task', () => {
    const attempt = makeCodexAttempt({ usage_legs: [review_leg] });

    const comparison = projectAttempts([attempt], workspace);

    expect(comparison.groups[0].first_review).toMatchObject({
      sample: 1,
      passed: 0,
      rate: 0
    });
    expect(comparison.tasks[0]).toMatchObject({
      first_review: {
        verdict: 'revise',
        source: 'record',
        blocking: 1,
        minor: 1
      },
      review: { round: 2, verdict: 'APPROVE' },
      reviewer: 'neon · high',
      outcome: { pr_url }
    });
  });

  test.each([
    { reason: 'no observations', codex_children: [] },
    {
      reason: 'two matching children',
      codex_children: [child, { ...child, agent_path: '/root/p2' }]
    },
    {
      reason: 'another model version',
      codex_children: [{ ...child, model: 'gpt-6.1-sol' }]
    },
    {
      reason: 'a short model name',
      codex_children: [{ ...child, model: 'sol' }]
    },
    {
      reason: 'another effort',
      codex_children: [{ ...child, effort: 'high' }]
    },
    {
      reason: 'an unfinished child',
      codex_children: [{ ...child, status: 'running' }]
    },
    {
      reason: 'a missing child path',
      codex_children: [{ ...child, agent_path: null }]
    },
    {
      reason: 'a missing child effort',
      codex_children: [{ ...child, effort: null }]
    },
    {
      reason: 'a missing child model',
      codex_children: [{ ...child, model: null }]
    },
    ...['reviewer', 'advisor_1', 'write-spec', 'plan'].map((role) => ({
      reason: `a ${role} path`,
      codex_children: [{ ...child, agent_path: `/root/${role}` }]
    }))
  ])(
    'uses the verified receipt independently of $reason',
    ({ codex_children }) => {
      const attempt = makeCodexAttempt({ codex_children });

      const comparison = projectAttempts([attempt]);

      expect(comparison.tasks[0].attribution).toMatchObject({
        status: 'confirmed',
        sources: ['receipt'],
        implementation: 'sol',
        implementation_versions: ['gpt-6.2-sol'],
        effort_pair: '미기록 → medium'
      });
    }
  );

  test.each([
    { ok: false, checks: passed_check.checks },
    {
      ok: true,
      checks: {
        units: [{ ...receipt, unit: 'one' }],
        unit_plan: ['one', 'two']
      }
    },
    {
      ok: true,
      checks: {
        units: [
          { ...receipt, unit: 'one' },
          { ...receipt, unit: 'one' }
        ]
      }
    },
    { ok: true, checks: { exec_receipt: { ...receipt, sha: '123' } } }
  ])('rejects incomplete checks for comparison %j', (receipt_check) => {
    const attempt = makeCodexAttempt({ receipt_check });

    const comparison = projectAttempts([attempt]);

    expect(comparison.tasks[0].attribution.implementers).toEqual([]);
    expect(comparison.tasks[0].attribution.status).toBe('unconfirmed');
  });

  test('keeps a readable failed check on the queue without confirming it for comparison', () => {
    const receipt_check = { ...passed_check, ok: false };

    const comparison = projectAttempts([makeCodexAttempt({ receipt_check })]);

    expect(implActorOf(receipt_check).label).toBe('gpt-6.2-sol/medium');
    expect(comparison.tasks[0].attribution.status).toBe('unconfirmed');
  });

  test.each(['delegated', 'main'])(
    'uses every checked unit including %s without child logs',
    (kind) => {
      const second =
        kind === 'main'
          ? { kind, actor: 'bead', sha: SHA }
          : { ...receipt, actor: 'astra', effort: 'high' };
      const attempt = makeCodexAttempt({
        codex_children: [],
        model_observations: [
          {
            provider: 'codex',
            turn_id: 't',
            source: 'turn_context',
            model: 'gpt-6.3-astra'
          }
        ],
        receipt_check: {
          ok: true,
          checks: {
            units: [
              { ...receipt, unit: 'one' },
              { ...second, unit: 'two' }
            ],
            unit_plan: ['one', 'two']
          }
        }
      });

      const comparison = projectAttempts([attempt]);

      expect(comparison.tasks[0].attribution).toMatchObject({
        status: 'mixed',
        implementers: ['sol', 'astra'],
        implementation_versions:
          kind === 'main' ? ['gpt-6.2-sol', 'gpt-6.3-astra'] : ['gpt-6.2-sol'],
        sources: ['receipt']
      });
    }
  );

  const unobserved_cases = [
    {
      reason: 'a rejected check',
      receipt_check: { ...passed_check, ok: false }
    },
    {
      reason: 'a malformed SHA',
      receipt_check: {
        ok: true,
        checks: { exec_receipt: { ...receipt, sha: 'z'.repeat(40) } }
      }
    },
    {
      reason: 'a missing receipt effort',
      receipt_check: {
        ok: true,
        checks: { exec_receipt: { ...receipt, effort: ' ' } }
      }
    },
    {
      reason: 'both single and per-unit receipt fields',
      receipt_check: {
        ok: true,
        checks: {
          exec_receipt: receipt,
          units: [{ ...receipt, unit: 'unit-01' }]
        }
      }
    }
  ];
  test.each(
    unobserved_cases.map(({ reason, ...overrides }) => ({ reason, overrides }))
  )(
    'keeps delegated implementation unobserved with $reason',
    ({ overrides }) => {
      const attempt = makeCodexAttempt(overrides);

      const comparison = projectAttempts([attempt]);

      expect(comparison.tasks[0]).toMatchObject({
        impl_model: '관측 기록 없음',
        sessions: [{ composition: 'astra · high → 관측 기록 없음' }]
      });
    }
  );

  test.each([
    { label: 'absent', receipt_check: null, implementation: '관측 기록 없음' },
    {
      label: 'main',
      receipt_check: { ok: true, checks: { exec_receipt: `main:bead@${SHA}` } },
      implementation: '직접 구현'
    }
  ])(
    'attributes direct implementation only with a verified main receipt ($label)',
    ({ receipt_check, implementation }) => {
      const attempt = makeCodexAttempt({ receipt_check });

      const comparison = projectAttempts([attempt]);

      expect(comparison.tasks[0]).toMatchObject({
        impl_model: implementation,
        sessions: [{ composition: `astra · high → ${implementation}` }]
      });
    }
  );

  test.each(['missing', 'contradiction'])(
    'keeps a main receipt unresolved with %s direct model evidence',
    (kind) => {
      const attempt = makeCodexAttempt({
        receipt_check: VERIFIED_MAIN,
        implementation: {
          executors: [],
          reason: kind === 'missing' ? 'source_missing' : 'conflict'
        },
        model_observations:
          kind === 'missing'
            ? []
            : [
                {
                  provider: 'codex',
                  source: 'turn_context',
                  model: 'gpt-6.3-astra',
                  turn_id: 't'
                }
              ]
      });

      const result = projectAttempts([attempt]);

      expect(result.tasks[0]).toMatchObject({
        attribution: { status: 'unconfirmed', comparable: false },
        sessions: [{ executed: { implementation_status: 'unconfirmed' } }]
      });
    }
  );

  test('preserves the actor version supplied by a matching implementation turn', () => {
    const attempt = makeCodexAttempt({
      receipt_check: {
        ok: true,
        checks: { exec_receipt: { ...receipt, actor: 'sol' } }
      },
      usage_legs: [
        {
          provider: 'codex',
          role: 'implementation',
          model: 'gpt-6.2-sol',
          effort: 'medium'
        }
      ]
    });

    const comparison = projectAttempts([attempt]);

    expect(comparison.tasks[0].attribution).toMatchObject({
      status: 'confirmed',
      implementation_versions: ['gpt-6.2-sol'],
      sources: ['observation', 'receipt']
    });
  });

  test('rejects a delegated receipt contradicted by the same implementation version evidence', () => {
    const attempt = makeCodexAttempt({
      usage_legs: [
        {
          provider: 'codex',
          role: 'implementation',
          model: 'gpt-6.1-sol',
          effort: 'medium'
        }
      ]
    });

    const result = projectAttempts([attempt]);

    expect(result.tasks[0].attribution).toMatchObject({
      status: 'unconfirmed',
      reason: 'conflict',
      implementation: null
    });
  });

  test.each(['baseline', 'direct', 'retry'])(
    'refuses to borrow a receipt from another execution (%s)',
    (kind) => {
      const value = 'delegated:gpt-6.2-sol:medium@' + SHA;
      const attempt = makeCodexAttempt({
        head_oid: SHA,
        ...(kind === 'direct'
          ? { direct_sha: 'b'.repeat(40) }
          : kind === 'retry'
            ? { receipt_check: null, retry: { origin_attempt_id: 'other' } }
            : { receipt_baseline: { exec_receipt: value } })
      });

      const comparison = projectAttempts([attempt], {
        issues: { 'UI-1': makeIssue({ exec_receipt: value }) }
      });

      expect(comparison.tasks[0].attribution.status).toBe('unconfirmed');
    }
  );

  test.each([false, true])(
    'attributes an inherited check only to the paused original (account switch %s)',
    (switched) => {
      const original = makeCodexAttempt({
        status: 'paused',
        codex_account: 'first',
        attempt_id: 'prior',
        session_id: 's',
        finished_at: 2000,
        model_observations: [
          {
            provider: 'codex',
            source: 'turn_context',
            model: 'gpt-6.3-astra',
            turn_id: 't'
          }
        ]
      });
      const resumed = makeCodexAttempt({
        started_at: 3000,
        codex_account: switched ? 'second' : 'first',
        ...(switched
          ? {
              auto_resume_kind: 'account_switch',
              account_switched_from: 'first'
            }
          : {}),
        resumed_from: 'prior',
        session_id: 's',
        receipt_baseline: {
          exec_receipt: 'delegated:gpt-6.2-sol:medium@' + SHA
        }
      });

      const comparison = projectAttempts([original, resumed]);

      expect(comparison.tasks[0]).toMatchObject({
        session_count: 1,
        attribution: {
          status: 'confirmed',
          scope: 'task',
          implementation: 'sol',
          comparable: true
        },
        sessions: [{ attribution: { status: 'unconfirmed', implementers: [] } }]
      });
    }
  );

  test('keeps receipt and child evidence within their own sessions', () => {
    const attempts = [
      makeCodexAttempt({ codex_children: [] }),
      makeCodexAttempt({
        attempt_id: 'at-2',
        started_at: 70_000,
        finished_at: 80_000,
        receipt_check: null
      })
    ];

    const comparison = projectAttempts(attempts);

    expect(comparison.tasks[0]).toMatchObject({
      impl_model: 'sol',
      sessions: [
        { composition: 'astra · high → sol · medium' },
        { composition: 'astra · high → 관측 기록 없음' }
      ]
    });
  });

  test.each([
    {
      source: 'verified child over a named child',
      model: 'sol',
      overrides: {
        codex_children: [
          child,
          { ...child, agent_path: '/root/implement-01', model: 'gpt-6.2-terra' }
        ]
      }
    },
    {
      source: 'conflicting implementation leg',
      model: null,
      overrides: {
        usage_legs: [
          {
            provider: 'codex',
            role: 'implementation',
            model: 'gpt-6.2-terra',
            effort: 'medium'
          }
        ]
      }
    }
  ])(
    'uses the $source when an unnamed child also matches',
    ({ model, overrides }) => {
      const attempt = makeCodexAttempt(overrides);

      const comparison = projectAttempts([attempt]);

      expect(comparison.tasks[0].attribution).toMatchObject(
        model
          ? {
              status: 'confirmed',
              implementation: model
            }
          : { status: 'unconfirmed', reason: 'conflict', comparable: false }
      );
    }
  );
});

describe('worker/compare-projection outcomes', () => {
  /** @type {Record<string, { kind: string, evidence: string|null }>} */
  const terminal_outcomes = {
    failed: { kind: 'failed', evidence: null },
    orphaned: { kind: 'failed', evidence: 'orphaned' },
    discarded: { kind: 'aborted', evidence: 'discarded' },
    stopped: { kind: 'aborted', evidence: 'stopped' },
    parked: { kind: 'parked', evidence: null },
    retry_wait: { kind: 'superseded', evidence: 'retry_wait' },
    superseded: { kind: 'superseded', evidence: 'superseded' },
    waiting: { kind: 'waiting', evidence: null },
    done: { kind: 'unknown', evidence: null }
  };

  test.each([...TERMINAL_ATTEMPT_STATUSES])(
    'classifies terminal status %s with an explicit table entry',
    (status) => {
      const model = projectAttempts([makeAttempt({ status })]);

      expect(terminal_outcomes).toHaveProperty(status);
      expect(rowsOf(model)[0].outcome).toEqual(terminal_outcomes[status]);
    }
  );

  test.each(['failed', 'orphaned'])(
    'preserves the cause of a %s attempt',
    (status) => {
      const model = projectAttempts([
        makeAttempt({ status, cause: 'timeout' })
      ]);

      expect(rowsOf(model)[0].outcome).toEqual({
        kind: 'failed',
        evidence: 'timeout'
      });
    }
  );

  test('elects the later done attempt and breaks equal finish times by greatest id', () => {
    const model = projectAttempts(
      [
        makeAttempt({ attempt_id: 'a', finished_at: 1 }),
        makeAttempt({ attempt_id: 'z', finished_at: 2 }),
        makeAttempt({ attempt_id: 'b', finished_at: 2 })
      ],
      {
        issues: {
          'UI-1': makeIssue({
            status: 'closed',
            impl_review_stats: { round: 2, blocking: 1, minor: 0 }
          })
        },
        verify_receipts: { 'UI-1': { ok: true } }
      }
    );
    const rows = Object.fromEntries(
      rowsOf(model).map((row) => [row.attempt_id, row])
    );

    expect(rows.z.outcome).toEqual({ kind: 'landed', evidence: 'closed' });
    expect(rows.z.problems.review).toBe(true);
    expect(rows.z.verify).toBe('pass');
    for (const id of ['a', 'b']) {
      expect(rows[id].outcome).toEqual({
        kind: 'superseded',
        evidence: 'later_done'
      });
      expect(rows[id].problems.review).toBe(false);
      expect(rows[id].review).toBeNull();
      expect(rows[id].verify).toBeNull();
    }
  });

  test('lands a no_delta completion through no-change evidence', () => {
    const model = projectAttempts([makeAttempt({ done_kind: 'no_delta' })]);

    expect(rowsOf(model)[0].outcome).toEqual({
      kind: 'landed',
      evidence: 'no_change'
    });
  });

  test.each(['refuted: wrong hypothesis', 'no-delta: already present'])(
    'lands an issue with close reason %s through no-change evidence',
    (close_reason) => {
      const model = projectAttempts([makeAttempt()], {
        issues: { 'UI-1': makeIssue({ close_reason, status: 'closed' }) }
      });

      expect(rowsOf(model)[0].outcome).toEqual({
        kind: 'landed',
        evidence: 'no_change'
      });
    }
  );

  test('lands a successful quick-fix push before consulting the issue snapshot', () => {
    const model = projectAttempts([
      makeAttempt({ quickfix_landing: { reason: null, head_sha: SHA } })
    ]);

    expect(rowsOf(model)[0].outcome).toEqual({
      kind: 'landed',
      evidence: 'push',
      head_sha: SHA
    });
  });

  test('preserves a missing push head as null', () => {
    const model = projectAttempts([
      makeAttempt({ quickfix_landing: { reason: null } })
    ]);

    expect(rowsOf(model)[0].outcome).toEqual({
      kind: 'landed',
      evidence: 'push',
      head_sha: null
    });
  });

  test.each([{}, { reason: 'rejected' }, { reason: '' }])(
    'refuses push evidence unless reason is exactly null: %j',
    (quickfix_landing) => {
      const model = projectAttempts([makeAttempt({ quickfix_landing })], {
        issues: { 'UI-1': makeIssue({ status: 'open' }) }
      });

      expect(rowsOf(model)[0].outcome).toEqual({
        kind: 'in_flight',
        evidence: null
      });
    }
  );

  test.each([
    ['closed', { kind: 'landed', evidence: 'closed' }],
    ['open', { kind: 'in_flight', evidence: 'pr_open' }]
  ])('includes the collected PR URL for a %s issue', (status, expected) => {
    const model = projectAttempts([makeAttempt()], {
      issues: { 'UI-1': makeIssue({ status }) },
      pr_urls: { 'UI-1': 'https://github.com/example/repo/pull/1' }
    });

    expect(rowsOf(model)[0].outcome).toEqual({
      ...expected,
      pr_url: 'https://github.com/example/repo/pull/1'
    });
  });

  test('keeps an absent issue unknown even when a PR URL exists', () => {
    const model = projectAttempts([makeAttempt()], {
      pr_urls: { 'UI-1': 'https://example.com/pr/1' }
    });

    expect(rowsOf(model)[0].outcome).toEqual({
      kind: 'unknown',
      evidence: null
    });
  });

  test('counts only judged outcomes in landing and the specified pending set in flight', () => {
    const statuses = [...TERMINAL_ATTEMPT_STATUSES];
    const attempts = statuses.map((status, index) =>
      makeAttempt({
        status,
        attempt_id: `a${index}`,
        bead_id: `B${index}`,
        done_kind: 'no_delta'
      })
    );

    const model = projectAttempts(attempts);

    expect(model.summary).toMatchObject({
      n: statuses.length,
      landed: 1,
      judged: 5,
      landing_rate: 0.2,
      in_flight: 2,
      problems: { failed: 4, retry: 0, review: 0, human: 1 },
      problem_count: 5,
      problem_rate: 5 / statuses.length
    });
  });
});

describe('worker/compare-projection human attribution', () => {
  test.each([
    ['inside', 15, 'first'],
    ['after', 35, 'second'],
    ['before', 5, 'first'],
    ['gap', 22, 'first']
  ])(
    'attributes bead-level production events in the %s interval',
    (_name, at, expected_id) => {
      const model = projectAttempts(
        [
          makeAttempt({ attempt_id: 'first', started_at: 10, finished_at: 20 }),
          makeAttempt({ attempt_id: 'second', started_at: 25, finished_at: 30 })
        ],
        {
          timeline_events: {
            'UI-1': [
              {
                event_id: 'e1',
                at,
                bead_id: 'UI-1',
                kind: 'needs_human',
                summary: '사람 확인 필요'
              },
              {
                event_id: 'e2',
                at,
                bead_id: 'UI-1',
                kind: 'queue_hold',
                summary: '시스템 보류: 큐 보류'
              }
            ]
          }
        }
      );
      const affected = rowsOf(model).filter((row) => row.problems.human);

      expect(affected.map((row) => row.attempt_id)).toEqual([expected_id]);
      expect(affected[0].problems.evidence.human).toEqual([
        '사람 확인 필요',
        '시스템 보류: 큐 보류'
      ]);
    }
  );

  test('honors an explicit attempt id before timestamp attribution', () => {
    const model = projectAttempts(
      [
        makeAttempt({ attempt_id: 'first', started_at: 10, finished_at: 20 }),
        makeAttempt({ attempt_id: 'second', started_at: 25, finished_at: 30 })
      ],
      {
        timeline_events: {
          'UI-1': [
            {
              event_id: 'e',
              bead_id: 'UI-1',
              kind: 'queue_hold',
              at: 15,
              attempt_id: 'second',
              summary: '시스템 보류: 보류'
            }
          ]
        }
      }
    );

    expect(
      rowsOf(model).find((row) => row.attempt_id === 'second')?.problems.human
    ).toBe(true);
    expect(
      rowsOf(model).find((row) => row.attempt_id === 'first')?.problems.human
    ).toBe(false);
  });

  test('counts only parking summaries from session-ended production events', () => {
    const model = projectAttempts(
      [
        makeAttempt({ attempt_id: 'park' }),
        makeAttempt({ attempt_id: 'success' })
      ],
      {
        timeline_events: {
          'UI-1': [
            {
              event_id: 'e1',
              bead_id: 'UI-1',
              kind: 'session_ended',
              at: 70_000,
              attempt_id: 'park',
              summary: '파킹 · 사용자 확인'
            },
            {
              event_id: 'e2',
              bead_id: 'UI-1',
              kind: 'session_ended',
              at: 70_000,
              attempt_id: 'success',
              summary: '성공 · PR #1'
            }
          ]
        }
      }
    );

    expect(
      rowsOf(model)
        .filter((row) => row.problems.human)
        .map((row) => row.attempt_id)
    ).toEqual(['park']);
  });

  test('excludes environment events even with the same attempt id', () => {
    const model = projectAttempts([makeAttempt()], {
      timeline_events: {
        'UI-1': [
          'provider_hold',
          'provider_recovered',
          'account_preempt',
          'account_live_preempt',
          'guard_warning'
        ].map((kind) => ({
          event_id: kind,
          bead_id: 'UI-1',
          kind,
          at: 20_000,
          attempt_id: 'at-1',
          summary: '환경 보류'
        }))
      }
    });

    expect(rowsOf(model)[0].problems.human).toBe(false);
  });

  test.each([
    'provider_hold',
    'provider_recovered',
    'account_preempt',
    'account_live_preempt'
  ])('includes %s only with environment events enabled', (kind) => {
    const workspace = {
      timeline_events: {
        'UI-1': [
          {
            event_id: kind,
            bead_id: 'UI-1',
            kind,
            at: 20_000,
            attempt_id: 'at-1',
            summary: `환경 이벤트: ${kind}`
          }
        ]
      }
    };
    const excluded = projectAttempts([makeAttempt()], workspace);
    const included = projectAttempts([makeAttempt()], workspace, {
      problem_criteria: { human: { include_env_events: true } }
    });

    expect(rowsOf(excluded)[0].problems.human).toBe(false);
    expect(rowsOf(included)[0].problems.evidence.human).toEqual([
      `환경 이벤트: ${kind}`
    ]);
  });

  test('splits a queue hold by its summary prefix', () => {
    const workspace = {
      timeline_events: {
        'UI-1': [
          {
            event_id: 'e-env',
            bead_id: 'UI-1',
            kind: 'queue_hold',
            at: 20_000,
            attempt_id: 'at-1',
            summary: '환경 보류: spawn_failed'
          }
        ]
      }
    };
    const excluded = projectAttempts([makeAttempt()], workspace);
    const included = projectAttempts([makeAttempt()], workspace, {
      problem_criteria: { human: { include_env_events: true } }
    });

    expect(rowsOf(excluded)[0].problems.human).toBe(false);
    expect(rowsOf(included)[0].problems.evidence.human).toEqual([
      '환경 보류: spawn_failed'
    ]);
  });

  test('drops a guard warning even with environment events enabled', () => {
    const model = projectAttempts(
      [makeAttempt()],
      {
        timeline_events: {
          'UI-1': [
            {
              event_id: 'guard',
              bead_id: 'UI-1',
              kind: 'guard_warning',
              at: 20_000,
              attempt_id: 'at-1',
              summary: '가드 경고'
            }
          ]
        }
      },
      { problem_criteria: { human: { include_env_events: true } } }
    );

    expect(rowsOf(model)[0].problems.human).toBe(false);
  });

  test('walks two paused rungs to reach the completed row', () => {
    const model = projectAttempts(
      [
        makeAttempt({ attempt_id: 'hold-1', status: 'paused' }),
        makeAttempt({
          attempt_id: 'hold-2',
          status: 'paused',
          resumed_from: 'hold-1'
        }),
        makeAttempt({
          attempt_id: 'done',
          resumed_from: 'hold-2',
          started_at: 62_000,
          finished_at: 70_000
        })
      ],
      {
        timeline_events: {
          'UI-1': [
            {
              event_id: 'hold',
              bead_id: 'UI-1',
              kind: 'provider_hold',
              attempt_id: 'hold-1',
              summary: '공급자 보류'
            }
          ]
        }
      },
      { problem_criteria: { human: { include_env_events: true } } }
    );

    expect(rowsOf(model).map((row) => row.attempt_id)).toEqual(['done']);
    expect(rowsOf(model)[0].problems.evidence.human).toEqual(['공급자 보류']);
  });

  test('attributes an environment event without an attempt id by time', () => {
    const model = projectAttempts(
      [
        makeAttempt({
          attempt_id: 'first',
          started_at: 0,
          finished_at: 10_000
        }),
        makeAttempt({
          attempt_id: 'second',
          bead_id: 'UI-1',
          started_at: 20_000,
          finished_at: 30_000
        })
      ],
      {
        timeline_events: {
          'UI-1': [
            {
              event_id: 'hold',
              bead_id: 'UI-1',
              kind: 'provider_hold',
              at: 5000,
              summary: '공급자 보류'
            }
          ]
        }
      },
      { problem_criteria: { human: { include_env_events: true } } }
    );

    expect(
      rowsOf(model)
        .filter((row) => row.problems.human)
        .map((row) => row.attempt_id)
    ).toEqual(['first']);
  });

  test('keeps a human event off the paused ancestor walk', () => {
    const model = projectAttempts(
      [
        makeAttempt({ attempt_id: 'hold-1', status: 'paused' }),
        makeAttempt({
          attempt_id: 'done',
          resumed_from: 'hold-1',
          started_at: 62_000,
          finished_at: 70_000
        })
      ],
      {
        timeline_events: {
          'UI-1': [
            {
              event_id: 'need',
              bead_id: 'UI-1',
              kind: 'needs_human',
              attempt_id: 'hold-1',
              summary: '사람 확인 필요'
            }
          ]
        }
      }
    );

    expect(rowsOf(model).map((row) => row.attempt_id)).toEqual(['done']);
    expect(rowsOf(model)[0].problems.human).toBe(false);
  });

  test('drops an environment event whose lineage reaches no row', () => {
    const model = projectAttempts(
      [
        makeAttempt({ attempt_id: 'hold-1', status: 'paused' }),
        makeAttempt({ attempt_id: 'at-1' })
      ],
      {
        timeline_events: {
          'UI-1': [
            {
              event_id: 'hold',
              bead_id: 'UI-1',
              kind: 'provider_hold',
              attempt_id: 'hold-1',
              summary: '공급자 보류'
            }
          ]
        }
      },
      { problem_criteria: { human: { include_env_events: true } } }
    );

    expect(rowsOf(model)[0].problems.human).toBe(false);
  });

  test('attributes a paused environment event to its completed descendant', () => {
    const model = projectAttempts(
      [
        makeAttempt({
          attempt_id: 'paused',
          status: 'paused',
          cause: 'provider_outage:capacity'
        }),
        makeAttempt({
          attempt_id: 'done',
          resumed_from: 'paused',
          started_at: 62_000,
          finished_at: 70_000
        })
      ],
      {
        timeline_events: {
          'UI-1': [
            {
              event_id: 'hold',
              bead_id: 'UI-1',
              kind: 'provider_hold',
              attempt_id: 'paused',
              summary: '공급자 보류'
            }
          ]
        }
      },
      { problem_criteria: { human: { include_env_events: true } } }
    );

    expect(rowsOf(model)).toHaveLength(1);
    expect(rowsOf(model)[0].attempt_id).toBe('done');
    expect(rowsOf(model)[0].problems.evidence.human).toEqual(['공급자 보류']);
  });

  test.each([
    { halted_auto_advance: true },
    { awaiting_user_present: true },
    { status: 'parked' }
  ])('uses local human evidence without a timeline: %j', (fields) => {
    const model = projectAttempts([makeAttempt(fields)]);

    expect(rowsOf(model)[0].problems.human).toBe(true);
    expect(rowsOf(model)[0].problems.evidence.human).toEqual([]);
  });

  test('does not reassign an event from a filtered nonterminal attempt', () => {
    const model = projectAttempts(
      [
        makeAttempt({ attempt_id: 'old', started_at: 10, finished_at: 20 }),
        makeAttempt({
          attempt_id: 'active',
          status: 'running',
          started_at: 30,
          finished_at: 40
        })
      ],
      {
        timeline_events: {
          'UI-1': [
            {
              event_id: 'e',
              at: 35,
              bead_id: 'UI-1',
              kind: 'needs_human',
              summary: '확인 필요'
            }
          ]
        }
      }
    );

    expect(rowsOf(model)).toHaveLength(1);
    expect(rowsOf(model)[0].problems.human).toBe(false);
  });

  test('counts overlapping problem keys once in the problem-session numerator', () => {
    const model = projectAttempts([
      makeAttempt({
        status: 'stopped',
        resumed_from: 'origin',
        awaiting_user_present: true
      })
    ]);

    expect(model.summary).toMatchObject({
      problem_count: 1,
      problem_rate: 1,
      problems: { failed: 1, retry: 1, review: 0, human: 1 }
    });
    expect(rowsOf(model)[0].problems.evidence).toMatchObject({
      failed: 'stopped',
      retry: { origin: 'origin', kind: 'resume', env: false }
    });
  });

  test.each([
    [{ round: 2, blocking: 0, minor: 0 }, true],
    [{ round: 1, blocking: 1, minor: 0 }, true],
    [{ round: 1, blocking: 0, minor: 9 }, false]
  ])(
    'judges review problems from thresholds: %j',
    (impl_review_stats, expected) => {
      const model = projectAttempts([makeAttempt()], {
        issues: { 'UI-1': makeIssue({ impl_review_stats }) }
      });

      expect(rowsOf(model)[0].problems.review).toBe(expected);
      expect(rowsOf(model)[0].problems.evidence.review).toEqual(
        impl_review_stats
      );
    }
  );
});

describe('worker/compare-projection grouping and summary', () => {
  test.each([
    [
      'claude',
      [
        {
          provider: 'claude',
          agent_type: 'impl-high',
          model: 'claude-opus-5-5'
        }
      ],
      'opus',
      'high'
    ],
    [
      'codex',
      [
        {
          provider: 'codex',
          role: 'implementation',
          model: 'gpt-5.6-sol',
          effort: 'medium'
        }
      ],
      'sol',
      'medium'
    ]
  ])(
    'extracts %s implementation legs',
    (_runtime, usage_legs, model, effort) => {
      const executed = executedOf({ usage_legs });

      expect(executed.leaves).toMatchObject([{ model, effort }]);
    }
  );

  test('excludes transport and general agents from implementation leaves', () => {
    const executed = executedOf({
      usage_legs: [
        { agent_type: 'codex-runner', model: 'opus' },
        { agent_type: 'general-purpose', model: 'sonnet' }
      ]
    });

    expect(executed.leaves).toEqual([]);
  });

  test('preserves the reviewer and requires evidence beyond the implementation path', () => {
    const executed = executedOf({
      codex_children: [
        {
          agent_path: '/root/implement-01',
          model: 'gpt-6.1-sol',
          effort: 'high'
        },
        { agent_path: '/root/review-impl', model: 'astra', effort: 'xhigh' },
        { agent_path: '/root/review-spec', model: 'terra' }
      ]
    });

    expect(executed.leaves).toEqual([]);
    expect(executed.reviewers).toEqual([{ model: 'astra', effort: 'xhigh' }]);
  });

  test('uses the observed execution family for a review receipt role', () => {
    const executed = executedOf({
      codex_children: [
        { agent_path: '/root/implement-01', thread_id: 'child', model: 'sol' }
      ],
      usage_legs: [
        {
          role: 'review-consult',
          provider: 'claude',
          receipt_id: 'impl-review:1',
          model: 'opus'
        }
      ],
      model_observations: [
        {
          provider: 'codex',
          execution_id: 'child',
          turn_id: 'child-turn',
          source: 'response',
          model: 'gpt-6.3-terra'
        },
        {
          provider: 'claude',
          execution_id: 'impl-review:1',
          turn_id: 'review-turn',
          source: 'response',
          model: 'claude-fable-5-2'
        }
      ]
    });

    expect(executed.leaves).toEqual([]);
    expect(executed.reviewers).toMatchObject([{ model: 'fable' }]);
  });

  test('extracts gate reviewers and excludes spec and plan receipt IDs', () => {
    const executed = executedOf({
      usage_legs: [
        {
          role: 'review-consult',
          receipt_id: 'impl-review:1',
          model: 'sol',
          effort: 'high'
        },
        { role: 'review-consult', receipt_id: 'spec-review:1', model: 'astra' },
        { role: 'review-consult', receipt_id: 'plan-review:1', model: 'terra' },
        { agent_type: 'advisor-high', model: 'opus', effort: 'high' }
      ]
    });

    expect(executed.reviewers).toEqual([
      { model: 'sol', effort: 'high' },
      { model: 'opus', effort: 'high' }
    ]);
  });

  test.each([
    [
      [
        { provider: 'claude', agent_type: 'impl-high', model: 'opus' },
        { provider: 'claude', agent_type: 'impl-medium', model: 'sonnet' }
      ],
      'claude auto'
    ],
    [
      [
        { provider: 'codex', role: 'implementation', model: 'sol' },
        { provider: 'codex', role: 'implementation', model: 'terra' }
      ],
      'codex auto'
    ],
    [
      [
        { provider: 'claude', agent_type: 'impl-high', model: 'opus' },
        { provider: 'codex', role: 'implementation', model: 'sol' }
      ],
      '모든 런타임 auto'
    ],
    [
      [
        { provider: 'codex', role: 'implementation', model: 'gpt-5.6-sol' },
        { provider: 'codex', role: 'implementation', model: 'sol' }
      ],
      'sol'
    ],
    [[{ agent_type: 'general-purpose' }], '관측 기록 없음'],
    [[], '관측 기록 없음']
  ])(
    'names the implementation model of observed leaves %s',
    (usage_legs, name) => {
      const model = projectAttempts([
        makeAttempt({ usage_legs, status: 'failed', receipt_check: null })
      ]);

      expect(model.tasks[0].impl_model).toBe(name);
      expect(model.groups[0].n).toBe(1);
    }
  );

  test.each([
    [
      [{ provider: 'codex', role: 'implementation', model: 'gpt-5.6-sol' }],
      'opus → sol'
    ],
    [[{ agent_type: 'general-purpose' }], 'opus → 관측 기록 없음']
  ])('names the default group by the model pair %s', (usage_legs, name) => {
    const model = projectAttempts([
      makeAttempt({ usage_legs, receipt_check: null })
    ]);

    expect(model.groups[0]).toMatchObject({
      key: `impl_model:${name}`,
      name
    });
  });

  test('keeps a delegated receipt without implementation legs out of 직접 구현', () => {
    const model = projectAttempts([
      makeAttempt({ usage_legs: [{ agent_type: 'general-purpose' }] })
    ]);

    expect(model.tasks[0].impl_model).toBe('관측 기록 없음');
    expect(model.groups[0].name).toBe('opus → 관측 기록 없음');
    expect(model.groups[0].eligible).toBe(false);
  });

  test('takes the reviewer from review legs of an earlier session', () => {
    const model = projectAttempts([
      makeAttempt({
        attempt_id: 'review',
        started_at: 1_000,
        finished_at: 2_000,
        usage_legs: [{ role: 'review-consult', model: 'sol', effort: 'high' }]
      }),
      makeAttempt({
        attempt_id: 'finish',
        started_at: 3_000,
        finished_at: 4_000,
        usage_legs: [{ agent_type: 'general-purpose' }]
      })
    ]);

    expect(model.tasks[0].reviewer).toBe('sol · high');
    expect(model.filter_options.reviewers).toEqual([
      { name: 'sol · high', count: 1 }
    ]);
    expect(JSON.stringify(model)).not.toContain('외부 리뷰 없음');
  });

  test('names several distinct review legs 여러 리뷰어', () => {
    const model = projectAttempts([
      makeAttempt({
        usage_legs: [
          { role: 'review-consult', model: 'sol', effort: 'high' },
          { role: 'review-consult', model: 'opus', effort: 'high' }
        ]
      })
    ]);

    expect(model.tasks[0].reviewer).toBe('여러 리뷰어');
  });

  test.each([
    [{ impl_review_first: `opus:b0/m0:APPROVE@${SHA}` }, 'opus'],
    [{ impl_review_first: `self:b0/m0:APPROVE@${SHA}` }, '자체 리뷰'],
    [{ impl_review: `opus@${SHA}` }, 'opus'],
    [
      {
        impl_review: `self@${SHA}`,
        impl_review_stats: { round: 1, blocking: 0, minor: 0 }
      },
      '리뷰어 미확인'
    ],
    [{}, '리뷰 기록 없음']
  ])('walks the reviewer ladder without legs for %j', (fields, reviewer) => {
    const model = projectAttempts([makeAttempt()], {
      issues: { 'UI-1': makeIssue(fields) }
    });

    expect(model.tasks[0].reviewer).toBe(reviewer);
  });

  test('reads a user receipt as no independent reviewer', () => {
    const stats = { round: 1, blocking: 0, minor: 0, verdict: 'APPROVE' };
    const model = projectAttempts(
      [
        makeAttempt({ bead_id: 'UI-user', attempt_id: 'a1' }),
        makeAttempt({ bead_id: 'UI-codex', attempt_id: 'a2' })
      ],
      {
        issues: {
          'UI-user': makeIssue({
            impl_review: `user@${SHA}`,
            impl_review_stats: stats
          }),
          'UI-codex': makeIssue({
            impl_review: `codex@${SHA}`,
            impl_review_stats: stats
          })
        }
      }
    );

    expect(taskOf(model, 'UI-user')).toMatchObject({
      reviewer: '리뷰어 미확인',
      first_review: { verdict: 'unknown', source: 'inferred' }
    });
    expect(taskOf(model, 'UI-codex')).toMatchObject({
      reviewer: 'codex',
      first_review: { verdict: 'pass', source: 'inferred' }
    });
  });

  test('reads a recorded first review with its findings and coverage', () => {
    const model = projectAttempts(
      [makeAttempt({ bead_id: 'UI-1', attempt_id: 'a1' })],
      {
        issues: {
          'UI-1': makeIssue({
            impl_review_first: `codex:b2/m1:c14/p1/x1:REVISE@${SHA}`,
            impl_review_stats: { round: 2, blocking: 0, minor: 0 }
          })
        }
      }
    );

    expect(model.tasks[0].first_review).toEqual({
      verdict: 'revise',
      source: 'record',
      reviewer: 'codex',
      blocking: 2,
      minor: 1,
      coverage: { met: 14, partial: 1, missing: 1 }
    });
    expect(model.groups[0].coverage).toMatchObject({
      sample: 1,
      met: 14,
      partial: 1,
      missing: 1,
      rate: 14 / 16
    });
    expect(model.groups[0].first_review).toMatchObject({
      sample: 1,
      passed: 0,
      inferred: 0,
      findings_sample: 1,
      blocking_mean: 2
    });
  });

  test('infers first-review verdicts in order beside a recorded one', () => {
    const r1_approve = {
      round: 1,
      blocking: 0,
      minor: 0,
      verdict: 'APPROVE',
      anchor: SHA
    };
    const issues = {
      recorded: makeIssue({
        impl_review_first: `codex:b0/m0:APPROVE@${SHA}`,
        impl_review_stats: r1_approve
      }),
      round2: makeIssue({
        impl_review_stats: { round: 2, blocking: 0, minor: 0 }
      }),
      codex: makeIssue({
        impl_review: `codex@${SHA}`,
        impl_review_stats: r1_approve
      }),
      self: makeIssue({
        impl_review: `self@${SHA}`,
        impl_review_stats: r1_approve
      }),
      revise: makeIssue({
        impl_review_stats: {
          round: 1,
          blocking: 1,
          minor: 0,
          verdict: 'REVISE'
        }
      }),
      none: makeIssue()
    };
    const model = projectAttempts(
      Object.keys(issues).map((bead_id) =>
        makeAttempt({ bead_id, attempt_id: `at-${bead_id}` })
      ),
      { issues }
    );

    expect(
      Object.fromEntries(
        model.tasks.map((task) => [
          task.bead_id,
          task.first_review
            ? `${task.first_review.verdict}/${task.first_review.source}`
            : null
        ])
      )
    ).toEqual({
      recorded: 'pass/record',
      round2: 'revise/inferred',
      codex: 'pass/inferred',
      self: 'unknown/inferred',
      revise: 'revise/inferred',
      none: null
    });
    expect(model.summary.first_review).toEqual({
      sample: 4,
      passed: 2,
      reviewers: ['codex'],
      rate: 0.5,
      inferred: 3,
      unknown: 1,
      findings_sample: 1,
      blocking_mean: 0
    });
    expect(model.summary.coverage.sample).toBe(0);
  });

  test('reads a malformed first-review key as absent without throwing', () => {
    const model = projectAttempts(
      [
        makeAttempt({ bead_id: 'UI-ok', attempt_id: 'a1' }),
        makeAttempt({ bead_id: 'UI-bad', attempt_id: 'a2' })
      ],
      {
        issues: {
          'UI-ok': makeIssue({
            impl_review_first: `opus:b1/m0:c3/p0/x0:REVISE@${SHA}`
          }),
          'UI-bad': makeIssue({
            impl_review_first: 'opus:b1:REVISE@short'
          })
        }
      }
    );

    expect(taskOf(model, 'UI-ok').first_review).toMatchObject({
      verdict: 'revise',
      source: 'record',
      blocking: 1
    });
    expect(taskOf(model, 'UI-bad').first_review).toBeNull();
    expect(taskOf(model, 'UI-bad').reviewer).toBe('리뷰 기록 없음');
  });

  test('folds three sessions of one bead into one task with summed time and cost', () => {
    const model = projectAttempts(
      [1, 2, 3].map((index) =>
        makeAttempt({
          attempt_id: `at-${index}`,
          started_at: index * 100_000,
          finished_at: index * 100_000 + 10_000,
          usage: { input_tokens: index, total_cost_usd: index }
        })
      )
    );

    expect(model.tasks).toHaveLength(1);
    expect(model.tasks[0]).toMatchObject({
      session_count: 3,
      duration_ms: 30_000,
      finished_at: 310_000,
      usage: { total_cost_usd: 6, partial: false }
    });
    expect(model.tasks[0].sessions).toHaveLength(3);
    expect(model.groups[0]).toMatchObject({ n: 1, session_count: 3 });
  });

  test('counts overlapping resumed usage segments once in the task cost', () => {
    const segment = {
      model: 'opus',
      scope_id: 'scope-1',
      usage: { input_tokens: 100, total_cost_usd: 2 }
    };
    const model = projectAttempts([
      makeAttempt({ attempt_id: 'at-1', usage_segments: [segment] }),
      makeAttempt({
        attempt_id: 'at-2',
        started_at: 70_000,
        finished_at: 80_000,
        resumed_from: 'at-1',
        usage_segments: [segment]
      })
    ]);

    expect(model.tasks[0].usage.total_cost_usd).toBe(2);
  });

  test('marks the task cost partial when one session has no usage record', () => {
    const model = projectAttempts([
      makeAttempt({
        attempt_id: 'at-1',
        usage: { input_tokens: 1, total_cost_usd: 1 }
      }),
      makeAttempt({
        attempt_id: 'at-2',
        started_at: 70_000,
        finished_at: 80_000
      })
    ]);

    expect(model.tasks[0].usage).toMatchObject({
      total_cost_usd: 1,
      partial: true
    });
    expect(model.tasks[0].usage.partial_reasons).toContain('usage_missing');
  });

  test('takes the last successful session result ahead of a later failure', () => {
    const model = projectAttempts(
      [
        makeAttempt({ attempt_id: 'ok', finished_at: 61_000 }),
        makeAttempt({
          attempt_id: 'late',
          status: 'failed',
          started_at: 70_000,
          finished_at: 80_000
        })
      ],
      { issues: { 'UI-1': makeIssue({ status: 'closed' }) } }
    );

    expect(model.tasks[0].outcome).toEqual({
      kind: 'landed',
      evidence: 'closed'
    });
    expect(model.tasks[0].finished_at).toBe(80_000);
  });

  test('takes the latest session result when no session succeeded', () => {
    const model = projectAttempts([
      makeAttempt({ attempt_id: 'first', status: 'failed', cause: 'a' }),
      makeAttempt({
        attempt_id: 'second',
        status: 'stopped',
        started_at: 70_000,
        finished_at: 80_000
      })
    ]);

    expect(model.tasks[0].outcome).toEqual({
      kind: 'aborted',
      evidence: 'stopped'
    });
  });

  test('names a task whose sessions ran different orchestrators 여러 오케스트레이터', () => {
    const model = projectAttempts([
      makeAttempt({ attempt_id: 'a1', model: 'claude-opus-5' }),
      makeAttempt({
        attempt_id: 'a2',
        model: 'gpt-5.6-sol',
        started_at: 70_000,
        finished_at: 80_000
      })
    ]);

    expect(model.tasks[0].orchestrator).toBe('여러 오케스트레이터');
    expect(model.groups[0].eligible).toBe(false);
  });

  test('classifies tasks by all recorded orchestrator efforts', () => {
    const leg = { provider: 'codex', role: 'implementation', model: 'sol' };
    const model = projectAttempts([
      makeAttempt({
        bead_id: 'UI-mixed',
        attempt_id: 'm1',
        effort: 'high',
        usage_legs: [{ ...leg, effort: 'high' }]
      }),
      makeAttempt({
        bead_id: 'UI-mixed',
        attempt_id: 'm2',
        effort: 'xhigh',
        started_at: 70_000,
        finished_at: 80_000,
        usage_legs: [{ ...leg, effort: 'high' }]
      }),
      makeAttempt({
        bead_id: 'UI-plain',
        attempt_id: 'p1',
        effort: 'high',
        usage_legs: [{ ...leg, effort: 'high' }]
      }),
      makeAttempt({
        bead_id: 'UI-plain',
        attempt_id: 'p2',
        effort: 'high',
        started_at: 70_000,
        finished_at: 80_000,
        usage_legs: [{ ...leg, effort: 'medium' }]
      })
    ]);

    const group = model.groups[0];
    expect(group).toMatchObject({ name: 'opus → sol', n: 2 });
    expect(
      Object.fromEntries(
        group.children.map((/** @type {any} */ child) => [
          child.name,
          child.task_keys
        ])
      )
    ).toEqual({
      '여러 강도': [taskOf(model, 'UI-mixed').key],
      high: [taskOf(model, 'UI-plain').key]
    });
    expect(
      group.children.reduce(
        (/** @type {number} */ sum, /** @type {any} */ child) => sum + child.n,
        0
      )
    ).toBe(group.n);
  });

  test('separates high, xhigh and unrecorded tasks in the same model pair', () => {
    const usage_legs = [
      {
        provider: 'codex',
        role: 'implementation',
        model: 'sol',
        effort: 'high'
      }
    ];
    const attempts = [
      makeAttempt({
        bead_id: 'UI-high',
        attempt_id: 'h1',
        effort: 'high',
        usage_legs
      }),
      makeAttempt({
        bead_id: 'UI-high',
        attempt_id: 'h2',
        effort: '',
        usage_legs
      }),
      makeAttempt({
        bead_id: 'UI-xhigh',
        attempt_id: 'x1',
        effort: 'xhigh',
        usage_legs
      }),
      makeAttempt({
        bead_id: 'UI-missing',
        attempt_id: 'u1',
        effort: null,
        usage_legs
      })
    ];

    const model = projectAttempts(attempts);

    expect(model.groups[0]).toMatchObject({ name: 'opus → sol', n: 3 });
    expect(
      Object.fromEntries(
        model.groups[0].children.map((/** @type {any} */ child) => [
          child.name,
          { n: child.n, task_keys: child.task_keys }
        ])
      )
    ).toEqual({
      high: { n: 1, task_keys: [taskOf(model, 'UI-high').key] },
      xhigh: { n: 1, task_keys: [taskOf(model, 'UI-xhigh').key] },
      미기록: { n: 1, task_keys: [taskOf(model, 'UI-missing').key] }
    });
  });

  test.each([
    [
      [{ provider: 'codex', role: 'implementation', model: 'sol' }],
      'opus → sol'
    ],
    [[{ agent_type: 'general-purpose' }], 'opus 직접 구현']
  ])(
    'emits one effort row for an all-high group with %s',
    (usage_legs, name) => {
      const receipt_check = name === 'opus 직접 구현' ? VERIFIED_MAIN : null;
      const attempts = [
        makeAttempt({ usage_legs, receipt_check }),
        makeAttempt({
          bead_id: 'UI-2',
          attempt_id: 'at-2',
          usage_legs,
          receipt_check
        })
      ];

      const model = projectAttempts(attempts);

      expect(model.groups[0]).toMatchObject({
        name,
        n: 2,
        children: [{ name: 'high', n: 2, task_keys: model.groups[0].task_keys }]
      });
    }
  );

  test('preserves the serialized task effort combo', () => {
    const attempt = makeAttempt({
      usage_legs: [
        {
          provider: 'codex',
          role: 'implementation',
          model: 'sol',
          effort: 'medium'
        }
      ]
    });

    const model = projectAttempts([attempt]);

    expect(model.tasks[0].effort_combo).toBe('high → medium');
  });

  test('puts a task with several session routes in exactly one work type', () => {
    const model = projectAttempts(
      [
        makeAttempt({ bead_id: 'UI-1', attempt_id: 'a1', route: 'quick_fix' }),
        makeAttempt({
          bead_id: 'UI-1',
          attempt_id: 'a2',
          route: 'spec_backed',
          started_at: 70_000,
          finished_at: 80_000
        }),
        makeAttempt({ bead_id: 'UI-2', attempt_id: 'b1', route: 'quick_fix' })
      ],
      {
        issues: {
          'UI-2': makeIssue({ route: 'quick_fix' })
        }
      }
    );
    const quick = projectAttempts(
      [
        makeAttempt({ bead_id: 'UI-1', attempt_id: 'a1', route: 'quick_fix' }),
        makeAttempt({
          bead_id: 'UI-1',
          attempt_id: 'a2',
          route: 'spec_backed',
          started_at: 70_000,
          finished_at: 80_000
        })
      ],
      {},
      { routes: ['quick_fix'] }
    );

    expect(taskOf(model, 'UI-1').route).toBe('spec_backed');
    expect(model.summary.work_type_counts).toEqual({
      general: 1,
      quick_fix: 1
    });
    expect(
      model.summary.work_type_counts.general +
        model.summary.work_type_counts.quick_fix
    ).toBe(model.tasks.length);
    expect(quick.tasks).toEqual([]);
  });

  test.each([4, 5])('marks sample eligibility at n=%s tasks', (n) => {
    const result = projectAttempts(
      Array.from({ length: n }, (_, index) =>
        makeAttempt({
          attempt_id: `a${index}`,
          bead_id: `B${index}`,
          receipt_check: VERIFIED_MAIN,
          usage_segments: [{ model: 'opus' }]
        })
      )
    );

    expect(result.groups[0]).toMatchObject({
      name: 'opus 직접 구현',
      small_sample: n < 5,
      eligible: n >= 5
    });
  });

  test('counts several sessions of one bead as one task toward eligibility', () => {
    const result = projectAttempts(
      Array.from({ length: 5 }, (_, index) =>
        makeAttempt({
          attempt_id: `a${index}`,
          receipt_check: null,
          usage_segments: [{ model: 'opus' }]
        })
      )
    );

    expect(result.groups[0]).toMatchObject({
      n: 1,
      session_count: 5,
      eligible: false
    });
  });

  test('separates work type baselines over the same attempt set', () => {
    const attempts = Array.from({ length: 10 }, (_, index) =>
      makeAttempt({
        attempt_id: `a${index}`,
        bead_id: `B${index}`,
        started_at: 0,
        finished_at: index < 5 ? 100 : 1000,
        usage: { input_tokens: 1, total_cost_usd: index < 5 ? 1 : 10 }
      })
    );
    const issues = Object.fromEntries(
      attempts.map((attempt, index) => [
        attempt.bead_id,
        makeIssue({ route: index < 5 ? 'quick_fix' : 'spec_backed' })
      ])
    );

    const quick = projectAttempts(
      attempts,
      { issues },
      { routes: ['quick_fix'] }
    );
    const general = projectAttempts(
      attempts,
      { issues },
      { routes: ['spec_backed', 'full_plan'] }
    );

    expect(quick.criteria.baselines).toMatchObject({
      duration_ms: { median: 100 },
      cost_usd: { median: 1 }
    });
    expect(general.criteria.baselines).toMatchObject({
      duration_ms: { median: 1000 },
      cost_usd: { median: 10 }
    });
  });

  test.each([
    ['impl_model', 'impl_model:opus → 관측 기록 없음', 'opus → 관측 기록 없음'],
    ['preset', 'preset:', '프리셋 기록 없음']
  ])('keys the %s view', (group_by, key, name) => {
    const model = projectAttempts([makeAttempt()], {}, { group_by });

    expect(model.groups[0]).toMatchObject({ key, name });
  });

  test.each([
    null,
    { checks: { exec_receipt: { kind: 'main', actor: 'bead' } } }
  ])(
    'names an unobserved task 관측 기록 없음 without inventing a model: %j',
    (receipt_check) => {
      const model = projectAttempts([makeAttempt({ receipt_check })]);

      expect(model.tasks[0].impl_model).toBe('관측 기록 없음');
    }
  );

  test('names several leaf models by their runtime', () => {
    const model = projectAttempts([
      makeAttempt({
        bead_id: 'UI-codex',
        attempt_id: 'at-1',
        receipt_check: mixedReceipt(['sol', 'terra']),
        usage_legs: [
          { provider: 'codex', role: 'implementation', model: 'sol' },
          { provider: 'codex', role: 'implementation', model: 'terra' }
        ]
      }),
      makeAttempt({
        bead_id: 'UI-both',
        attempt_id: 'at-2',
        receipt_check: mixedReceipt(['sol', 'opus']),
        usage_legs: [
          { provider: 'codex', role: 'implementation', model: 'sol' },
          { provider: 'claude', agent_type: 'impl-high', model: 'opus' }
        ]
      })
    ]);

    expect(taskOf(model, 'UI-codex').impl_model).toBe('codex auto');
    expect(taskOf(model, 'UI-both').impl_model).toBe('모든 런타임 auto');
  });

  test('joins different model orders in the same runtime auto group', () => {
    const model = projectAttempts(
      [
        ['UI-1', ['sol', 'terra']],
        ['UI-2', ['terra', 'sol']]
      ].map(([bead_id, models]) =>
        makeAttempt({
          bead_id,
          attempt_id: `at-${bead_id}`,
          receipt_check: mixedReceipt(/** @type {string[]} */ (models)),
          usage_legs: /** @type {string[]} */ (models).map((leaf) => ({
            provider: 'codex',
            role: 'implementation',
            model: leaf
          }))
        })
      )
    );

    expect(model.groups).toHaveLength(1);
    expect(model.groups[0]).toMatchObject({
      key: 'impl_model:opus → codex auto',
      name: 'opus → codex auto',
      n: 2
    });
  });

  test('keeps a missing orchestrator explicit', () => {
    const model = projectAttempts([makeAttempt({ model: null, effort: null })]);

    expect(model.tasks[0].orchestrator).toBe('관측 기록 없음');
  });

  test('reports means, medians and independent numeric samples', () => {
    const model = projectAttempts([
      makeAttempt({
        attempt_id: 'a',
        bead_id: 'A',
        started_at: 0,
        finished_at: 10,
        usage: { input_tokens: 1, total_cost_usd: 1 }
      }),
      makeAttempt({
        attempt_id: 'b',
        bead_id: 'B',
        started_at: 0,
        finished_at: 20,
        usage: { input_tokens: 3, total_cost_usd: 9 }
      }),
      makeAttempt({
        attempt_id: 'c',
        bead_id: 'C',
        started_at: 0,
        finished_at: 90
      }),
      makeAttempt({
        attempt_id: 'd',
        bead_id: 'C',
        started_at: null,
        finished_at: 100
      })
    ]);

    expect(model.summary.duration_ms).toEqual({
      mean: 40,
      median: 20,
      sample: 3,
      total: 3
    });
    expect(model.summary.cost_usd).toEqual({
      mean: 5,
      median: 5,
      sample: 2,
      total: 3,
      partial_count: 0
    });
    expect(model.summary.tokens).toEqual({
      mean: 2,
      median: 2,
      sample: 2,
      total: 3
    });
    expect(model.summary).toMatchObject({ n: 3, session_count: 4 });
    expect(model.summary).not.toHaveProperty('best');
  });

  test('reports empty summaries without numerical guesses', () => {
    const model = projectAttempts([]);

    expect(model.summary).toMatchObject({
      n: 0,
      session_count: 0,
      landing_rate: null,
      problem_rate: null,
      duration_ms: { mean: null, median: null, sample: 0, total: 0 },
      cost_usd: {
        mean: null,
        median: null,
        sample: 0,
        total: 0,
        partial_count: 0
      }
    });
  });

  test('omits child rows from a preset with one model pair', () => {
    const exec_preset = {
      id: 'p1',
      name: '기록',
      revision: 1,
      deviated_keys: []
    };
    const attempts = [
      makeAttempt({ exec_preset }),
      makeAttempt({
        bead_id: 'UI-2',
        attempt_id: 'at-2',
        effort: 'xhigh',
        exec_preset
      })
    ];

    const model = projectAttempts(attempts, {}, { group_by: 'preset' });

    expect(model.groups).toMatchObject([
      { key: 'preset:p1', n: 2, children: [] }
    ]);
  });

  test('splits a recorded preset group by the model pair', () => {
    const exec_preset = {
      id: 'p1',
      name: '기록',
      revision: 1,
      deviated_keys: []
    };
    const model = projectAttempts(
      [
        makeAttempt({ bead_id: 'UI-1', attempt_id: 'a1', exec_preset }),
        makeAttempt({
          bead_id: 'UI-2',
          attempt_id: 'a2',
          model: 'gpt-5.6-sol',
          exec_preset
        })
      ],
      {},
      { group_by: 'preset' }
    );

    expect(model.groups).toHaveLength(1);
    expect(
      model.groups[0].children
        .map((/** @type {any} */ child) => child.name)
        .sort()
    ).toEqual(['opus → 관측 기록 없음', 'sol → 관측 기록 없음']);
  });

  test('computes the summary from the filtered tasks rather than the whole history', () => {
    const model = projectAttempts(
      [
        makeAttempt({
          bead_id: 'UI-old',
          attempt_id: 'old',
          finished_at: 10,
          status: 'failed'
        }),
        makeAttempt({
          bead_id: 'UI-new',
          attempt_id: 'new',
          finished_at: 20,
          done_kind: 'no_delta'
        })
      ],
      {},
      { since: 15 }
    );

    expect(model.summary).toMatchObject({
      n: 1,
      landed: 1,
      judged: 1,
      landing_rate: 1,
      problem_count: 0
    });
    expect(model.tasks.map((task) => task.bead_id)).toEqual(['UI-new']);
  });

  test('counts the same bead id in separate workspaces as separate tasks', () => {
    const model = buildCompareModel({
      workspaces: [
        makeWorkspace({ attempts: [makeAttempt()] }),
        makeWorkspace({ root_dir: '/repo/two', attempts: [makeAttempt()] })
      ]
    });

    expect(model.tasks).toHaveLength(2);
    expect(new Set(model.tasks.map((task) => task.key)).size).toBe(2);
  });

  test('sorts equal landing rates by mean cost with null values last', () => {
    const attempts = [
      ['expensive', 5, 'done'],
      ['cheap', 1, 'done'],
      ['missing', null, 'done'],
      ['unknown', 0, 'waiting']
    ].map(([model, cost, status]) =>
      makeAttempt({
        attempt_id: model,
        bead_id: model,
        model,
        status,
        done_kind: 'no_delta',
        usage: cost === null ? null : { input_tokens: 1, total_cost_usd: cost }
      })
    );

    const model = projectAttempts(attempts);

    expect(model.groups.map((group) => group.name)).toEqual([
      'cheap → 관측 기록 없음',
      'expensive → 관측 기록 없음',
      'missing → 관측 기록 없음',
      'unknown → 관측 기록 없음'
    ]);
  });

  test('withholds best metrics for a sole eligible group', () => {
    const model = projectAttempts(
      Array.from({ length: 5 }, (_, index) =>
        makeAttempt({
          attempt_id: `a${index}`,
          bead_id: `B${index}`,
          done_kind: 'no_delta',
          receipt_check: VERIFIED_MAIN,
          usage_segments: [{ model: 'opus', usage: { input_tokens: 1 } }],
          usage: { input_tokens: 1, total_cost_usd: 1 }
        })
      )
    );

    expect(model.groups[0]).toMatchObject({ eligible: true, best: [] });
  });

  test.each([2, 3])(
    'withholds best when n or judged is below three: n=%s',
    (n) => {
      const model = projectAttempts(
        Array.from({ length: n }, (_, index) =>
          makeAttempt({
            attempt_id: `a${index}`,
            bead_id: `B${index}`,
            status: index === 2 ? 'waiting' : 'done',
            done_kind: 'no_delta'
          })
        )
      );

      expect(model.groups[0].best).toEqual([]);
    }
  );

  test('withholds tied metrics but selects a unique shortest eligible group', () => {
    const attempts = ['slow', 'fast'].flatMap((name) =>
      Array.from({ length: 5 }, (_, index) =>
        makeAttempt({
          attempt_id: `${name}${index}`,
          bead_id: `${name}${index}`,
          model: name,
          receipt_check: VERIFIED_MAIN,
          started_at: 0,
          finished_at: name === 'slow' ? 20 : 10,
          usage_segments: [{ model: name, usage: { input_tokens: 1 } }],
          done_kind: 'no_delta',
          usage: { input_tokens: 1, total_cost_usd: 1 }
        })
      )
    );

    const model = projectAttempts(attempts);

    expect(
      model.groups.find((group) => group.name === 'fast 직접 구현')?.best
    ).toEqual(['duration']);
    expect(
      model.groups.find((group) => group.name === 'slow 직접 구현')?.best
    ).toEqual([]);
  });

  test.each([
    [false, true],
    [true, false]
  ])(
    'compares first reviews only without inferred verdicts: inferred=%s',
    (with_inferred, compared) => {
      const attempts = ['fast', 'slow'].flatMap((name) =>
        Array.from({ length: 5 }, (_, index) =>
          makeAttempt({
            attempt_id: `${name}${index}`,
            bead_id: `${name}${index}`,
            model: name,
            receipt_check: VERIFIED_MAIN,
            usage_segments: [{ model: name }]
          })
        )
      );
      /** @type {Record<string, any>} */
      const issues = {};
      for (const attempt of attempts) {
        const verdict = attempt.model === 'fast' ? 'APPROVE' : 'REVISE';
        issues[attempt.bead_id] = makeIssue({
          impl_review_first: `codex:b0/m0:${verdict}@${SHA}`
        });
      }
      if (with_inferred) {
        issues.fast0 = makeIssue({
          impl_review_stats: { round: 1, blocking: 0, minor: 0 },
          impl_review: `codex@${SHA}`
        });
      }

      const model = projectAttempts(attempts, { issues });

      const fast = model.groups.find(
        (group) => group.name === 'fast 직접 구현'
      );
      expect(fast?.first_review.inferred).toBe(with_inferred ? 1 : 0);
      expect(fast?.best.includes('first_review')).toBe(compared);
    }
  );

  test('marks quality and landing bests only among groups that meet the sample floors', () => {
    /** @type {Record<string, Array<{ status: string, first: string|null }>>} */
    const plan = {
      above: [
        { status: 'done', first: `codex:b0/m0:c5/p0/x0:APPROVE@${SHA}` },
        { status: 'done', first: `codex:b0/m0:c5/p0/x0:APPROVE@${SHA}` },
        { status: 'waiting', first: `codex:b0/m0:c5/p0/x0:APPROVE@${SHA}` },
        { status: 'waiting', first: `codex:b0/m0:c5/p0/x0:APPROVE@${SHA}` },
        { status: 'waiting', first: null }
      ],
      middle: [
        { status: 'done', first: `codex:b0/m0:c4/p1/x0:APPROVE@${SHA}` },
        { status: 'done', first: `codex:b0/m0:c4/p1/x0:APPROVE@${SHA}` },
        { status: 'failed', first: `codex:b0/m0:c4/p1/x0:APPROVE@${SHA}` },
        { status: 'waiting', first: `codex:b0/m0:c4/p1/x0:APPROVE@${SHA}` },
        { status: 'waiting', first: `codex:b1/m0:c4/p1/x0:REVISE@${SHA}` }
      ],
      low: [
        { status: 'done', first: `codex:b0/m0:c1/p1/x0:APPROVE@${SHA}` },
        { status: 'failed', first: `codex:b0/m0:c1/p1/x0:APPROVE@${SHA}` },
        { status: 'failed', first: `codex:b1/m0:c1/p1/x0:REVISE@${SHA}` },
        { status: 'waiting', first: `codex:b1/m0:c1/p1/x0:REVISE@${SHA}` },
        { status: 'waiting', first: `codex:b1/m0:c1/p1/x0:REVISE@${SHA}` }
      ]
    };
    /** @type {Record<string, any>[]} */
    const attempts = [];
    /** @type {Record<string, any>} */
    const issues = {};
    for (const [name, rows] of Object.entries(plan)) {
      rows.forEach(({ status, first }, index) => {
        const bead_id = `${name}${index}`;
        attempts.push(
          makeAttempt({
            attempt_id: bead_id,
            bead_id,
            model: name,
            status,
            done_kind: 'no_delta',
            receipt_check: VERIFIED_MAIN,
            usage_segments: [{ model: name, usage: { input_tokens: 1 } }]
          })
        );
        issues[bead_id] = makeIssue({ impl_review_first: first });
      });
    }

    const model = projectAttempts(attempts, { issues });

    /** @param {string} name */
    const groupOf = (name) =>
      model.groups.find((group) => group.name === `${name} 직접 구현`);
    expect(groupOf('above')).toMatchObject({
      judged: 2,
      landing_rate: 1,
      first_review: { sample: 4, rate: 1 },
      coverage: { sample: 4, rate: 1 }
    });
    expect(groupOf('middle')).toMatchObject({
      judged: 3,
      first_review: { sample: 5, rate: 0.8 },
      coverage: { sample: 5, rate: 0.8 }
    });
    expect(groupOf('low')).toMatchObject({
      judged: 3,
      first_review: { sample: 5, rate: 0.4 },
      coverage: { sample: 5, rate: 0.5 }
    });
    expect(groupOf('middle')?.best).toEqual(
      expect.arrayContaining(['landing', 'first_review', 'coverage'])
    );
    for (const metric of ['landing', 'first_review', 'coverage']) {
      expect(groupOf('above')?.best).not.toContain(metric);
      expect(groupOf('low')?.best).not.toContain(metric);
    }
  });

  test('projects first review and coverage from raw Bead metadata through the issue index', () => {
    // Synthetic Bead: the metadata keys and value formats follow the dotfiles
    // workflow contract (`impl_review_first`, `impl_review_stats`, `impl_review`).
    const issues = compareIssueIndex('/repo/one', {
      peek: () => ({
        id_index: new Map([
          [
            'UI-1',
            {
              title: 'raw',
              metadata: {
                route: 'spec_backed',
                impl_review_first: `codex:b1/m2:c11/p2/x1:REVISE@${SHA}`,
                impl_review_stats: `r2:b0/m0:APPROVE@${SHA}`,
                impl_review: `codex@${SHA}`
              }
            }
          ]
        ])
      })
    });

    const model = projectAttempts([makeAttempt({ receipt_check: null })], {
      issues
    });

    expect(model.groups[0].first_review).toMatchObject({
      sample: 1,
      passed: 0,
      inferred: 0,
      reviewers: ['codex'],
      blocking_mean: 1
    });
    expect(model.groups[0].coverage).toMatchObject({
      sample: 1,
      reviewers: ['codex'],
      met: 11,
      partial: 2,
      missing: 1
    });
  });

  test('removes obsolete main-table fields from the reply', () => {
    const model = projectAttempts([makeAttempt()]);

    for (const field of [
      'signature',
      'signature_parts',
      'verify_source',
      'attempt',
      'representative'
    ]) {
      expect(rowsOf(model)[0]).not.toHaveProperty(field);
    }
    for (const field of [
      'success_rate',
      'success_sample',
      'unknown_count',
      'pass_caret',
      'failed_count',
      'retry_count',
      'blocking',
      'minor',
      'round'
    ]) {
      expect(model.groups[0]).not.toHaveProperty(field);
    }
  });
});

describe('worker/compare-projection collection', () => {
  test('projects production JSONL event shapes through the timeline reader', () => {
    const timeline = createBeadTimeline({
      workspace_root: '/nonexistent-projection-test-root',
      fs: /** @type {any} */ ({
        readFileSync: () =>
          [
            '{"event_id":"e1","at":15,"bead_id":"UI-1","kind":"needs_human","summary":"확인 필요"}',
            '{"event_id":"e2","at":35,"bead_id":"UI-1","kind":"queue_hold","summary":"시스템 보류: 큐 보류"}',
            '{"event_id":"e3","at":40,"bead_id":"UI-1","kind":"session_ended","attempt_id":"second","summary":"파킹 · 확인"}',
            '{"event_id":"e4","at":15,"bead_id":"UI-1","kind":"provider_hold","attempt_id":"first","summary":"환경 보류"}'
          ].join('\n')
      })
    });

    const model = projectAttempts(
      [
        makeAttempt({ attempt_id: 'first', started_at: 10, finished_at: 20 }),
        makeAttempt({ attempt_id: 'second', started_at: 25, finished_at: 30 })
      ],
      { timeline_events: { 'UI-1': timeline.readTimeline('UI-1') } }
    );
    const rows = Object.fromEntries(
      rowsOf(model).map((row) => [row.attempt_id, row])
    );

    expect(rows.first.problems.evidence.human).toEqual(['확인 필요']);
    expect(rows.second.problems.evidence.human).toEqual([
      '시스템 보류: 큐 보류',
      '파킹 · 확인'
    ]);
  });

  test('projects close_reason from the workspace issue index', () => {
    const issues = compareIssueIndex('/repo/one', {
      peek: () => ({
        id_index: new Map([
          [
            'UI-1',
            {
              title: 'closed',
              status: 'closed',
              close_reason: 'refuted: reason',
              metadata: { route: 'quick_fix' }
            }
          ],
          ['UI-2', { title: 'open' }]
        ])
      })
    });

    expect(issues['UI-1']).toMatchObject({
      status: 'closed',
      close_reason: 'refuted: reason',
      route: 'quick_fix'
    });
    expect(issues['UI-2'].close_reason).toBeNull();
  });

  test('reads one timeline per collected bead and filters environment events', () => {
    const readTimeline = vi.fn(() => [
      { event_id: 'human', kind: 'needs_human', summary: '확인', at: 1 },
      { event_id: 'hold', kind: 'queue_hold', summary: '보류', at: 2 },
      {
        event_id: 'end',
        kind: 'session_ended',
        attempt_id: 'at-1',
        summary: '파킹 · 확인',
        at: 3
      },
      {
        event_id: 'provider',
        kind: 'provider_hold',
        attempt_id: 'at-1',
        summary: '환경',
        at: 4
      }
    ]);
    const queueStore = {
      snapshot: () => ({
        attempts: {
          one: makeAttempt(),
          two: makeAttempt({ attempt_id: 'two' }),
          absent: makeAttempt({ bead_id: 'empty' })
        }
      }),
      readAttemptsForBead: (
        /** @type {string} */ _root,
        /** @type {string} */ id
      ) =>
        id === 'empty'
          ? []
          : [makeAttempt(), makeAttempt({ attempt_id: 'two' })]
    };

    const workspaces = collectCompareWorkspaces({
      roots: ['/nonexistent-projection-test-root'],
      queueStore,
      timeline: () => ({ readTimeline }),
      peek: () => null
    });

    expect(readTimeline).toHaveBeenCalledExactlyOnceWith('UI-1');
    expect(
      workspaces[0].timeline_events?.['UI-1'].map((event) => event.kind)
    ).toEqual(['needs_human', 'queue_hold', 'session_ended', 'provider_hold']);
    expect(workspaces[0].attempts).toHaveLength(2);
  });

  test('retains attempts and local human flags when one timeline read throws', () => {
    const attempt = makeAttempt({ halted_auto_advance: true });
    const queueStore = {
      snapshot: () => ({ attempts: { one: attempt } }),
      readAttemptsForBead: () => [attempt]
    };

    const workspaces = collectCompareWorkspaces({
      roots: ['/nonexistent-projection-test-root'],
      queueStore,
      peek: () => null,
      timeline: () => ({
        readTimeline: () => {
          throw new Error('unreadable');
        }
      })
    });
    const model = buildCompareModel({ workspaces });

    expect(rowsOf(model)).toHaveLength(1);
    expect(rowsOf(model)[0].problems.human).toBe(true);
    expect(rowsOf(model)[0].problems.evidence.human).toEqual([]);
  });

  test.each(['missing', 'malformed'])(
    'uses attempt evidence when a %s timeline yields no events',
    (mode) => {
      const timeline = createBeadTimeline({
        workspace_root: '/nonexistent-projection-test-root',
        fs: /** @type {any} */ ({
          readFileSync: () => {
            if (mode === 'missing') {
              throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            }
            return '{broken line\n';
          }
        })
      });
      const attempt = makeAttempt({ awaiting_user_present: true });

      const model = projectAttempts([attempt], {
        timeline_events: { 'UI-1': timeline.readTimeline('UI-1') }
      });

      expect(rowsOf(model)[0].problems.human).toBe(true);
      expect(rowsOf(model)[0].problems.evidence.human).toEqual([]);
    }
  );

  test('collects PR URLs across every lane with first-found precedence', () => {
    const queue = {
      attempts: { one: makeAttempt() },
      queue: [{ bead_id: 'UI-1', pr_url: 'queue-url' }],
      serial_lanes: [
        {
          id: 's1',
          entries: [
            { bead_id: 'UI-1', pr_url: 'later-url' },
            { bead_id: 'serial', pr_url: 'serial-url' }
          ]
        }
      ],
      pr_wait: [{ bead_id: 'wait', pr_url: 'wait-url' }],
      done: [{ bead_id: 'done', pr_url: 'done-url' }],
      merge_queue: [{ bead_id: 'merge', pr_url: 'merge-url' }],
      completion_intents: {
        'UI-1': { merge_subject: { pr_url: 'intent-later' } },
        intent: { merge_subject: { pr_url: 'intent-url' } }
      }
    };

    const workspaces = collectCompareWorkspaces({
      roots: ['/nonexistent-projection-test-root'],
      queueStore: {
        snapshot: () => queue,
        readAttemptsForBead: () => [makeAttempt()]
      },
      timeline: () => ({ readTimeline: () => [] }),
      peek: () => null
    });

    expect(workspaces[0].pr_urls).toEqual({
      'UI-1': 'queue-url',
      serial: 'serial-url',
      wait: 'wait-url',
      done: 'done-url',
      merge: 'merge-url',
      intent: 'intent-url'
    });
  });

  test.each(['read', 'parse', 'missing'])(
    'projects actual preset-store %s results through the coordinator',
    (failure) => {
      const tmp_dir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'bdui-compare-store-')
      );
      const file_path = path.join(tmp_dir, 'exec-presets.json');
      if (failure === 'read') {
        fs.mkdirSync(file_path);
      } else if (failure === 'parse') {
        fs.writeFileSync(file_path, '{broken');
      }
      const coordinator = createExecPresetCoordinator({
        presetStore: createExecPresetStore({ filePath: file_path }),
        queueStore: createQueueStore()
      });
      const runtime_spy = vi
        .spyOn(worker_runtime, 'getWorkerRuntime')
        .mockReturnValue(
          /** @type {any} */ ({ execPresetCoordinator: coordinator })
        );
      try {
        const model = compareSnapshot(
          {},
          {
            workspaces: [
              makeWorkspace({
                attempts: [
                  makeAttempt({
                    exec_preset: {
                      id: 'recorded',
                      name: 'Recorded',
                      revision: 1,
                      deviated_keys: []
                    }
                  })
                ]
              })
            ],
            catalog: null
          }
        );

        if (failure === 'missing') {
          expect(model.warnings).toEqual([]);
          expect(rowsOf(model)[0].preset).toMatchObject({
            id: 'recorded',
            name: 'Recorded(삭제됨)'
          });
        } else {
          expect(model.warnings).toEqual(['preset_store_unreadable']);
          expect(rowsOf(model)[0].preset).toBeNull();
          expect(rowsOf(model)[0]).not.toHaveProperty('preset_candidates');
        }
      } finally {
        runtime_spy.mockRestore();
        removeTempDir(tmp_dir);
      }
    }
  );

  test('reports preset-store read failure in snapshot warnings', () => {
    const runtime_spy = vi
      .spyOn(worker_runtime, 'getWorkerRuntime')
      .mockReturnValue(
        /** @type {any} */ ({
          execPresetCoordinator: {
            snapshot: () => {
              throw new Error('preset store unreadable');
            }
          }
        })
      );
    try {
      const model = compareSnapshot(
        {},
        {
          workspaces: [makeWorkspace({ attempts: [makeAttempt()] })],
          catalog: null
        }
      );

      expect(model.warnings).toEqual(['preset_store_unreadable']);
      expect(rowsOf(model)[0].preset).toBeNull();
      expect(rowsOf(model)[0]).not.toHaveProperty('preset_candidates');
    } finally {
      runtime_spy.mockRestore();
    }
  });

  test('ignores issue_types during historical preparation as well as row filtering', async () => {
    const prepareHistorical = vi.fn(async () => null);

    const model = await prepareCompareSnapshot(
      { issue_types: ['bug'] },
      {
        workspaces: [
          makeWorkspace({
            attempts: [makeAttempt()],
            issues: { 'UI-1': makeIssue({ issue_type: 'task' }) }
          })
        ],
        presets: [],
        catalog: null,
        observations: /** @type {any} */ ({
          prepareHistorical,
          get: () => null
        })
      }
    );

    expect(prepareHistorical).toHaveBeenCalledTimes(1);
    expect(rowsOf(model)).toHaveLength(1);
  });

  test('takes the current bead route ahead of session routes for the task', async () => {
    const prepareHistorical = vi.fn(async () => null);

    const model = await prepareCompareSnapshot(
      { routes: ['full_plan'] },
      {
        workspaces: [
          makeWorkspace({
            attempts: [
              makeAttempt({
                exec_values: { route: 'spec_backed' },
                route: 'quick_fix'
              })
            ],
            issues: { 'UI-1': makeIssue({ route: 'full_plan' }) }
          })
        ],
        presets: [],
        catalog: null,
        observations: /** @type {any} */ ({
          prepareHistorical,
          get: () => null
        })
      }
    );

    expect(prepareHistorical).toHaveBeenCalledTimes(1);
    expect(model.tasks[0].route).toBe('full_plan');
  });
});
