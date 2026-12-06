import { expect, test } from 'vitest';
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
 */
function confirm(values, answers) {
  return manualReviewGate(
    {
      expected_revision: 1,
      bead_id: 'B',
      review_target: target,
      review_answers: answers
    },
    'repo',
    'resolve',
    () => 1,
    async () => ({ ok: true, value: values })
  );
}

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

test('returns the new target when the runtime or source changes', async () => {
  const gate = confirm(
    { agy_plan_review_model: 'opus' },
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
      value: { agy_spec_review_model: 'opus', agy_plan_review_model: 'self' }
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
