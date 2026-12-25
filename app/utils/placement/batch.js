/**
 * @import {PlacementPlan} from './compute.js'
 * @import {PlacementTransport} from './apply.js'
 * @import {Item,Selection} from '../../../server/worker/queue-placement-batch-records.js'
 * @typedef {{batch_id:string,issued_at:number,root_dir:string,original?:Selection,attempts:number,expires_at:number,accepted:boolean,done:boolean,items:Item[],notice?:string,strategy_saved?:boolean,checking_history?:boolean,terminal?:boolean,dismissed?:boolean}} Progress
 * @typedef {{read_at:number,server_time:number}} Clock
 */
import { placementStrategy } from '../../../server/placement/wire.js';
import { placementGroups } from './apply.js';

const SUBMIT = 'worker-placement-batch';
const STATUS = 'worker-placement-batch-status';
const DAY = 86400000;
const MAX_SENDS = 3;
const MAX_FAILURES = 5;

const LABELS = {
  placed: '신규 등록',
  reused: '이미 등록됨',
  moved: '기존 자리 변경',
  unchanged: '변경 없음',
  rejected: '등록 불가',
  processing: '처리 중',
  checking: '확인 중'
};

/** @type {Record<string,string>} */
const REASONS = {
  selection_changed: '대상이나 설정 변경 · 다시 선택하세요',
  bundle_changed: '묶음 일부가 이미 등록됨',
  layout_changed: '배치안 변경 · 다시 선택하세요',
  deferred: '보류로 등록 취소',
  cancelled: '등록 취소',
  defer_unknown: '보류 결과 미확인 · 등록 중단',
  storage_failed: '저장 실패',
  check_limit: '자격 확인 한도 도달',
  bd_snapshot_failed: '이슈 조회 실패',
  check_timeout: '자격 확인 시간 초과',
  git_error: '저장소 확인 실패',
  shared_spec_invalid: '공유 사양 확인 실패',
  workspace_unavailable: '저장소 권한 확인 실패',
  placement_service_missing: '추천 자료 없음',
  candidate_missing: '추천 후보 없음',
  issue_not_open: '열린 이슈 아님',
  not_eligible: '등록 대상 아님',
  overlap_unknown: '작업 범위 겹침 미확인',
  parallel_execution: '동시 실행 가능',
  plan_missing: '계획 문서 없음',
  spec_missing: '설계 문서 없음',
  missing_description: '본문 없음',
  awaiting_user: '사용자 답 대기 중',
  external_wait: '외부 작업 대기 중',
  worker_ineligible: 'Worker가 맡지 않는 작업',
  gh_unavailable: 'GitHub 확인 실패',
  invalid_route: '작업 경로 미정'
};

/**
 * The words both tabs show for a placement reason. An unlisted one stays raw.
 *
 * @param {string} reason
 */
export function placementReason(reason) {
  return Object.hasOwn(REASONS, reason) ? REASONS[reason] : reason;
}

/** @param {Item[]} items */
export function progressCounts(items) {
  return Object.entries(LABELS)
    .flatMap(([state, label]) => {
      const count = items.filter((item) => item.state === state).length;
      return count ? [label + ' ' + count] : [];
    })
    .join(' · ');
}

/** @param {Item} item */
export function itemProgress({ id, state, reason, position }) {
  const lane = position?.lane;
  const place =
    lane === 'parallel' ? '병렬' : lane ? '직렬 ' + lane.slice(1) : '';
  const seat =
    position?.state === 'running'
      ? '실행 중'
      : position?.state === 'pr_wait'
        ? 'PR 대기'
        : position?.index !== undefined
          ? '#' + (position.index + 1)
          : '';
  const notes = (position?.warnings || []).map((w) =>
    w.code ? placementReason(w.code) : w.paths?.join(', ')
  );
  return [
    id,
    LABELS[state],
    place,
    seat,
    // A rejected group names the bead that caused it before the reason.
    reason && reason.split(' · ').map(placementReason).join(' · '),
    position?.source === 'fallback' ? '기본 자리' : '',
    position?.reason && placementReason(position.reason),
    ...notes
  ]
    .filter(Boolean)
    .join(' · ');
}

/** @param {string} root_dir
 * @param {string} batch_id
 * @param {number} issued_at
 * @param {PlacementPlan} plan
 * @returns {Selection} */
function freezeSelection(root_dir, batch_id, issued_at, plan) {
  const common = {
    version: /** @type {const} */ (1),
    root_dir,
    batch_id,
    issued_at,
    expected_revision: plan.revision,
    placement_strategy: placementStrategy(plan.placement_strategy),
    saved_strategy: placementStrategy(plan.saved_strategy)
  };
  if (plan.mode === 'replan') {
    return structuredClone({
      ...common,
      mode: 'replan',
      chosen: plan.selected || [],
      unchecked: plan.unchecked || [],
      display_order: plan.display_order || [],
      layout: plan.layout,
      pins: plan.user_pins || {}
    });
  }
  return {
    ...common,
    mode: 'append',
    groups: placementGroups(plan.order).map(({ ids, row }) => ({
      ids,
      preview_lane: row.lane
    }))
  };
}

/** @param {string} root */
function storageKey(root) {
  return 'bdui.monitor-placement.v1:' + root;
}

/** @param {string} root
 * @returns {Progress|null} */
function restore(root) {
  const value = JSON.parse(localStorage.getItem(storageKey(root)) || 'null');
  if (!value) {
    return null;
  }
  if (
    value.root_dir !== root ||
    typeof value.batch_id !== 'string' ||
    !Number.isSafeInteger(value.attempts) ||
    value.attempts < 0 ||
    value.expires_at !== value.issued_at + DAY ||
    !Array.isArray(value.items) ||
    (value.original &&
      (value.original.root_dir !== root ||
        value.original.issued_at !== value.issued_at ||
        value.original.batch_id !== value.batch_id))
  ) {
    throw new Error('invalid placement record');
  }
  return value;
}

/**
 * One request per workspace, retained across panel generations. The browser
 * origin and profile provide the same scope as the single-user WS server.
 *
 * @param {PlacementTransport|undefined} transport
 * @param {()=>void} render */
export function createPlacementBatches(transport, render) {
  /** @type {Map<string,Clock>} */
  const clocks = new Map();
  /** @type {Map<string,Progress>} */
  const progress = new Map();
  /** @type {Map<string,number>} */
  const failures = new Map();
  /** @type {Map<string,ReturnType<typeof setTimeout>>} */
  const timers = new Map();
  /** @type {Set<string>} */
  const reading = new Set();
  /** @type {Set<string>} */
  const sending = new Set();
  /** @type {Set<string>} */
  const paused = new Set();
  /** @type {Set<string>} */
  const observed = new Set();
  /** @type {Set<string>} */
  const confirmed = new Set();
  /** @type {Map<string,string>} */
  const dismissed = new Map();
  /** @type {Progress[]} */
  const waiting = [];
  let active = true;
  let storage_warning = false;
  let last_batch = '';

  /** @param {Progress} record
   * @param {boolean} [new_click] */
  function save(record, new_click = false) {
    try {
      const prior = restore(record.root_dir);
      if (prior?.batch_id === record.batch_id) {
        if (prior.dismissed && !record.dismissed) {
          return false;
        }
        record.attempts = Math.max(record.attempts, prior.attempts);
        if (prior.done && !record.done) {
          Object.assign(record, prior);
        }
      } else if (prior && prior.issued_at > record.issued_at && !new_click) {
        return false;
      }
      localStorage.setItem(storageKey(record.root_dir), JSON.stringify(record));
    } catch {
      storage_warning = true;
    }
    return true;
  }

  /** @param {string} root */
  function cancelTimer(root) {
    clearTimeout(timers.get(root));
    timers.delete(root);
  }

  /** @param {Progress} record
   * @param {string} notice */
  function stop(record, notice) {
    record.notice = notice;
    record.terminal = true;
    delete record.original;
    paused.add(record.root_dir);
    save(record);
  }

  /** @param {string} root
   * @param {number} ms */
  function later(root, ms) {
    cancelTimer(root);
    if (active) {
      timers.set(
        root,
        setTimeout(() => {
          void read(root);
        }, ms)
      );
    }
  }

  /** @param {string} root
   * @param {Progress|undefined} record */
  function unavailable(root, record) {
    const n = (failures.get(root) || 0) + 1;
    failures.set(root, n);
    if (n >= MAX_FAILURES) {
      paused.add(root);
      if (record) {
        record.notice = '연속 조회 실패 · 상태를 확인하세요';
      }
    } else {
      later(root, Math.min(30000, 1000 * 2 ** (n - 1)));
    }
  }

  /** @param {string} root
   * @param {Progress|undefined} record
   * @param {any} reply
   * @param {boolean} from_read */
  function receive(root, record, reply, from_read) {
    const saved = progress.get(root);
    const discovery = from_read && !record;
    if (
      (!discovery && saved !== record) ||
      (discovery && saved && !saved.done && !saved.checking_history) ||
      record?.done ||
      record?.terminal
    ) {
      return;
    }
    if (
      reply?.version !== 1 ||
      reply.root_dir !== root ||
      !Number.isSafeInteger(reply.server_time)
    ) {
      unavailable(root, saved);
      return;
    }
    clocks.set(root, {
      server_time: reply.server_time,
      read_at: performance.now()
    });
    if (discovery) {
      const known =
        ['accepted', 'done'].includes(reply.state) &&
        Array.isArray(reply.items) &&
        typeof reply.batch_id === 'string' &&
        Number.isSafeInteger(reply.issued_at);
      if (reply.state !== 'none' && !known) {
        unavailable(root, saved);
        return;
      }
      failures.delete(root);
      confirmed.add(root);
      const dismissed_result = dismissed.get(root) === reply.batch_id;
      const independent =
        reply.state === 'done' &&
        saved?.checking_history &&
        !saved.items.some((item) =>
          reply.items.some((/** @type {Item} */ prior) => prior.id === item.id)
        );
      if (reply.state === 'none' || dismissed_result || independent) {
        if (saved?.checking_history) {
          delete saved.checking_history;
          delete saved.notice;
          save(saved);
          enqueue(saved);
        }
        return;
      }
      if (saved?.done && saved.batch_id === reply.batch_id) {
        return;
      }
    }
    if (
      record &&
      (reply.batch_id !== record.batch_id ||
        reply.issued_at !== record.issued_at)
    ) {
      unavailable(root, record);
      return;
    }
    if (
      record &&
      from_read &&
      !record.accepted &&
      reply.state === 'absent' &&
      record.issued_at <= reply.server_time &&
      reply.server_time < record.expires_at &&
      record.original
    ) {
      failures.delete(root);
      if (record.attempts < MAX_SENDS) {
        enqueue(record);
      } else {
        stop(record, '전송 한도 도달 · 미접수');
      }
      return;
    }
    if (record && reply.state === 'expired') {
      stop(record, '접수 기한 만료 · 다시 선택하세요');
      return;
    }
    if (
      !['accepted', 'done'].includes(reply.state) ||
      !Array.isArray(reply.items) ||
      typeof reply.batch_id !== 'string' ||
      !Number.isSafeInteger(reply.issued_at)
    ) {
      unavailable(root, record);
      return;
    }
    confirmed.add(root);
    failures.delete(root);
    /** @type {Progress} */
    const value = record || {
      root_dir: root,
      issued_at: reply.issued_at,
      batch_id: reply.batch_id,
      expires_at: reply.issued_at + DAY,
      attempts: 0,
      accepted: true,
      done: false,
      items: []
    };
    value.accepted = true;
    value.done = reply.state === 'done';
    value.items = reply.items;
    value.strategy_saved = reply.strategy_saved;
    delete value.notice;
    if (discovery && saved?.checking_history) {
      value.notice = '기존 접수가 있습니다. 최신 배치안에서 다시 선택하세요';
    }
    progress.set(root, value);
    save(value, discovery);
    if (!value.done) {
      later(root, 500);
    }
  }

  /** @param {string} root */
  async function read(root) {
    cancelTimer(root);
    const saved = progress.get(root);
    const record = saved?.checking_history || saved?.done ? undefined : saved;
    if (
      !transport ||
      !active ||
      reading.has(root) ||
      sending.has(root) ||
      record?.terminal
    ) {
      return;
    }
    reading.add(root);
    try {
      const reply = await transport(STATUS, {
        version: 1,
        root_dir: root,
        ...(record
          ? { batch_id: record.batch_id, issued_at: record.issued_at }
          : {})
      });
      if (active) {
        receive(root, record, reply, true);
      }
    } catch {
      unavailable(root, progress.get(root));
    } finally {
      reading.delete(root);
      if (active) {
        render();
      }
    }
  }

  /** @param {Progress} record */
  async function submit(record) {
    const root = record.root_dir;
    if (
      !transport ||
      !save(record) ||
      record.done ||
      record.terminal ||
      record.checking_history ||
      record.accepted ||
      !record.original ||
      record.attempts >= MAX_SENDS
    ) {
      return;
    }
    record.attempts++;
    save(record);
    sending.add(root);
    try {
      const reply = await transport(SUBMIT, record.original);
      if (active) {
        receive(root, record, reply, false);
      }
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (['bad_request', 'batch_conflict', 'read_only'].includes(code)) {
        stop(record, '접수 거절 · ' + code);
      } else {
        later(root, 0);
      }
    } finally {
      sending.delete(root);
      pump();
      if (active) {
        render();
      }
    }
  }

  function pump() {
    while (sending.size < 5 && waiting.length) {
      const record = waiting.shift();
      if (record) {
        void submit(record);
      }
    }
  }

  /** @param {Progress} record */
  function enqueue(record) {
    if (!waiting.includes(record) && !sending.has(record.root_dir)) {
      waiting.push(record);
      pump();
    }
  }

  /** @param {string} root
   * @param {boolean} [supported] */
  function resume(root, supported = true) {
    active = true;
    if (supported) {
      observed.add(root);
      confirmed.delete(root);
    }
    paused.delete(root);
    failures.delete(root);
    if (!progress.has(root)) {
      try {
        const prior = restore(root);
        if (prior?.dismissed) {
          dismissed.set(root, prior.batch_id);
        }
        if (
          prior &&
          (supported || !prior.done) &&
          prior.batch_id !== dismissed.get(root)
        ) {
          progress.set(root, prior);
        }
      } catch {
        storage_warning ||= supported;
      }
    }
    if (supported || progress.has(root)) {
      void read(root);
    }
  }

  /** @param {string} root */
  function busy(root) {
    const record = progress.get(root);
    return !!record && !record.done;
  }

  /** @param {string} root
   * @param {PlacementPlan} plan */
  function duplicate(root, plan) {
    const prior = progress.get(root);
    if (
      !prior?.done ||
      !prior.original ||
      prior.original.expected_revision !== plan.revision
    ) {
      return false;
    }
    const selection = freezeSelection(
      root,
      prior.batch_id,
      prior.issued_at,
      plan
    );
    return JSON.stringify(prior.original) === JSON.stringify(selection);
  }

  return {
    resume,
    busy,
    duplicate,
    hasClock: () => clocks.size > 0,
    /** @param {string} root */
    discover(root) {
      if (active && !observed.has(root)) {
        resume(root);
      }
    },
    pause() {
      active = false;
      for (const root of timers.keys()) {
        cancelTimer(root);
      }
    },
    /** @param {string} root */
    get: (root) => progress.get(root),
    /** @param {string} root */
    ready: (root) => confirmed.has(root) && !paused.has(root),
    /** @param {string} root */
    stopped: (root) => paused.has(root),
    /** @param {string} root */
    canReview: (root) => !!progress.get(root)?.terminal,
    /** @param {string} root */
    dismiss(root) {
      const record = progress.get(root);
      if (record && (record.done || record.terminal)) {
        confirmed.delete(root);
        record.dismissed = true;
        delete record.original;
        save(record);
        dismissed.set(root, record.batch_id);
        progress.delete(root);
        paused.delete(root);
        cancelTimer(root);
      }
    },
    /** @param {string[]} roots */
    summary(roots) {
      const visible = roots.flatMap((root) => progress.get(root) || []);
      const latest =
        last_batch ||
        visible.reduce(
          (a, b) => (a.issued_at >= b.issued_at ? a : b),
          visible[0]
        )?.batch_id;
      const rows = visible.filter(
        (r) => r.batch_id === latest || (!r.done && !r.terminal)
      );
      const items = rows.flatMap((r) => r.items);
      const warning = storage_warning
        ? '브라우저에 저장할 수 없어 새로고침하면 미접수분을 복구하지 못할 수 있습니다'
        : '';
      return [
        rows.length
          ? rows.length +
            '개 저장소 중 ' +
            rows.filter((r) => r.accepted).length +
            '개 접수 · ' +
            rows.filter((r) => r.done).length +
            '개 처리 완료'
          : '',
        progressCounts(items),
        warning
      ]
        .filter(Boolean)
        .join(' · ');
    },
    /** @param {Array<{repo:{root_dir:string},plan:PlacementPlan}>} targets */
    start(targets) {
      const batch_id = Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, '0')
      ).join('');
      const clicked = performance.now();
      last_batch = batch_id;
      for (const {
        repo: { root_dir },
        plan
      } of targets) {
        // Every repository is on this connection's server. A timestamp from
        // any preview fixes the click time while a slower history read runs.
        const clock = clocks.get(root_dir) || clocks.values().next().value;
        if (!clock || busy(root_dir) || duplicate(root_dir, plan)) {
          continue;
        }
        const issued_at =
          clock.server_time + Math.floor(clicked - clock.read_at);
        const original = freezeSelection(root_dir, batch_id, issued_at, plan);
        const ids =
          original.mode === 'append'
            ? original.groups.flatMap((g) => g.ids)
            : Object.values(original.layout)
                .flat()
                .filter((id) => !original.unchecked.includes(id));
        /** @type {Progress} */
        const record = {
          batch_id,
          root_dir,
          issued_at,
          original,
          attempts: 0,
          expires_at: issued_at + DAY,
          accepted: false,
          checking_history: !confirmed.has(root_dir),
          done: false,
          items: ids.map((id) => ({ id, state: 'checking' }))
        };
        progress.set(root_dir, record);
        save(record, true);
        if (!record.checking_history) {
          waiting.push(record);
        } else if (paused.has(root_dir)) {
          record.notice = '이전 접수 상태를 확인하세요';
        } else if (!reading.has(root_dir) && !timers.has(root_dir)) {
          void read(root_dir);
        }
      }
      pump();
      render();
    }
  };
}
