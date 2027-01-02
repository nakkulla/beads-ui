import { expect, test, vi } from 'vitest';
import { createLaunchFeedback } from './launch-feedback.js';

const WS = '/one';

test('late delivery removes a previous countdown after a rung changes', () => {
  const feedback = createLaunchFeedback(vi.fn());
  const active = feedback.begin(WS, 'B', 'retry', 'f', 'a');
  feedback.update(active, { stage: 'waiting', reason: 'admission' });
  const row = {
    bead_id: 'B',
    attempts: 1,
    origin_attempt_id: 'a',
    next_at: 2000,
    deferred_reason: 'provider_gate'
  };
  const queue = /** @type {any} */ ({
    attempts: {
      a: {
        bead_id: 'B',
        attempt_id: 'a',
        status: 'retry_wait',
        retry: { ...row, next_at: 100 }
      }
    },
    lineages: [row]
  });

  const first = feedback.snapshot(WS, queue).B;
  row.attempts++;
  const later = feedback.snapshot(WS, queue).B;

  expect(first).toMatchObject({ next_check_at: 2000, reason: 'provider_gate' });
  expect(later?.next_check_at).toBeUndefined();
});

function installing() {
  const notify = vi.fn();
  const feedback = createLaunchFeedback(notify);
  const row = feedback.begin(WS, 'B', 'start', 'first');
  feedback.update(row, { stage: 'install' });
  notify.mockClear();
  return { feedback, notify, row };
}

/** @param {ReturnType<typeof createLaunchFeedback>} feedback */
function shown(feedback) {
  return feedback.current(WS, 'B')?.value;
}

test('describes the wait and then the run of the current installation', () => {
  const { feedback, row } = installing();

  feedback.install(row, { state: 'waiting', reason: 'repo_limit' });
  const waiting = shown(feedback)?.install;
  feedback.install(row, { state: 'running' });
  const running = shown(feedback)?.install;

  expect(waiting).toEqual({ state: 'waiting', reason: 'repo_limit' });
  expect(running).toEqual({ state: 'running' });
});

test('withdraws the description once nothing current is known', () => {
  const { feedback, row } = installing();
  feedback.install(row, { state: 'waiting', reason: 'capacity' });

  feedback.install(row, null);

  expect(shown(feedback)).not.toHaveProperty('install');
});

test('announces an observation only when it changes what is shown', () => {
  const { feedback, notify, row } = installing();

  feedback.install(row, null);
  feedback.install(row, { state: 'waiting', reason: 'capacity' });
  feedback.install(row, { state: 'waiting', reason: 'capacity' });

  expect(notify.mock.calls).toEqual([[WS]]);
});

test('leaves the installation behind when the launch moves on', () => {
  const { feedback, row } = installing();
  feedback.install(row, { state: 'running' });

  feedback.update(row, { stage: 'rechecking' });
  feedback.install(row, { state: 'waiting', reason: 'reserved' });

  expect(shown(feedback)).toEqual({
    operation: 'start',
    feedback_id: 'first',
    stage: 'rechecking'
  });
});

test('ignores the installation of a launch that another one replaced', () => {
  const { feedback, row } = installing();
  feedback.snapshot(WS, /** @type {any} */ ({ queue: [], attempts: {} }));
  const next = feedback.begin(WS, 'B', 'start', 'second');
  feedback.update(next, { stage: 'install' });

  feedback.install(row, { state: 'waiting', reason: 'capacity' });

  expect(shown(feedback)).toEqual({
    operation: 'start',
    feedback_id: 'second',
    stage: 'install'
  });
});

test('names another owner as the reason a start waits', () => {
  const feedback = createLaunchFeedback(vi.fn());
  feedback.begin(WS, 'B', 'start', 'first');

  feedback.wait(WS, 'B', 'not_ready:in_progress');

  expect(shown(feedback)).toMatchObject({
    stage: 'waiting',
    reason: 'not_ready:in_progress'
  });
});
