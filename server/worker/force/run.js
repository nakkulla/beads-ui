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
 * What a step's work may say about itself. Nothing means a plain `ok`.
 *
 * @typedef {{ result?: 'ok'|'skipped'|'unconfirmed', reason?: string, data?: Record<string, unknown> }|void|undefined} StepAnswer
 */

/**
 * @typedef {Object} ForceRun
 * @property {ForceRequestRecord} record - The request as it was opened or
 * found.
 * @property {<T extends Record<string, unknown>>(name: string, work: () => Promise<StepAnswer>|StepAnswer) => Promise<{ result: ForceStep['result'], data: T }>} step
 * @property {(line: string) => void} note - A line the response and the
 * history repeat.
 * @property {() => string[]} notes
 * @property {(value: ForceFollow) => void} follow - What a `started` request
 * still has to learn after it answered.
 * @property {() => ForceFollow|null} followed
 */

/**
 * @param {{ record: ForceRequestRecord, persist: (step: ForceStep) => void }} deps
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
  /** @type {ForceFollow|null} */
  let follow = null;

  return {
    record,
    note(line) {
      if (!notes.includes(line)) {
        notes.push(line);
      }
    },
    notes: () => notes,
    follow(value) {
      follow = value;
    },
    followed: () => follow,
    async step(name, work) {
      const prior = done.get(name);
      if (prior) {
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
        if (!(error instanceof ForceQueued)) {
          deps.persist({
            step: name,
            result: 'failed',
            reason:
              error instanceof ForceFailure ? error.reason : 'internal_error'
          });
          if (error instanceof ForceFailure) {
            throw Object.assign(error, { step: name });
          }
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
      deps.persist(step);
      done.set(name, step);
      return {
        result: step.result,
        data: /** @type {any} */ (step.data ?? {})
      };
    }
  };
}
