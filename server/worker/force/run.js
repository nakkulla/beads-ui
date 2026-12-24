/**
 * The steps of one forced request (worker-force-api spec §1, §8).
 *
 * Every step is written to the request's record as it ends. A request sent
 * again after a restart runs the same operation from the top, and `step`
 * answers the ones already done from the record, so only what is left runs.
 *
 * @import { ForceFollow, ForceRequestRecord, ForceStep, ForceWaiting } from './records.js'
 */

/**
 * A step that really failed. The request ends `failed` naming the step; what
 * was done before it stays done.
 */
export class ForceFailure extends Error {
  /**
   * @param {string} reason
   */
  constructor(reason) {
    super(reason);
    this.name = 'ForceFailure';
    this.reason = reason;
  }
}

/**
 * Why something failed. The Worker's own errors are named by a token, which
 * says more than the fact that something threw.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function failureReason(error) {
  if (error instanceof ForceFailure) {
    return error.reason;
  }
  const message = error instanceof Error ? error.message : '';
  return /^[a-z][a-z0-9_:]{2,120}$/.test(message) ? message : 'internal_error';
}

/**
 * The request has to stand behind a script that is running now.
 */
export class ForceQueued extends Error {
  /**
   * @param {ForceWaiting} waiting_for
   */
  constructor(waiting_for) {
    super(`waiting for ${waiting_for.operation_id}`);
    this.name = 'ForceQueued';
    this.waiting_for = waiting_for;
  }
}

/**
 * What work that may take minutes answered in time, or null while it goes on.
 * It is never cut off; an error it ends with later is its owner's to report.
 *
 * @template T
 * @param {Promise<T>|T} work
 * @param {number} timeout_ms
 * @returns {Promise<T|null>}
 */
export async function within(work, timeout_ms) {
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  const running = Promise.resolve(work);
  running.catch(() => {});
  try {
    return await Promise.race([
      running,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeout_ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What a step's work may say about itself. Nothing means a plain `ok`.
 *
 * @typedef {{ result?: 'ok'|'skipped'|'unconfirmed', reason?: string, data?: Record<string, unknown> }|void|undefined} StepAnswer
 */

/**
 * When a step the record already holds is worked on again.
 *
 * @typedef {Object} StepOptions
 * @property {boolean} [repeats] - The caller found this very thing standing
 * again, so what an earlier pass did does not answer it. It gets a line of its
 * own.
 * @property {(prior: ForceStep) => boolean} [stands] - Whether the recorded
 * answer still holds. One that does not is replaced.
 * @property {boolean} [reopens] - The step puts back the Bead the request
 * closed. Its result, either way, takes the closing mark away.
 */

/**
 * @typedef {Object} ForceRun
 * @property {ForceRequestRecord} record - The request as it was opened or
 * found.
 * @property {<T extends Record<string, unknown>>(name: string, work: () => Promise<StepAnswer>|StepAnswer, options?: StepOptions) => Promise<{ result: ForceStep['result'], data: T }>} step -
 * A step may take others inside its work.
 * @property {(error: unknown) => string|null} failedAt - The step an error
 * came out of, the innermost one when it passed through several.
 * @property {(line: string) => void} note - A line the response and the
 * history repeat.
 * @property {() => string[]} notes
 * @property {(check: string) => void} skip - A check this request turned out to
 * skip, beside the ones its exit always does.
 * @property {() => string[]} skippedChecks
 * @property {(value: ForceFollow) => void} follow - What a `started` request
 * still has to learn after it answered.
 * @property {() => ForceFollow|null} followed
 */

/**
 * The name the line of a step gets when the same step was already taken: every
 * pass has a line of its own.
 *
 * @param {string} base_name
 * @param {(name: string) => boolean} taken
 */
export function freeStepName(base_name, taken) {
  let name = base_name;
  for (let pass = 2; taken(name); pass += 1) {
    name = `${base_name} (${pass})`;
  }
  return name;
}

/**
 * @param {{ record: ForceRequestRecord, persist: (step: ForceStep, options: { reopens: boolean }) => void }} deps
 * @returns {ForceRun}
 */
export function createForceRun(deps) {
  const { record } = deps;
  /** @type {Map<string, ForceStep>} */
  const done = new Map(
    record.steps
      .filter((item) => item.result !== 'failed')
      .map((item) => [item.step, item])
  );
  /** @type {string[]} */
  const notes = [...(record.notes ?? [])];
  const skipped_checks = new Set(record.skipped_checks);
  /** @type {ForceFollow|null} */
  let follow = null;
  /** @type {Map<unknown, string>} */
  const failed_at = new Map();

  return {
    record,
    failedAt: (error) => failed_at.get(error) ?? null,
    note(line) {
      if (!notes.includes(line)) {
        notes.push(line);
      }
    },
    notes: () => notes,
    skip(check) {
      skipped_checks.add(check);
    },
    skippedChecks: () => [...skipped_checks],
    follow(value) {
      follow = value;
    },
    followed: () => follow,
    async step(
      base_name,
      work,
      { repeats = false, stands, reopens = false } = {}
    ) {
      const name = repeats
        ? freeStepName(base_name, (taken) => done.has(taken))
        : base_name;
      const prior = done.get(name);
      if (prior && (stands?.(prior) ?? true)) {
        return {
          result: prior.result,
          data: /** @type {any} */ (prior.data ?? {})
        };
      }
      /** @type {StepAnswer} */
      let answer;
      try {
        answer = await work();
      } catch (error) {
        if (!(error instanceof ForceQueued) && !failed_at.has(error)) {
          failed_at.set(error, name);
          deps.persist(
            { step: name, result: 'failed', reason: failureReason(error) },
            { reopens }
          );
        }
        throw error;
      }
      /** @type {ForceStep} */
      const step = {
        step: name,
        result: answer?.result ?? 'ok',
        ...(answer?.reason ? { reason: answer.reason } : {}),
        ...(answer?.data ? { data: answer.data } : {})
      };
      deps.persist(step, { reopens });
      done.set(name, step);
      return {
        result: step.result,
        data: /** @type {any} */ (step.data ?? {})
      };
    }
  };
}
