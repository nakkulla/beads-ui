/** @vitest-environment node */
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  NOW,
  WS,
  drawBothTabs,
  fixture,
  rawQueue,
  row,
  tmp_root
} from './card-parity-fixture.js';

const { relocationFixture } =
  await import('../../../server/routes/relocation-fixture.js');
const { __resetWorkerRuntimeForTest } =
  await import('../../../server/worker/runtime.js');
const { laneOccupiedByOther, activeLaneLineages } =
  await import('../../../server/worker/scheduler.js');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function startingQueue() {
  const raw = rawQueue();
  return {
    ...raw,
    queue: [{ bead_id: 'R-1', added_at: 5 }, ...raw.queue],
    attempts: { 'att-r1': raw.attempts['att-r1'] },
    pr_wait: [],
    merge_shelved: {},
    cleanup_failed: {}
  };
}

/** @param {string} selector
 * @param {ParentNode} [scope] */
function element(selector, scope = document) {
  const el = scope.querySelector(selector);
  if (!(el instanceof HTMLElement)) {
    throw new Error(selector);
  }
  return el;
}

/** @param {HTMLElement} board
 * @param {boolean} [reverse] */
async function preview(board, reverse = false) {
  element('.queue-relocate', board).click();
  await vi.waitFor(() => element('[data-relocate-id="R-1"]'));
  for (const id of reverse ? ['C-1', 'R-1'] : ['R-1', 'C-1']) {
    element('[data-relocate-id="' + id + '"]').click();
  }
  if (reverse) {
    element('.relocate-up:not(:disabled)').click();
  }
  const lane = /** @type {HTMLSelectElement} */ (element('.relocate-lane'));
  lane.value = 's1';
  lane.dispatchEvent(new Event('change', { bubbles: true }));
  element('.relocate-preview').click();
  expect(element('.relocate-after').textContent).toMatch(/R-1.*C-1/s);
}

function command() {
  return {
    root_dir: WS,
    expected_revision: 7,
    lane: 's1',
    members: [
      {
        bead_id: 'R-1',
        from: 'running',
        lane: 'parallel',
        attempt_id: 'att-r1'
      },
      { bead_id: 'C-1', from: 'new' }
    ],
    index: 0
  };
}

test('hides relocation in both boards when the queue is empty', async () => {
  const empty = { ...startingQueue(), queue: [], attempts: {} };

  const { worker, monitor } = await drawBothTabs(undefined, empty);

  for (const board of [worker, monitor]) {
    expect(board.querySelector('.queue-relocate')).toBeNull();
  }
});

test('reports a confirmed apply when the follow-up read fails', async () => {
  const { worker } = await drawBothTabs(undefined, startingQueue());
  __resetWorkerRuntimeForTest();
  const before = (await relocationFixture(WS, startingQueue()).request()).data;
  let posted = false;
  vi.stubGlobal(
    'fetch',
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      if (init?.method === 'POST') {
        posted = true;
        return Response.json({ ok: true, applied: true, revision: 8 });
      }
      if (posted) {
        throw new TypeError('network down');
      }
      return Response.json(before);
    }
  );

  await preview(worker);
  element('.relocate-apply').click();

  await vi.waitFor(() =>
    expect(element('.relocate-result').textContent).toContain('레인 변경 완료')
  );
}, 20000);

test('shows the same relocation in both boards', async () => {
  vi.stubGlobal('innerWidth', 390);
  const { worker, monitor } = await drawBothTabs(undefined, startingQueue());
  __resetWorkerRuntimeForTest();
  const queue = relocationFixture(WS, startingQueue());
  const before = (await queue.request()).data;
  /** @type {unknown[]} */
  const posts = [];
  let reads = 0;
  vi.stubGlobal(
    'fetch',
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      if (init?.method === 'POST') {
        expect(url).toBe('/api/worker/queue/relocate');
        posts.push(JSON.parse(String(init.body)));
        return Response.json({
          conflict: true,
          applied: false,
          reason: 'lane_occupied',
          bead_ids: ['S-1']
        });
      }
      reads++;
      return Response.json(
        reads % 2
          ? before
          : {
              ...before,
              revision: 8,
              running: before.running.map((/** @type {any} */ r) => ({
                ...r,
                serial_lane_id: 's1'
              }))
            }
      );
    }
  );

  for (const board of [worker, monitor]) {
    await preview(board, true);
    const apply = element('.relocate-apply');
    apply.click();
    apply.click();
    await vi.waitFor(() =>
      expect(element('.relocate-result').textContent).toMatch(
        /S-1.*R-1.*직렬 1/s
      )
    );
    element('.relocate-close').click();
    expect(document.activeElement).toBe(element('.queue-relocate', board));
    element('.queue-relocate', board).click();
    element('dialog.queue-relocation').dispatchEvent(
      new Event('cancel', { cancelable: true })
    );
    expect(document.activeElement).toBe(element('.queue-relocate', board));
    reads = 0;
  }

  expect(posts).toEqual([command(), command()]);
}, 20000);

test('applies the same order through command and boards', async () => {
  fixture.extra_rows.push(
    row('P-9', {
      dependencies: [{ issue_id: 'P-9', depends_on_id: 'C-1', type: 'blocks' }]
    })
  );
  const { worker, monitor } = await drawBothTabs(undefined, startingQueue());
  // vi.waitFor advances the fixture clock while the boards open their dialogs.
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  /** @type {unknown[]} */
  const results = [];
  for (const board of [null, worker, monitor]) {
    __resetWorkerRuntimeForTest();
    vi.stubEnv(
      'XDG_STATE_HOME',
      path.join(tmp_root, 'queue-' + results.length)
    );
    const queue = relocationFixture(WS, startingQueue());
    if (board) {
      let sends = 0;
      vi.stubGlobal(
        'fetch',
        async (/** @type {string} */ _url, /** @type {RequestInit} */ init) => {
          if (init?.method === 'POST') {
            sends++;
            await queue.request(JSON.parse(String(init.body)));
            throw new Error('lost response');
          }
          return Response.json((await queue.request()).data);
        }
      );
      await preview(board);
      element('.relocate-apply').click();
      await vi.waitFor(() =>
        expect(element('.relocate-result').textContent).toContain('자리 확인')
      );
      element('.relocate-close').click();
      expect(sends).toBe(1);
    } else {
      expect(await queue.post(command())).toMatchObject({ applied: true });
    }
    const snapshot = (await queue.request()).data;
    results.push(snapshot);
    expect(snapshot.running).toEqual([
      { bead_id: 'R-1', serial_lane_id: 's1' }
    ]);
    expect(snapshot.attempts).toEqual([
      {
        bead_id: 'R-1',
        attempt_id: 'att-r1',
        kind: 'implementation',
        status: 'running'
      }
    ]);
    expect(
      laneOccupiedByOther(activeLaneLineages(queue.snapshot()), 's1', 'C-1')
    ).toBe(true);
    const release = await queue.post({
      lane: 'parallel',
      members: [{ ...command().members[0], lane: 's1' }]
    });

    expect(release.applied).toBe(true);
    expect(
      laneOccupiedByOther(activeLaneLineages(queue.snapshot()), 's1', 'C-1')
    ).toBe(false);
    expect(queue.snapshot().serial_lanes[0].entries[0].bead_id).toBe('C-1');
    expect(
      await queue.post({
        lane: 's1',
        index: 0,
        members: [
          { bead_id: 'P-9', from: 'new' },
          { bead_id: 'C-1', from: 'waiting', index: 0, lane: 's1' }
        ]
      })
    ).toMatchObject({ reason: 'dependency_conflict' });
  }
  expect(results[1]).toEqual(results[0]);
  expect(results[2]).toEqual(results[0]);
}, 20000);
