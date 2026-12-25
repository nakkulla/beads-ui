import { html } from 'lit-html';
import { SEAT_WAIT_EXPIRED } from '../../utils/failure-sentences.js';

/**
 * The six pre-merge steps a queued PR walks through (UI-c1qz), drawn on the
 * shared PR-wait card of both the Worker and the Monitor tab.
 *
 * A step is `done` only when the server's current gate verdict observed it; the
 * running stage marks one step `running` and re-opens every later step, since
 * their earlier verdicts are being retaken. Nothing is guessed done from a
 * stage that merely ended — a stage also ends when its read failed.
 */

/** @typedef {'done'|'running'|'held'|'failed'|'skipped'|'pending'} MergeTrackState */
/** @typedef {{ key: string, label: string, state: MergeTrackState }} MergeTrackStep */
/** @typedef {{ steps: MergeTrackStep[], current: number }} MergeTrackView */

/** @type {ReadonlyArray<{ key: string, label: string }>} */
export const MERGE_TRACK_STEPS = [
  { key: 'mergeability', label: '충돌 확인' },
  { key: 'execution_receipt', label: '실행 기록' },
  { key: 'review_receipt', label: '리뷰 기록' },
  { key: 'verify', label: '머지 전 검증' },
  { key: 'final', label: '최종 확인' },
  { key: 'merged', label: '머지 완료' }
];

/** @type {Record<MergeTrackState, string>} */
const STATE_LABELS = {
  done: '완료',
  running: '진행 중',
  held: '보류',
  failed: '실패',
  skipped: '생략',
  pending: '확인 전'
};

/** @type {Record<MergeTrackState, string>} */
const STATE_PIPS = {
  done: '●',
  running: '◉',
  held: '◐',
  failed: '✕',
  skipped: '–',
  pending: '○'
};

/** @type {Record<string, number>} */
const STAGE_STEPS = {
  mergeability: 0,
  execution_receipt: 1,
  review_receipt: 2,
  verify_preparing: 3,
  candidate_recheck: 4,
  merge_request: 5,
  merge_confirmation: 5
};

/**
 * Observed per-step states from one gate verdict, in step order.
 *
 * @param {Record<string, any>|null} gate
 * @returns {MergeTrackState[]}
 */
function observedStates(gate) {
  /** @type {MergeTrackState[]} */
  const states = MERGE_TRACK_STEPS.map(() => 'pending');
  const tier = gate?.tier;
  const reason = typeof gate?.reason === 'string' ? gate.reason : '';
  if (tier === 'mergeability') {
    states[0] =
      reason === 'merge_conflicting'
        ? 'failed'
        : reason === 'mergeability_unknown'
          ? 'pending'
          : 'held';
    return states;
  }
  if (!['review', 'receipt', 'verify', 'eligible'].includes(tier)) {
    return states;
  }
  states[0] = 'done';
  if (tier === 'review') {
    // The gate reads review before the execution record, so a review hold
    // leaves the execution record unread.
    states[2] = reason === 'review_receipt_undetermined' ? 'pending' : 'held';
    return states;
  }
  states[2] = 'done';
  if (tier === 'receipt') {
    states[1] = reason === 'receipt_unbacked:probe_error' ? 'pending' : 'held';
    return states;
  }
  // The gate verdict carries no execution-record outcome: the card's verdict
  // is evaluated with that record `undecidable`, and a manual merge waives
  // it. Only the merge's own live read observes it, so it stays unconfirmed.
  if (tier === 'verify') {
    states[3] =
      reason === SEAT_WAIT_EXPIRED
        ? 'held'
        : gate?.gate_badge === '검증 실패'
          ? 'failed'
          : 'pending';
    return states;
  }
  // `eligible`: verify passed, or no verification is declared at all.
  states[3] = gate?.gate_badge === '검증 완료' ? 'done' : 'skipped';
  return states;
}

/**
 * Project a queued PR's gate verdict and live stage onto the six steps, or
 * null once the PR is merged or closed (the merge progress owns that card).
 *
 * @param {{ gate: Record<string, any>|null, stage: string|null, direct?:boolean,stage_context?: string|null }} input
 * @returns {MergeTrackView|null}
 */
export function mergeTrackView(input) {
  const tier = input.gate?.tier;
  if (tier === 'merged' || tier === 'closed_unmerged') {
    return null;
  }
  const states = observedStates(input.gate);
  const running =
    input.stage_context === 'final' &&
    (input.stage === 'execution_receipt' || input.stage === 'review_receipt')
      ? 4
      : typeof input.stage === 'string' && input.stage in STAGE_STEPS
        ? STAGE_STEPS[input.stage]
        : -1;
  if (running >= 0) {
    states[running] = 'running';
    for (let index = running + 1; index < states.length; index++) {
      states[index] = 'pending';
    }
  }
  if (input.direct) {
    states[1] = 'skipped';
    states[2] = 'skipped';
    states[3] = 'skipped';
  }
  const stopped = states.findIndex(
    (state) => state === 'failed' || state === 'held'
  );
  const current =
    running >= 0
      ? running
      : stopped >= 0
        ? stopped
        : Math.max(
            0,
            states.findIndex((state) => state === 'pending')
          );
  return {
    steps: MERGE_TRACK_STEPS.map((step, index) => ({
      key: step.key,
      label: step.label,
      state: states[index]
    })),
    current
  };
}

/**
 * The compact `n/6 step · state` line with its pips; the native disclosure
 * opens the full list for mouse, keyboard and touch alike.
 *
 * @param {MergeTrackView} view
 */
export function mergeTrackTemplate(view) {
  const now = view.steps[view.current];
  const total = view.steps.length;
  return html`<details class="worker-merge-track">
    <summary class="op-btn op-btn--ghost worker-merge-track__summary">
      <span class="worker-merge-track__pips" aria-hidden="true"
        >${view.steps.map(
          (step) =>
            html`<span
              class="worker-merge-track__pip worker-merge-track__pip--${step.state}"
              >${STATE_PIPS[step.state]}</span
            >`
        )}</span
      >
      <span
        >${view.current + 1}/${total} ${now.label} ·
        ${STATE_LABELS[now.state]}</span
      >
    </summary>
    <ol class="worker-merge-track__steps" aria-label="머지 전 단계">
      ${view.steps.map(
        (step, index) =>
          html`<li
            class="worker-merge-track__step worker-merge-track__step--${step.state}"
            data-step=${step.key}
            aria-current=${index === view.current ? 'step' : 'false'}
          >
            ${step.label} · ${STATE_LABELS[step.state]}
          </li>`
      )}
    </ol>
  </details>`;
}
