import { render } from 'lit-html';
import { describe, expect, test } from 'vitest';
import { mergeTrackTemplate, mergeTrackView } from './merge-track.js';

/**
 * @param {ReturnType<typeof mergeTrackView>} view
 */
function statesOf(view) {
  return view ? view.steps.map((step) => step.state) : null;
}

const ELIGIBLE = {
  enabled: true,
  tier: 'eligible',
  gate_badge: '검증 완료',
  reason: null
};

describe('mergeTrackView', () => {
  test('lists the six pre-merge steps in queue order', () => {
    const view = mergeTrackView({ gate: null, stage: null });

    expect(view?.steps.map((step) => step.label)).toEqual([
      '충돌 확인',
      '실행 기록',
      '리뷰 기록',
      '머지 전 검증',
      '최종 확인',
      '머지 완료'
    ]);
  });

  test('marks nothing done before the PR is observed', () => {
    const view = mergeTrackView({ gate: null, stage: null });

    expect(statesOf(view)).toEqual([
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending'
    ]);
    expect(view?.current).toBe(0);
  });

  test('fails the conflict step on an observed conflict', () => {
    const gate = { tier: 'mergeability', reason: 'merge_conflicting' };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.slice(0, 2)).toEqual(['failed', 'pending']);
    expect(view?.current).toBe(0);
  });

  test('leaves an unknown mergeability unconfirmed', () => {
    const gate = { tier: 'mergeability', reason: 'mergeability_unknown' };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.[0]).toBe('pending');
  });

  test('points at the held review record rather than the unread execution record', () => {
    const gate = { tier: 'review', reason: 'review_receipt_missing' };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.slice(0, 4)).toEqual([
      'done',
      'pending',
      'held',
      'pending'
    ]);
    expect(view?.current).toBe(2);
  });

  test('leaves an undetermined review record unconfirmed', () => {
    const gate = { tier: 'review', reason: 'review_receipt_undetermined' };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.[2]).toBe('pending');
  });

  test('holds the execution record when the receipt is unbacked', () => {
    const gate = { tier: 'receipt', reason: 'receipt_unbacked:no_receipt' };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.slice(0, 3)).toEqual(['done', 'held', 'done']);
  });

  test('leaves the execution record unconfirmed when its probe failed', () => {
    const gate = { tier: 'receipt', reason: 'receipt_unbacked:probe_error' };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.[1]).toBe('pending');
  });

  test('fails the verify step on a failed verification', () => {
    const gate = { tier: 'verify', gate_badge: '검증 실패', reason: 'exit_1' };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.slice(0, 4)).toEqual([
      'done',
      'pending',
      'done',
      'failed'
    ]);
  });

  test('holds the verify step of a check that never got a seat', () => {
    const gate = {
      tier: 'verify',
      gate_badge: '검증 실패',
      reason: 'seat_wait_expired'
    };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.[3]).toBe('held');
  });

  test('leaves a missing verification unconfirmed', () => {
    const gate = {
      tier: 'verify',
      gate_badge: '검증 대기',
      reason: 'verify_missing'
    };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.[3]).toBe('pending');
  });

  test('completes the verify step only on a passed verification', () => {
    const view = mergeTrackView({ gate: ELIGIBLE, stage: null });

    expect(statesOf(view)?.[3]).toBe('done');
  });

  test('keeps the execution record unconfirmed on a gate that passed without reading it', () => {
    const view = mergeTrackView({ gate: ELIGIBLE, stage: null });

    expect(statesOf(view)).toEqual([
      'done',
      'pending',
      'done',
      'done',
      'pending',
      'pending'
    ]);
    expect(view?.current).toBe(1);
  });

  test('skips the verify step when no verification is declared', () => {
    const gate = { ...ELIGIBLE, gate_badge: '머지 가능' };

    const view = mergeTrackView({ gate, stage: null });

    expect(statesOf(view)?.[3]).toBe('skipped');
  });

  test('runs the final step during the re-read before merge', () => {
    const view = mergeTrackView({
      gate: ELIGIBLE,
      stage: 'review_receipt',
      stage_context: 'final'
    });

    expect(statesOf(view)?.slice(3, 6)).toEqual(['done', 'running', 'pending']);
    expect(view?.current).toBe(4);
  });

  test('runs the final step during the candidate recheck', () => {
    const view = mergeTrackView({
      gate: ELIGIBLE,
      stage: 'candidate_recheck'
    });

    expect(statesOf(view)?.[4]).toBe('running');
  });

  test('reopens later steps while a first-pass record read runs', () => {
    const view = mergeTrackView({ gate: ELIGIBLE, stage: 'review_receipt' });

    expect(statesOf(view)).toEqual([
      'done',
      'pending',
      'running',
      'pending',
      'pending',
      'pending'
    ]);
    expect(view?.current).toBe(2);
  });

  test('runs the merge step while the merge is requested', () => {
    const view = mergeTrackView({ gate: ELIGIBLE, stage: 'merge_request' });

    expect(statesOf(view)?.[5]).toBe('running');
  });

  test('draws no track once the PR is merged or closed', () => {
    const merged = mergeTrackView({ gate: { tier: 'merged' }, stage: null });
    const closed = mergeTrackView({
      gate: { tier: 'closed_unmerged' },
      stage: null
    });

    expect([merged, closed]).toEqual([null, null]);
  });
});

describe('mergeTrackTemplate', () => {
  test('summarizes the current step number, name and state', () => {
    const host = document.createElement('div');
    const view = mergeTrackView({
      gate: ELIGIBLE,
      stage: 'review_receipt',
      stage_context: 'final'
    });

    render(mergeTrackTemplate(/** @type {any} */ (view)), host);

    expect(
      host.querySelector('summary')?.textContent?.replace(/\s+/g, ' ').trim()
    ).toContain('5/6 최종 확인 · 진행 중');
  });

  test('opens the six steps with their states from a native disclosure', () => {
    const host = document.createElement('div');
    const view = mergeTrackView({ gate: ELIGIBLE, stage: null });

    render(mergeTrackTemplate(/** @type {any} */ (view)), host);

    expect(
      Array.from(host.querySelectorAll('details > ol > li')).map((li) =>
        li.textContent?.replace(/\s+/g, ' ').trim()
      )
    ).toEqual([
      '충돌 확인 · 완료',
      '실행 기록 · 확인 전',
      '리뷰 기록 · 완료',
      '머지 전 검증 · 완료',
      '최종 확인 · 확인 전',
      '머지 완료 · 확인 전'
    ]);
  });

  test('opens and closes the step list from its summary', () => {
    const host = document.createElement('div');
    const view = mergeTrackView({ gate: null, stage: null });
    render(mergeTrackTemplate(/** @type {any} */ (view)), host);
    const details = /** @type {HTMLDetailsElement} */ (
      host.querySelector('details')
    );
    const summary = /** @type {HTMLElement} */ (host.querySelector('summary'));

    summary.click();
    const opened = details.open;
    summary.click();

    expect([opened, details.open]).toEqual([true, false]);
  });

  test('draws the summary as a ghost operation button', () => {
    const host = document.createElement('div');
    const view = mergeTrackView({ gate: null, stage: null });

    render(mergeTrackTemplate(/** @type {any} */ (view)), host);

    expect(host.querySelector('summary')?.className).toContain(
      'op-btn op-btn--ghost'
    );
  });
});

test('shows skipped checks for a direct click despite the previous failure', () => {
  const gate = { tier: 'verify', gate_badge: '검증 실패' };

  const view = mergeTrackView({ gate, stage: null, direct: true });

  expect(view?.steps[3].state).toBe('skipped');
});
