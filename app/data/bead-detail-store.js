/**
 * @typedef {{ at: number, id: string }} Cursor
 * @typedef {{ items: any[], cursor: Cursor|null }} Page
 * @typedef {{ events: Page, attempts: Page, attempt: any, usage: import('../utils/token-usage.js').UsageProjection|null, failed: boolean, loading: boolean }} BeadDetailState
 * @typedef {'events'|'attempts'} Stream
 */

/**
 * @param {(type: string, payload: Record<string, unknown>) => Promise<any>} send
 */
export function createBeadDetailStore(send) {
  /** @type {Map<string, { target: { root_dir: string, bead_id: string }, invalidate: () => void, reconnect: () => void }>} */
  const open = new Map();
  let sequence = 0;

  /**
   * @param {{ root_dir: string, bead_id: string, attempt_id?: string }} target
   * @param {() => void} changed
   */
  function subscribe(target, changed) {
    const id = `bead-detail:${++sequence}`;
    /** @type {BeadDetailState} */
    const state = {
      events: { items: [], cursor: null },
      attempts: { items: [], cursor: null },
      attempt: null,
      usage: null,
      failed: false,
      loading: true
    };
    let generation = 0;
    let delay_timer = 0;
    let pending_refresh = false;
    let operation = () => request('subscribe-bead-detail');
    let subscribed = false;

    /**
     * @param {string} type
     * @param {Stream} [stream]
     * @param {Cursor|null} [cursor]
     */
    async function request(type, stream, cursor = null) {
      const version = ++generation;
      operation = () => request(type, stream, cursor);
      state.loading = true;
      state.failed = false;
      window.clearTimeout(delay_timer);
      delay_timer = window.setTimeout(() => {
        state.loading = false;
        state.failed = true;
        changed();
      }, 30000);
      try {
        const reply = await send(type, {
          id,
          ...target,
          ...(stream ? { stream, cursor } : {})
        });
        if (!open.has(id) || generation !== version) {
          return;
        }
        if (
          reply?.id !== id ||
          reply.root_dir !== target.root_dir ||
          reply.bead_id !== target.bead_id
        ) {
          throw new Error('invalid bead detail response');
        }
        subscribed = true;
        state.failed = false;
        for (const field of /** @type {Stream[]} */ (['events', 'attempts'])) {
          if (!reply[field]) {
            continue;
          }
          const id_field = field === 'events' ? 'event_id' : 'attempt_id';
          const previous = state[field];
          /** @type {Page} */
          const page = reply[field];
          const boundary = page.items.at(-1)?.[id_field];
          const boundary_index = previous.items.findIndex(
            (row) => row[id_field] === boundary
          );
          const tail =
            !cursor && page.cursor && boundary_index >= 0
              ? previous.items.slice(boundary_index + 1)
              : [];
          const rows = cursor
            ? [...previous.items, ...page.items]
            : [...page.items, ...tail];
          const ids = new Set();
          const items = rows.filter((row) => {
            if (ids.has(row[id_field])) {
              return false;
            }
            ids.add(row[id_field]);
            return true;
          });
          state[field] = {
            items,
            cursor: tail.length > 0 ? previous.cursor : page.cursor
          };
        }
        state.attempt = reply.attempt ?? null;
        state.usage = reply.usage ?? null;
      } catch {
        if (open.has(id) && generation === version) {
          state.failed = true;
        }
      } finally {
        if (open.has(id) && generation === version) {
          window.clearTimeout(delay_timer);
          state.loading = false;
          changed();
          if (pending_refresh) {
            pending_refresh = false;
            invalidate();
          }
        }
      }
    }

    function invalidate() {
      if (state.loading) {
        pending_refresh = true;
      } else if (subscribed) {
        void request('page-bead-detail');
      }
    }

    open.set(id, {
      target,
      invalidate,
      reconnect() {
        pending_refresh = false;
        void request('subscribe-bead-detail');
        changed();
      }
    });
    void operation();
    return {
      get: () => state,
      /** @param {Stream} stream */
      more(stream) {
        if (!state.loading && state[stream].cursor) {
          void request('page-bead-detail', stream, state[stream].cursor);
          changed();
        }
      },
      retry() {
        if (!state.loading && state.failed) {
          void operation();
          changed();
        }
      },
      close() {
        window.clearTimeout(delay_timer);
        if (open.delete(id)) {
          void send('unsubscribe-bead-detail', { id }).catch(() => {});
        }
      }
    };
  }

  return {
    subscribe,
    /** @param {{ id: string, root_dir: string, bead_id: string }} payload */
    invalidate(payload) {
      const subscription = open.get(payload.id);
      if (
        subscription?.target.root_dir === payload.root_dir &&
        subscription.target.bead_id === payload.bead_id
      ) {
        subscription.invalidate();
      }
    },
    reconnect() {
      for (const subscription of open.values()) {
        subscription.reconnect();
      }
    }
  };
}
