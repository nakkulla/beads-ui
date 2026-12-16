import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { workRecoveryReadinessEnv } from '../work-recovery-policy.js';
import { codexSpec, isShellCompletion, spawnCodex } from './codex.js';
import { makeFixtureSpawn } from './fixture-spawn.js';
import { modelRequestUnavailable } from './model-observation.js';
import { defaultTaskPrompt } from './preamble.js';

test.each([
  [
    'an unrelated nested model',
    {
      type: 'turn.failed',
      requested_model: 'gpt-6.2-astra',
      error: { code: 'model_not_found', model: 'gpt-6.2-sol' }
    },
    false
  ],
  [
    'a different model error suggesting the sent model',
    {
      type: 'turn.failed',
      error: {
        code: 'model_not_found',
        message: 'Model gpt-6.2-sol was not found. Try using gpt-6.2-astra.'
      }
    },
    false
  ],
  [
    'a confirmed agy refusal',
    {
      event: 'result',
      result: {
        status: 'ERROR',
        error: { code: 'unsupported_model', model: 'gpt-6.2-astra' }
      }
    },
    true
  ],
  [
    'a confirmed Claude result error',
    {
      type: 'result',
      is_error: true,
      errors: ['The selected model (gpt-6.2-astra) may not have access.']
    },
    true
  ],
  [
    'a temporary rate limit',
    {
      type: 'error',
      error: {
        code: 'rate_limit_exceeded',
        message:
          'Model gpt-6.2-astra is not available right now. Try again shortly.'
      }
    },
    false
  ]
])('classifies %s against the sent model', (_label, record, unavailable) => {
  expect(modelRequestUnavailable('gpt-6.2-astra', [record], null)).toBe(
    unavailable
  );
});

test.each([true, false])(
  'emits recovery grammar only for exact Codex readiness %s',
  (ready) => {
    const env = workRecoveryReadinessEnv();
    const settings = {
      env: ready
        ? env
        : Object.fromEntries(
            Object.keys(env).map((key) => [key, 'unsupported'])
          )
    };

    const built = codexSpec().buildArgv({ id: 'UI-1' }, '/tmp/ws', settings);

    expect(built.system_prompt?.includes('대기 · recovery:')).toBe(ready);
  }
);

const SUCCESS_FIXTURE = fileURLToPath(
  new URL('../__fixtures__/codex-success.jsonl', import.meta.url)
);
const FAILURE_FIXTURE = fileURLToPath(
  new URL('../__fixtures__/codex-failure.jsonl', import.meta.url)
);
const RESUME_FIXTURE = fileURLToPath(
  new URL('../__fixtures__/codex-resume.jsonl', import.meta.url)
);

const BEAD = { id: 'UI-1' };
const WS = '/tmp/ws';

describe('runner/codex argv (measured against codex 0.147.0)', () => {
  test.each([undefined, 'original'])(
    'omits the implementation result grammar for a repair (%s)',
    (resume_session_id) => {
      const settings = {
        verify_repair: true,
        launch_kind: 'conflict',
        target_base: 'main',
        fast_track: true,
        resume_session_id,
        env: workRecoveryReadinessEnv()
      };

      const built = codexSpec().buildArgv(BEAD, WS, settings);

      expect(built.system_prompt).not.toMatch(
        /대기 · recovery:|성공 ·|gh pr create/
      );
    }
  );

  test('does not suppress PR delivery for retired cleanup diagnosis settings', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { cleanup_diagnosis: true });

    expect(built.system_prompt).toContain('저장소가 요구하는 검증과 리뷰');
  });

  test('expands a catalog short name into the full model id', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'sol' });

    expect(built.command).toBe('codex');
    expect(built.args.slice(0, 4)).toEqual([
      'exec',
      '--json',
      '-m',
      'gpt-6.1-sol'
    ]);
  });

  test('passes an unknown model name through verbatim', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'gpt-experimental' });

    expect(built.args[built.args.indexOf('-m') + 1]).toBe('gpt-experimental');
  });

  test.each([false, true])(
    'passes the recorded request ID to Codex in hub mode %s',
    (hub) => {
      const spec = codexSpec();

      const built = spec.buildArgv(BEAD, WS, {
        hub,
        model: 'sol',
        requested_model_id: 'gpt-6.0-sol',
        resume_session_id: 'prior'
      });

      expect(built.args[built.args.indexOf('-m') + 1]).toBe('gpt-6.0-sol');
    }
  );

  test('adds the reasoning effort as a -c config override', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'luna', effort: 'max' });

    const i = built.args.indexOf('-c');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(built.args[i + 1]).toBe('model_reasoning_effort=max');
  });

  test('emits an explicit Standard service tier when no speed is set', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'sol' });

    expect(
      built.args.filter((arg) => arg === 'service_tier="default"')
    ).toHaveLength(1);
  });

  test('emits exactly one Fast service tier and rejects an unknown speed', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'sol', speed: 'fast' });

    expect(
      built.args.filter((arg) => arg === 'service_tier="fast"')
    ).toHaveLength(1);
    expect(built.args.join(' ')).not.toContain('priority');
    expect(built.args.join(' ')).not.toContain('features.fast_mode');
    expect(() => spec.buildArgv(BEAD, WS, { speed: 'turbo' })).toThrow(
      'unknown orchestration speed'
    );
  });

  test('takes the exec resume branch with the session id positionally', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {
      model: 'sol',
      speed: 'fast',
      resume_session_id: 'thread-1'
    });

    expect(built.args.slice(0, 6)).toEqual([
      'exec',
      'resume',
      'thread-1',
      '--json',
      '-m',
      'gpt-6.1-sol'
    ]);
    expect(
      built.args.filter((arg) => arg === 'service_tier="fast"')
    ).toHaveLength(1);
  });

  test('takes the exec fork branch when fork_session is set', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {
      model: 'sol',
      resume_session_id: 'thread-1',
      fork_session: true
    });

    expect(built.args.slice(0, 6)).toEqual([
      'exec',
      'fork',
      'thread-1',
      '--json',
      '-m',
      'gpt-6.1-sol'
    ]);
  });

  test('leaves the plain resume argv untouched when fork_session is false', () => {
    const spec = codexSpec();

    const forkless = spec.buildArgv(BEAD, WS, {
      model: 'sol',
      resume_session_id: 'thread-1',
      fork_session: false
    });

    expect(forkless.args).toEqual(
      spec.buildArgv(BEAD, WS, { model: 'sol', resume_session_id: 'thread-1' })
        .args
    );
  });

  test('resolves the same model id on the fork and resume branches', () => {
    const spec = codexSpec();

    const forked = spec.buildArgv(BEAD, WS, {
      model: 'luna',
      resume_session_id: 'thread-1',
      fork_session: true
    });
    const resumed = spec.buildArgv(BEAD, WS, {
      model: 'luna',
      resume_session_id: 'thread-1'
    });

    expect(forked.args[forked.args.indexOf('-m') + 1]).toBe(
      resumed.args[resumed.args.indexOf('-m') + 1]
    );
  });

  test('ignores fork_session when no thread id is being resumed', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {
      model: 'sol',
      fork_session: true
    });

    expect(built.args).toEqual(spec.buildArgv(BEAD, WS, { model: 'sol' }).args);
  });

  test('keeps -m on resume so the recorded model is not questioned', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {
      model: 'luna',
      resume_session_id: 'thread-1'
    });

    expect(built.args[built.args.indexOf('-m') + 1]).toBe('gpt-6-luna');
  });

  test('carries the unattended bypass flag on both branches', () => {
    const spec = codexSpec();

    const first = spec.buildArgv(BEAD, WS, { model: 'sol' });
    const resumed = spec.buildArgv(BEAD, WS, {
      model: 'sol',
      resume_session_id: 'thread-1'
    });

    expect(first.args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(resumed.args).toContain(
      '--dangerously-bypass-approvals-and-sandbox'
    );
  });

  test('leaves the hooks feature enabled on a work launch', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'sol' });

    expect(built.args).not.toContain('--disable');
  });

  test('leaves the hooks feature enabled on a review launch', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'sol', mode: 'review' });

    expect(built.args).not.toContain('--disable');
  });

  test('leaves the hooks feature enabled on a resume launch', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {
      model: 'sol',
      resume_session_id: 'thread-1'
    });

    expect(built.args).not.toContain('--disable');
  });

  test('leaves the hooks feature enabled on a fork launch', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {
      model: 'sol',
      resume_session_id: 'thread-1',
      fork_session: true
    });

    expect(built.args).not.toContain('--disable');
  });

  test('keeps CODEX_SILENT on the launch env', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'sol' });

    expect(built.env?.CODEX_SILENT).toBe('1');
  });

  test('tells a codex session to wait with the native tools only', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'sol' });

    expect(built.system_prompt).toContain('wait_agent');
    expect(built.system_prompt).not.toContain('`SendMessage`');
  });

  test('sends the contract and the task as one positional argument', () => {
    const spec = codexSpec();

    const built = spec.buildArgv({ id: 'UI-1', prompt: '작업하라' }, WS, {
      fast_track: true,
      target_base: 'main'
    });

    expect(built.args.at(-1)).toBe(
      `${built.system_prompt}\n\n${built.task_prompt}`
    );
  });

  test('exposes the same prompt pair the positional argument was built from', () => {
    const spec = codexSpec();

    const built = spec.buildArgv({ id: 'UI-1', prompt: '작업하라' }, WS, {
      fast_track: true,
      target_base: 'main'
    });

    expect(built.system_prompt).toContain('## 무인 모드');
    expect(built.system_prompt).toContain('## 가드 계약');
    expect(built.task_prompt).toBe('작업하라');
  });

  test('builds the default task prompt when the bead carries none', () => {
    const spec = codexSpec();

    const built = spec.buildArgv({ id: 'UI-9' }, WS, {});

    expect(built.task_prompt).toBe(defaultTaskPrompt('UI-9'));
  });

  test('drops the PR-submit directive for a disposition session', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {
      model: 'sol',
      disposition: 'revise_fix'
    });

    expect(built.system_prompt).not.toContain('저장소가 요구하는 검증과 리뷰');
  });

  test('spawns with CODEX_SILENT=1', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, { model: 'sol' });

    expect(built.env?.CODEX_SILENT).toBe('1');
  });

  test('a routing env overriding the same key wins', () => {
    const spec = codexSpec(undefined, { env: { CODEX_SILENT: '0' } });

    const built = spec.buildArgv(BEAD, WS, { model: 'sol' });

    expect(built.env?.CODEX_SILENT).toBe('0');
  });
});

describe('runner/codex catalog entry override (worker-multi-provider-runner §B)', () => {
  test('a config command reaches the spawn command', () => {
    const spec = codexSpec({
      command: '/opt/homebrew/bin/codex',
      models: { sol: { id: 'gpt-6-sol' } },
      efforts: []
    });

    const built = spec.buildArgv(BEAD, WS, { model: 'sol' });

    expect(built.command).toBe('/opt/homebrew/bin/codex');
  });

  test('a config model id reaches the argv', () => {
    const spec = codexSpec({
      command: 'codex',
      models: { sol: { id: 'gpt-9-preview' } },
      efforts: []
    });

    const built = spec.buildArgv(BEAD, WS, { model: 'sol' });

    expect(built.args[built.args.indexOf('-m') + 1]).toBe('gpt-9-preview');
  });
});

describe('runner/codex usage lift (UI-raqh §1 generalized)', () => {
  test('projects the codex usage names onto the tallied names', () => {
    const spec = codexSpec();

    const lifted = spec.liftUsage({
      type: 'turn.completed',
      usage: {
        input_tokens: 34610,
        cached_input_tokens: 16128,
        cache_write_input_tokens: 7,
        output_tokens: 62
      }
    });

    expect(lifted).toEqual({
      kind: 'result',
      usage: {
        input_tokens: 34610,
        output_tokens: 62,
        cache_read_input_tokens: 16128,
        cache_creation_input_tokens: 7
      }
    });
  });

  test('preserves reasoning output as an optional breakdown field', () => {
    const spec = codexSpec();

    const lifted = spec.liftUsage({
      type: 'turn.completed',
      usage: { input_tokens: 1, reasoning_output_tokens: 13 }
    });

    expect(lifted?.usage).toEqual({
      input_tokens: 1,
      reasoning_output_tokens: 13
    });
  });

  test('lifts pre-terminal rollout usage as a replaceable turn value', () => {
    const spec = codexSpec();

    const lifted = spec.liftUsage({
      type: 'token_usage_record',
      payload: {
        turn_id: 'turn-1',
        turn_token_usage: {
          input_tokens: 56733,
          cached_input_tokens: 37376,
          output_tokens: 448,
          reasoning_output_tokens: 146
        }
      }
    });

    expect(lifted).toEqual({
      kind: 'message',
      usage: {
        message_id: 'turn-1',
        input_tokens: 56733,
        cache_read_input_tokens: 37376,
        output_tokens: 448,
        reasoning_output_tokens: 146
      }
    });
  });

  test('lifts the app-server reasoning output spelling', () => {
    const spec = codexSpec();

    const lifted = spec.liftUsage({
      type: 'turn.completed',
      usage: { input_tokens: 1, reasoningOutputTokens: 13 }
    });

    expect(lifted?.usage).toEqual({
      input_tokens: 1,
      reasoning_output_tokens: 13
    });
  });

  test('returns null when no field is a finite number', () => {
    const spec = codexSpec();

    const lifted = spec.liftUsage({
      type: 'turn.completed',
      usage: { input_tokens: 'lots' }
    });

    expect(lifted).toBeNull();
  });

  test('returns null for an event that carries no usage', () => {
    const spec = codexSpec();

    expect(spec.liftUsage({ type: 'turn.started' })).toBeNull();
    expect(spec.liftUsage({ type: 'turn.completed' })).toBeNull();
    expect(spec.liftUsage(null)).toBeNull();
  });
});

describe('runner/codex event normalization', () => {
  test('maps a completed agent_message to a text event', () => {
    const spec = codexSpec();

    const out = spec.normalize({
      type: 'item.completed',
      item: { id: 'item_2', type: 'agent_message', text: 'DONE' }
    });

    expect(out).toMatchObject({ kind: 'text', text: 'DONE' });
  });

  test('maps a started command_execution to a shell tool event', () => {
    const spec = codexSpec();

    const out = spec.normalize({
      type: 'item.started',
      item: { id: 'item_1', type: 'command_execution', command: 'ls -al' }
    });

    expect(out).toMatchObject({
      kind: 'tool',
      name: 'shell',
      input: { command: 'ls -al' }
    });
  });

  test('drops the completed command_execution so one execution is one event', () => {
    const spec = codexSpec();

    const out = spec.normalize({
      type: 'item.completed',
      item: {
        id: 'item_1',
        type: 'command_execution',
        command: 'ls -al',
        exit_code: 0,
        status: 'completed'
      }
    });

    expect(out).toBeNull();
  });

  test('maps a completed error item to an error event', () => {
    const spec = codexSpec();

    const out = spec.normalize({
      type: 'item.completed',
      item: { id: 'item_0', type: 'error', message: '모델 불일치' }
    });

    expect(out).toMatchObject({ kind: 'error', message: '모델 불일치' });
  });

  test('maps a top-level error to an error event', () => {
    const spec = codexSpec();

    const out = spec.normalize({ type: 'error', message: '400' });

    expect(out).toMatchObject({ kind: 'error', message: '400' });
  });

  test('maps turn.failed to an error event carrying the nested message', () => {
    const spec = codexSpec();

    const out = spec.normalize({
      type: 'turn.failed',
      error: { message: 'invalid effort' }
    });

    expect(out).toMatchObject({ kind: 'error', message: 'invalid effort' });
  });

  test('maps turn.completed to a result event carrying the usage', () => {
    const spec = codexSpec();

    const out = spec.normalize({
      type: 'turn.completed',
      usage: { input_tokens: 5, output_tokens: 2 }
    });

    expect(out).toMatchObject({
      kind: 'result',
      usage: { input_tokens: 5, output_tokens: 2 }
    });
  });

  test('drops reasoning and turn.started', () => {
    const spec = codexSpec();

    expect(
      spec.normalize({
        type: 'item.completed',
        item: { id: 'item_0', type: 'reasoning', text: '**Thinking**' }
      })
    ).toBeNull();
    expect(spec.normalize({ type: 'turn.started' })).toBeNull();
  });

  test('emits no warning for the start event', () => {
    const event = codexSpec().normalize({
      type: 'thread.started',
      thread_id: 'x'
    });

    expect(event).toBeNull();
  });
});

describe('runner/codex shell completion (UI-zoig §3.4)', () => {
  test('recognizes a completed command execution', () => {
    const raw = {
      type: 'item.completed',
      item: {
        id: 'item_1',
        type: 'command_execution',
        command: "/bin/zsh -lc 'cat x'",
        aggregated_output: 'x',
        exit_code: 0,
        status: 'completed'
      }
    };

    expect(isShellCompletion(raw)).toBe(true);
  });

  test('rejects the started twin of a command execution', () => {
    const raw = {
      type: 'item.started',
      item: {
        id: 'item_1',
        type: 'command_execution',
        command: "/bin/zsh -lc 'cat x'",
        aggregated_output: '',
        exit_code: null,
        status: 'in_progress'
      }
    };

    expect(isShellCompletion(raw)).toBe(false);
  });

  test('rejects a completed item that is not a command execution', () => {
    const raw = {
      type: 'item.completed',
      item: { id: 'item_2', type: 'agent_message', text: 'done' }
    };

    expect(isShellCompletion(raw)).toBe(false);
  });

  test('exposes the predicate on the adapter spec', () => {
    const spec = codexSpec();

    expect(spec.isShellCompletion).toBe(isShellCompletion);
  });
});

describe('runner/codex session id (spec §2)', () => {
  test('reads thread_id off thread.started', () => {
    const spec = codexSpec();

    expect(
      spec.extractSessionId?.({ type: 'thread.started', thread_id: 'th-1' })
    ).toBe('th-1');
  });

  test('returns null for any other line or an empty id', () => {
    const spec = codexSpec();

    expect(spec.extractSessionId?.({ type: 'turn.started' })).toBeNull();
    expect(
      spec.extractSessionId?.({ type: 'thread.started', thread_id: '' })
    ).toBeNull();
  });
});

describe('runner/codex fail-closed approval safety net', () => {
  test('flags an approval-shaped event type', () => {
    const spec = codexSpec();

    expect(spec.detectQuestion({ type: 'turn.approval_requested' })).toContain(
      'approval'
    );
  });

  test('flags an approval-shaped item type', () => {
    const spec = codexSpec();

    expect(
      spec.detectQuestion({
        type: 'item.started',
        item: { id: 'i', type: 'command_approval' }
      })
    ).toContain('approval');
  });

  test('passes an ordinary command execution', () => {
    const spec = codexSpec();

    expect(
      spec.detectQuestion({
        type: 'item.started',
        item: { id: 'i', type: 'command_execution', command: 'ls' }
      })
    ).toBeNull();
  });
});

describe('runner/codex shell command extraction (merge guard seam)', () => {
  test('returns the command of a started command_execution', () => {
    const spec = codexSpec();

    expect(
      spec.extractShellCommand?.({
        type: 'item.started',
        item: { id: 'i', type: 'command_execution', command: 'git push' }
      })
    ).toEqual({ command: 'git push', id: 'i' });
  });

  test('exposes no guard mirror probe, so a codex session never defers', () => {
    const spec = codexSpec();

    expect(spec.probeGuardMirror).toBeUndefined();
  });

  test('returns null for the completed twin so the guard judges once', () => {
    const spec = codexSpec();

    expect(
      spec.extractShellCommand?.({
        type: 'item.completed',
        item: { id: 'i', type: 'command_execution', command: 'git push' }
      })
    ).toBeNull();
  });
});

describe('runner/codex verdict (last turn terminal event)', () => {
  test('succeeds on a turn.completed', () => {
    const spec = codexSpec();

    expect(
      spec.verdict({
        raw: [{ type: 'turn.started' }, { type: 'turn.completed' }],
        exit: 0,
        blocked: false
      })
    ).toEqual({ success: true, reason: 'ok', summary: 'no_result' });
  });

  test('fails on a turn.failed', () => {
    const spec = codexSpec();

    expect(
      spec.verdict({
        raw: [{ type: 'turn.completed' }, { type: 'turn.failed' }],
        exit: 1,
        blocked: false
      })
    ).toEqual({
      success: false,
      reason: 'turn_failed',
      summary: 'no_result'
    });
  });

  test('fails with no_result on a stream with no terminal turn event', () => {
    const spec = codexSpec();

    expect(
      spec.verdict({
        raw: [{ type: 'thread.started', thread_id: 'x' }],
        exit: 0,
        blocked: false
      })
    ).toEqual({
      success: false,
      reason: 'no_result',
      summary: 'no_result'
    });
  });
});

describe('runner/codex provider outage hook', () => {
  test('returns null while codex outage patterns remain unsupported', () => {
    const spec = codexSpec();
    const raw = [
      { type: 'turn.failed', error: { message: 'API Error: 529 Overloaded' } }
    ];

    const result = spec.classifyProviderOutage?.({ raw, stderr_tail: null });

    expect(result).toBeNull();
  });
});

describe('runner/codex verdict summary (worker-failure-tiers §6)', () => {
  /**
   * @param {string} text
   * @returns {any}
   */
  function agentMessage(text) {
    return {
      type: 'item.completed',
      item: { id: 'i', type: 'agent_message', text }
    };
  }

  /**
   * @param {string} message
   * @returns {any}
   */
  function turnFailed(message) {
    return { type: 'turn.failed', error: { message } };
  }

  test('reports the no_result literal for a stream that said nothing', () => {
    const v = codexSpec().verdict({
      raw: [{ type: 'turn.completed' }],
      exit: 0,
      blocked: false
    });

    expect(v.summary).toBe('no_result');
  });

  test('reports the last agent message when the turn completed', () => {
    const v = codexSpec().verdict({
      raw: [
        agentMessage('첫 보고'),
        agentMessage('마지막 보고'),
        { type: 'turn.completed' }
      ],
      exit: 0,
      blocked: false
    });

    expect(v.summary).toBe('마지막 보고');
  });

  test('prefers a failed turn error message over the agent message', () => {
    const v = codexSpec().verdict({
      raw: [agentMessage('작업을 정리했습니다'), turnFailed('fetch failed')],
      exit: 1,
      blocked: false
    });

    expect(v).toEqual({
      success: false,
      reason: 'turn_failed',
      summary: 'fetch failed'
    });
  });

  test('falls back to the agent message when the failed turn carries no message', () => {
    const v = codexSpec().verdict({
      raw: [
        agentMessage('테스트가 실패했습니다'),
        { type: 'turn.failed', error: {} }
      ],
      exit: 1,
      blocked: false
    });

    expect(v.summary).toBe('테스트가 실패했습니다');
  });

  test('keeps the first non-empty line, cut at 200 characters', () => {
    const v = codexSpec().verdict({
      raw: [turnFailed(`\n\n  ${'y'.repeat(300)}\n뒷줄`)],
      exit: 1,
      blocked: false
    });

    expect(v.summary).toBe('y'.repeat(200));
  });

  test('carries the summary out of the session engine', async () => {
    const spawn_impl = makeFixtureSpawn({ file: SUCCESS_FIXTURE, exit: 0 });

    const v = await spawnCodex(BEAD, WS, { model: 'sol' }, { spawn_impl }).done;

    expect(v.summary).toBe('DONE');
  });

  test('classifies a successful process by its canonical failure result', async () => {
    const spawn_impl = makeFixtureSpawn({
      lines: [
        JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
        JSON.stringify(agentMessage('실패 · 동기화 충돌\n상세 설명')),
        JSON.stringify({ type: 'turn.completed' })
      ],
      exit: 0
    });

    const v = await spawnCodex(BEAD, WS, { model: 'sol' }, { spawn_impl }).done;

    expect(v.success).toBe(true);
    expect(v.summary).toBe('실패 · 동기화 충돌');
    expect(v.terminal_result).toEqual({ kind: 'failure' });
  });

  test('ignores terminal-looking prose after an unmarked first line', async () => {
    const spawn_impl = makeFixtureSpawn({
      lines: [
        JSON.stringify(agentMessage('작업을 마쳤습니다\n실패 · 인용문')),
        JSON.stringify({ type: 'turn.completed' })
      ],
      exit: 0
    });

    const v = await spawnCodex(BEAD, WS, { model: 'sol' }, { spawn_impl }).done;

    expect(v.terminal_result).toBeNull();
  });
});

describe('runner/codex fixture replay through the session engine', () => {
  test.each(['gh pr merge 42', 'git push --no-verify origin feature'])(
    'records a command warning without signaling: %s',
    async (command) => {
      const spawn_impl = makeFixtureSpawn({
        lines: [
          JSON.stringify({
            type: 'item.started',
            item: { id: 'cmd-1', type: 'command_execution', command }
          }),
          JSON.stringify({ type: 'turn.completed' })
        ]
      });
      const kill_impl = vi.fn();

      const verdict = await spawnCodex(BEAD, WS, {}, { spawn_impl, kill_impl })
        .done;

      expect(verdict.success).toBe(true);
      expect(
        verdict.events.some((event) => event.guard_warning?.command === command)
      ).toBe(true);
      expect(kill_impl).not.toHaveBeenCalled();
    }
  );
  test('replays the success fixture to an ok verdict', async () => {
    const spawn_impl = makeFixtureSpawn({ file: SUCCESS_FIXTURE, exit: 0 });

    const v = await spawnCodex(BEAD, WS, { model: 'sol' }, { spawn_impl }).done;

    expect(v.success).toBe(true);
    expect(v.reason).toBe('ok');
  });

  test('emits the thread id once on the success fixture', async () => {
    const spawn_impl = makeFixtureSpawn({ file: SUCCESS_FIXTURE, exit: 0 });
    const handle = spawnCodex(BEAD, WS, { model: 'sol' }, { spawn_impl });
    /** @type {string[]} */
    const ids = [];
    handle.events.on('session_id', (id) => ids.push(id));

    await handle.done;

    expect(ids).toEqual(['019fe700-4fd3-7990-89a9-3b9896824273']);
  });

  test('carries the fixture usage onto the result event', async () => {
    const spawn_impl = makeFixtureSpawn({ file: SUCCESS_FIXTURE, exit: 0 });

    const v = await spawnCodex(BEAD, WS, { model: 'sol' }, { spawn_impl }).done;

    expect(v.events.find((e) => e.kind === 'result')?.usage).toEqual({
      input_tokens: 34610,
      output_tokens: 62,
      cache_read_input_tokens: 16128,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 13
    });
  });

  test('emits one shell tool event for the fixture command execution', async () => {
    const spawn_impl = makeFixtureSpawn({ file: SUCCESS_FIXTURE, exit: 0 });

    const v = await spawnCodex(BEAD, WS, { model: 'sol' }, { spawn_impl }).done;

    expect(v.events.filter((e) => e.kind === 'tool')).toHaveLength(1);
  });

  test('replays the failure fixture to a turn_failed verdict', async () => {
    const spawn_impl = makeFixtureSpawn({ file: FAILURE_FIXTURE, exit: 1 });

    const v = await spawnCodex(BEAD, WS, { model: 'sol' }, { spawn_impl }).done;

    expect(v.success).toBe(false);
    expect(v.reason).toBe('turn_failed');
  });

  test('survives the resume fixture model-mismatch warning', async () => {
    const spawn_impl = makeFixtureSpawn({ file: RESUME_FIXTURE, exit: 0 });

    const v = await spawnCodex(
      BEAD,
      WS,
      {
        model: 'sol',
        resume_session_id: '019fe700-4fd3-7990-89a9-3b9896824273'
      },
      { spawn_impl }
    ).done;

    expect(v.success).toBe(true);
    expect(
      v.events.filter((e) => e.kind === 'error' && !e.guard_warning)
    ).toHaveLength(1);
  });

  test('forwards the routing env to the codex command', async () => {
    const spawn_impl = makeFixtureSpawn({ file: SUCCESS_FIXTURE, exit: 0 });

    await spawnCodex(
      BEAD,
      WS,
      { model: 'sol' },
      { spawn_impl, routing_env: { OPENAI_BASE_URL: 'http://127.0.0.1:9' } }
    ).done;

    expect(spawn_impl.captured.calls[0].options.env.OPENAI_BASE_URL).toBe(
      'http://127.0.0.1:9'
    );
  });

  test('spawns the catalog entry command handed in through deps', async () => {
    const spawn_impl = makeFixtureSpawn({ file: SUCCESS_FIXTURE, exit: 0 });

    await spawnCodex(
      BEAD,
      WS,
      { model: 'sol' },
      {
        spawn_impl,
        catalog_entry: {
          command: '/opt/codex',
          models: { sol: { id: 'gpt-6-sol' } },
          efforts: []
        }
      }
    ).done;

    expect(spawn_impl.captured.calls[0].command).toBe('/opt/codex');
  });
});

test('launches Astra with its exact model ID and selected reasoning effort', () => {
  const spec = codexSpec();

  const built = spec.buildArgv(BEAD, WS, { model: 'astra', effort: 'high' });

  expect(built.args.slice(0, 4)).toEqual([
    'exec',
    '--json',
    '-m',
    'gpt-6-astra'
  ]);
  expect(built.args).toContain('model_reasoning_effort=high');
  expect(built.args).toContain('service_tier="default"');
});

describe('runner/codex attempt facts delivery (spec D1)', () => {
  /**
   * @param {string} controller_runtime
   * @returns {any}
   */
  function factsFor(controller_runtime) {
    return {
      attempt_id: 'att-1',
      bead_id: 'UI-1',
      route: 'spec_backed',
      base: null,
      worktree: null,
      dotfiles_root: null,
      workflow_python: null,
      node_modules: null,
      remote_tip: null,
      selector_inputs: [],
      reviewer_preset: null,
      bead_status: null,
      claimed_by_worker: false,
      scripts: [
        {
          command: `python3 /skills/impl-selector.py --controller-runtime ${controller_runtime} --route spec_backed`,
          note: null
        }
      ],
      pitfalls: null
    };
  }

  test('names codex as the selector controller runtime', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {
      attempt_facts: factsFor('codex')
    });

    expect(built.system_prompt).toContain('## 시도 사실');
    expect(built.system_prompt).toContain('--controller-runtime codex');
    expect(built.system_prompt).not.toContain('--controller-runtime claude');
  });

  test('emits no facts block when the launch carries none', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {});

    expect(built.system_prompt).not.toContain('## 시도 사실');
  });

  test('keeps the facts card out of the read-only review shape', () => {
    const spec = codexSpec();

    const built = spec.buildArgv(BEAD, WS, {
      mode: 'review',
      attempt_facts: factsFor('codex')
    });

    expect(built.system_prompt).not.toContain('## 시도 사실');
  });
});

test('classifies an agy implementation result from a paired Codex command', () => {
  const raw = [
    {
      type: 'item.completed',
      item: {
        type: 'command_execution',
        id: 'call-1',
        command:
          'python3 /tools/outer_lifecycle.py start --request-file /tmp/req.json',
        aggregated_output: JSON.stringify({
          outer_transport: 'agy_runner_outer',
          run_id: 'run-1',
          launch_id: 'leaf-1',
          terminal: true,
          live: false,
          bridge_result: {
            transport: 'agy_runner',
            mode: 'implement',
            launch_id: 'leaf-1',
            requested_model: 'gemini-4-neon-high',
            error_code: 'usage_limit',
            account_key: 'b'.repeat(64)
          }
        })
      }
    }
  ];

  const result = codexSpec().classifyProviderRecoveryOutage?.({ raw });

  expect(result?.leaf).toMatchObject({
    runner: 'agy',
    launch_id: 'leaf-1',
    account_key: 'b'.repeat(64)
  });
});
