import { beadDeferLockKey, prUrlOf } from './bead-defer.js';

/**
 * @import { HumanWaitInput, HumanWaitRecord, WaitOwner } from './human-wait-store.js'
 */
export const HUMAN_WAIT_KINDS = Object.freeze(
  /** @type {const} */ (['response', 'fact'])
);

export const HUMAN_WAIT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

/**
 * @param {Date} now
 * @param {string} timezone
 */
export function humanWaitLocalDate(now, timezone) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const fields = Object.fromEntries(
    parts.map(({ type, value }) => [type, value])
  );
  return `${fields.year}-${fields.month}-${fields.day}`;
}

/**
 * @param {unknown} body
 * @param {string} root
 * @param {(error: string) => void} [onInvalid]
 * @returns {HumanWaitInput|null}
 */
export function parseHumanWait(body, root, onInvalid) {
  if (!body || typeof body !== 'object') {
    return null;
  }
  const value = /** @type {Record<string, unknown>} */ (body);
  const {
    kind,
    origin_status,
    request_id,
    bead_id,
    wait_kind = 'response'
  } = value;
  if (!HUMAN_WAIT_KINDS.some((known) => known === wait_kind)) {
    onInvalid?.('invalid_wait_kind');
    return null;
  }
  if (
    (kind !== 'manual' && kind !== 'automatic') ||
    (origin_status !== 'in_progress' &&
      !(kind === 'automatic' && origin_status === 'open')) ||
    typeof request_id !== 'string' ||
    !HUMAN_WAIT_ID_RE.test(request_id) ||
    typeof bead_id !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(bead_id)
  ) {
    return null;
  }
  const worker = Object.hasOwn(value, 'attempt_id');
  const session_keys = ['session_ref', 'session_start'];
  if (
    (worker &&
      [...session_keys, 'session_pid'].some((key) =>
        Object.hasOwn(value, key)
      )) ||
    (!worker &&
      (!Number.isSafeInteger(value.session_pid) ||
        Number(value.session_pid) < 2))
  ) {
    return null;
  }
  const required = ['reason', ...(worker ? ['attempt_id'] : session_keys)];
  const automatic = ['request_evidence', 'wait_target', 'resume_verification'];
  if (kind === 'automatic') {
    required.push(...automatic);
  }
  const missing = required.find(
    (key) =>
      typeof value[key] !== 'string' ||
      !String(value[key]).trim() ||
      String(value[key]).includes('\u0000')
  );
  if (missing) {
    if (wait_kind === 'fact' && kind === 'automatic') {
      onInvalid?.(`required_${missing}`);
    }
    return null;
  }
  const generation = value.execution_generation;
  if (
    !(typeof generation === 'string' && generation.trim()) &&
    !(Number.isSafeInteger(generation) && Number(generation) > 0)
  ) {
    return null;
  }
  const date = value.expected_date;
  if (date !== undefined) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return null;
    }
    const parsed = new Date(`${date}T00:00:00Z`);
    if (
      !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== date
    ) {
      return null;
    }
  }
  return /** @type {HumanWaitInput} */ ({
    root_dir: root,
    request_id,
    bead_id,
    kind,
    wait_kind,
    origin_status,
    execution_generation: String(generation),
    ...Object.fromEntries(
      required.map((key) => [key, String(value[key]).trim()])
    ),
    ...(!worker ? { session_pid: value.session_pid } : {}),
    ...(date !== undefined ? { expected_date: date } : {})
  });
}

/**
 * @typedef {{
 * store: ReturnType<typeof import('./human-wait-store.js').createHumanWaitStore>,
 * locks: ReturnType<typeof import('./locks.js').createLockManager>,
 * show: (root: string, id: string) => Promise<any>,
 * authorize: (input: HumanWaitInput, issue: any) => Promise<WaitOwner|null>,
 * owns: (record: HumanWaitRecord, issue: any) => boolean,
 * stop: (record: HumanWaitRecord) => Promise<string|null>,
 * withdraw: (record: HumanWaitRecord) => string|null,
 * withdrawn: (record: HumanWaitRecord) => boolean,
 * beforeWrite?: (record: HumanWaitRecord) => Promise<void>,
 * write: (record: HumanWaitRecord, args: string[]) => Promise<boolean>,
 * timezone: (root: string) => string,
 * now?: () => Date,
 * notifyFactWait?: (row: HumanWaitRecord) => Promise<boolean>,
 * changed?: (root: string, row: HumanWaitRecord) => void,
 * failed?: (row: HumanWaitRecord, error: unknown) => void
 * }} HumanWaitDependencies
 */

/**
 * @param {HumanWaitDependencies} deps
 */
export function createHumanWaitService(deps) {
  const { store } = deps;
  /** @type {Map<string, Promise<unknown>>} */
  const pending = new Map();

  /**
   * @param {string} root
   * @param {string} id
   */
  function get(root, id) {
    return store.list(root).find((row) => row.request_id === id) || null;
  }

  /**
   * @param {HumanWaitRecord} row
   * @param {Partial<HumanWaitRecord>} patch
   */
  function save(row, patch) {
    const saved = store.put({ ...row, ...patch });
    deps.changed?.(saved.root_dir, saved);
    return saved;
  }

  /**
   * @param {HumanWaitRecord} row
   * @param {string} step
   */
  function complete(row, step) {
    return save(row, { completed_steps: [...row.completed_steps, step] });
  }

  /**
   * @param {HumanWaitRecord} row
   * @param {string} reason
   */
  function reject(row, reason) {
    return save(row, { stage: 'rejected', rejection_reason: reason });
  }

  /**
   * @param {HumanWaitRecord} row
   * @param {any} issue
   */
  function matches(row, issue) {
    return (
      issue.status === row.origin_status &&
      (issue.assignee || null) === row.bead_assignee &&
      prUrlOf(issue) === null &&
      deps.owns(row, issue)
    );
  }

  /**
   * @param {HumanWaitRecord} row
   * @param {any} issue
   */
  function refusal(row, issue) {
    return issue.status !== row.origin_status || prUrlOf(issue) !== null
      ? 'bead_status_or_pr_changed'
      : 'execution_owner_changed';
  }

  /**
   * @param {HumanWaitRecord} row
   */
  async function notifyConfirmed(row) {
    if (
      row.wait_kind !== 'fact' ||
      row.notification_status ||
      !deps.notifyFactWait
    ) {
      return row;
    }
    // Discord has no request idempotency key. Persist the claim before sending.
    row = save(row, { notification_status: 'sending' });
    try {
      if (await deps.notifyFactWait(row)) {
        return save(row, { notification_status: 'sent' });
      }
    } catch (error) {
      deps.failed?.(row, error);
    }
    return save(row, {
      notification_status: 'failed',
      notification_error: 'discord_delivery_unconfirmed'
    });
  }

  /**
   * @param {HumanWaitRecord} row
   */
  async function process(row) {
    const release = await deps.locks.acquire(
      beadDeferLockKey(row.root_dir, row.bead_id)
    );
    try {
      const current = get(row.root_dir, row.request_id);
      if (current?.stage === 'confirmed') {
        return await notifyConfirmed(current);
      }
      if (!current || current.stage !== 'accepted') {
        return current;
      }
      row = current;
      const read = () => deps.show(row.root_dir, row.bead_id);
      const note = `${row.reason}\n[human-wait ${row.request_id}]`;
      let issue = await read();
      if (
        !row.owner.creator_bead_id &&
        !row.completed_steps.includes('execution_stopped')
      ) {
        if (!matches(row, issue)) {
          return reject(row, refusal(row, issue));
        }
        const reason = await deps.stop(row);
        if (reason) {
          return reject(row, reason);
        }
        row = complete(row, 'execution_stopped');
        issue = await read();
      }
      const written = () =>
        row.completed_steps.includes('defer_requested') &&
        issue.status === 'deferred' &&
        prUrlOf(issue) === null &&
        typeof issue.notes === 'string' &&
        issue.notes.trimEnd().endsWith(note) &&
        (issue.assignee || null) === row.bead_assignee &&
        deps.owns(row, issue);
      if (!written()) {
        if (!matches(row, issue)) {
          return reject(row, refusal(row, issue));
        }
        if (
          !row.completed_steps.includes('lanes_withdrawn') ||
          !deps.withdrawn(row)
        ) {
          const reason = deps.withdraw(row);
          if (reason) {
            return reject(row, reason);
          }
          if (!deps.withdrawn(row)) {
            throw new Error('lane_withdrawal_unconfirmed');
          }
          row = complete(row, 'lanes_withdrawn');
        }
        if (!row.completed_steps.includes('defer_requested')) {
          row = complete(row, 'defer_requested');
        }
        await deps.beforeWrite?.(row);
        issue = await read();
        if (!matches(row, issue)) {
          return reject(row, refusal(row, issue));
        }
        if (!deps.withdrawn(row)) {
          return reject(row, 'lane_changed');
        }
        if (
          !(await deps.write(row, ['defer', row.bead_id, `--reason=${note}`]))
        ) {
          throw new Error('defer_write_failed');
        }
        issue = await read();
      }
      if (!written() || !deps.withdrawn(row)) {
        throw new Error('defer_readback_unconfirmed');
      }
      return await notifyConfirmed(
        save(row, {
          stage: 'confirmed',
          final_status: 'deferred',
          rejection_reason: null
        })
      );
    } finally {
      release();
    }
  }

  /**
   * @param {HumanWaitRecord} row
   */
  function schedule(row) {
    const key = beadDeferLockKey(row.root_dir, row.bead_id);
    const active = pending.get(key);
    if (active) {
      return active;
    }
    const work = process(row)
      .catch((error) => {
        deps.failed?.(row, error);
        return null;
      })
      .finally(() => pending.delete(key));
    pending.set(key, work);
    return work;
  }

  const service = {
    get,
    schedule,

    /**
     * @param {string} root
     */
    recover(root) {
      for (const row of store.list(root)) {
        if (row.stage === 'accepted') {
          void schedule(row);
        } else if (row.stage === 'confirmed') {
          if (row.completed_steps.includes('revive_requested')) {
            void service
              .revive(root, row.request_id)
              .catch((error) => deps.failed?.(row, error));
          } else if (row.wait_kind === 'fact' && !row.notification_status) {
            void schedule(row);
          }
        }
      }
    },

    /**
     * @param {HumanWaitInput} input
     */
    async submit(input) {
      const { root_dir, bead_id, request_id } = input;
      // Request IDs are scoped to the workspace, including conflicting bead IDs.
      const release_id = await deps.locks.acquire(
        `human-wait-request:${root_dir}:${request_id}`
      );
      try {
        const release = await deps.locks.acquire(
          beadDeferLockKey(root_dir, bead_id)
        );
        try {
          const duplicate = get(root_dir, request_id);
          if (duplicate) {
            const same = Object.entries(input).every(
              ([key, value]) => Reflect.get(duplicate, key) === value
            );
            return same
              ? { status: 202, record: duplicate }
              : { status: 409, error: 'request_id_conflict' };
          }
          const previous = store
            .list(root_dir)
            .find(
              (row) =>
                row.bead_id === bead_id &&
                (row.stage === 'accepted' ||
                  row.stage === 'confirmed' ||
                  (row.stage === 'rejected' &&
                    row.execution_generation === input.execution_generation &&
                    row.attempt_id === input.attempt_id &&
                    row.session_ref === input.session_ref &&
                    row.session_pid === input.session_pid &&
                    row.session_start === input.session_start))
            );
          if (previous) {
            return {
              status: 409,
              error: 'request_exists',
              request_id: previous.request_id
            };
          }
          const issue = await deps.show(root_dir, bead_id);
          if (issue.status !== input.origin_status || prUrlOf(issue) !== null) {
            return { status: 409, error: 'bead_status_or_pr_changed' };
          }
          const owner = await deps.authorize(input, issue);
          if (!owner) {
            return { status: 403, error: 'execution_owner_unconfirmed' };
          }
          const check_timezone = deps.timezone(root_dir);
          const date = new Date(
            `${humanWaitLocalDate(deps.now?.() || new Date(), check_timezone)}T00:00:00Z`
          );
          date.setUTCDate(date.getUTCDate() + 3);
          return {
            status: 202,
            record: save(
              {
                ...input,
                owner,
                bead_assignee: issue.assignee || null,
                stage: 'accepted',
                completed_steps: ['owner_pinned'],
                rejection_reason: null,
                final_status: null,
                check_date:
                  input.expected_date || date.toISOString().slice(0, 10),
                check_timezone
              },
              {}
            )
          };
        } finally {
          release();
        }
      } finally {
        release_id();
      }
    },

    /**
     * @param {string} root
     * @param {string} id
     */
    async revive(root, id) {
      const found = get(root, id);
      if (!found) {
        return { status: 404, error: 'request_not_found' };
      }
      const release = await deps.locks.acquire(
        beadDeferLockKey(root, found.bead_id)
      );
      try {
        let row = get(root, id);
        if (!row || (row.stage !== 'confirmed' && row.stage !== 'revived')) {
          return { status: 409, error: 'request_not_confirmed' };
        }
        if (row.stage === 'revived') {
          return { status: 200, record: row };
        }
        await deps.beforeWrite?.(row);
        let issue = await deps.show(root, row.bead_id);
        if (
          prUrlOf(issue) !== null ||
          (issue.status !== 'deferred' &&
            !(
              issue.status === 'open' &&
              row.completed_steps.includes('revive_requested')
            ))
        ) {
          return { status: 409, error: 'bead_status_or_pr_changed' };
        }
        if (
          issue.status === 'deferred' &&
          (typeof issue.notes !== 'string' ||
            !issue.notes
              .trimEnd()
              .endsWith(`${row.reason}\n[human-wait ${row.request_id}]`))
        ) {
          return { status: 409, error: 'bead_status_or_pr_changed' };
        }
        if (issue.status === 'deferred') {
          if (!row.completed_steps.includes('revive_requested')) {
            row = complete(row, 'revive_requested');
          }
          if (!(await deps.write(row, ['undefer', row.bead_id]))) {
            throw new Error('revive_write_failed');
          }
          issue = await deps.show(root, row.bead_id);
        }
        if (issue.status !== 'open' || prUrlOf(issue) !== null) {
          throw new Error('revive_readback_unconfirmed');
        }
        return {
          status: 200,
          record: save(row, { stage: 'revived', final_status: 'open' })
        };
      } finally {
        release();
      }
    }
  };
  return service;
}
