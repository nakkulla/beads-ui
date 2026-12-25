/**
 * The answer a person gave to a notice in its issue thread (UI-n22x).
 *
 * The hub has already confirmed who answered which post, and the delivery has
 * compared that with the hub's own reservation. What is left is to start the
 * chosen action once and to say what became of it.
 *
 * The receipt is saved before anything starts, and saving it is what makes the
 * click the only one. It is marked right before the start, in the same turn in
 * which the halt was confirmed. So after a restart no mark means that nothing
 * started, and a mark alone means that nobody knows. A later look only reads:
 * it goes by what the started work itself left on record, and never starts or
 * continues anything.
 *
 * @import { ForceNotice, ForceRequestRecord } from './force/records.js'
 * @import { HaltGuard } from './force/handler.js'
 * @import { Halt, HaltAction, HaltOutcome } from './halt-actions.js'
 * @import { HaltPorts, HaltWindow } from './halt-actions-run.js'
 */
import { createHash } from 'node:crypto';
import { debug } from '../logging.js';
import { ForceFailure, within } from './force/run.js';
import {
  AFTER_RETRY,
  HALT_LABELS,
  NO_SESSION,
  haltConversation,
  haltRetry
} from './halt-actions.js';
import { publicLine, reasonText } from './notify.js';
import { privateRecord, savePrivate } from './verification-queue.js';

const log = debug('worker:halt-reply');

/** The hub gives the whole answer two seconds and asks again after that. */
const ANSWER_WAIT_MS = 500;
const REASON_MAX = 200;

/**
 * What the click of a receipt was. `tried_at` is when the halt was confirmed
 * for the start.
 *
 * @typedef {{ key: string, action: HaltAction['id'], request_id: string, at: number, tried_at?: number }} HaltClick
 */

/**
 * `reason` is one public line for the person. `outcome` says how the halt had
 * ended before this click could do anything.
 *
 * @typedef {{ accepted: boolean, reason?: string, outcome?: HaltOutcome }} HaltAnswer
 */

/** @typedef {{ event_id: string, reply_id: string, binding: string, click: HaltClick } & Partial<HaltAnswer>} HaltReceipt */

/** @type {Readonly<Record<HaltOutcome, string>>} */
const ENDED = Object.freeze({
  retried: '이미 다시 실행했습니다.',
  session: '이미 작업 창에서 이어가고 있습니다.',
  replaced: '그 뒤에 다시 멈췄습니다. 새 글을 확인해 주세요.',
  settled: '이미 처리됐습니다.'
});

const NOT_POSSIBLE = '지금은 할 수 없는 조치입니다.';
const UNREADABLE = '지금 상태를 읽지 못해 실행하지 않았습니다.';
const CUT_OFF = '시작하기 전에 중단돼 실행하지 않았습니다.';

/**
 * What a request or a window that never started ran into, by the codes that say
 * nothing to a reader of the issue thread.
 *
 * @type {Readonly<Record<string, string>>}
 */
const NOT_STARTED = Object.freeze({
  no_terminal_failure: '지금은 조사할 실패가 없습니다.',
  halt_changed: '누르는 사이에 상태가 바뀌었습니다.',
  superseded: '이슈 화면에서 새로 누른 조작이 이 재시도를 대신했습니다.',
  action_in_flight: '다른 조작이 아직 끝나지 않았습니다.',
  worker_not_attached: 'Worker가 아직 준비되지 않았습니다.',
  reservation_failed: '작업 창을 준비하지 못했습니다.',
  repo_operation_cancelled: '시작하기 전에 취소됐습니다.'
});

/**
 * @param {unknown} code
 * @returns {string}
 */
function notStarted(code) {
  const said = [NOT_STARTED, NO_SESSION].find((lines) =>
    Object.hasOwn(lines, String(code))
  );
  return said?.[String(code)] ?? reasonText(code) ?? NOT_POSSIBLE;
}

/**
 * @param {string} reason
 * @param {HaltOutcome} [outcome]
 * @returns {HaltAnswer}
 */
export function refusedAnswer(reason, outcome) {
  const letters = [...(publicLine(reason) ?? NOT_POSSIBLE)];
  return {
    accepted: false,
    reason:
      letters.length > REASON_MAX
        ? letters.slice(0, REASON_MAX - 1).join('') + '…'
        : letters.join(''),
    ...(outcome ? { outcome } : {})
  };
}

/**
 * Whether an answer has the shape of a button of a notice: no window behind it,
 * and an action under the name it is offered by. A hub that names no action is
 * one that sends on whatever a person typed.
 *
 * @param {any} data
 */
export function isHaltAnswer(data) {
  return (
    String(data.window_id).startsWith('worker:') &&
    (data.session_id ?? null) === null &&
    (data.generation ?? null) === null &&
    data.question_state === 'open' &&
    Object.hasOwn(HALT_LABELS, String(data.action)) &&
    HALT_LABELS[/** @type {HaltAction['id']} */ (data.action)] === data.text
  );
}

/**
 * The id the click's request has wherever it is written: the same for the same
 * event and click, however often they are sent.
 *
 * @param {Pick<ForceNotice, 'event_id'|'reply_id'>} name
 */
export function haltRequestId({ event_id, reply_id }) {
  return (
    'discord-' +
    createHash('sha256')
      .update(JSON.stringify([event_id, reply_id]))
      .digest('hex')
      .slice(0, 40)
  );
}

/**
 * @param {{
 *   owner: Pick<ReturnType<typeof import('./notice-owner.js').createNoticeOwner>, 'judge'|'refusalOf'>,
 *   ports: HaltPorts,
 *   fileOf: (name: { event_id: string, reply_id: string }) => string,
 *   now?: () => number,
 *   answer_wait_ms?: number
 * }} deps - `fileOf` is where the receipt of one answer lies.
 */
export function createHaltReplies(deps) {
  const {
    owner,
    ports,
    fileOf,
    now = Date.now,
    answer_wait_ms = ANSWER_WAIT_MS
  } = deps;
  /** The receipts this process works on right now. @type {Set<string>} */
  const working = new Set();

  /**
   * @param {string} file
   * @returns {HaltReceipt}
   */
  const read = (file) => /** @type {HaltReceipt} */ (privateRecord(file));

  /**
   * Keep a confirmed answer. It outlives the request it was read off, and the
   * first one stands.
   *
   * @param {string} file
   * @param {HaltAnswer} answer
   * @returns {HaltReceipt}
   */
  function settle(file, answer) {
    const receipt = read(file);
    if (typeof receipt.accepted === 'boolean') {
      return receipt;
    }
    const settled = { ...receipt, ...answer };
    savePrivate(file, settled);
    return settled;
  }

  /**
   * What the click of one receipt is judged by. `said` is why it was turned
   * away the last time it was asked.
   *
   * @param {string} file
   * @returns {HaltGuard & { said: () => HaltAnswer|null }}
   */
  function guardOf(file) {
    const { click } = read(file);
    /** @type {string|null} */
    let owner_refusal = null;
    /** @type {HaltAnswer|null} */
    let said = null;

    /** @returns {HaltAnswer|null} */
    function refusal() {
      const found = owner.judge(click.key, owner_refusal, click.request_id);
      if (!found) {
        return refusedAnswer(UNREADABLE);
      }
      const { state, actions, note, next } = found.view;
      if (state === 'closed') {
        const { outcome } = found.view;
        return refusedAnswer(ENDED[outcome], outcome);
      }
      if (actions.some((action) => action.id === click.action)) {
        return null;
      }
      // How an earlier retry ended is no reason why this one cannot start.
      const { after_retry } = found.notice;
      const why = after_retry
        ? note?.replace(AFTER_RETRY[after_retry], '').trim()
        : note;
      return refusedAnswer(why || next || NOT_POSSIBLE);
    }

    function check() {
      try {
        said = refusal();
      } catch (err) {
        log('halt unreadable for %s: %o', click.key, err);
        said = refusedAnswer(UNREADABLE);
      }
      if (said) {
        throw new ForceFailure('halt_changed');
      }
    }

    return {
      said: () => said,
      async read() {
        owner_refusal = await owner.refusalOf(click.key);
      },
      check,
      begin() {
        check();
        const receipt = read(file);
        savePrivate(file, {
          ...receipt,
          click: { ...receipt.click, tried_at: now() }
        });
      },
      end(failed) {
        try {
          const answer = failed && said ? said : ofRetry(read(file).click);
          if (answer) {
            settle(file, answer);
          }
        } catch (err) {
          log('halt answer not saved for %s: %o', click.key, err);
        }
      }
    };
  }

  /**
   * Whether the cleanup a request asked for ran and stopped again. It left no
   * run behind that names the request, only another stop.
   *
   * @param {HaltClick} click
   * @param {ForceRequestRecord} request
   */
  function stoppedAgain({ key, tried_at }, { failure, bead_id }) {
    const at = owner.judge(key)?.notice.halt?.at;
    return (
      !!tried_at &&
      !!failure?.step.startsWith('run:cleanup ') &&
      ports.queue().cleanup_failed[bead_id ?? '']?.at !== at
    );
  }

  /**
   * What became of a retry, by the runs and the request that carry its id. Null
   * while it waits for its turn or nobody can say.
   *
   * @param {HaltClick} click
   * @returns {HaltAnswer|null}
   */
  function ofRetry(click) {
    const { repo_operations, force_requests } = ports.queue();
    const run = ports.forcedRun(click.request_id);
    if (run?.ok) {
      const operation = repo_operations[run.operation_id];
      if (run.state === 'waiting') {
        return null;
      }
      return operation?.state === 'cancelled' && !operation.started_at
        ? refusedAnswer(notStarted('repo_operation_cancelled'))
        : { accepted: true };
    }
    const request = force_requests[click.request_id];
    if (request?.state === 'done') {
      return request.outcome !== 'failed' || stoppedAgain(click, request)
        ? { accepted: true }
        : refusedAnswer(notStarted(request.failure?.reason));
    }
    if (run) {
      // Its deployment was turned down or taken back before it launched.
      return refusedAnswer(notStarted(run.code));
    }
    return request?.state === 'queued' || click.tried_at
      ? null
      : refusedAnswer(CUT_OFF);
  }

  /**
   * What became of a window, by the conversation records. Null when the start
   * was tried and no window of this halt shows.
   *
   * @param {HaltClick} click
   * @returns {HaltAnswer|null}
   */
  function ofSession(click) {
    const found = owner.judge(click.key);
    const { halt, bead_id } = found?.notice ?? {};
    if (
      halt &&
      bead_id &&
      haltConversation(ports.queue(), bead_id, halt, click.at)
    ) {
      return { accepted: true };
    }
    return click.tried_at ? null : refusedAnswer(CUT_OFF);
  }

  /**
   * The answer a receipt has now. It is written down once it is known.
   *
   * @param {string} file
   * @returns {Partial<HaltAnswer>}
   */
  function status(file) {
    let receipt = read(file);
    if (typeof receipt.accepted !== 'boolean') {
      const { click } = receipt;
      const answer =
        click.action === 'retry' ? ofRetry(click) : ofSession(click);
      // What is still at work here may show that it started, and nothing else.
      if (answer?.accepted || (answer && !working.has(file))) {
        receipt = settle(file, answer);
      }
    }
    const { accepted, reason, outcome } = receipt;
    return typeof accepted === 'boolean'
      ? {
          accepted,
          ...(reason ? { reason } : {}),
          ...(outcome ? { outcome } : {})
        }
      : {};
  }

  /**
   * Start the chosen action, unless its halt is over.
   *
   * @param {string} file
   * @returns {Promise<void>}
   */
  async function act(file) {
    const { event_id, reply_id, click } = read(file);
    const { key, action, request_id } = click;
    /** @type {ReturnType<typeof owner.judge>} */
    let found;
    try {
      found = owner.judge(key);
    } catch (err) {
      log('halt unreadable for %s: %o', key, err);
      settle(file, refusedAnswer(UNREADABLE));
      return;
    }
    if (!found?.notice.halt) {
      settle(file, refusedAnswer(NOT_POSSIBLE));
      return;
    }
    const { bead_id, halt } = found.notice;
    const guard = guardOf(file);
    if (action === 'session') {
      await openWindow({ bead_id, halt, request_id }, file, guard);
      return;
    }
    await guard.read();
    try {
      guard.check();
    } catch {
      settle(file, guard.said() ?? refusedAnswer(NOT_POSSIBLE));
      return;
    }
    const answer = await ports.press(
      { request_id, ...haltRetry(found.queue, bead_id, halt) },
      { key, event_id, reply_id }
    );
    if (!answer.ok) {
      settle(file, refusedAnswer(notStarted(answer.code)));
    }
  }

  /**
   * Open the window that looks into a halt. One already open for this very halt
   * answers the click, whoever opened it; one about another failure does not
   * (ADR UI-45ce).
   *
   * @param {{ bead_id: string, halt: Halt, request_id: string }} about
   * @param {string} file
   * @param {ReturnType<typeof guardOf>} guard
   * @returns {Promise<void>}
   */
  async function openWindow({ bead_id, halt, request_id }, file, guard) {
    const isOpen = () =>
      haltConversation(ports.queue(), bead_id, halt, 0, { open: true });
    if (isOpen()) {
      settle(file, { accepted: true });
      return;
    }
    /** @type {HaltWindow|null} */
    let window = null;
    try {
      window = await ports.open(
        { bead_id, halt },
        {
          async check() {
            await guard.read();
            guard.check();
          },
          confirm: guard.begin
        }
      );
    } catch (err) {
      if (!guard.said()) {
        throw err;
      }
    }
    if (window?.session === 'launched') {
      settle(file, { accepted: true });
      ports.opened(bead_id, request_id);
    } else if (isOpen()) {
      settle(file, { accepted: true });
    } else if (guard.said() || !window?.uncertain) {
      settle(file, guard.said() ?? refusedAnswer(notStarted(window?.reason)));
    }
  }

  return {
    status,
    /**
     * Take one answer: keep its receipt, start its action, and say what is known
     * by then. One sent again finds its receipt and starts nothing.
     *
     * @param {string} file
     * @param {{ event_id: string, reply_id: string, binding: string, key: string, action: HaltAction['id'] }} input
     * @returns {Promise<Partial<HaltAnswer>>}
     */
    async take(file, { event_id, reply_id, binding, key, action }) {
      const name = { event_id, reply_id };
      /** @type {HaltReceipt} */
      const receipt = {
        ...name,
        binding,
        click: { key, action, request_id: haltRequestId(name), at: now() }
      };
      if (savePrivate(file, receipt, true)) {
        working.add(file);
        const done = act(file)
          .catch((err) => {
            log('halt action failed for %s: %o', key, err);
          })
          .finally(() => {
            working.delete(file);
          });
        await within(done, answer_wait_ms);
      }
      return status(file);
    },
    /**
     * What a forced request from an issue thread is judged by, also one that
     * waited for its turn across a restart.
     *
     * @param {ForceNotice} notice
     * @returns {HaltGuard}
     */
    guard: (notice) => guardOf(fileOf(notice))
  };
}
