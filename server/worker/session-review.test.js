import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { manualReviewGate } from './session-review.js';

const target = {
  workspace: 'repo',
  bead_id: 'B',
  action: 'resolve',
  mode: 'fork',
  runtime: 'codex',
  session_id: 'old',
  revision: 1
};

/**
 * @param {Record<string,unknown>} values
 * @param {Record<string,unknown>} answers
 * @param {string} [runtime]
 */
function confirm(values, answers, runtime = target.runtime) {
  return manualReviewGate(
    {
      expected_revision: 1,
      bead_id: 'B',
      review_target: { ...target, runtime },
      review_answers: answers
    },
    'repo',
    'resolve',
    () => 1,
    async () => ({ ok: true, value: values })
  );
}

test.each(['claude', 'codex', 'agy'])(
  'accepts configured auto and forwards a separate automatic answer on %s',
  async (runtime) => {
    const plan = { model: 'auto', effort: 'auto' };
    const gate = confirm(
      { [runtime + '_spec_review_model']: 'auto' },
      { plan },
      runtime
    );

    const environment = await gate(runtime, 'fork', 'old');

    expect(JSON.parse(environment.WORKFLOW_SESSION_REVIEW)).toEqual({
      runtime,
      plan
    });
  }
);

test('stops unsupported stored automatic effort without blocking fixed choices', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'review-legacy-'));
  try {
    vi.stubEnv('HOME', home);
    vi.resetModules();
    const { manualReviewGate: legacyGate } =
      await import('./session-review.js');
    const values = {
      codex_spec_review_model: 'opus',
      codex_spec_review_effort: 'auto',
      codex_plan_review_model: 'self',
      codex_plan_review_effort: 'auto'
    };
    const open = legacyGate(
      { bead_id: 'B' },
      'repo',
      'spec',
      () => 1,
      async () => ({ ok: true, value: values })
    );

    await expect(open('codex', 'fresh')).rejects.toMatchObject({
      payload: { review_error: expect.stringContaining('사양') }
    });
    values.codex_spec_review_effort = 'high';
    await expect(open('codex', 'fresh')).resolves.toEqual({});
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    removeTempDir(home);
  }
});

test('drops an answered stage once its stored default becomes valid', async () => {
  const gate = confirm(
    { codex_spec_review_model: 'opus' },
    { spec: { model: 'skip' }, plan: { model: 'self' } }
  );

  await expect(gate('codex', 'fork', 'old')).resolves.toEqual({
    WORKFLOW_SESSION_REVIEW: JSON.stringify({
      runtime: 'codex',
      plan: { model: 'self' }
    })
  });
});

test('keeps simultaneous fresh session answers isolated', async () => {
  const first = confirm(
    { codex_plan_review_model: 'skip' },
    { spec: { model: 'opus' } }
  );
  const second = confirm(
    { codex_spec_review_model: 'self' },
    { plan: { model: 'neon', effort: 'high' } }
  );

  const opened = await Promise.all([
    first('codex', 'fork', 'old'),
    second('codex', 'fork', 'old')
  ]);

  expect(opened.map((env) => JSON.parse(env.WORKFLOW_SESSION_REVIEW))).toEqual([
    { runtime: 'codex', spec: { model: 'opus' } },
    { runtime: 'codex', plan: { model: 'neon', effort: 'high' } }
  ]);
});

test('opens without a review environment when both stages are configured', async () => {
  const gate = confirm(
    { codex_spec_review_model: 'skip', codex_plan_review_model: 'self' },
    {}
  );

  await expect(gate('codex', 'fork', 'old')).resolves.toEqual({});
});

test.each(['claude', 'codex', 'agy'])(
  'forwards a plan review answer with Opus to %s',
  async (runtime) => {
    const plan = { model: 'opus', effort: 'high' };
    const gate = confirm(
      { [`${runtime}_spec_review_model`]: 'skip' },
      { plan },
      runtime
    );

    const environment = await gate(runtime, 'fork', 'old');

    expect(JSON.parse(environment.WORKFLOW_SESSION_REVIEW)).toEqual({
      runtime,
      plan
    });
  }
);

test('returns the new target when the runtime or source changes', async () => {
  const gate = confirm(
    { agy_plan_review_model: 'unknown-reviewer' },
    { spec: { model: 'self' }, plan: { model: 'skip' } }
  );

  await expect(gate('agy', 'fresh')).rejects.toMatchObject({
    payload: {
      review_target: { runtime: 'agy', mode: 'fresh' },
      review_stages: { spec: '', plan: expect.any(String) }
    }
  });
});

test('stops a confirm if a previously configured stage now lacks an answer', async () => {
  const gate = confirm({}, { plan: { model: 'skip' } });

  await expect(gate('codex', 'fork', 'old')).rejects.toMatchObject({
    payload: { review_stages: { spec: '' } }
  });
});

test('allows a one-shot fresh conversation when both defaults are valid', async () => {
  const gate = manualReviewGate(
    { bead_id: 'B' },
    'repo',
    'spec',
    () => 3,
    async () => ({
      ok: true,
      value: { agy_spec_review_model: 'self', agy_plan_review_model: 'opus' }
    })
  );

  await expect(gate('agy', 'fresh')).resolves.toEqual({});
});

test('refuses a one-shot start when the queue changes during the defaults read', async () => {
  let revision = 3;
  const gate = manualReviewGate(
    { bead_id: 'B' },
    'repo',
    'spec',
    () => revision,
    async () => {
      revision += 1;
      return {
        ok: true,
        value: { agy_spec_review_model: 'opus', agy_plan_review_model: 'self' }
      };
    }
  );

  await expect(gate('agy', 'fresh')).rejects.toMatchObject({
    payload: { conflict: true }
  });
});

test.each([
  { model: 'skip', speed: 'default' },
  { model: 'self', effort: 'high' },
  { model: 'fable', speed: 'fast' }
])('rejects unsupported session review options %j', async (answer) => {
  const gate = confirm({ codex_plan_review_model: 'self' }, { spec: answer });

  await expect(gate('codex', 'fork', 'old')).rejects.toMatchObject({
    payload: { review_error: '세션 리뷰 선택값을 확인하세요.' }
  });
});
