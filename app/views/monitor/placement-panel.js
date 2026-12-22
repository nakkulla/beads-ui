/**
 * 모니터의 카드별 추천과 전체 배치안. 개별 추천은 root_dir과 이슈 ID로 대상을
 * 고정하고, 다른 이슈를 움직여야 하는 자리는 설명만 보인다(UI-c45p).
 *
 * 대기 레인 머리의 `[전체 배치안 · N개 레포]`가 열면, 대기 열의 레포 묶음마다 그 레포
 * 계획의 미리보기 카드가 포함 체크와 함께 레인 안 자리에 끼인다(공유
 * `interleavePreview`). 적용 대상
 * 체크·`[이 레포만 적용]`·결과 줄은 묶음 머리 바로 아래 줄에 선다. 대기 본문 맨
 * 아래에는 요약 줄이 붙는다. 카드와 줄의 재료와 그리기는 Worker 탭과 같은 공유
 * 함수(`fullPlacementPlan`·`interleavePreview`·`placementPlanLines`)가 소유하고, 이
 * 모듈은 묶음 머리 줄, 레포·Bead 키 체크와 적용 대상 기억, 레포 단위 적용 순서와 결과
 * 줄, 요약 줄을 갖는다.
 *
 * 전체 배치안의 적용 단위는 레포다. 레인·충돌 판정·큐 revision이 레포마다 따로라 레포를 섞은
 * 단일 배치는 만들지 않는다. 누른 순간의 대상 레포·체크·`shown`을 고정하고, 레포마다
 * 지원하는 서버에 한 번 접수한다. 구형 서버에만 `sendPlacementBatch`를 쓴다.
 *
 * @import { PlacementStatus, PlacementStrategy } from '../../../server/placement/wire.js'
 * @import { StrategyOutcome } from '../../utils/placement/apply.js'
 * @import { PlacementPlan, PlannedPlacement } from '../../utils/placement/compute.js'
 */
import { html } from 'lit-html';
import {
  isPlacementStrategy,
  placementStrategy,
  projectStatus
} from '../../../server/placement/wire.js';
import {
  readPlacementStrategy,
  sendPlacementBatch,
  sendPlacementStrategyResult,
  sendReplan
} from '../../utils/placement/apply.js';
import {
  createPlacementBatches,
  itemProgress,
  progressCounts
} from '../../utils/placement/batch.js';
import {
  formatClockLocal,
  formatTimestampLocal
} from '../../utils/relative-time.js';
import { createPlacementRefresh } from '../worker/placement-refresh.js';
import {
  PLACEMENT_LABELS,
  canApplySingle,
  candidatePlacementStatus,
  createStrategyControls,
  fullPlacementPlan,
  fullPlacementPreview,
  hasReplanRows,
  isRecommendableState,
  latestJudgedAt,
  placementApplyCount,
  placementItemOf,
  placementOrderOf,
  placementPlanLines,
  placementRecompute,
  placementRelocatedNotice,
  placementSkippedNotice,
  placementStateWord,
  placementStopReason,
  placementTitleOf,
  recommendSlot,
  registrationAvailable,
  registrationStatus,
  requestPlacementPreview,
  rerenderPlacementCheck
} from '../worker/placement.js';

/**
 * @typedef {Object} MonitorPlacementRepo
 * @property {string} root_dir
 * @property {string} name
 */

/**
 * @typedef {Object} MonitorPlacementPanelOptions
 * @property {((type: string, payload?: unknown) => Promise<any>)|undefined} transport
 * @property {import('../worker/placement-refresh.js').PlacementRefreshSubscribe} [subscribePlacementRefresh]
 * @property {() => MonitorPlacementRepo[]} repos - The visible repositories the
 * pipeline carries.
 * @property {(root_dir: string) => any} queueOf - That repository's latest
 * queue (an adopted reply laid over the pipeline entry).
 * @property {(root_dir: string) => Array<{ id: string, title?: string, priority?: number }>} candidatesOf -
 * That repository's candidates in the monitor's candidate lane order.
 * @property {(root_dir: string, queue: any) => void} adopt - Adopt a reply's
 * queue for the repository the send went to.
 * @property {() => void} requestRender
 * @property {(message: string, kind?: 'error'|'success'|'info'|'warning', ms?: number) => void} showToast
 */

/**
 * @typedef {{ placed: number, relocated: string, skipped: string, stopped: null|{ id: string, why: string } }} RepoApplyResult
 * @typedef {{ root_dir:string, revision:number, saved_strategy:PlacementStrategy, placement_strategy:PlacementStrategy }} StrategyTarget
 * @typedef {{ target:StrategyTarget, status:StrategyOutcome|'unchanged', retryable:boolean }} StrategyRecord
 */

const STRATEGY_RESULTS = {
  unchanged: '변경 없음',
  saved: '저장됨',
  failed: '저장 실패',
  unknown: '확인 필요'
};

/**
 * @param {string} root_dir
 * @param {PlacementPlan} plan
 * @returns {StrategyTarget}
 */
function strategyTarget(root_dir, plan) {
  return {
    root_dir,
    revision: plan.revision,
    saved_strategy: placementStrategy(plan.saved_strategy),
    placement_strategy: placementStrategy(plan.placement_strategy)
  };
}

/**
 * @param {unknown} value
 * @returns {Record<string, any>}
 */
function objectOf(value) {
  return value && typeof value === 'object'
    ? /** @type {Record<string, any>} */ (value)
    : {};
}

/**
 * @param {any} queue
 * @returns {{ done: number, total: number }|null}
 */
function judgingProgress(queue) {
  const progress = objectOf(objectOf(queue).placement_progress);
  return typeof progress.done === 'number' &&
    typeof progress.total === 'number' &&
    progress.done < progress.total
    ? { done: progress.done, total: progress.total }
    : null;
}

/**
 * The folded line's per-state counts of a repository with no recommendable
 * candidate — `jev 판정 중 2 · jev 키 없음 1`, in first-seen row order.
 *
 * @param {Record<string, PlacementStatus>} status
 * @param {string[]} rows
 * @returns {string}
 */
export function foldedStateCounts(status, rows) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const id of rows) {
    const word = placementStateWord(status[id]);
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  return [...counts].map(([word, n]) => `${word} ${n}`).join(' · ');
}

/**
 * The monitor's 전체 배치안 panel and its lane-header controls.
 *
 * @param {MonitorPlacementPanelOptions} options
 */
export function createMonitorPlacementPanel(options) {
  const { transport, requestRender } = options;
  const refresh = createPlacementRefresh(options);
  const batches = createPlacementBatches(transport, requestRender);
  /** @param {string} root */
  const supportsBatch = (root) => options.queueOf(root)?.placement_batch === 1;
  /** @param {string} root */
  const unavailable = (root) =>
    batches.busy(root) || (supportsBatch(root) && !batches.hasClock());
  function resumeBatches() {
    if (open) {
      for (const { root_dir } of options.repos()) {
        batches.resume(root_dir, supportsBatch(root_dir));
      }
    }
  }
  const strategy = createStrategyControls({
    ...options,
    onChange: forgetStrategyResult,
    onSave: (root, plan) => {
      void saveStrategies([strategyTarget(root, plan)], 'individual');
    }
  });
  let open = false;
  /** @type {{root_dir: string, id: string, plan: PlacementPlan|null, notice: string|null}|null} */
  let single = null;
  /** @type {'append'|'replan'} */
  let mode = 'append';
  /** @type {Map<string,PlacementPlan>} */
  const displayed = new Map();
  /**
   * The reader's checkbox changes, keyed by repository then Bead, kept until
   * the panel closes.
   *
   * @type {Map<string, Map<string, boolean>>}
   */
  const checks = new Map();
  /**
   * The `적용 대상` checks (UI-5cmo §3.5): a repository is a target until its
   * box is turned off, and the memory lasts until the panel closes.
   *
   * @type {Map<string, boolean>}
   */
  const targets = new Map();
  /** @type {Map<string, RepoApplyResult>} */
  const results = new Map();
  /** @type {Map<string, StrategyRecord>} */
  const strategy_results = new Map();
  /** @type {Set<string>} */
  const checking = new Set();
  /** @type {{ at: number, total: number, started: number }|null} */
  let saving = null;
  /** @type {{ at: number, total: number }|null} */
  let applying = null;
  /**
   * Bumped on every close: an apply that outlives its panel must not write
   * results or clear checks into a panel reopened after it started.
   */
  let generation = 0;

  function locked() {
    return applying !== null || saving?.started === generation;
  }

  /** @param {string} root */
  function unconfirmed(root) {
    return strategy_results.get(root)?.status === 'unknown';
  }

  /** @param {StrategyTarget} target */
  function needsSave(target) {
    return (
      !unconfirmed(target.root_dir) &&
      target.saved_strategy !== target.placement_strategy
    );
  }

  /** @param {string} root */
  function writeLocked(root) {
    return (
      applying !== null ||
      saving !== null ||
      unconfirmed(root) ||
      batches.busy(root)
    );
  }

  /**
   * Closing or editing clears a batch's retry intent, never the guard on an
   * unresolved write.
   *
   * @param {string} root
   */
  function forgetStrategyResult(root) {
    const record = strategy_results.get(root);
    if (record?.status === 'unknown') {
      record.retryable = false;
    } else {
      strategy_results.delete(root);
    }
  }

  /**
   * @param {string} root_dir
   * @param {any} queue
   */
  function adoptQueue(root_dir, queue) {
    options.adopt(root_dir, queue);
    requestRender();
  }

  /**
   * @param {string} root_dir
   * @returns {Map<string, boolean>}
   */
  function checksOf(root_dir) {
    let map = checks.get(root_dir);
    if (!map) {
      map = new Map();
      checks.set(root_dir, map);
    }
    return map;
  }

  /** @param {string} root */
  function hasMaterial(root) {
    const queue = objectOf(options.queueOf(root));
    const status = queue.placement_status;
    return (
      (!!status && typeof status === 'object') || registrationAvailable(queue)
    );
  }

  /**
   * Visible repositories with judgments or a stored strategy, by name.
   *
   * @returns {MonitorPlacementRepo[]}
   */
  function materialRepos() {
    return options
      .repos()
      .filter((repo) => hasMaterial(repo.root_dir))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The panel's repositories: every repository with entries plus any that
   * still holds an apply result, by name.
   *
   * @returns {MonitorPlacementRepo[]}
   */
  function panelRepos() {
    const list = materialRepos();
    const seen = new Set(list.map((repo) => repo.root_dir));
    for (const repo of options.repos()) {
      if (
        (results.has(repo.root_dir) ||
          unconfirmed(repo.root_dir) ||
          batches.get(repo.root_dir)) &&
        !seen.has(repo.root_dir)
      ) {
        list.push(repo);
      }
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The repository's plan order material — the shared `placementOrderOf`, as
   * the Worker tab builds it.
   *
   * @param {string} root_dir
   * @returns {import('../worker/placement.js').PlacementOrder}
   */
  function orderOf(root_dir) {
    return placementOrderOf(options.candidatesOf(root_dir));
  }

  /**
   * @param {string} root_dir
   * @param {string} id
   */
  function singlePlan(root_dir, id) {
    const queue = options.queueOf(root_dir);
    const status = queue?.placement_status?.[id];
    if (
      (!registrationAvailable(queue) && !isRecommendableState(status?.state)) ||
      !orderOf(root_dir).display_order.includes(id)
    ) {
      return null;
    }
    return placementRecompute(orderOf(root_dir))(queue, [id]);
  }

  /**
   * @param {string} root_dir
   * @returns {(id: string) => string}
   */
  function titleOf(root_dir) {
    return placementTitleOf(
      options.candidatesOf(root_dir),
      options.queueOf(root_dir)
    );
  }

  /**
   * @param {string} root_dir
   * @returns {boolean}
   */
  function isTarget(root_dir) {
    return targets.get(root_dir) !== false;
  }

  /**
   * @param {string} root_dir
   */
  function planOf(root_dir) {
    return fullPlacementPlan(
      options.queueOf(root_dir),
      orderOf(root_dir),
      checksOf(root_dir),
      mode,
      strategy.selected(root_dir, options.queueOf(root_dir))
    );
  }

  /**
   * The repositories with something to send, in panel order: no result line
   * yet and at least one checked place.
   *
   * @returns {Array<{ repo: MonitorPlacementRepo, count: number }>}
   */
  function applicable() {
    return panelRepos()
      .filter(
        (repo) =>
          !results.has(repo.root_dir) &&
          !unconfirmed(repo.root_dir) &&
          !unavailable(repo.root_dir)
      )
      .map((repo) => {
        const { plan } = planOf(repo.root_dir);
        return {
          repo,
          count: batches.duplicate(repo.root_dir, plan)
            ? 0
            : placementApplyCount(plan)
        };
      })
      .filter((item) => item.count > 0);
  }

  /**
   * What `[선택한 레포 적용]` sends (UI-5cmo §3.5): the applicable
   * repositories whose `적용 대상` box is on.
   *
   * @returns {Array<{ repo: MonitorPlacementRepo, count: number }>}
   */
  function selected() {
    return applicable().filter((item) => isTarget(item.repo.root_dir));
  }

  function reset() {
    single = null;
    displayed.clear();
    strategy.reset();
    generation += 1;
    checks.clear();
    targets.clear();
    results.clear();
    for (const root of strategy_results.keys()) {
      forgetStrategyResult(root);
    }
  }

  /**
   * @param {StrategyTarget[]} chosen
   * @param {PlacementStrategy|null} value
   */
  function chooseStrategy(chosen, value) {
    if (locked()) {
      return;
    }
    for (const { root_dir, placement_strategy } of chosen) {
      if (value === null) {
        strategy.reset(root_dir);
        forgetStrategyResult(root_dir);
      } else if (value !== placement_strategy) {
        strategy.select(root_dir, value);
      }
    }
    requestRender();
  }

  /**
   * @param {StrategyTarget} target
   * @param {boolean} read_only
   * @returns {Promise<StrategyOutcome>}
   */
  async function requestStrategy(target, read_only) {
    const { root_dir } = target;
    if (!transport) {
      return 'unknown';
    }
    const request = read_only
      ? readPlacementStrategy
      : sendPlacementStrategyResult;
    const started = generation;
    let stale = false;
    const outcome = await request(transport, root_dir, target, (queue) => {
      if (
        !Number.isInteger(queue.revision) ||
        queue.revision < options.queueOf(root_dir).revision ||
        !isPlacementStrategy(queue.placement_strategy)
      ) {
        stale = true;
        return;
      }
      options.adopt(root_dir, queue);
    });
    return stale && (read_only || started === generation) ? 'unknown' : outcome;
  }

  /** @param {string} root */
  async function recheckStrategy(root) {
    const record = strategy_results.get(root);
    if (record?.status !== 'unknown' || checking.has(root)) {
      return;
    }
    const started = generation;
    checking.add(root);
    requestRender();
    try {
      record.status = await requestStrategy(record.target, true);
      if (started !== generation && record.status !== 'unknown') {
        strategy_results.delete(root);
      }
    } finally {
      checking.delete(root);
      requestRender();
    }
  }

  /**
   * Recheck the original selection before each write. A panel reopened while
   * this batch is in flight owns a separate set of checks and drafts.
   *
   * @param {StrategyTarget} target
   * @param {number} started
   * @param {boolean} individual
   */
  function stillCurrent(target, started, individual) {
    const { root_dir, revision, saved_strategy, placement_strategy } = target;
    const queue = options.queueOf(root_dir);
    return (
      options.repos().some((repo) => repo.root_dir === root_dir) &&
      hasMaterial(root_dir) &&
      !results.has(root_dir) &&
      !unconfirmed(root_dir) &&
      queue.revision === revision &&
      placementStrategy(queue.placement_strategy) === saved_strategy &&
      (generation !== started ||
        ((individual || isTarget(root_dir)) &&
          strategy.selected(root_dir, queue) === placement_strategy))
    );
  }

  /**
   * @param {StrategyTarget[]} chosen
   * @param {'save'|'retry'|'individual'} action
   */
  async function saveStrategies(chosen, action) {
    if (!transport || applying || saving || !open) {
      return;
    }
    const batch = chosen.filter(needsSave);
    if (!batch.length) {
      return;
    }
    const started = generation;
    const individual = action === 'individual';
    if (action === 'save') {
      for (const record of strategy_results.values()) {
        record.retryable = false;
      }
      for (const target of chosen) {
        if (
          !unconfirmed(target.root_dir) &&
          target.saved_strategy === target.placement_strategy
        ) {
          strategy_results.set(target.root_dir, {
            target,
            status: 'unchanged',
            retryable: false
          });
        }
      }
    }
    try {
      for (const [index, target] of batch.entries()) {
        const root = target.root_dir;
        saving = { at: index + 1, total: batch.length, started };
        requestRender();
        const status = stillCurrent(target, started, individual)
          ? await requestStrategy(target, false)
          : 'unknown';
        const current = generation === started;
        if (current || status === 'unknown') {
          strategy_results.set(root, {
            target,
            status,
            retryable: current && !individual
          });
        }
        if (current && status === 'saved') {
          strategy.reset(root);
        }
        if (current && individual) {
          options.showToast(
            status === 'saved'
              ? '배치 전략을 저장했습니다'
              : '전략 저장을 확인하지 못했습니다. 최신 배치안을 확인하세요',
            status === 'saved' ? 'success' : 'warning'
          );
        }
      }
    } finally {
      saving = null;
      requestRender();
    }
  }

  /**
   * Freeze the targets, their checks and the computed `shown` at the click,
   * then submit the complete selection for each supporting repository.
   *
   * @param {MonitorPlacementRepo[]} repos
   */
  async function apply(repos) {
    if (!transport || applying !== null || saving) {
      return;
    }
    /** @type {Array<{ repo: MonitorPlacementRepo, order: import('../worker/placement.js').PlacementOrder, shown: PlannedPlacement[],plan:PlacementPlan }>} */
    const targets = [];
    for (const repo of repos) {
      if (
        results.has(repo.root_dir) ||
        unconfirmed(repo.root_dir) ||
        unavailable(repo.root_dir)
      ) {
        continue;
      }
      const order = orderOf(repo.root_dir);
      const plan = displayed.get(repo.root_dir) || planOf(repo.root_dir).plan;
      if (
        placementApplyCount(plan) === 0 ||
        batches.duplicate(repo.root_dir, plan)
      ) {
        continue;
      }
      const shown = plan.order;
      targets.push({ repo, order, shown, plan });
    }
    const modern = targets.filter(({ repo }) => supportsBatch(repo.root_dir));
    if (modern.length) {
      const legacy = targets.filter((target) => !modern.includes(target));
      targets.splice(0, targets.length, ...legacy);
      batches.start(modern);
    }
    if (targets.length === 0) {
      return;
    }
    const send = transport;
    const started = generation;
    let placed_total = 0;
    let stopped_total = 0;
    /** @type {string[]} */
    const skipped = [];
    for (let at = 0; at < targets.length; at += 1) {
      const { repo, order, shown, plan } = targets[at];
      const root_dir = repo.root_dir;
      applying = { at: at + 1, total: targets.length };
      requestRender();
      /** @type {RepoApplyResult} */
      let result;
      try {
        const outcome =
          plan.mode === 'replan'
            ? await sendReplan(send, root_dir, plan, (q) =>
                adoptQueue(root_dir, q)
              )
            : await sendPlacementBatch({
                transport: send,
                root_dir,
                shown,
                queue: options.queueOf(root_dir),
                preview_plan: plan,
                recompute: placementRecompute(order, plan.placement_strategy),
                validate_preview: true,
                adopt: (queue) => adoptQueue(root_dir, queue),
                snapshot: () => options.queueOf(root_dir)
              });
        result = {
          placed: outcome.placed.length,
          skipped: placementSkippedNotice(outcome),
          relocated: placementRelocatedNotice(outcome),
          stopped: outcome.stopped
            ? {
                id: outcome.stopped.id,
                why: placementStopReason(outcome.stopped)
              }
            : null
        };
      } catch (error) {
        result = {
          placed: 0,
          skipped: '',
          relocated: '',
          stopped: {
            id: shown[0].id,
            why:
              error && typeof error === 'object' && 'message' in error
                ? String(/** @type {any} */ (error).message)
                : String(error)
          }
        };
      }
      if (generation === started) {
        strategy.reset(root_dir);
        forgetStrategyResult(root_dir);
        results.set(root_dir, result);
        if (result.stopped === null && !result.skipped) {
          checks.delete(root_dir);
        }
      }
      if (result.stopped !== null) {
        stopped_total += 1;
      }
      if (result.skipped) {
        skipped.push(result.skipped);
      }
      placed_total += result.placed;
    }
    applying = null;
    options.showToast(
      `${placed_total}건 넣음 · ${targets.length}개 레포${
        stopped_total > 0 ? ` · 멈춤 ${stopped_total}개 레포` : ''
      }${skipped.length ? ` · ${skipped.join(' · ')}` : ''}`,
      stopped_total > 0 || skipped.length ? 'warning' : 'success'
    );
    requestRender();
  }

  async function applySingle() {
    if (!transport || !single || writeLocked(single.root_dir)) {
      return;
    }
    const selected = single;
    const { root_dir, id, plan } = selected;
    if (!plan || !canApplySingle(plan, id)) {
      return;
    }
    const recompute = placementRecompute(
      orderOf(root_dir),
      plan.placement_strategy
    );
    applying = { at: 1, total: 1 };
    selected.notice = null;
    try {
      const outcome = sendPlacementBatch({
        transport,
        root_dir,
        single_id: id,
        shown: plan.order,
        preview_plan: plan,
        queue: options.queueOf(root_dir),
        recompute: (queue, chosen) => {
          // A newer pipeline push can overtake a conflict or lane-growth reply.
          const current =
            single === selected &&
            (registrationAvailable(queue) ||
              isRecommendableState(queue?.placement_status?.[id]?.state)) &&
            !(queue.revision < options.queueOf(root_dir).revision);
          return recompute(queue, current ? chosen : []);
        },
        adopt: (queue) => {
          if (single === selected) {
            options.adopt(root_dir, queue);
          }
        },
        snapshot: () => options.queueOf(root_dir)
      });
      requestRender();
      const result = await outcome;
      const { stopped } = result;
      if (single === selected) {
        if (stopped) {
          selected.notice = placementStopReason(stopped);
        } else if (result.skipped) {
          selected.notice = placementSkippedNotice(result);
        } else {
          single = null;
          const relocated = placementRelocatedNotice(result);
          if (relocated) {
            options.showToast(relocated, 'success');
          }
        }
      }
    } finally {
      applying = null;
      requestRender();
    }
  }

  function rejudgeAll() {
    const targets = materialRepos().filter(
      (repo) =>
        options.queueOf(repo.root_dir).placement_status &&
        (!open || isTarget(repo.root_dir))
    );
    refresh.start(targets);
  }

  /**
   * The result line of a repository the panel applied (UI-hf8v §3.4), in its
   * repo group head, and for a stopped one `[이 레포 배치안 다시 보기]`, which
   * clears the line and draws the cards again on the latest
   * queue. A repository with a result line draws no cards and no rows.
   *
   * @param {MonitorPlacementRepo} repo
   * @param {RepoApplyResult} result
   * @returns {import('lit-html').TemplateResult}
   */
  function resultHeadTemplate(repo, result) {
    const incomplete = result.stopped !== null || !!result.skipped;
    return html`<div
      class="mon-plan__head mon-plan__head--done"
      data-root-dir=${repo.root_dir}
    >
      <span
        class="mon-plan__result${incomplete
          ? ' mon-plan__result--stopped'
          : ''}"
      >
        ${result.stopped
          ? `✕ ${result.placed}건 넣음 — ${result.stopped.id}에서 멈춤: ${result.stopped.why}`
          : mode === 'replan'
            ? `✓ ${result.placed}건 재배치`
            : `${incomplete ? '✕' : '✓'} ${result.placed}건 넣음`}${result.skipped
          ? ` · ${result.skipped}`
          : ''}${result.relocated ? ` · ${result.relocated}` : ''}
      </span>
      ${isPlacementStrategy(options.queueOf(repo.root_dir).placement_strategy)
        ? html`<span
            >저장된 전략 ·
            ${options.queueOf(repo.root_dir).placement_strategy ===
            'conservative'
              ? '보수적'
              : '적극적'}</span
          >`
        : ''}
      ${incomplete
        ? html`<button
            type="button"
            class="op-btn mon-plan__review"
            data-root-dir=${repo.root_dir}
            ?disabled=${applying !== null}
            title="현재 체크를 유지하고 최신 큐에서 남은 배치안을 봅니다"
          >
            이 레포 배치안 다시 보기
          </button>`
        : ''}
    </div>`;
  }

  /** @param {string} root */
  function strategyResultTemplate(root) {
    const record = strategy_results.get(root);
    if (!record) {
      return '';
    }
    const { status } = record;
    const revision = options.queueOf(root)?.revision;
    return html`<span
        class="mon-plan__strategy-result"
        role="status"
        data-status=${status}
        >${STRATEGY_RESULTS[status]}</span
      >
      ${(status === 'failed' || status === 'unknown') &&
      Number.isInteger(revision)
        ? html`<span>현재 판본 ${revision}</span>`
        : ''}
      ${status === 'unknown'
        ? html` <button
            type="button"
            class="op-btn mon-plan__recheck-strategy"
            ?disabled=${checking.has(root) || !!saving || !!applying}
            @click=${() => recheckStrategy(root)}
          >
            ${checking.has(root) ? '확인 중' : '최신 전략 확인'}
          </button>`
        : ''}`;
  }

  /**
   * One repository's line under its repo group head (UI-golv): the `적용 대상`
   * check, the counts, the judging progress and time, and `[이 레포만 적용]` —
   * or the result line once applied. Idle repositories keep the strategy control.
   *
   * @param {MonitorPlacementRepo} repo
   * @returns {import('lit-html').TemplateResult|''}
   */
  function repoHeadTemplate(repo) {
    const batch = batches.get(repo.root_dir);
    const receipt = batch
      ? html`
          <span
            class="mon-plan__result${!batch.done ||
            batch.items.some((item) => item.state === 'rejected')
              ? ' mon-plan__result--stopped'
              : ''}"
            role="status"
            >${batch.done ? '처리 완료' : batch.accepted ? '접수됨' : '확인 중'}
            · ${progressCounts(batch.items)} ${batch.notice || ''}
            ${batch.strategy_saved ? ' · 전략 저장됨' : ''}
          </span>
          <details class="mon-plan__repo">
            <summary>작업별 위치와 사유</summary>
            ${batch.items.map(
              (item) =>
                html`<div
                  class="mon-plan__result${[
                    'rejected',
                    'checking',
                    'processing'
                  ].includes(item.state)
                    ? ' mon-plan__result--stopped'
                    : ''}"
                >
                  ${itemProgress(item)}
                </div>`
            )}
          </details>
          ${!batch.done && !batch.terminal
            ? html`<button
                class="op-btn"
                type="button"
                @click=${() => batches.resume(repo.root_dir)}
              >
                상태 확인
              </button>`
            : ''}
          ${batch.done || batches.canReview(repo.root_dir)
            ? html`<button
                class="op-btn mon-plan__review"
                type="button"
                data-root-dir=${repo.root_dir}
              >
                이 레포 배치안 다시 보기
              </button>`
            : ''}
        `
      : '';
    if (batches.busy(repo.root_dir)) {
      return html`<div class="mon-plan__head" data-root-dir=${repo.root_dir}>
        ${receipt}
      </div>`;
    }
    const result = results.get(repo.root_dir);
    if (result) {
      return resultHeadTemplate(repo, result);
    }
    if (!hasMaterial(repo.root_dir)) {
      return html`<div class="mon-plan__head" data-root-dir=${repo.root_dir}>
        ${receipt} ${strategyResultTemplate(repo.root_dir)}
      </div>`;
    }
    const material = planOf(repo.root_dir);
    const queue = options.queueOf(repo.root_dir);
    const busy = locked();
    const write_locked =
      writeLocked(repo.root_dir) || unavailable(repo.root_dir);
    const progress = judgingProgress(queue);
    const latest = latestJudgedAt(queue);
    displayed.set(repo.root_dir, material.plan);
    const count = placementApplyCount(material.plan);
    const on = isTarget(repo.root_dir);
    return html`<div
      class="mon-plan__head${on ? '' : ' mon-plan__head--off'}"
      data-root-dir=${repo.root_dir}
    >
      ${receipt}
      <label
        class="ui-field mon-plan__target"
        title="일괄 전략 변경과 배치에 이 레포를 포함합니다"
      >
        <input
          type="checkbox"
          class="mon-plan__target-box"
          data-root-dir=${repo.root_dir}
          .checked=${on}
          ?disabled=${busy}
        />
        적용 대상
      </label>
      ${on ? '' : html`<span class="mon-plan__off">적용 대상에서 뺌</span>`}
      ${material.ready.length
        ? html` <span class="mon-plan__count"
              >추천
              ${registrationAvailable(queue)
                ? material.base.order.filter((row) => !row.fallback).length
                : material.ready.length}
              /
              ${registrationAvailable(queue)
                ? material.ready.length
                : Object.keys(material.status).length}</span
            >
            ${progress
              ? html`<span class="mon-plan__progress"
                  >jev ${progress.done}/${progress.total}</span
                >`
              : ''}
            ${typeof latest === 'number'
              ? html`<span
                  class="mon-plan__time"
                  title=${`마지막 jev 판정 ${formatTimestampLocal(latest)}`}
                  >판정 ${formatClockLocal(latest)}</span
                >`
              : ''}
            <button
              type="button"
              class="op-btn op-btn--primary mon-plan__apply-repo"
              data-root-dir=${repo.root_dir}
              ?disabled=${count === 0 ||
              write_locked ||
              batches.duplicate(repo.root_dir, material.plan)}
              title=${mode === 'replan'
                ? '이 저장소의 대기열 순서를 한 번에 반영합니다'
                : '체크한 후보를 기존 대기열 뒤에 넣습니다'}
            >
              이 레포만 적용 (${count})
            </button>`
        : ''}
      ${strategy.template(
        repo.root_dir,
        material.plan,
        busy,
        write_locked ||
          (supportsBatch(repo.root_dir) && !batches.ready(repo.root_dir))
      )}
      ${supportsBatch(repo.root_dir) &&
      !batches.ready(repo.root_dir) &&
      !batches.stopped(repo.root_dir)
        ? html`<span role="status">이전 접수 확인 중</span>`
        : ''}
      ${batches.stopped(repo.root_dir)
        ? html`<button
            class="op-btn"
            type="button"
            @click=${() => batches.resume(repo.root_dir)}
          >
            이전 접수 상태 확인
          </button>`
        : ''}
      ${strategyResultTemplate(repo.root_dir)}
    </div>`;
  }

  /**
   * One repository's cardless rows at the bottom of its repo group (UI-golv):
   * the shared `placementPlanLines`. A repository without a recommendable
   * candidate folds them into one line; one with a result line, or with
   * nothing to say, draws nothing.
   *
   * @param {MonitorPlacementRepo} repo
   * @returns {import('lit-html').TemplateResult|''}
   */
  function repoBlockTemplate(repo) {
    if (
      results.has(repo.root_dir) ||
      batches.busy(repo.root_dir) ||
      !hasMaterial(repo.root_dir)
    ) {
      return '';
    }
    const material = planOf(repo.root_dir);
    const lines = placementPlanLines(material.plan, null);
    if (material.ready.length === 0) {
      if (!Object.keys(material.status).length) {
        return '';
      }
      return html`<details
        class="mon-plan__repo mon-plan__repo--folded"
        data-root-dir=${repo.root_dir}
      >
        <summary class="mon-plan__fold">
          배치안 · 추천할 후보 없음 —
          ${foldedStateCounts(material.status, Object.keys(material.status))}
        </summary>
        ${lines}
      </details>`;
    }
    if (lines === '') {
      return '';
    }
    return html`<section
      class="mon-plan__repo${isTarget(repo.root_dir)
        ? ''
        : ' mon-plan__repo--off'}"
      data-root-dir=${repo.root_dir}
    >
      ${lines}
    </section>`;
  }

  /**
   * The summary row's words (UI-5cmo §3.3·§3.5): the apply progress while
   * sending; otherwise the count, the repository count and each target
   * repository's count — `N건 · M개 레포 — repo-a 3 · repo-b 2`. With
   * places to send but every repository turned off it asks for a choice.
   *
   * @param {Array<{ repo: MonitorPlacementRepo, count: number }>} chosen
   * @returns {string}
   */
  function summaryText(chosen) {
    const progress = batches.summary(panelRepos().map((repo) => repo.root_dir));
    if (progress) {
      return (
        progress + (chosen.length ? ' · 선택 ' + chosen.length + '개 레포' : '')
      );
    }
    if (applying) {
      return `적용 중 · ${applying.at}/${applying.total} 레포`;
    }
    if (panelRepos().length === 0) {
      return '배치안을 볼 후보가 있는 레포가 없습니다';
    }
    if (chosen.length === 0) {
      return applicable().length > 0
        ? '적용할 레포를 고르세요'
        : '0건 · 0개 레포';
    }
    const total = chosen.reduce((sum, item) => sum + item.count, 0);
    return `${total}건 · ${chosen.length}개 레포 — ${chosen
      .map((item) => `${item.repo.name} ${item.count}`)
      .join(' · ')}`;
  }

  return {
    resetRefresh: refresh.reset,
    resumeBatches,
    pauseBatches: batches.pause,
    // Freeze one calculation for both the card and its lane in this render.
    preparePreview() {
      displayed.clear();
      if (open) {
        for (const { root_dir } of options.repos()) {
          if (supportsBatch(root_dir)) {
            batches.discover(root_dir);
          }
        }
      }
      if (single) {
        const plan = singlePlan(single.root_dir, single.id);
        if (plan) {
          single.plan = plan;
        } else {
          single = null;
        }
      }
    },
    /** @returns {boolean} */
    isOpen() {
      return open;
    },
    /**
     * Queue-lane header controls (§3.2): `[전체 배치안 · N개 레포]`,
     * `판정 중 · N개 레포` and `[↻ 전부 다시 판정]`. Nothing when no visible
     * repository carries placement material (fail-quiet).
     *
     * @returns {import('lit-html').TemplateResult|''}
     */
    headerControls() {
      const material = materialRepos();
      const refresh_button = refresh.button();
      if (material.length === 0 && !refresh_button.locked) {
        return '';
      }
      const shown = material.filter((repo) =>
        registrationAvailable(options.queueOf(repo.root_dir))
          ? orderOf(repo.root_dir).display_order.length > 0
          : Object.keys(
              objectOf(options.queueOf(repo.root_dir).placement_status)
            ).length > 0
      ).length;
      const can_replan =
        shown > 0 ||
        material.some((repo) => hasReplanRows(options.queueOf(repo.root_dir)));
      const judging = material.filter(
        (repo) => judgingProgress(options.queueOf(repo.root_dir)) !== null
      ).length;
      return html`<span class="mon-plan-controls">
        <button
          type="button"
          class="op-btn mon-plan__open${open && mode === 'append'
            ? ' is-active'
            : ''}"
          aria-pressed=${open && mode === 'append' ? 'true' : 'false'}
          ?disabled=${shown === 0 &&
          !(open && mode === 'append') &&
          !material.some((repo) => supportsBatch(repo.root_dir))}
          title=${shown > 0
            ? '보이는 레포마다 후보 배치안을 대기 레인 안 자리와 포함 체크로 봅니다'
            : '배치안을 볼 후보가 있는 레포가 없습니다'}
        >
          ${PLACEMENT_LABELS.append} · ${shown}개 레포
        </button>
        <button
          type="button"
          class="op-btn mon-plan__replan"
          aria-pressed=${open && mode === 'replan'}
          ?disabled=${!can_replan}
        >
          ${PLACEMENT_LABELS.replan}
        </button>
        ${shown === 0 && !can_replan
          ? html`<button
              type="button"
              class="op-btn mon-plan__strategy-open"
              aria-pressed=${open}
            >
              배치 전략
            </button>`
          : ''}
        ${judging > 0
          ? html`<span class="mon-plan__judging"
              >판정 중 · ${judging}개 레포</span
            >`
          : ''}
        <button
          type="button"
          class="op-btn mon-plan__rejudge"
          ?disabled=${refresh_button.locked}
          aria-live="polite"
          title="대상 저장소에서 미배치 후보와 이동 가능한 대기 이슈의 쌍별 판정과 기반 판정을 다시 받습니다"
        >
          ${refresh_button.label}
        </button>
      </span>`;
    },
    /**
     * The repositories that get a repo group while the panel is open (UI-5cmo
     * §3.1), including idle repositories for strategy-only changes.
     *
     * @returns {string[]}
     */
    repoRoots() {
      if (single) {
        return [single.root_dir];
      }
      return open ? panelRepos().map((repo) => repo.root_dir) : [];
    },
    /**
     * The plan whose preview and moved cards one repo group's lanes draw
     * (UI-5cmo §3.3): the checked candidates' plan, minus places in a lane
     * the repository does not have yet. Null while closed, for a repository
     * without placement material and for one that already holds a result line.
     *
     * @param {string} root_dir
     * @returns {import('../worker/placement.js').PreviewPlan|null}
     */
    previewPlan(root_dir) {
      if (single?.root_dir === root_dir && single.plan) {
        return canApplySingle(single.plan, single.id) ? single.plan : null;
      }
      if (!open || results.has(root_dir) || batches.busy(root_dir)) {
        return null;
      }
      const status = objectOf(options.queueOf(root_dir)).placement_status;
      if (
        !registrationAvailable(options.queueOf(root_dir)) &&
        (!status || typeof status !== 'object')
      ) {
        return null;
      }
      return fullPlacementPreview(planOf(root_dir));
    },
    /**
     * @param {string} root_dir
     * @param {string} id
     */
    cardSlot(root_dir, id) {
      const queue = options.queueOf(root_dir);
      const allow = registrationAvailable(queue);
      const status = registrationStatus(
        queue,
        id,
        !allow || orderOf(root_dir).display_order.includes(id)
      );
      if (!single?.plan || single.root_dir !== root_dir || single.id !== id) {
        return recommendSlot(status, undefined, allow);
      }
      const { plan, notice } = single;
      return recommendSlot(
        status,
        {
          id,
          plan,
          busy: writeLocked(root_dir),
          notice
        },
        allow
      );
    },
    /**
     * @param {string} root_dir
     * @param {string} id
     */
    candidateStatus(root_dir, id) {
      const queue = options.queueOf(root_dir);
      const status = queue?.placement_status?.[id];
      return open && !results.has(root_dir) && status
        ? candidatePlacementStatus(
            projectStatus(status, strategy.selected(root_dir, queue))
          )
        : '';
    },
    /**
     * The card title of a Bead in one repository's plan — the same words the
     * Worker tab's preview cards use (`placementTitleOf`).
     *
     * @param {string} root_dir
     * @returns {(id: string) => string}
     */
    titleOf(root_dir) {
      return titleOf(root_dir);
    },
    /**
     * The candidate row of a Bead in one repository's plan — the chips and
     * route ground the Worker tab's preview cards take (`placementItemOf`).
     *
     * @param {string} root_dir
     * @returns {(id: string) => import('../worker/lanes.js').MiniItem|null}
     */
    itemOf(root_dir) {
      return placementItemOf(options.candidatesOf(root_dir));
    },
    /**
     * The include material of one repository's preview cards while the panel
     * is open (UI-golv): the cards then carry the include checkbox. Null when
     * `previewPlan` draws no card.
     *
     * @param {string} root_dir
     * @returns {import('../worker/placement.js').PreviewInclude|null}
     */
    previewInclude(root_dir) {
      if (!open || results.has(root_dir) || batches.busy(root_dir)) {
        return null;
      }
      return { busy: locked(), root_dir };
    },
    /**
     * Whether a repository's `적용 대상` box is off while the panel is open —
     * the repo group dims its cardless rows and preview cards (UI-5cmo §3.5).
     *
     * @param {string} root_dir
     * @returns {boolean}
     */
    isExcluded(root_dir) {
      return open && !isTarget(root_dir);
    },
    /**
     * One repository's line under its repo group head (UI-golv) — the target
     * check and `[이 레포만 적용]`, or the result line — or nothing while
     * closed or for a repository without plan entries (fail-quiet).
     *
     * @param {string} root_dir
     * @returns {import('lit-html').TemplateResult|''}
     */
    headTemplate(root_dir) {
      if (!open) {
        return '';
      }
      const repo = panelRepos().find((item) => item.root_dir === root_dir);
      return repo ? repoHeadTemplate(repo) : '';
    },
    /**
     * One repository's cardless rows for the bottom of its repo group, or
     * nothing while closed or for a repository without plan entries
     * (fail-quiet).
     *
     * @param {string} root_dir
     * @returns {import('lit-html').TemplateResult|''}
     */
    blockTemplate(root_dir) {
      if (!open) {
        return '';
      }
      const repo = panelRepos().find((item) => item.root_dir === root_dir);
      return repo ? repoBlockTemplate(repo) : '';
    },
    // The heads populate displayed in the exact order shown, including ties.
    strategyTemplate() {
      if (!open) {
        return '';
      }
      const chosen = [...displayed]
        .filter(([root]) => isTarget(root) && !batches.busy(root))
        .map(([root, plan]) => strategyTarget(root, plan));
      const changed = chosen.filter(needsSave);
      const retry = changed.filter(({ root_dir, placement_strategy }) => {
        const record = strategy_results.get(root_dir);
        return (
          record?.status === 'failed' &&
          record.retryable &&
          record.target.placement_strategy === placement_strategy
        );
      });
      const disabled = !chosen.length || locked();
      const busy =
        !!saving ||
        !!applying ||
        !transport ||
        changed.some(
          ({ root_dir }) => supportsBatch(root_dir) && !batches.ready(root_dir)
        );
      return html`<div
        class="mon-plan__strategy-bulk"
        role="group"
        aria-label="선택한 레포 배치 전략"
      >
        <span class="mon-plan__strategy-count" aria-live="polite"
          >선택 ${chosen.length}개 레포 · 변경 ${changed.length}개</span
        >
        <button
          class="op-btn mon-plan__conservative"
          type="button"
          ?disabled=${disabled}
          @click=${() => chooseStrategy(chosen, 'conservative')}
        >
          보수적
        </button>
        <button
          class="op-btn mon-plan__aggressive"
          type="button"
          ?disabled=${disabled}
          @click=${() => chooseStrategy(chosen, 'aggressive')}
        >
          적극적
        </button>
        <button
          class="op-btn mon-plan__restore"
          type="button"
          ?disabled=${disabled}
          @click=${() => chooseStrategy(chosen, null)}
        >
          레포별 설정 유지
        </button>
        <button
          class="op-btn op-btn--primary mon-plan__save-strategy"
          type="button"
          aria-label="선택한 레포 전략만 저장"
          ?disabled=${busy || !changed.length}
          @click=${() => saveStrategies(chosen, 'save')}
        >
          전략만 저장
        </button>
        ${retry.length
          ? html`<button
              class="op-btn mon-plan__retry-strategy"
              type="button"
              ?disabled=${busy}
              @click=${() => saveStrategies(retry, 'retry')}
            >
              실패한 레포만 다시 저장
            </button>`
          : ''}
        <span role="status"
          >${saving ? `저장 중 · ${saving.at}/${saving.total} 레포` : ''}</span
        >
      </div>`;
    },
    /**
     * The summary row at the bottom of the queue-lane body (UI-5cmo §3.3):
     * the target count line, `[선택한 레포 적용]` and the close `✕`. Nothing
     * while closed.
     *
     * @returns {import('lit-html').TemplateResult|''}
     */
    summaryTemplate() {
      if (!open) {
        return '';
      }
      const chosen = selected();
      const total = chosen.reduce((sum, item) => sum + item.count, 0);
      return html`<div
        class="mon-plan__summary"
        role="group"
        aria-label=${PLACEMENT_LABELS[mode]}
      >
        <span class="mon-plan__total">${summaryText(chosen)}</span>
        <button
          type="button"
          class="op-btn op-btn--primary mon-plan__apply-all"
          ?disabled=${total === 0 || applying !== null || !!saving}
          title="적용 대상으로 고른 레포의 체크한 자리를 접수합니다"
        >
          선택한 레포 적용
        </button>
        <button
          type="button"
          class="op-btn op-btn--ghost op-btn--icon mon-plan__close"
          title="배치안 닫기"
          aria-label="배치안 닫기"
        >
          ✕
        </button>
      </div>`;
    },
    /**
     * Handle a click in the monitor. True when this module took it.
     *
     * @param {HTMLElement|null} target
     * @returns {boolean}
     */
    handleClick(target) {
      if (!target || typeof target.closest !== 'function') {
        return false;
      }
      const recommend = /** @type {HTMLButtonElement|null} */ (
        target.closest('.worker-card__recommend')
      );
      if (recommend) {
        const root_dir = recommend
          .closest('.mon2-item')
          ?.getAttribute('data-root-dir');
        const id = recommend.dataset.beadId;
        if (root_dir && id && !recommend.disabled) {
          const closing = single?.root_dir === root_dir && single.id === id;
          open = false;
          reset();
          if (!closing) {
            single = { root_dir, id, plan: null, notice: null };
          }
          requestRender();
        }
        return true;
      }
      if (target.closest('.worker-recommend')) {
        const apply = /** @type {HTMLButtonElement|null} */ (
          target.closest('.worker-recommend__apply')
        );
        if (
          apply &&
          !apply.disabled &&
          single &&
          apply.dataset.beadId === single.id &&
          apply.closest('.mon2-item')?.getAttribute('data-root-dir') ===
            single.root_dir
        ) {
          void applySingle();
        } else if (target.closest('.worker-recommend__close')) {
          single = null;
          requestRender();
        }
        return true;
      }
      const toggle = /** @type {HTMLButtonElement|null} */ (
        target.closest(
          '.mon-plan__open, .mon-plan__replan, .mon-plan__strategy-open'
        )
      );
      if (toggle) {
        if (!toggle.disabled) {
          const next = toggle.classList.contains('mon-plan__replan')
            ? 'replan'
            : 'append';
          const switching = open && mode !== next;
          open = !open || switching;
          mode = next;
          if (switching) {
            displayed.clear();
            results.clear();
          } else {
            reset();
          }
          if (open) {
            resumeBatches();
            const started = generation;
            for (const repo of materialRepos()) {
              if (unconfirmed(repo.root_dir)) {
                void recheckStrategy(repo.root_dir);
                continue;
              }
              if (toggle.classList.contains('mon-plan__strategy-open')) {
                continue;
              }
              const queue = options.queueOf(repo.root_dir);
              if (
                !Object.keys(queue.placement_status || {}).length &&
                !(mode === 'replan' && hasReplanRows(queue))
              ) {
                continue;
              }
              const root = repo.root_dir;
              requestPlacementPreview(
                transport,
                root,
                mode,
                options.queueOf(root),
                (q) => {
                  if (started === generation) {
                    adoptQueue(root, q);
                  }
                },
                (m) => {
                  if (started === generation) {
                    options.showToast(m, 'error');
                  }
                }
              );
            }
          }
          requestRender();
        }
        return true;
      }
      const rejudge = /** @type {HTMLButtonElement|null} */ (
        target.closest('.mon-plan__rejudge')
      );
      if (rejudge) {
        if (!rejudge.disabled) {
          rejudgeAll();
        }
        return true;
      }
      if (target.closest('.mon-plan__close')) {
        open = false;
        reset();
        requestRender();
        return true;
      }
      const apply_repo = /** @type {HTMLButtonElement|null} */ (
        target.closest('.mon-plan__apply-repo')
      );
      if (apply_repo) {
        const root_dir = apply_repo.dataset.rootDir || '';
        const repo = panelRepos().find((item) => item.root_dir === root_dir);
        if (repo && !apply_repo.disabled) {
          void apply([repo]);
        }
        return true;
      }
      const apply_all = /** @type {HTMLButtonElement|null} */ (
        target.closest('.mon-plan__apply-all')
      );
      if (apply_all) {
        if (!apply_all.disabled) {
          void apply(selected().map((item) => item.repo));
        }
        return true;
      }
      const review = /** @type {HTMLButtonElement|null} */ (
        target.closest('.mon-plan__review')
      );
      if (review) {
        const root_dir = review.dataset.rootDir || '';
        if (root_dir && !review.disabled) {
          results.delete(root_dir);
          if (batches.get(root_dir)) {
            batches.dismiss(root_dir);
            batches.resume(root_dir);
          }
          requestRender();
        }
        return true;
      }
      // The group head line, the rows, the summary row, the header controls
      // and a dotted card's checkbox are not cards: a click inside them must
      // not fall through to the card's open-detail default.
      return !!target.closest(
        '.mon-plan__head, .mon-plan__repo, .mon-plan__summary, .mon-plan__strategy-bulk, .mon-plan-controls, .worker-card--preview'
      );
    },
    /**
     * Handle a change event: a repository's `적용 대상` box or an include
     * checkbox, on a dotted card or a cardless row.
     *
     * @param {HTMLElement|null} target
     * @returns {boolean}
     */
    handleChange(target) {
      if (!target || typeof target.closest !== 'function') {
        return false;
      }
      const target_box = /** @type {HTMLInputElement|null} */ (
        target.closest('.mon-plan__target-box')
      );
      if (target_box) {
        const root_dir = target_box.dataset.rootDir || '';
        if (root_dir && !locked()) {
          targets.set(root_dir, target_box.checked);
          requestRender();
        }
        return true;
      }
      const box = /** @type {HTMLInputElement|null} */ (
        target.closest('.worker-plan__include[data-root-dir]')
      );
      if (!box) {
        return false;
      }
      const root_dir = box.dataset.rootDir || '';
      const id = box.dataset.beadId || '';
      if (root_dir && id && !locked()) {
        checksOf(root_dir).set(id, box.checked);
        rerenderPlacementCheck(box, requestRender);
      }
      return true;
    },
    /**
     * Esc closes the panel. True when it was open.
     *
     * @returns {boolean}
     */
    handleEscape() {
      if (!open && !single) {
        return false;
      }
      open = false;
      reset();
      requestRender();
      return true;
    }
  };
}
