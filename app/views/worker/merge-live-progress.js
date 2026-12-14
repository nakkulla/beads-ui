import { html, nothing } from 'lit-html';
import { AsyncDirective, directive } from 'lit-html/async-directive.js';
import { sanitizeOutput } from '../../../server/worker/output-sanitize.js';
import { reportedFailureSummary } from '../../utils/failure-sentences.js';
import { deployResultLabel } from '../../utils/quickfix-resume-kind.js';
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
/** @typedef {{ id: string, state: string, invocation: string, attempt_id: string, first_failed_at: number|null, started_at: number|null, retried: boolean, path: string|null, requested_at?: number|null }} DirectDeployment */
/** @typedef {{ label: string, index: number, total: number, percent: number, failed?: boolean, detail?: string, operation?: MergeOperation } | { operation: DirectDeployment, detail?: never }} LiveProgress */
// A tab can remount between a terminal summary and the next queue snapshot.
/** @type {Set<string>} */
const ended = new Set();

/** @param {string} key */
function rememberEnd(key) {
  ended.add(key);
  if (ended.size > 512) {
    ended.delete(/** @type {string} */ (ended.values().next().value));
  }
}

/** @param {string|null|undefined} text */
export function cardText(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return '';
  }
  // The bounded summary can end partway through a JSON value. Short tokens
  // like [0] are also common in prose, where they identify a process.
  const line = sanitizeOutput(text).trim();
  let visible = line;
  const payload =
    /(\{\s*\}|\[\s*\d*\s*\])|\{\s*"|\[\s*(?:["{[]|true\b|false\b|null\b|-?\d+[\s,.eE\]])/g;
  for (const match of line.matchAll(payload)) {
    const prefix = line.slice(0, match.index).trimEnd();
    if (match[1] && match[1] !== line && !/[:=]$/.test(prefix)) {
      continue;
    }
    visible = prefix.replace(/[:=]$/, '').trimEnd();
    break;
  }
  return (
    visible.replace(
      /\S*\/\S{24,}|(?:^|(?<=[\s=:(]))(?:~?\/|\.{1,2}\/|[\w.-]+\/[a-zA-Z_.-])\S*/g,
      '…'
    ) || '구조화된 출력'
  );
}

/**
 * @param {any} operation
 * @param {string} [summary]
 */
export function deploymentFailure(operation, summary) {
  const failure = operation?.failure;
  const cause = [failure?.detail, summary]
    .map((value) => cardText(reportedFailureSummary(value, failure?.code)))
    .find((text) => text && !['구조화된 출력', '…'].includes(text));
  return `배포 실패 · ${cause ? cause.split('\n')[0] : '상세 로그 확인'}`;
}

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
    return 'label' in progress ? mergeCardStepTemplate(progress) : nothing;
  }
  const { summary, delayed } = state;
  const running = operation.state === 'running' && summary?.status !== 'ended';
  const direct = !('label' in progress);
  if (direct && !running) {
    return html`<span>${deployResultLabel(operation.state)}</span>`;
  }
  const can_open = workspace && operation.id && operation.path;
  const step = running ? summary?.step : null;
  const name = cardText(step?.name);
  const line = cardText(summary?.line);
  const unavailable = direct && (delayed || !can_open);
  // Direct deployments already exclude stale starts in the server projection.
  // A merge operation can still carry the first launch time across a retry.
  const since = running
    ? (summary?.attempt?.started_at ??
      (!direct && operation.retried ? null : operation.started_at))
    : operation.state === 'queued'
      ? (operation.requested_at ?? null)
      : null;
  const elapsed = since === null ? null : Math.max(0, now - since);
  const output_at = summary?.output_at;
  const age =
    typeof output_at === 'number' && summary?.line
      ? shortElapsed(now - output_at)
      : '';
  const typical = running ? summary?.typical_ms : null;

  return html`<div class="merge-live__stage">
      ${!direct
        ? mergeCardStepTemplate(progress)
        : html`<span>🚀 배포 중</span>`}${step && name
        ? html` <span aria-hidden="true">·</span>
            <span class="merge-live__stage-name" title=${name}>${name}</span>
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
          ${unavailable
            ? logBadge('로그 확인 불가', '로그 확인 불가')
            : running && line
              ? html`<span class="merge-live__line">${line}</span>`
              : delayed || !running
                ? nothing
                : logBadge(
                    direct ? '아직 출력 없음' : '출력 대기',
                    '첫 출력 대기'
                  )}
          ${!direct && age
            ? html`<span aria-hidden="true">·</span>${logBadge(
                  age,
                  `마지막 출력 ${age} 전`
                )}`
            : nothing}
          ${!direct && delayed
            ? logBadge('조회 지연', '로그 조회 지연')
            : nothing}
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
                ${direct ? '상세 로그' : '로그 보기'}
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
  invocation = '';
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
    this.invocation =
      operation && 'invocation' in operation
        ? JSON.stringify([workspace, operation.id, operation.invocation])
        : '';
    if (
      this.invocation &&
      !('label' in progress) &&
      operation?.state !== 'running'
    ) {
      rememberEnd(this.invocation);
    }
    const key = JSON.stringify([
      workspace,
      this.invocation,
      operation?.id,
      operation?.state,
      operation?.started_at,
      operation?.retried,
      operation && 'first_failed_at' in operation
        ? operation.first_failed_at
        : null,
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
    if (this.invocation && ended.has(this.invocation)) {
      return html`<span
        >${deployResultLabel(progress.operation?.state ?? 'running')}</span
      >`;
    }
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
      ended.has(this.invocation) ||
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
    const subscription = poller.subscribe(
      workspace,
      id,
      this.key,
      (state) => {
        if (subscription !== this.subscription) {
          return;
        }
        if (
          this.invocation &&
          (state.summary?.status === 'ended' || ended.has(this.invocation))
        ) {
          rememberEnd(this.invocation);
          this.disconnected();
        }
        if (!element.isConnected) {
          this.disconnected();
        } else if (this.progress) {
          this.setValue(this.render(this.progress, workspace));
        }
      },
      'invocation' in operation ? operation : undefined
    );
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
