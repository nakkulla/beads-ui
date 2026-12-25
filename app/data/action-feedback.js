import {
  SHELF_TARGET_CHANGED_SENTENCE,
  mergeRefusalSentence
} from '../utils/failure-sentences.js';
import { showToast } from '../utils/toast.js';
import { isReadRequest, settingsDeadline } from './channel-recovery.js';
import { canonicalJson } from './keyed-patch.js';

const CARD = '.worker-mini,.worker-card,.rtile';
const UNCONFIRMED =
  '결과를 확인하지 못했습니다 · 최신 상태와 이력을 확인하세요';
/** A click whose target changed after it was drawn. Nothing was refused. */
const CHANGED = '다른 변경이 있습니다 · 최신 상태를 확인하세요';
/** How long a result line that needs nothing more stays. */
const LINE_MS = 5000;
/** @type {WeakMap<HTMLElement,()=>void>} */
const notices = new WeakMap();
/** @type {{ target: EventTarget|null }|null} */
let activation = null;

/**
 * What a forced request answers (worker-force-api §4). The server writes
 * `line`; no screen judges the steps again. A merge refused for a reason with
 * a sentence of its own reads that sentence instead (UI-yvny §6).
 *
 * @typedef {Object} ForceResult
 * @property {string} [request_id]
 * @property {'applied'|'started'|'queued'|'failed'} outcome
 * @property {string} line
 * @property {{step:string,reason:string}|null} [failure]
 * @property {Record<string,string>} target
 * @property {string} action
 * @property {Record<string,unknown>|null} [pin]
 * @property {string|null} [reason]
 * @property {{operation_id:string,generation:string,own?:boolean,unconfirmed?:boolean}|null} [waiting_for]
 */

/** @param {Event} event */
function remember(event) {
  activation = event;
  // Browser input may run a microtask checkpoint between capture and the
  // target listener. Retain the event through that input task only.
  window.setTimeout(() => {
    if (activation === event) {
      activation = null;
    }
  }, 0);
}

/** Only a UI event can identify the originating control. */
export function activeControl() {
  const origin = activation?.target;
  return origin instanceof Element
    ? /** @type {HTMLElement|null} */ (
        origin.closest(
          'button,summary,input,textarea,select,[role=button],.worker-mini__id,.rtile__id,.worker-card__id,form,[data-drop]'
        )
      )
    : null;
}

/**
 * Send a dialog's confirmed request as the control that opened the dialog, so
 * the answer is written where the person started.
 *
 * @template T
 * @param {HTMLElement} control
 * @param {()=>T} work
 * @returns {T}
 */
export function actingAs(control, work) {
  const before = activation;
  activation = { target: control };
  try {
    return work();
  } finally {
    activation = before;
  }
}

/** A request id the server can keep across a resend. */
export function forceRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

/**
 * The forced result a reply carries: the `worker-force` answer itself, or the
 * one an existing button's reply holds.
 *
 * @param {string} type
 * @param {any} body
 * @param {any} result
 * @returns {ForceResult|null}
 */
function forceResultOf(type, body, result) {
  if (type !== 'worker-force') {
    return result?.force ?? null;
  }
  return typeof result?.outcome === 'string'
    ? {
        request_id: body.request_id,
        outcome: result.outcome,
        line: result.line,
        failure: result.failure ?? null,
        target: body.target,
        action: body.action,
        pin: body.pin ?? null,
        reason: body.reason ?? null,
        waiting_for: result.waiting_for ?? null
      }
    : null;
}

/**
 * Keep live text outside the busy control and out of its accessible name.
 * A later edit on the same control supersedes an older reply.
 *
 * @param {HTMLElement} control
 * @param {string} message
 * @param {()=>string|undefined} [currentRoot]
 */
export function showAction(control, message, currentRoot) {
  const notice = document.createElement('span');
  notice.className = 'ui-notice action-feedback';
  notice.setAttribute('role', 'status');
  const words = document.createTextNode(message);
  notice.append(words);
  const initial_card = control.closest(CARD);
  const region =
    initial_card?.closest('.route,#worker-root,#monitor-root') ||
    initial_card?.parentElement;
  /** @param {Element} card */
  const address = (card) =>
    JSON.stringify([
      card.closest('[data-root-dir]')?.getAttribute('data-root-dir') ??
        currentRoot?.(),
      card.getAttribute('data-bead-id'),
      card.getAttribute('data-attempt-id')
    ]);
  const identity = initial_card && address(initial_card);
  const action =
    control.getAttribute('data-action') ||
    Array.from(control.classList).find((name) => name.includes('__'));
  /** @type {HTMLElement|null} */
  let bound = null;
  let busy = true;
  let checking = false;
  let text = message;
  let active = true;
  /** @type {'info'|'error'|null} */
  let owed = null;
  /** @type {MutationObserver|undefined} */
  let observer;
  function detach() {
    if (bound && notices.get(bound) === stop) {
      bound.removeAttribute('aria-busy');
      notices.delete(bound);
    }
    bound = null;
    notice.remove();
  }
  function stop() {
    active = false;
    observer?.disconnect();
    detach();
  }
  function bind() {
    if (!active) {
      return;
    }
    const card =
      region && identity
        ? initial_card &&
          region.contains(initial_card) &&
          address(initial_card) === identity
          ? initial_card
          : Array.from(region.querySelectorAll(CARD)).find(
              (candidate) => address(candidate) === identity
            )
        : null;
    if (initial_card && !card) {
      detach();
      if (!busy && !checking) {
        stop();
        if (owed) {
          showToast(text, owed, LINE_MS);
          owed = null;
        }
      }
      return;
    }
    const target =
      card && !card.contains(control)
        ? Array.from(
            card.querySelectorAll('button,summary,input,select,textarea')
          ).find(
            (candidate) =>
              action &&
              (candidate.getAttribute('data-action') === action ||
                candidate.classList.contains(action))
          ) || null
        : control;
    if (bound !== target) {
      detach();
      if (target instanceof HTMLElement) {
        bound = target;
        notices.get(target)?.();
        notices.set(target, stop);
      }
    }
    const anchor =
      card?.querySelector(
        '.rtile__title,.worker-mini__body,.worker-card__title'
      ) ||
      bound?.closest('.ui-field,.ui-chip') ||
      bound;
    if (anchor && anchor.parentElement !== notice.parentElement) {
      anchor.after(notice);
    } else if (!anchor && card && notice.parentElement !== card) {
      card.append(notice);
    }
    if (busy) {
      bound?.setAttribute('aria-busy', 'true');
    } else {
      bound?.removeAttribute('aria-busy');
    }
    if (words.data !== text) {
      words.data = text;
    }
  }
  if (region && identity) {
    observer = new MutationObserver(bind);
    observer.observe(region, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-root-dir', 'data-bead-id', 'data-attempt-id']
    });
  }
  bind();
  /** @param {string} next
   * @param {boolean} working
   * @param {boolean} [confirming] */
  function show(next, working, confirming = false) {
    if (!next) {
      stop();
      return;
    }
    text = next;
    busy = working;
    checking = confirming;
    notice.replaceChildren(words);
    bind();
  }
  return {
    show,
    /**
     * Leave one forced request's result line. A request often takes its own
     * card away, so a line whose card went before it could be read goes to
     * the screen instead.
     *
     * @param {string} line
     * @param {{failed?:boolean, stay?:boolean, link?:string|null, offer?:{label:string,run:()=>void}|null}} [options]
     */
    settle(
      line,
      { failed = false, stay = false, link = null, offer = null } = {}
    ) {
      const variant = failed ? 'error' : 'info';
      show(line, false);
      if (!notice.isConnected) {
        stop();
        showToast(link ? `${line} ${link}` : line, variant, LINE_MS);
        return;
      }
      if (link) {
        const anchor = document.createElement('a');
        anchor.className = 'op-btn action-feedback__pr';
        anchor.href = link;
        anchor.target = '_blank';
        anchor.rel = 'noreferrer noopener';
        anchor.textContent = 'PR 열기 ↗';
        anchor.addEventListener('click', (event) => event.stopPropagation());
        notice.append(' ', anchor);
      }
      if (offer) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'op-btn action-feedback__go';
        button.textContent = offer.label;
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          offer.run();
        });
        notice.append(' ', button);
      }
      owed = variant;
      window.setTimeout(() => {
        owed = null;
        if (!stay) {
          stop();
        }
      }, LINE_MS);
    },
    /** @param {string} result */
    complete(result) {
      show(result, false);
      if (result) {
        window.setTimeout(stop, 1800);
      }
    }
  };
}

/** @param {any} result */
export function pauseOutcome(result) {
  if (result?.paused !== false) {
    return null;
  }
  if (result.phase === 'failed') {
    return 'failed';
  }
  if (
    result.code === 'unconfirmed' ||
    result.status === 'unconfirmed' ||
    ['hub_owner_unconfirmed', 'hub_window_unconfirmed'].includes(result.reason)
  ) {
    return 'unconfirmed';
  }
  if (
    (result.phase === 'pausing' && result.pending === true) ||
    (['requested', 'signaled', 'terminated'].includes(result.phase) &&
      ['hub_runner_stopping', 'hub_window_closing'].includes(result.reason))
  ) {
    return 'pending';
  }
  return 'refused';
}

/**
 * What a request that got no reply says. A lost reply is not a failure.
 *
 * @param {any} error
 */
function sendFailure(error) {
  if (error?.code === 'offline') {
    return '전송하지 못했습니다 · 연결을 확인하세요';
  }
  return ['unconfirmed', 'timeout'].includes(error?.code) ||
    error?.message === 'ws disconnected'
    ? UNCONFIRMED
    : '요청 실패 · 대상과 권한을 확인하세요';
}

/**
 * Compare observable results only. A new revision, on its own, proves nothing
 * about which writer changed it.
 *
 * @param {string} type
 * @param {any} body
 * @param {any} queue
 */
function confirmed(type, body, queue) {
  switch (type) {
    case 'worker-attempt-withdraw':
      return Object.values(queue?.withdrawn_beads || {}).some(
        (/** @type {any} */ record) => record.attempt_id === body.attempt_id
      );
    case 'worker-automation-toggle':
    case 'worker-queue-toggle':
      return typeof body.on === 'boolean' && queue?.auto_advance === body.on;
    case 'worker-merge-auto-toggle':
      return typeof body.on === 'boolean' && queue?.auto_merge === body.on;
    case 'worker-queue-set-slots':
      return Number.isSafeInteger(body.slots) && queue?.slots === body.slots;
    case 'worker-queue-remove':
      return (
        Array.isArray(queue?.queue) &&
        ![
          ...queue.queue,
          ...(queue.serial_lanes || []).flatMap(
            (/** @type {any} */ lane) => lane.entries
          )
        ].some((entry) => entry.bead_id === body.bead_id)
      );
    default:
      return false;
  }
}

/**
 * Wrap UI commands, never the socket itself. Readbacks use the existing
 * subscription and cannot recursively schedule another write or check.
 *
 * @param {()=>string|undefined} currentRoot
 * @param {(root:string)=>boolean} refresh
 */
export function createActionFeedback(currentRoot, refresh) {
  for (const type of ['click', 'change', 'submit', 'drop', 'keydown']) {
    document.addEventListener(type, remember, true);
  }
  /** @type {Map<string,Promise<any>>} */
  const sending = new Map();
  /** @type {Set<{root:string,resolve:(queue:any,patch?:boolean)=>void}>} */
  const checks = new Set();
  /** @type {Map<string,number>} */
  const revisions = new Map();
  /**
   * Lines of requests the server still holds behind a running script. The
   * snapshots name them, so a line leaves when its request has run.
   *
   * @type {Set<{root:string, request_id:string, revision:number, status:ReturnType<typeof showAction>}>}
   */
  const waiting = new Set();

  /**
   * Show a forced request's line, and let one that stands behind a running
   * script end that very run and go on.
   *
   * @param {ReturnType<typeof showAction>} status
   * @param {ForceResult} force
   * @param {{root:string, root_dir?:string, revision?:number, pr_url?:unknown, send:(type:string,payload?:unknown)=>Promise<any>}} context
   * - `pr_url` is the PR a `[머지]` named.
   */
  function settleForce(status, force, context) {
    const { outcome, line, waiting_for, request_id } = force;
    for (const row of waiting) {
      if (row.status === status) {
        waiting.delete(row);
      }
    }
    if (outcome === 'queued' && request_id) {
      const { root, revision = 0 } = context;
      waiting.add({ root, request_id, revision, status });
    }
    const refusal =
      outcome === 'failed' ? mergeRefusalSentence(force.failure?.reason) : null;
    const { pr_url } = context;
    status.settle(refusal ?? line, {
      link:
        refusal !== null &&
        typeof pr_url === 'string' &&
        /^https?:\/\//.test(pr_url)
          ? pr_url
          : null,
      failed: outcome === 'failed',
      stay: outcome === 'failed' || outcome === 'queued',
      offer:
        outcome === 'queued' &&
        waiting_for &&
        !waiting_for.own &&
        !waiting_for.unconfirmed
          ? {
              label: '끝내고 지금 진행',
              run: () => void interrupt(status, force, context)
            }
          : null
    });
  }

  /**
   * @param {ReturnType<typeof showAction>} status
   * @param {ForceResult} force
   * @param {Parameters<typeof settleForce>[2]} context
   */
  async function interrupt(status, force, context) {
    const { root, root_dir, revision = 0, send } = context;
    const { operation_id, generation } =
      /** @type {NonNullable<ForceResult['waiting_for']>} */ (
        force.waiting_for
      );
    const body = {
      request_id: forceRequestId(),
      target: force.target,
      action: force.action,
      actor: { kind: 'click' },
      ...(force.reason ? { reason: force.reason } : {}),
      interrupt: true,
      pin: { ...force.pin, operation_id, generation },
      expected_revision: Math.max(revision, revisions.get(root) ?? 0),
      ...(root_dir ? { root_dir } : {})
    };
    status.show('요청 중', true);
    try {
      const result = await send('worker-force', body);
      const next = forceResultOf('worker-force', body, result);
      if (next) {
        settleForce(status, next, {
          ...context,
          revision: result.queue?.revision ?? revision
        });
      } else {
        status.show(result?.conflict ? CHANGED : UNCONFIRMED, false);
      }
    } catch (error) {
      status.show(sendFailure(error), false);
    }
  }

  /**
   * @param {(type:string,payload?:unknown)=>Promise<any>} send
   */
  function wrap(send) {
    /** @param {string} type
     * @param {any} [payload] */
    return (type, payload) => {
      const control = activeControl();
      if (
        !control ||
        isReadRequest(type) ||
        payload?.feedback_id ||
        control.closest('[data-bulk-apply]')
      ) {
        return send(type, payload);
      }
      const body = payload || {};
      const root = body.root_dir ?? currentRoot() ?? '';
      const pause = type === 'worker-attempt-pause';
      const key = String(
        canonicalJson([
          root,
          type,
          pause ? [body.attempt_id, body.require_durable] : body
        ])
      );
      const repeated = sending.get(key);
      if (repeated) {
        return repeated;
      }
      const save =
        settingsDeadline(type, body) ||
        /^(update-|edit-|add-comment|label-|dep-)/.test(type);
      const status = showAction(
        control,
        save ? '저장 중' : '요청 중',
        currentRoot
      );
      let checked = false;
      let settled = false;
      let timer = 0;
      let pausing = false;
      const check = {
        root,
        /** @param {any} queue
         * @param {boolean} [patch] */
        resolve(queue, patch = false) {
          if (pause) {
            const attempt = queue?.attempts?.[body.attempt_id];
            if (attempt?.status === 'paused') {
              release();
              settled = true;
              status.complete(checked && !pausing ? '반영 확인' : '');
              return;
            }
            if (
              attempt?.status === 'failed' ||
              (attempt?.control?.kind === 'pause' &&
                attempt.control.phase === 'failed')
            ) {
              release();
              settled = true;
              status.show('일시정지 실패', false);
              return;
            }
          }
          // A patch can prove a pause, but cannot replace a requested full readback.
          if (!checked || patch || (pausing && queue)) {
            return;
          }
          release();
          if (confirmed(type, body, queue)) {
            status.complete('반영 확인');
          } else {
            status.show(UNCONFIRMED, false);
          }
        }
      };
      function release() {
        window.clearTimeout(timer);
        checks.delete(check);
        if (sending.get(key) === pending) {
          sending.delete(key);
        }
      }
      /** @param {boolean} [reconnecting] */
      function verify(reconnecting = false) {
        if (checked || settled) {
          return;
        }
        checked = true;
        window.clearTimeout(timer);
        if (!pause && sending.get(key) === pending) {
          sending.delete(key);
        }
        checks.add(check);
        if (!pausing) {
          status.show('결과 확인 중', false, true);
        }
        if (!type.startsWith('worker-') || (!reconnecting && !refresh(root))) {
          check.resolve(null);
        } else {
          timer = window.setTimeout(() => check.resolve(null), 30000);
        }
      }
      /** @type {Promise<any>} */
      let pending;
      try {
        pending = send(type, payload);
      } catch (error) {
        status.show('전송하지 못했습니다 · 연결을 확인하세요', false);
        throw error;
      }
      sending.set(key, pending);
      // A terminal queue update can arrive before the command reply.
      if (pause) {
        checks.add(check);
      }
      if (!settingsDeadline(type, body)) {
        timer = window.setTimeout(() => verify(), 30000);
      }
      void pending.then(
        (result) => {
          if (settled) {
            return;
          }
          const outcome = pause && pauseOutcome(result);
          if (outcome === 'pending') {
            if (!checked) {
              pausing = true;
              status.show('일시정지 중…', true);
            }
            return;
          }
          release();
          settled = true;
          const force = forceResultOf(type, body, result);
          if (force) {
            settleForce(status, force, {
              root,
              root_dir: body.root_dir,
              revision: result.queue?.revision,
              pr_url: body.pr_url,
              send
            });
          } else if (
            type === 'worker-merge-shelve' &&
            result?.reason === 'target_changed'
          ) {
            status.show(SHELF_TARGET_CHANGED_SENTENCE, false);
          } else if (outcome === 'failed') {
            status.show('일시정지 실패', false);
          } else if (
            outcome === 'unconfirmed' ||
            result?.code === 'unconfirmed' ||
            result?.status === 'unconfirmed'
          ) {
            status.show(UNCONFIRMED, false);
          } else if (
            result?.error ||
            result?.ok === false ||
            result?.applied === false ||
            result?.paused === false ||
            result?.resumed === false ||
            result?.withdrawn === false ||
            result?.settled === false ||
            result?.retried === false ||
            result?.sent === false ||
            (result?.launched === false &&
              !body.precheck &&
              result?.session !== 'already_running') ||
            result?.conflict ||
            result?.queue_applied === false ||
            (result?.reason && Object.values(result).includes(false))
          ) {
            status.show(
              result.conflict
                ? CHANGED
                : `처리하지 못했습니다 · ${
                    typeof result.reason === 'string' && result.reason
                      ? result.reason
                      : '최신 상태를 확인하세요'
                  }`,
              false
            );
          } else {
            status.complete(save && result != null ? '저장됨' : '');
          }
        },
        (error) => {
          if (settled) {
            return;
          }
          if (
            error?.code === 'timeout' ||
            error?.message === 'ws disconnected'
          ) {
            verify(error?.message === 'ws disconnected');
            return;
          }
          release();
          settled = true;
          status.show(sendFailure(error), false);
        }
      );
      return pending;
    };
  }
  return {
    wrap,
    /** @param {string} root
     * @param {any} queue
     * @param {boolean} [patch] */
    snapshot(root, queue, patch = false) {
      if (typeof queue?.revision === 'number') {
        revisions.set(root, queue.revision);
        for (const row of waiting) {
          if (
            row.root === root &&
            queue.revision >= row.revision &&
            !queue.force_waiting?.includes(row.request_id)
          ) {
            waiting.delete(row);
            row.status.complete('');
          }
        }
      }
      for (const check of checks) {
        if (root === check.root) {
          check.resolve(queue, patch);
        }
      }
    }
  };
}
