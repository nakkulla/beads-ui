/**
 * The issue detail's summary header and effective-settings card (spec §E) as a
 * rendered surface. The layer arithmetic itself is covered by
 * `effective-settings.test.js`; this file asserts what a reader actually sees
 * and what each control sends.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createExecPresetStore } from '../../data/exec-preset-store.js';
import { createSubscriptionIssueStores } from '../../data/subscription-issue-stores.js';
import { createWorkerQueueStore } from '../../data/worker-queue-store.js';
import { createDetailPanel } from './index.js';

const CATALOG = {
  runners: {
    claude: {
      command: 'claude',
      models: { opus: { id: 'opus', efforts: ['high'] } }
    },
    codex: {
      command: 'codex',
      models: {
        sol: {
          id: 'gpt-5.6-sol',
          efforts: ['medium'],
          speed_tiers: ['default', 'fast']
        }
      }
    }
  },
  model_index: { opus: 'claude', sol: 'codex' }
};

const EXECUTION_DEFAULTS = {
  supported: true,
  schema_version: 1,
  session: {
    workflow_mode_default: 'standard',
    review: {
      default: 'codex',
      reviewers: {
        codex: { model: 'gpt-5.6-sol', effort: 'xhigh' },
        astra: { model: 'gpt-6-astra', effort: 'xhigh' },
        opus: { model: 'opus', effort: 'high' },
        fable: { model: 'fable', effort: 'high' }
      }
    },
    plan_review: {
      standard_recommended: 'codex',
      fast_track_default: 'fable'
    },
    implementation: {
      default: {
        dispatch: 'delegated',
        runtime: 'codex',
        model: 'sol',
        model_id: 'gpt-5.6-sol',
        effort: 'auto',
        speed: 'default'
      },
      route_defaults: { quick_fix: { dispatch: 'main' } },
      model_catalog: { codex: { sol: 'gpt-5.6-sol' } },
      effort_by_transport: {}
    }
  },
  orchestration: {
    runtime: 'claude',
    model: 'opus',
    model_id: 'opus',
    effort: null,
    speed: 'default'
  }
};

const BASE_ISSUE = {
  id: 'UI-1',
  title: '인증 모듈',
  status: 'in_progress',
  priority: 1,
  updated_at: 1700000000000,
  created_at: 1700000000000
};

/**
 * @param {HTMLElement} mount
 * @param {{ metadata?: Record<string, unknown>, labels?: string[], session_defaults?: Record<string, string>, queue?: Record<string, unknown>, presets?: any, transport?: any, workflow?: Record<string, unknown> }} [options]
 */
function seed(mount, options = {}) {
  const issue = {
    ...BASE_ISSUE,
    metadata: options.metadata || {},
    ...(options.labels ? { labels: options.labels } : {}),
    ...(options.workflow ? { workflow: options.workflow } : {})
  };
  const issueStores = createSubscriptionIssueStores();
  const queueStore = createWorkerQueueStore();
  queueStore.set(
    /** @type {any} */ ({
      revision: 1,
      auto_advance: false,
      queue: [],
      done: [],
      attempts: {},
      runner_catalog: CATALOG,
      execution_defaults: EXECUTION_DEFAULTS,
      orchestration_model: null,
      orchestration_effort: null,
      orchestration_speed: null,
      ...(options.queue || {})
    })
  );
  const execPresetStore = createExecPresetStore();
  if (options.presets) {
    execPresetStore.set(options.presets);
  }
  const transport =
    options.transport ||
    vi.fn(async (/** @type {string} */ type) =>
      type === 'get-session-defaults'
        ? { values: options.session_defaults || {}, warnings: [] }
        : []
    );
  const panel = createDetailPanel(mount, {
    issueStores,
    queueStore,
    execPresetStore,
    transport,
    onClose: vi.fn()
  });
  issueStores.register('detail:UI-1', {
    type: 'issue-detail',
    params: { id: 'UI-1' }
  });
  issueStores.getStore('detail:UI-1')?.applyPush({
    type: 'snapshot',
    id: 'detail:UI-1',
    revision: 1,
    issues: /** @type {any} */ ([issue])
  });
  panel.load('UI-1');
  return { panel, transport, execPresetStore };
}

/** Let the panel's session-defaults read settle. */
async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** @param {HTMLElement} mount */
async function openEffective(mount) {
  /** @type {HTMLElement} */ (
    mount.querySelector('[data-seam="effective-settings-toggle"]')
  ).click();
  await settle();
}

/**
 * @param {HTMLElement} mount
 * @param {string} key
 */
function rowOf(mount, key) {
  return /** @type {HTMLElement} */ (
    mount.querySelector(`.detail-effective__row[data-key="${key}"]`)
  );
}

beforeEach(() => {
  document.body.innerHTML = '<div id="m"></div>';
});

describe('detail summary header', () => {
  test('shows the status, route and PR chips', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { route: 'full_plan', pr_url: 'https://example.test/pr/1' }
    });
    await settle();

    const header = /** @type {HTMLElement} */ (
      mount.querySelector('[data-seam="detail-summary"]')
    );

    expect(header.textContent).toContain('in_progress');
    expect(header.textContent).toContain('full_plan');
    expect(header.querySelector('.detail-summary__chip--pr')).not.toBe(null);
    panel.destroy();
  });

  test('renders the exec_receipt chip when the bead carries one', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { exec_receipt: `main:user_choice@${'a'.repeat(40)}` }
    });
    await settle();

    expect(
      mount.querySelector('.detail-summary__chip--receipt')?.textContent
    ).toContain('main:user_choice');
    panel.destroy();
  });

  test('names the delegated effort in its own chip token', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: {
        exec_receipt: `delegated:gpt-5.6-sol:xhigh@${'a'.repeat(40)}`
      },
      workflow: {
        exec_receipt: {
          kind: 'delegated',
          actor: 'gpt-5.6-sol',
          effort: 'xhigh',
          sha: 'a'.repeat(40)
        }
      }
    });
    await settle();

    const chip = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-summary__chip--receipt')
    );
    expect(chip.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'delegated:gpt-5.6-sol xhigh'
    );
    expect(
      chip.querySelector('[data-seam="exec-receipt-effort"]')?.textContent
    ).toBe('xhigh');
    expect(chip.title).toBe(`delegated:gpt-5.6-sol:xhigh@${'a'.repeat(40)}`);
    panel.destroy();
  });

  test('shows no effort token for a historical delegated receipt', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { exec_receipt: `delegated:gpt-5.6-sol@${'a'.repeat(40)}` },
      workflow: {
        exec_receipt: {
          kind: 'delegated',
          actor: 'gpt-5.6-sol',
          effort: null,
          sha: 'a'.repeat(40)
        }
      }
    });
    await settle();

    const chip = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-summary__chip--receipt')
    );
    expect(chip.textContent?.trim()).toBe('delegated:gpt-5.6-sol');
    expect(chip.querySelector('[data-seam="exec-receipt-effort"]')).toBeNull();
    panel.destroy();
  });

  test('renders planned main execution beside its actual receipt', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { exec_receipt: `main:국소 수정@${'a'.repeat(40)}` },
      workflow: {
        planned_execution: { kind: 'main', reason: '직접 통합 필요' },
        exec_receipt: {
          kind: 'main',
          actor: '국소 수정',
          sha: 'a'.repeat(40)
        }
      }
    });

    await settle();

    const planned_chip = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-summary__chip--planned')
    );
    expect(planned_chip.textContent?.trim()).toBe('계획 · 메인');
    expect(planned_chip.title).toContain('직접 통합 필요');
    expect(
      mount.querySelector('.detail-summary__chip--receipt')
    ).not.toBeNull();
    panel.destroy();
  });

  test('renders the same visible mismatch and tooltip as the board', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { exec_receipt: `delegated:gpt-5.6-sol@${'b'.repeat(40)}` },
      workflow: {
        planned_execution: { kind: 'main', reason: '직접 통합 필요' },
        exec_receipt: {
          kind: 'delegated',
          actor: 'gpt-5.6-sol',
          sha: 'b'.repeat(40)
        }
      }
    });

    await settle();

    const planned_chip = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-summary__chip--planned')
    );
    expect(planned_chip.textContent?.trim()).toBe('계획 · 메인 → 위임');
    expect(planned_chip.title).toBe(
      `planned_execution main:직접 통합 필요 · exec_receipt delegated:gpt-5.6-sol@${'b'.repeat(40)}`
    );
    panel.destroy();
  });

  test('omits malformed normalized planned execution from the summary', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: {
        planned_execution: 'main',
        planned_execution_reason: ''
      },
      workflow: {
        planned_execution: null,
        exec_receipt: null
      }
    });

    await settle();

    expect(mount.querySelector('.detail-summary__chip--planned')).toBeNull();
    panel.destroy();
  });

  test('preserves the summary chip layout without workflow metadata', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);

    await settle();

    const chips = mount.querySelectorAll('.detail-summary__chips > *');
    expect(chips).toHaveLength(1);
    expect(chips[0].classList.contains('detail-summary__chip--status')).toBe(
      true
    );
    panel.destroy();
  });

  test("lights a gate from the server stage's fill vocabulary", async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      workflow: {
        stages: { impl: { fill: 'full' }, pr: { fill: 'dim' } }
      }
    });
    await settle();

    expect(
      mount
        .querySelector('[data-gate="impl"]')
        ?.classList.contains('detail-summary__gate--on')
    ).toBe(true);
    expect(
      mount
        .querySelector('[data-gate="pr"]')
        ?.classList.contains('detail-summary__gate--current')
    ).toBe(true);
    panel.destroy();
  });

  test('lights a gate whose receipt is present', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { spec_review: `codex@${'b'.repeat(40)}` }
    });
    await settle();

    expect(
      mount
        .querySelector('[data-gate="spec"]')
        ?.classList.contains('detail-summary__gate--on')
    ).toBe(true);
    panel.destroy();
  });

  test('omits the spec and PR gates on a quick_fix route', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, { workflow: { route: 'quick_fix' } });
    await settle();

    expect(
      Array.from(mount.querySelectorAll('[data-gate]')).map((gate) =>
        gate.getAttribute('data-gate')
      )
    ).toEqual(['impl', 'impl_review']);
    panel.destroy();
  });

  test('walks the plan gate only on a full_plan route', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, { workflow: { route: 'full_plan' } });
    await settle();

    expect(
      Array.from(mount.querySelectorAll('[data-gate]')).map((gate) =>
        gate.getAttribute('data-gate')
      )
    ).toEqual(['spec', 'plan', 'impl', 'impl_review', 'pr']);
    panel.destroy();
  });

  test('omits the plan gate on a spec_backed route', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, { workflow: { route: 'spec_backed' } });
    await settle();

    expect(mount.querySelector('[data-gate="plan"]')).toBeNull();
    panel.destroy();
  });

  test('hangs the plan receipt the server resolved off the plan gate', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      workflow: {
        route: 'full_plan',
        stages: {
          plan: {
            fill: 'full',
            receipt: `codex@${'d'.repeat(40)}`,
            approval_state: 'fresh'
          }
        }
      }
    });
    await settle();

    const gate = mount.querySelector('[data-gate="plan"]');

    expect(gate?.querySelector('.detail-summary__gate-sha')?.textContent).toBe(
      'ddddddd'
    );
    expect(gate?.classList.contains('detail-summary__gate--on')).toBe(true);
    panel.destroy();
  });

  test('names an unfinished plan approval in the gate title', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      workflow: {
        route: 'full_plan',
        stages: { plan: { fill: 'dim', approval_state: 'missing' } }
      }
    });
    await settle();

    expect(
      mount.querySelector('[data-gate="plan"]')?.getAttribute('title')
    ).toBe('계획 리뷰 · 진행 중 · 승인 필요');
    panel.destroy();
  });

  test('holds the plan gate unlit while its approval is still missing', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      workflow: {
        route: 'full_plan',
        stages: {
          plan: {
            fill: 'dim',
            receipt: `codex@${'d'.repeat(40)}`,
            approval_state: 'missing'
          }
        }
      }
    });
    await settle();

    const gate = mount.querySelector('[data-gate="plan"]');

    expect(gate?.classList.contains('detail-summary__gate--on')).toBe(false);
    expect(gate?.classList.contains('detail-summary__gate--current')).toBe(
      true
    );
    expect(gate?.getAttribute('title')).toBe(
      `계획 리뷰 · 진행 중 · 승인 필요 · codex@${'d'.repeat(40)}`
    );
    panel.destroy();
  });

  test('names an incomplete plan review record in the gate title', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      workflow: {
        route: 'full_plan',
        stages: {
          plan: {
            fill: 'dim',
            approval_state: 'missing',
            review_state: 'incomplete'
          }
        }
      }
    });
    await settle();

    expect(
      mount.querySelector('[data-gate="plan"]')?.getAttribute('title')
    ).toBe('계획 리뷰 · 진행 중 · 검토 기록 불완전 — 앵커 불일치 · 승인 필요');
    panel.destroy();
  });

  test('leaves a complete plan review record out of the gate title', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      workflow: {
        route: 'full_plan',
        stages: {
          plan: {
            fill: 'dim',
            approval_state: 'missing',
            review_state: 'review'
          }
        }
      }
    });
    await settle();

    expect(
      mount.querySelector('[data-gate="plan"]')?.getAttribute('title')
    ).toBe('계획 리뷰 · 진행 중 · 승인 필요');
    panel.destroy();
  });

  test('leaves a settled plan approval out of the gate title', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      workflow: {
        route: 'full_plan',
        stages: { plan: { fill: 'full', approval_state: 'fresh' } }
      }
    });
    await settle();

    expect(
      mount.querySelector('[data-gate="plan"]')?.getAttribute('title')
    ).toBe('계획 리뷰 · 통과');
    panel.destroy();
  });

  test('reserves the receipt row on a gate that carries no receipt', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();

    const gates = Array.from(mount.querySelectorAll('[data-gate]'));

    expect(gates).toHaveLength(4);
    for (const gate of gates) {
      expect(gate.querySelector('.detail-summary__gate-sha')).not.toBeNull();
    }
    panel.destroy();
  });

  test('marks only the receipt-bearing gate with the nail modifier', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { spec_review: `codex@${'b'.repeat(40)}` }
    });
    await settle();

    expect(
      mount
        .querySelector('[data-gate="spec"]')
        ?.classList.contains('detail-summary__gate--receipt')
    ).toBe(true);
    expect(
      mount
        .querySelector('[data-gate="impl"]')
        ?.classList.contains('detail-summary__gate--receipt')
    ).toBe(false);
    panel.destroy();
  });

  test('flags a stale impl receipt on the review gate, not on 구현', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { impl_review: `codex@${'c'.repeat(40)}` },
      workflow: { stages: { impl: { fill: 'dim', stale: true } } }
    });
    await settle();

    expect(
      mount
        .querySelector('[data-gate="impl_review"]')
        ?.classList.contains('detail-summary__gate--stale')
    ).toBe(true);
    expect(
      mount
        .querySelector('[data-gate="impl"]')
        ?.classList.contains('detail-summary__gate--stale')
    ).toBe(false);
    panel.destroy();
  });

  test('gives each gate the board stepper stage hue', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();

    expect(
      Array.from(mount.querySelectorAll('[data-gate]')).map((gate) =>
        gate.getAttribute('data-hue')
      )
    ).toEqual(['spec', 'impl', 'impl', 'pr']);
    panel.destroy();
  });

  test('names the PR by number in the gate and the chip', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { pr_url: 'https://github.com/o/r/pull/200' },
      workflow: { chips: { pr: { number: 200 } } }
    });
    await settle();

    expect(
      mount.querySelector('[data-gate="pr"] .detail-summary__gate-label')
        ?.textContent
    ).toBe('PR #200');
    expect(mount.querySelector('.detail-summary__chip--pr')?.textContent).toBe(
      'PR #200'
    );
    panel.destroy();
  });

  test('opens the PR from its gate when a url is present', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { pr_url: 'https://github.com/o/r/pull/200' }
    });
    await settle();

    const gate = mount.querySelector('[data-gate="pr"]');

    expect(gate?.tagName).toBe('A');
    expect(gate?.getAttribute('href')).toBe('https://github.com/o/r/pull/200');
    panel.destroy();
  });

  test('keeps the whole receipt reachable in the gate title', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const receipt = `codex@${'b'.repeat(40)}`;
    const { panel } = seed(mount, { metadata: { spec_review: receipt } });
    await settle();

    expect(
      mount.querySelector('[data-gate="spec"]')?.getAttribute('title')
    ).toBe(`spec 리뷰 · 통과 · ${receipt}`);
    panel.destroy();
  });
});

describe('effective-settings card', () => {
  test('omits per-issue plan review settings on a full plan', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { plan_path: 'docs/plans/task.md' },
      workflow: { route: 'full_plan' }
    });
    await settle();

    await openEffective(mount);

    expect(rowOf(mount, 'plan_review_model')).toBeNull();
    panel.destroy();
  });

  test('renders native disclosure closed with actual defaults and all source counts', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();

    const details = /** @type {HTMLDetailsElement} */ (
      mount.querySelector('details[data-seam="effective-settings"]')
    );
    const summary = /** @type {HTMLElement} */ (
      details.querySelector('summary[data-seam="effective-settings-toggle"]')
    );

    expect(details.open).toBe(false);
    expect(details.querySelector('.detail-effective__body')).toBeNull();
    expect(summary.textContent).toContain('오케');
    expect(summary.textContent).toContain('워커');
    expect(summary.textContent).toContain('5.6-sol');
    expect(summary.textContent).toContain('핀 0');
    expect(summary.textContent).toContain('전역 0');
    expect(summary.textContent).toContain('기본 13');
    expect(
      summary.querySelector('.detail-effective__summary')?.getAttribute('title')
    ).toContain('gpt-5.6-sol');
    panel.destroy();
  });

  test('marks a bead-pinned key as 핀', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, { metadata: { impl_model: 'sol' } });
    await settle();
    await openEffective(mount);

    const row = rowOf(mount, 'impl_model');

    expect(
      row.querySelector('.detail-layer-rail')?.getAttribute('data-source')
    ).toBe('pin');
    expect(row.textContent).toContain('핀');
    expect(row.textContent).toContain('sol');
    panel.destroy();
  });

  test('marks a workspace kv value as 전역', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      session_defaults: { impl_model: 'sol' }
    });
    await settle();
    await openEffective(mount);

    const row = rowOf(mount, 'impl_model');

    expect(
      row.querySelector('.detail-layer-rail')?.getAttribute('data-source')
    ).toBe('global');
    expect(row.textContent).toContain('전역');
    panel.destroy();
  });

  test('shows a 기본 row with the projected actual value', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();
    await openEffective(mount);

    const row = rowOf(mount, 'impl_model');

    expect(
      row.querySelector('.detail-layer-rail')?.getAttribute('data-source')
    ).toBe('base');
    expect(row.textContent).toContain('5.6-sol');
    expect(
      row.querySelector('.detail-effective__v')?.getAttribute('title')
    ).toBe('gpt-5.6-sol');
    panel.destroy();
  });

  test('shows the Astra reviewer model and preset effort', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { impl_review_model: 'astra' }
    });
    await settle();
    await openEffective(mount);

    const model_row = rowOf(mount, 'impl_review_model');
    const effort_row = rowOf(mount, 'impl_review_effort');

    expect(model_row.textContent).toContain('6-astra');
    expect(
      model_row.querySelector('.detail-effective__v')?.getAttribute('title')
    ).toBe('gpt-6-astra');
    expect(effort_row.textContent).toContain('xhigh');
    panel.destroy();
  });

  test('marks self and skip review speeds not applicable and disables them', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: {
        spec_review_model: 'self',
        spec_review_speed: 'fast',
        impl_review_model: 'skip',
        impl_review_speed: 'fast'
      }
    });
    await settle();
    await openEffective(mount);

    expect(rowOf(mount, 'spec_review_speed')).toBeNull();
    const row = rowOf(mount, 'impl_review_speed');
    const select = /** @type {HTMLSelectElement} */ (
      row.querySelector('select[data-edit-key="impl_review_speed"]')
    );
    expect(row.textContent).toContain('해당 없음');
    expect(select.disabled).toBe(true);
    panel.destroy();
  });

  test.each([
    ['route default', { route: 'quick_fix' }, {}],
    ['issue model pin alone', { route: 'quick_fix', impl_model: 'sol' }, {}],
    [
      'explicit main over a model pin',
      { route: 'quick_fix', impl_dispatch: 'main', impl_model: 'sol' },
      {}
    ],
    [
      'workspace main',
      { route: 'quick_fix' },
      { quick_fix_impl_dispatch: 'main' }
    ]
  ])(
    'hides delegated settings for %s',
    async (_name, metadata, session_defaults) => {
      const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
      const { panel } = seed(mount, { metadata, session_defaults });
      await settle();
      await openEffective(mount);

      expect(rowOf(mount, 'impl_dispatch').textContent).toContain('메인');
      for (const key of [
        'impl_runtime',
        'impl_model',
        'impl_effort',
        'impl_speed'
      ]) {
        expect(rowOf(mount, key)).toBeNull();
      }
      panel.destroy();
    }
  );

  test.each([
    ['explicit delegation', { impl_dispatch: 'delegated' }, {}],
    ['workspace model', {}, { quick_fix_impl_model: 'sol' }]
  ])(
    'shows delegated settings for %s',
    async (_name, metadata, session_defaults) => {
      const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
      const { panel } = seed(mount, {
        metadata: { route: 'quick_fix', ...metadata },
        session_defaults
      });
      await settle();

      await openEffective(mount);

      for (const key of ['impl_runtime', 'impl_model', 'impl_effort']) {
        expect(rowOf(mount, key)).not.toBeNull();
        expect(
          /** @type {HTMLSelectElement} */ (
            rowOf(mount, key).querySelector('select')
          ).disabled
        ).toBe(false);
      }
      panel.destroy();
    }
  );

  test.each([
    ['codex', 'sol', true],
    ['claude', 'opus', false],
    ['auto', 'sol', true],
    ['auto', 'auto', false]
  ])(
    'shows implementation speed for %s/%s only when supported',
    async (runtime, model, visible) => {
      const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
      const { panel } = seed(mount, {
        metadata: {
          route: 'quick_fix',
          impl_dispatch: 'delegated',
          impl_runtime: runtime,
          impl_model: model
        }
      });
      await settle();

      await openEffective(mount);

      expect(rowOf(mount, 'impl_speed') !== null).toBe(visible);
      panel.destroy();
    }
  );

  test('restores delegated values after switching through main without clearing them', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const metadata = {
      route: 'quick_fix',
      impl_dispatch: 'delegated',
      impl_runtime: 'codex',
      impl_model: 'sol',
      impl_effort: 'medium',
      impl_speed: 'fast'
    };
    const transport = vi.fn(
      async (/** @type {string} */ type, /** @type {any} */ payload) => {
        if (type === 'get-session-defaults') {
          return { values: {}, warnings: [] };
        }
        if (type === 'update-exec-settings') {
          return {
            ...BASE_ISSUE,
            metadata: { ...metadata, [payload.key]: payload.value }
          };
        }
        return [];
      }
    );
    const { panel } = seed(mount, { metadata, transport });
    await settle();
    await openEffective(mount);
    transport.mockClear();

    for (const dispatch of ['main', 'delegated']) {
      const select = /** @type {HTMLSelectElement} */ (
        mount.querySelector('[data-edit-key="impl_dispatch"]')
      );
      select.value = dispatch;
      select.dispatchEvent(new Event('change'));
      await settle();

      for (const key of [
        'impl_runtime',
        'impl_model',
        'impl_effort',
        'impl_speed'
      ]) {
        if (dispatch === 'main') {
          expect(rowOf(mount, key)).toBeNull();
        } else {
          expect(
            /** @type {HTMLSelectElement} */ (
              rowOf(mount, key).querySelector('select')
            ).value
          ).toBe(metadata[/** @type {keyof typeof metadata} */ (key)]);
        }
      }
    }

    expect(transport.mock.calls).toEqual(
      ['main', 'delegated'].map((value) => [
        'update-exec-settings',
        { id: 'UI-1', key: 'impl_dispatch', value }
      ])
    );
    panel.destroy();
  });

  test('excludes hidden delegated settings from collapsed counts', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { route: 'quick_fix', impl_dispatch: 'main', impl_model: 'sol' }
    });

    await settle();

    expect(
      mount.querySelector('.detail-effective__count--pin')?.textContent
    ).toBe('핀 1');
    expect(
      mount.querySelector('.detail-effective__count--base')?.textContent
    ).toBe('기본 8');
    panel.destroy();
  });

  test('lets a bead pin beat the workspace default', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { workflow_mode: 'standard' },
      session_defaults: { workflow_mode: 'fast_track' }
    });
    await settle();
    await openEffective(mount);

    const row = rowOf(mount, 'workflow_mode');

    expect(row.textContent).toContain('standard');
    expect(
      row.querySelector('.detail-layer-rail')?.getAttribute('data-source')
    ).toBe('pin');
    panel.destroy();
  });

  test('reads the Worker group from the queue orchestration values', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      queue: { orchestration_model: 'opus' }
    });
    await settle();
    await openEffective(mount);

    const row = rowOf(mount, 'orchestration_model');

    expect(row.textContent).toContain('opus');
    expect(
      row.querySelector('.detail-layer-rail')?.getAttribute('data-source')
    ).toBe('global');
    panel.destroy();
  });

  test('counts the pinned and workspace-sourced keys in the summary', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { impl_model: 'sol', impl_runtime: 'codex' },
      session_defaults: { workflow_mode: 'fast_track' }
    });
    await settle();

    expect(
      mount.querySelector('.detail-effective__count--pin')?.textContent
    ).toContain('2');
    expect(
      mount.querySelector('.detail-effective__count--global')?.textContent
    ).toContain('1');
    panel.destroy();
  });

  test.each([
    ['runtime', 'model'],
    ['model', 'runtime']
  ])(
    'keeps a conflicting %s draft until the %s and effort can be saved together',
    async (first, second) => {
      const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
      const controller = {
        orchestration_runtime: 'claude',
        orchestration_model: 'opus',
        orchestration_effort: 'high'
      };
      const transport = vi.fn(async (/** @type {string} */ type) =>
        type === 'update-exec-settings'
          ? { ...BASE_ISSUE, metadata: controller }
          : []
      );
      const { panel } = seed(mount, {
        queue: {
          assignment_version: 1,
          orchestration_runtime: 'codex',
          orchestration_model: 'sol',
          orchestration_effort: 'medium'
        },
        transport
      });
      await settle();
      await openEffective(mount);
      transport.mockClear();
      /** @param {string} axis */
      function edit(axis) {
        const key = 'orchestration_' + axis;
        const select = /** @type {HTMLSelectElement} */ (
          mount.querySelector('[data-edit-key="' + key + '"]')
        );
        select.value = /** @type {Record<string,string>} */ (controller)[key];
        select.dispatchEvent(new Event('change'));
      }

      edit(first);
      await settle();
      edit(second);
      await settle();

      expect(transport).not.toHaveBeenCalled();
      expect(panel.hasDraft()).toBe(true);
      expect(mount.querySelector('[data-controller-notice]')).not.toBeNull();
      edit('effort');
      await settle();
      expect(transport.mock.calls).toEqual([
        ['update-exec-settings', { id: 'UI-1', controller }]
      ]);
      expect(panel.hasDraft()).toBe(false);
      panel.destroy();
    }
  );

  test('writes workflow_mode=standard as a literal, not a deletion', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel, transport } = seed(mount);
    await settle();
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-seam="effective-settings-toggle"]')
    ).click();

    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('select[data-edit-key="workflow_mode"]')
    );
    select.value = 'standard';
    select.dispatchEvent(new Event('change'));
    await settle();

    expect(transport).toHaveBeenCalledWith('update-exec-settings', {
      id: 'UI-1',
      key: 'workflow_mode',
      value: 'standard'
    });
    panel.destroy();
  });

  test('sends an empty value for the (기본) choice — the only deletion', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel, transport } = seed(mount, {
      metadata: { workflow_mode: 'fast_track' }
    });
    await settle();
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-seam="effective-settings-toggle"]')
    ).click();

    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('select[data-edit-key="workflow_mode"]')
    );
    select.value = '';
    select.dispatchEvent(new Event('change'));
    await settle();

    expect(transport).toHaveBeenCalledWith('update-exec-settings', {
      id: 'UI-1',
      key: 'workflow_mode',
      value: ''
    });
    panel.destroy();
  });

  test('renders orchestration pins from the applied preset readback', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn(async (/** @type {string} */ type) => {
      if (type === 'get-session-defaults') {
        return { values: {}, warnings: [] };
      }
      if (type === 'apply-impl-preset') {
        return {
          applied: true,
          conflict: false,
          revision: 4,
          issue: {
            ...BASE_ISSUE,
            metadata: {
              route: 'full_plan',
              workflow_mode: 'fast_track',
              orchestration_model: 'sol',
              orchestration_effort: 'medium',
              orchestration_speed: 'default',
              spec_review_model: 'codex',
              spec_review_effort: 'xhigh',
              spec_review_speed: 'fast',
              plan_review_model: 'fable',
              plan_review_effort: 'high',
              plan_review_speed: 'default',
              impl_review_model: 'codex',
              impl_review_effort: 'xhigh',
              impl_review_speed: 'fast',
              impl_dispatch: 'delegated',
              impl_runtime: 'codex',
              impl_model: 'sol',
              impl_effort: 'medium',
              impl_speed: 'default'
            }
          }
        };
      }
      return [];
    });
    const { panel } = seed(mount, {
      transport,
      presets: {
        revision: 4,
        presets: [
          {
            id: 'p1',
            name: '메인 구현',
            settings: {
              impl_dispatch: 'delegated',
              impl_runtime: 'codex',
              orchestration_model: 'sol',
              orchestration_effort: 'medium',
              orchestration_speed: 'default'
            },
            compatible: true
          }
        ]
      }
    });
    await settle();
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-seam="effective-settings-toggle"]')
    ).click();

    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('[data-impl-preset-select]')
    );
    select.value = 'p1';
    select.dispatchEvent(new Event('change'));
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-apply-impl-preset]')
    ).click();
    await settle();

    expect(transport).toHaveBeenCalledWith('apply-impl-preset', {
      id: 'UI-1',
      preset_id: 'p1',
      expected_revision: 4
    });
    expect(
      mount.querySelectorAll('.detail-effective__row [data-source="pin"]')
    ).toHaveLength(12);
    panel.destroy();
  });

  test('explains a profile mismatch the server refused', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn(async (/** @type {string} */ type) => {
      if (type === 'get-session-defaults') {
        return { values: {}, warnings: [] };
      }
      if (type === 'apply-impl-preset') {
        const err = /** @type {any} */ (new Error('profile mismatch'));
        err.code = 'preset_route_mismatch';
        throw err;
      }
      return [];
    });
    const { panel } = seed(mount, {
      transport,
      presets: {
        revision: 4,
        presets: [
          {
            id: 'p1',
            name: '메인 구현',
            applies_to: 'general',
            settings: { impl_runtime: 'codex' },
            compatible: true
          }
        ]
      }
    });
    await settle();
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-seam="effective-settings-toggle"]')
    ).click();

    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('[data-impl-preset-select]')
    );
    select.value = 'p1';
    select.dispatchEvent(new Event('change'));
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-apply-impl-preset]')
    ).click();
    await settle();

    expect(document.querySelector('.toast')?.textContent).toBe(
      '이 프리셋은 다른 계열이라 이 이슈에 적용할 수 없습니다.'
    );
    panel.destroy();
  });

  test('offers no preset apply until one is chosen', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      presets: { revision: 1, presets: [] }
    });
    await settle();
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-seam="effective-settings-toggle"]')
    ).click();

    expect(
      /** @type {HTMLButtonElement} */ (
        mount.querySelector('[data-apply-impl-preset]')
      ).disabled
    ).toBe(true);
    panel.destroy();
  });

  test('leaves a standard workflow mode off the collapsed value line', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();

    expect(
      mount.querySelector('.detail-effective__summary')?.textContent
    ).not.toContain('standard');
    panel.destroy();
  });

  test('names the preset the issue records once the list arrives', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: {
        applied_exec_preset: 'p1',
        impl_runtime: 'codex',
        impl_model: 'sol'
      },
      presets: {
        revision: 4,
        presets: [
          {
            id: 'p1',
            name: '메인 구현',
            applies_to: 'general',
            settings: { impl_runtime: 'codex', impl_model: 'sol' },
            compatible: true
          }
        ]
      }
    });
    await settle();

    expect(mount.querySelector('.detail-effective__applied')?.textContent).toBe(
      '프리셋 메인 구현'
    );
    panel.destroy();
  });

  test('stays silent about the recorded preset until the list arrives', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { applied_exec_preset: 'p1' }
    });
    await settle();

    expect(mount.querySelector('.detail-effective__applied')).toBe(null);
    panel.destroy();
  });

  test('groups the editor into 워크플로우 · 오케스트레이션 · 워커 구현 · 리뷰', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();
    await openEffective(mount);

    const subheads = Array.from(
      mount.querySelectorAll('.detail-effective__subhead')
    ).map((el) => el.textContent?.trim());

    expect(subheads).toEqual([
      '워크플로우',
      '오케스트레이션',
      '워커 구현',
      '리뷰'
    ]);
    panel.destroy();
  });

  test('opens on keyboard activation of the summary', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();

    const summary = /** @type {HTMLElement} */ (
      mount.querySelector('summary[data-seam="effective-settings-toggle"]')
    );
    summary.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    );
    summary.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true })
    );
    await settle();

    expect(
      /** @type {HTMLDetailsElement} */ (
        mount.querySelector('details[data-seam="effective-settings"]')
      ).open
    ).toBe(true);
    panel.destroy();
  });

  test('resets disclosure after switching to another issue', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();
    await openEffective(mount);

    panel.load('UI-2');
    panel.load('UI-1');
    await settle();

    expect(
      /** @type {HTMLDetailsElement} */ (
        mount.querySelector('details[data-seam="effective-settings"]')
      ).open
    ).toBe(false);
    panel.destroy();
  });

  test('renders distinct Codex reviewer labels with full model ids as titles', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();
    await openEffective(mount);

    const select = /** @type {HTMLSelectElement} */ (
      rowOf(mount, 'impl_review_model').querySelector('select')
    );
    const codex = /** @type {HTMLOptionElement} */ (
      Array.from(select.options).find((option) => option.value === 'codex')
    );
    const astra = /** @type {HTMLOptionElement} */ (
      Array.from(select.options).find((option) => option.value === 'astra')
    );

    expect(codex.textContent?.trim()).toBe('Codex · Sol');
    expect(codex.getAttribute('title')).toBe('gpt-5.6-sol');
    expect(astra.textContent?.trim()).toBe('Codex · Astra');
    expect(astra.getAttribute('title')).toBe('gpt-6-astra');
    panel.destroy();
  });

  test('labels the unset option with the layer that supplies the value', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      session_defaults: { impl_review_model: 'fable' }
    });
    await settle();
    await openEffective(mount);

    const harness_unset = /** @type {HTMLSelectElement} */ (
      rowOf(mount, 'workflow_mode').querySelector('select')
    ).options[0];
    const global_unset = /** @type {HTMLSelectElement} */ (
      rowOf(mount, 'impl_review_model').querySelector('select')
    ).options[0];

    expect(harness_unset.textContent?.trim()).toBe(
      '기본값 사용 — standard (harness)'
    );
    expect(global_unset.textContent?.trim()).toBe('기본값 사용 — fable (전역)');
    panel.destroy();
  });

  test('keeps a pinned value that the narrowed choice list no longer offers', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { impl_runtime: 'claude', impl_model: 'sol' }
    });
    await settle();
    await openEffective(mount);

    const select = /** @type {HTMLSelectElement} */ (
      rowOf(mount, 'impl_model').querySelector('select')
    );
    const selected = /** @type {HTMLOptionElement} */ (
      Array.from(select.options).find((option) => option.selected)
    );

    expect(selected.value).toBe('sol');
    expect(selected.textContent?.trim()).toBe('sol (비호환)');
    panel.destroy();
  });

  test('resets disclosure after panel clear and reopen', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount);
    await settle();
    await openEffective(mount);
    expect(
      /** @type {HTMLDetailsElement} */ (
        mount.querySelector('details[data-seam="effective-settings"]')
      ).open
    ).toBe(true);

    panel.clear();
    panel.load('UI-1');
    await settle();

    expect(
      /** @type {HTMLDetailsElement} */ (
        mount.querySelector('details[data-seam="effective-settings"]')
      ).open
    ).toBe(false);
    panel.destroy();
  });
});

describe('detail header 복잡 chip (UI-8x90 §5.1, UI-7nhi §4)', () => {
  const COMPLEX_META = {
    complex_reason: 'hard_diagnosis+invariant_reasoning'
  };
  const COMPLEX_LABELS = ['complex'];

  /** The two mutations the removed 즉시 적용 path used to send. */
  const EXEC_MUTATIONS = ['update-exec-settings', 'update-impl-target'];

  /**
   * @param {{ mock: { calls: any[][] } }} transport
   * @returns {string[]}
   */
  function mutationsOf(transport) {
    return transport.mock.calls
      .map((call) => String(call[0]))
      .filter((type) => EXEC_MUTATIONS.includes(type));
  }

  /** @param {HTMLElement} mount */
  function complexChip(mount) {
    return /** @type {HTMLButtonElement|null} */ (
      mount.querySelector('.detail-summary__chip--complex')
    );
  }

  /**
   * A transport whose exec mutations answer with the readback issue the panel
   * requires, so a success path can be told apart from a failure.
   *
   * @param {Record<string, unknown>} metadata
   */
  function readbackTransport(metadata) {
    return vi.fn(
      /** @type {(type: string, payload?: Record<string, unknown>) => Promise<any>} */ (
        async (/** @type {string} */ type) => {
          if (type === 'get-session-defaults') {
            return { values: {}, warnings: [] };
          }
          if (
            type === 'update-exec-settings' ||
            type === 'update-impl-target'
          ) {
            return [{ ...BASE_ISSUE, labels: COMPLEX_LABELS, metadata }];
          }
          return [];
        }
      )
    );
  }

  test('draws the chip with the shared tooltip and no model name', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: COMPLEX_META,
      labels: COMPLEX_LABELS
    });
    await settle();

    const chip = /** @type {HTMLButtonElement} */ (complexChip(mount));

    expect(chip.textContent?.trim()).toBe('복잡');
    expect(chip.title).toBe(
      '복잡한 작업으로 판정됨\n사유: 원인이 불명확하거나 재현이 불안정해 가설-검증 루프가 필요하다 · 정합성이 상태기계·동시성·불변식 추론에 달려 있다'
    );
    expect(chip.title).not.toContain('fable');
    expect(chip.dataset.state).toBeUndefined();
    expect(chip.disabled).toBe(false);
    panel.destroy();
  });

  test('keeps the chip clickable beside a manually pinned execution setting', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: { ...COMPLEX_META, orchestration_model: 'fable' },
      labels: COMPLEX_LABELS
    });
    await settle();

    const chip = /** @type {HTMLButtonElement} */ (complexChip(mount));

    expect(chip.dataset.state).toBeUndefined();
    expect(chip.disabled).toBe(false);
    panel.destroy();
  });

  test('omits the chip for a bead carrying the label without a reason', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, { metadata: {}, labels: COMPLEX_LABELS });
    await settle();

    expect(complexChip(mount)).toBe(null);
    panel.destroy();
  });

  test('omits the chip for a bead carrying the reason without the label', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, { metadata: COMPLEX_META });
    await settle();

    expect(complexChip(mount)).toBe(null);
    panel.destroy();
  });

  test('writes no metadata when the chip is clicked', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const confirmed = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const transport = readbackTransport({ ...COMPLEX_META });
    const { panel } = seed(mount, {
      metadata: COMPLEX_META,
      labels: COMPLEX_LABELS,
      transport
    });
    await settle();

    /** @type {HTMLButtonElement} */ (complexChip(mount)).click();
    await settle();
    await settle();

    expect(mutationsOf(transport)).toEqual([]);
    expect(confirmed).not.toHaveBeenCalled();
    panel.destroy();
  });

  test('opens the 사유 팝업 in the panel on a chip click', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seed(mount, {
      metadata: COMPLEX_META,
      labels: COMPLEX_LABELS
    });
    await settle();

    /** @type {HTMLButtonElement} */ (complexChip(mount)).click();

    expect(mount.querySelector('.chip-popover')?.textContent).toContain(
      '칩에 프리셋을 매려면 모니터 탭 ⚙ → 칩'
    );
    panel.destroy();
  });
});
