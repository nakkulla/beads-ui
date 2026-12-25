import { describe, expect, test } from 'vitest';
import {
  isHttpOriginValue,
  mergeSessionDefaults,
  normalizeSessionDefaults,
  validateSessionDefaultsPatch
} from './session-defaults.js';
import { resolveCatalog } from './worker/runner-catalog.js';

const CATALOG = resolveCatalog({ warn: () => {} });

test.each(['claude', 'codex', 'agy'])(
  'stores independent review stages for %s',
  (runtime) => {
    const values = {
      [`${runtime}_spec_review_model`]: 'opus',
      [`${runtime}_spec_review_effort`]: 'high',
      [`${runtime}_spec_review_speed`]: 'fast',
      [`${runtime}_plan_review_model`]: 'self',
      [`${runtime}_plan_review_effort`]: 'low',
      [`${runtime}_plan_review_speed`]: 'default'
    };

    expect(validate(values)).toEqual({ ok: true, patch: values });
    expect(normalize(values)).toEqual({ values, warnings: [] });
  }
);

test.each(['claude', 'codex', 'agy'])(
  'round-trips Opus as the plan reviewer for %s',
  (runtime) => {
    const values = { [`${runtime}_plan_review_model`]: 'opus' };

    const saved = validate(values);

    expect(saved).toEqual({ ok: true, patch: values });
    expect(normalize(mergeSessionDefaults({}, values))).toEqual({
      values,
      warnings: []
    });
  }
);

test.each(['claude', 'codex', 'agy'])(
  'rejects an unknown plan reviewer for %s',
  (runtime) => {
    const values = { [`${runtime}_plan_review_model`]: 'unknown-reviewer' };

    const saved = validate(values);

    expect(saved.ok).toBe(false);
  }
);

/** @param {unknown} raw */
function normalize(raw) {
  return normalizeSessionDefaults(raw, { catalog: CATALOG });
}

/** @param {unknown} raw */
function validate(raw) {
  return validateSessionDefaultsPatch(raw, { catalog: CATALOG });
}

describe('isHttpOriginValue', () => {
  test('accepts an absolute http origin with a port', () => {
    expect(isHttpOriginValue('http://100.64.0.1:3000')).toBe(true);
  });

  test('accepts an https origin without a port', () => {
    expect(isHttpOriginValue('https://beads.example')).toBe(true);
  });

  test('rejects a trailing slash, which would concatenate into //api', () => {
    expect(isHttpOriginValue('http://100.64.0.1:3000/')).toBe(false);
  });

  test('rejects a path, query, fragment, or userinfo', () => {
    expect(isHttpOriginValue('http://host:3000/api')).toBe(false);
    expect(isHttpOriginValue('http://host:3000?a=1')).toBe(false);
    expect(isHttpOriginValue('http://host:3000#x')).toBe(false);
    expect(isHttpOriginValue('http://user:pw@host:3000')).toBe(false);
  });

  test('rejects a scheme-less host and a non-http scheme', () => {
    expect(isHttpOriginValue('100.64.0.1:3000')).toBe(false);
    expect(isHttpOriginValue('ftp://host')).toBe(false);
    expect(isHttpOriginValue('')).toBe(false);
  });
});

describe('normalizeSessionDefaults bdui_url', () => {
  test.each(['http://100.64.0.1:3000', 'beads.example:3000', 3000])(
    'drops the obsolete key with an unknown-key warning for %s',
    (value) => {
      const layer = normalize({ schema: 1, bdui_url: value });

      expect(layer.values).toEqual({});
      expect(layer.warnings).toEqual(['unknown_key:bdui_url']);
    }
  );

  test('keeps the enum keys alongside it on their own rule', () => {
    const layer = normalize({
      bdui_url: 'http://host:3000',
      impl_speed: 'fast',
      workflow_mode: 'nonsense'
    });

    expect(layer.values).toEqual({
      impl_speed: 'fast'
    });
    expect(layer.warnings).toEqual([
      'unknown_key:bdui_url',
      'invalid_value:workflow_mode'
    ]);
  });
});

describe('normalizeSessionDefaults quick_fix profile', () => {
  test('accepts the three quick fix review kv keys with the review vocabulary', () => {
    const values = {
      quick_fix_impl_review_model: 'astra',
      quick_fix_impl_review_effort: 'xhigh',
      quick_fix_impl_review_speed: 'fast'
    };

    const normalized = normalizeSessionDefaults(values);
    const valid = validateSessionDefaultsPatch(values);
    const invalid = normalizeSessionDefaults({
      quick_fix_impl_review_model: 'sol'
    });

    expect(normalized).toEqual({ values, warnings: [] });
    expect(valid).toEqual({ ok: true, patch: values });
    expect(invalid).toEqual({
      values: {},
      warnings: ['invalid_value:quick_fix_impl_review_model']
    });
  });
  test('keeps all five valid quick_fix values', () => {
    const layer = normalize({
      schema: 1,
      quick_fix_impl_dispatch: 'delegated',
      quick_fix_impl_runtime: 'codex',
      quick_fix_impl_model: 'sol',
      quick_fix_impl_effort: 'auto',
      quick_fix_impl_speed: 'fast'
    });

    expect(layer).toEqual({
      values: {
        quick_fix_impl_dispatch: 'delegated',
        quick_fix_impl_runtime: 'codex',
        quick_fix_impl_model: 'sol',
        quick_fix_impl_effort: 'auto',
        quick_fix_impl_speed: 'fast'
      },
      warnings: []
    });
  });

  test('drops invalid quick_fix values with per-key warnings', () => {
    const layer = normalize({
      quick_fix_impl_dispatch: 'later',
      quick_fix_impl_runtime: 'inherit',
      quick_fix_impl_model: 'auto',
      quick_fix_impl_effort: 'impossible',
      quick_fix_impl_speed: 'turbo'
    });

    expect(layer.values).toEqual({});
    expect(layer.warnings).toEqual([
      'invalid_value:quick_fix_impl_dispatch',
      'invalid_value:quick_fix_impl_runtime',
      'invalid_value:quick_fix_impl_model',
      'invalid_value:quick_fix_impl_effort',
      'invalid_value:quick_fix_impl_speed'
    ]);
  });
});

describe('normalizeSessionDefaults base_sync_accept_local_commits', () => {
  test('keeps a JSON boolean true without warning', () => {
    const layer = normalize({
      schema: 1,
      base_sync_accept_local_commits: true
    });

    expect(layer).toEqual({
      values: { base_sync_accept_local_commits: true },
      warnings: []
    });
  });

  test('keeps a JSON boolean false, which the consumer reads as off', () => {
    const layer = normalize({ base_sync_accept_local_commits: false });

    expect(layer.values).toEqual({ base_sync_accept_local_commits: false });
    expect(layer.warnings).toEqual([]);
  });

  test('no longer reports the contract key as unknown', () => {
    const layer = normalize({ base_sync_accept_local_commits: true });

    expect(layer.warnings).not.toContain(
      'unknown_key:base_sync_accept_local_commits'
    );
  });

  test('drops the string "true" with the ordinary invalid_value warning', () => {
    const layer = normalize({ base_sync_accept_local_commits: 'true' });

    expect(layer.values).toEqual({});
    expect(layer.warnings).toEqual([
      'invalid_value:base_sync_accept_local_commits'
    ]);
  });

  test('drops a non-boolean like 1 the same way', () => {
    const layer = normalize({ base_sync_accept_local_commits: 1 });

    expect(layer.values).toEqual({});
    expect(layer.warnings).toEqual([
      'invalid_value:base_sync_accept_local_commits'
    ]);
  });

  test('keeps the enum keys alongside it on their own rules', () => {
    const layer = normalize({
      base_sync_accept_local_commits: true,
      workflow_mode: 'fast_track'
    });

    expect(layer.values).toEqual({
      base_sync_accept_local_commits: true,
      workflow_mode: 'fast_track'
    });
    expect(layer.warnings).toEqual([]);
  });

  test('refuses a boolean on an enum key, which stays string-typed', () => {
    const layer = normalize({ workflow_mode: true });

    expect(layer.values).toEqual({});
    expect(layer.warnings).toEqual(['invalid_value:workflow_mode']);
  });
});

describe('validateSessionDefaultsPatch base_sync_accept_local_commits', () => {
  test('accepts the boolean the toggle sends when it is on', () => {
    const result = validate({ base_sync_accept_local_commits: true });

    expect(result).toEqual({
      ok: true,
      patch: { base_sync_accept_local_commits: true }
    });
  });

  test('accepts an explicit false, which means the same as absence', () => {
    const result = validate({ base_sync_accept_local_commits: false });

    expect(result).toEqual({
      ok: true,
      patch: { base_sync_accept_local_commits: false }
    });
  });

  test('reads null as the deletion request the off position sends', () => {
    const result = validate({ base_sync_accept_local_commits: null });

    expect(result).toEqual({
      ok: true,
      patch: { base_sync_accept_local_commits: null }
    });
  });

  test('refuses a string, which the bool contract has no room for', () => {
    const result = validate({ base_sync_accept_local_commits: 'true' });

    expect(result).toEqual({
      ok: false,
      reason: 'invalid value for base_sync_accept_local_commits: true'
    });
  });
});

describe('validateSessionDefaultsPatch bdui_url', () => {
  test.each(['http://100.64.0.1:3000', 'http://host:3000/', '', null])(
    'refuses an obsolete-key write for %s',
    (value) => {
      const result = validate({ bdui_url: value });

      expect(result).toEqual({
        ok: false,
        reason: 'unknown session-default key: bdui_url'
      });
    }
  );

  test('still refuses a key outside the contract vocabulary', () => {
    const result = validate({ bdui_urls: 'http://host:3000' });

    expect(result).toEqual({
      ok: false,
      reason: 'unknown session-default key: bdui_urls'
    });
  });
});

describe('mergeSessionDefaults', () => {
  test('preserves a leftover Worker URL while saving another key', () => {
    const current = { schema: 1, bdui_url: 'http://exception:3000' };

    const next = mergeSessionDefaults(current, { impl_speed: 'fast' });

    expect(next).toEqual({
      schema: 1,
      bdui_url: 'http://exception:3000',
      impl_speed: 'fast'
    });
  });
});

describe('validateSessionDefaultsPatch quick_fix profile', () => {
  test('accepts valid values and unsets empty values', () => {
    const result = validate({
      quick_fix_impl_dispatch: 'main',
      quick_fix_impl_runtime: 'claude',
      quick_fix_impl_model: '',
      quick_fix_impl_effort: 'high',
      quick_fix_impl_speed: null
    });

    expect(result).toEqual({
      ok: true,
      patch: {
        quick_fix_impl_dispatch: 'main',
        quick_fix_impl_runtime: 'claude',
        quick_fix_impl_model: null,
        quick_fix_impl_effort: 'high',
        quick_fix_impl_speed: null
      }
    });
  });

  test('rejects inherit for the quick_fix workspace runtime', () => {
    const result = validate({ quick_fix_impl_runtime: 'inherit' });

    expect(result).toEqual({
      ok: false,
      reason: 'invalid value for quick_fix_impl_runtime: inherit'
    });
  });
});

describe('authoring_auto_placement session default', () => {
  test.each([true, false])('stores and reads back %s', (value) => {
    const values = { authoring_auto_placement: value };

    const result = validate(values);
    const stored = mergeSessionDefaults({}, result.ok ? result.patch : {});

    expect(normalize(stored)).toEqual({ values, warnings: [] });
  });

  test('rejects a string on write', () => {
    const result = validate({ authoring_auto_placement: 'false' });

    expect(result).toEqual({
      ok: false,
      reason: 'invalid value for authoring_auto_placement: false'
    });
  });

  test('ignores a stored string with a warning', () => {
    const layer = normalize({ authoring_auto_placement: 'false' });

    expect(layer).toEqual({
      values: {},
      warnings: ['invalid_value:authoring_auto_placement']
    });
  });
});

describe('followup_auto_placement session default', () => {
  test.each([true, false])('stores and reads back %s', (value) => {
    const values = { followup_auto_placement: value };

    const result = validate(values);
    const stored = mergeSessionDefaults({}, result.ok ? result.patch : {});

    expect(normalize(stored)).toEqual({ values, warnings: [] });
  });

  test('rejects a string on write', () => {
    const result = validate({ followup_auto_placement: 'false' });

    expect(result).toEqual({
      ok: false,
      reason: 'invalid value for followup_auto_placement: false'
    });
  });

  test('ignores a stored string with a warning', () => {
    const layer = normalize({ followup_auto_placement: 'false' });

    expect(layer).toEqual({
      values: {},
      warnings: ['invalid_value:followup_auto_placement']
    });
  });
});

describe('side_agent session default', () => {
  test.each(['claude', 'codex', 'agy'])(
    'keeps %s on the read path',
    (value) => {
      const layer = normalize({ side_agent: value });

      expect(layer).toEqual({ values: { side_agent: value }, warnings: [] });
    }
  );

  test('drops an out-of-vocabulary value with an invalid_value warning', () => {
    const layer = normalize({ side_agent: 'gemini' });

    expect(layer).toEqual({
      values: {},
      warnings: ['invalid_value:side_agent']
    });
  });

  test('refuses an out-of-vocabulary value on the write path', () => {
    const result = validate({ side_agent: 'gemini' });

    expect(result).toEqual({
      ok: false,
      reason: 'invalid value for side_agent: gemini'
    });
  });

  test.each(['claude', 'codex', 'agy'])(
    'stores %s and reads the same value back',
    (value) => {
      const result = validate({ side_agent: value });
      const stored = mergeSessionDefaults(
        { schema: 1 },
        result.ok ? result.patch : {}
      );

      const layer = normalize(stored);

      expect(layer.values).toEqual({ side_agent: value });
    }
  );

  test('removes the side_agent key when the empty choice is saved', () => {
    const result = validate({ side_agent: '' });
    const stored = mergeSessionDefaults(
      { schema: 1, side_agent: 'agy', impl_speed: 'fast' },
      result.ok ? result.patch : {}
    );

    expect(stored).toEqual({ schema: 1, impl_speed: 'fast' });
  });

  test('preserves a stored side_agent while saving another key', () => {
    const result = validate({ impl_speed: 'fast' });
    const stored = mergeSessionDefaults(
      { schema: 1, side_agent: 'codex' },
      result.ok ? result.patch : {}
    );

    expect(normalize(stored).values).toEqual({
      side_agent: 'codex',
      impl_speed: 'fast'
    });
  });
});
