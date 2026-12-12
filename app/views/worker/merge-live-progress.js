import { html, nothing } from 'lit-html';
import { AsyncDirective, directive } from 'lit-html/async-directive.js';
import { createMergeLogPoller } from './merge-log-poller.js';
import { mergeCardStepTemplate } from './merge-steps.js';

/**
 * @import { ChildPart } from 'lit-html';
 * @import { MergeOperation } from './pr-wait-progress.js';
 * @import { MergeLogState } from './merge-log-poller.js';
 */

const poller = createMergeLogPoller();
const ESTIMATE_LABEL = '최근 성공 실행의 중앙값으로 어림한 진행';
const EMPTY_STATE = { summary: null, delayed: false };
/** @typedef {{ label: string, index: number, total: number, percent: number, failed?: boolean, detail?: string, operation?: MergeOperation }} LiveProgress */
/** @type {WeakMap<Element, { intersecting: boolean, refresh: () => void }>} */
const in_view = new WeakMap();
let observer = /** @type {IntersectionObserver|null} */ (null);

/** @param {number} elapsed_ms */
function shortElapsed(elapsed_ms) {
  const seconds = Math.floor(Math.max(0, elapsed_ms) / 1000);
  return seconds < 60 ? `${seconds}초` : `${Math.floor(seconds / 60)}분`;
}

/** @param {number} elapsed_ms */
function runningElapsed(elapsed_ms) {
  const seconds = Math.floor(Math.max(0, elapsed_ms) / 1000);
  return seconds < 60
    ? `${seconds}초째`
    : `${Math.floor(seconds / 60)}분 ${seconds % 60}초째`;
}

/**
 * @param {string} text
 * @param {string} label
 */
function logBadge(text, label) {
  return html`<span
    class="merge-live__log-badge"
    title=${label}
    aria-label=${label}
    >${text}</span
  >`;
}

/**
 * @param {number} elapsed
 * @param {number} typical
 */
function estimate(elapsed, typical) {
  const reached = elapsed >= typical;
  const percent = reached ? 100 : Math.floor((elapsed / typical) * 100);
  const label = `평소 ${shortElapsed(typical)}${reached ? ' · 평소보다 오래 걸림' : ` 중 ${shortElapsed(elapsed)} · 약 ${percent}%`}`;
  return html`<div class="merge-live__estimate">
    <span
      class="worker-plan__progress-track"
      role="progressbar"
      aria-valuenow=${percent}
      title=${ESTIMATE_LABEL}
      aria-label=${ESTIMATE_LABEL}
    >
      <span
        class="worker-plan__progress-fill"
        style=${`--progress: ${percent}%`}
      ></span>
    </span>
    <span>${label}</span>
  </div>`;
}

/**
 * @param {LiveProgress} progress
 * @param {string} workspace
 * @param {MergeLogState} state
 * @param {number} now
 */
export function mergeLiveProgressContent(progress, workspace, state, now) {
  const operation = progress.operation;
  if (!operation) {
    return mergeCardStepTemplate(progress);
  }
  const { summary, delayed } = state;
  const running = operation.state === 'running' && summary?.status !== 'ended';
  const can_open = workspace && operation.id && operation.path;
  const step = running ? summary?.step : null;
  // The queue's started_at survives automatic retry consumption. For that
  // invocation the current log boundary supplies the new run's start time.
  const since = running
    ? (summary?.attempt?.started_at ??
      (operation.retried ? null : operation.started_at))
    : operation.state === 'queued'
      ? operation.requested_at
      : null;
  const elapsed = since === null ? null : Math.max(0, now - since);
  const output_at = summary?.output_at;
  const age =
    typeof output_at === 'number' && summary?.line
      ? shortElapsed(now - output_at)
      : '';
  const typical = running ? summary?.typical_ms : null;

  return html`<div class="merge-live__stage">
      ${mergeCardStepTemplate(progress)}${step
        ? html` <span aria-hidden="true">·</span>
            <span class="merge-live__stage-name" title=${step.name}
              >${step.name}</span
            >
            <span class="merge-step__n">${step.index}/${step.total}</span>`
        : nothing}${elapsed !== null
        ? html` <span aria-hidden="true">·</span
            ><span>${runningElapsed(elapsed)}</span>`
        : nothing}
    </div>
    ${progress.detail
      ? html`<span class="merge-live__detail">${progress.detail}</span>`
      : nothing}
    ${running || (operation.state === 'failed' && can_open)
      ? html`<div class="merge-live__output">
          ${running && summary?.line
            ? html`<span class="merge-live__line">${summary.line}</span>`
            : delayed || !running
              ? nothing
              : logBadge('출력 대기', '첫 출력 대기')}
          ${age
            ? html`<span aria-hidden="true">·</span>${logBadge(
                  age,
                  `마지막 출력 ${age} 전`
                )}`
            : nothing}
          ${delayed ? logBadge('조회 지연', '로그 조회 지연') : nothing}
          ${can_open
            ? html`<button
                type="button"
                class="op-btn op-btn--ghost merge-live__open"
                data-seam="log-view-open"
                data-workspace=${workspace}
                data-log-source="operation"
                data-log-id=${operation.id}
                data-log-path=${operation.path}
              >
                로그 보기
              </button>`
            : nothing}
        </div>`
      : nothing}${running
      ? elapsed !== null && typeof typical === 'number' && typical > 0
        ? estimate(elapsed, typical)
        : html`<div class="merge-live__estimate">
            <span
              class="worker-plan__progress-track"
              role="progressbar"
              aria-label="실행 중"
            >
              <span
                class="worker-plan__progress-fill merge-live__indeterminate"
              ></span>
            </span>
          </div>`
      : nothing}`;
}

class MergeLiveProgress extends AsyncDirective {
  progress = /** @type {LiveProgress|null} */ (null);
  workspace = '';
  key = '';
  element = /** @type {Element|null} */ (null);
  subscription = /** @type {ReturnType<typeof poller.subscribe>|null} */ (null);

  /**
   * @param {ChildPart} part
   * @param {[LiveProgress, string]} args
   */
  update(part, [progress, workspace]) {
    this.progress = progress;
    this.workspace = workspace;
    const operation = progress.operation;
    const key = JSON.stringify([
      workspace,
      operation?.id,
      operation?.state,
      operation?.started_at,
      operation?.retried,
      operation?.path
    ]);
    if (key !== this.key) {
      this.disconnected();
      this.key = key;
      this.element = /** @type {Element} */ (part.parentNode);
      if (this.isConnected) {
        this.reconnected();
      }
    }
    return this.render(progress, workspace);
  }

  /**
   * @param {LiveProgress} progress
   * @param {string} workspace
   */
  render(progress, workspace) {
    return mergeLiveProgressContent(
      progress,
      workspace,
      this.subscription?.getState() ?? EMPTY_STATE,
      Date.now()
    );
  }

  disconnected() {
    if (this.element) {
      observer?.unobserve(this.element);
      in_view.delete(this.element);
    }
    this.subscription?.unsubscribe();
    this.subscription = null;
  }

  reconnected() {
    const { element, progress, workspace } = this;
    const operation = progress?.operation;
    if (
      !element ||
      !operation ||
      !['running', 'queued'].includes(operation.state)
    ) {
      return;
    }
    const id =
      operation.state === 'running' && workspace && operation.path
        ? operation.id
        : null;
    if (
      !id &&
      (operation.state === 'queued'
        ? operation.requested_at === null
        : operation.started_at === null)
    ) {
      return;
    }
    const subscription = poller.subscribe(workspace, id, this.key, () => {
      if (!element.isConnected) {
        this.disconnected();
      } else if (this.progress) {
        this.setValue(this.render(this.progress, workspace));
      }
    });
    this.subscription = subscription;
    const view = {
      intersecting: false,
      refresh: () =>
        subscription.setVisible(
          view.intersecting &&
            element.isConnected &&
            !element.closest('[data-merge-live-paused]')
        )
    };
    in_view.set(element, view);
    if (typeof IntersectionObserver === 'undefined') {
      queueMicrotask(() => {
        if (this.subscription === subscription) {
          view.intersecting = true;
          view.refresh();
        }
      });
      return;
    }
    observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const observed = in_view.get(entry.target);
        if (observed) {
          observed.intersecting = entry.isIntersecting;
          observed.refresh();
        }
      }
    });
    observer.observe(element);
  }
}

const liveProgress = directive(MergeLiveProgress);

/**
 * @param {LiveProgress} progress
 * @param {string} [workspace]
 */
export function mergeLiveProgressTemplate(progress, workspace = '') {
  return html`<div class="merge-live">
    ${liveProgress(progress, workspace)}
  </div>`;
}

/**
 * @param {Element} mount
 * @param {boolean} active
 */
export function setMergeLiveViewActive(mount, active) {
  const changed = mount.hasAttribute('data-merge-live-paused') === active;
  if (changed) {
    mount.toggleAttribute('data-merge-live-paused', !active);
    for (const element of Array.from(mount.querySelectorAll('.merge-live'))) {
      in_view.get(element)?.refresh();
    }
  }
}
