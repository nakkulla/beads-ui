import { createSessionLogStore } from './session-log-store.js';

/**
 * @typedef {import('../views/worker/transcript-drawer.js').DrawerOpenInput} DrawerOpenInput
 * @typedef {{ id: string, stop: () => void, reload: () => void }} Stream
 * @typedef {(input: DrawerOpenInput, live: () => boolean, close: () => void, ended:(status:string)=>void) => Stream} Watch
 */

/**
 * A session lane can name a real attempt as well as an interactive session.
 * If that attempt changes, the same provider session is no longer enough.
 *
 * @param {DrawerOpenInput} input
 * @param {any} queue
 * @returns {any}
 */
function liveIdentity(input, queue) {
  if (!queue) {
    return null;
  }
  const ref = input.session_ref;
  if (ref) {
    const current = queue.session_active
      ?.find((/** @type {any} */ row) => row.bead_id === ref.bead_id)
      ?.session_refs?.find((/** @type {any} */ row) => row.current);
    const session = Object.values(
      /** @type {Record<string, any>} */ (queue.interactive_sessions || {})
    ).find(
      (record) =>
        record.bead_id === ref.bead_id &&
        record.provider === ref.provider &&
        record.session_id === ref.session_id &&
        record.state === 'live' &&
        !record.settled_at
    );
    if (
      current &&
      (current.provider !== ref.provider ||
        current.session_id !== ref.session_id ||
        current.locality !== 'local')
    ) {
      return null;
    }
    if (!current && !session) {
      return null;
    }
    if (
      session?.attempt_id &&
      queue.attempts?.[session.attempt_id]?.status !== 'running'
    ) {
      return null;
    }
    return { ...ref, attempt_id: session?.attempt_id || input.attempt_id };
  }
  const attempt = queue.attempts?.[input.attempt_id];
  if (
    attempt?.status !== 'running' ||
    attempt.attempt_id !== input.attempt_id
  ) {
    return null;
  }
  const owner = input.launch_id
    ? attempt.delegation_sessions?.find(
        (/** @type {any} */ item) => item.launch_id === input.launch_id
      )
    : attempt;
  if (owner?.status !== 'running' || !owner.session_id) {
    return null;
  }
  return {
    bead_id: attempt.bead_id,
    attempt_id: input.attempt_id,
    provider: owner.provider || owner.runner,
    session_id: owner.session_id,
    account:
      attempt.codex_account || attempt.claude_account || attempt.agy_account
  };
}

/**
 * Each open drawer keeps a local buffer across sockets. A new wire id fences
 * delayed pushes from the previous subscription, including same-id attempts in
 * other repositories. Only a snapshot opens the append boundary.
 *
 * @param {{ connectedRoot: () => string|undefined, queueFor: (root: string, monitor: boolean) => any, send: (type: 'subscribe-session-log'|'unsubscribe-session-log', payload: any) => Promise<any> }} options
 */
export function createLiveSessionLogs(options) {
  const store = createSessionLogStore();
  let sequence = 0;
  /** @type {Map<string, { snapshot: (p: any) => void, append: (p: any) => void }>} */
  const routes = new Map();
  /** @type {Set<{ pause: () => void, close: () => void, refresh: (monitor: boolean) => void }>} */
  const streams = new Set();

  /** @type {Watch} */
  const watch = (input, live, close, ended) => {
    const root = input.root_dir || options.connectedRoot();
    const monitor = !!input.root_dir;
    const id = `session-log:drawer:${++sequence}`;
    const identity = () =>
      root && liveIdentity(input, options.queueFor(root, monitor));
    let expected = identity();
    let wire = '';
    let paused = false;
    let ready = false;
    let timer = 0;

    function detach() {
      window.clearTimeout(timer);
      if (routes.delete(wire)) {
        void options
          .send('unsubscribe-session-log', { id: wire })
          .catch(() => {});
      }
    }

    /** @param {boolean} [resume] */
    function subscribe(resume = false) {
      wire = `session-log:stream:${++sequence}`;
      ready = false;
      store.mark(id, store.get(id) ? 'refreshing' : 'loading');
      timer = window.setTimeout(() => store.mark(id, 'delayed'), 30000);
      const payload = {
        id: wire,
        attempt_id: input.attempt_id,
        ...(resume ? { resume_session_id: expected.session_id } : {}),
        ...(root ? { root_dir: root } : {}),
        ...(input.launch_id ? { launch_id: input.launch_id } : {}),
        ...(input.session_ref ? { session_ref: input.session_ref } : {})
      };
      /** @param {any} p */
      const matches = (p) =>
        p.attempt_id === input.attempt_id && p.launch_id === input.launch_id;
      routes.set(wire, {
        snapshot(p) {
          if (!ready && matches(p) && Array.isArray(p.lines)) {
            ready = !p.expired && !p.read_error;
            window.clearTimeout(timer);
            if (p.expired || p.read_error) {
              routes.delete(payload.id);
              store.mark(
                id,
                p.expired
                  ? 'expired'
                  : p.read_error === 'restricted'
                    ? 'restricted'
                    : 'unreadable'
              );
            } else {
              store.set(id, p.lines, p.last_event_at);
            }
          }
        },
        append(p) {
          if (ready && matches(p) && p.event !== undefined) {
            store.append(id, p.event);
          }
        }
      });
      void options.send('subscribe-session-log', payload).catch((err) => {
        if (!ready && routes.delete(payload.id)) {
          window.clearTimeout(timer);
          store.mark(
            id,
            ['forbidden', 'unauthorized', 'bad_request'].includes(err?.code)
              ? 'restricted'
              : 'unreadable'
          );
        }
      });
    }

    const stream = {
      close,
      pause() {
        window.clearTimeout(timer);
        routes.delete(wire);
        paused = true;
        const state = store.get(id)?.status;
        if (state === 'restricted' || state === 'expired') {
          return;
        }
        if (live() || !ready) {
          store.mark(id, 'reconnecting');
        }
      },
      /** @param {boolean} from_monitor */
      refresh(from_monitor) {
        if (monitor !== from_monitor) {
          return;
        }
        const next = identity();
        const queue = root ? options.queueFor(root, monitor) : null;
        const attempt = queue?.attempts?.[input.attempt_id];
        const owner = input.launch_id
          ? attempt?.delegation_sessions?.find(
              (/** @type {any} */ item) => item.launch_id === input.launch_id
            )
          : attempt;
        if (
          !next &&
          live() &&
          owner &&
          owner.status &&
          owner.status !== 'running' &&
          (!expected ||
            !owner.session_id ||
            owner.session_id === expected.session_id)
        ) {
          ended(owner.status);
        }
        if (!paused) {
          if (
            expected &&
            next &&
            JSON.stringify(next) !== JSON.stringify(expected)
          ) {
            close();
            return;
          }
          expected ||= next;
          return;
        }
        paused = false;
        const previous = store.get(id);
        if (
          previous?.status === 'expired' ||
          previous?.status === 'restricted'
        ) {
          return;
        }
        if (!live()) {
          if (previous?.status === 'reconnecting') {
            if (ready) {
              store.set(id, previous.lines, previous.last_event_at);
            } else {
              store.mark(id, 'unreadable');
            }
          }
          return;
        }
        if (
          !expected ||
          !next ||
          JSON.stringify(next) !== JSON.stringify(expected) ||
          (input.meta?.session_id && input.meta.session_id !== next.session_id)
        ) {
          close();
          return;
        }
        subscribe(true);
      }
    };
    streams.add(stream);
    subscribe();
    return {
      id,
      reload() {
        if (!paused && streams.has(stream)) {
          detach();
          subscribe(!!expected && live());
        }
      },
      stop() {
        streams.delete(stream);
        detach();
        store.clear(id);
      }
    };
  };

  return {
    store: { ...store, watch },
    /** @param {any} payload */
    snapshot: (payload) => routes.get(payload?.id)?.snapshot(payload),
    /** @param {any} payload */
    append: (payload) => routes.get(payload?.id)?.append(payload),
    pause: () => streams.forEach((stream) => stream.pause()),
    reset: () => streams.forEach((stream) => stream.close()),
    /** @param {boolean} monitor */
    refresh: (monitor) => streams.forEach((stream) => stream.refresh(monitor))
  };
}
