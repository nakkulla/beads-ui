import { render } from 'lit-html';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createDisplayPolicyStore } from './data/display-policy-store.js';
import { createExecPresetStore } from './data/exec-preset-store.js';
import { createSessionLogStore } from './data/session-log-store.js';
import { createSubscriptionIssueStore } from './data/subscription-issue-store.js';
import { createSubscriptionIssueStores } from './data/subscription-issue-stores.js';
import { createWorkerQueueStore } from './data/worker-queue-store.js';
import { DEFAULT_PROBLEM_CRITERIA } from './utils/compare-problem-criteria.js';
import { chooseContinuation } from './utils/continuation-dialog.js';
import { requestResumeInstructions } from './utils/resume-instructions-dialog.js';
import { createAdrView } from './views/adr/index.js';
import { createCompareView } from './views/compare/index.js';
import { createDetailPanel } from './views/detail-panel/index.js';
import { createMdViewer } from './views/detail-panel/md-viewer.js';
import { createFatalErrorDialog } from './views/fatal-error-dialog.js';
import { createHelpDialog } from './views/help-dialog/index.js';
import { createMonitorView } from './views/monitor/index.js';
import { createNewIssueDialog } from './views/new-issue-dialog.js';
import {
  SETTINGS_TABS,
  createSettingsDialog
} from './views/settings-dialog/index.js';
import { createUsageMeter } from './views/usage-meter.js';
import { openDeferDialog } from './views/worker/defer-dialog.js';
import { openTakeoverDialog } from './views/worker/external-wait-takeover-dialog.js';
import { createWorkerView } from './views/worker/index.js';
import { candidateCard, miniRow, queueRowOps } from './views/worker/lanes.js';
import {
  providerResumeDialogTemplate,
  providerResumeDraft
} from './views/worker/provider-resume-dialog.js';
import { createRepoOpsLogViewer } from './views/worker/repo-ops-log-viewer.js';
import { createRepoOpsScriptViewer } from './views/worker/repo-ops-script-viewer.js';
import {
  repoOpsTimelineTemplate,
  timelineView
} from './views/worker/repo-ops-timeline.js';
import { runningGridTemplate } from './views/worker/running-grid.js';
import { createTranscriptDrawer } from './views/worker/transcript-drawer.js';
import { createWorkspacePicker } from './views/workspace-picker.js';

/**
 * Design-system guards (UI-kqta §3.4). The rules themselves live in
 * `docs/design-system.md`; these checks keep them from drifting.
 */

/** @param {string} rel */
function readCss(rel) {
  return readFileSync(path.resolve(process.cwd(), rel), 'utf8');
}

const STYLES = readCss('app/styles.css');
const PREVIEW = readCss('app/next/styles.css');
const BASE = readCss('app/styles/base.css');
const COMPONENTS = readCss('app/styles/components.css');

/** Properties whose value must come from the size scale (§3.4 check 1). */
const SIZE_PROPERTY =
  /^(height|min-height|font-size|border-radius|border-(top|bottom)-(left|right)-radius|padding|padding-(top|right|bottom|left|inline|block)(-(start|end))?)$/;

const RAW_COLOR = /#[0-9a-fA-F]{3,8}\b|\b(rgba?|hsla?)\(/g;
/** In a size property any number directly followed by letters is a length
 * (`px`, `vmin`, `cqi`, …); `%`, unitless numbers and `0` are not. */
const RAW_LENGTH = /(?<![\w-])\d*\.?\d+[a-zA-Z]+/g;

/**
 * Every `prop: value` declaration of a stylesheet, comments removed. A
 * declaration ends at `;` or at the rule's closing `}` (the last one may omit
 * the semicolon) and may span lines; selectors never match because they are
 * followed by `{`.
 *
 * @param {string} css
 * @returns {Array<{ prop: string, value: string }>}
 */
function declarations(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  /** @type {Array<{ prop: string, value: string }>} */
  const out = [];
  for (const m of text.matchAll(
    /(^|[{;\s])(--[\w-]+|[a-z-]+)\s*:\s*([^;{}]+)(?:;|(?=}))/g
  )) {
    out.push({ prop: m[2], value: m[3].trim() });
  }
  return out;
}

/**
 * The value with every plain token reference (`var(--x)` without a fallback)
 * folded away, so whatever remains is literal.
 *
 * @param {string} value
 * @returns {string}
 */
function withoutTokens(value) {
  return value.replace(/var\(\s*--[\w-]+\s*\)/g, 'T');
}

/**
 * Raw colours of one declaration value. A `url(...)` payload (the select
 * arrow's inline SVG) is not a colour token surface.
 *
 * @param {string} value
 * @returns {string[]}
 */
function rawColors(value) {
  return value.replace(/url\([^)]*\)/g, '').match(RAW_COLOR) || [];
}

/**
 * Raw lengths of one size declaration: a number with a length unit outside a
 * plain token, or inside a token reference's literal fallback.
 *
 * @param {string} value
 * @returns {string[]}
 */
function rawLengths(value) {
  return withoutTokens(value).match(RAW_LENGTH) || [];
}

/**
 * Split a selector list on its top-level commas only — `:is(button, summary)`
 * is one selector.
 *
 * @param {string} list
 * @returns {string[]}
 */
function topLevelSplit(list) {
  /** @type {string[]} */
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '(') {
      depth += 1;
    } else if (list[i] === ')') {
      depth -= 1;
    } else if (list[i] === ',' && depth === 0) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  out.push(list.slice(start));
  return out;
}

/**
 * Raw colour and raw size findings of one stylesheet text.
 *
 * @param {string} css
 * @returns {string[]}
 */
function findings(css) {
  /** @type {string[]} */
  const out = [];
  for (const { prop, value } of declarations(css)) {
    for (const color of rawColors(value)) {
      out.push(`${prop}: ${value} (${color})`);
    }
    if (SIZE_PROPERTY.test(prop)) {
      for (const length of rawLengths(value)) {
        out.push(`${prop}: ${value} (${length})`);
      }
    }
  }
  return out;
}

describe('raw-value scanner', () => {
  test('flags a last declaration without a trailing semicolon', () => {
    const found = findings('.ui-chip { height: 27px }');

    expect(found).toEqual(['height: 27px (27px)']);
  });

  test('flags a length unit outside the common unit list', () => {
    const found = findings('.ui-chip { padding: 2vmin; }');

    expect(found).toEqual(['padding: 2vmin (2vmin)']);
  });

  test('allows zero, percentages and unitless token multipliers', () => {
    const found = findings(
      '.ui-chip { height: 0; border-radius: 50%; min-height: calc(var(--sp-12) * 5) }'
    );

    expect(found).toEqual([]);
  });
});

describe('design-system CSS rules (§3.4 check 1)', () => {
  test.each([
    ['app/styles.css', STYLES],
    ['app/next/styles.css', PREVIEW],
    ['app/styles/base.css', BASE],
    ['app/styles/components.css', COMPONENTS]
  ])('keeps %s free of raw colours and raw sizes', (_name, css) => {
    const found = findings(css);

    expect(found).toEqual([]);
  });

  test('styles only elements that carry a part class in components.css', () => {
    const selectors = COMPONENTS.replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@media[^{]*{/g, '')
      .match(/[^{}]+(?={)/g)
      ?.flatMap((list) => topLevelSplit(list))
      .map((sel) => sel.trim())
      .filter(Boolean);

    expect(selectors?.length).toBeGreaterThan(0);
    expect(
      (selectors || []).filter(
        (sel) =>
          !/\.(op-btn|ui-field|ui-input|ui-select|ui-chip|ui-notice)\b/.test(
            sel
          )
      )
    ).toEqual([]);
  });

  test('keeps the global select arrow room on the select part', () => {
    const select_rule =
      COMPONENTS.match(/\nselect\.ui-select\s*{([^}]*)}/)?.[1] || '';
    const global_select = STYLES.match(/\nselect\s*{([^}]*)}/)?.[1] || '';

    expect(global_select).toContain('padding-right: calc(var(--sp-12) * 2)');
    expect(select_rule).toContain(
      'padding: 0 calc(var(--sp-12) * 2) 0 var(--sp-6)'
    );
  });

  test('gives the arrowless select variant symmetric padding and no arrow', () => {
    const bare_rule =
      COMPONENTS.match(/\nselect\.ui-select--bare\s*{([^}]*)}/)?.[1] || '';

    expect(bare_rule).toContain('padding: 0 var(--sp-6)');
    expect(bare_rule).toContain('background-image: none');
  });
});

/**
 * Ratchet (§3.4 check 2): raw colour literals in any declaration plus raw
 * lengths (any number with a unit) in size declarations, over every stylesheet
 * outside tokens.css. UI-kqta lowered it from 470 (base d24f47a1: 194 colours +
 * 276 sizes) to 428 (194 + 234); the UI-k5s2 tokens unit moved the legacy
 * palette into tokens.css and tokenized the legacy shared CSS and base.css,
 * taking it to 62 (11 + 51, all in styles.css below the `.op-btn` heading); the
 * monitor unit moved the Monitor tab, header and usage meter onto the parts,
 * taking it to 57 (10 + 47); the detail unit moved the issue detail panel, the
 * transcript and repo-ops drawers, the script viewer and the Worker popovers,
 * taking it to 12 (3 + 9); the dialogs unit moved every dialog and the repo-ops
 * declaration settings, taking it to 3 (0 + 3, the compare tab's); the close
 * unit moved the compare and ADR tabs, taking it to 0. All counted with this
 * scanner. Check 1 now holds every stylesheet outside tokens.css at zero, so
 * this baseline stays 0 — never raise it.
 */
const RATCHET_BASELINE = 0;

describe('design-system ratchet (§3.4 check 2)', () => {
  test('keeps raw colours and raw sizes outside tokens.css at or under the baseline', () => {
    const count = [STYLES, BASE, COMPONENTS, PREVIEW]
      .map((css) => findings(css).length)
      .reduce((a, b) => a + b, 0);

    expect(count).toBeLessThanOrEqual(RATCHET_BASELINE);
  });
});

/**
 * One selector with its whitespace collapsed, so a selector prettier wrapped
 * over several lines compares equal to its one-line spelling.
 *
 * @param {string} selector
 * @returns {string}
 */
function normalizeSelector(selector) {
  return selector
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();
}

/**
 * The declarations of every styles.css rule whose selector list carries
 * `selector`, comments removed and whitespace collapsed.
 *
 * @param {string} selector
 * @returns {string}
 */
function declarationsFor(selector) {
  const wanted = normalizeSelector(selector);
  const text = STYLES.replace(/\/\*[\s\S]*?\*\//g, '');
  return Array.from(text.matchAll(/([^{};]+)\{([^{}]*)\}/g))
    .filter((m) => topLevelSplit(m[1]).map(normalizeSelector).includes(wanted))
    .map((m) => m[2].replace(/\s+/g, ' ').trim())
    .join(' ');
}

/**
 * Dialog controls whose role rule states a colour of its own. The global
 * `button:hover` only changed brightness, so each hover restates that colour
 * over the part hover (0,2,1) and its `--accent` (UI-k5s2 dialogs gate-r1).
 *
 * @type {Array<[string, string[]]>}
 */
const DIALOG_HOVER_COLOURS = [
  [
    '.new-issue__close:hover:not(:disabled)',
    ['border-color: var(--button-border)', 'color: var(--button-fg)']
  ],
  [
    '.new-issue__actions > .op-btn:hover:not(:disabled)',
    ['border-color: var(--button-border)', 'color: var(--button-fg)']
  ],
  [
    '.fatal-error__actions > .btn:hover:not(:disabled)',
    ['border: 1px solid var(--button-border)', 'color: var(--button-fg)']
  ],
  [
    '.fatal-error__actions > .btn.primary:hover:not(:disabled)',
    ['border-color: color-mix(in srgb, var(--link) 32%, var(--button-border))']
  ],
  [
    '.settings-dialog__controls > :is([data-worker-url-refresh], [data-worker-common-save], [data-worker-common-clear], [data-worker-common-cancel]):hover:not(:disabled)',
    ['border-color: var(--button-border)', 'color: var(--button-fg)']
  ],
  [
    '.settings-dialog__seg button:hover:not(:disabled)',
    ['border: 0', 'color: var(--text-muted)']
  ],
  [
    ".settings-dialog__seg button[aria-pressed='true']:hover:not(:disabled)",
    ['background: var(--bg-card)', 'color: var(--text-title)']
  ],
  [
    '.settings-dialog__tab:hover:not(:disabled)',
    ['border-color: currentColor', 'color: var(--text-primary)']
  ],
  [
    ".settings-dialog__tab[aria-selected='true']:hover:not(:disabled)",
    ['border-color: currentColor', 'color: var(--text-title)']
  ],
  [
    '.settings-dialog__close:hover:not(:disabled)',
    ['border-color: var(--border-chip)', 'color: var(--text-muted)']
  ],
  [
    '.settings-dialog__btn:hover',
    ['border-color: var(--border-card)', 'color: var(--text-title)']
  ],
  [
    '.help-dialog__close:hover:not(:disabled)',
    ['border: 1px solid var(--border-chip)', 'color: var(--text-secondary)']
  ],
  ['.wait-summary__item:hover:not(:disabled)', ['border: 0', 'color: inherit']],
  [
    '.worker-repo-ops__vd-cmd--link:hover:not(:disabled)',
    ['border-color: currentColor', 'color: var(--accent-child)']
  ]
];

describe('dialog hover colours (UI-k5s2 dialogs)', () => {
  test.each(DIALOG_HOVER_COLOURS)(
    'restates the pre-part hover colour of %s',
    (selector, expected) => {
      const declarations = declarationsFor(selector);

      expect(declarations).not.toBe('');
      for (const declaration of expected) {
        expect(declarations).toContain(declaration);
      }
    }
  );
});

const PART_CLASSES = ['op-btn', 'ui-input', 'ui-select', 'ui-chip'];

/** Native-size controls with no part (docs/design-system.md §2·§4). */
const NATIVE_CONTROL = 'input[type=checkbox], input[type=radio]';

/**
 * Controls of a rendered surface that carry no part class. Checkboxes and
 * radios keep their native size and have no part, so they are not counted. A
 * control inside a `.ui-field` is sized by the field, and one inside a
 * `.ui-chip` is that chip's own label or `✕` — the chip part sizes it.
 *
 * @param {ParentNode} root
 * @returns {string[]}
 */
function controlsWithoutPart(root) {
  return Array.from(root.querySelectorAll('button, input, select'))
    .filter((el) => !el.matches(NATIVE_CONTROL))
    .filter(
      (el) =>
        !PART_CLASSES.some((cls) => el.classList.contains(cls)) &&
        !el.closest('.ui-field') &&
        !el.parentElement?.closest('.ui-chip')
    )
    .map(
      (el) =>
        `${el.tagName.toLowerCase()}.${el.className || '(no class)'} ${el.textContent?.trim().slice(0, 20) || ''}`
    );
}

const RECEIPT = 'codex@' + 'a'.repeat(40);

function issueStores() {
  /** @type {Map<string, any>} */
  const stores = new Map();
  /** @param {string} id */
  function getStore(id) {
    let store = stores.get(id);
    if (!store) {
      store = createSubscriptionIssueStore(id);
      stores.set(id, store);
    }
    return store;
  }
  const now = Date.now();
  /**
   * @param {string} key
   * @param {any[]} issues
   */
  const seed = (key, issues) =>
    getStore(key).applyPush({ type: 'snapshot', id: key, revision: 1, issues });
  seed('tab:worker:ready', [
    {
      id: 'RD-1',
      title: 'ready with spec',
      status: 'open',
      priority: 1,
      updated_at: now,
      spec_id: 'SPEC-1',
      labels: ['ui'],
      metadata: { route: 'spec_backed', spec_review: RECEIPT }
    },
    {
      id: 'RD-2',
      title: 'ready quick fix',
      status: 'open',
      priority: 2,
      updated_at: now,
      metadata: { route: 'quick_fix' }
    }
  ]);
  seed('tab:worker:blocked', [
    {
      id: 'BL-1',
      title: 'blocked',
      status: 'open',
      priority: 2,
      updated_at: now,
      dependencies: ['DEP-1'],
      metadata: { route: 'spec_backed', spec_review: RECEIPT }
    }
  ]);
  return {
    getStore,
    /** @param {string} id */
    snapshotFor(id) {
      return getStore(id).snapshot().slice();
    },
    subscribe() {
      return () => {};
    }
  };
}

/**
 * A queue that lights up the toolbar, KPI, filters, every lane head and the
 * three card renderers: waiting rows (parallel + serial), a running, a failed
 * and a waiting tile, a PR-wait row and a done row.
 *
 * @returns {any}
 */
function richQueue() {
  const now = Date.now();
  return {
    revision: 1,
    auto_advance: true,
    slots: 2,
    serial_lane_count: 2,
    serial_lanes: [
      { id: 's1', entries: [{ bead_id: 'S1-1', added_at: 1 }] },
      { id: 's2', entries: [] }
    ],
    queue: [
      { bead_id: 'Q1', added_at: now },
      { bead_id: 'Q2', added_at: 2 },
      { bead_id: 'R1', added_at: 3 }
    ],
    done: [{ bead_id: 'D1', added_at: now, outcome: 'merged' }],
    pr_wait: [{ bead_id: 'PR-1', added_at: 1 }],
    pr_observations: {
      'PR-1': {
        pr: {
          number: 304,
          url: 'https://github.com/o/r/pull/304',
          state: 'OPEN',
          head_sha: 'a'.repeat(40)
        },
        verify: null,
        error: null,
        observed_at: 1,
        gate: {
          enabled: true,
          tier: 'eligible',
          gate_badge: '머지 가능',
          base_badge: '최신',
          reason: null
        }
      }
    },
    attempts: {
      a1: {
        attempt_id: 'a1',
        bead_id: 'R1',
        status: 'running',
        runner: 'claude',
        model: 'opus',
        session_id: 'sid',
        started_at: now - 5000
      },
      a3: {
        attempt_id: 'a3',
        bead_id: 'X9',
        status: 'failed',
        repo: '/repo',
        cause: 'verify_failed:base_not_ancestor'
      },
      aw: {
        attempt_id: 'aw',
        bead_id: 'W1',
        status: 'waiting',
        started_at: 20,
        finished_at: 30,
        session_id: 'saved',
        cause: 'session_ended_unresolved'
      }
    },
    bead_titles: { Q1: 'q one', Q2: 'q two', 'S1-1': 's one', D1: 'done' }
  };
}

/**
 * Render the whole Worker tab body into a fresh mount.
 *
 * @param {boolean} mobile
 * @param {ReturnType<typeof richQueue>} [queue]
 * @returns {HTMLElement}
 */
function renderWorkerTab(mobile, queue = richQueue()) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: mobile
      ? () => ({
          matches: true,
          media: '(max-width: 640px)',
          addEventListener() {},
          removeEventListener() {}
        })
      : undefined
  });
  window.localStorage.setItem(
    'beads-ui.worker.lane-collapsed',
    JSON.stringify({ lanes: { done: false }, areas: {} })
  );
  window.localStorage.setItem(
    'beads-ui.worker.candidate-filter',
    JSON.stringify({ show_blocked: true, readiness: 'all' })
  );
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const queueStore = createWorkerQueueStore();
  queueStore.set(queue);
  createWorkerView(mount, {
    issueStores: issueStores(),
    queueStore,
    transport: vi.fn(async () => ({ ok: true })),
    getWorkspacePath: () => '/repo'
  });
  return mount;
}

/**
 * The failed discard projection whose retry, abandon and resolve exits are all
 * open — every action the tile and the row foot can draw at once.
 *
 * @returns {any}
 */
function failedDiscard() {
  return {
    action: true,
    enabled: true,
    label: '재시도',
    title: '폐기 실패',
    error: 'dirty_submodule',
    confirmation: 'unmerged',
    operation: { operation_id: 'op-1', phase: 'requested', kind: 'discard' },
    abandon: { action: true, label: '폐기 포기', title: '폐기 포기' }
  };
}

/**
 * All five slot-1 Bead attribute chips of one renderer state (UI-refs §6):
 * `worker-ineligible` or `세션 권장`/`세션 실행` (exclusive), `복잡`, `frontend`,
 * `backend` and the `quick_fix` review chip.
 *
 * @param {'ineligible'|'session'} lane_chip
 * @param {Record<string, any>} [workflow]
 * @returns {Record<string, any>}
 */
function attributeFields(lane_chip, workflow = { route: 'spec_backed' }) {
  return {
    root_dir: '/repo',
    labels: [
      lane_chip === 'ineligible' ? 'worker-ineligible' : 'session-preferred',
      'complex',
      'frontend',
      'backend'
    ],
    ...(lane_chip === 'ineligible'
      ? { worker_ineligible: true }
      : {
          session_preferred: true,
          session_preferred_reason: 'external_roundtrip',
          exec_lane: 'session'
        }),
    complex_reason: 'hard_diagnosis',
    chip_metadata: {},
    workflow: {
      ...workflow,
      quick_fix_review: { state: 'reviewed', missing: [], digest: 'abc' }
    }
  };
}

/**
 * Card renderer variants the queue fixture alone cannot reach: every row foot
 * action, every tile action and the candidate dependency chips. Every state
 * also carries all five slot-1 attribute chips (UI-refs §6).
 *
 * @returns {HTMLElement}
 */
function renderCardVariants() {
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  /** @type {any[]} */
  const rows = [
    {
      ...attributeFields('session'),
      id: 'D-1',
      title: 'done row',
      lane: 'done',
      done: true,
      draggable: false
    },
    {
      ...attributeFields('ineligible'),
      id: 'D-2',
      title: 'monitor done row',
      lane: 'done',
      done: true,
      draggable: false,
      done_layout: 'three_line',
      workspace_name: 'repo'
    },
    {
      ...attributeFields('ineligible'),
      id: 'PR-1',
      title: 'pr row',
      lane: 'pr_wait',
      done: false,
      draggable: false,
      merge_action: true,
      merge_enabled: true,
      shelve_action: 'shelve',
      shelve_enabled: true,
      discard_action: true,
      resolve_action: true,
      handoff_action: true
    },
    {
      // 핀이 있는 외부 PR 행의 긴 대상 저장소 라벨 (UI-k467 §3.8).
      ...attributeFields('session'),
      id: 'PR-3',
      title: 'foreign pr row',
      lane: 'pr_wait',
      done: false,
      draggable: false,
      merge_action: true,
      merge_enabled: true,
      merge_truncate: true,
      merge_label:
        '머지 ↗ research-repo-template-with-a-rather-long-repository-name',
      merge_title:
        'acme/research-repo-template-with-a-rather-long-repository-name',
      foreign_repo:
        'acme/research-repo-template-with-a-rather-long-repository-name',
      foreign_pinned: true,
      shelve_action: 'shelve',
      shelve_enabled: true
    },
    {
      // 보관 행의 `⏸ 보류로 전환` (UI-0d9i §3.1).
      ...attributeFields('ineligible'),
      id: 'PR-4',
      title: 'shelved row',
      lane: 'pr_wait',
      done: false,
      draggable: false,
      shelved: true,
      shelve_action: 'unshelve',
      shelve_enabled: true,
      defer_action: true,
      defer_enabled: true
    },
    {
      ...attributeFields('session'),
      id: 'PR-2',
      title: 'merging row',
      lane: 'pr_wait',
      done: false,
      draggable: false,
      cancel_action: true,
      discard: failedDiscard()
    },
    {
      ...attributeFields('ineligible'),
      id: 'Q-1',
      title: 'parked row',
      lane: 'queue',
      done: false,
      draggable: true,
      revise_action: true,
      revise_enabled: true,
      dependency_chips: {
        predecessors: [{ id: 'UI-p', label: '⛓ UI-p', openable: true }],
        dependents: [{ id: 'UI-d', label: '→ UI-d', openable: true }],
        released: [{ id: 'UI-r', label: '🔓 UI-r' }],
        scope_missing: true
      }
    }
  ];
  /** @type {any[]} */
  const tiles = [
    {
      ...attributeFields('session'),
      id: 'T-1',
      bead_id: 'T-1',
      attempt_id: 'a1',
      title: 'running',
      runner: 'claude',
      model: 'opus',
      started_at: 1000,
      can_pause: true
    },
    {
      ...attributeFields('ineligible'),
      id: 'T-2',
      bead_id: 'T-2',
      attempt_id: 'a2',
      title: 'paused',
      runner: 'claude',
      model: 'opus',
      started_at: 1000,
      paused: true
    },
    {
      ...attributeFields('session'),
      id: 'T-3',
      bead_id: 'T-3',
      attempt_id: 'a3',
      title: 'failed',
      runner: 'claude',
      model: 'opus',
      started_at: 1,
      failed: true,
      status: 'failed',
      status_label: '실패',
      failure: {
        cause: 'runner_exit',
        attempt_id: 'a3',
        resume_eligible: true
      },
      discard: failedDiscard(),
      resolve_action: true,
      resolve_enabled: true
    }
  ];
  render(
    [
      ...rows.map((row) => miniRow(row, { actions: queueRowOps(row) })),
      runningGridTemplate(tiles),
      candidateCard(
        /** @type {any} */ ({
          ...attributeFields('ineligible', {
            route: 'quick_fix',
            route_source: 'explicit',
            stages: {
              impl: { fill: 'none', glyph: null, stale: false },
              close: { fill: 'none', glyph: null, stale: false }
            }
          }),
          id: 'C-1',
          title: 'candidate',
          draggable: false,
          queue_placeable: true,
          lane: 'candidate',
          reason: '',
          dependency_chips: {
            predecessors: [{ id: 'UI-p', label: '⛓ UI-p', openable: true }]
          }
        })
      ),
      // 「보류 N」 카드의 `↺ 되살리기` (UI-0d9i §3.5).
      candidateCard(
        /** @type {any} */ ({
          ...attributeFields('session'),
          id: 'DF-1',
          title: 'deferred',
          draggable: false,
          queue_placeable: false,
          lane: 'candidate',
          reason: ''
        }),
        null,
        { variant: 'deferred', revive: true }
      )
    ],
    mount
  );
  return mount;
}

describe('Worker tab controls use parts (§3.4 check 3)', () => {
  afterEach(() => {
    window.localStorage.clear();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined
    });
  });

  test('allows long identifiers to wrap in PR location notices', () => {
    const queue = richQueue();
    queue.pr_observations['PR-1'].gate.tier = 'closed_unmerged';
    const mount = renderWorkerTab(false, queue);
    const style = document.createElement('style');
    style.textContent = COMPONENTS;
    mount.append(style);

    const notice = mount.querySelector('[role="status"][data-pr-location]');
    const wrap = notice && getComputedStyle(notice).overflowWrap;
    style.remove();

    expect(wrap).toBe('anywhere');
  });

  test('draws every desktop Worker tab control with a part', () => {
    const mount = renderWorkerTab(false);

    const controls = mount.querySelectorAll('button, input, select');

    expect(controls.length).toBeGreaterThan(20);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws every mobile Worker tab control with a part', () => {
    const mount = renderWorkerTab(true);

    const controls = mount.querySelectorAll('button, input, select');

    expect(controls.length).toBeGreaterThan(20);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws every card renderer action and chip button with a part', () => {
    const mount = renderCardVariants();

    const controls = mount.querySelectorAll('button');

    expect(controls.length).toBeGreaterThan(15);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws all five slot-1 attribute chips on every card renderer state (UI-refs §6)', () => {
    const mount = renderCardVariants();

    const cards = Array.from(
      mount.querySelectorAll(
        '.worker-card[data-bead-id], .worker-mini[data-bead-id], .rtile[data-bead-id]'
      )
    );
    const counts = cards.map(
      (card) => card.querySelectorAll('.worker-attrs > *').length
    );

    expect(cards.length).toBe(12);
    expect(counts).toEqual(cards.map(() => 5));
  });

  test('draws a long foreign merge label on the truncating button part', () => {
    const mount = renderCardVariants();

    const button = mount.querySelector(
      '.worker-mini[data-bead-id="PR-3"] .worker-mini__merge'
    );

    expect(Array.from(button?.classList || [])).toEqual(
      expect.arrayContaining(['op-btn', 'op-btn--truncate'])
    );
    expect(button?.querySelector(':scope > span')?.textContent).toContain(
      'research-repo-template-with-a-rather-long-repository-name'
    );
  });

  test('draws the arrowless lane sort and filter selects on the bare select variant', () => {
    const mount = renderWorkerTab(false);

    const selects = Array.from(mount.querySelectorAll('select.worker-sort'));

    expect(selects.length).toBeGreaterThan(1);
    expect(
      selects.every((el) => el.classList.contains('ui-select--bare'))
    ).toBe(true);
  });

  test('keeps chip buttons on the chip part rather than the button part', () => {
    const mount = renderCardVariants();

    const chips = Array.from(
      mount.querySelectorAll('button.ctl-chip, button.worker-dep')
    );

    expect(chips.length).toBeGreaterThan(0);
    expect(chips.every((el) => el.classList.contains('ui-chip'))).toBe(true);
    expect(chips.some((el) => el.classList.contains('op-btn'))).toBe(false);
  });

  test('draws the stepper document cell of a card with a part', () => {
    document.body.innerHTML = '<div id="m"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const none = { fill: 'none', glyph: null, stale: false, receipt: null };

    render(
      candidateCard(
        /** @type {any} */ ({
          id: 'C-2',
          title: 'spec candidate',
          draggable: false,
          lane: 'candidate',
          reason: '',
          workflow: {
            route: 'spec_backed',
            route_source: 'explicit',
            stages: {
              spec: {
                ...none,
                fill: 'full',
                doc: { path: 'docs/spec.md', missing_state: null }
              },
              impl: none,
              pr: none,
              merge: none
            }
          }
        }),
        null,
        { onOpenDoc: vi.fn() }
      ),
      mount
    );

    expect(mount.querySelectorAll('button.seg--doc').length).toBe(1);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });
});

/**
 * Two repositories that light up the Monitor deck (tiles, switches, totals),
 * every lane head, the candidate sections and filter, both wait areas with a
 * serial lane, a running and a failed tile, a PR-wait row and a done row.
 *
 * @param {number} now
 * @returns {Array<Record<string, any>>}
 */
function monitorWorkspaces(now) {
  return [
    {
      root_dir: '/repo-a',
      name: 'repo-a',
      revision: 1,
      queue: [{ bead_id: 'A-q', added_at: now }],
      serial_lane_count: 2,
      serial_lanes: [{ id: 's1', entries: [{ bead_id: 'A-s', added_at: 1 }] }],
      pr_wait: [{ bead_id: 'A-pr', added_at: 1 }],
      pr_observations: richQueue().pr_observations,
      done: [{ bead_id: 'A-d', added_at: now, outcome: 'merged' }],
      runnable: [
        {
          bead_id: 'A-1',
          title: 'candidate a',
          updated_at: now,
          blocked_by: [],
          metadata: { route: 'quick_fix' }
        }
      ],
      attempts: {
        a1: {
          attempt_id: 'a1',
          bead_id: 'A-r',
          status: 'running',
          runner: 'claude',
          model: 'opus',
          started_at: now - 5000
        },
        a2: {
          attempt_id: 'a2',
          bead_id: 'A-f',
          status: 'failed',
          cause: 'runner_exit',
          started_at: 1,
          finished_at: 2
        }
      },
      bead_titles: { 'A-q': 'queued', 'A-s': 'serial', 'A-d': 'done' },
      wait_reasons: [
        {
          kind: 'prerequisite',
          subject: { root_dir: '/repo-a', bead_id: 'A-q' },
          headline: 'A-2 완료를 기다림',
          release: '재스캔으로 자동 복귀',
          verdict: 'normal',
          targets: [{ id: 'A-2', kind: 'issue' }],
          actions: []
        }
      ]
    },
    {
      root_dir: '/repo-b',
      name: 'repo-b',
      revision: 1,
      queue: [],
      serial_lanes: [],
      pr_wait: [],
      done: [],
      runnable: [
        {
          bead_id: 'B-1',
          title: 'candidate b',
          updated_at: now,
          blocked_by: []
        }
      ],
      attempts: {},
      pr_observations: {},
      bead_titles: {}
    }
  ];
}

/**
 * Point `window.matchMedia` at the mobile query or remove it (desktop).
 *
 * @param {boolean} mobile
 */
function stubMatchMedia(mobile) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: mobile
      ? () => ({
          matches: true,
          media: '(max-width: 640px)',
          addEventListener() {},
          removeEventListener() {}
        })
      : undefined
  });
}

/** @type {Array<{ clear: () => void }>} */
const monitor_views = [];

/**
 * Render the whole Monitor tab body — deck, lanes and their heads — into a
 * fresh mount.
 *
 * @param {boolean} mobile
 * @returns {HTMLElement}
 */
function renderMonitorTab(mobile) {
  stubMatchMedia(mobile);
  window.localStorage.setItem(
    'beads-ui.monitor.lane-collapsed',
    JSON.stringify({ lanes: { done: false }, areas: {} })
  );
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const now = Date.now();
  const workspaces = monitorWorkspaces(now);
  const states = workspaces.map((ws) => ({
    root_dir: ws.root_dir,
    name: ws.name,
    auto_advance: ws.root_dir === '/repo-a',
    auto_merge: false,
    slots: 2,
    revision: 1,
    issue_prefix: ws.name === 'repo-a' ? 'A' : 'B',
    counts: { running: 1, pr_wait: 1, queue: 2, session_active: 0 }
  }));
  const view = createMonitorView(mount, {
    gotoIssue: vi.fn(),
    transport: vi.fn(async () => null),
    router: { gotoView: vi.fn() },
    pipelineStore: /** @type {any} */ ({
      get: () => workspaces,
      getWorkspacesState: () => states,
      crossLanes: () => null,
      subscribe: () => () => {}
    }),
    getWorkspacePath: () => '/repo-a',
    switchWorkspace: vi.fn(() => Promise.resolve(null)),
    confirm: vi.fn(() => true),
    now: () => now
  });
  monitor_views.push(view);
  view.load();
  return mount;
}

describe('Monitor tab controls use parts (§3.4 check 3)', () => {
  afterEach(() => {
    while (monitor_views.length > 0) {
      monitor_views.pop()?.clear();
    }
    window.localStorage.clear();
    stubMatchMedia(false);
  });

  test('draws every desktop Monitor tab control with a part', () => {
    const mount = renderMonitorTab(false);

    const controls = mount.querySelectorAll('button, input, select');

    expect(controls.length).toBeGreaterThan(20);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws every mobile Monitor tab control with a part', () => {
    const mount = renderMonitorTab(true);

    const controls = mount.querySelectorAll('button, input, select');

    expect(controls.length).toBeGreaterThan(15);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });
});

describe('part check helper (§3.4 check 3)', () => {
  test('leaves native checkboxes and radios out of the part check', () => {
    document.body.innerHTML =
      '<input type="checkbox" /><input type="radio" /><input type="text" class="x" />';

    const missing = controlsWithoutPart(document.body);

    expect(missing).toEqual(['input.x ']);
  });

  test('counts a button inside a chip as part of that chip', () => {
    document.body.innerHTML =
      '<span class="ui-chip">ui<button class="x">×</button></span><button class="y">✕</button>';

    const missing = controlsWithoutPart(document.body);

    expect(missing).toEqual(['button.y ✕']);
  });
});

/** The `<header class="app-header">` markup of app/index.html. */
const HEADER_HTML =
  readFileSync(path.resolve(process.cwd(), 'app/index.html'), 'utf8').match(
    /<header class="app-header">[\s\S]*?<\/header>/
  )?.[0] || '';

/**
 * Serve the Claude usage with three managed accounts (one active) and answer
 * an account switch with `account_in_use`, so the card can show `[전환]` and
 * the `[그래도 전환]`·`[취소]` confirmation at once; a login start opens a
 * Claude session waiting for its pasted code (UI-xm29 login panel).
 */
function stubUsageFetch() {
  const resets_at = new Date(Date.now() + 60 * 60_000).toISOString();
  const usage = {
    available: true,
    email: 'one@example.com',
    windows: [{ key: '5h', pct: 10, resetsAt: resets_at }],
    fetchedAt: new Date().toISOString(),
    ageSeconds: 30,
    accounts: [1, 2, 3].map((number) => ({
      number,
      email: `user${number}@example.com`,
      alias: null,
      plan: 'max',
      active: number === 1,
      status: 'ok',
      windows: [],
      fetchedAt: null,
      ageSeconds: null
    }))
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((/** @type {string} */ url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/claude-usage'
              ? usage
              : url === '/api/claude-account/switch'
                ? { ok: false, error: 'account_in_use', in_use: ['UI-one'] }
                : url === '/api/account-login'
                  ? { ok: true, login_id: 'L1' }
                  : url === '/api/account-login/L1'
                    ? {
                        ok: true,
                        login_id: 'L1',
                        provider: 'claude',
                        mode: 'add',
                        number: null,
                        state: 'awaiting_user',
                        url: 'https://claude.ai/oauth/authorize',
                        user_code: null,
                        needs_code: true
                      }
                    : { available: false }
          )
      })
    )
  );
}

/** @type {Array<{ destroy: () => void }>} */
const header_parts = [];

/**
 * Mount the app header the way `main.js` does: the index.html markup, the
 * workspace picker (several visible workspaces, so the select is drawn) and
 * the usage meter (managed accounts, so each provider group is a toggle).
 *
 * @returns {Promise<HTMLElement>}
 */
async function renderHeader() {
  stubUsageFetch();
  document.body.innerHTML = HEADER_HTML;
  const header = /** @type {HTMLElement} */ (
    document.querySelector('.app-header')
  );
  const state = {
    view: 'worker',
    workspace: {
      current: { path: '/repo-a' },
      available: [{ path: '/repo-a' }, { path: '/repo-b' }],
      hidden: []
    }
  };
  header_parts.push(
    createWorkspacePicker(
      /** @type {HTMLElement} */ (document.getElementById('workspace-picker')),
      { getState: () => state, subscribe: () => () => {} },
      async () => {}
    ),
    createUsageMeter(
      /** @type {HTMLElement} */ (document.getElementById('usage-meter'))
    )
  );
  await vi.waitFor(() =>
    expect(header.querySelector('.usage-meter__toggle')).not.toBeNull()
  );
  return header;
}

describe('header controls use parts (§3.4 check 3)', () => {
  afterEach(() => {
    while (header_parts.length > 0) {
      header_parts.pop()?.destroy();
    }
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  test('draws every header control with a part', async () => {
    const header = await renderHeader();

    const controls = header.querySelectorAll('button, input, select');

    expect(controls.length).toBeGreaterThan(6);
    expect(controlsWithoutPart(header)).toEqual([]);
  });

  test('draws the project popover and the usage card controls with a part', async () => {
    const header = await renderHeader();
    /** @type {HTMLButtonElement} */ (
      header.querySelector('.workspace-picker__manage-button')
    ).click();
    /** @type {HTMLButtonElement} */ (
      header.querySelector('.usage-meter__toggle')
    ).click();
    await vi.waitFor(() =>
      expect(document.querySelector('.usage-meter__switch')).not.toBeNull()
    );

    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();
    await vi.waitFor(() =>
      expect(document.querySelector('.usage-meter__confirm')).not.toBeNull()
    );

    expect(
      document.querySelectorAll('.usage-meter__switch').length
    ).toBeGreaterThan(2);
    expect(
      document.querySelectorAll('.workspace-picker__manage-checkbox').length
    ).toBe(2);
    expect(controlsWithoutPart(document.body)).toEqual([]);
  });

  test('draws the usage card login panel and manage controls with a part', async () => {
    const header = await renderHeader();
    /** @type {HTMLButtonElement} */ (
      header.querySelector('.usage-meter__toggle')
    ).click();
    await vi.waitFor(() =>
      expect(document.querySelector('.usage-meter__manage')).not.toBeNull()
    );

    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__manage')
    ).click();
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__add')
    ).click();
    await vi.waitFor(() =>
      expect(document.querySelector('.usage-meter__login-input')).not.toBeNull()
    );

    expect(document.querySelectorAll('.usage-meter__remove').length).toBe(2);
    expect(controlsWithoutPart(document.body)).toEqual([]);
  });
});

/** Let the panel's transport replies (comments, defaults, accounts) land. */
async function settle() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

const REPORT_TEXT = [
  '## 🤖 작업 보고서',
  '> worker · attempt 1785076768091-1 · 2026-08-04T09:12:33Z',
  '',
  '**결론** — 머지 가능. 검증 전부 통과.',
  '',
  '### 진행 경과',
  '',
  '이어받아 마감했다.'
].join('\n');

/** @type {Array<{ destroy: () => void }>} */
const detail_parts = [];

/**
 * Open the issue detail panel the way `#/worker?issue=<id>` does, over a
 * fixture that lights up every section: the bar with `[↴ 대기로]` and its lane
 * menu, the plan chip popover, the gate stepper, the effective settings card
 * (expanded) with a preset, both inline editors, labels, the dependency
 * editor with its candidate list, artifacts, the task prompt toggle, session
 * history and the comment cards with the compose box.
 *
 * @returns {Promise<HTMLElement>}
 */
async function renderDetailPanel() {
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const issueStores = createSubscriptionIssueStores();
  const queueStore = createWorkerQueueStore();
  queueStore.set(
    /** @type {any} */ ({
      revision: 7,
      auto_advance: false,
      auto_merge: false,
      slots: 2,
      queue: [],
      serial_lane_count: 2,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [{ bead_id: 'UI-p1', added_at: 1 }] }
      ],
      pr_wait: [],
      done: [],
      attempts: {
        a7: {
          attempt_id: 'a7',
          bead_id: 'UI-p2',
          status: 'done',
          runner: 'claude',
          model: 'opus',
          session_id: 'sid-7',
          started_at: Date.now() - 60000,
          finished_at: Date.now() - 1000,
          usage: { input_tokens: 10, output_tokens: 2 },
          delegation_sessions: [
            {
              launch_id: 'launch-done',
              provider: 'codex',
              role: 'implementation',
              model: 'gpt-5.6-sol',
              session_id: 'session-done',
              turn_id: 'turn-1',
              status: 'done',
              started_at: 100,
              completed_at: '2026-08-18T04:27:00.000Z',
              last_event_at: 200
            }
          ]
        }
      }
    })
  );
  const execPresetStore = createExecPresetStore();
  execPresetStore.set({
    revision: 1,
    presets: [{ id: 'p1', name: '프리셋', settings: {}, compatible: true }]
  });
  const comments = [
    { id: 'c1', author: 'worker', text: REPORT_TEXT, created_at: 1 },
    { id: 'c2', author: 'ilsun yun', text: '사람 댓글', created_at: 2 }
  ];
  /** @type {Record<string, any>} */
  const replies = {
    'get-comments': comments,
    'get-session-refs': {
      bead_id: 'UI-p2',
      sessions: [
        {
          index: 0,
          provider: 'claude',
          session_id: 'a1b2c3d4-5e6f',
          host: 'mac-studio',
          current: true,
          locality: 'local',
          last_event_at: 1_700_000_000_000,
          resume_command: "claude --resume 'a1b2c3d4-5e6f'"
        }
      ]
    },
    'get-bead-timeline': {
      events: Array.from({ length: 12 }, (_, i) => ({
        at: 1000 + i,
        summary: `event ${i}`
      }))
    }
  };
  const transport = vi.fn(
    async (/** @type {string} */ type) =>
      replies[type] || { values: {}, warnings: [] }
  );
  const panel = createDetailPanel(mount, {
    issueStores,
    queueStore,
    execPresetStore,
    sessionLogStore: createSessionLogStore(),
    transport: /** @type {any} */ (transport),
    getWorkspacePath: () => '/repo',
    pipelineStore: {
      get: () => [
        {
          root_dir: '/repo',
          external_waits: [
            {
              wait_id: 'w-0123456789ab',
              root_dir: '/repo',
              bead_id: 'UI-p2',
              owner_kind: 'worker',
              stage: 'detached',
              budget: { turns_total: 3, turns_used: 3 },
              registered_at: '2026-09-21T00:00:00Z',
              next_observation_at: '2026-09-21T03:14:00Z',
              error_count: 0,
              last_error: null,
              jobs: [
                {
                  adapter: 'slurm',
                  ssh_host: 'wallace',
                  job_id: '42',
                  submitted_at: '2026-09-21T00:00:00Z',
                  log_path: '/logs/job.log',
                  state: 'RUNNING',
                  observed_at: '2026-09-21T03:12:00Z',
                  terminal: null
                }
              ],
              completion: null,
              resume: null
            }
          ],
          wait_reasons: [
            {
              kind: 'external_job',
              subject: { root_dir: '/repo', bead_id: 'UI-p2' },
              headline: 'wallace 작업 42 · RUNNING',
              release: '완료되면 같은 세션을 이어간다',
              verdict: 'normal',
              targets: [],
              actions: [
                {
                  op: 'external_wait_check',
                  label: '[지금 확인]',
                  title: '관찰을 지금 한 번 더 한다',
                  payload: { root_dir: '/repo', wait_id: 'w-0123456789ab' }
                }
              ]
            }
          ]
        }
      ]
    },
    onNavigate: vi.fn(),
    depCandidates: () => ({
      issues: [
        {
          bead_id: 'UI-c1',
          root_dir: '/repo',
          workspace_name: 'repo',
          title: 'candidate',
          lane: 'runnable'
        }
      ],
      blocked_by_map: new Map()
    }),
    onClose: vi.fn()
  });
  detail_parts.push(panel);
  issueStores.register('detail:UI-p2', {
    type: 'issue-detail',
    params: { id: 'UI-p2' }
  });
  issueStores.getStore('detail:UI-p2')?.applyPush({
    type: 'snapshot',
    id: 'detail:UI-p2',
    revision: 1,
    issues: /** @type {any} */ ([
      {
        id: 'UI-p2',
        title: 'phase 2-3',
        status: 'open',
        priority: 1,
        description: '설명 본문',
        notes: 'spec_review: codex@' + 'a'.repeat(40),
        labels: ['ui'],
        spec_id: 'docs/specs/x.md',
        comment_count: 2,
        created_at: 1,
        updated_at: 2,
        dependencies: [{ id: 'UI-p1', dependency_type: 'blocks' }],
        dependents: [{ id: 'UI-p3', dependency_type: 'blocks' }],
        metadata: {
          route: 'spec_backed',
          spec_review: RECEIPT,
          session_ref: 'claude:a1b2c3d4-5e6f@mac-studio'
        },
        workflow: {
          route: 'spec_backed',
          route_source: 'explicit',
          stages: {
            spec: {
              fill: 'done',
              glyph: null,
              stale: false,
              doc: { path: 'docs/specs/x.md' }
            },
            plan: {
              fill: 'none',
              glyph: null,
              stale: false,
              doc: { path: 'docs/plans/x.md', missing_state: 'spec_draft' }
            }
          }
        },
        plan_group: {
          plan_path: 'docs/superpowers/plans/2026-09-29-plan-landing.md',
          slug: 'plan-landing',
          index: 2,
          total: 3,
          members: [
            { id: 'UI-p1', anchor: 'Phase 1', status: 'open', blocked_by: [] },
            {
              id: 'UI-p2',
              anchor: 'Phase 2-3',
              status: 'open',
              blocked_by: ['UI-p1']
            }
          ]
        }
      }
    ])
  });
  panel.load('UI-p2');
  await settle();
  /** @param {string} selector */
  const click = (selector) =>
    /** @type {HTMLElement} */ (mount.querySelector(selector)).dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
  click('[data-seam="effective-settings-toggle"]');
  click('.detail-report__head');
  click('.detail-session__usage-toggle');
  /** @type {HTMLElement} */ (
    mount.querySelector('.detail-dep-add__input')
  ).dispatchEvent(new FocusEvent('focus', { bubbles: true }));
  await settle();
  return mount;
}

/**
 * Click one element of a rendered surface the way a pointer does.
 *
 * @param {ParentNode} root
 * @param {string} selector
 */
function clickOn(root, selector) {
  /** @type {HTMLElement} */ (root.querySelector(selector)).dispatchEvent(
    new MouseEvent('click', { bubbles: true })
  );
}

describe('issue detail panel controls use parts (§3.4 check 3)', () => {
  afterEach(() => {
    while (detail_parts.length > 0) {
      detail_parts.pop()?.destroy();
    }
    document.body.innerHTML = '';
  });

  test('draws every detail panel control with a part', async () => {
    const mount = await renderDetailPanel();

    const controls = mount.querySelectorAll('button, input, select');

    expect(mount.querySelector('.detail-dep-add__cand')).not.toBeNull();
    expect(mount.querySelector('button.detail-session__leg')).not.toBeNull();
    expect(mount.querySelector('.detail-external-wait__log')).not.toBeNull();
    expect(controls.length).toBeGreaterThan(30);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws the title and description editors with a part', async () => {
    const mount = await renderDetailPanel();

    clickOn(mount, '.detail-edit-btn[data-edit="title"]');
    clickOn(mount, '.detail-edit-btn[data-edit="description"]');

    expect(mount.querySelector('input.detail-edit__input')).not.toBeNull();
    expect(mount.querySelectorAll('.detail-edit__save').length).toBe(2);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws the lane menu of the detail bar with a part', async () => {
    const mount = await renderDetailPanel();

    clickOn(mount, '.detail-overlay__place');

    expect(
      mount.querySelectorAll('.place-menu .worker-card__place-lane').length
    ).toBeGreaterThan(1);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws the plan chip popover controls with a part', async () => {
    const mount = await renderDetailPanel();

    clickOn(mount, '.detail-summary [data-chip-key="plan"]');

    expect(
      mount.querySelectorAll('.chip-popover button, .chip-popover select')
        .length
    ).toBeGreaterThan(2);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });
});

describe('Worker tab overlays use parts (§3.4 check 3)', () => {
  afterEach(() => {
    window.localStorage.clear();
    stubMatchMedia(false);
    document.body.innerHTML = '';
  });

  test('draws the label filter popover with a part', () => {
    const mount = renderWorkerTab(false);

    clickOn(mount, '.worker-filter__labels-btn');

    expect(mount.querySelector('.worker-filter__labels-pop')).not.toBeNull();
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws the failure popover of a failed tile with a part', () => {
    const mount = renderWorkerTab(false);

    clickOn(mount, '.rtile__failure-badge');

    expect(
      mount.querySelectorAll('.rtile__failure-pop button').length
    ).toBeGreaterThan(0);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws the candidate lane menu with a part', () => {
    const mount = renderWorkerTab(false);

    clickOn(mount, '.worker-card__place[data-bead-id="RD-1"]');

    expect(
      mount.querySelectorAll(
        '.worker-card__place-menu .worker-card__place-lane'
      ).length
    ).toBeGreaterThan(1);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws a judgement chip popover with a part', () => {
    const mount = renderWorkerTab(false);

    clickOn(mount, '[data-chip-key="readiness"]');

    expect(mount.querySelector('.chip-popover')).not.toBeNull();
    expect(controlsWithoutPart(mount)).toEqual([]);
  });
});

const TOOL_USE = {
  type: 'assistant',
  message: {
    content: [
      {
        type: 'tool_use',
        id: 't1',
        name: 'Read',
        input: { file_path: '/repo/server/auth.js' }
      }
    ]
  }
};

describe('drawers and the script viewer use parts (§3.4 check 3)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  test('draws every transcript drawer control with a part', () => {
    document.body.innerHTML = '<div id="drawer"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('drawer')
    );
    const store = createSessionLogStore();
    store.set('session-log:a1', [
      TOOL_USE,
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: '구현합니다.' }] }
      },
      { type: 'result', subtype: 'success', is_error: false, result: 'DONE' }
    ]);
    const drawer = createTranscriptDrawer(mount, {
      transport: async () => ({ ok: true }),
      sessionLogStore: store
    });

    drawer.open({
      attempt_id: 'a1',
      meta: {
        runner: 'claude',
        model: 'opus',
        session_id: 'a1b2c3d4-5e6f',
        resume_command: "claude --resume 'a1b2c3d4-5e6f'",
        worktree: '/repo/.worktrees/UI-1'
      }
    });

    expect(mount.querySelector('.sv__work-sum')).not.toBeNull();
    expect(mount.querySelectorAll('button').length).toBeGreaterThan(5);
    expect(controlsWithoutPart(mount)).toEqual([]);
    drawer.destroy();
  });

  test('draws every repo-ops timeline drawer control with a part', () => {
    const mount = document.createElement('div');
    const view = timelineView(
      [
        {
          operation_id: 'op-1',
          kind: 'deploy',
          state: 'failed',
          target_base: 'main',
          target_sha: 'c'.repeat(40),
          requested_at: 100,
          finished_at: 200,
          log_path: '/logs/deploy.log'
        }
      ],
      [
        {
          bead_id: 'UI-a',
          step: 'branch_cleanup',
          reason: 'x',
          at: 300,
          log_path: '/logs/cleanup.log'
        }
      ],
      { expanded: true }
    );

    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: true,
        repo: '/repo'
      }),
      mount
    );

    expect(mount.querySelector('.worker-ev__copy')).not.toBeNull();
    expect(mount.querySelectorAll('[data-seam="log-view-open"]').length).toBe(
      2
    );
    expect(mount.querySelectorAll('button').length).toBeGreaterThan(5);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws the repo-ops log viewer controls with a part', async () => {
    const viewer = createRepoOpsLogViewer({
      fetchImpl: /** @type {any} */ (
        vi.fn(async () => ({
          ok: true,
          json: async () => ({
            ok: true,
            path: '/state/repo-operation-logs/op-1.log',
            total_bytes: 10,
            truncated_bytes: 0,
            running: false,
            summary: null,
            preamble: [],
            attempts: [
              {
                attempt_id: 'op-1:1',
                started_at: 1,
                finished_at: 2,
                exit_code: 1,
                signal: null,
                timed_out: false,
                lines: ['one']
              },
              {
                attempt_id: 'op-1:1',
                started_at: 3,
                finished_at: 4,
                exit_code: 1,
                signal: null,
                timed_out: false,
                lines: ['two']
              }
            ]
          })
        }))
      )
    });

    await viewer.open(
      { workspace: '/repo', source: 'operation', id: 'op-1' },
      document.body
    );

    expect(
      document.querySelectorAll('.repo-ops-log-viewer button').length
    ).toBe(2);
    expect(controlsWithoutPart(document.body)).toEqual([]);
    viewer.destroy();
  });

  test('draws the repo-ops script viewer controls with a part', async () => {
    const viewer = createRepoOpsScriptViewer({
      getWorkspacePath: () => '/repo',
      fetchImpl: /** @type {any} */ (
        vi.fn(async () => ({
          ok: true,
          json: async () => ({
            ok: true,
            lane: 'deploy',
            path: 'repo-ops/script/deploy',
            base_ref: 'main',
            base_sha: 'a'.repeat(40),
            blob_sha: 'b'.repeat(40),
            mode: '100755',
            timeout_ms: 600_000,
            content: '#!/bin/sh\necho hello\n'
          })
        }))
      )
    });

    await viewer.open(
      {
        lane: 'deploy',
        base_sha: 'a'.repeat(40),
        path: 'repo-ops/script/deploy',
        base_ref: 'main'
      },
      document.body
    );

    expect(
      document.querySelectorAll('.repo-ops-script-viewer button').length
    ).toBe(2);
    expect(controlsWithoutPart(document.body)).toEqual([]);
    viewer.destroy();
  });

  test('draws the document viewer controls with a part', async () => {
    document.body.innerHTML = '<div id="mv"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mv'));
    const viewer = createMdViewer(mount, {
      getWorkspacePath: () => '/repo',
      fetchImpl: /** @type {any} */ (
        vi.fn(async () => ({
          ok: true,
          json: async () => ({ ok: true, path: 'docs/x.md', content: '# x' })
        }))
      )
    });

    await viewer.open('docs/x.md');

    expect(mount.querySelector('.mv__close')).not.toBeNull();
    expect(controlsWithoutPart(mount)).toEqual([]);
  });
});

const DIALOG_CATALOG = {
  runners: {
    claude: { models: { opus: { id: 'opus', efforts: ['low', 'high'] } } },
    codex: {
      models: {
        sol: {
          id: 'gpt-5.6-sol',
          efforts: ['medium'],
          orchestration_efforts: ['medium', 'ultra'],
          speed_tiers: ['default', 'fast']
        }
      }
    }
  },
  model_index: { opus: 'claude', sol: 'codex' }
};

const DIALOG_EXECUTION_DEFAULTS = {
  supported: true,
  schema_version: 1,
  session: {
    workflow_mode_default: 'standard',
    review: {
      default: 'codex',
      reviewers: {
        codex: { model: 'gpt-5.6-sol', effort: 'xhigh' },
        fable: { model: 'fable', effort: 'high' }
      }
    },
    plan_review: { standard_recommended: 'codex', fast_track_default: 'fable' },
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

/** Both limit policies on `switch` with a threshold, so every row draws. */
const DIALOG_LIMIT_POLICY = {
  claude: { mode: 'switch', accounts: ['a@example.com'], preempt_pct: 80 },
  codex: { mode: 'switch', accounts: [], preempt_pct: null }
};

/**
 * One monitor row the bulk mode reads — the same shape as the connected
 * workspace's queue snapshot.
 *
 * @param {string} root_dir
 * @param {string} name
 * @returns {Record<string, any>}
 */
function dialogMonitorRow(root_dir, name) {
  return {
    root_dir,
    name,
    revision: 1,
    auto_advance: true,
    quick_fix_orchestration_model: null,
    runner_catalog: DIALOG_CATALOG,
    execution_defaults: DIALOG_EXECUTION_DEFAULTS,
    session_defaults: {},
    session_defaults_state: 'ready',
    workspace_accounts: { state: 'absent', values: {}, warnings: [] },
    applied_exec_preset: null,
    provider_limit_policy: DIALOG_LIMIT_POLICY
  };
}

/** Serve both providers' managed accounts to the account tabs. */
function stubAccountFetch() {
  const rows = {
    claude: {
      accounts: [
        { key: 'a@example.com', email: 'a@example.com', active: true },
        { key: 'b@example.com', email: 'b@example.com' }
      ]
    },
    codex: {
      accounts: [{ key: 'codex-key', email: 'codex@example.com', plan: 'pro' }]
    }
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (/** @type {string} */ url) => ({
      ok: true,
      json: async () => (url.includes('claude') ? rows.claude : rows.codex)
    }))
  );
}

/** @type {Array<{ destroy: () => void }>} */
const dialog_parts = [];

/**
 * Mount the settings dialog the way `main.js` does, over fixtures that light
 * up every row of every tab: a preset, the worker URL rows, both limit
 * policies, a hidden prefix, two monitor rows (bulk mode) and the model list
 * (bulk `전역`).
 *
 * @param {'single'|'monitor'|'repo'} scope
 * @returns {Promise<HTMLElement>}
 */
async function renderSettingsDialog(scope) {
  stubAccountFetch();
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const policy_store = createDisplayPolicyStore();
  policy_store.set({
    revision: 0,
    hidden_labels: ['ui'],
    hidden_prefixes: ['reviewed:'],
    visible_labels: [],
    chips: {
      route: true,
      fast_track: true,
      pr: true,
      from: true,
      blocked: true,
      stepper: true
    }
  });
  /** @type {Record<string, any>} */
  const replies = {
    'relay-defaults-get': {
      ok: true,
      snapshot: {
        revision: 0,
        overrides: {},
        effective: { 'claude.model': 'opus', 'claude.effort': 'high' },
        allowed: {
          'claude.model': ['opus'],
          'claude.effort': ['high'],
          'codex.model': '[A-Za-z0-9._-]+',
          'codex.effort': ['high'],
          'codex.speed': ['default', 'fast']
        }
      },
      codex_models: { sol: { id: 'gpt-6.1-sol' } }
    },
    'get-session-defaults': {
      values: {},
      warnings: [],
      worker_url: {
        status: 'ok',
        effective_url: 'http://host:3000',
        source: 'common',
        common: {
          value: 'http://host:3000',
          state: 'configured',
          revision: 'r1'
        },
        warnings: []
      }
    },
    'get-workspace-accounts': { state: 'absent', values: {}, warnings: [] },
    'get-worker-system-prompt': {
      variants: [
        { key: 'v', label: 'worker', condition: '항상', system_prompt: 'x' }
      ]
    }
  };
  const dialog = createSettingsDialog(mount, {
    transport: vi.fn(
      async (/** @type {string} */ type) =>
        replies[type] || { values: {}, warnings: [] }
    ),
    policyStore: policy_store,
    queueStore: {
      get: () => ({
        revision: 3,
        slots: 2,
        runner_catalog: DIALOG_CATALOG,
        execution_defaults: DIALOG_EXECUTION_DEFAULTS,
        provider_limit_policy: DIALOG_LIMIT_POLICY
      }),
      set: () => {}
    },
    implPresetStore: {
      get: () => ({
        revision: 1,
        presets: [{ id: 'p1', name: '위임', settings: {}, compatible: true }]
      })
    },
    modelVisibilityStore: {
      get: () => ({
        revision: 1,
        disabled_models: [],
        runners: {
          claude: [{ name: 'opus', id: 'opus' }],
          codex: [{ name: 'sol', id: 'gpt-5.6-sol' }]
        }
      }),
      set: () => {}
    },
    autoPoolStore: {
      get: () => ({
        revision: 1,
        runtimes: {
          codex: { models: ['sol'], effort: { min: 'high', max: 'xhigh' } }
        },
        choices: {
          claude: {
            models: ['opus'],
            efforts: ['low', 'xhigh'],
            defaults: null,
            catalog_models: null
          },
          codex: {
            models: ['sol'],
            efforts: ['low', 'xhigh'],
            defaults: null,
            catalog_models: ['sol']
          }
        }
      }),
      set: () => {}
    },
    labelOptions: () => ['ui', 'worker-serial'],
    connectedRoot: () => '/repo-a',
    notify: vi.fn(),
    monitorRows: () => [
      dialogMonitorRow('/repo-a', 'repo-a'),
      dialogMonitorRow('/repo-b', 'repo-b')
    ],
    // The `저장소` tab's material: repo-a's pipeline entry, with a declared
    // verify and deploy lane so every declaration control is on screen.
    monitorPipeline: () => [
      {
        root_dir: '/repo-a',
        name: 'repo-a',
        revision: 1,
        slots: 2,
        serial_lane_count: 1,
        declared_base: 'main',
        repo_operations: [],
        repo_ops_opt_out: { verify: false, deploy: false },
        workspace_info: {
          repo_ops: {
            status: 'resolved',
            source_path: 'repo-ops/config.toml',
            base_ref: 'main',
            base_sha: 'a'.repeat(40),
            repo_id: '/repo-a',
            verify: { script: 'repo-ops/script/verify', timeout_ms: 300_000 },
            deploy: { script: 'repo-ops/script/deploy', timeout_ms: 600_000 },
            error_code: null
          }
        }
      }
    ]
  });
  dialog_parts.push(dialog);
  if (scope === 'repo') {
    dialog.open('repo', { scope: 'repo', root_dir: '/repo-a' });
  } else {
    dialog.open('execution', scope === 'monitor' ? { scope: 'monitor' } : {});
  }
  await settle();
  return /** @type {HTMLElement} */ (
    document.getElementById('settings-dialog')
  );
}

/**
 * Open one rail tab of a rendered settings dialog and let its loads land.
 *
 * @param {HTMLElement} dialog
 * @param {string} tab_id
 */
async function openSettingsTab(dialog, tab_id) {
  clickOn(dialog, `[data-tab="${tab_id}"]`);
  await settle();
  const toggle = dialog.querySelector('[data-seam="system-prompt-toggle"]');
  if (toggle) {
    clickOn(dialog, '[data-seam="system-prompt-toggle"]');
    await settle();
  }
}

describe('dialogs use parts (§3.4 check 3)', () => {
  afterEach(() => {
    while (dialog_parts.length > 0) {
      dialog_parts.pop()?.destroy();
    }
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  test.each(
    ['single', 'monitor'].flatMap((scope) =>
      ['worker', 'quick_fix', 'session_review'].map((tab) => [scope, tab])
    )
  )(
    'draws every execution sub tab control with a part (%s %s)',
    async (scope, tab) => {
      const dialog = await renderSettingsDialog(
        /** @type {'single'|'monitor'} */ (scope)
      );

      clickOn(dialog, `[data-execution-subtab="${tab}"]`);
      await settle();

      expect(dialog.querySelectorAll('[data-execution-subtab]')).toHaveLength(
        3
      );
      expect(
        dialog
          .querySelector(`[data-execution-subtab="${tab}"]`)
          ?.classList.contains('is-active')
      ).toBe(true);
      expect(controlsWithoutPart(dialog)).toEqual([]);
    }
  );

  test.each(SETTINGS_TABS.map((tab) => tab.id))(
    'draws every control of the %s settings tab with a part',
    async (tab_id) => {
      const dialog = await renderSettingsDialog('single');

      await openSettingsTab(dialog, tab_id);

      expect(
        dialog.querySelectorAll('button, input, select').length
      ).toBeGreaterThan(7);
      expect(controlsWithoutPart(dialog)).toEqual([]);
    }
  );

  test.each(SETTINGS_TABS.map((tab) => tab.id))(
    'draws every control of the %s settings tab on several repositories with a part',
    async (tab_id) => {
      const dialog = await renderSettingsDialog('monitor');

      await openSettingsTab(dialog, tab_id);

      expect(
        dialog.querySelectorAll('button, input, select').length
      ).toBeGreaterThan(7);
      expect(controlsWithoutPart(dialog)).toEqual([]);
    }
  );

  test('draws every control of the 저장소 tab with a part', async () => {
    const dialog = await renderSettingsDialog('repo');

    expect(
      dialog.querySelectorAll(
        '[data-pane="repo"] button, [data-pane="repo"] input, [data-pane="repo"] select'
      ).length
    ).toBeGreaterThan(5);
    expect(controlsWithoutPart(dialog)).toEqual([]);
  });

  test('draws every new issue dialog control with a part', () => {
    document.body.innerHTML = '<div id="m"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));

    createNewIssueDialog(
      mount,
      vi.fn(async () => null)
    );

    expect(mount.querySelectorAll('button, input, select').length).toBe(7);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws the help dialog close button with a part', () => {
    document.body.innerHTML = '<div id="m"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const help = createHelpDialog(mount);

    help.open();

    expect(mount.querySelector('.help-dialog__close')).not.toBeNull();
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws both fatal error dialog buttons with a part', () => {
    document.body.innerHTML = '<div id="m"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));

    createFatalErrorDialog(mount).open('Command failed', 'bd exited', 'stderr');

    expect(mount.querySelectorAll('button').length).toBe(2);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws every provider resume dialog control with a part', () => {
    const queue = {
      attempts: { a1: { runner: 'claude', model: 'opus' } },
      runner_catalog: {
        runners: {
          claude: { default_model: 'opus', models: { opus: { id: 'opus' } } },
          codex: { default_model: 'sol', models: { sol: { id: 'gpt-6-sol' } } }
        }
      },
      account_catalog: {
        claude: [{ email: 'a@example.com', status: 'ok' }]
      }
    };
    const mount = document.createElement('div');

    render(
      providerResumeDialogTemplate(providerResumeDraft('a1', queue), queue),
      mount
    );

    expect(mount.querySelectorAll('select').length).toBe(3);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws both states of the resume instructions dialog with a part', async () => {
    const pending = requestResumeInstructions({ bead_id: 'UI-1' });
    const choices = controlsWithoutPart(document.body);
    /** @type {HTMLButtonElement} */ (
      document.querySelector(
        '.resume-instructions-dialog__choices .op-btn:nth-child(2)'
      )
    ).click();

    const inputs = controlsWithoutPart(document.body);
    /** @type {HTMLButtonElement} */ (
      document.querySelector(
        '.resume-instructions-dialog__actions .op-btn:last-child'
      )
    ).click();
    await pending;

    expect(choices).toEqual([]);
    expect(inputs).toEqual([]);
  });

  test('draws every continuation dialog button with a part', async () => {
    const pending = chooseContinuation({ prior: {}, current: {} });

    const missing = controlsWithoutPart(document.body);
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.continuation-dialog .op-btn:last-child')
    ).click();
    await pending;

    expect(document.querySelectorAll('.continuation-dialog').length).toBe(0);
    expect(missing).toEqual([]);
  });

  test('draws every run-now dialog control with a part', async () => {
    const pending = openTakeoverDialog(
      {
        root_dir: '/repo',
        wait_id: 'w-0123456789ab',
        job_id: '249043',
        ssh_host: 'wallace',
        capacity: null
      },
      { transport: async () => ({ ok: true }) }
    );

    const missing = controlsWithoutPart(document.body);
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.takeover-dialog__cancel')
    ).click();
    await pending;

    expect(document.querySelectorAll('.takeover-dialog').length).toBe(0);
    expect(missing).toEqual([]);
  });

  test.each(
    /** @type {const} */ ([
      [
        'defer',
        {
          ok: true,
          dependents: [{ id: 'UI-2', title: '후행', status: 'open' }]
        }
      ],
      [
        'revive',
        {
          ok: true,
          target: 'resolved',
          pr_state: 'OPEN',
          restorable: [{ id: 'UI-2', title: '후행', status: 'open' }],
          shelved: true
        }
      ]
    ])
  )(
    'draws every %s dialog control with a part (UI-0d9i)',
    async (mode, preview) => {
      const pending = openDeferDialog(
        { mode, bead_id: 'UI-1' },
        { transport: async () => preview }
      );
      await vi.waitFor(() =>
        expect(document.querySelector('.defer-dialog__loading')).toBeNull()
      );

      const missing = controlsWithoutPart(document.body);
      /** @type {HTMLButtonElement} */ (
        document.querySelector('.defer-dialog__cancel')
      ).click();
      await pending;

      expect(document.querySelectorAll('.defer-dialog').length).toBe(0);
      expect(missing).toEqual([]);
    }
  );

  test('wraps the long text of the defer dialog instead of widening it (UI-0d9i)', () => {
    const rules = [
      '.defer-dialog__edge',
      '.defer-dialog__guide',
      '.defer-dialog__error',
      '.detail-kv__defer-note'
    ].map((selector) => declarationsFor(selector));

    expect(
      rules.every((rule) => rule.includes('overflow-wrap: anywhere'))
    ).toBe(true);
  });

  test('draws the blocked summary dialog items with a part', () => {
    const mount = renderMonitorTab(false);

    clickOn(mount, '.wait-summary > .worker-kpi__chip');

    expect(
      mount.querySelectorAll('.wait-summary__dialog .wait-summary__item').length
    ).toBeGreaterThan(0);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });
});

describe('repo-ops settings use parts (§3.4 check 3)', () => {
  afterEach(() => {
    window.localStorage.clear();
    document.body.innerHTML = '';
  });

  test('draws every repo-ops declaration control with a part', () => {
    document.body.innerHTML = '<div id="m"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set({
      ...richQueue(),
      workspace_info: {
        repo_ops: {
          status: 'resolved',
          source_path: 'repo-ops/config.toml',
          base_ref: 'main',
          base_sha: 'a'.repeat(40),
          repo_id: '/repo',
          verify: { script: 'repo-ops/script/verify', timeout_ms: 300_000 },
          deploy: { script: 'repo-ops/script/deploy', timeout_ms: 600_000 },
          error_code: null
        }
      },
      repo_operation_policy: {
        schema_version: 3,
        supported: true,
        worker_automatic: ['repo_serial_lock_wait'],
        never_automatic: ['history_rewrite']
      }
    });

    createWorkerView(mount, {
      issueStores: issueStores(),
      queueStore,
      transport: vi.fn(async () => ({ ok: true })),
      getWorkspacePath: () => '/repo'
    });

    expect(
      mount.querySelectorAll('.worker-repo-ops-settings button').length
    ).toBe(3);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });
});

/** One comparison group (preset) with its own landed session row. */
const COMPARE_GROUP = {
  key: 'impl_model:opus → sol',
  name: 'opus → sol',
  n: 1,
  session_count: 1,
  landed: 1,
  judged: 1,
  in_flight: 0,
  landing_rate: 1,
  problem_count: 1,
  problem_rate: 1,
  problems: { failed: 0, retry: 1, review: 0, human: 0 },
  duration_ms: { mean: 60000, median: 60000, sample: 1, total: 1 },
  cost_usd: { mean: 2, median: 2, sample: 1, total: 1, partial_count: 0 },
  reviewers: [{ name: 'codex', count: 1 }],
  first_review: {
    sample: 1,
    passed: 0,
    rate: 0,
    inferred: 0,
    unknown: 0,
    findings_sample: 1,
    blocking_mean: 2
  },
  coverage: {
    sample: 1,
    met: 14,
    partial: 1,
    missing: 1,
    rate: 14 / 16,
    partial_mean: 1,
    missing_mean: 1
  },
  best: ['landing'],
  task_keys: ['task-1']
};

/** @type {Array<{ destroy: () => void }>} */
const tab_views = [];

/**
 * Open the compare tab the way `main.js` does (`load()` on tab entry) over a
 * reply with a summary, one group card, its task and that task's session row,
 * and let it land.
 *
 * @returns {Promise<HTMLElement>}
 */
async function renderCompareTab() {
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const snapshot = {
    summary: COMPARE_GROUP,
    groups: [COMPARE_GROUP],
    tasks: [
      {
        key: 'task-1',
        bead_id: 'UI-one',
        title: '작업',
        outcome: { kind: 'landed', evidence: 'closed' },
        session_count: 1,
        duration_ms: 60000,
        usage: { total_cost_usd: 2 },
        reviewer: 'codex',
        first_review: {
          verdict: 'revise',
          source: 'record',
          blocking: 2,
          minor: 1,
          coverage: { met: 14, partial: 1, missing: 1 }
        },
        sessions: [
          {
            attempt_id: 'session-1',
            bead_id: 'UI-one',
            title: '세션',
            outcome: { kind: 'landed', evidence: 'closed' },
            duration_ms: 60000,
            finished_at: 1750000000000,
            usage: { total_cost_usd: 2 },
            problems: {
              retry: true,
              evidence: {
                retry: {
                  origin: 'o-1',
                  kind: 'resume',
                  cause: null,
                  env: false
                }
              }
            }
          }
        ]
      }
    ],
    filter_options: {
      orchestrators: [{ name: 'opus', count: 1 }],
      reviewers: [{ name: 'codex', count: 1 }]
    },
    workspaces: [{ root_dir: '/repo', name: '저장소 A' }],
    warnings: [],
    criteria: {
      effective: DEFAULT_PROBLEM_CRITERIA,
      is_default: false,
      baselines: {
        duration_ms: { median: 60000, sample: 1, active: true },
        cost_usd: { median: 2, sample: 1, active: true, partial_count: 0 }
      }
    }
  };
  const view = createCompareView(mount, {
    transport: vi.fn(async () => ({ payload: snapshot })),
    gotoIssue: vi.fn()
  });
  tab_views.push(view);
  view.load();
  await vi.waitFor(() =>
    expect(mount.querySelector('.cmp-card')).not.toBeNull()
  );
  return mount;
}

/**
 * Pick a value of one compare filter select and let the re-read land.
 *
 * @param {HTMLElement} mount
 * @param {string} label
 * @param {string} value
 */
async function chooseCompareFilter(mount, label, value) {
  const field = Array.from(mount.querySelectorAll('.cmp-filter')).find(
    (el) => el.querySelector('.cmp-filter__label')?.textContent === label
  );
  const select = /** @type {HTMLSelectElement} */ (
    field?.querySelector('select')
  );
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

describe('compare tab controls use parts (§3.4 check 3)', () => {
  afterEach(() => {
    while (tab_views.length > 0) {
      tab_views.pop()?.destroy();
    }
    window.localStorage.clear();
    document.body.innerHTML = '';
  });

  test('draws every compare tab control with a part', async () => {
    const mount = await renderCompareTab();

    clickOn(mount, '.cmp-expand');
    clickOn(mount, '.cmp-task__head');

    expect(mount.querySelectorAll('.cmp-session').length).toBe(1);
    expect(mount.querySelectorAll('.cmp-pick__clear').length).toBe(2);
    expect(mount.querySelectorAll('.cmp-criteria__number').length).toBe(5);
    expect(
      mount.querySelectorAll('button, input, select').length
    ).toBeGreaterThan(15);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws the custom period date inputs with a part', async () => {
    const mount = await renderCompareTab();

    await chooseCompareFilter(mount, '기간', 'custom');

    expect(mount.querySelectorAll('.cmp-filter__date').length).toBe(2);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });

  test('draws the arrowless filter selects on the bare select variant', async () => {
    const mount = await renderCompareTab();

    const selects = Array.from(mount.querySelectorAll('.cmp-filter__select'));

    expect(selects.length).toBe(3);
    expect(
      selects.every((el) => el.classList.contains('ui-select--bare'))
    ).toBe(true);
  });

  test('marks the chosen grouping axis as the active segment', async () => {
    const mount = await renderCompareTab();

    const active = Array.from(
      mount.querySelectorAll('.cmp-group-by .op-btn.is-active')
    );

    expect(active.map((el) => el.getAttribute('aria-pressed'))).toEqual([
      'true'
    ]);
  });
});

/**
 * One ADR record of the ADR tab snapshot.
 *
 * @param {number} id
 * @param {Record<string, any>} [extra]
 * @returns {Record<string, any>}
 */
function adrRecord(id, extra = {}) {
  const num = String(id).padStart(4, '0');
  return {
    file: `${num}-decision.md`,
    id,
    title: `결정 ${id}`,
    status: 'accepted',
    date: '2026-01-01',
    summary: `summary ${id}`,
    supersedes: [],
    superseded_by: null,
    superseded_by_note: null,
    spec: null,
    bead: null,
    ...extra
  };
}

/**
 * Two workspaces whose first one lights up every ADR tab surface: the current
 * table (title, spec and bead links, signal chip), the history with a
 * superseded link, and the folded 점검 sections (citations, candidates with a
 * pending spec, cross citations).
 *
 * @returns {any[]}
 */
function adrWorkspaces() {
  /** @param {Record<string, any>} extra */
  const workspace = (extra) => ({
    name_duplicate: false,
    computing: false,
    computed_at: null,
    env_errors: { index: null, citations: null, candidates: null },
    adr_dir_missing: false,
    current: [],
    history: [],
    frontmatter_errors: [],
    index_drift: { ok: true, detail: null },
    citations_stale: [],
    candidates: [],
    cross_citations: [],
    ...extra
  });
  return [
    workspace({
      root_dir: '/repo/a',
      name: 'a',
      current: [
        adrRecord(2, { spec: 'docs/specs/x.md', bead: 'UI-a', supersedes: [1] })
      ],
      history: [adrRecord(1, { status: 'superseded', superseded_by: 2 })],
      index_drift: { ok: false, detail: 'drift' },
      citations_stale: [
        { kind: 'retired', file: 'docs/guide.md', line: 4, adr: 2, detail: 'x' }
      ],
      candidates: [
        {
          spec: 'docs/specs/y.md',
          errors: [{ kind: 'adr_missing', adr: null, detail: 'y' }]
        },
        {
          spec: 'docs/specs/z.md',
          errors: [{ kind: 'section_missing', adr: null, detail: 'z' }]
        }
      ],
      cross_citations: [
        {
          file: 'docs/cross.md',
          line: 9,
          repo: 'dotfiles',
          adr: 45,
          target: { status: 'accepted' }
        }
      ]
    }),
    workspace({ root_dir: '/repo/b', name: 'b', current: [adrRecord(3)] })
  ];
}

describe('ADR tab controls use parts (§3.4 check 3)', () => {
  afterEach(() => {
    while (tab_views.length > 0) {
      tab_views.pop()?.destroy();
    }
    document.body.innerHTML = '';
  });

  test('draws every ADR tab control with a part', () => {
    document.body.innerHTML = '<div id="m"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const workspaces = adrWorkspaces();

    tab_views.push(
      createAdrView(mount, {
        adrStore: { get: () => ({ workspaces }), subscribe: () => () => {} },
        openDoc: vi.fn(),
        gotoIssue: vi.fn()
      })
    );

    expect(mount.querySelectorAll('.adr-doc--link').length).toBeGreaterThan(5);
    expect(mount.querySelectorAll('.adr-bead').length).toBe(1);
    expect(mount.querySelectorAll('.adr-filter').length).toBe(3);
    expect(controlsWithoutPart(mount)).toEqual([]);
  });
});
