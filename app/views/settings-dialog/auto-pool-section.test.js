import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  AUTO_POOL_INTRO,
  AUTO_POOL_NOT_IN_CATALOG,
  AUTO_POOL_STALE_LINE,
  createAutoPoolSection
} from './auto-pool-section.js';

const CHOICES = {
  claude: {
    models: ['opus', 'sonnet', 'haiku'],
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaults: {
      tiers: { standard: 'sonnet', deep: 'opus', expert: 'opus' },
      effort: { min: 'medium', max: 'xhigh' }
    },
    auto_runtime: true,
    roles: {
      extract: 'haiku',
      standard: 'sonnet',
      deep: 'opus',
      expert: 'fable'
    },
    catalog_models: null
  },
  codex: {
    models: ['astra', 'sol', 'terra', 'luna', 'sol-6.1', 'terra-6.1'],
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaults: {
      tiers: { standard: 'terra', deep: 'sol', expert: 'astra' },
      effort: { min: 'medium', max: 'xhigh' }
    },
    auto_runtime: true,
    roles: { extract: 'luna', standard: 'terra', deep: 'sol', expert: 'astra' },
    catalog_models: ['astra', 'sol', 'terra', 'luna', 'sol-6.1', 'terra-6.1']
  },
  agy: {
    models: ['neon', 'carbon', 'hydrogen'],
    auto_runtime: false,
    roles: {
      extract: 'hydrogen',
      standard: 'hydrogen',
      deep: 'neon',
      expert: 'carbon'
    },
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaults: {
      tiers: { standard: 'hydrogen', deep: 'neon', expert: 'carbon' },
      effort: { min: 'medium', max: 'high' }
    },
    catalog_models: null
  }
};

const SNAPSHOT = {
  schema: 2,
  revision: 3,
  runtimes: {
    codex: {
      models: ['terra-6.1', 'sol-6.1'],
      effort: { min: 'high', max: 'xhigh' }
    }
  },
  choices: CHOICES
};

/**
 * @param {(type: string, payload: any) => Promise<any>} transport
 * @param {{ snapshot?: any, disabled?: string[]|null }} [options]
 */
function mountSection(transport, options = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  /** @type {any} */
  let state = structuredClone(options.snapshot ?? SNAPSHOT);
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const store = {
    get: () => state,
    set: (/** @type {any} */ next) => {
      state = next;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe: (/** @type {() => void} */ fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
  const notify = vi.fn();
  const send = vi.fn(transport);
  const section = createAutoPoolSection(host, {
    transport: send,
    autoPoolStore: store,
    modelVisibilityStore: {
      get: () =>
        options.disabled === undefined
          ? null
          : { revision: 1, disabled_models: options.disabled, runners: {} }
    },
    notify
  });
  section.render();
  return { host, section, store, send, notify };
}

/**
 * @param {HTMLElement} host
 * @param {string} runtime
 * @param {string} field
 * @param {string} value
 */
function pick(host, runtime, field, value) {
  const select = /** @type {HTMLSelectElement} */ (
    host.querySelector(
      `select[data-runtime="${runtime}"][data-auto-pool-field="${field}"]`
    )
  );
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * @param {HTMLElement} host
 * @param {string} runtime
 */
function modeOf(host, runtime) {
  return fieldValue(host, runtime, 'mode');
}

/**
 * @param {HTMLElement} host
 * @param {string} runtime
 * @param {string} field
 */
function fieldValue(host, runtime, field) {
  return /** @type {HTMLSelectElement} */ (
    host.querySelector(
      `select[data-runtime="${runtime}"][data-auto-pool-field="${field}"]`
    )
  ).value;
}

/**
 * @param {HTMLElement} host
 */
function save(host) {
  /** @type {HTMLButtonElement} */ (
    host.querySelector('[data-auto-pool-save]')
  ).click();
}

/**
 * @param {HTMLElement} host
 * @param {string} runtime
 * @param {string} field
 * @returns {string[]}
 */
function optionValues(host, runtime, field) {
  return Array.from(
    host.querySelectorAll(
      `select[data-runtime="${runtime}"][data-auto-pool-field="${field}"] option`
    )
  ).map((option) => /** @type {HTMLOptionElement} */ (option).value);
}

/** Let the section's async save settle. */
async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('auto pool section (UI-1800)', () => {
  test('heads the group with the auto-only sentence', () => {
    const { host } = mountSection(async () => ({}));

    const intro = host.querySelector(
      '[data-group="auto-pool"] .settings-dialog__hint'
    );

    expect(intro?.textContent?.trim()).toBe(AUTO_POOL_INTRO);
  });

  test('draws nothing before the first snapshot', () => {
    const host = document.createElement('div');

    createAutoPoolSection(host, {
      transport: vi.fn(),
      autoPoolStore: { get: () => null }
    }).render();

    expect(host.querySelector('[data-group="auto-pool"]')).toBeNull();
  });

  test('shows the common roles and effective defaults before any edit', () => {
    const { host } = mountSection(async () => ({}), {
      snapshot: { ...SNAPSHOT, runtimes: {} }
    });

    const rows = host.querySelectorAll(
      '[data-auto-pool-runtime="codex"] [data-auto-pool-tier]'
    );

    expect(modeOf(host, 'codex')).toBe('follow');
    expect(
      Array.from(rows, (row) => row.getAttribute('data-auto-pool-tier'))
    ).toEqual(['extract', 'standard', 'deep', 'expert']);
    for (const [index, model] of ['luna', 'terra', 'sol', 'astra'].entries()) {
      expect(rows[index].textContent).toContain(model);
      expect(rows[index].querySelector('select')).toBeNull();
    }
    expect(
      host.querySelector(
        '[data-auto-pool-runtime="claude"] [data-auto-pool-tier="expert"]'
      )?.textContent
    ).toContain('opus');
  });

  test('shows two stored models as three ordered assignments without opening a draft', () => {
    const { host } = mountSection(async () => ({}));

    const models = ['standard', 'deep', 'expert'].map((tier) =>
      fieldValue(host, 'codex', tier)
    );

    expect(models).toEqual(['terra-6.1', 'sol-6.1', 'sol-6.1']);
    expect(host.querySelector('[data-auto-pool-save]:disabled')).toBeTruthy();
    expect(host.querySelector('[data-auto-pool-field="extract"]')).toBeNull();
  });

  test('keeps the saved values read-only when the pin has no verified roles', () => {
    const { host } = mountSection(async () => ({}), {
      snapshot: { ...SNAPSHOT, choices: {} }
    });

    expect(host.textContent).toContain('sol-6.1');
    expect(host.querySelectorAll('select:enabled,button:enabled')).toHaveLength(
      0
    );
  });

  test('drops a runtime from the saved document when it follows the defaults', async () => {
    const { host, send } = mountSection(async () => ({}));

    pick(host, 'codex', 'mode', 'follow');
    save(host);
    await settle();

    expect(send).toHaveBeenCalledWith('auto-pool-set', {
      schema: 2,
      expected_revision: 3,
      runtimes: {}
    });
  });

  test('writes only the edited runtime as tiers and keeps the other legacy entry', async () => {
    const { host, send } = mountSection(async () => ({}));

    pick(host, 'claude', 'mode', 'tiers');
    pick(host, 'claude', 'standard', 'haiku');
    save(host);
    await settle();

    expect(send).toHaveBeenCalledWith('auto-pool-set', {
      schema: 2,
      expected_revision: 3,
      runtimes: {
        claude: {
          tiers: { standard: 'haiku', deep: 'opus', expert: 'opus' },
          effort: { min: 'medium', max: 'xhigh' }
        },
        codex: {
          models: ['terra-6.1', 'sol-6.1'],
          effort: { min: 'high', max: 'xhigh' }
        }
      }
    });
  });

  test('saves agy candidates by family with their effort range', async () => {
    const { host, send } = mountSection(async () => ({}));

    pick(host, 'agy', 'mode', 'tiers');
    pick(host, 'agy', 'deep', 'carbon');
    pick(host, 'agy', 'min', 'low');
    save(host);
    await settle();

    expect(send).toHaveBeenCalledWith('auto-pool-set', {
      schema: 2,
      expected_revision: 3,
      runtimes: {
        ...SNAPSHOT.runtimes,
        agy: {
          tiers: { standard: 'hydrogen', deep: 'carbon', expert: 'carbon' },
          effort: { min: 'low', max: 'high' }
        }
      }
    });
  });

  test('preserves an existing agy entry when resetting another runtime', async () => {
    const agy = CHOICES.agy.defaults;
    const { host, send } = mountSection(async () => ({}), {
      snapshot: { ...SNAPSHOT, runtimes: { ...SNAPSHOT.runtimes, agy } }
    });

    pick(host, 'codex', 'mode', 'follow');
    save(host);
    await settle();

    expect(send).toHaveBeenCalledWith('auto-pool-set', {
      schema: 2,
      expected_revision: 3,
      runtimes: { agy }
    });
  });

  test('keeps the automatic effort range active when excluding automatic model selection', async () => {
    const { host, send } = mountSection(async () => ({}));

    pick(host, 'codex', 'mode', 'excluded');
    pick(host, 'codex', 'min', 'medium');
    save(host);
    await settle();

    expect(send.mock.calls[0][1].runtimes.codex).toEqual({
      models: [],
      effort: { min: 'medium', max: 'xhigh' }
    });
  });

  test('stores one model independently of the automatic effort limits', async () => {
    const { host, send } = mountSection(async () => ({}));

    pick(host, 'codex', 'mode', 'single');
    pick(host, 'codex', 'model', 'astra');
    pick(host, 'codex', 'max', 'high');
    save(host);
    await settle();

    expect(send.mock.calls[0][1].runtimes.codex).toEqual({
      models: ['astra'],
      effort: { min: 'high', max: 'high' }
    });
  });

  test('keeps a missing pinned version and legacy shape when an edit is undone', async () => {
    const codex = { ...SNAPSHOT.runtimes.codex, models: ['luna-9.7', 'sol'] };
    const { host, send } = mountSection(async () => ({}), {
      snapshot: { ...SNAPSHOT, runtimes: { codex } }
    });

    pick(host, 'codex', 'standard', 'astra');
    pick(host, 'codex', 'standard', 'luna-9.7');
    pick(host, 'agy', 'mode', 'excluded');
    save(host);
    await settle();

    expect(send.mock.calls[0][1].runtimes.codex).toEqual(codex);
  });

  test('offers effort choices up to xhigh only', () => {
    const { host } = mountSection(async () => ({}));

    expect(optionValues(host, 'codex', 'max')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ]);
  });

  test('shows a stored effort outside the range as a disabled option', () => {
    const snapshot = structuredClone(SNAPSHOT);
    snapshot.runtimes.codex.effort = { min: 'minimal', max: 'max' };

    const { host } = mountSection(async () => ({}), { snapshot });

    const options = Array.from(
      host.querySelectorAll(
        'select[data-runtime="codex"][data-auto-pool-field="max"] option'
      )
    ).map((option) => {
      const el = /** @type {HTMLOptionElement} */ (option);
      return [el.value, el.disabled];
    });
    expect(options).toEqual([
      ['low', false],
      ['medium', false],
      ['high', false],
      ['xhigh', false],
      ['minimal', true],
      ['max', true]
    ]);
  });

  test('hides hidden models but keeps a stored one', () => {
    const { host } = mountSection(async () => ({}), {
      disabled: ['terra', 'terra-6.1', 'luna']
    });

    expect(optionValues(host, 'codex', 'standard')).toEqual([
      'astra',
      'sol',
      'sol-6.1',
      'terra-6.1'
    ]);
  });

  test('marks a stored Codex name the server catalog lacks', () => {
    const snapshot = structuredClone(SNAPSHOT);
    snapshot.runtimes.codex.models = ['luna-9.7'];

    const { host } = mountSection(async () => ({}), { snapshot });

    const option = host.querySelector(
      'select[data-runtime="codex"][data-auto-pool-field="model"] option[value="luna-9.7"]'
    );
    expect(option?.textContent?.trim()).toBe(
      `luna-9.7 · ${AUTO_POOL_NOT_IN_CATALOG}`
    );
  });
});

describe('auto pool section concurrency (UI-1800)', () => {
  test('redraws at once when a snapshot arrives without a draft', () => {
    const { host, store } = mountSection(async () => ({}));

    store.set({ ...structuredClone(SNAPSHOT), revision: 4, runtimes: {} });

    expect(modeOf(host, 'codex')).toBe('follow');
    expect(host.querySelector('[data-auto-pool-stale]')).toBeNull();
  });

  test('keeps the draft and says it changed elsewhere when a snapshot arrives while editing', () => {
    const { host, store } = mountSection(async () => ({}));
    pick(host, 'codex', 'standard', 'astra');

    store.set({ ...structuredClone(SNAPSHOT), revision: 4, runtimes: {} });

    expect(
      /** @type {HTMLSelectElement} */ (
        host.querySelector(
          'select[data-runtime="codex"][data-auto-pool-field="standard"]'
        )
      ).value
    ).toBe('astra');
    expect(
      host.querySelector('[data-auto-pool-stale]')?.textContent?.trim()
    ).toBe(AUTO_POOL_STALE_LINE);
  });

  test('keeps the draft after a conflict and saves it under the answered revision', async () => {
    const calls = /** @type {any[]} */ ([]);
    const { host } = mountSection(async (_type, payload) => {
      calls.push(payload);
      if (calls.length === 1) {
        throw Object.assign(new Error('conflict'), {
          code: 'conflict',
          details: {
            snapshot: {
              ...structuredClone(SNAPSHOT),
              revision: 8,
              runtimes: { agy: CHOICES.agy.defaults }
            },
            runtime: null
          }
        });
      }
      return {
        snapshot: { ...structuredClone(SNAPSHOT), revision: 9 }
      };
    });
    pick(host, 'codex', 'standard', 'astra');

    save(host);
    await settle();
    const kept = /** @type {HTMLSelectElement} */ (
      host.querySelector(
        'select[data-runtime="codex"][data-auto-pool-field="standard"]'
      )
    ).value;
    save(host);
    await settle();

    expect(kept).toBe('astra');
    expect(calls.map((payload) => payload.expected_revision)).toEqual([3, 8]);
    expect(calls[1].runtimes.codex.tiers).toEqual({
      standard: 'astra',
      deep: 'sol-6.1',
      expert: 'sol-6.1'
    });
    expect(calls[1].runtimes.agy).toEqual(CHOICES.agy.defaults);
  });

  test('explains a conflict without the changed-elsewhere line', async () => {
    const { host } = mountSection(async () => {
      throw Object.assign(new Error('conflict'), {
        code: 'conflict',
        details: {
          snapshot: { ...structuredClone(SNAPSHOT), revision: 8 },
          runtime: null
        }
      });
    });
    pick(host, 'codex', 'standard', 'astra');

    save(host);
    await settle();

    expect(host.querySelector('[data-auto-pool-error]')?.textContent).toContain(
      'conflict'
    );
    expect(host.querySelector('[data-auto-pool-stale]')).toBeNull();
  });

  test('shows a refusal on the runtime line and keeps the draft', async () => {
    const { host } = mountSection(async () => {
      throw Object.assign(new Error('invalid_effort_range'), {
        code: 'invalid_effort_range',
        details: { snapshot: structuredClone(SNAPSHOT), runtime: 'codex' }
      });
    });
    pick(host, 'codex', 'min', 'xhigh');
    pick(host, 'codex', 'max', 'low');

    save(host);
    await settle();

    expect(
      host.querySelector('[data-auto-pool-error="codex"]')?.textContent
    ).toContain('invalid_effort_range');
    expect(
      /** @type {HTMLSelectElement} */ (
        host.querySelector(
          'select[data-runtime="codex"][data-auto-pool-field="min"]'
        )
      ).value
    ).toBe('xhigh');
  });

  test('notifies a write failure and keeps the draft', async () => {
    const { host, notify } = mountSection(async () => {
      throw Object.assign(new Error('failed to persist auto pool'), {
        code: 'internal_error',
        details: { snapshot: structuredClone(SNAPSHOT) }
      });
    });
    pick(host, 'codex', 'standard', 'astra');

    save(host);
    await settle();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(
      /** @type {HTMLButtonElement} */ (
        host.querySelector('[data-auto-pool-save]')
      ).disabled
    ).toBe(false);
  });

  test('clears the draft after a successful save', async () => {
    const { host } = mountSection(async () => ({
      snapshot: { ...structuredClone(SNAPSHOT), revision: 4 }
    }));
    pick(host, 'codex', 'standard', 'astra');

    save(host);
    await settle();

    expect(
      /** @type {HTMLButtonElement} */ (
        host.querySelector('[data-auto-pool-save]')
      ).disabled
    ).toBe(true);
    expect(host.querySelector('[data-auto-pool-stale]')).toBeNull();
  });
});
