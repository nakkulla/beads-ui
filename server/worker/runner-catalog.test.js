import { describe, expect, test, vi } from 'vitest';
import pin from '../../generated/contracts/execution-defaults.json' with { type: 'json' };
import { AGY_FAMILIES } from './agy-model-list.js';
import {
  ACTIVE_RUNNERS,
  CODEX_FAMILY_TEMPLATES,
  CODEX_SEED_NAMES,
  SELECTABLE_RUNNERS,
  builtinCatalog,
  catalogOrchestrationEfforts,
  catalogSpeedTiers,
  codexPinnedNameForId,
  isCodexPinnedName,
  modelEfforts,
  modelOrchestrationEfforts,
  modelRunner,
  modelSpeedTiers,
  resolveCatalog
} from './runner-catalog.js';

describe('worker/runner-catalog parity with the pinned execution defaults', () => {
  test('carries a builtin family template for every pinned codex family', () => {
    const families = pin.implementation.model_catalog.codex.families;

    const templates = Object.keys(CODEX_FAMILY_TEMPLATES);

    for (const family of families) {
      expect(templates, family).toContain(family);
    }
  });

  test('seeds exactly one alias per pinned codex family', () => {
    const families = pin.implementation.model_catalog.codex.families;

    const aliases = Object.keys(CODEX_SEED_NAMES.aliases);

    expect([...aliases].sort()).toEqual([...families].sort());
  });

  test('carries every pinned claude alias in the builtin table', () => {
    const claude_models = builtinCatalog().claude.models;

    const aliases = pin.implementation.model_catalog.claude;

    for (const alias of aliases) {
      expect(Object.keys(claude_models), alias).toContain(alias);
    }
  });

  test('carries every pinned agy family in the agy family vocabulary', () => {
    const families = pin.implementation.model_catalog.agy.families;

    const known = [...AGY_FAMILIES];

    expect([...families].sort()).toEqual(known.sort());
  });

  test('indexes every pinned reviewer model alias', () => {
    const { model_index } = resolveCatalog();
    const agy_families = pin.implementation.model_catalog.agy.families;

    // An agy reviewer names a family; its id (`gemini-4-<family>-<effort>`)
    // comes from the account's `agy models` list, not the static index.
    const aliases = Object.values(pin.review.reviewers)
      .map((entry) => entry.model)
      .filter((model) => !agy_families.includes(model));

    for (const alias of aliases) {
      expect(Object.keys(model_index), alias).toContain(alias);
    }
  });

  test('keeps sol-5.6 as the version-pinned gpt-5.6-sol with sol capabilities', () => {
    const codex_models = builtinCatalog().codex.models;

    const pinned = codex_models['sol-5.6'];

    expect(pinned.id).toBe('gpt-5.6-sol');
    expect(pinned.efforts).toEqual(codex_models.sol.efforts);
    expect(pinned.orchestration_efforts).toEqual(
      codex_models.sol.orchestration_efforts
    );
    expect(pinned.speed_tiers).toEqual(codex_models.sol.speed_tiers);
  });
});

describe('worker/runner-catalog codex names from the CLI list', () => {
  const LISTED = {
    aliases: {
      astra: 'gpt-6-astra',
      sol: 'gpt-6.1-sol',
      terra: 'gpt-5.6-terra',
      luna: 'gpt-6-luna'
    },
    pinned: {
      'astra-6': 'gpt-6-astra',
      'luna-6': 'gpt-6-luna',
      'sol-5.6': 'gpt-5.6-sol',
      'sol-6': 'gpt-6-sol',
      'sol-6.1': 'gpt-6.1-sol',
      'terra-5.6': 'gpt-5.6-terra'
    }
  };

  test('gives every pinned name its family template', () => {
    const { runners } = resolveCatalog({ codex_names: LISTED, warn: () => {} });

    const models = runners.codex.models;

    for (const name of Object.keys(LISTED.pinned)) {
      const family = name.split('-')[0];
      expect(models[name].efforts, name).toEqual(models[family].efforts);
      expect(models[name].orchestration_efforts, name).toEqual(
        models[family].orchestration_efforts
      );
      expect(models[name].speed_tiers, name).toEqual(
        models[family].speed_tiers
      );
    }
  });

  test('indexes every listed alias and pinned name to codex', () => {
    const { model_index } = resolveCatalog({
      codex_names: LISTED,
      warn: () => {}
    });

    const names = [
      ...Object.keys(LISTED.aliases),
      ...Object.keys(LISTED.pinned)
    ];

    for (const name of names) {
      expect(model_index[name], name).toBe('codex');
    }
  });

  test('keeps a config-defined codex name the list does not carry', () => {
    const overrides = {
      codex: { models: { 'luna-5.6': { id: 'gpt-5.6-luna' } } }
    };

    const { runners, model_index } = resolveCatalog({
      codex_names: LISTED,
      overrides,
      warn: () => {}
    });

    expect(runners.codex.models['luna-5.6'].id).toBe('gpt-5.6-luna');
    expect(model_index['luna-5.6']).toBe('codex');
  });

  test('merges a config price onto a listed pinned name', () => {
    const overrides = {
      codex: { models: { 'sol-6.1': { price: { input: 2 } } } }
    };

    const { runners } = resolveCatalog({
      codex_names: LISTED,
      overrides,
      warn: () => {}
    });

    expect(runners.codex.models['sol-6.1']).toMatchObject({
      id: 'gpt-6.1-sol',
      price: { input: 2 },
      efforts: runners.codex.models.sol.efforts
    });
  });

  test('ignores a price-only config entry for an unlisted codex pinned name', () => {
    /** @type {string[]} */
    const warnings = [];
    const overrides = {
      codex: { models: { 'sol-7': { price: { input: 2 } } } }
    };

    const { runners, model_index } = resolveCatalog({
      codex_names: LISTED,
      overrides,
      warn: (message) => warnings.push(message)
    });

    expect(runners.codex.models['sol-7']).toBeUndefined();
    expect(model_index['sol-7']).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  test('keeps a price-only config entry outside the codex pinned grammar', () => {
    const overrides = {
      codex: { models: { 'house-model': { price: { input: 2 } } } }
    };

    const { runners, model_index } = resolveCatalog({
      codex_names: LISTED,
      overrides,
      warn: () => {}
    });

    expect(runners.codex.models['house-model']).toMatchObject({
      id: 'house-model',
      price: { input: 2 }
    });
    expect(model_index['house-model']).toBe('codex');
  });

  test('lets a listed codex name win over a colliding config name', () => {
    /** @type {string[]} */
    const warnings = [];
    const overrides = { claude: { models: { 'sol-6': { id: 'x' } } } };

    const { model_index } = resolveCatalog({
      codex_names: LISTED,
      overrides,
      warn: (message) => warnings.push(message)
    });

    expect(model_index['sol-6']).toBe('codex');
    expect(warnings).toHaveLength(1);
  });
});

describe('worker/runner-catalog codex name grammar', () => {
  test.each([
    ['sol-6.1', true],
    ['luna-6', true],
    ['sol', false],
    ['opus-4.8', false],
    ['sol-', false],
    ['nova-6', false]
  ])('judges %s as a pinned name: %s', (name, expected) => {
    const judged = isCodexPinnedName(name);

    expect(judged).toBe(expected);
  });

  test('recognises an alphanumeric family only when registered', () => {
    const name = codexPinnedNameForId('gpt-6.1-nova2');

    expect(name).toBe('nova2-6.1');
    expect(isCodexPinnedName(name, ['nova2'])).toBe(true);
    expect(isCodexPinnedName(name)).toBe(false);
  });

  test('spells the pinned name of a codex slug', () => {
    const name = codexPinnedNameForId('gpt-6.1-sol');

    expect(name).toBe('sol-6.1');
  });

  test('returns null for an id outside the slug grammar', () => {
    const name = codexPinnedNameForId('claude-opus-4-8');

    expect(name).toBeNull();
  });
});

describe('worker/runner-catalog builtin defaults', () => {
  test('lists claude, codex and agy as the active runners', () => {
    expect(ACTIVE_RUNNERS).toEqual(['claude', 'codex', 'agy']);
  });

  test('offers every active runner, agy included, as selectable', () => {
    expect(SELECTABLE_RUNNERS).toEqual(['claude', 'codex', 'agy']);
  });

  test('returns a fresh deep copy each call', () => {
    const first = builtinCatalog();

    first.claude.models.opus.id = 'mutated';
    first.codex.models.sol.orchestration_efforts?.push('mutated');
    first.codex.models.sol.speed_tiers?.push('turbo');

    expect(builtinCatalog().claude.models.opus.id).toBe('opus');
    expect(
      builtinCatalog().codex.models.sol.orchestration_efforts
    ).not.toContain('mutated');
    expect(builtinCatalog().codex.models.sol.speed_tiers).not.toContain(
      'turbo'
    );
  });

  test('resolves claude models to their own key as id', () => {
    const { runners } = resolveCatalog();

    expect(Object.keys(runners.claude.models)).toEqual([
      'opus',
      'opus-4.8',
      'opus-4.6',
      'sonnet',
      'haiku',
      'fable'
    ]);
    expect(runners.claude.models.sonnet.id).toBe('sonnet');
    expect(runners.claude.models['opus-4.8'].id).toBe('claude-opus-4-8');
    expect(runners.claude.models['opus-4.6'].id).toBe('claude-opus-4-6');
  });

  test('carries the claude command, efforts and default model', () => {
    const { runners } = resolveCatalog();

    expect(runners.claude.command).toBe('claude');
    expect(runners.claude.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(runners.claude.default_model).toBe('opus');
  });

  test('resolves codex short names to full model ids', () => {
    const { runners } = resolveCatalog();

    expect(runners.codex.command).toBe('codex');
    expect(runners.codex.models.astra.id).toBe('gpt-6-astra');
    expect(runners.codex.models.sol.id).toBe('gpt-6.1-sol');
    expect(runners.codex.models.terra.id).toBe('gpt-5.6-terra');
    expect(runners.codex.models.luna.id).toBe('gpt-6-luna');
    expect(runners.codex.models['luna-5.6'].id).toBe('gpt-5.6-luna');
  });

  test('gives luna max effort while sol stops at xhigh', () => {
    const catalog = resolveCatalog();

    expect(modelEfforts(catalog, 'luna')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ]);
    expect(modelEfforts(catalog, 'sol')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ]);
  });

  test('exposes the builtin outer effort and speed capability matrix', () => {
    const catalog = resolveCatalog();

    expect(modelOrchestrationEfforts(catalog, 'sol')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra'
    ]);
    expect(modelOrchestrationEfforts(catalog, 'luna')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ]);
    expect(modelSpeedTiers(catalog, 'sol')).toEqual(['default', 'fast']);
    expect(modelSpeedTiers(catalog, 'opus')).toEqual(['default']);
    expect(catalogOrchestrationEfforts(catalog)).toContain('ultra');
    expect(catalogSpeedTiers(catalog)).toEqual(['default', 'fast']);
  });

  test('keeps a codex-wide effort list distinct from the per-model lists', () => {
    const { runners } = resolveCatalog();

    expect(runners.codex.efforts).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh'
    ]);
  });

  test('indexes every builtin model to its owning runner', () => {
    const { model_index } = resolveCatalog();

    expect(model_index).toEqual({
      opus: 'claude',
      'opus-4.8': 'claude',
      'opus-4.6': 'claude',
      sonnet: 'claude',
      haiku: 'claude',
      fable: 'claude',
      astra: 'codex',
      sol: 'codex',
      'sol-5.6': 'codex',
      terra: 'codex',
      luna: 'codex',
      'luna-5.6': 'codex'
    });
  });
});

describe('worker/runner-catalog lookups', () => {
  test('maps a model to its runner', () => {
    const catalog = resolveCatalog();

    expect(modelRunner(catalog, 'opus')).toBe('claude');
    expect(modelRunner(catalog, 'terra')).toBe('codex');
  });

  test('returns null for an unknown model', () => {
    const catalog = resolveCatalog();

    expect(modelRunner(catalog, 'gpt-5.6')).toBe(null);
    expect(modelRunner(catalog, 'toString')).toBe(null);
  });

  test('falls back to the runner-wide efforts when the model pins none', () => {
    const catalog = resolveCatalog();

    expect(modelEfforts(catalog, 'opus')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ]);
  });

  test('returns an empty effort list for an unknown model', () => {
    const catalog = resolveCatalog();

    expect(modelEfforts(catalog, 'gpt-5.6')).toEqual([]);
  });
});

describe('worker/runner-catalog config overrides', () => {
  test('overrides the runner command', () => {
    const warn = vi.fn();

    const { runners } = resolveCatalog({
      overrides: { codex: { command: '/opt/bin/codex' } },
      warn
    });

    expect(runners.codex.command).toBe('/opt/bin/codex');
    expect(warn).not.toHaveBeenCalled();
  });

  test('overrides a builtin model id without touching its siblings', () => {
    const { runners } = resolveCatalog({
      overrides: { codex: { models: { sol: { id: 'gpt-5.7-sol' } } } }
    });

    expect(runners.codex.models.astra.id).toBe('gpt-6-astra');
    expect(runners.codex.models.sol.id).toBe('gpt-5.7-sol');
    expect(runners.codex.models.sol.efforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ]);
    expect(runners.codex.models.terra.id).toBe('gpt-5.6-terra');
  });

  test('adds a new model and indexes it to its runner', () => {
    const catalog = resolveCatalog({
      overrides: {
        codex: { models: { nova: { id: 'gpt-5.7-nova', efforts: ['high'] } } }
      }
    });

    expect(catalog.runners.codex.models.nova.id).toBe('gpt-5.7-nova');
    expect(modelRunner(catalog, 'nova')).toBe('codex');
    expect(modelEfforts(catalog, 'nova')).toEqual(['high']);
  });

  test('defaults an added model id to its key', () => {
    const catalog = resolveCatalog({
      overrides: { claude: { models: { zeta: {} } } }
    });

    expect(catalog.runners.claude.models.zeta.id).toBe('zeta');
    expect(modelEfforts(catalog, 'zeta')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ]);
  });

  test('replaces the runner effort list wholesale', () => {
    const { runners } = resolveCatalog({
      overrides: { claude: { efforts: ['medium', 'max'] } }
    });

    expect(runners.claude.efforts).toEqual(['medium', 'max']);
  });

  test('overrides the runner default model', () => {
    const { runners } = resolveCatalog({
      overrides: { claude: { default_model: 'sonnet' } }
    });

    expect(runners.claude.default_model).toBe('sonnet');
  });

  test('leaves the builtin catalog unmutated by an override', () => {
    resolveCatalog({ overrides: { codex: { command: '/opt/bin/codex' } } });

    expect(resolveCatalog().runners.codex.command).toBe('codex');
  });
});

describe('worker/runner-catalog fail-quiet validation', () => {
  test('ignores only invalid speed fields while preserving valid model overrides', () => {
    const warn = vi.fn();
    const catalog = resolveCatalog({
      overrides: {
        codex: {
          models: {
            sol: {
              id: 'gpt-5.7-sol',
              orchestration_efforts: ['high'],
              speed_tiers: ['fast']
            },
            terra: {
              speed_tiers: ['default', 'turbo']
            }
          }
        },
        claude: { models: { opus: { speed_tiers: ['default', 'fast'] } } }
      },
      warn
    });

    expect(catalog.runners.codex.models.sol.id).toBe('gpt-5.7-sol');
    expect(modelOrchestrationEfforts(catalog, 'sol')).toEqual(['high']);
    expect(modelSpeedTiers(catalog, 'sol')).toEqual(['default', 'fast']);
    expect(modelSpeedTiers(catalog, 'terra')).toEqual(['default', 'fast']);
    expect(modelSpeedTiers(catalog, 'opus')).toEqual(['default']);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  test('ignores an empty outer effort override without dropping other data', () => {
    const warn = vi.fn();
    const catalog = resolveCatalog({
      overrides: {
        codex: { models: { luna: { orchestration_efforts: [] } } }
      },
      warn
    });

    expect(modelOrchestrationEfforts(catalog, 'luna')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('keeps empty legacy efforts while ignoring an empty outer effort field', () => {
    const warn = vi.fn();
    const catalog = resolveCatalog({
      overrides: {
        codex: {
          models: {
            sol: { efforts: [], orchestration_efforts: [] },
            nova: { efforts: ['high'] }
          }
        }
      },
      warn
    });

    expect(modelEfforts(catalog, 'sol')).toEqual([]);
    expect(modelOrchestrationEfforts(catalog, 'sol')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra'
    ]);
    expect(modelOrchestrationEfforts(catalog, 'nova')).toEqual(['high']);
    expect(modelSpeedTiers(catalog, 'nova')).toEqual(['default']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('ignores a non-object overrides value with one warning', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({ overrides: 'nope', warn });

    expect(catalog.runners.claude.command).toBe('claude');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('ignores an array overrides value', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({ overrides: [{ claude: {} }], warn });

    expect(Object.keys(catalog.runners)).toEqual(['claude', 'codex', 'agy']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('warns without throwing on absent overrides', () => {
    const warn = vi.fn();

    resolveCatalog({ warn });

    expect(warn).not.toHaveBeenCalled();
  });

  test('ignores only the mistyped field and keeps the rest of the section', () => {
    const warn = vi.fn();

    const { runners } = resolveCatalog({
      overrides: {
        claude: { command: 42, efforts: 'high', default_model: 'sonnet' }
      },
      warn
    });

    expect(runners.claude.command).toBe('claude');
    expect(runners.claude.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(runners.claude.default_model).toBe('sonnet');
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('ignores a mistyped model entry', () => {
    const warn = vi.fn();

    const { runners } = resolveCatalog({
      overrides: { codex: { models: { sol: 'gpt-5.7-sol' } } },
      warn
    });

    expect(runners.codex.models.astra.id).toBe('gpt-6-astra');
    expect(runners.codex.models.sol.id).toBe('gpt-6.1-sol');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('ignores a mistyped model effort list', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      overrides: { codex: { models: { sol: { efforts: ['high', 7] } } } },
      warn
    });

    expect(modelEfforts(catalog, 'sol')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh'
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('worker/runner-catalog active runner gate', () => {
  test('drops a config section for a runner with no adapter', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      overrides: { grok: { command: 'grok', models: { grok4: {} } } },
      warn
    });

    expect(catalog.runners.grok).toBe(undefined);
    expect(modelRunner(catalog, 'grok4')).toBe(null);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('excludes a builtin runner left out of the active list', () => {
    const catalog = resolveCatalog({ active: ['claude'] });

    expect(Object.keys(catalog.runners)).toEqual(['claude']);
    expect(modelRunner(catalog, 'sol')).toBe(null);
  });
});

describe('worker/runner-catalog global model-name uniqueness', () => {
  test('drops a config model that collides with another runner builtin', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      overrides: { codex: { models: { opus: { id: 'gpt-5.6-opus' } } } },
      warn
    });

    expect(catalog.runners.codex.models.opus).toBe(undefined);
    expect(modelRunner(catalog, 'opus')).toBe('claude');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('drops the collision regardless of section declaration order', () => {
    const forward = resolveCatalog({
      overrides: {
        claude: { models: { sol: {} } },
        codex: { models: { nova: {} } }
      },
      warn: () => {}
    });
    const reversed = resolveCatalog({
      overrides: {
        codex: { models: { nova: {} } },
        claude: { models: { sol: {} } }
      },
      warn: () => {}
    });

    expect(modelRunner(forward, 'sol')).toBe('codex');
    expect(modelRunner(reversed, 'sol')).toBe('codex');
    expect(forward.runners.claude.models.sol).toBe(undefined);
    expect(reversed.runners.claude.models.sol).toBe(undefined);
  });

  test('drops the later of two config models added under the same name', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      overrides: {
        claude: { models: { nova: {} } },
        codex: { models: { nova: { id: 'gpt-5.7-nova' } } }
      },
      warn
    });

    expect(modelRunner(catalog, 'nova')).toBe('claude');
    expect(catalog.runners.codex.models.nova).toBe(undefined);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('merges a model price table from config', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      overrides: {
        codex: {
          models: {
            sol: {
              price: {
                input: 2.5,
                output: 10,
                cache_read: 0.25,
                cache_write: 0
              }
            }
          }
        }
      },
      warn
    });

    expect(catalog.runners.codex.models.sol.price).toEqual({
      input: 2.5,
      output: 10,
      cache_read: 0.25,
      cache_write: 0
    });
    expect(warn).not.toHaveBeenCalled();
  });

  test('drops only the malformed price fields and keeps the rest', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      overrides: {
        codex: {
          models: {
            sol: { price: { input: 2.5, output: '10', cache_read: -1 } }
          }
        }
      },
      warn
    });

    expect(catalog.runners.codex.models.sol.price).toEqual({ input: 2.5 });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('leaves a model unpriced when price is not an object', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      overrides: { codex: { models: { sol: { price: 2.5 } } } },
      warn
    });

    expect(catalog.runners.codex.models.sol.price).toBe(undefined);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('keeps a config price out of the builtin catalog copy', () => {
    resolveCatalog({
      overrides: { codex: { models: { sol: { price: { input: 2.5 } } } } },
      warn: () => {}
    });

    expect(builtinCatalog().codex.models.sol.price).toBe(undefined);
  });

  test('treats a same-runner builtin override as no collision', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      overrides: { claude: { models: { opus: { efforts: ['max'] } } } },
      warn
    });

    expect(modelRunner(catalog, 'opus')).toBe('claude');
    expect(modelEfforts(catalog, 'opus')).toEqual(['max']);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('worker/runner-catalog agy ids from the agy list', () => {
  test('carries no agy model before the list is read', () => {
    const catalog = resolveCatalog({ warn: () => {} });

    expect(catalog.runners.agy).toEqual({
      command: 'agy',
      models: {},
      efforts: [],
      default_model: 'gemini-4-neon-high'
    });
  });

  test('registers each listed agy id as its own model name', () => {
    const catalog = resolveCatalog({
      agy_names: ['gemini-4-neon-high', 'gemini-4-carbon-medium'],
      warn: () => {}
    });

    expect(catalog.runners.agy.models['gemini-4-neon-high']).toEqual({
      id: 'gemini-4-neon-high'
    });
    expect(modelRunner(catalog, 'gemini-4-carbon-medium')).toBe('agy');
  });

  test('resolves a listed agy claude id to agy rather than claude', () => {
    const catalog = resolveCatalog({
      agy_names: ['claude-opus-5-5-high'],
      warn: () => {}
    });

    expect(modelRunner(catalog, 'claude-opus-5-5-high')).toBe('agy');
  });

  test('drops an agy id that collides with a claude name', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      agy_names: ['opus', 'gemini-4-neon-high'],
      warn
    });

    expect(modelRunner(catalog, 'opus')).toBe('claude');
    expect(catalog.runners.agy.models.opus).toBe(undefined);
    expect(catalog.runners.agy.models['gemini-4-neon-high']).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('drops an agy id that collides with a codex name', () => {
    const catalog = resolveCatalog({ agy_names: ['sol'], warn: () => {} });

    expect(modelRunner(catalog, 'sol')).toBe('codex');
    expect(catalog.runners.agy.models.sol).toBe(undefined);
  });

  test('keeps a config-added claude model when a listed agy id takes its name', () => {
    const warn = vi.fn();

    const catalog = resolveCatalog({
      overrides: { claude: { models: { 'gemini-4-neon-high': {} } } },
      agy_names: ['gemini-4-neon-high', 'gemini-4-carbon-medium'],
      warn
    });

    expect(modelRunner(catalog, 'gemini-4-neon-high')).toBe('claude');
    expect(catalog.runners.claude.models['gemini-4-neon-high']).toBeDefined();
    expect(catalog.runners.agy.models['gemini-4-neon-high']).toBe(undefined);
    expect(modelRunner(catalog, 'gemini-4-carbon-medium')).toBe('agy');
    expect(warn).toHaveBeenCalledWith(
      'agy 모델 gemini-4-neon-high 무시: 모델명이 claude 러너와 충돌합니다.'
    );
  });

  test('gives an agy model no effort and only the default speed', () => {
    const catalog = resolveCatalog({
      agy_names: ['gemini-4-neon-high'],
      warn: () => {}
    });

    expect(modelEfforts(catalog, 'gemini-4-neon-high')).toEqual([]);
    expect(modelSpeedTiers(catalog, 'gemini-4-neon-high')).toEqual(['default']);
  });

  test('fills the builtin agy entry from the given ids', () => {
    const runners = builtinCatalog(CODEX_SEED_NAMES, ['gemini-4-neon-high']);

    expect(Object.keys(runners.agy.models)).toEqual(['gemini-4-neon-high']);
  });
});

test('exposes Astra implementation and orchestration capabilities', () => {
  const catalog = resolveCatalog();

  expect(modelRunner(catalog, 'astra')).toBe('codex');
  expect(modelEfforts(catalog, 'astra')).toEqual([
    'low',
    'medium',
    'high',
    'xhigh',
    'max'
  ]);
  expect(modelOrchestrationEfforts(catalog, 'astra')).toEqual([
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra'
  ]);
  expect(modelSpeedTiers(catalog, 'astra')).toEqual(['default', 'fast']);
});
