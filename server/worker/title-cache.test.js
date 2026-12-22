import { describe, expect, test, vi } from 'vitest';
import { createTitleCache } from './title-cache.js';

/**
 * A `runBdJson` stub that answers `bd show <id> --json` from a fixture map. An
 * id absent from the map exits non-zero, which is the "cannot read this bead"
 * failure the cache negative-caches. With `unreadable` that exit carries a
 * database error instead of bd's not-found answer.
 *
 * @param {Record<string, string | { title: string, labels?: unknown, dependencies?: unknown, spec_id?: unknown, description?: unknown, metadata?: unknown }>} titles
 * @param {{ deferred?: boolean, unreadable?: boolean }} [options]
 */
function fakeBd(titles, options = {}) {
  /** @type {Array<() => void>} */
  const pending = [];
  /** @type {Array<Promise<unknown>>} */
  const calls = [];
  const runJson = vi.fn(
    (/** @type {string} */ _family, /** @type {string[]} */ args) => {
      const p = new Promise((resolve) => {
        const bead_id = args[1];
        const bead = titles[bead_id];
        const answer = () => {
          if (
            typeof bead !== 'string' &&
            (!bead || typeof bead.title !== 'string')
          ) {
            resolve({
              ok: false,
              error: {
                code: 'bd_exit_error',
                message: options.unreadable
                  ? 'database is locked'
                  : 'Issue not found'
              }
            });
            return;
          }
          resolve({
            ok: true,
            protocol: { format: 'bare', schema_version: null },
            data:
              typeof bead === 'string'
                ? { id: bead_id, title: bead }
                : { id: bead_id, ...bead }
          });
        };
        if (options.deferred) {
          pending.push(answer);
        } else {
          answer();
        }
      });
      calls.push(p);
      return p;
    }
  );
  return {
    runJson,
    release() {
      for (const fn of pending.splice(0)) {
        fn();
      }
    },
    /**
     * Wait until every issued lookup has resolved AND the cache's own
     * continuations after it have run, so the in-flight mark is released and
     * only the cache's own bookkeeping decides the next call.
     */
    async settled() {
      await Promise.allSettled(calls);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
    }
  };
}

/** What bd 1.2.0 prints for an id the workspace does not hold. */
const BD_NOT_FOUND = 'Error fetching SRC: no issue found matching "SRC"';

/**
 * A `runBdJson` stub for source ownership: `/one` holds the bead, every other
 * workspace exits non-zero with `peer_message`.
 *
 * @param {string} peer_message
 */
function fakePeer(peer_message) {
  /** @type {string[]} */
  const cwds = [];
  const runJson = vi.fn(
    async (
      /** @type {string} */ _family,
      /** @type {string[]} */ args,
      /** @type {{ cwd: string }} */ options
    ) => {
      cwds.push(options.cwd);
      if (options.cwd === '/one') {
        return {
          ok: true,
          protocol: { format: 'bare', schema_version: null },
          data: { id: args[1], title: 'source' }
        };
      }
      return {
        ok: false,
        error: { code: 'bd_exit_error', message: peer_message }
      };
    }
  );
  return {
    runJson,
    /**
     * @param {string} cwd
     */
    runsIn(cwd) {
      return cwds.filter((entry) => entry === cwd).length;
    },
    async settled() {
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
      }
    }
  };
}

describe('worker title cache (UI-12k6)', () => {
  test('confirms a source owner only after every workspace is genuinely missing or present', async () => {
    const bd = fakeBd({});
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });
    cache.refreshFromIssue('/one', { id: 'SRC', title: 'source' });
    const onFilled = vi.fn();
    cache.setOnFilled(onFilled);

    expect(cache.sourceOwnerFor(['/one', '/two'], 'SRC')).toBeNull();
    await bd.settled();

    expect(cache.sourceOwnerFor(['/one', '/two'], 'SRC')).toBe('/one');
    expect(onFilled).toHaveBeenCalledTimes(1);
  });

  test('confirms a source owner when a peer answers with the bd not-found message', async () => {
    const peer = fakePeer(BD_NOT_FOUND);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (peer.runJson)
    });

    cache.sourceOwnerFor(['/one', '/two'], 'SRC');
    await peer.settled();

    expect(cache.sourceOwnerFor(['/one', '/two'], 'SRC')).toBe('/one');
  });

  test('keeps a confirmed absence past the retry backoff', async () => {
    let at = 0;
    const peer = fakePeer(BD_NOT_FOUND);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (peer.runJson),
      now: () => at,
      negative_ttl_ms: 60_000,
      positive_ttl_ms: 300_000
    });
    cache.sourceOwnerFor(['/one', '/two'], 'SRC');
    await peer.settled();

    at = 61_000;
    cache.sourceOwnerFor(['/one', '/two'], 'SRC');
    await peer.settled();

    expect(peer.runsIn('/two')).toBe(1);
  });

  test('asks an absent workspace again after the positive ttl', async () => {
    let at = 0;
    const peer = fakePeer(BD_NOT_FOUND);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (peer.runJson),
      now: () => at,
      negative_ttl_ms: 60_000,
      positive_ttl_ms: 300_000
    });
    cache.sourceOwnerFor(['/one', '/two'], 'SRC');
    await peer.settled();

    at = 300_001;
    cache.sourceOwnerFor(['/one', '/two'], 'SRC');
    await peer.settled();

    expect(peer.runsIn('/two')).toBe(2);
  });

  test('asks a workspace that failed to read again after the retry backoff', async () => {
    let at = 0;
    const peer = fakePeer('Error fetching SRC: database is locked');
    const cache = createTitleCache({
      runJson: /** @type {any} */ (peer.runJson),
      now: () => at,
      negative_ttl_ms: 60_000,
      positive_ttl_ms: 300_000
    });
    cache.sourceOwnerFor(['/one', '/two'], 'SRC');
    await peer.settled();

    at = 61_000;
    cache.sourceOwnerFor(['/one', '/two'], 'SRC');
    await peer.settled();

    expect(peer.runsIn('/two')).toBe(2);
  });

  test('keeps a confirmed-absent bead out of title lookups past the retry backoff', async () => {
    let at = 0;
    const peer = fakePeer(BD_NOT_FOUND);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (peer.runJson),
      now: () => at,
      negative_ttl_ms: 60_000,
      positive_ttl_ms: 300_000
    });
    cache.titlesFor('/two', ['SRC']);
    await peer.settled();

    at = 61_000;
    cache.titlesFor('/two', ['SRC']);
    await peer.settled();

    expect(peer.runsIn('/two')).toBe(1);
  });

  test('reads a confirmed-absent bead title again after the positive ttl', async () => {
    let at = 0;
    const peer = fakePeer(BD_NOT_FOUND);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (peer.runJson),
      now: () => at,
      negative_ttl_ms: 60_000,
      positive_ttl_ms: 300_000
    });
    cache.titlesFor('/two', ['SRC']);
    await peer.settled();

    at = 300_001;
    cache.titlesFor('/two', ['SRC']);
    await peer.settled();

    expect(peer.runsIn('/two')).toBe(2);
  });

  test('reads a confirmed-absent bead title again once a write is observed', async () => {
    let at = 0;
    const peer = fakePeer(BD_NOT_FOUND);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (peer.runJson),
      now: () => at,
      negative_ttl_ms: 60_000,
      positive_ttl_ms: 300_000
    });
    cache.titlesFor('/two', ['SRC']);
    await peer.settled();

    at = 1_000;
    cache.expire('/two', 'SRC');
    cache.titlesFor('/two', ['SRC']);
    await peer.settled();

    expect(peer.runsIn('/two')).toBe(2);
  });

  test('reads an unreadable bead title again after the retry backoff', async () => {
    let at = 0;
    const peer = fakePeer('Error fetching SRC: database is locked');
    const cache = createTitleCache({
      runJson: /** @type {any} */ (peer.runJson),
      now: () => at,
      negative_ttl_ms: 60_000,
      positive_ttl_ms: 300_000
    });
    cache.titlesFor('/two', ['SRC']);
    await peer.settled();

    at = 61_000;
    cache.titlesFor('/two', ['SRC']);
    await peer.settled();

    expect(peer.runsIn('/two')).toBe(2);
  });

  test('does not rebuild source ownership after a protocol lookup failure', async () => {
    const runJson = vi.fn(async () => ({
      ok: false,
      error: { code: 'bd_json_invalid', message: 'invalid JSON' }
    }));
    const cache = createTitleCache({ runJson: /** @type {any} */ (runJson) });
    cache.refreshFromIssue('/one', { id: 'SRC', title: 'source' });
    const onFilled = vi.fn(() => {
      cache.sourceOwnerFor(['/one', '/two'], 'SRC');
    });
    cache.setOnFilled(onFilled);

    expect(cache.sourceOwnerFor(['/one', '/two'], 'SRC')).toBeNull();
    await vi.waitFor(() => expect(runJson).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await Promise.resolve();

    expect(onFilled).not.toHaveBeenCalled();
    expect(runJson).toHaveBeenCalledTimes(1);

    cache.sourceOwnerFor(['/one', '/two'], 'SRC');
    await vi.waitFor(() => expect(runJson).toHaveBeenCalledTimes(2));
  });

  test('keeps source ownership unknown after a peer database error', async () => {
    const runJson = vi.fn(async () => {
      throw new Error('database unreachable');
    });
    const cache = createTitleCache({ runJson: /** @type {any} */ (runJson) });
    cache.refreshFromIssue('/one', { id: 'SRC', title: 'source' });

    expect(cache.sourceOwnerFor(['/one', '/two'], 'SRC')).toBeNull();
    await vi.waitFor(() => expect(runJson).toHaveBeenCalled());

    expect(cache.sourceOwnerFor(['/one', '/two'], 'SRC')).toBeNull();
  });

  test('keeps a duplicate source id owner unresolved', () => {
    const cache = createTitleCache();
    cache.refreshFromIssue('/one', { id: 'SRC', title: 'one' });
    cache.refreshFromIssue('/two', { id: 'SRC', title: 'two' });

    expect(cache.sourceOwnerFor(['/one', '/two'], 'SRC')).toBeNull();
  });

  test('returns normalized labels from the title cache fill', async () => {
    const bd = fakeBd({
      'UI-1': { title: '첫 제목', labels: ['worker-serial', 3, 'frontend'] }
    });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    expect(cache.labelsFor('/ws', ['UI-1'])).toEqual({});

    await vi.waitFor(() =>
      expect(cache.labelsFor('/ws', ['UI-1'])).toEqual({
        'UI-1': ['worker-serial', 'frontend']
      })
    );
  });

  // A closed blocker no longer blocks (UI-eey2 §10): `bd ready` ignores it, so
  // the chip/warning projection drops it at the source. A foreign dependency
  // (no `status` on the edge) stays — the monitor resolves its status.
  test('drops a closed blocks dependency from blocked_by and keeps the rest', async () => {
    const bd = fakeBd({
      'UI-3': {
        title: '후속',
        dependencies: [
          { id: 'UI-1', dependency_type: 'blocks', status: 'closed' },
          { id: 'UI-2', dependency_type: 'blocks', status: 'open' },
          { id: 'dotfiles-9', dependency_type: 'blocks' },
          { id: 'UI-8', dependency_type: 'related', status: 'open' }
        ]
      }
    });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    cache.blockedByFor('/ws', ['UI-3']);

    await vi.waitFor(() =>
      expect(cache.blockedByFor('/ws', ['UI-3'])).toEqual({
        'UI-3': ['UI-2', 'dotfiles-9']
      })
    );
  });

  test('keeps an unreadable label projection absent', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    cache.labelsFor('/ws', ['UI-1', 'UI-2']);

    await vi.waitFor(() =>
      expect(cache.labelsFor('/ws', ['UI-1', 'UI-2'])).toEqual({
        'UI-1': []
      })
    );
  });

  test('keeps a readback refresh when an older lookup finishes later', async () => {
    /** @type {(value: unknown) => void} */
    let release = () => {};
    const runJson = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const cache = createTitleCache({ runJson: /** @type {any} */ (runJson) });

    cache.labelsFor('/ws', ['UI-1']);
    await vi.waitFor(() => expect(runJson).toHaveBeenCalledTimes(1));
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '새 제목',
      labels: ['worker-serial']
    });
    release({
      code: 0,
      stdoutJson: [{ id: 'UI-1', title: '오래된 제목', labels: [] }]
    });

    await vi.waitFor(() =>
      expect(cache.labelsFor('/ws', ['UI-1'])).toEqual({
        'UI-1': ['worker-serial']
      })
    );
    expect(cache.titlesFor('/ws', ['UI-1'])).toEqual({ 'UI-1': '새 제목' });
  });

  test('returns nothing on a cold miss and fills asynchronously', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    const first = cache.titlesFor('/ws', ['UI-1']);

    expect(first).toEqual({});
    await vi.waitFor(() => expect(bd.runJson).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(cache.titlesFor('/ws', ['UI-1'])).toEqual({ 'UI-1': '첫 제목' })
    );
  });

  test('calls the filled callback once per fill batch', async () => {
    const bd = fakeBd({ 'UI-1': '제목 1', 'UI-2': '제목 2' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });
    const onFilled = vi.fn();
    cache.setOnFilled(onFilled);

    cache.titlesFor('/ws', ['UI-1', 'UI-2']);

    await vi.waitFor(() => expect(onFilled).toHaveBeenCalledTimes(1));
    expect(onFilled).toHaveBeenCalledWith('/ws');
    expect(cache.titlesFor('/ws', ['UI-1', 'UI-2'])).toEqual({
      'UI-1': '제목 1',
      'UI-2': '제목 2'
    });
  });

  test('does not call the filled callback when nothing lands', async () => {
    const bd = fakeBd({});
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });
    const onFilled = vi.fn();
    cache.setOnFilled(onFilled);

    cache.titlesFor('/ws', ['UI-1']);

    await vi.waitFor(() => expect(bd.runJson).toHaveBeenCalledTimes(1));
    expect(onFilled).not.toHaveBeenCalled();
  });

  test('suppresses re-lookup of a failed id until the negative TTL expires', async () => {
    let clock = 1000;
    const bd = fakeBd({}, { unreadable: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      negative_ttl_ms: 500,
      now: () => clock
    });

    cache.titlesFor('/ws', ['UI-1']);
    await bd.settled();
    cache.titlesFor('/ws', ['UI-1']);
    cache.titlesFor('/ws', ['UI-1']);

    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });

  test('retries a failed id once the negative TTL expires', async () => {
    let clock = 1000;
    const bd = fakeBd({}, { unreadable: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      negative_ttl_ms: 500,
      now: () => clock
    });

    cache.titlesFor('/ws', ['UI-1']);
    await bd.settled();
    clock = 2000;
    cache.titlesFor('/ws', ['UI-1']);

    expect(bd.runJson).toHaveBeenCalledTimes(2);
  });

  test('collapses concurrent lookups of the same id into one bd call', async () => {
    const bd = fakeBd({ 'UI-1': '한 번만' }, { deferred: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    cache.titlesFor('/ws', ['UI-1']);
    await vi.waitFor(() => expect(bd.runJson).toHaveBeenCalledTimes(1));
    cache.titlesFor('/ws', ['UI-1']);
    cache.titlesFor('/ws', ['UI-1']);
    bd.release();

    await vi.waitFor(() =>
      expect(cache.titlesFor('/ws', ['UI-1'])).toEqual({ 'UI-1': '한 번만' })
    );
    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });

  test('keys workspaces separately after path resolution', async () => {
    const bd = fakeBd({ 'UI-1': '제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    cache.titlesFor('/ws/a', ['UI-1']);
    await vi.waitFor(() =>
      expect(cache.titlesFor('/ws/a/', ['UI-1'])).toEqual({ 'UI-1': '제목' })
    );

    expect(cache.titlesFor('/ws/b', ['UI-1'])).toEqual({});
  });

  test('ignores an empty title as unreadable', async () => {
    const bd = fakeBd({ 'UI-1': '' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });
    const onFilled = vi.fn();
    cache.setOnFilled(onFilled);

    cache.titlesFor('/ws', ['UI-1']);

    await vi.waitFor(() => expect(bd.runJson).toHaveBeenCalledTimes(1));
    expect(cache.titlesFor('/ws', ['UI-1'])).toEqual({});
    expect(onFilled).not.toHaveBeenCalled();
  });
});

describe('worker title cache — blocker writes (UI-xwtj)', () => {
  test.each(['refreshFromIssue', 'invalidate', 'expire'])(
    'refreshes dependent blockers after %s without waiting for the TTL',
    async (method) => {
      const bd = fakeBd({
        'UI-2': {
          title: 'dependent',
          dependencies: [
            { id: 'UI-1', dependency_type: 'blocks', status: 'closed' }
          ]
        }
      });
      const cache = createTitleCache({
        runJson: /** @type {any} */ (bd.runJson),
        now: () => 1000
      });
      cache.refreshFromIssue('/ws', {
        id: 'UI-2',
        title: 'dependent',
        dependencies: [
          { id: 'UI-1', dependency_type: 'blocks', status: 'open' }
        ]
      });

      if (method === 'refreshFromIssue') {
        cache.refreshFromIssue('/ws', {
          id: 'UI-1',
          title: 'blocker',
          status: 'closed'
        });
      } else if (method === 'invalidate') {
        cache.invalidate('/ws', 'UI-1');
      } else {
        cache.expire('/ws', 'UI-1');
      }
      cache.blockedByFor('/ws', ['UI-2']);
      await bd.settled();

      expect(cache.blockedByFor('/ws', ['UI-2'])).toEqual({ 'UI-2': [] });
      expect(bd.runJson).toHaveBeenCalledTimes(1);
    }
  );

  test('keeps the dependent title visible during a blocker-triggered refresh', async () => {
    const bd = fakeBd({ 'UI-2': 'new title' }, { deferred: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });
    cache.refreshFromIssue('/ws', {
      id: 'UI-2',
      title: 'old title',
      dependencies: [{ id: 'UI-1', dependency_type: 'blocks' }]
    });

    cache.expire('/ws', 'UI-1');
    const during_refresh = cache.titlesFor('/ws', ['UI-2']);
    bd.release();
    await bd.settled();

    expect(during_refresh).toEqual({ 'UI-2': 'old title' });
    expect(cache.titlesFor('/ws', ['UI-2'])).toEqual({ 'UI-2': 'new title' });
    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });

  test('expires only dependent records in the written workspace', async () => {
    const bd = fakeBd({ 'UI-2': 'dependent' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });
    const dependent = {
      id: 'UI-2',
      title: 'dependent',
      dependencies: [{ id: 'UI-1', dependency_type: 'blocks' }]
    };
    cache.refreshFromIssue('/ws', dependent);
    cache.refreshFromIssue('/other', dependent);
    cache.refreshFromIssue('/ws', { id: 'UI-3', title: 'unrelated' });

    cache.expire('/ws/', 'UI-1');
    cache.titlesFor('/other', ['UI-2']);
    cache.titlesFor('/ws', ['UI-3', 'UI-2']);
    await bd.settled();

    expect(bd.runJson.mock.calls.map((call) => call[1][1])).toEqual(['UI-2']);
    expect(cache.blockedByFor('/other', ['UI-2'])).toEqual({
      'UI-2': ['UI-1']
    });
    expect(cache.blockedByFor('/ws', ['UI-2'])).toEqual({ 'UI-2': [] });
  });

  test('rejects a dependent lookup started before the blocker write', async () => {
    let clock = 1000;
    const beads = {
      'UI-2': {
        title: 'dependent',
        dependencies: [
          { id: 'UI-1', dependency_type: 'blocks', status: 'open' }
        ]
      }
    };
    const bd = fakeBd(beads, { deferred: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      positive_ttl_ms: 100,
      now: () => clock
    });
    cache.refreshFromIssue('/ws', { id: 'UI-2', ...beads['UI-2'] });
    clock += 100;
    cache.blockedByFor('/ws', ['UI-2']);

    beads['UI-2'] = { title: 'dependent', dependencies: [] };
    cache.expire('/ws', 'UI-1');
    bd.release();
    await bd.settled();
    cache.blockedByFor('/ws', ['UI-2']);
    bd.release();
    await bd.settled();

    expect(cache.blockedByFor('/ws', ['UI-2'])).toEqual({ 'UI-2': [] });
    expect(bd.runJson).toHaveBeenCalledTimes(2);
  });

  test('retries a failed dependent refresh after a blocker write', async () => {
    let clock = 1000;
    /** @type {Record<string, string>} */
    const beads = {};
    const bd = fakeBd(beads);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      positive_ttl_ms: 100,
      now: () => clock
    });
    cache.refreshFromIssue('/ws', {
      id: 'UI-2',
      title: 'dependent',
      dependencies: [{ id: 'UI-1', dependency_type: 'blocks' }]
    });
    clock += 100;
    cache.blockedByFor('/ws', ['UI-2']);
    await bd.settled();

    beads['UI-2'] = 'dependent';
    cache.expire('/ws', 'UI-1');
    cache.blockedByFor('/ws', ['UI-2']);
    await bd.settled();

    expect(cache.blockedByFor('/ws', ['UI-2'])).toEqual({ 'UI-2': [] });
    expect(bd.runJson).toHaveBeenCalledTimes(2);
  });
});

describe('worker title cache — ensureTitle (UI-vb0t)', () => {
  test('resolves a cold miss by filling it instead of omitting it', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    const title = await cache.ensureTitle('/ws', 'UI-1');

    expect(title).toBe('첫 제목');
    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });

  test('answers a cache hit without touching bd', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    await cache.ensureTitle('/ws', 'UI-1');
    const again = await cache.ensureTitle('/ws', 'UI-1');

    expect(again).toBe('첫 제목');
    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });

  test('returns null for an unreadable bead', async () => {
    const bd = fakeBd({});
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    const title = await cache.ensureTitle('/ws', 'UI-1');

    expect(title).toBeNull();
  });

  test('returns null without re-running bd inside the negative TTL', async () => {
    const bd = fakeBd({}, { unreadable: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      negative_ttl_ms: 500,
      now: () => 1000
    });

    await cache.ensureTitle('/ws', 'UI-1');
    const again = await cache.ensureTitle('/ws', 'UI-1');

    expect(again).toBeNull();
    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });

  test('retries once the negative TTL expires', async () => {
    let clock = 1000;
    const bd = fakeBd({}, { unreadable: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      negative_ttl_ms: 500,
      now: () => clock
    });

    await cache.ensureTitle('/ws', 'UI-1');
    clock = 2000;
    await cache.ensureTitle('/ws', 'UI-1');

    expect(bd.runJson).toHaveBeenCalledTimes(2);
  });

  test('shares one bd call with a snapshot lookup already in flight', async () => {
    const bd = fakeBd({ 'UI-1': '한 번만' }, { deferred: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    cache.titlesFor('/ws', ['UI-1']);
    const pending = cache.ensureTitle('/ws', 'UI-1');
    bd.release();

    expect(await pending).toBe('한 번만');
    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });

  test('collapses concurrent ensureTitle calls into one bd call', async () => {
    const bd = fakeBd({ 'UI-1': '한 번만' }, { deferred: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    const both = Promise.all([
      cache.ensureTitle('/ws', 'UI-1'),
      cache.ensureTitle('/ws', 'UI-1')
    ]);
    await vi.waitFor(() => expect(bd.runJson).toHaveBeenCalledTimes(1));
    bd.release();

    expect(await both).toEqual(['한 번만', '한 번만']);
    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });

  test('fans out once when it joins a snapshot lookup already in flight', async () => {
    const bd = fakeBd({ 'UI-1': '한 번만' }, { deferred: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });
    const onFilled = vi.fn();
    cache.setOnFilled(onFilled);

    cache.titlesFor('/ws', ['UI-1']);
    const pending = cache.ensureTitle('/ws', 'UI-1');
    bd.release();
    await pending;
    await bd.settled();

    expect(onFilled).toHaveBeenCalledTimes(1);
  });

  test('fans out once for concurrent ensureTitle callers', async () => {
    const bd = fakeBd({ 'UI-1': '한 번만' }, { deferred: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });
    const onFilled = vi.fn();
    cache.setOnFilled(onFilled);

    const both = Promise.all([
      cache.ensureTitle('/ws', 'UI-1'),
      cache.ensureTitle('/ws', 'UI-1')
    ]);
    await vi.waitFor(() => expect(bd.runJson).toHaveBeenCalledTimes(1));
    bd.release();
    await both;

    expect(onFilled).toHaveBeenCalledTimes(1);
  });

  test('feeds a title it warmed to the snapshot fanout', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });
    const onFilled = vi.fn();
    cache.setOnFilled(onFilled);

    await cache.ensureTitle('/ws', 'UI-1');

    expect(onFilled).toHaveBeenCalledWith('/ws');
    expect(cache.titlesFor('/ws', ['UI-1'])).toEqual({ 'UI-1': '첫 제목' });
  });

  test('returns null for an empty bead id without running bd', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson)
    });

    const title = await cache.ensureTitle('/ws', '');

    expect(title).toBeNull();
    expect(bd.runJson).not.toHaveBeenCalled();
  });
});

describe('bead timestamps + positive TTL (UI-d7pw §4.3/§4.4)', () => {
  /**
   * A `bd show` stub answering full bead records, with a mutable payload so a
   * refresh can observe a changed `updated_at`.
   *
   * @param {Record<string, any>} beads
   */
  function fakeBeads(beads) {
    const runJson = vi.fn(
      (/** @type {string} */ _family, /** @type {string[]} */ args) => {
        const bead_id = args[1];
        const bead = beads[bead_id];
        if (!bead) {
          return Promise.resolve({
            ok: false,
            error: { code: 'bd_exit_error', message: 'not found' }
          });
        }
        return Promise.resolve({
          ok: true,
          protocol: { format: 'bare', schema_version: null },
          data: { id: bead_id, ...bead }
        });
      }
    );
    return runJson;
  }

  test('carries created_at and updated_at alongside the title', async () => {
    const runJson = fakeBeads({
      'UI-1': { title: 't', created_at: 100, updated_at: 200 }
    });
    const cache = createTitleCache({ runJson: /** @type {any} */ (runJson) });

    cache.titlesFor('/ws', ['UI-1']);
    await cache.ensureTitle('/ws', 'UI-1');

    expect(cache.timesFor('/ws', ['UI-1'])).toEqual({
      'UI-1': { created_at: 100, updated_at: 200 }
    });
  });

  test('omits a cold miss from timesFor', () => {
    const cache = createTitleCache({
      runJson: /** @type {any} */ (fakeBeads({}))
    });

    expect(cache.timesFor('/ws', ['UI-1'])).toEqual({});
  });

  test('costs one bd call for the title and the timestamps together', async () => {
    const runJson = fakeBeads({
      'UI-1': { title: 't', created_at: 1, updated_at: 2 }
    });
    const cache = createTitleCache({ runJson: /** @type {any} */ (runJson) });

    await cache.ensureTitle('/ws', 'UI-1');
    cache.titlesFor('/ws', ['UI-1']);
    cache.timesFor('/ws', ['UI-1']);

    expect(runJson).toHaveBeenCalledTimes(1);
  });

  test('serves a fresh hit without re-reading bd', async () => {
    let clock = 1000;
    const runJson = fakeBeads({
      'UI-1': { title: 't', created_at: 1, updated_at: 2 }
    });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (runJson),
      now: () => clock
    });

    await cache.ensureTitle('/ws', 'UI-1');
    clock += 60_000;
    cache.titlesFor('/ws', ['UI-1']);

    expect(runJson).toHaveBeenCalledTimes(1);
  });

  test('serves the stale value AND refreshes on an expired hit', async () => {
    let clock = 1000;
    const beads = {
      'UI-1': { title: 'old', created_at: 1, updated_at: 2 }
    };
    const runJson = fakeBeads(beads);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (runJson),
      now: () => clock
    });
    await cache.ensureTitle('/ws', 'UI-1');
    beads['UI-1'] = { title: 'new', created_at: 1, updated_at: 9 };
    clock += 6 * 60_000;

    const served = cache.titlesFor('/ws', ['UI-1']);
    await vi.waitFor(() =>
      expect(cache.timesFor('/ws', ['UI-1'])).toEqual({
        'UI-1': { created_at: 1, updated_at: 9 }
      })
    );

    expect(served).toEqual({ 'UI-1': 'old' });
  });

  test('keeps the stale value when the refresh fails', async () => {
    let clock = 1000;
    /** @type {Record<string, any>} */
    const beads = { 'UI-1': { title: 'old', created_at: 1, updated_at: 2 } };
    const runJson = fakeBeads(beads);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (runJson),
      now: () => clock
    });
    await cache.ensureTitle('/ws', 'UI-1');
    delete beads['UI-1'];
    clock += 6 * 60_000;

    cache.titlesFor('/ws', ['UI-1']);
    await vi.waitFor(() => expect(runJson).toHaveBeenCalledTimes(2));

    expect(cache.titlesFor('/ws', ['UI-1'])).toEqual({ 'UI-1': 'old' });
  });

  test('awaits the refresh in ensureTitle on an expired hit', async () => {
    let clock = 1000;
    /** @type {Record<string, any>} */
    const beads = { 'UI-1': { title: 'old', created_at: 1, updated_at: 2 } };
    const runJson = fakeBeads(beads);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (runJson),
      now: () => clock
    });
    await cache.ensureTitle('/ws', 'UI-1');
    beads['UI-1'] = { title: 'new', created_at: 1, updated_at: 9 };
    clock += 6 * 60_000;

    const title = await cache.ensureTitle('/ws', 'UI-1');

    expect(title).toBe('new');
  });

  test('returns the stale title from ensureTitle when the refresh fails', async () => {
    let clock = 1000;
    /** @type {Record<string, any>} */
    const beads = { 'UI-1': { title: 'old', created_at: 1, updated_at: 2 } };
    const runJson = fakeBeads(beads);
    const cache = createTitleCache({
      runJson: /** @type {any} */ (runJson),
      now: () => clock
    });
    await cache.ensureTitle('/ws', 'UI-1');
    delete beads['UI-1'];
    clock += 6 * 60_000;

    const title = await cache.ensureTitle('/ws', 'UI-1');

    expect(title).toBe('old');
  });

  test('drops a timestamp shape the client cannot format', async () => {
    const runJson = fakeBeads({
      'UI-1': { title: 't', created_at: {}, updated_at: '2026-07-28' }
    });
    const cache = createTitleCache({ runJson: /** @type {any} */ (runJson) });

    await cache.ensureTitle('/ws', 'UI-1');

    expect(cache.timesFor('/ws', ['UI-1'])).toEqual({
      'UI-1': { created_at: null, updated_at: '2026-07-28' }
    });
  });
});

describe('worker title cache — workflow projection (UI-eey2 §9.2)', () => {
  test('carries the enrich result from the same bd show fill', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const enrichWorkflow = vi.fn(() => ({ route: 'spec_backed', stages: {} }));
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: /** @type {any} */ (enrichWorkflow)
    });

    expect(cache.workflowFor('/ws', ['UI-1'])).toEqual({});

    await vi.waitFor(() =>
      expect(cache.workflowFor('/ws', ['UI-1'])).toEqual({
        'UI-1': { route: 'spec_backed', stages: {} }
      })
    );
    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });

  test('projects null when the enrich throws', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: () => {
        throw new Error('git probe failed');
      }
    });

    cache.workflowFor('/ws', ['UI-1']);

    await vi.waitFor(() =>
      expect(cache.workflowFor('/ws', ['UI-1'])).toEqual({ 'UI-1': null })
    );
    expect(cache.titlesFor('/ws', ['UI-1'])).toEqual({ 'UI-1': '첫 제목' });
  });

  test('omits a bead whose record has not landed yet', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: () => ({ route: 'quick_fix' })
    });

    cache.workflowFor('/ws', ['UI-1', 'UI-missing']);
    await bd.settled();

    expect(cache.workflowFor('/ws', ['UI-1', 'UI-missing'])).toEqual({
      'UI-1': { route: 'quick_fix' }
    });
  });

  test('refills the workflow after expire', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    let route = 'spec_backed';
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: () => ({ route })
    });
    await vi.waitFor(() =>
      expect(cache.workflowFor('/ws', ['UI-1'])).toEqual({
        'UI-1': { route: 'spec_backed' }
      })
    );

    route = 'full_plan';
    cache.expire('/ws', 'UI-1');

    expect(cache.workflowFor('/ws', ['UI-1'])).toEqual({});
    await vi.waitFor(() =>
      expect(cache.workflowFor('/ws', ['UI-1'])).toEqual({
        'UI-1': { route: 'full_plan' }
      })
    );
    expect(bd.runJson).toHaveBeenCalledTimes(2);
  });

  test('ignores an expire with no bead id', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: () => ({ route: 'quick_fix' })
    });
    await vi.waitFor(() =>
      expect(cache.workflowFor('/ws', ['UI-1'])).toEqual({
        'UI-1': { route: 'quick_fix' }
      })
    );

    cache.expire('/ws', '');

    expect(cache.workflowFor('/ws', ['UI-1'])).toEqual({
      'UI-1': { route: 'quick_fix' }
    });
  });

  test('lands a workflow through refreshFromIssue without a bd call', () => {
    const bd = fakeBd({});
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: (/** @type {any} */ issue) => ({
        route: issue.metadata.route
      })
    });

    cache.refreshFromIssue('/ws', {
      id: 'UI-9',
      title: '읽기 되받기',
      metadata: { route: 'full_plan' }
    });

    expect(cache.workflowFor('/ws', ['UI-9'])).toEqual({
      'UI-9': { route: 'full_plan' }
    });
    expect(bd.runJson).not.toHaveBeenCalled();
  });

  test('passes the resolved workspace root to the enrich', async () => {
    const bd = fakeBd({ 'UI-1': '첫 제목' });
    const enrichWorkflow = vi.fn(() => ({ route: 'quick_fix' }));
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: /** @type {any} */ (enrichWorkflow)
    });

    cache.workflowFor('/ws/repo', ['UI-1']);
    await bd.settled();

    expect(enrichWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'UI-1' }),
      '/ws/repo'
    );
  });
});

describe('execution pin projection (UI-q1tg §3.1)', () => {
  test('keeps only the execution setting keys of the metadata', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '핀 있는 이슈',
      metadata: {
        impl_runtime: 'codex',
        impl_model: 'gpt-5',
        impl_dispatch: 'worker',
        orchestration_effort: 'high',
        route: 'spec_backed',
        plan_path: 'docs/plans/thing.md',
        blocked_reason: '선행 대기'
      }
    });

    const out = cache.execPinFor('/ws', ['UI-1']);

    expect(out).toEqual({
      'UI-1': {
        impl_runtime: 'codex',
        impl_model: 'gpt-5',
        impl_dispatch: 'worker',
        orchestration_effort: 'high'
      }
    });
  });

  test('keeps the account pins in the projection (UI-01wh §3.1)', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '계정 핀 이슈',
      metadata: {
        claude_account: 'one@example.com',
        codex_account: 'acct-1',
        route: 'spec_backed'
      }
    });

    const out = cache.execPinFor('/ws', ['UI-1']);

    expect(out).toEqual({
      'UI-1': { claude_account: 'one@example.com', codex_account: 'acct-1' }
    });
  });

  test('keeps the chip identity keys in the projection', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '칩이 적용된 이슈',
      metadata: {
        applied_exec_preset: '97bd55f4-3bf5-41d7-9107-721e6a3d43b7',
        chip_preset_source: 'complex',
        complex_reason: 'hard_diagnosis'
      }
    });

    const out = cache.execPinFor('/ws', ['UI-1']);

    expect(out).toEqual({
      'UI-1': {
        applied_exec_preset: '97bd55f4-3bf5-41d7-9107-721e6a3d43b7',
        chip_preset_source: 'complex'
      }
    });
  });

  test('projects an empty pin for a bead that pins nothing', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '핀 없는 이슈',
      metadata: { route: 'quick_fix' }
    });

    const out = cache.execPinFor('/ws', ['UI-1']);

    expect(out).toEqual({ 'UI-1': {} });
  });

  test('omits a bead whose record has not landed yet', async () => {
    const bd = fakeBd({
      'UI-1': { title: '첫 제목', metadata: { impl_model: 'opus' } }
    });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: () => null
    });

    cache.execPinFor('/ws', ['UI-1', 'UI-missing']);
    await bd.settled();

    expect(cache.execPinFor('/ws', ['UI-1', 'UI-missing'])).toEqual({
      'UI-1': { impl_model: 'opus' }
    });
  });

  test('preserves the pin without adding a bd call', async () => {
    const bd = fakeBd({
      'UI-1': { title: '첫 제목', metadata: { impl_runtime: 'claude' } }
    });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: () => null
    });

    cache.titlesFor('/ws', ['UI-1']);
    await bd.settled();
    cache.execPinFor('/ws', ['UI-1']);
    await bd.settled();

    expect(cache.execPinFor('/ws', ['UI-1'])).toEqual({
      'UI-1': { impl_runtime: 'claude' }
    });
    expect(bd.runJson).toHaveBeenCalledTimes(1);
  });
});

describe('scope artifacts projection (UI-qm12 §4.2)', () => {
  test('projects the native spec path as the only artifact', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '스펙만 있는 이슈',
      spec_id: 'docs/specs/thing.md'
    });

    const out = cache.scopeArtifactsFor('/ws', ['UI-1']);

    expect(out).toEqual({ 'UI-1': ['docs/specs/thing.md'] });
  });

  test('adds the pinned plan path after the spec path', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '계획까지 있는 이슈',
      spec_id: 'docs/specs/thing.md',
      metadata: { plan_path: 'docs/plans/thing.md' }
    });

    const out = cache.scopeArtifactsFor('/ws', ['UI-1']);

    expect(out).toEqual({
      'UI-1': ['docs/specs/thing.md', 'docs/plans/thing.md']
    });
  });

  test('omits a bead that declares no spec', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-2',
      title: '빠른 수정',
      metadata: { route: 'quick_fix' }
    });

    const out = cache.scopeArtifactsFor('/ws', ['UI-2']);

    expect(out).toEqual({});
  });

  test('ignores a differing metadata spec_id and projects the native path', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '스펙 포인터가 어긋난 이슈',
      spec_id: 'docs/specs/native.md',
      metadata: { spec_id: 'docs/specs/legacy.md' }
    });

    const out = cache.scopeArtifactsFor('/ws', ['UI-1']);

    expect(out).toEqual({ 'UI-1': ['docs/specs/native.md'] });
  });

  test('ignores a non-string plan path', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '망가진 계획 핀',
      spec_id: 'docs/specs/thing.md',
      metadata: { plan_path: 7 }
    });

    const out = cache.scopeArtifactsFor('/ws', ['UI-1']);

    expect(out).toEqual({ 'UI-1': ['docs/specs/thing.md'] });
  });

  test('reads the spec path off the same bd fill as the title', async () => {
    const bd = fakeBd({
      'UI-1': { title: '적재된 이슈', spec_id: 'docs/specs/thing.md' }
    });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: () => null
    });

    cache.scopeArtifactsFor('/ws', ['UI-1']);
    await bd.settled();

    expect(cache.scopeArtifactsFor('/ws', ['UI-1'])).toEqual({
      'UI-1': ['docs/specs/thing.md']
    });
  });
});

describe('title cache description scope (UI-f1qy §4.2)', () => {
  test('returns the paths the description section declares', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-2',
      title: '빠른 수정',
      description: ['설명', '', '## scope', '- server/worker/'].join('\n'),
      metadata: { route: 'quick_fix' }
    });

    const out = cache.descriptionScopeFor('/ws', ['UI-2']);

    expect(out).toEqual({ 'UI-2': ['server/worker/'] });
  });

  test('keeps an empty section as an empty declaration', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-2',
      title: '빈 선언',
      description: '## scope\n',
      metadata: { route: 'quick_fix' }
    });

    const out = cache.descriptionScopeFor('/ws', ['UI-2']);

    expect(out).toEqual({ 'UI-2': [] });
  });

  test('omits a bead whose description declares no section', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-2',
      title: '선언 없음',
      description: '그냥 설명',
      metadata: { route: 'quick_fix' }
    });

    const out = cache.descriptionScopeFor('/ws', ['UI-2']);

    expect(out).toEqual({});
  });

  test('omits a bead whose record has not landed', () => {
    const bd = fakeBd({}, { deferred: true });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: () => null
    });

    const out = cache.descriptionScopeFor('/ws', ['UI-9']);

    expect(out).toEqual({});
  });

  test('reads the section off the same bd fill as the title', async () => {
    const bd = fakeBd({
      'UI-2': {
        title: '적재된 빠른 수정',
        description: '## scope\n- app/views/'
      }
    });
    const cache = createTitleCache({
      runJson: /** @type {any} */ (bd.runJson),
      enrichWorkflow: () => null
    });

    cache.descriptionScopeFor('/ws', ['UI-2']);
    await bd.settled();

    expect(cache.descriptionScopeFor('/ws', ['UI-2'])).toEqual({
      'UI-2': ['app/views/']
    });
  });

  test('replaces the declaration on a mutation readback', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-2',
      title: '빠른 수정',
      description: '## scope\n- server/worker/'
    });

    cache.refreshFromIssue('/ws', {
      id: 'UI-2',
      title: '빠른 수정',
      description: '## scope\n- app/views/'
    });

    expect(cache.descriptionScopeFor('/ws', ['UI-2'])).toEqual({
      'UI-2': ['app/views/']
    });
  });
});

describe('overlay issue fields (UI-yvhx)', () => {
  test('projects priority, the discovered-from id and the judged complex reason', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '복잡한 이슈',
      priority: 1,
      labels: ['complex', 'frontend'],
      metadata: { complex_reason: 'hard_diagnosis+made_up' },
      dependencies: [
        { id: 'UI-0', dependency_type: 'blocks' },
        { id: 'UI-origin', dependency_type: 'discovered-from' }
      ]
    });

    const out = cache.overlayFieldsFor('/ws', ['UI-1']);

    expect(out).toEqual({
      'UI-1': {
        priority: 1,
        from_id: 'UI-origin',
        complex_reason: 'hard_diagnosis'
      }
    });
  });

  test('drops the complex reason when the complex label is missing', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '라벨 없는 이슈',
      priority: 2,
      labels: ['frontend'],
      metadata: { complex_reason: 'hard_diagnosis' }
    });

    const out = cache.overlayFieldsFor('/ws', ['UI-1']);

    expect(out).toEqual({ 'UI-1': { priority: 2 } });
  });

  test('projects the issue type of the same bd show record (UI-f2sy §6.1)', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '타입 있는 이슈',
      issue_type: 'bug'
    });

    const out = cache.overlayFieldsFor('/ws', ['UI-1']);

    expect(out).toEqual({ 'UI-1': { issue_type: 'bug' } });
  });

  test('omits an empty issue type (UI-f2sy §6.1)', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '타입 없는 이슈',
      issue_type: '',
      priority: 2
    });

    const out = cache.overlayFieldsFor('/ws', ['UI-1']);

    expect(out).toEqual({ 'UI-1': { priority: 2 } });
  });

  test('omits a bead that has none of the fields and a cold miss', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', { id: 'UI-1', title: '평범한 이슈' });

    const out = cache.overlayFieldsFor('/ws', ['UI-1', 'UI-cold']);

    expect(out).toEqual({});
  });

  test('projects the judged session_preferred_reason and the written exec_lane (UI-refs §3.3)', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '세션 권장 이슈',
      labels: ['session-preferred'],
      metadata: {
        session_preferred_reason: 'external_roundtrip',
        exec_lane: 'session'
      }
    });

    const out = cache.overlayFieldsFor('/ws', ['UI-1']);

    expect(out).toEqual({
      'UI-1': {
        session_preferred_reason: 'external_roundtrip',
        exec_lane: 'session'
      }
    });
  });

  test('drops the session_preferred_reason when the label is missing (UI-refs §3.3)', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '라벨 없는 이슈',
      priority: 2,
      metadata: { session_preferred_reason: 'external_roundtrip' }
    });

    const out = cache.overlayFieldsFor('/ws', ['UI-1']);

    expect(out).toEqual({ 'UI-1': { priority: 2 } });
  });

  test('keeps exec_lane and session_preferred_reason out of the execution pin (UI-refs §3.3)', () => {
    const cache = createTitleCache({ enrichWorkflow: () => null });
    cache.refreshFromIssue('/ws', {
      id: 'UI-1',
      title: '세션 권장 이슈',
      labels: ['session-preferred'],
      metadata: {
        impl_runtime: 'codex',
        session_preferred_reason: 'external_roundtrip',
        exec_lane: 'session'
      }
    });

    const out = cache.execPinFor('/ws', ['UI-1']);

    expect(out).toEqual({ 'UI-1': { impl_runtime: 'codex' } });
  });
});
