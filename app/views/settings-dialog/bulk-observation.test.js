import { describe, expect, test } from 'vitest';
import {
  accountLayerLegacy,
  appliedPresetFieldFor,
  appliedPresetProjected,
  observationBadge,
  observeAppliedPreset,
  observeKey,
  observeSet
} from './bulk-observation.js';

/**
 * One monitor row with a READ session-defaults layer.
 *
 * @param {string} name
 * @param {Record<string, any>} [values]
 * @param {Record<string, any>} [patch]
 * @returns {Record<string, any>}
 */
function row(name, values = {}, patch = {}) {
  return {
    root_dir: `/tmp/${name}`,
    name,
    session_defaults: values,
    session_defaults_state: 'ready',
    ...patch
  };
}

describe('observeKey over the session defaults layer (UI-e1ta §3)', () => {
  test('reads one value when every repository holds it', () => {
    const rows = [
      row('a', { impl_effort: 'high' }),
      row('b', { impl_effort: 'high' }),
      row('c', { impl_effort: 'high' })
    ];

    const observation = observeKey(rows, 'impl_effort', 'session_defaults');

    expect(observation.state).toBe('same');
    expect(observation.value).toBe('high');
  });

  test('reads an absence when no repository holds the key', () => {
    const rows = [row('a'), row('b')];

    const observation = observeKey(rows, 'impl_effort', 'session_defaults');

    expect(observation.state).toBe('empty');
    expect(observation.value).toBe(null);
  });

  test('reads a split when a value and an empty value are mixed', () => {
    const rows = [row('a', { impl_effort: 'high' }), row('b')];

    const observation = observeKey(rows, 'impl_effort', 'session_defaults');

    expect(observation.state).toBe('mixed');
    expect(observation.per_repo).toEqual([
      { root_dir: '/tmp/a', name: 'a', value: 'high' },
      { root_dir: '/tmp/b', name: 'b', value: null }
    ]);
  });

  test.each(['', 'quick_fix_'])(
    'distinguishes agy %sworkflow model ids that share a family',
    (prefix) => {
      const model = `${prefix}impl_model`;
      const effort = `${prefix}impl_effort`;
      const rows = [
        row('a', { [model]: 'neon', [effort]: 'high' }),
        row('b', { [model]: 'neon', [effort]: 'medium' })
      ];

      const observation = observeKey(rows, model, 'session_defaults');

      expect(observation).toMatchObject({
        state: 'mixed',
        per_repo: [
          { value: 'gemini-4-neon-high' },
          { value: 'gemini-4-neon-medium' }
        ]
      });
    }
  );

  test('never reads a split from a single repository', () => {
    const observation = observeKey(
      [row('a', { impl_effort: 'high' })],
      'impl_effort',
      'session_defaults'
    );

    expect(observation.state).toBe('same');
  });

  test('reads a pending layer as unknown rather than absent', () => {
    const rows = [
      row('a', { impl_effort: 'high' }),
      row('b', {}, { session_defaults_state: 'pending' })
    ];

    const observation = observeKey(rows, 'impl_effort', 'session_defaults');

    expect(observation.state).toBe('pending');
    expect(observation.pending_count).toBe(1);
  });

  test('reads every row of a cold layer as unknown, not as an absence', () => {
    const rows = [
      row('a', {}, { session_defaults_state: 'pending' }),
      row('b', {}, { session_defaults_state: 'pending' })
    ];

    const observation = observeKey(rows, 'impl_effort', 'session_defaults');

    expect(observation.state).toBe('pending');
  });

  test('reads a legacy row with no lookup state as its values', () => {
    const rows = [
      { root_dir: '/tmp/a', name: 'a', session_defaults: {} },
      { root_dir: '/tmp/b', name: 'b', session_defaults: {} }
    ];

    const observation = observeKey(rows, 'impl_effort', 'session_defaults');

    expect(observation.state).toBe('empty');
  });
});

describe('observeKey over the account layer (UI-e1ta §3)', () => {
  test('reads the stored account when both repositories agree', () => {
    const rows = [
      row(
        'a',
        {},
        {
          workspace_accounts: {
            state: 'usable',
            values: { claude_account: 'work@example.com' },
            warnings: []
          }
        }
      ),
      row(
        'b',
        {},
        {
          workspace_accounts: {
            state: 'usable',
            values: { claude_account: 'work@example.com' },
            warnings: []
          }
        }
      )
    ];

    const observation = observeKey(
      rows,
      'claude_account',
      'workspace_accounts'
    );

    expect(observation.state).toBe('same');
    expect(observation.value).toBe('work@example.com');
  });

  test('reads an unusable layer as unknown', () => {
    const rows = [
      row(
        'a',
        {},
        {
          workspace_accounts: { state: 'absent', values: {}, warnings: [] }
        }
      ),
      row(
        'b',
        {},
        {
          workspace_accounts: {
            state: 'unusable',
            values: {},
            warnings: ['kv_read_failed']
          }
        }
      )
    ];

    const observation = observeKey(
      rows,
      'claude_account',
      'workspace_accounts'
    );

    expect(observation.state).toBe('pending');
  });

  test('reads a row with no account projection as unknown', () => {
    const observation = observeKey(
      [row('a'), row('b')],
      'claude_account',
      'workspace_accounts'
    );

    expect(observation.state).toBe('pending');
  });
});

describe('observeSet over the allow list (UI-e1ta §6)', () => {
  test('reads one set when the members match whatever the order', () => {
    const rows = [
      { root_dir: '/tmp/a', name: 'a', accounts: ['b@x', 'a@x'] },
      { root_dir: '/tmp/b', name: 'b', accounts: ['a@x', 'b@x'] }
    ];

    const observation = observeSet(rows, (entry) => entry.accounts);

    expect(observation.state).toBe('same');
    expect(observation.value).toEqual(['b@x', 'a@x']);
  });

  test('reads a split when one member differs', () => {
    const rows = [
      { root_dir: '/tmp/a', name: 'a', accounts: ['a@x'] },
      { root_dir: '/tmp/b', name: 'b', accounts: ['a@x', 'b@x'] }
    ];

    const observation = observeSet(rows, (entry) => entry.accounts);

    expect(observation.state).toBe('mixed');
  });
});

describe('observeAppliedPreset (UI-e1ta §4.1)', () => {
  test('compares the record by id alone', () => {
    const rows = [
      row(
        'a',
        {},
        {
          applied_exec_preset: {
            id: 'p1',
            name: '페이블 기본',
            revision: 3,
            applied_at: 1
          }
        }
      ),
      row(
        'b',
        {},
        {
          applied_exec_preset: {
            id: 'p1',
            name: '옛 이름',
            revision: 9,
            applied_at: 2
          }
        }
      )
    ];

    const observation = observeAppliedPreset(rows);

    expect(observation.state).toBe('same');
    expect(observation.value).toBe('p1');
  });

  test('reads two different ids as a split', () => {
    const rows = [
      row('a', {}, { applied_exec_preset: { id: 'p1' } }),
      row('b', {}, { applied_exec_preset: { id: 'p2' } })
    ];

    const observation = observeAppliedPreset(rows);

    expect(observation.state).toBe('mixed');
  });

  test('reads an absent record on every repository as an absence', () => {
    const rows = [
      row('a', {}, { applied_exec_preset: null }),
      row('b', {}, { applied_exec_preset: null })
    ];

    const observation = observeAppliedPreset(rows);

    expect(observation.state).toBe('empty');
  });
});

describe('observeAppliedPreset per profile (UI-uohc §4.1)', () => {
  test('names one queue field per profile', () => {
    expect(appliedPresetFieldFor('general')).toBe('applied_exec_preset');
    expect(appliedPresetFieldFor('quick_fix')).toBe('applied_quick_fix_preset');
  });

  test('reads the quick_fix record rather than the general one', () => {
    const rows = [
      row(
        'a',
        {},
        {
          applied_exec_preset: { id: 'p1' },
          applied_quick_fix_preset: { id: 'q1' }
        }
      )
    ];

    const observation = observeAppliedPreset(rows, 'quick_fix');

    expect(observation.value).toBe('q1');
  });

  test('reads an absent quick_fix record while a general one stands', () => {
    const rows = [row('a', {}, { applied_exec_preset: { id: 'p1' } })];

    const observation = observeAppliedPreset(rows, 'quick_fix');

    expect(observation.state).toBe('empty');
  });

  test('projects each profile field independently', () => {
    const rows = [row('a', {}, { applied_exec_preset: { id: 'p1' } })];

    expect(appliedPresetProjected(rows, 'general')).toBe(true);
    expect(appliedPresetProjected(rows, 'quick_fix')).toBe(false);
  });
});

describe('observeKey over a legacy account layer (UI-e1ta §8)', () => {
  test('stands legacy rows on 기본값 사용 with nothing to badge', () => {
    const rows = [
      { root_dir: '/tmp/a', name: 'a' },
      { root_dir: '/tmp/b', name: 'b' }
    ];

    const observation = observeKey(
      rows,
      'claude_account',
      'workspace_accounts'
    );

    expect(observation.state).toBe('empty');
    expect(observationBadge(observation)).toBe(null);
  });

  test('holds a current row whose account layer has not landed', () => {
    const rows = [
      { root_dir: '/tmp/a', name: 'a' },
      { root_dir: '/tmp/b', name: 'b', session_defaults_state: 'ready' }
    ];

    const observation = observeKey(
      rows,
      'claude_account',
      'workspace_accounts'
    );

    expect(observation.state).toBe('pending');
  });

  test('reports a mixed selection as not legacy', () => {
    const legacy = accountLayerLegacy([
      { root_dir: '/tmp/a', name: 'a' },
      { root_dir: '/tmp/b', name: 'b', session_defaults_state: 'pending' }
    ]);

    expect(legacy).toBe(false);
  });
});

describe('observeSet over an ordered allow list (UI-9y1k §4.6)', () => {
  test('reads the same members in another order as mixed', () => {
    const rows = [
      { root_dir: '/tmp/a', name: 'a', accounts: ['c1', 'c3'] },
      { root_dir: '/tmp/b', name: 'b', accounts: ['c3', 'c1'] }
    ];

    const observation = observeSet(rows, (entry) => entry.accounts, {
      ordered: true
    });

    expect(observation.state).toBe('mixed');
  });

  test('reads the same order as one list in that order', () => {
    const rows = [
      { root_dir: '/tmp/a', name: 'a', accounts: ['c3', 'c1'] },
      { root_dir: '/tmp/b', name: 'b', accounts: ['c3', 'c1'] }
    ];

    const observation = observeSet(rows, (entry) => entry.accounts, {
      ordered: true
    });

    expect(observation).toMatchObject({ state: 'same', value: ['c3', 'c1'] });
  });
});
