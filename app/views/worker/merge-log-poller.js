const INTERVAL_MS = 3000;
const TICK_MS = 1000;
const MAX_REQUESTS = 4;

/**
 * @typedef {{ id: string|null, started_at: number|null, offset: number }} LogAttempt
 * @typedef {{ status: 'running'|'ended', attempt: LogAttempt|null, line: string|null, output_at: number|null, step: {name: string, index: number, total: number}|null, typical_ms: number|null }} MergeLogSummary
 * @typedef {{ summary: MergeLogSummary|null, delayed: boolean }} MergeLogState
 * @typedef {{invocation: string, attempt_id: string, first_failed_at: number|null, retried?:boolean}} LogIdentity
 * @typedef {{ workspace: string, id: string|null, version: string, identity?: LogIdentity, due: number, controller: AbortController|null, state: MergeLogState, listeners: Set<Subscription> }} PollEntry
 * @typedef {{ visible: boolean, notify: (state: MergeLogState) => void }} Subscription
 */

/**
 * A summary GET can cross a retry transition before the next queue snapshot.
 * Reject it before even an ended status can stop the current subscription.
 *
 * @param {MergeLogSummary} summary
 * @param {LogIdentity} [identity]
 */
function matchesInvocation(summary, identity) {
  if (!identity) {
    return true;
  }
  const { attempt } = summary;
  if (!attempt) {
    return (
      (!identity.retried && identity.first_failed_at === null) ||
      (summary.status === 'running' && !summary.line && !summary.step)
    );
  }
  if (identity.retried && identity.first_failed_at === null) {
    return (
      attempt.id === identity.attempt_id && Number.isFinite(attempt.started_at)
    );
  }
  return (
    (attempt.id === null || attempt.id === identity.attempt_id) &&
    (identity.first_failed_at === null ||
      (typeof attempt.started_at === 'number' &&
        attempt.started_at >= identity.first_failed_at))
  );
}

export function createMergeLogPoller() {
  /** @type {Map<string, PollEntry>} */
  const entries = new Map();
  let running = 0;
  let timer = /** @type {ReturnType<typeof setInterval>|null} */ (null);
  let wakeup = /** @type {ReturnType<typeof setTimeout>|null} */ (null);

  /** @param {PollEntry} entry */
  function visible(entry) {
    return (
      !document.hidden &&
      [...entry.listeners].some((listener) => listener.visible)
    );
  }

  /** @param {PollEntry} entry */
  function notify(entry) {
    for (const listener of entry.listeners) {
      if (listener.visible) {
        listener.notify(entry.state);
      }
    }
  }

  /** @param {PollEntry} entry */
  async function poll(entry) {
    const controller = new AbortController();
    entry.controller = controller;
    entry.due = Date.now() + INTERVAL_MS;
    running += 1;
    const query = new URLSearchParams({
      workspace: entry.workspace,
      source: 'operation',
      id: entry.id || '',
      view: 'summary'
    });
    try {
      const response = await fetch(`/api/repo-ops-log?${query}`, {
        signal: controller.signal
      });
      if (!response.ok) {
        throw new Error('Log summary unavailable');
      }
      const result = await response.json();
      if (
        !result.ok ||
        !matchesInvocation(result, entry.identity) ||
        (result.status !== 'running' && result.status !== 'ended')
      ) {
        throw new Error('Invalid log summary');
      }
      if (!controller.signal.aborted && visible(entry)) {
        entry.state = { summary: result, delayed: false };
        notify(entry);
      }
    } catch {
      if (!controller.signal.aborted && visible(entry)) {
        entry.state = { ...entry.state, delayed: true };
        notify(entry);
      }
    } finally {
      entry.controller = null;
      running -= 1;
      pump();
    }
  }

  function pump() {
    if (wakeup !== null) {
      clearTimeout(wakeup);
      wakeup = null;
    }
    if (running >= MAX_REQUESTS || document.hidden) {
      return;
    }
    const now = Date.now();
    const ready = [...entries.values()]
      .filter(
        (entry) =>
          entry.id &&
          entry.state.summary?.status !== 'ended' &&
          entry.controller === null &&
          visible(entry)
      )
      .sort((left, right) => left.due - right.due);
    for (const entry of ready.slice(0, MAX_REQUESTS - running)) {
      if (entry.due > now) {
        wakeup = setTimeout(pump, entry.due - now);
        break;
      }
      void poll(entry);
    }
  }

  function tick() {
    for (const entry of entries.values()) {
      if (visible(entry)) {
        notify(entry);
      }
    }
  }

  /** @param {PollEntry} entry */
  function stop(entry) {
    entry.controller?.abort();
    entry.due = 0;
  }

  function visibilityChanged() {
    if (document.hidden) {
      for (const entry of entries.values()) {
        stop(entry);
      }
    } else {
      tick();
    }
    pump();
  }

  /**
   * @param {string} workspace
   * @param {string|null} id
   * @param {string} version
   * @param {Subscription['notify']} onState
   * @param {LogIdentity} [identity] - Independent cards can follow the same operation.
   */
  function subscribe(workspace, id, version, onState, identity) {
    const key = JSON.stringify([workspace, id, identity?.invocation]);
    let entry = entries.get(key);
    if (!entry || (id !== null && entry.version !== version)) {
      if (entry) {
        stop(entry);
      }
      entry = {
        workspace,
        id,
        version,
        identity,
        due: 0,
        controller: null,
        state: { summary: null, delayed: false },
        listeners: new Set()
      };
      entries.set(key, entry);
    }
    const current = entry;
    const listener = { visible: false, notify: onState };
    current.listeners.add(listener);
    if (timer === null) {
      timer = setInterval(tick, TICK_MS);
      document.addEventListener('visibilitychange', visibilityChanged);
    }

    return {
      /** @param {boolean} value */
      setVisible(value) {
        listener.visible = value;
        if (visible(current)) {
          if (value) {
            listener.notify(current.state);
          }
        } else {
          stop(current);
        }
        pump();
      },
      getState: () => current.state,
      unsubscribe() {
        current.listeners.delete(listener);
        if (!visible(current)) {
          stop(current);
        }
        if (current.listeners.size === 0 && entries.get(key) === current) {
          entries.delete(key);
        }
        if (entries.size === 0 && timer !== null) {
          clearInterval(timer);
          timer = null;
          document.removeEventListener('visibilitychange', visibilityChanged);
        }
        pump();
      }
    };
  }

  return { subscribe };
}
