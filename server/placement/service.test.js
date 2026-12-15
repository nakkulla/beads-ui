import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { publish, sharedFixture } from '../../test/shared-group.js';
import * as visibility from '../worker/foreign-blocker-status.js';
import { sharedSnapshot } from '../worker/shared-snapshot.js';
import * as snapshots from '../workspace-snapshot-runtime.js';
import { createJevClient, createJevKeySource } from './jev-client.js';
import { createPairCache } from './pair-cache.js';
import {
  BATCH_DELAY_MS,
  FAILURE_BACKOFF_MS,
  FOUNDATION_QUESTION_VERSION,
  JEV_MODEL,
  KEY_RECHECK_MS,
  PLACEMENT_PREFER_QUESTION,
  PLACEMENT_QUESTION
} from './question.js';
import { createPlacementService, isPlaceableCandidate } from './service.js';
import { createSpecSectionCache } from './spec-sections.js';
import { projectStatus } from './wire.js';

const WS = '/tmp/example-workspace/placement-service';
const KEY = 'fixture-key-not-real';

/** @type {string} */
let dir;

/** @type {ReturnType<typeof createPairCache>[]} */
const pair_caches = [];

beforeEach(() => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-placement-service-'));
});

afterEach(async () => {
  for (const cache of pair_caches.splice(0)) {
    await cache.flush();
  }
  vi.useRealTimers();
  removeTempDir(dir);
});

/**
 * @returns {Record<string, any>}
 */
function validAnswer() {
  return {
    model: JEV_MODEL,
    answers: {
      [PLACEMENT_QUESTION]: {
        choice: 'independent',
        confidence: 0.9,
        probabilities: {
          independent: 0.9,
          a_first: 0.05,
          b_first: 0.03,
          conflict: 0.02,
          merge_only: 0
        }
      },
      [PLACEMENT_PREFER_QUESTION]: {
        choice: 'b_better_first',
        confidence: 0.75,
        probabilities: {
          a_better_first: 0.05,
          b_better_first: 0.75,
          no_preference: 0.2
        }
      }
    }
  };
}

/**
 * A fetch fixture answering every call with a valid answer.
 */
function answeringFetch() {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => validAnswer()
  }));
}

/**
 * @param {string} id
 * @param {string} [description]
 */
function row(id, description = `${id} 본문`) {
  return {
    id,
    title: `${id} 제목`,
    issue_type: 'task',
    description,
    metadata: { route: 'quick_fix' },
    updated_at: 1,
    closed_at: null
  };
}

/**
 * @param {Record<string, any>} rows
 */
function rowMap(rows) {
  return new Map(Object.entries(rows));
}

/**
 * @param {{ fetch?: any, keys?: any, file?: string, specSections?: import('./service.js').PlacementServiceOptions['specSections'] }} [options]
 */
function serviceWith(options = {}) {
  const pairCache = createPairCache({
    file: options.file || path.join(dir, 'cache.json')
  });
  pair_caches.push(pairCache);
  pairCache.load();
  const callLog = { append: vi.fn(async () => {}) };
  const keys =
    options.keys ||
    createJevKeySource({
      env: { TYPESAFE_API_KEY: KEY },
      resolveDotfilesRoot: async () => null
    });
  const fetch = options.fetch || answeringFetch();
  const service = createPlacementService({
    client: createJevClient({ fetch, keys }),
    pairCache,
    specSections: options.specSections || {
      peek: () => ({ state: 'miss' }),
      fill: async () => {},
      onFilled: () => () => {}
    },
    callLog: /** @type {any} */ (callLog)
  });
  return { service, fetch, pairCache, callLog };
}

/**
 * @param {string[]} candidates
 * @param {string[]} members
 * @param {Map<string, any>} rows
 * @param {Partial<import('./service.js').ProjectInput>} [overrides]
 * @returns {import('./service.js').ProjectInput}
 */
function input(candidates, members, rows, overrides = {}) {
  return {
    candidates,
    members,
    blocked_by: {},
    scopes: {},
    lane_edges: [],
    rows,
    ...overrides
  };
}

const OBSERVE = { observe: true };

describe('placement schedule', () => {
  test('gathers changes for 3 seconds before one computation', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({
      'UI-1': row('UI-1'),
      'UI-2': row('UI-2'),
      'UI-3': row('UI-3')
    });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS - 1);
    service.project(WS, input(['UI-1'], ['UI-2', 'UI-3'], rows), OBSERVE);

    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS - 1);
    const before = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    await service.idle();

    expect(before).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('runs at most two calls at once', async () => {
    /** @type {Array<() => void>} */
    const release = [];
    const fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          release.push(() =>
            resolve({ ok: true, status: 200, json: async () => validAnswer() })
          );
        })
    );
    const { service } = serviceWith({ fetch });
    const rows = rowMap({
      'UI-1': row('UI-1'),
      'UI-2': row('UI-2'),
      'UI-3': row('UI-3'),
      'UI-4': row('UI-4')
    });
    service.project(
      WS,
      input(['UI-1'], ['UI-2', 'UI-3', 'UI-4'], rows),
      OBSERVE
    );
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    const at_first = fetch.mock.calls.length;

    release[0]();
    await vi.advanceTimersByTimeAsync(0);

    expect(at_first).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test('never asks about a pair a fixed condition decides', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(
      WS,
      input(['UI-1'], ['UI-2'], rows, { blocked_by: { 'UI-1': ['UI-2'] } }),
      OBSERVE
    );

    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);

    expect(fetch).not.toHaveBeenCalled();
  });

  test('holds a pair whose material is missing as pending without a call', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1') });
    const wire = service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);

    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);

    expect(wire.placement_status['UI-1']).toMatchObject({
      state: 'pending',
      reason: 'material_missing'
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('asks again only about the pair whose material changed', async () => {
    const { service, fetch } = serviceWith();
    const rows = {
      'UI-1': row('UI-1'),
      'UI-2': row('UI-2'),
      'UI-3': row('UI-3')
    };
    service.project(
      WS,
      input(['UI-1'], ['UI-2', 'UI-3'], rowMap(rows)),
      OBSERVE
    );
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();
    fetch.mockClear();

    service.project(
      WS,
      input(
        ['UI-1'],
        ['UI-2', 'UI-3'],
        rowMap({ ...rows, 'UI-3': row('UI-3', '새 본문') })
      ),
      OBSERVE
    );
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(/** @type {any} */ (fetch.mock.calls[0])[1].body)).toContain(
      'UI-3'
    );
  });

  test('rebuilds the material when only the declared scope changes', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(
      WS,
      input(['UI-1'], ['UI-2'], rows, { scopes: { 'UI-1': ['app/'] } }),
      OBSERVE
    );
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();
    fetch.mockClear();

    service.project(
      WS,
      input(['UI-1'], ['UI-2'], rows, { scopes: { 'UI-1': ['server/'] } }),
      OBSERVE
    );
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(/** @type {any} */ (fetch.mock.calls[0])[1].body)).toContain(
      'server/'
    );
  });

  test('re-asks only the pairs of an issue whose scope filled in late', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({
      'UI-1': row('UI-1'),
      'UI-2': row('UI-2'),
      'UI-3': row('UI-3')
    });
    service.project(WS, input(['UI-1'], ['UI-2', 'UI-3'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();
    fetch.mockClear();

    service.project(
      WS,
      input(['UI-1'], ['UI-2', 'UI-3'], rows, {
        scopes: { 'UI-3': ['app/'] }
      }),
      OBSERVE
    );
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(/** @type {any} */ (fetch.mock.calls[0])[1].body)).toContain(
      'UI-3'
    );
  });

  test('sends the overlap line with the pair state', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(
      WS,
      input(['UI-1'], ['UI-2'], rows, {
        scopes: { 'UI-1': ['tests'], 'UI-2': ['tests/a.test.js'] }
      }),
      OBSERVE
    );

    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    expect(String(/** @type {any} */ (fetch.mock.calls[0])[1].body)).toContain(
      'Declared scopes overlap on: tests/a.test.js'
    );
  });

  test('asks nothing when the queue changes but the material does not', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();
    fetch.mockClear();

    service.project(WS, input(['UI-1', 'UI-2'], [], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);

    expect(fetch).not.toHaveBeenCalled();
  });

  test('waits 10 minutes before asking a failed pair again', async () => {
    const fetch = vi.fn(async () => ({
      ok: false,
      status: 502,
      json: async () => ({})
    }));
    const { service } = serviceWith({ fetch });
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    await vi.advanceTimersByTimeAsync(FAILURE_BACKOFF_MS - 1);
    const within = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    await service.idle();

    expect(within).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('asks a later-failed pair again when its own window ends', async () => {
    const fetch = vi.fn(async () => ({
      ok: false,
      status: 502,
      json: async () => ({})
    }));
    const { service } = serviceWith({ fetch });
    const rows = rowMap({
      'UI-1': row('UI-1'),
      'UI-2': row('UI-2'),
      'UI-3': row('UI-3')
    });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();
    await vi.advanceTimersByTimeAsync(60_000);
    service.project(WS, input(['UI-1'], ['UI-2', 'UI-3'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    await vi.advanceTimersByTimeAsync(FAILURE_BACKOFF_MS);
    await service.idle();

    // Two first asks, the first pair's retry, then the second pair's retry.
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  test('reports a failed pair as unavailable with its reason', async () => {
    const fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({})
    }));
    const { service } = serviceWith({ fetch });
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    const wire = service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);

    expect(wire.placement_status['UI-1']).toMatchObject({
      state: 'unavailable',
      reason: 'http_503'
    });
  });

  test('reuses the saved answers after a restart', async () => {
    const file = path.join(dir, 'restart.json');
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    const first = serviceWith({ file });
    first.service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await first.service.idle();
    await first.pairCache.flush();

    const second = serviceWith({ file });
    const wire = second.service.project(
      WS,
      input(['UI-1'], ['UI-2'], rows),
      OBSERVE
    );
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);

    expect(wire.placement_status['UI-1']).toEqual({
      state: 'ready',
      done: 1,
      total: 1
    });
    expect(second.fetch).not.toHaveBeenCalled();
  });

  test('re-judges the current candidates at once on 다시 판정', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();
    fetch.mockClear();

    const outcome = await service.rejudge(WS);
    await service.idle();

    expect(outcome).toEqual({ cleared: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('announces the workspace once its calls are answered', async () => {
    /** @type {Array<() => void>} */
    const release = [];
    const fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          release.push(() =>
            resolve({ ok: true, status: 200, json: async () => validAnswer() })
          );
        })
    );
    const { service } = serviceWith({ fetch });
    const listener = vi.fn();
    service.onFilled(listener);
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    listener.mockClear();

    release[0]();
    await service.idle();

    expect(listener).toHaveBeenCalledWith(WS);
  });

  test('schedules nothing for a projection that does not observe', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), { observe: false });

    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);

    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('scope folder judgment (UI-lsr4)', () => {
  test('treats a trailing-slash item as a directory', () => {
    const { service } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });

    const out = service.project(
      WS,
      input(['UI-1'], ['UI-2'], rows, {
        scopes: { 'UI-1': ['docs/'], 'UI-2': ['docs/'] }
      }),
      OBSERVE
    );

    expect(out.placement_relations['UI-1|UI-2']).toBeUndefined();
    expect(out.placement_status['UI-1']).toMatchObject({ state: 'pending' });
  });

  test('treats an existing directory under the root as a directory', () => {
    const { service } = serviceWith();
    fs.mkdirSync(path.join(dir, 'tests'));
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });

    const out = service.project(
      dir,
      input(['UI-1'], ['UI-2'], rows, {
        scopes: { 'UI-1': ['tests'], 'UI-2': ['tests'] }
      }),
      OBSERVE
    );

    expect(out.placement_relations['UI-1|UI-2']).toBeUndefined();
    expect(out.placement_status['UI-1']).toMatchObject({ state: 'pending' });
  });

  test('treats an existing file under the root as a file', () => {
    const { service } = serviceWith();
    fs.writeFileSync(path.join(dir, 'a.js'), '');
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });

    const out = service.project(
      dir,
      input(['UI-1'], ['UI-2'], rows, {
        scopes: { 'UI-1': ['a.js'], 'UI-2': ['a.js'] }
      }),
      OBSERVE
    );

    expect(out.placement_relations['UI-1|UI-2']).toMatchObject({
      relation: 'conflict',
      basis: 'file'
    });
  });

  test('treats a missing path as a file', () => {
    const { service } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });

    const out = service.project(
      WS,
      input(['UI-1'], ['UI-2'], rows, {
        scopes: { 'UI-1': ['docs/new.js'], 'UI-2': ['docs/new.js'] }
      }),
      OBSERVE
    );

    expect(out.placement_relations['UI-1|UI-2']).toMatchObject({
      relation: 'conflict',
      source: 'fixed',
      basis: 'file',
      overlap: ['docs/new.js']
    });
    expect(out.placement_status['UI-1']).toMatchObject({
      state: 'pending',
      reason: 'judging'
    });
  });
});

describe('same-file pair preference (UI-unf5 §3.2, §3.10)', () => {
  const SAME_FILE = { scopes: { 'UI-1': ['app/a.js'], 'UI-2': ['app/a.js'] } };

  test('waits for a cold same-file spec until its read actually fails', async () => {
    const specSections = createSpecSectionCache({ contextFor: () => null });
    const { service, fetch } = serviceWith({ specSections });
    const facts = input(
      ['UI-1'],
      ['UI-2'],
      rowMap({
        'UI-1': { ...row('UI-1'), spec_id: 'one.md' },
        'UI-2': row('UI-2')
      }),
      SAME_FILE
    );

    const cold = service.project(WS, facts, OBSERVE);
    await specSections.fill(WS, 'one.md');
    const failed = service.project(WS, facts, OBSERVE);

    expect(cold.placement_status['UI-1']).toMatchObject({
      state: 'pending',
      only_files_pending: true
    });
    expect(cold.placement_progress).toEqual({ done: 0, total: 1 });
    expect(
      projectStatus(cold.placement_status['UI-1'], 'conservative').state
    ).toBe('fixed_only');
    expect(failed.placement_status['UI-1']).toEqual({ state: 'fixed_only' });
    expect(failed.placement_relations['UI-1|UI-2'].file_fallback).toBe(
      'material_missing'
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  test('distinguishes the first snapshot still loading from a missing same-file row', () => {
    const { service } = serviceWith();
    const facts = input(
      ['UI-1'],
      ['UI-2'],
      rowMap({ 'UI-1': row('UI-1') }),
      SAME_FILE
    );

    const cold = service.project(WS, { ...facts, rows: null }, OBSERVE);
    const missing = service.project(WS, facts, OBSERVE);

    expect(cold.placement_status['UI-1']).toMatchObject({
      state: 'pending',
      only_files_pending: true
    });
    expect(missing.placement_status['UI-1'].state).toBe('fixed_only');
  });

  test('reuses the same-file answer and preference when switching strategies', async () => {
    const { service, fetch } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows, SAME_FILE), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    const wire = service.project(
      WS,
      input(['UI-1'], ['UI-2'], rows, SAME_FILE),
      OBSERVE
    );

    const conservative = service.project(
      WS,
      {
        ...input(['UI-1'], ['UI-2'], rows, SAME_FILE),
        placement_strategy: 'conservative'
      },
      OBSERVE
    );
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    expect(fetch).toHaveBeenCalledOnce();
    expect(conservative.placement_relations['UI-1|UI-2']).toMatchObject({
      relation: 'conflict',
      jev_choice: 'independent'
    });
    expect(wire.placement_relations['UI-1|UI-2']).toMatchObject({
      relation: 'independent',
      source: 'jev',
      shared_files: ['app/a.js'],
      prefer: 'b',
      prefer_confidence: 0.75
    });
    expect(wire.placement_status['UI-1']).toEqual({
      state: 'ready',
      done: 1,
      total: 1
    });
  });

  test('keeps a candidate whose same-file pair failed out of unavailable', async () => {
    const fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({})
    }));
    const { service } = serviceWith({ fetch });
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows, SAME_FILE), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();

    const wire = service.project(
      WS,
      input(['UI-1'], ['UI-2'], rows, SAME_FILE),
      OBSERVE
    );

    expect(fetch).toHaveBeenCalledOnce();
    expect(wire.placement_status['UI-1']).toEqual({ state: 'fixed_only' });
    expect(wire.placement_relations['UI-1|UI-2']).not.toHaveProperty('prefer');
  });
});

describe('missing jev key', () => {
  /**
   * @param {ReturnType<typeof vi.fn>} runSecretsGet
   */
  function missingKeys(runSecretsGet) {
    return createJevKeySource({
      env: {},
      resolveDotfilesRoot: async () => '/dotfiles',
      runSecretsGet: /** @type {any} */ (runSecretsGet)
    });
  }

  test('looks the key up once per 10 minutes and queues nothing meanwhile', async () => {
    const runSecretsGet = vi.fn(async () => ({ code: 1, stdout: '' }));
    const { service, fetch } = serviceWith({
      keys: missingKeys(runSecretsGet)
    });
    const rows = rowMap({
      'UI-1': row('UI-1'),
      'UI-2': row('UI-2'),
      'UI-3': row('UI-3')
    });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    service.project(WS, input(['UI-1'], ['UI-2', 'UI-3'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    const within = runSecretsGet.mock.calls.length;

    await vi.advanceTimersByTimeAsync(KEY_RECHECK_MS);

    expect(within).toBe(1);
    expect(runSecretsGet).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('reports the candidate as unavailable with key_missing', async () => {
    const runSecretsGet = vi.fn(async () => ({ code: 1, stdout: '' }));
    const { service } = serviceWith({ keys: missingKeys(runSecretsGet) });
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);

    const wire = service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);

    expect(wire.placement_status['UI-1']).toMatchObject({
      state: 'unavailable',
      reason: 'key_missing'
    });
  });
});

describe('call record', () => {
  test('carries neither the key nor the issue text', async () => {
    const { service, callLog } = serviceWith();
    const rows = rowMap({
      'UI-1': row('UI-1', '비밀스러운 본문 하나'),
      'UI-2': row('UI-2', '비밀스러운 본문 둘')
    });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);

    await service.idle();

    const written = JSON.stringify(callLog.append.mock.calls);
    expect(callLog.append).toHaveBeenCalledOnce();
    expect(written).not.toContain(KEY);
    expect(written).not.toContain('비밀스러운');
  });

  test('records the preference choice and confidence with the order answer', async () => {
    const { service, callLog } = serviceWith();
    const rows = rowMap({ 'UI-1': row('UI-1'), 'UI-2': row('UI-2') });
    service.project(WS, input(['UI-1'], ['UI-2'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);

    await service.idle();

    expect(callLog.append).toHaveBeenCalledWith(
      expect.objectContaining({
        choice: 'independent',
        confidence: 0.9,
        prefer_choice: 'b_better_first',
        prefer_confidence: 0.75,
        reason: null
      })
    );
  });
});

describe('placeable candidate', () => {
  test('requires a description for a quick_fix row', () => {
    const facts = {
      route: 'quick_fix',
      spec_state: 'none',
      has_description: false,
      awaiting_user: false,
      worker_ineligible: false
    };

    const placeable = isPlaceableCandidate(facts);

    expect(placeable).toBe(false);
  });

  test('requires a published spec for a spec_backed row', () => {
    const facts = {
      route: 'spec_backed',
      spec_state: 'published',
      has_description: true,
      awaiting_user: false,
      worker_ineligible: false
    };

    const placeable = isPlaceableCandidate(facts);

    expect(placeable).toBe(true);
  });

  test('places a worker-ineligible row like any other', () => {
    const facts = {
      route: 'quick_fix',
      spec_state: 'none',
      has_description: true,
      awaiting_user: false,
      worker_ineligible: true
    };

    const placeable = isPlaceableCandidate(facts);

    expect(placeable).toBe(true);
  });
});

test('asks about waiting pairs only on demand and reuses both kinds of answers', async () => {
  const fetch = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      json: async () =>
        body.questions.foundation
          ? {
              model: JEV_MODEL,
              answers: {
                foundation: {
                  choice: 'provides_foundation',
                  confidence: 0.95,
                  probabilities: {
                    provides_foundation: 0.95,
                    no_foundation: 0.05
                  }
                }
              }
            }
          : validAnswer()
    };
  });
  const { service } = serviceWith({ fetch });
  const material = input([], ['A', 'B'], rowMap({ A: row('A'), B: row('B') }));
  service.project(WS, material, OBSERVE);
  await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
  expect(fetch).not.toHaveBeenCalled();

  await service.preview(WS, 'replan');
  await service.idle();
  await service.preview(WS, 'replan');
  await service.idle();

  expect(fetch).toHaveBeenCalledTimes(3);
  expect(service.project(WS, material, OBSERVE).placement_foundation).toEqual([
    'A',
    'B'
  ]);
  await service.preview(WS, 'replan', true);
  await service.idle();
  expect(fetch).toHaveBeenCalledTimes(6);
});

function placementFetch() {
  return vi.fn(async (_url, init) =>
    JSON.parse(init.body).questions.foundation
      ? foundationReply(0.95)
      : { ok: true, status: 200, json: async () => validAnswer() }
  );
}

async function sharedInput() {
  const f = sharedFixture();
  const [owner, id] = f.ids;
  const client = f.rows[id];
  client.description = 'client task';
  const rows = rowMap({ [id]: client, 'B-2': row('B-2') });
  const snapshot = /** @type {any} */ ({
    all: [...rows.values()],
    id_index: rows,
    blocks_out: new Map([[id, [owner]]])
  });
  const peer = /** @type {any} */ ({
    id_index: rowMap({ [owner]: f.rows[owner] }),
    blocks_out: new Map()
  });
  async function refresh() {
    const roots = vi
      .spyOn(visibility, 'visibleWorkspaceRoots')
      .mockReturnValue([f.owner, f.client, f.source]);
    const peek = vi
      .spyOn(snapshots, 'peekWorkspaceSnapshot')
      .mockReturnValue(peer);
    try {
      await sharedSnapshot(f.client, snapshot);
    } finally {
      roots.mockRestore();
      peek.mockRestore();
    }
  }
  await refresh();
  expect(client.shared_group?.reason).toBe('');
  return { f, id, client, refresh, material: input([], [id, 'B-2'], rows) };
}

test('judges a shared spec waiting pair and foundation without a participant blob', async () => {
  const { f, id, client, material } = await sharedInput();
  const specSections = createSpecSectionCache({
    contextFor: () => ({
      repo: f.client,
      resolveBase: async () =>
        /** @type {any} */ ({ ok: true, base_oid: f.members.client.base_sha }),
      gitRun: async () => ({ code: 1, stdout: '', stderr: 'missing blob' })
    })
  });
  await specSections.fill(f.client, client.spec_id);
  const fetch = placementFetch();
  const { service } = serviceWith({ specSections, fetch });
  const project = () => service.project(f.client, material, OBSERVE);

  project();
  await service.preview(f.client, 'replan');
  await service.idle();

  expect(project()).toMatchObject({
    placement_waiting_status: { [id]: { state: 'ready', done: 1, total: 1 } },
    placement_foundation: [id, 'B-2']
  });
  const requests = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
  const shared = requests.filter(({ state }) =>
    state.includes('결정 (ADR 후보)')
  );
  expect(shared).toHaveLength(2);
  expect(
    JSON.parse(shared.find(({ questions }) => questions.foundation).state)
  ).toMatchObject({
    id,
    declared_scope: ['src/'],
    spec: { path: 'docs/spec.md', scope: ['src/'] }
  });
  expect(JSON.stringify([client, project()])).not.toContain('결정 (ADR 후보)');
});

test('blocks a shared spec on failed revalidation despite a local namesake and recovers', async () => {
  const { f, id, refresh, material } = await sharedInput();
  const owner = f.rows[f.ids[0]];
  const review = owner.metadata.spec_review;
  const { service, fetch } = serviceWith({
    specSections: {
      peek: () => ({
        state: 'hit',
        value: { scope: [], sections: { Goal: 'unrelated' } }
      }),
      fill: async () => {},
      onFilled: () => () => {}
    }
  });
  const project = () =>
    service.project(
      f.client,
      { ...material, candidates: [id], members: ['B-2'] },
      OBSERVE
    );
  project();

  delete owner.metadata.spec_review;
  await refresh();
  const blocked = project();
  await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
  owner.metadata.spec_review = review;
  await refresh();
  project();
  await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
  await service.idle();

  expect(blocked.placement_status[id].reason).toBe('material_missing');
  expect(project().placement_status[id].state).toBe('ready');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetch.mock.calls[0][1].body).state).toContain(
    '결정 (ADR 후보)'
  );
});

test('invalidates shared spec pair and foundation answers for a new approval with identical text', async () => {
  const { f, id, refresh, material } = await sharedInput();
  const owner = f.rows[f.ids[0]];
  const fetch = placementFetch();
  const { service } = serviceWith({ fetch });
  const project = () => service.project(f.client, material, OBSERVE);
  project();
  await service.preview(f.client, 'replan');
  await service.idle();

  const sha = publish(f.source, f.spec, f.sha);
  owner.metadata.shared_source.sha = sha;
  owner.metadata.spec_review = 'codex@' + sha;
  for (const member of Object.values(f.members)) {
    Object.assign(member, { spec_sha: sha, revision: sha });
  }
  await refresh();
  const updated = project();

  expect(updated.placement_waiting_status?.[id].reason).toBe('judging');
  expect(updated.placement_foundation).toEqual(['B-2']);
});

test('requests waiting pairs and foundations when cold replan material arrives', async () => {
  const peek = vi.fn().mockReturnValue({ state: 'miss' });
  const onFilled = vi.fn().mockReturnValue(() => {});
  const fetch = vi.fn(async (_url, init) =>
    JSON.parse(init.body).questions.foundation
      ? foundationReply(0.95)
      : { ok: true, status: 200, json: async () => validAnswer() }
  );
  const { service } = serviceWith({
    fetch,
    specSections: { peek, onFilled, fill: async () => {} }
  });
  const material = input(
    [],
    ['A', 'B'],
    rowMap({
      A: { ...row('A'), spec_id: 'a.md' },
      B: { ...row('B'), spec_id: 'b.md' }
    })
  );
  const project = () => service.project(WS, material, OBSERVE);
  service.onFilled(project);
  project();
  await service.preview(WS, 'replan');
  await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
  expect(fetch).not.toHaveBeenCalled();

  peek.mockReturnValue({ state: 'hit', value: { sections: {}, scope: [] } });
  onFilled.mock.calls[0][0](WS);
  await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
  await service.idle();

  expect(project()).toMatchObject({
    placement_waiting_status: { A: { state: 'ready' }, B: { state: 'ready' } },
    placement_foundation: ['A', 'B']
  });
  expect(fetch).toHaveBeenCalledTimes(3);
});

/** @param {number} confidence */
function foundationReply(confidence) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      model: JEV_MODEL,
      answers: {
        foundation: {
          choice: 'provides_foundation',
          confidence,
          probabilities: {
            provides_foundation: confidence,
            no_foundation: 1 - confidence
          }
        }
      }
    })
  };
}

function controlledJudgments() {
  /** @type {Array<(response: any) => void>} */
  const pending = [];
  const fetch = vi.fn(() => new Promise((resolve) => pending.push(resolve)));
  return { ...serviceWith({ fetch }), pending };
}

describe('refresh progress', () => {
  test('compares running work without requesting its foundation on refresh', async () => {
    const fetch = vi.fn(async (_url, init) =>
      JSON.parse(init.body).questions.foundation
        ? foundationReply(0.95)
        : { ok: true, status: 200, json: async () => validAnswer() }
    );
    const { service } = serviceWith({ fetch });
    const material = input(
      ['A'],
      ['B', 'R'],
      rowMap({ A: row('A'), B: row('B'), R: row('R') }),
      { waiting: ['B'] }
    );
    const progress = vi.fn();
    service.project(WS, material, OBSERVE);

    await service.preview(WS, 'replan', true, progress);
    await service.idle();
    const wire = service.project(WS, material, OBSERVE);

    expect(wire.placement_foundation).toEqual(['A', 'B']);
    expect(Object.keys(wire.placement_waiting_status || {})).toEqual(['B']);
    expect(Object.keys(wire.placement_relations).sort()).toEqual([
      'A|B',
      'A|R',
      'B|R'
    ]);
    expect(progress.mock.lastCall?.[0]).toEqual({
      total: 5,
      done: 5,
      failed: 0,
      changed: 0
    });
  });

  test('counts a pair and both foundations, including a failed attempt once', async () => {
    const { service, pending } = controlledJudgments();
    const rows = rowMap({ A: row('A'), B: row('B') });
    service.project(WS, input(['A', 'B'], [], rows), OBSERVE);
    const progress = vi.fn();

    const receipt = await service.preview(WS, 'append', true, progress);
    await vi.advanceTimersByTimeAsync(0);
    pending[0]({ ok: true, status: 200, json: async () => validAnswer() });
    await vi.advanceTimersByTimeAsync(0);
    pending[1](foundationReply(0.95));
    await vi.advanceTimersByTimeAsync(0);
    pending[2]({ ok: false, status: 500 });
    await service.idle();

    expect(receipt).toEqual({ cleared: 0, total: 3 });
    expect(progress.mock.calls.map(([result]) => result)).toEqual([
      { total: 3, done: 1, failed: 0, changed: 0 },
      { total: 3, done: 2, failed: 0, changed: 0 },
      { total: 3, done: 3, failed: 1, changed: 0 }
    ]);
  });

  test('ends both overlapping requests only on the current generation', async () => {
    const { service, pending } = controlledJudgments();
    service.project(WS, input(['A'], [], rowMap({ A: row('A') })), OBSERVE);
    const first = vi.fn();
    const second = vi.fn();

    await service.preview(WS, 'append', true, first);
    await vi.advanceTimersByTimeAsync(0);
    await service.preview(WS, 'append', true, second);
    pending[0](foundationReply(0.95));
    await vi.advanceTimersByTimeAsync(0);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    pending[1](foundationReply(0.95));
    await service.idle();

    const complete = [{ total: 1, done: 1, failed: 0, changed: 0 }];
    expect(first.mock.calls).toEqual([complete]);
    expect(second.mock.calls).toEqual([complete]);
  });

  test('counts targets moved out of append once', async () => {
    const { service, pending } = controlledJudgments();
    const rows = rowMap({ A: row('A'), B: row('B') });
    service.project(WS, input(['A'], ['B'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    const progress = vi.fn();

    await service.preview(WS, 'append', true, progress);
    service.project(WS, input([], ['A', 'B'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(0);
    pending[0]({ ok: true, status: 200, json: async () => validAnswer() });
    await vi.advanceTimersByTimeAsync(0);
    pending[1](foundationReply(0.95));
    await service.idle();

    expect(progress.mock.lastCall?.[0]).toEqual({
      total: 2,
      done: 2,
      failed: 0,
      changed: 2
    });
  });

  test('retries a snapshot pair that remains eligible after a candidate moves to waiting', async () => {
    const { service, pending } = controlledJudgments();
    const rows = rowMap({ A: row('A'), B: row('B') });
    service.project(WS, input(['A'], ['B'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    const moved = input([], ['A', 'B'], rows);
    const progress = vi.fn();
    const pair_reply = {
      ok: true,
      status: 200,
      json: async () => validAnswer()
    };

    const receipt = await service.preview(WS, 'replan', true, progress);
    service.project(WS, moved, OBSERVE);
    await vi.advanceTimersByTimeAsync(0);
    pending[0](pair_reply);
    await vi.advanceTimersByTimeAsync(0);
    pending[1](foundationReply(0.95));
    pending[2](foundationReply(0.95));
    await vi.advanceTimersByTimeAsync(0);
    pending[3]?.(pair_reply);
    await service.idle();
    const wire = service.project(WS, moved, OBSERVE);

    expect(receipt.total).toBe(3);
    expect(progress.mock.lastCall?.[0]).toEqual({
      total: 3,
      done: 3,
      failed: 0,
      changed: 0
    });
    expect(wire.placement_waiting_status?.B).toMatchObject({ state: 'ready' });
    expect(wire.placement_progress).toEqual({ total: 1, done: 1 });
  });

  test('retries an append foundation that remains eligible in replan', async () => {
    const { service, pending } = controlledJudgments();
    const rows = rowMap({ A: row('A') });
    service.project(WS, input(['A'], [], rows), OBSERVE);
    await service.preview(WS, 'append');
    await vi.advanceTimersByTimeAsync(0);
    const progress = vi.fn();

    await service.preview(WS, 'replan', true, progress);
    service.project(WS, input([], ['A'], rows), OBSERVE);
    pending[0](foundationReply(0.95));
    await vi.advanceTimersByTimeAsync(0);
    pending[1]?.(foundationReply(0.95));
    await service.idle();

    expect(progress.mock.calls).toEqual([
      [{ total: 1, done: 1, failed: 0, changed: 0 }]
    ]);
  });

  test('counts each target removed from replan once despite late results', async () => {
    const { service, pending } = controlledJudgments();
    const rows = rowMap({ A: row('A'), B: row('B') });
    service.project(WS, input(['A'], ['B'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    const progress = vi.fn();

    const receipt = await service.preview(WS, 'replan', true, progress);
    service.project(WS, input(['A'], [], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(0);
    pending[0]({ ok: true, status: 200, json: async () => validAnswer() });
    await vi.advanceTimersByTimeAsync(0);
    for (const resolve of pending.slice(1)) {
      resolve(foundationReply(0.95));
    }
    await service.idle();

    expect(receipt.total).toBe(3);
    expect(progress.mock.calls).toEqual([
      [{ total: 3, done: 1, failed: 0, changed: 1 }],
      [{ total: 3, done: 2, failed: 0, changed: 2 }],
      [{ total: 3, done: 3, failed: 0, changed: 2 }]
    ]);
  });

  test.each([true, false])(
    'reports an empty refresh with observed input %s',
    async (observed) => {
      const { service } = serviceWith();
      if (observed) {
        service.project(WS, input([], [], rowMap({})), OBSERVE);
      }

      const receipt = await service.preview(WS, 'append', true, vi.fn());

      expect(receipt).toEqual({
        cleared: 0,
        total: 0,
        reason: observed ? 'empty' : 'no_input'
      });
    }
  );

  test('reports a missing key in the receipt', async () => {
    const { service, fetch } = serviceWith({
      keys: createJevKeySource({
        env: {},
        resolveDotfilesRoot: async () => null
      })
    });
    service.project(WS, input(['A'], [], rowMap({ A: row('A') })), OBSERVE);

    const receipt = await service.preview(WS, 'append', true, vi.fn());

    expect(receipt).toEqual({ cleared: 0, total: 0, reason: 'key_missing' });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('keeps cached judgments visible when a refresh cannot start without a key', async () => {
    const env = { TYPESAFE_API_KEY: KEY };
    const keys = createJevKeySource({
      env,
      resolveDotfilesRoot: async () => null
    });
    const { service, fetch } = serviceWith({ keys });
    const rows = rowMap({ A: row('A'), B: row('B'), C: row('C') });
    service.project(WS, input(['A'], ['B'], rows), OBSERVE);
    await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
    await service.idle();
    const current = input(['A'], ['B', 'C'], rows);
    const before = service.project(WS, current, OBSERVE);
    env.TYPESAFE_API_KEY = '';
    keys.invalidate();
    const filled = vi.fn(() => service.project(WS, current, OBSERVE));
    const off = service.onFilled(filled);
    const progress = vi.fn();

    const receipt = await service.preview(WS, 'append', true, progress);
    off();
    const announced = filled.mock.results.at(-1)?.value;

    expect(receipt).toEqual({ cleared: 0, total: 0, reason: 'key_missing' });
    expect(before.placement_relations['A|B']).toMatchObject({
      source: 'jev',
      judged_at: expect.any(Number)
    });
    expect(announced?.placement_relations['A|B']).toEqual(
      before.placement_relations['A|B']
    );
    expect(announced?.placement_status.A).toMatchObject({
      state: 'unavailable',
      reason: 'key_missing'
    });
    expect(announced?.placement_progress).toEqual({
      total: 2,
      done: 2
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalled();
  });

  test('recomputes targets after the key lookup when the input changes', async () => {
    /** @type {(() => void)|undefined} */
    let supply_key;
    const lookup = new Promise((resolve) => {
      supply_key = () => resolve({ code: 0, stdout: KEY });
    });
    const keys = createJevKeySource({
      env: {},
      resolveDotfilesRoot: async () => '/dotfiles',
      runSecretsGet: async () =>
        /** @type {{ code: number, stdout: string }} */ (await lookup)
    });
    const { service, fetch } = serviceWith({ keys });
    service.project(WS, input(['A'], [], rowMap({ A: row('A') })), OBSERVE);
    const progress = vi.fn();

    const pending = service.preview(WS, 'append', true, progress);
    service.project(WS, input([], [], rowMap({})), OBSERVE);
    supply_key?.();
    const receipt = await pending;

    expect(receipt).toEqual({ cleared: 0, total: 0, reason: 'empty' });
    expect(fetch).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
  });
});

test('asks about one issue and invalidates its cached answer when its description changes', async () => {
  const fetch = vi.fn().mockResolvedValue(foundationReply(0.95));
  const { service } = serviceWith({ fetch });
  const first = input(
    ['A'],
    [],
    rowMap({ A: row('A', 'introduce a shared schema') })
  );
  service.project(WS, first, OBSERVE);
  await service.preview(WS, 'append');
  await service.idle();
  await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
  const changed = input(
    ['A'],
    [],
    rowMap({ A: row('A', 'consume the schema') })
  );
  service.project(WS, changed, OBSERVE);

  await vi.advanceTimersByTimeAsync(BATCH_DELAY_MS);
  await service.idle();

  expect(
    fetch.mock.calls.map(([, init]) =>
      Object.keys(JSON.parse(init.body).questions)
    )
  ).toEqual([['foundation'], ['foundation']]);
  expect(JSON.parse(fetch.mock.calls[1][1].body).state).toContain(
    'consume the schema'
  );
});

test('ignores a saved foundation answer from an earlier question version', async () => {
  const file = path.join(dir, 'version.json');
  const first = serviceWith({
    file,
    fetch: vi.fn().mockResolvedValue(foundationReply(0.95))
  });
  const material = input(['A'], [], rowMap({ A: row('A') }));
  first.service.project(WS, material, OBSERVE);
  await first.service.preview(WS, 'append');
  await first.service.idle();
  await first.pairCache.flush();
  const data = fs
    .readFileSync(file, 'utf8')
    .replace(FOUNDATION_QUESTION_VERSION, 'old-version');
  fs.writeFileSync(file, data);
  const fetch = vi.fn().mockResolvedValue(foundationReply(0.6));
  const { service } = serviceWith({ file, fetch });

  service.project(WS, material, OBSERVE);
  await service.preview(WS, 'append');
  await service.idle();

  expect(fetch).toHaveBeenCalledTimes(1);
  expect(service.project(WS, material, OBSERVE).placement_foundation).toEqual(
    []
  );
});

test('keeps a failed foundation judgment neutral until an explicit refresh', async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(foundationReply(0.95));
  const { service } = serviceWith({ fetch });
  const material = input(['A'], [], rowMap({ A: row('A') }));
  service.project(WS, material, OBSERVE);
  await service.preview(WS, 'append');
  await service.idle();

  expect(service.project(WS, material, OBSERVE).placement_foundation).toEqual(
    []
  );
  await service.preview(WS, 'append', true);
  await service.idle();

  expect(service.project(WS, material, OBSERVE).placement_foundation).toEqual([
    'A'
  ]);
});
