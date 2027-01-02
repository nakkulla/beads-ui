/** @import {SessionHandoff, Queue} from '../worker/queue-store.js' */
import { randomUUID } from 'node:crypto';
import {
  sessionOwnerRefusal,
  sessionOwnershipMaterial
} from '../../app/utils/active-attempts.js';
import { isWorkerIneligible } from '../../app/utils/worker-eligibility.js';
import { beadDeferLockKey } from '../worker/bead-defer.js';
import {
  TERMINAL_ATTEMPT_STATUSES,
  activeDirectWait,
  handoffSeat
} from '../worker/queue-store.js';
import { judgeQuickFixHandoff } from '../worker/quick-fix-handoff.js';
import { hasExternalWaitKey } from '../worker/runnable-cache.js';
import {
  isSafeSessionId,
  parseSessionRef,
  resolveSessionFile,
  sessionRefViews
} from '../worker/session-ref.js';
import { callPrerequisiteHub } from './direct-session.js';
import { sessionExcludedBeadIds } from './lane-membership.js';
import { inspectHumanSession } from './worker-handlers.session-finish.js';

/**
 * @typedef {import('./worker-handlers.session-finish.js').SessionFinishDeps & {
 *   store:ReturnType<typeof import('../worker/queue-store.js').createQueueStore>,
 *   locks:Pick<ReturnType<typeof import('../worker/locks.js').createLockManager>,'acquire'>,
 *   blocked:()=>boolean,
 *   liveness:(id:string)=>Promise<string>,
 *   shared:(id:string)=>Promise<boolean>,
 *   resolveBase:()=>Promise<{repo:string,base:string}>,
 *   worktree:(input:import('../worker/worktree.js').SessionWorktreeInput)=>Promise<import('../worker/worktree.js').SessionWorktreePlan>,
 *   setReceipt:(receipt:string)=>Promise<void>,
 *   open:()=>Promise<void>,
 *   place:(input:{bead_id:string,handoff:string,expected_revision:number})=>Promise<{applied:boolean,reason?:string,admission_reason?:string}>
 * }} HandoffDeps
 */

/**
 * @param {HandoffDeps} deps
 */
export function createSessionHandoff(deps) {
  const { store, in_flight = new Set() } = deps;
  /** @param {{root_dir:string,bead_id:string}} request */
  return async function handoff({ root_dir, bead_id }) {
    /** @param {string} reason */
    const refuse = (reason) => ({ bead_id, applied: false, reason });
    const read = () => deps.readBead(root_dir, bead_id);
    const snapshot = () => store.snapshot(root_dir, { strict: true });
    const key = beadDeferLockKey(root_dir, bead_id);
    if (in_flight.has(key)) {
      return refuse('in_flight');
    }
    in_flight.add(key);
    /** @type {string|undefined} */
    let held;
    /** @type {(()=>void)|undefined} */
    let release;
    /** @type {(()=>Promise<boolean>)|undefined} */
    let thaw;
    try {
      const first = await read();
      const entry = parseSessionRef(first?.metadata?.session_ref).at(-1);
      if (
        !entry ||
        entry.provider !== 'claude' ||
        !isSafeSessionId(entry.session_id) ||
        entry.session_id.startsWith('-') ||
        (deps.locate ?? resolveSessionFile)(entry).locality !== 'local'
      ) {
        return refuse('not_session_tile');
      }
      const { session_id, provider } = entry;
      if (in_flight.has(session_id)) {
        return refuse('in_flight');
      }
      in_flight.add(session_id);
      held = session_id;
      release = await deps.locks.acquire(key);
      let bead = await read();
      const route = bead?.metadata?.route;
      const session_ref = bead?.metadata?.session_ref;
      if (!store.directPrerequisitesAvailable(root_dir)) {
        return refuse('session_unverified');
      }
      const queue = snapshot();
      const saved = queue.session_handoffs[bead_id];
      const wait = activeDirectWait(queue, bead_id);
      if (wait && ['reserved', 'unknown', 'delivered'].includes(wait.state)) {
        return refuse('session_unverified');
      }
      const retry_freeze =
        wait?.frozen &&
        wait.handoff_freeze &&
        wait.handoff_freeze === wait.freezes.at(-1) &&
        !saved?.steps.includes('placed');
      if (
        wait &&
        (wait.original_session_id !== session_id ||
          wait.agent !== provider ||
          (wait.frozen && !retry_freeze) ||
          wait.state === 'claiming' ||
          Object.hasOwn(bead?.metadata || {}, 'awaiting_user'))
      ) {
        return refuse('handoff_changed');
      }
      const seat = handoffSeat(queue, bead_id);
      const linked = saved && seat?.handoff === bead_id;
      if (
        !bead ||
        typeof session_ref !== 'string' ||
        session_ref !== first?.metadata?.session_ref ||
        (saved &&
          (saved.session_id !== session_id ||
            saved.session_ref !== session_ref ||
            route !== saved.route)) ||
        (route !== 'quick_fix' && route !== 'spec_backed') ||
        hasExternalWaitKey(bead) ||
        (bead.status !== 'in_progress' &&
          !((saved || wait) && bead.status === 'open')) ||
        (saved?.steps.includes('open') && bead.status !== 'open')
      ) {
        return refuse('not_session_tile');
      }
      if (wait?.reservation_id) {
        const status = await callPrerequisiteHub(
          deps.runHub,
          'status',
          root_dir,
          wait
        );
        if (
          status?.ok !== true ||
          !['completed', 'in_progress', 'refused'].includes(status.outcome) ||
          !['registered', 'waiting', 'ready', 'blocked', 'frozen'].includes(
            status.state
          ) ||
          !['restore', 'open', 'send'].every(
            (key) => status.attempts?.[key] === 0
          )
        ) {
          return refuse('session_unverified');
        }
      }
      const freeze_id = wait?.handoff_freeze ?? randomUUID();
      /**
       * A retry uses the same freeze key. Only that operation can thaw it.
       *
       * @param {'cancel'|'freeze'|'thaw'} mode
       */
      async function changeWait(mode) {
        const row = snapshot().direct_prerequisites[bead_id];
        if (!wait || !row || row.round !== wait.round) {
          return false;
        }
        if (
          mode !== 'cancel' &&
          (!row.frozen ||
            row.handoff_freeze !== freeze_id ||
            row.freezes.at(-1) !== freeze_id)
        ) {
          return false;
        }
        const reply = await callPrerequisiteHub(
          deps.runHub,
          'cancel',
          root_dir,
          row,
          { mode, request_id: freeze_id }
        );
        if (reply?.outcome !== 'completed') {
          return false;
        }
        if (mode === 'freeze') {
          return reply.state === 'frozen';
        }
        if (mode === 'cancel') {
          return (
            row.state === 'cancelled' &&
            ['cancelled', 'claimed'].includes(reply.state) &&
            store.updateDirectPrerequisite(root_dir, row, {
              hub_cancel_pending: false
            }).ok
          );
        }
        return (
          typeof reply.state === 'string' &&
          !['frozen', 'cancelled', 'claimed'].includes(reply.state) &&
          store.updateDirectPrerequisite(root_dir, row, {
            frozen: false,
            slot: wait.slot
          }).ok
        );
      }
      if (retry_freeze) {
        // A previous click may have stopped between the local and hub writes.
        // Reuse its key even when this retry fails before its own freeze.
        thaw = async () => (await changeWait('freeze')) && changeWait('thaw');
      }
      const attempts = queue.attempts;
      const material = sessionOwnershipMaterial({
        attempts,
        interactive_sessions: queue.interactive_sessions,
        session_rows: [{ bead_id, status: bead.status, session_refs: [entry] }]
      });
      if (
        (seat && !linked && !wait) ||
        Object.values(attempts).some(
          (a) =>
            a.bead_id === bead_id &&
            !TERMINAL_ATTEMPT_STATUSES.has(String(a.status))
        ) ||
        sessionOwnerRefusal(attempts, bead_id, material[bead_id], false) ||
        (!linked &&
          sessionExcludedBeadIds(
            deps.snapshot(root_dir),
            wait ? bead_id : undefined
          ).has(bead_id))
      ) {
        return refuse('prior_attempt_present');
      }
      if (isWorkerIneligible(bead.labels)) {
        return refuse('worker_ineligible');
      }
      if (deps.blocked()) {
        return refuse('human_wait');
      }
      const [inspected, live] = await Promise.all([
        inspectHumanSession(deps, root_dir, bead_id, session_id, saved).catch(
          () => ({ body: undefined, reason: 'session_unverified' })
        ),
        deps.liveness(session_id).catch(() => 'unverified')
      ]);
      const { body, reason } = inspected;
      const matches =
        body?.agent === 'claude' && body.session_id === session_id;
      if (
        live === 'alive' ||
        (matches &&
          (body.pane_id ||
            ['observe_only', 'steerable'].includes(body.control) ||
            [
              'running',
              'idle',
              'question',
              'plan',
              'permission',
              'trust'
            ].includes(body.state)))
      ) {
        if (saved) {
          const current = snapshot();
          if (
            current.session_handoffs[bead_id]?.created_at === saved.created_at
          ) {
            store.saveSessionHandoff(root_dir, bead_id, null, current.revision);
          }
        }
        return refuse('session_open');
      }
      if (
        !matches ||
        !body ||
        live !== 'dead' ||
        body.state !== 'ended' ||
        !['resumable', 'ended'].includes(body.control)
      ) {
        thaw = undefined;
        return refuse(reason || 'session_unverified');
      }
      const base = await deps.resolveBase();
      const tree = {
        ...base,
        bead_id,
        route,
        session_id,
        shared: route === 'quick_fix' && (await deps.shared(session_id))
      };
      const plan = await deps.worktree({ ...tree, plan: saved?.worktree_plan });
      if (linked) {
        return { bead_id, applied: true, reason: null };
      }
      let revision = queue.revision;
      /** @type {SessionHandoff} */
      const record = saved
        ? structuredClone(saved)
        : {
            provider,
            session_id,
            session_ref,
            route,
            steps: [],
            created_at: Date.now(),
            cwd: body.cwd,
            title: bead.title,
            labels: bead.labels,
            worktree_plan: plan
          };
      /** @param {string} [step] */
      function save(step) {
        if (step) {
          record.steps.push(step);
        }
        const result = store.saveSessionHandoff(
          root_dir,
          bead_id,
          record,
          revision
        );
        if (!result.ok) {
          throw new Error('handoff_changed');
        }
        revision = result.queue.revision;
      }
      /** @param {string} status */
      async function confirm(status) {
        const current = await read();
        if (
          !current ||
          current.status !== status ||
          current.metadata?.route !== route ||
          current.metadata?.session_ref !== session_ref ||
          isWorkerIneligible(current.labels) ||
          hasExternalWaitKey(current) ||
          deps.blocked() ||
          snapshot().revision !== revision
        ) {
          throw new Error('handoff_changed');
        }
        return current;
      }
      bead = await confirm(String(bead.status));
      if (wait) {
        if (route === 'quick_fix') {
          const judgment = judgeQuickFixHandoff(bead);
          if (
            !judgment?.digest ||
            (judgment.state !== 'reviewed' && judgment.missing.length)
          ) {
            return refuse('handoff_unreviewed');
          }
        }
        if (!retry_freeze) {
          const result = store.updateDirectPrerequisite(root_dir, wait, {
            frozen: true,
            slot: false,
            handoff_freeze: freeze_id,
            freezes: [...wait.freezes, freeze_id]
          });
          if (!result.ok) {
            return refuse('handoff_changed');
          }
          revision = result.queue.revision;
        }
        if (!(await changeWait('freeze'))) {
          thaw = undefined;
          return refuse('session_unverified');
        }
        thaw = () => changeWait('thaw');
        bead = await confirm(String(bead.status));
      }
      if (!saved) {
        save();
      }
      if (route === 'quick_fix') {
        const judgment = judgeQuickFixHandoff(bead);
        if (
          !judgment?.digest ||
          (judgment.state !== 'reviewed' && judgment.missing.length)
        ) {
          return refuse(
            `handoff_unreviewed:${judgment?.missing.join(',') || 'unknown'}`
          );
        }
        if (judgment.state !== 'reviewed') {
          await deps.setReceipt(`worker@${judgment.digest}`);
          bead = await confirm(String(bead.status));
          if (judgeQuickFixHandoff(bead)?.state !== 'reviewed') {
            return refuse('handoff_readback_unreviewed');
          }
        }
        if (!record.steps.includes('receipt')) {
          save('receipt');
        }
      }
      if (!record.steps.includes('worktree')) {
        if (bead.status !== 'in_progress' && !wait) {
          return refuse('handoff_changed');
        }
        record.worktree_plan = await deps.worktree({
          ...tree,
          plan,
          apply: true
        });
        save('worktree');
      }
      if (!record.steps.includes('open')) {
        if (bead.status !== 'open') {
          await confirm('in_progress');
          await deps.open();
          await confirm('open');
        }
        save('open');
      }
      const result = await deps.place({
        bead_id,
        handoff: bead_id,
        expected_revision: revision
      });
      if (wait && result.applied) {
        thaw = undefined;
        await changeWait('cancel');
      }
      return result.applied
        ? { bead_id, applied: true, reason: null }
        : refuse(
            result.admission_reason || result.reason || 'placement_failed'
          );
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      // A lost write or placement reply may have taken effect. Retain its
      // freeze and step journal until the next click can read them back.
      if (
        ![
          'handoff_changed',
          'worktree_target_occupied',
          'worktree_owner_ambiguous',
          'worktree_identity_changed'
        ].includes(code)
      ) {
        thaw = undefined;
      }
      return refuse(
        /^(worktree_[a-z_]+|handoff_changed|session_unverified|base_unresolved)$/.test(
          code
        )
          ? code
          : 'handoff_failed'
      );
    } finally {
      if (thaw) {
        await thaw().catch(() => false);
      }
      release?.();
      if (held) {
        in_flight.delete(held);
      }
      in_flight.delete(key);
    }
  };
}

/**
 * Project only unfinished transfers. A lost open write response leaves the
 * durable worktree step and the original session reference as the evidence.
 *
 * @param {Queue} queue
 * @param {Map<string,Record<string,any>>|undefined} issues
 * @param {(id:string)=>void} drop
 */
export function pendingSessionRows(queue, issues, drop) {
  /** @type {Record<string,any>[]} */
  const rows = [];
  for (const [bead_id, record] of Object.entries(
    queue.session_handoffs || {}
  )) {
    const observed = issues?.get(bead_id);
    // A snapshot from before the click can still show a former owner.
    const issue =
      observed &&
      Number(observed.updated_at) > 0 &&
      Number(observed.updated_at) < record.created_at
        ? undefined
        : observed;
    const current = parseSessionRef(issue?.metadata?.session_ref).at(-1);
    if (
      issue?.status === 'closed' ||
      (issue?.status === 'in_progress' &&
        current &&
        (current.provider !== record.provider ||
          current.session_id !== record.session_id)) ||
      Object.values(queue.attempts).some(
        (a) =>
          a.bead_id === bead_id &&
          !TERMINAL_ATTEMPT_STATUSES.has(String(a.status))
      )
    ) {
      drop(bead_id);
      continue;
    }
    if (!record.steps.includes('placed')) {
      rows.push({
        bead_id,
        route: record.route,
        title: issue?.title || record.title,
        labels: issue?.labels ?? record.labels ?? [],
        status:
          record.steps.includes('open') || issue?.status === 'open'
            ? 'open'
            : 'in_progress',
        session_refs: sessionRefViews({ session_ref: record.session_ref }),
        handoff_pending: true
      });
    }
  }
  return rows;
}

/**
 * @param {Record<string,any>[]} rows
 * @param {Record<string,any>[]} pending
 */
export function mergeSessionRows(rows, pending) {
  const by_id = new Map(rows.map((row) => [row.bead_id, row]));
  for (const row of pending) {
    by_id.set(row.bead_id, { ...by_id.get(row.bead_id), ...row });
  }
  return [...by_id.values()];
}
