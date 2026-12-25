/**
 * What an action chosen in an issue thread starts (UI-n22x): the very work the
 * issue's card starts for a click. `halt-actions-reply.js` takes the click and
 * keeps its receipt; this module only reaches the parts that do the work.
 *
 * @import { HaltGate } from './halt-actions-gate.js'
 * @import { Halt } from './halt-actions.js'
 * @import { Attempt, Queue } from './queue-store.js'
 */
import { latestImplementationAttempts } from '../../app/utils/active-attempts.js';

/**
 * What the original conversation of a stopped attempt opens on, for the click
 * on its card and for the one in its issue thread.
 *
 * @param {string} workspace
 * @param {string} bead_id
 * @param {any} attempt - The last implementation attempt.
 */
export function stoppedConversation(workspace, bead_id, attempt) {
  const { recovery } =
    (attempt?.status === 'waiting' ? attempt.cause_detail : null) ?? {};
  return {
    workspace,
    bead_id,
    attempt_id: attempt?.attempt_id ?? '',
    repo:
      typeof attempt?.repo === 'string' && attempt.repo.length > 0
        ? attempt.repo
        : workspace,
    awaiting_user: attempt?.cause_detail?.awaiting_user ?? null,
    ...(recovery ? { recovery } : {})
  };
}

/**
 * How the opening of a window ended. `uncertain` says that nobody can tell.
 *
 * @typedef {{ session: 'launched'|'already_running'|'not_launched', reason: string|null, uncertain?: boolean }} HaltWindow
 */

/**
 * @typedef {Object} HaltPorts
 * @property {() => Queue} queue
 * @property {import('./force/handler.js').ForceHandler['press']} press
 * @property {(request_id: string) => import('./forced-operations.js').ForcedRun|null} forcedRun -
 * The run a request started, however long ago.
 * @property {(about: { bead_id: string, halt: Halt }, asked: { check: () => Promise<void>, confirm: () => void }) => Promise<HaltWindow>} open -
 * Open the window that looks into the halt. `check` is called once nobody else
 * acts on the issue, `confirm` right before anything is written for the window.
 * Both throw when that halt is over.
 * @property {(bead_id: string, request_id: string) => void} opened - Put the
 * click that opened a window on the issue's history.
 */

/**
 * @param {{
 *   workspace: string,
 *   repo: string,
 *   runtime: Pick<import('./runtime.js').WorkerRuntime, 'queueStore'|'directionInquiry'|'failureConversation'>,
 *   gate: HaltGate,
 *   press: HaltPorts['press'],
 *   coordinator: () => { forcedRun?: HaltPorts['forcedRun'] }|null|undefined,
 *   notifyChanged: (workspace: string) => void
 * }} deps
 * @returns {HaltPorts}
 */
export function createHaltPorts(deps) {
  const { workspace, repo, runtime, gate, press, coordinator, notifyChanged } =
    deps;
  const queue = () => runtime.queueStore.snapshot(workspace);

  return {
    queue,
    press,
    forcedRun: (request_id) => coordinator()?.forcedRun?.(request_id) ?? null,
    open({ bead_id, halt }, { check, confirm }) {
      const stopped = halt.operation_id;
      const subjects =
        (stopped && queue().repo_operations[stopped]?.subjects) || [];
      return gate.alone(
        new Set([bead_id, ...subjects.map((subject) => subject.bead_id)]),
        async () => {
          await check();
          if (halt.kind !== 'stopped') {
            return runtime.failureConversation.launchForPerson({
              workspace,
              repo,
              bead_id,
              confirm
            });
          }
          /** @type {Attempt|undefined} */
          const attempt = latestImplementationAttempts(queue().attempts).get(
            bead_id
          );
          return runtime.directionInquiry.launchForClick({
            ...stoppedConversation(workspace, bead_id, attempt),
            placement: 'inquiry',
            confirm
          });
        }
      );
    },
    opened(bead_id, request_id) {
      runtime.queueStore.recordTimelineEvent(workspace, {
        bead_id,
        kind: 'user_action',
        seq: `resolve_in_session:${request_id}`,
        summary: '[세션에서 이어가기] 클릭 · Discord에서 눌렀습니다'
      });
      // The cards show the window, and its notice ends with it.
      notifyChanged(workspace);
    }
  };
}
