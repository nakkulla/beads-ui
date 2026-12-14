import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { removeTempDir } from '../test/remove-temp-dir.js';
import {
  AUTO_POOL_RUNTIMES,
  AUTO_POOL_SELECTABLE_RUNTIMES,
  createAutoPoolStore
} from './auto-pool-store.js';
import { loadExecutionDefaults } from './worker/execution-defaults.js';

/** The pinned projection's `implementation` block (the validation source). */
const IMPLEMENTATION = loadExecutionDefaults().session?.implementation ?? null;

const TIERS = { standard: 'terra', deep: 'sol', expert: 'astra-6.3' };
const EFFORT = { min: 'medium', max: 'xhigh' };

/** @type {string} */
let tmp_dir;
/** @type {string} */
let file;

/**
 * @param {Record<string, any>|null} [implementation]
 * @returns {ReturnType<typeof createAutoPoolStore>}
 */
function makeStore(implementation = IMPLEMENTATION) {
  return createAutoPoolStore({
    filePath: () => file,
    warn: () => {},
    implementation: () => implementation
  });
}

/**
 * @param {string[]} models
 * @param {string} [min]
 * @param {string} [max]
 */
function entry(models, min = 'high', max = 'xhigh') {
  return { models, effort: { min, max } };
}

beforeEach(() => {
  tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-auto-pool-'));
  file = path.join(tmp_dir, 'auto-pool.json');
});

afterEach(() => {
  removeTempDir(tmp_dir);
});

describe('auto pool store reads', () => {
  test('reads revision 0 and empty runtimes when the file is absent', () => {
    const store = makeStore();

    const snapshot = store.snapshot();

    expect(snapshot).toEqual({ revision: 0, runtimes: {} });
  });

  test('reads a corrupt file as revision 0 and empty runtimes', () => {
    fs.writeFileSync(file, '{ not json');
    const store = makeStore();

    const snapshot = store.snapshot();

    expect(snapshot).toEqual({ revision: 0, runtimes: {} });
  });

  test('reads a wrongly shaped runtime entry as an unset file', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({ revision: 4, runtimes: { codex: { models: 'sol' } } })
    );
    const store = makeStore();

    const snapshot = store.snapshot();

    expect(snapshot).toEqual({ revision: 0, runtimes: {} });
  });

  test('keeps stored names the projection would reject', () => {
    const stored = {
      revision: 7,
      runtimes: { claude: entry(['opus-4.8', 'fable'], 'minimal', 'max') }
    };
    fs.writeFileSync(file, JSON.stringify(stored));
    const store = makeStore();

    const snapshot = store.snapshot();

    expect(snapshot).toEqual(stored);
  });
});

describe('auto pool store writes', () => {
  test('keeps tiers beside legacy lists through a restart without rewriting on read', () => {
    const previous = {
      revision: 5,
      runtimes: {
        claude: entry([]),
        codex: entry(['sol-9.7']),
        agy: entry(['hydrogen', 'neon'])
      }
    };
    const original = JSON.stringify(previous);
    fs.writeFileSync(file, original);
    const store = makeStore();

    const saved = store.snapshot();
    const bytes = fs.readFileSync(file, 'utf8');
    const runtimes = {
      ...saved.runtimes,
      codex: { tiers: TIERS, effort: EFFORT }
    };
    store.set({ expected_revision: 5, runtimes });

    expect(saved).toEqual(previous);
    expect(bytes).toBe(original);
    expect(makeStore().snapshot()).toEqual({ revision: 6, runtimes });
  });

  test('allows a family to fill more than one tier', () => {
    const store = makeStore();
    const tiers = { ...TIERS, expert: 'sol' };

    const result = store.set({
      expected_revision: 0,
      runtimes: { codex: { tiers, effort: EFFORT } }
    });

    expect(result.ok).toBe(true);
  });

  test('keeps the committed document when publishing a new file fails', () => {
    const store = makeStore();
    const runtimes = { codex: { tiers: TIERS, effort: EFFORT } };
    store.set({ expected_revision: 0, runtimes });
    const failing = createAutoPoolStore({
      filePath: () => file,
      fs: {
        ...fs,
        renameSync() {
          throw new Error('rename failed');
        }
      }
    });

    const save = () => failing.set({ expected_revision: 1, runtimes: {} });

    expect(save).toThrow('rename failed');
    expect(failing.snapshot()).toEqual({ revision: 1, runtimes });
    expect(makeStore().snapshot()).toEqual(failing.snapshot());
  });

  test('stores a Codex pool and bumps the revision', () => {
    const store = makeStore();

    const result = store.set({
      expected_revision: 0,
      runtimes: { codex: entry(['terra-6.1', 'sol-6.1']) }
    });

    expect(result).toEqual({
      ok: true,
      snapshot: {
        revision: 1,
        runtimes: { codex: entry(['terra-6.1', 'sol-6.1']) }
      }
    });
  });

  test('reads the stored document back from a fresh store', () => {
    makeStore().set({
      expected_revision: 0,
      runtimes: { codex: entry(['terra-6.1', 'sol-6.1']) }
    });

    const snapshot = makeStore().snapshot();

    expect(snapshot).toEqual({
      revision: 1,
      runtimes: { codex: entry(['terra-6.1', 'sol-6.1']) }
    });
  });

  test('accepts an empty models list', () => {
    const store = makeStore();

    const result = store.set({
      expected_revision: 0,
      runtimes: { claude: entry([], 'low', 'high') }
    });

    expect(result.ok).toBe(true);
  });

  test('accepts a grammatical Codex pinned name no catalog lists', () => {
    const store = makeStore();

    const result = store.set({
      expected_revision: 0,
      runtimes: { codex: entry(['luna-9.7']) }
    });

    expect(result.ok).toBe(true);
  });

  test('accepts a Codex family alias', () => {
    const store = makeStore();

    const result = store.set({
      expected_revision: 0,
      runtimes: { codex: entry(['astra']) }
    });

    expect(result.ok).toBe(true);
  });

  test('drops a runtime the new document omits', () => {
    const store = makeStore();
    store.set({
      expected_revision: 0,
      runtimes: { claude: entry(['opus']), codex: entry(['sol']) }
    });

    const result = store.set({
      expected_revision: 1,
      runtimes: { codex: entry(['sol']) }
    });

    expect(result.snapshot.runtimes).toEqual({ codex: entry(['sol']) });
  });
});

describe('auto pool store rejections', () => {
  test.each([
    [
      'a missing tier',
      0,
      { codex: { tiers: { deep: 'sol' }, effort: EFFORT } },
      'invalid_auto_pool'
    ],
    [
      'the research tier',
      0,
      { codex: { tiers: { ...TIERS, extract: 'luna' }, effort: EFFORT } },
      'invalid_auto_pool'
    ],
    [
      'both shapes',
      0,
      { codex: { ...entry(['sol']), tiers: TIERS } },
      'invalid_auto_pool'
    ],
    [
      'a foreign family',
      0,
      { codex: { tiers: { ...TIERS, deep: 'opus' }, effort: EFFORT } },
      'unknown_model'
    ],
    [
      'a reversed tier range',
      0,
      { codex: { tiers: TIERS, effort: { min: 'high', max: 'low' } } },
      'invalid_effort_range'
    ],
    ['a stale revision', 3, { codex: entry(['sol']) }, 'conflict'],
    ['an unknown runtime', 0, { gemini: entry(['pro']) }, 'invalid_auto_pool'],
    [
      'three models',
      0,
      { claude: entry(['opus', 'sonnet', 'haiku']) },
      'invalid_auto_pool'
    ],
    [
      'a repeated model',
      0,
      { claude: entry(['opus', 'opus']) },
      'invalid_auto_pool'
    ],
    [
      'an extra entry key',
      0,
      { claude: { ...entry(['opus']), speed: 'fast' } },
      'invalid_auto_pool'
    ],
    ['a non-object document', 0, ['claude'], 'invalid_auto_pool'],
    ['fable', 0, { claude: entry(['fable']) }, 'unknown_model'],
    ['opus-4.8', 0, { claude: entry(['opus-4.8']) }, 'unknown_model'],
    [
      'a Codex name outside the families',
      0,
      { codex: entry(['gpt-6.1-sol']) },
      'unknown_model'
    ],
    [
      'effort minimal',
      0,
      { codex: entry(['sol'], 'minimal', 'high') },
      'invalid_effort_range'
    ],
    [
      'Codex effort max',
      0,
      { codex: entry(['sol'], 'high', 'max') },
      'invalid_effort_range'
    ],
    [
      'min above max',
      0,
      { claude: entry(['opus'], 'xhigh', 'low') },
      'invalid_effort_range'
    ]
  ])('rejects %s', (_name, expected_revision, runtimes, code) => {
    const store = makeStore();

    const result = store.set({ expected_revision, runtimes });

    expect(result).toMatchObject({ ok: false, code });
  });

  test('names the runtime whose entry failed', () => {
    const store = makeStore();

    const result = store.set({
      expected_revision: 0,
      runtimes: { claude: entry(['opus']), codex: entry(['sol'], 'low', 'max') }
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid_effort_range',
      runtime: 'codex'
    });
  });

  test('leaves the file and the revision unchanged after a rejection', () => {
    const store = makeStore();
    store.set({ expected_revision: 0, runtimes: { codex: entry(['sol']) } });
    const before = fs.readFileSync(file, 'utf8');

    const result = store.set({
      expected_revision: 1,
      runtimes: { claude: entry(['fable']) }
    });

    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(result.snapshot).toEqual({
      revision: 1,
      runtimes: { codex: entry(['sol']) }
    });
    expect(store.snapshot().revision).toBe(1);
  });

  test('creates no file when the first write is rejected', () => {
    const store = makeStore();

    store.set({ expected_revision: 0, runtimes: { claude: entry(['fable']) } });

    expect(fs.existsSync(file)).toBe(false);
  });

  test('protects a saved document from removal without tier metadata', () => {
    const previous = { revision: 3, runtimes: { codex: entry(['sol']) } };
    fs.writeFileSync(file, JSON.stringify(previous));
    const store = makeStore({ ...IMPLEMENTATION, delegation: null });

    const result = store.set({ expected_revision: 3, runtimes: {} });

    expect(result).toMatchObject({ ok: false, code: 'auto_pool_unavailable' });
    expect(makeStore().snapshot()).toEqual(previous);
  });

  test('rejects every model name when the projection is unavailable', () => {
    const store = makeStore(null);

    const result = store.set({
      expected_revision: 0,
      runtimes: { claude: entry(['opus']) }
    });

    expect(result).toMatchObject({ ok: false, code: 'auto_pool_unavailable' });
  });
});

describe('auto pool store agy runtime (UI-h0hwo Phase 2)', () => {
  test('names agy as a document runtime', () => {
    expect([...AUTO_POOL_RUNTIMES]).toEqual(['claude', 'codex', 'agy']);
  });

  test('offers agy after Claude and Codex in the settings channel', () => {
    expect([...AUTO_POOL_SELECTABLE_RUNTIMES]).toEqual([
      'claude',
      'codex',
      'agy'
    ]);
  });

  test('accepts an agy entry of projection families', () => {
    const store = makeStore();

    const result = store.set({
      expected_revision: 0,
      runtimes: { agy: entry(['carbon', 'neon'], 'medium', 'high') }
    });

    expect(result.ok).toBe(true);
    expect(store.snapshot().runtimes.agy).toEqual(
      entry(['carbon', 'neon'], 'medium', 'high')
    );
  });

  test('refuses an agy id where a family belongs', () => {
    const store = makeStore();

    const result = store.set({
      expected_revision: 0,
      runtimes: { agy: entry(['gemini-4-neon-high']) }
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'unknown_model',
      runtime: 'agy'
    });
  });

  test('refuses every agy name while the pin carries no agy catalog', () => {
    const base = /** @type {Record<string, any>} */ (IMPLEMENTATION);
    const model_catalog = { ...base.model_catalog };
    delete model_catalog.agy;
    const store = makeStore({ ...base, model_catalog });

    const result = store.set({
      expected_revision: 0,
      runtimes: { agy: entry(['neon']) }
    });

    expect(result).toMatchObject({ ok: false, code: 'auto_pool_unavailable' });
  });
});
