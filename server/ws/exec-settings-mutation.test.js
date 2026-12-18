import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { projectedResponse } from '../__fixtures__/bd-json/projected.js';

vi.mock('../worker-url.js', () => ({
  resolveWorkerUrl: vi.fn().mockResolvedValue({
    status: 'unavailable',
    error: { code: 'helper_unavailable' }
  }),
  commonSet: vi.fn()
}));

// Capture the argv passed to the bd runner.
const runBdInWorkspace = vi.fn();
const runBdJsonProjectedInWorkspace = vi.fn();
const triggerMutationRefreshOnce = vi.fn();
const kvGetJsonInWorkspace = vi.fn();
const kvSetJsonInWorkspace = vi.fn();

// The workspace effect gate has its own tests; these state an open gate rather
// than probing the live bd binary.
vi.mock('../bd-effect-gate.js', async (importOriginal) => {
  /** @type {any} */
  const actual = await importOriginal();
  return {
    ...actual,
    requireBdJsonCapabilityForWorkspace: async () => ({ ok: true })
  };
});

vi.mock('./context.js', () => ({
  // `session-defaults-handlers.js` resolves its optional `root_dir` through
  // `targetWorkspaceOf`, which reads the connection workspace from this module
  // (UI-eey2 §9.5). These tests send no `root_dir`, so the connection root is
  // what every assertion below still addresses.
  getConnWorkspace: (/** @type {any} */ ws) => ws?.workspace || null,
  kvGetJsonAtRoot: (/** @type {any} */ _root, /** @type {any} */ key) =>
    kvGetJsonInWorkspace(null, key),
  kvSetJsonAtRoot: (
    /** @type {any} */ _root,
    /** @type {any} */ key,
    /** @type {any} */ value
  ) => kvSetJsonInWorkspace(null, key, value),
  readbackFailureDetail: (/** @type {string} */ reason) => ({
    phase: 'readback',
    write_applied: true,
    retry_safe: false,
    reason
  }),
  runBdInWorkspace: (/** @type {any} */ ws, /** @type {any} */ args) =>
    runBdInWorkspace(ws, args),
  runBdJsonProjectedInWorkspace: (
    /** @type {any} */ ws,
    /** @type {any} */ command_family,
    /** @type {any} */ args,
    /** @type {any} */ options
  ) => runBdJsonProjectedInWorkspace(ws, command_family, args, options),
  kvGetJsonInWorkspace: (/** @type {any} */ ws, /** @type {any} */ key) =>
    kvGetJsonInWorkspace(ws, key),
  kvSetJsonInWorkspace: (
    /** @type {any} */ ws,
    /** @type {any} */ key,
    /** @type {any} */ value
  ) => kvSetJsonInWorkspace(ws, key, value),
  getGitUserNameInWorkspace: () => Promise.resolve(''),
  log: () => {}
}));

vi.mock('./refresh.js', () => ({
  triggerMutationRefreshOnce: () => triggerMutationRefreshOnce()
}));

vi.mock('./monitor-handlers.js', () => ({
  invalidateSessionDefaults: () => {}
}));

const {
  buildExecSettingsArgs,
  buildImplTargetArgs,
  handleUpdateExecSettings,
  handleUpdateImplTarget
} = await import('./mutation-handlers.js');

const { handleGetSessionDefaults, handleSetSessionDefaults } =
  await import('./session-defaults-handlers.js');
const { __registerWorkerAttachmentForTest, __resetWorkerAttachmentsForTest } =
  await import('../worker/attach.js');

/**
 * @returns {{ ws: any, sent: any[] }}
 */
function fakeWs() {
  /** @type {any[]} */
  const sent = [];
  return {
    ws: {
      send: (/** @type {string} */ s) => sent.push(JSON.parse(s))
    },
    sent
  };
}

describe('buildExecSettingsArgs', () => {
  test('set produces --set-metadata key=value', () => {
    expect(buildExecSettingsArgs('UI-1', 'spec_review_model', 'codex')).toEqual(
      ['update', 'UI-1', '--set-metadata', 'spec_review_model=codex']
    );
  });

  test('set preserves the astra reviewer token', () => {
    expect(buildExecSettingsArgs('UI-1', 'spec_review_model', 'astra')).toEqual(
      ['update', 'UI-1', '--set-metadata', 'spec_review_model=astra']
    );
  });

  test('workflow_mode=standard produces --set-metadata so a bead overrides the kv default', () => {
    expect(buildExecSettingsArgs('UI-1', 'workflow_mode', 'standard')).toEqual([
      'update',
      'UI-1',
      '--set-metadata',
      'workflow_mode=standard'
    ]);
  });

  test('empty value produces --unset-metadata for any key', () => {
    expect(buildExecSettingsArgs('UI-1', 'impl_model', '')).toEqual([
      'update',
      'UI-1',
      '--unset-metadata',
      'impl_model'
    ]);
  });
});

describe('handleUpdateExecSettings', () => {
  afterEach(() => {
    __resetWorkerAttachmentsForTest();
  });
  beforeEach(() => {
    runBdInWorkspace.mockReset();
    runBdJsonProjectedInWorkspace.mockReset();
    triggerMutationRefreshOnce.mockReset();
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });
    runBdJsonProjectedInWorkspace.mockResolvedValue(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-1', metadata: {} }
      })
    );
  });

  test.each(['orchestration', 'impl_review', 'impl'])(
    'rejects a fast write governed by a Claude %s target',
    async (prefix) => {
      runBdJsonProjectedInWorkspace.mockResolvedValue(
        projectedResponse(null, {
          code: 0,
          stdoutJson: {
            id: 'UI-1',
            metadata: {
              [`${prefix}_model`]: prefix === 'impl_review' ? 'fable' : 'opus',
              ...(prefix === 'impl' ? { impl_runtime: 'claude' } : {})
            }
          }
        })
      );
      const { ws, sent } = fakeWs();

      await handleUpdateExecSettings(ws, {
        id: 'speed',
        type: 'update-exec-settings',
        payload: { id: 'UI-1', key: `${prefix}_speed`, value: 'fast' }
      });

      expect(sent[0]).toMatchObject({
        ok: false,
        error: { code: 'bad_request', message: `${prefix}_speed_unsupported` }
      });
      expect(runBdInWorkspace).not.toHaveBeenCalled();
    }
  );

  test('writes only the changed controller axes in one validated issue mutation', async () => {
    const { ws, sent } = fakeWs();
    const controller = {
      orchestration_runtime: 'claude',
      orchestration_model: 'opus',
      orchestration_effort: ''
    };
    runBdJsonProjectedInWorkspace.mockResolvedValueOnce(
      projectedResponse(null, {
        code: 0,
        stdoutJson: {
          id: 'UI-1',
          metadata: {
            orchestration_runtime: 'codex',
            orchestration_model: 'astra',
            orchestration_effort: 'ultra'
          }
        }
      })
    );

    await handleUpdateExecSettings(ws, {
      id: 'change',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', controller }
    });

    expect(sent[0].ok).toBe(true);
    expect(runBdInWorkspace.mock.calls).toEqual([
      [
        ws,
        [
          'update',
          'UI-1',
          '--set-metadata',
          'orchestration_runtime=claude',
          '--set-metadata',
          'orchestration_model=opus',
          '--unset-metadata',
          'orchestration_effort'
        ]
      ]
    ]);
  });

  test.each([
    [
      { orchestration_runtime: 'codex', orchestration_model: 'opus' },
      'provider_model_mismatch'
    ],
    [
      {
        orchestration_runtime: 'claude',
        orchestration_model: 'opus',
        orchestration_effort: 'ultra'
      },
      'invalid_orchestration_effort'
    ],
    [
      { orchestration_runtime: 'claude', orchestration_model: 'opus' },
      'orchestration_speed_unsupported'
    ]
  ])(
    'rejects incompatible controller axes %j before writing',
    async (controller, reason) => {
      const { ws, sent } = fakeWs();
      runBdJsonProjectedInWorkspace.mockResolvedValueOnce(
        projectedResponse(null, {
          code: 0,
          stdoutJson: { id: 'UI-1', metadata: { orchestration_speed: 'fast' } }
        })
      );

      await handleUpdateExecSettings(ws, {
        id: 'change',
        type: 'update-exec-settings',
        payload: { id: 'UI-1', controller }
      });

      expect(sent[0].error.message).toBe(reason);
      expect(runBdInWorkspace).not.toHaveBeenCalled();
    }
  );

  test('standard workflow_mode calls bd with --set-metadata (argv capture)', async () => {
    const { ws, sent } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r1',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key: 'workflow_mode', value: 'standard' }
    });
    expect(runBdInWorkspace).toHaveBeenCalledWith(ws, [
      'update',
      'UI-1',
      '--set-metadata',
      'workflow_mode=standard'
    ]);
    expect(sent[0].ok).toBe(true);
  });

  test('an empty value is the only per-bead deletion (3-state editor)', async () => {
    const { ws } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r1b',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key: 'workflow_mode', value: '' }
    });
    expect(runBdInWorkspace).toHaveBeenCalledWith(ws, [
      'update',
      'UI-1',
      '--unset-metadata',
      'workflow_mode'
    ]);
  });

  test('fast_track workflow_mode calls bd with --set-metadata', async () => {
    const { ws } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r2',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key: 'workflow_mode', value: 'fast_track' }
    });
    expect(runBdInWorkspace).toHaveBeenCalledWith(ws, [
      'update',
      'UI-1',
      '--set-metadata',
      'workflow_mode=fast_track'
    ]);
  });

  test('invalid enum value is rejected without shelling bd', async () => {
    const { ws, sent } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r3',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key: 'spec_review_model', value: 'bogus' }
    });
    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].ok).toBe(false);
    expect(sent[0].error.code).toBe('bad_request');
  });

  test('the retired review_model key is rejected as unknown (dotfiles-mqcj)', async () => {
    const { ws, sent } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r3b',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key: 'review_model', value: 'codex' }
    });
    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].ok).toBe(false);
    expect(sent[0].error.message).toContain('unknown exec-setting key');
  });

  test.each([
    'plan_review_model',
    'spec_review_model',
    'claude_spec_review_model'
  ])('rejects the session review key %s before a bead write', async (key) => {
    const { ws, sent } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r3c',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key, value: 'fable' }
    });
    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].ok).toBe(false);
  });

  test.each([
    ['impl_review_model', 'codex'],
    ['impl_review_model', 'astra']
  ])(
    'writes %s=%s through the metadata mutation',
    async (key, reviewer_model) => {
      const { ws, sent } = fakeWs();

      await handleUpdateExecSettings(ws, {
        id: 'astra-reviewer',
        type: 'update-exec-settings',
        payload: { id: 'UI-1', key, value: reviewer_model }
      });

      expect(runBdInWorkspace).toHaveBeenCalledWith(ws, [
        'update',
        'UI-1',
        '--set-metadata',
        `${key}=${reviewer_model}`
      ]);
      expect(sent[0].ok).toBe(true);
    }
  );

  test.each([
    ['impl_runtime', 'codex'],
    ['impl_model', 'terra'],
    ['impl_effort', 'high'],
    ['impl_runtime', '']
  ])(
    'routes an EXACT %s to the atomic implementation-target mutation',
    async (key, value) => {
      const { ws, sent } = fakeWs();
      await handleUpdateExecSettings(ws, {
        id: 'r3d',
        type: 'update-exec-settings',
        payload: { id: 'UI-1', key, value }
      });

      expect(runBdInWorkspace).not.toHaveBeenCalled();
      expect(sent[0].error.message).toContain('update-impl-target');
    }
  );

  test.each([
    ['impl_dispatch', 'delegated'],
    ['impl_dispatch', 'main'],
    ['impl_speed', 'default'],
    ['impl_speed', 'fast']
  ])('writes the session key %s=%s as a literal', async (key, value) => {
    const { ws, sent } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r3e',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key, value }
    });

    expect(runBdInWorkspace).toHaveBeenCalledWith(ws, [
      'update',
      'UI-1',
      '--set-metadata',
      `${key}=${value}`
    ]);
    expect(sent[0].ok).toBe(true);
  });

  test.each([
    ['impl_model', 'auto'],
    ['impl_effort', 'auto']
  ])(
    'preserves the %s auto literal instead of routing or dropping it',
    async (key) => {
      const { ws, sent } = fakeWs();
      await handleUpdateExecSettings(ws, {
        id: 'r3f',
        type: 'update-exec-settings',
        payload: { id: 'UI-1', key, value: 'auto' }
      });

      expect(runBdInWorkspace).toHaveBeenCalledWith(ws, [
        'update',
        'UI-1',
        '--set-metadata',
        `${key}=auto`
      ]);
      expect(sent[0].ok).toBe(true);
    }
  );

  test('rejects an out-of-enum impl_dispatch without shelling bd', async () => {
    const { ws, sent } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r3g',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key: 'impl_dispatch', value: 'sideways' }
    });

    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].error.code).toBe('bad_request');
  });

  test('the auto literal is not accepted for impl_runtime', async () => {
    const { ws, sent } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r3h',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key: 'impl_runtime', value: 'auto' }
    });

    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].ok).toBe(false);
  });

  test('unknown key is rejected', async () => {
    const { ws, sent } = fakeWs();
    await handleUpdateExecSettings(ws, {
      id: 'r4',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key: 'nope', value: 'x' }
    });
    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].ok).toBe(false);
  });

  test.each(['claude_account', 'codex_account'])(
    'writes a valid %s pin without catalog lookup',
    async (key) => {
      const { ws, sent } = fakeWs();

      await handleUpdateExecSettings(ws, {
        id: 'account-set',
        type: 'update-exec-settings',
        payload: { id: 'UI-1', key, value: 'account@example.com' }
      });

      expect(runBdInWorkspace).toHaveBeenCalledWith(ws, [
        'update',
        'UI-1',
        '--set-metadata',
        `${key}=account@example.com`
      ]);
      expect(sent[0].ok).toBe(true);
    }
  );

  test.each([0, 1])(
    'signals the waiting Bead only for a successful account write (exit %d)',
    async (code) => {
      const recheckExecAccount = vi.fn();
      const root_dir = '/exec-settings-test';
      __registerWorkerAttachmentForTest(
        root_dir,
        /** @type {any} */ ({
          scheduler: { recheckExecAccount }
        })
      );
      runBdInWorkspace.mockResolvedValue({
        code,
        stderr: code ? 'write failed' : ''
      });
      const { ws } = fakeWs();
      ws.workspace = { root_dir };

      await handleUpdateExecSettings(ws, {
        id: 'account-signal',
        type: 'update-exec-settings',
        payload: {
          id: 'UI-1',
          key: 'claude_account',
          value: 'account@example.com'
        }
      });

      expect(recheckExecAccount.mock.calls).toEqual(
        code === 0 ? [[root_dir, 'UI-1']] : []
      );
    }
  );

  test.each(['claude_account', 'codex_account'])(
    'unsets %s on an empty value',
    async (key) => {
      const { ws, sent } = fakeWs();

      await handleUpdateExecSettings(ws, {
        id: 'account-unset',
        type: 'update-exec-settings',
        payload: { id: 'UI-1', key, value: '' }
      });

      expect(runBdInWorkspace).toHaveBeenCalledWith(ws, [
        'update',
        'UI-1',
        '--unset-metadata',
        key
      ]);
      expect(sent[0].ok).toBe(true);
    }
  );

  test.each([
    ['claude_account', 'two words'],
    ['codex_account', 'line\nbreak'],
    ['claude_account', 'x'.repeat(257)]
  ])('rejects malformed %s pins', async (key, value) => {
    const { ws, sent } = fakeWs();

    await handleUpdateExecSettings(ws, {
      id: 'account-invalid',
      type: 'update-exec-settings',
      payload: { id: 'UI-1', key, value }
    });

    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].error.code).toBe('bad_request');
  });
});

describe('handleUpdateImplTarget', () => {
  beforeEach(() => {
    runBdInWorkspace.mockReset();
    runBdJsonProjectedInWorkspace.mockReset();
    triggerMutationRefreshOnce.mockReset();
    runBdInWorkspace.mockResolvedValue({ code: 0, stderr: '' });
    runBdJsonProjectedInWorkspace.mockResolvedValue(
      projectedResponse(null, {
        code: 0,
        stdoutJson: { id: 'UI-1', metadata: {} }
      })
    );
  });

  test('writes runtime model effort in one update and reads back once', async () => {
    const { ws, sent } = fakeWs();

    await handleUpdateImplTarget(ws, {
      id: 'target',
      type: 'update-impl-target',
      payload: {
        id: 'UI-1',
        impl_runtime: 'codex',
        impl_model: 'terra',
        impl_effort: 'high'
      }
    });

    expect(runBdInWorkspace).toHaveBeenCalledOnce();
    expect(runBdInWorkspace).toHaveBeenCalledWith(
      ws,
      buildImplTargetArgs('UI-1', {
        impl_runtime: 'codex',
        impl_model: 'terra',
        impl_effort: 'high'
      })
    );
    expect(runBdJsonProjectedInWorkspace).toHaveBeenCalledTimes(2);
    expect(sent[0].ok).toBe(true);
  });

  test('pins a chosen agy id as its family and effort (UI-ufgo)', async () => {
    const { ws, sent } = fakeWs();

    await handleUpdateImplTarget(ws, {
      id: 'target-agy',
      type: 'update-impl-target',
      payload: {
        id: 'UI-1',
        impl_runtime: 'agy',
        impl_model: 'gemini-4-neon-xhigh',
        impl_effort: 'auto'
      }
    });

    expect(runBdInWorkspace).toHaveBeenCalledWith(
      ws,
      buildImplTargetArgs('UI-1', {
        impl_runtime: 'agy',
        impl_model: 'neon',
        impl_effort: 'xhigh'
      })
    );
    expect(sent[0].ok).toBe(true);
  });

  test.each([
    [{ impl_runtime: 'codex', impl_model: 'auto', impl_effort: 'auto' }],
    [{ impl_runtime: 'auto', impl_model: 'auto', impl_effort: 'auto' }],
    [{ impl_runtime: 'auto', impl_model: 'auto', impl_effort: 'high' }]
  ])('accepts an auto implementation target %o', async (payload) => {
    const { ws, sent } = fakeWs();

    await handleUpdateImplTarget(ws, {
      id: 'target-auto',
      type: 'update-impl-target',
      payload: { id: 'UI-1', ...payload }
    });

    expect(runBdInWorkspace).toHaveBeenCalledOnce();
    expect(runBdInWorkspace).toHaveBeenCalledWith(
      ws,
      buildImplTargetArgs('UI-1', payload)
    );
    expect(sent[0].ok).toBe(true);
  });

  test('rejects a mismatched runtime and model without calling bd', async () => {
    const { ws, sent } = fakeWs();

    await handleUpdateImplTarget(ws, {
      id: 'target',
      type: 'update-impl-target',
      payload: {
        id: 'UI-1',
        impl_runtime: 'claude',
        impl_model: 'terra',
        impl_effort: 'high'
      }
    });

    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].error.code).toBe('bad_request');
  });

  test('stores an auto runtime with an exact model of either provider', async () => {
    const { ws, sent } = fakeWs();
    const payload = {
      impl_runtime: 'auto',
      impl_model: 'sol',
      impl_effort: 'high'
    };

    await handleUpdateImplTarget(ws, {
      id: 'target-auto-exact',
      type: 'update-impl-target',
      payload: { id: 'UI-1', ...payload, orchestration_runtime: 'claude' }
    });

    expect(runBdInWorkspace).toHaveBeenCalledOnce();
    expect(runBdInWorkspace).toHaveBeenCalledWith(
      ws,
      buildImplTargetArgs('UI-1', payload)
    );
    expect(sent[0].ok).toBe(true);
  });

  test('rejects an auto runtime whose effort the exact model does not accept', async () => {
    const { ws, sent } = fakeWs();

    await handleUpdateImplTarget(ws, {
      id: 'target-auto-effort',
      type: 'update-impl-target',
      payload: {
        id: 'UI-1',
        impl_runtime: 'auto',
        impl_model: 'opus',
        impl_effort: 'max'
      }
    });

    expect(runBdInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].error.code).toBe('bad_request');
    expect(sent[0].error.message).toContain('illegal_impl_effort');
  });

  test.each([
    ['throws', () => Promise.reject(new Error('readback exploded'))],
    [
      'returns nonzero',
      () =>
        Promise.resolve(projectedResponse(null, { code: 1, stderr: 'nope' }))
    ],
    [
      'returns malformed payload',
      () =>
        Promise.resolve(projectedResponse('show', { code: 0, stdoutJson: [] }))
    ]
  ])(
    'refreshes and reports readback failure when bd show %s',
    async (_, readback) => {
      const { ws, sent } = fakeWs();
      runBdJsonProjectedInWorkspace
        .mockResolvedValueOnce(
          projectedResponse(null, {
            code: 0,
            stdoutJson: { id: 'UI-1', metadata: {} }
          })
        )
        .mockImplementationOnce(readback);

      await handleUpdateImplTarget(ws, {
        id: 'target-readback',
        type: 'update-impl-target',
        payload: {
          id: 'UI-1',
          impl_runtime: 'codex',
          impl_model: 'terra',
          impl_effort: 'high'
        }
      });

      expect(runBdInWorkspace).toHaveBeenCalledOnce();
      expect(triggerMutationRefreshOnce).toHaveBeenCalledOnce();
      expect(sent[0].error.code).toBe('bd_readback_failed');
    }
  );
});

describe('handleGetSessionDefaults', () => {
  beforeEach(() => {
    kvGetJsonInWorkspace.mockReset();
    kvSetJsonInWorkspace.mockReset();
  });

  test('returns the stored session-default values', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: { schema: 1, workflow_mode: 'fast_track', impl_speed: 'fast' }
    });

    await handleGetSessionDefaults(ws, {
      id: 'g1',
      type: 'get-session-defaults',
      payload: {}
    });

    expect(sent[0].ok).toBe(true);
    expect(sent[0].payload.values).toEqual({
      workflow_mode: 'fast_track',
      impl_speed: 'fast'
    });
  });

  test('drops a leftover impl_dispatch from the layer and warns', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: { schema: 1, workflow_mode: 'fast_track', impl_dispatch: 'main' }
    });

    await handleGetSessionDefaults(ws, {
      id: 'g1b',
      type: 'get-session-defaults',
      payload: {}
    });

    expect(sent[0].payload.values).toEqual({ workflow_mode: 'fast_track' });
    expect(sent[0].payload.warnings).toContain('unknown_key:impl_dispatch');
  });

  test('reports an absent kv key as an empty layer without warning', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: undefined });

    await handleGetSessionDefaults(ws, {
      id: 'g2',
      type: 'get-session-defaults',
      payload: {}
    });

    expect(sent[0].payload.values).toEqual({});
    expect(sent[0].payload.warnings).toEqual([]);
  });

  test('surfaces a kv parse failure as a warning the banner can render', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: undefined,
      warning: 'kv_value_unparsable'
    });

    await handleGetSessionDefaults(ws, {
      id: 'g3',
      type: 'get-session-defaults',
      payload: {}
    });

    expect(sent[0].ok).toBe(true);
    expect(sent[0].payload.warnings).toContain('kv_value_unparsable');
  });

  test('drops an out-of-enum key and warns instead of failing the layer', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: { schema: 1, workflow_mode: 'bogus', impl_speed: 'fast' }
    });

    await handleGetSessionDefaults(ws, {
      id: 'g4',
      type: 'get-session-defaults',
      payload: {}
    });

    expect(sent[0].payload.values).toEqual({ impl_speed: 'fast' });
    expect(sent[0].payload.warnings).toContain('invalid_value:workflow_mode');
  });

  test('drops an unknown quick_fix_impl_model token and warns', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: { schema: 1, quick_fix_impl_model: 'nebula' }
    });

    await handleGetSessionDefaults(ws, {
      id: 'g4b',
      type: 'get-session-defaults',
      payload: {}
    });

    expect(sent[0].payload.values).toEqual({});
    expect(sent[0].payload.warnings).toContain(
      'invalid_value:quick_fix_impl_model'
    );
  });

  test('propagates a bd read failure as an error reply', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace.mockResolvedValue({ ok: false, error: 'db locked' });

    await handleGetSessionDefaults(ws, {
      id: 'g5',
      type: 'get-session-defaults',
      payload: {}
    });

    expect(sent[0].ok).toBe(false);
    expect(sent[0].error.code).toBe('kv_read_failed');
  });
});

describe('handleSetSessionDefaults', () => {
  beforeEach(() => {
    kvGetJsonInWorkspace.mockReset();
    kvSetJsonInWorkspace.mockReset();
  });

  test.each(['impl', 'quick_fix_impl', 'impl_review', 'quick_fix_impl_review'])(
    'rejects fast against the stored %s Claude target before writing',
    async (prefix) => {
      const { ws, sent } = fakeWs();
      kvGetJsonInWorkspace.mockResolvedValue({
        ok: true,
        value: {
          schema: 1,
          [`${prefix}_model`]: prefix.endsWith('review') ? 'fable' : 'opus'
        }
      });

      await handleSetSessionDefaults(ws, {
        id: 'stored-fast',
        type: 'set-session-defaults',
        payload: { values: { [`${prefix}_speed`]: 'fast' } }
      });

      expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
      expect(sent[0].error).toMatchObject({
        code: 'bad_request',
        message: `${prefix}_speed_unsupported`
      });
    }
  );

  test('accepts a patch when the quick_fix reviewer inherits an unsupported general speed', async () => {
    const { ws, sent } = fakeWs();
    const stored = {
      schema: 1,
      impl_review_model: 'codex',
      impl_review_speed: 'fast',
      quick_fix_impl_review_model: 'fable'
    };
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: stored })
      .mockResolvedValueOnce({
        ok: true,
        value: { ...stored, spec_review_model: 'codex' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleSetSessionDefaults(ws, {
      id: 'inherited-speed',
      type: 'set-session-defaults',
      payload: { values: { spec_review_model: 'codex' } }
    });

    expect(sent[0].ok).toBe(true);
    expect(kvSetJsonInWorkspace).toHaveBeenCalledTimes(1);
  });

  test('keeps rejecting an unsupported general speed under the general reviewer', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace.mockResolvedValue({
      ok: true,
      value: {
        schema: 1,
        impl_review_model: 'fable',
        quick_fix_impl_review_model: 'codex'
      }
    });

    await handleSetSessionDefaults(ws, {
      id: 'general-speed',
      type: 'set-session-defaults',
      payload: { values: { impl_review_speed: 'fast' } }
    });

    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].error.message).toBe('impl_review_speed_unsupported');
  });

  test('writes a valid patch and replies with the readback values', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, workflow_mode: 'fast_track' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleSetSessionDefaults(ws, {
      id: 's1',
      type: 'set-session-defaults',
      payload: { values: { workflow_mode: 'fast_track' } }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workflow_session_defaults',
      { schema: 1, workflow_mode: 'fast_track' }
    );
    expect(sent[0].ok).toBe(true);
    expect(sent[0].payload.values).toEqual({ workflow_mode: 'fast_track' });
  });

  test('re-reads before writing so a concurrent key survives last-write-wins', async () => {
    const { ws } = fakeWs();
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_speed: 'fast' }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_speed: 'fast', workflow_mode: 'standard' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleSetSessionDefaults(ws, {
      id: 's2',
      type: 'set-session-defaults',
      payload: { values: { workflow_mode: 'standard' } }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workflow_session_defaults',
      { schema: 1, impl_speed: 'fast', workflow_mode: 'standard' }
    );
  });

  test('removes a key when its requested value is null', async () => {
    const { ws } = fakeWs();
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, workflow_mode: 'fast_track' }
      })
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleSetSessionDefaults(ws, {
      id: 's3',
      type: 'set-session-defaults',
      payload: { values: { workflow_mode: null } }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workflow_session_defaults',
      { schema: 1 }
    );
  });

  test('rejects an out-of-enum value without writing', async () => {
    const { ws, sent } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 's4',
      type: 'set-session-defaults',
      payload: { values: { impl_speed: 'sideways' } }
    });

    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].ok).toBe(false);
    expect(sent[0].error.code).toBe('bad_request');
  });

  test('rejects impl_dispatch as a workspace-global write', async () => {
    const { ws, sent } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 's4b',
      type: 'set-session-defaults',
      payload: { values: { impl_dispatch: 'main' } }
    });

    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].error.code).toBe('bad_request');
  });

  test('rejects a key outside the 11 contract keys without writing', async () => {
    const { ws, sent } = fakeWs();

    await handleSetSessionDefaults(ws, {
      id: 's5',
      type: 'set-session-defaults',
      payload: { values: { orchestration_model: 'opus' } }
    });

    expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
    expect(sent[0].error.code).toBe('bad_request');
  });

  test('accepts the auto literal for impl_model and impl_effort', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, impl_model: 'auto', impl_effort: 'auto' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleSetSessionDefaults(ws, {
      id: 's6',
      type: 'set-session-defaults',
      payload: { values: { impl_model: 'auto', impl_effort: 'auto' } }
    });

    expect(sent[0].ok).toBe(true);
    expect(sent[0].payload.values).toEqual({
      impl_model: 'auto',
      impl_effort: 'auto'
    });
  });

  test('stores quick_fix_impl_model as a workspace kv key', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        value: { schema: 1, quick_fix_impl_model: 'terra' }
      });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleSetSessionDefaults(ws, {
      id: 's6b',
      type: 'set-session-defaults',
      payload: { values: { quick_fix_impl_model: 'terra' } }
    });

    expect(kvSetJsonInWorkspace).toHaveBeenCalledWith(
      ws,
      'workflow_session_defaults',
      { schema: 1, quick_fix_impl_model: 'terra' }
    );
    expect(sent[0].payload.values).toEqual({ quick_fix_impl_model: 'terra' });
  });

  test.each(['auto', 'nebula'])(
    'rejects %s as a quick_fix_impl_model without writing',
    async (token) => {
      const { ws, sent } = fakeWs();

      await handleSetSessionDefaults(ws, {
        id: 's6c',
        type: 'set-session-defaults',
        payload: { values: { quick_fix_impl_model: token } }
      });

      expect(kvSetJsonInWorkspace).not.toHaveBeenCalled();
      expect(sent[0].error.code).toBe('bad_request');
    }
  );

  test('replies with an error when the kv write fails', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace.mockResolvedValue({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({
      ok: false,
      error: 'read-only db'
    });

    await handleSetSessionDefaults(ws, {
      id: 's7',
      type: 'set-session-defaults',
      payload: { values: { workflow_mode: 'standard' } }
    });

    expect(sent[0].ok).toBe(false);
    expect(sent[0].error.code).toBe('kv_write_failed');
  });

  test('replies with an error when the readback does not confirm the write', async () => {
    const { ws, sent } = fakeWs();
    kvGetJsonInWorkspace
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } })
      .mockResolvedValueOnce({ ok: true, value: { schema: 1 } });
    kvSetJsonInWorkspace.mockResolvedValue({ ok: true });

    await handleSetSessionDefaults(ws, {
      id: 's8',
      type: 'set-session-defaults',
      payload: { values: { workflow_mode: 'fast_track' } }
    });

    expect(sent[0].ok).toBe(false);
    expect(sent[0].error.code).toBe('bd_readback_failed');
    expect(sent[0].error.details).toMatchObject({
      phase: 'readback',
      write_applied: true,
      retry_safe: false
    });
  });
});
