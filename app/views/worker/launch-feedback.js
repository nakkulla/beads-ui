import { html } from 'lit-html';
import { waitReasonText } from './resource-usage.js';

/**
 * @typedef {import('../../protocol.js').LaunchFeedback} LaunchFeedback
 * @typedef {{label:string, detail:string, busy:boolean}} LaunchNotice
 * @typedef {{root:string,id:string,token:string,operation:'start'|'retry',notice:LaunchNotice,timer:number,sending:boolean,checked:boolean,observed:boolean,forced?:boolean,previous?:string}} Pending
 */

const UNCONFIRMED =
  '결과를 확인하지 못했습니다 · 대기열과 실행 이력을 확인하세요';
const STAGES = {
  checking: '시작 여부 확인 중',
  worktree: '작업 폴더 준비 중',
  install: '설치 준비 중',
  rechecking: '실행 조건 재확인 중',
  session: '세션 시작 중'
};
/** @type {Record<string,string>} */
const REASONS = {
  usage_limit: '사용량 한도로 대기 중',
  outage: '서비스 장애로 대기 중',
  provider_gate: '공급자 보류로 대기 중',
  slots_full: '실행 자리 대기 중',
  serial_lane_occupied: '직렬 레인 실행 자리 대기 중',
  serial_lane_not_head: '직렬 레인 순서 대기 중',
  process_unconfirmed:
    '이 작업 폴더를 쓰던 프로세스의 종료가 확인되지 않음 · [지금 시작]으로 풀고 시작합니다',
  selection_changed: '그 사이 대상이 바뀌었습니다 · 다시 확인하고 누르세요',
  cpu_wait: 'CPU 여유 대기 중',
  prerequisite_unmet: '선행 작업 대기 중',
  prior_window_active: '이전 창 종료 대기 중',
  awaiting_user: '사용자 확인 대기 중',
  bead_paused: '일시정지 상태입니다',
  bead_running: '이미 처리 중입니다',
  stop_cleanup_pending: '중지 후 정리 대기 중',
  interactive_session_active: '직접 세션 종료 대기 중',
  'not_ready:blocked': '선행 작업 대기 중',
  'not_ready:open': '실행 조건 대기 중',
  'not_ready:in_progress': '다른 담당이 진행 중',
  'base_unresolved:fetch': '기준 판본 확인 대기 중',
  not_waiting: '더 이상 대기열에 없습니다',
  no_retry_lineage: '남은 재시도 예약이 없습니다',
  no_attachment: '워커 연결을 확인하세요',
  worktree_add_failed: '작업 폴더 준비 실패',
  worktree_identity_changed: '작업 폴더 변경됨',
  guard_hook_install_failed: '실행 보호 설정 실패',
  attempt_prerecord_failed: '실행 기록 준비 실패',
  bd_snapshot_failed: '이슈 조회 실패',
  git_error: '저장소 확인 실패',
  spawn_failed: '세션 시작 실패'
};

/**
 * Say only what the server confirmed about this installation. Without that it
 * may be waiting or running, so the words cover both.
 *
 * @param {LaunchFeedback['install']} install
 */
function installText(install) {
  if (install?.state === 'running') {
    return '의존성 설치 중';
  }
  if (install?.state === 'waiting') {
    const reason =
      install.reason === 'sampling'
        ? '기기 부하 회복 확인 중'
        : waitReasonText(install.reason);
    return reason ? '설치 대기 · ' + reason : '설치 대기 중';
  }
  return STAGES.install;
}

/**
 * @param {LaunchFeedback} state
 * @returns {LaunchNotice|undefined}
 */
function describe(state) {
  const action = state.operation === 'retry' ? '재시도' : '시작';
  if (state.stage === 'launched') {
    return undefined;
  }
  if (state.stage === 'failed' || state.stage === 'waiting') {
    const failed = state.stage === 'failed';
    const provider =
      state.runner === 'claude'
        ? 'Claude '
        : state.runner === 'codex'
          ? 'Codex '
          : state.runner === 'agy'
            ? 'agy '
            : '';
    const reason =
      REASONS[state.reason || ''] ||
      (failed ? '실행 이력을 확인하세요' : '실행 조건을 확인하세요');
    const next =
      state.reason && typeof state.next_check_at === 'number'
        ? ' · 다음 확인 ' +
          new Date(state.next_check_at).toLocaleTimeString('ko-KR')
        : '';
    return {
      label: action + (failed ? ' 실패' : ' 대기'),
      detail: provider + reason + next,
      busy: false
    };
  }
  return {
    label: action + ' 요청 접수',
    detail:
      state.stage === 'install'
        ? installText(state.install)
        : STAGES[state.stage] || STAGES.checking,
    busy: true
  };
}

/**
 * Keep request state outside the card. Only a matching server identity can
 * overtake its acknowledgment or hand it to an actual attempt.
 *
 * @param {(root:string)=>boolean} [refresh] - Request one fresh subscription snapshot.
 */
export function createLaunchRequests(refresh) {
  /** @type {Map<string,Pending>} */
  const requests = new Map();
  /** @type {Map<string,Record<string,LaunchFeedback>>} */
  const known = new Map();
  /** @type {Map<string,Pending>} */
  const in_flight = new Map();
  /** @type {Set<()=>void>} */
  const listeners = new Set();
  const render = () => listeners.forEach((fn) => fn());
  /** @param {string} root
   * @param {string} id */
  const keyOf = (root, id) => JSON.stringify([root, id]);

  /** @param {Pending} row */
  function release(row) {
    row.sending = false;
    const action_key = keyOf(row.root, row.id) + row.operation;
    if (in_flight.get(action_key) === row) {
      in_flight.delete(action_key);
    }
  }

  /** @param {Pending} row */
  function unknown(row) {
    window.clearTimeout(row.timer);
    release(row);
    row.checked = true;
    row.notice = { label: '결과 미확인', detail: UNCONFIRMED, busy: false };
  }

  /** @param {Pending} row */
  function check(row) {
    if (row.checked) {
      return;
    }
    unknown(row);
    if (refresh?.(row.root)) {
      row.notice = {
        label: '결과 확인 중',
        detail: '최신 대기열 확인 중',
        busy: true
      };
      row.timer = window.setTimeout(() => {
        unknown(row);
        render();
      }, 30000);
    }
    render();
  }

  /**
   * @param {string} root
   * @param {string} id
   * @param {Pending['operation']} operation
   * @param {(token:string)=>Promise<any>} send
   */
  async function run(root, id, operation, send) {
    const key = keyOf(root, id);
    const action_key = key + operation;
    const prior = requests.get(key);
    const previous = known.get(root)?.[id];
    if (in_flight.has(action_key)) {
      return;
    }
    if (prior && !prior.sending) {
      window.clearTimeout(prior.timer);
    }
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('');
    const action = operation === 'retry' ? '재시도' : '시작';
    /** @type {Pending} */
    const row = {
      root,
      id,
      operation,
      token,
      previous: previous?.feedback_id,
      timer: 0,
      sending: true,
      checked: false,
      observed: false,
      notice: { label: action + ' 요청 중', detail: '', busy: true }
    };
    // A push can finish the visible operation before the send has settled.
    // Keep its duplicate guard only through the initial response deadline.
    row.timer = window.setTimeout(() => {
      if (requests.get(key) !== row || row.observed) {
        release(row);
      } else {
        check(row);
      }
    }, 30000);
    requests.set(key, row);
    in_flight.set(action_key, row);
    render();
    try {
      const result = await send(token);
      const ok = operation === 'retry' ? result?.retried : result?.ok;
      if (result?.force) {
        // The ordinary start ended first and its wait may be drawn already.
        // What the force handler did after it is the answer to this click.
        if (requests.has(key) && requests.get(key) !== row) {
          return;
        }
        window.clearTimeout(row.timer);
        requests.set(key, row);
        row.forced = true;
        row.observed = false;
        row.notice = {
          // The force handler refuses nothing: a step of it failed.
          label: action + (ok === false ? ' 못 함' : ' 요청 접수'),
          detail: result.force.line,
          busy: false
        };
        return;
      }
      if (requests.get(key) !== row || row.observed) {
        return;
      }
      if (ok === false) {
        window.clearTimeout(row.timer);
        row.notice = {
          label: action + ' 거절',
          detail: REASONS[result.reason] || '대기열과 실행 조건을 확인하세요',
          busy: false
        };
      } else if (ok === true && !row.checked) {
        window.clearTimeout(row.timer);
        row.notice = {
          label: action + ' 요청 접수',
          detail: STAGES.checking,
          busy: false
        };
        row.timer = window.setTimeout(() => check(row), 30000);
      } else if (ok !== true) {
        check(row);
      }
    } catch (error) {
      if (requests.get(key) !== row || row.observed) {
        return;
      }
      const err = /** @type {any} */ (error);
      if (err?.code === 'timeout' || err?.message === 'ws disconnected') {
        check(row);
      } else {
        window.clearTimeout(row.timer);
        row.notice = {
          label: action + ' 거절',
          detail: '연결과 실행 권한을 확인하세요',
          busy: false
        };
      }
    } finally {
      if (row.observed || requests.get(key) !== row) {
        window.clearTimeout(row.timer);
      }
      release(row);
      if (requests.get(key) === row) {
        render();
      }
    }
  }

  /**
   * @param {import('./lane-model.js').LaneModel} model
   * @param {Record<string,any>[]|null} workspaces
   */
  function decorate(model, workspaces) {
    const by_root = new Map(workspaces?.map((ws) => [ws.root_dir, ws]));
    for (const item of [...model.queue, ...model.running]) {
      const key = keyOf(item.root_dir, item.id);
      const local = requests.get(key);
      const ws = by_root.get(item.root_dir);
      /** @type {LaunchFeedback|undefined} */
      const remote = ws?.launch_feedback?.[item.id];
      if (
        local?.forced &&
        (!item.attempt_id || item.run_state === 'retry_wait')
      ) {
        item.launch = local.notice;
      } else if (
        remote &&
        (!local ||
          remote.feedback_id === local.token ||
          (remote.feedback_id === local.previous &&
            ['worktree', 'install', 'rechecking', 'session'].includes(
              remote.stage
            )))
      ) {
        if (local?.checked && remote.stage === 'checking') {
          item.launch = local.notice;
          continue;
        }
        if (
          !item.attempt_id ||
          item.attempt_id === remote.source_attempt_id ||
          item.attempt_id === remote.attempt_id
        ) {
          item.launch = describe(remote);
        }
      } else if (
        local &&
        !local.observed &&
        (!item.attempt_id || item.run_state === 'retry_wait')
      ) {
        item.launch = local.notice;
      }
    }
    return model;
  }

  /**
   * Only accepted wire frames retire requests. A removed seat or replacement
   * run cannot inherit a previous click, even if this tab never rendered it.
   *
   * @param {string} root
   * @param {any} queue
   * @param {boolean} [patch]
   */
  function snapshot(root, queue, patch = false) {
    known.set(root, queue.launch_feedback || {});
    let changed = false;
    for (const [key, row] of requests) {
      if (row.root !== root) {
        continue;
      }
      const remote = queue.launch_feedback?.[row.id];
      const matching = remote?.feedback_id === row.token;
      const attempts = Object.values(
        /** @type {Record<string,any>} */ (queue.attempts || {})
      ).filter((a) => a.bead_id === row.id);
      const present =
        row.operation === 'retry'
          ? attempts.some((a) => a.status === 'retry_wait')
          : [
              ...(queue.queue || []),
              ...(queue.serial_lanes || []).flatMap(
                (/** @type {any} */ lane) => lane.entries
              )
            ].some((entry) => entry.bead_id === row.id);
      if (
        matching &&
        !row.forced &&
        ['worktree', 'install', 'rechecking', 'session'].includes(remote.stage)
      ) {
        row.observed = true;
        if (!row.sending) {
          window.clearTimeout(row.timer);
        }
      } else if (
        (matching && !row.forced && remote.stage !== 'checking') ||
        !present ||
        attempts.some((a) => a.status === 'running') ||
        (remote && !matching && remote.feedback_id !== row.previous) ||
        (row.observed && patch)
      ) {
        if (!row.sending || !matching) {
          window.clearTimeout(row.timer);
          release(row);
        }
        requests.delete(key);
        changed = true;
      } else if (!patch && (row.observed || (row.checked && row.notice.busy))) {
        row.observed = false;
        unknown(row);
        changed = true;
      }
    }
    if (changed) {
      render();
    }
  }

  function resetTransport() {
    for (const row of in_flight.values()) {
      window.clearTimeout(row.timer);
    }
    known.clear();
    in_flight.clear();
  }

  return {
    run,
    decorate,
    /** @param {()=>void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot,
    disconnect() {
      resetTransport();
      for (const row of requests.values()) {
        if (row.sending || row.observed || row.notice.busy) {
          unknown(row);
        }
      }
      render();
    },
    clear() {
      for (const row of requests.values()) {
        window.clearTimeout(row.timer);
      }
      requests.clear();
      resetTransport();
    }
  };
}

/** @param {LaunchNotice|undefined} notice */
export function launchLabel(notice) {
  return notice
    ? html`<span
        class="ui-notice launch-label"
        role=${notice.detail ? 'presentation' : 'status'}
        >${notice.label}</span
      >`
    : '';
}

/** @param {LaunchNotice|undefined} notice */
export function launchProgress(notice) {
  return notice?.detail
    ? html`<div class="ui-notice launch-progress" role="status">
        ${notice.detail}
      </div>`
    : '';
}
