import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi
} from 'vitest';
import { createBeadDetailStore } from '../../data/bead-detail-store.js';
import { createExecPresetStore } from '../../data/exec-preset-store.js';
import { createSessionLogStore } from '../../data/session-log-store.js';
import { createSubscriptionIssueStores } from '../../data/subscription-issue-stores.js';
import { createWorkerQueueStore } from '../../data/worker-queue-store.js';
import { formatClockLocal } from '../../utils/relative-time.js';
import { createDetailPanel } from './index.js';

/**
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function externalWait(patch = {}) {
  return {
    wait_id: 'w-0123456789ab',
    root_dir: '/repo',
    bead_id: 'A-1',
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
    resume: null,
    ...patch
  };
}

test('renders jobs and expected results on the consumer detail', () => {
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const issueStores = createSubscriptionIssueStores();
  const record = externalWait();
  record.jobs[0].state = 'COMPLETED';
  record.jobs[0].terminal = {
    exit_code: 0,
    evidence: 'scontrol',
    recovery_needed: false,
    expected_results: [
      { path: '/results/output.tsv', exists: true, size: 12, mtime: 123 }
    ]
  };
  const panel = createDetailPanel(mount, {
    issueStores,
    onClose: vi.fn(),
    getWorkspacePath: () => '/repo',
    pipelineStore: {
      get: () => [{ root_dir: '/repo', external_waits: [record] }]
    }
  });
  issueStores.register('detail:A-1', {
    type: 'issue-detail',
    params: { id: 'A-1' }
  });
  issueStores.getStore('detail:A-1')?.applyPush({
    type: 'snapshot',
    id: 'detail:A-1',
    revision: 1,
    issues: /** @type {any} */ ([
      { id: 'A-1', title: '분석', status: 'open', issue_type: 'task' }
    ])
  });

  panel.load('A-1');

  const table = mount.querySelector('.detail-external-wait__jobs');
  expect(table?.querySelectorAll('tbody tr')).toHaveLength(1);
  expect(table?.textContent).toContain('wallace 42');
  expect(table?.textContent).toContain('COMPLETED');
  expect(table?.textContent).toContain('/results/output.tsv');
  expect(table?.textContent).toContain('존재');
  expect(table?.textContent).toContain('/logs/job.log');
  expect(mount.querySelector('.detail-overlay__panel--gate')).toBeNull();
  panel.destroy();
});

/**
 * @param {Record<string, any>} [options]
 * @returns {{ mount: HTMLElement, panel: ReturnType<typeof createDetailPanel> }}
 */
function renderExternalDetail(options = {}) {
  const { actions, record_patch, ...panel_options } = options;
  document.body.innerHTML = '<div id="m"></div>';
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const issueStores = createSubscriptionIssueStores();
  const record = externalWait(record_patch);
  const panel = createDetailPanel(mount, {
    issueStores,
    onClose: vi.fn(),
    getWorkspacePath: () => '/repo',
    pipelineStore: {
      get: () => [
        {
          root_dir: '/repo',
          external_waits: [record],
          wait_reasons: [
            {
              kind: 'external_job',
              subject: { root_dir: '/repo', bead_id: 'A-1' },
              headline: 'wallace 작업 42 · RUNNING',
              release: '완료되면 같은 세션을 이어간다',
              verdict: 'normal',
              targets: [],
              actions: actions || [
                {
                  op: 'external_wait_check',
                  label: '[지금 확인]',
                  title: '관찰을 지금 한 번 더 한다',
                  payload: { root_dir: '/repo', wait_id: record.wait_id }
                }
              ]
            }
          ]
        }
      ]
    },
    ...panel_options
  });
  issueStores.register('detail:A-1', {
    type: 'issue-detail',
    params: { id: 'A-1' }
  });
  issueStores.getStore('detail:A-1')?.applyPush({
    type: 'snapshot',
    id: 'detail:A-1',
    revision: 1,
    issues: /** @type {any} */ ([
      { id: 'A-1', title: '분석', status: 'open', issue_type: 'task' }
    ])
  });
  panel.load('A-1');
  return { mount, panel };
}

test('shows both owner actions beside completing external feedback', () => {
  const { mount, panel } = renderExternalDetail({
    record_patch: {
      stage: 'completing',
      owner_kind: 'session',
      feedback: {
        bead_id: 'A-1',
        kind: 'session_resume',
        reason: 'owner_alive',
        at: 123,
        version: 7,
        session_ref: 'claude:s1@host',
        owner_tmux: 'dev:@1.%7'
      }
    }
  });

  const feedback = mount.querySelector('.external-wait__feedback');
  const buttons = Array.from(mount.querySelectorAll('[data-feedback-action]'));

  expect(feedback?.textContent).toContain(
    '원래 세션이 열려 있어 새로 열지 않았습니다'
  );
  expect(feedback?.textContent).toContain('대화 세션 창 dev:@1.%7');
  expect(feedback?.textContent).toContain('마지막 확인');
  expect(buttons.map((button) => button.textContent?.trim())).toEqual([
    '원래 창으로 이동',
    '원래 세션 다시 확인'
  ]);
  expect(buttons.every((button) => button.classList.contains('op-btn'))).toBe(
    true
  );
  panel.destroy();
});

test('keeps external refusal feedback visible after the job table', () => {
  const { mount, panel } = renderExternalDetail({
    record_patch: {
      stage: 'completing',
      feedback: {
        bead_id: 'A-1',
        kind: 'conversation_handoff',
        reason: 'serial_lane_not_head',
        at: 123,
        version: 1,
        session_ref: null,
        owner_tmux: null
      }
    }
  });

  const feedback = mount.querySelector('.external-wait__feedback');

  expect(feedback?.textContent).toContain(
    'Worker로 넘기지 못했습니다 · 직렬 대기줄 순서 때문에 시작하지 못했습니다 (serial_lane_not_head)'
  );
  expect(feedback?.textContent).toContain('마지막 확인');
  expect(
    (mount
      .querySelector('.detail-external-wait__jobs')
      ?.compareDocumentPosition(/** @type {Node} */ (feedback)) || 0) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  panel.destroy();
});

/**
 * Render the external-wait detail with an action_required reason and an
 * optional live conversation record (ASCII token: false for no record).
 *
 * @param {Record<string, any>|null} conversation
 * @returns {HTMLElement}
 */
function renderResolutionDetail(conversation) {
  const record = externalWait();
  const { mount } = renderExternalDetail({
    pipelineStore: {
      get: () => [
        {
          root_dir: '/repo',
          external_waits: [record],
          wait_reasons: [
            {
              kind: 'external_job',
              subject: { root_dir: '/repo', bead_id: 'A-1' },
              headline: 'wallace 작업 42 · RUNNING',
              verdict: 'action_required',
              resolution: '사유 자체의 해결 문장',
              targets: [],
              actions: []
            }
          ]
        }
      ]
    },
    queueStore: {
      get: () => ({
        interactive_sessions: conversation ? { 'A-1:stop': conversation } : {}
      })
    }
  });
  return mount;
}

test('renders the live conversation resolution in the detail body', () => {
  const mount = renderResolutionDetail({
    bead_id: 'A-1',
    kind: 'stop',
    state: 'live',
    settled_at: null,
    tmux_session: 's',
    tmux_window: 'w'
  });

  const text = mount.querySelector('.detail-external-wait')?.textContent;

  expect(text).toContain(
    '[세션에서 이어가기]로 맥의 대화 세션 창을 앞으로 불러'
  );
  expect(text).not.toContain('사유 자체의 해결 문장');
});

test('falls back to the reason resolution without a live conversation', () => {
  const mount = renderResolutionDetail(null);

  const text = mount.querySelector('.detail-external-wait')?.textContent;

  expect(text).toContain('해결 — 사유 자체의 해결 문장');
});

/**
 * A pending Slurm job with capacity material (UI-qbgj §3.1).
 *
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function pendingJob(patch = {}) {
  return {
    adapter: 'slurm',
    ssh_host: 'wallace',
    job_id: '249043',
    submitted_at: '2026-09-21T00:00:00Z',
    log_path: '/logs/job.log',
    state: 'PENDING',
    observed_at: '2026-09-21T03:12:00Z',
    terminal: null,
    capacity: {
      reason: 'Resources',
      est_start: '2026-10-08T13:38:00',
      partition: 'debug',
      ahead: { jobs: 39, cpus: 624 },
      slurm: {
        cpu_alloc: 112,
        cpu_total: 112,
        mem_alloc_mb: 900_000,
        mem_total_mb: 1_000_000
      },
      host: {
        name: 'wallace',
        cpus: 112,
        load1: 61,
        mem_available_mb: 902 * 1024
      },
      observed_at: '2026-09-21T03:12:00Z'
    },
    ...patch
  };
}

describe('external wait detail capacity and local run (UI-qbgj §3.6)', () => {
  const READ_TIME = formatClockLocal('2026-09-21T03:12:00Z');

  test('shows the read time of a fresh capacity on the detail allocation line', () => {
    const { mount, panel } = renderExternalDetail({
      record_patch: { jobs: [pendingJob()] }
    });

    const notes = Array.from(mount.querySelectorAll('.external-job__note')).map(
      (note) => (note.textContent || '').trim()
    );
    expect(notes[1]).toMatch(/ · 용량 확인 (\d+\/\d+ )?\d\d:\d\d$/);
    panel.destroy();
  });

  test('draws the capacity lines of every pending job under the job table', () => {
    const { mount, panel } = renderExternalDetail({
      record_patch: {
        jobs: [pendingJob(), pendingJob({ job_id: '249044' })]
      }
    });

    expect(
      Array.from(mount.querySelectorAll('.external-job__note')).map((note) =>
        (note.textContent || '').trim()
      )
    ).toEqual([
      '249043 · 대기 사유 자원 부족 · 앞 39건 · Slurm 예상 10/08 13:38',
      `debug CPU 112/112 배정 · 실제 부하 61 · 쓸 수 있는 메모리 902G · 용량 확인 ${READ_TIME}`,
      '249044 · 대기 사유 자원 부족 · 앞 39건 · Slurm 예상 10/08 13:38',
      `debug CPU 112/112 배정 · 실제 부하 61 · 쓸 수 있는 메모리 902G · 용량 확인 ${READ_TIME}`
    ]);
    expect(
      mount.querySelector('.detail-external-wait__jobs + .external-job__note')
    ).not.toBeNull();
    panel.destroy();
  });

  test('fills the number and resource cells of a local run row', () => {
    const { mount, panel } = renderExternalDetail({
      record_patch: {
        jobs: [
          {
            adapter: 'sjob_local',
            ssh_host: 'wallace',
            local_id: 'L003',
            pid: 4242,
            submitted_at: '2026-09-21T00:00:00Z',
            log_path: '/logs/L003.log',
            name: 'prostate-run',
            cpus: 16,
            mem_gb: 64,
            takeover_from: {
              job_id: '249043',
              at: '2026-09-21T00:00:00Z',
              cancel_failed: true
            },
            state: 'RUNNING',
            observed_at: '2026-09-21T01:00:00Z',
            terminal: null
          }
        ]
      }
    });

    const cells = Array.from(
      mount.querySelectorAll('.detail-external-wait__job td')
    ).map((cell) => (cell.textContent || '').trim());
    expect(cells[0]).toBe('wallace prostate-run');
    expect(cells[3]).toBe('16 CPU · 64G');
    expect(cells[4]).toBe('L003 · Slurm 249043에서 전환');
    expect(
      mount.querySelector('.external-job__note')?.textContent?.trim()
    ).toBe('원 Slurm 249043 취소 미확인 — hold 유지');
    panel.destroy();
  });
});

describe('external wait detail ops (UI-l48z §4.2)', () => {
  test('draws the external operations under the job table', () => {
    const { mount, panel } = renderExternalDetail();

    expect(
      mount.querySelector(
        '.detail-external-wait__jobs + .detail-external-wait__ops [data-external-wait-op="external_wait_check"]'
      )
    ).not.toBeNull();
    panel.destroy();
  });

  test('sends the operation through the panel transport', async () => {
    const transport = vi.fn().mockResolvedValue({ ok: true });
    const { mount, panel } = renderExternalDetail({ transport });

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-external-wait-op]')
    ).click();
    await Promise.resolve();

    expect(transport).toHaveBeenCalledWith('external_wait_check', {
      root_dir: '/repo',
      wait_id: 'w-0123456789ab'
    });
    panel.destroy();
  });

  test('draws the detail-only release with its confirm beside the card ops', () => {
    const { mount, panel } = renderExternalDetail({
      actions: [
        {
          op: 'external_wait_resume',
          label: '[세션에서 이어가기]',
          placement: 'card',
          payload: {
            root_dir: '/repo',
            wait_id: 'w-0123456789ab',
            mode: 'session'
          }
        },
        {
          op: 'external_wait_stop',
          label: '[대기 해제]',
          placement: 'detail',
          confirm: '이어가지 않고 대기 키를 지웁니다. 계속할까요?',
          payload: { root_dir: '/repo', wait_id: 'w-0123456789ab' }
        }
      ]
    });

    const buttons = Array.from(
      mount.querySelectorAll(
        '.detail-external-wait__ops [data-external-wait-op]'
      )
    ).map((button) => [
      button.textContent?.trim(),
      button.getAttribute('data-confirm')
    ]);

    expect(buttons).toEqual([
      ['세션에서 이어가기', null],
      ['대기 해제', '이어가지 않고 대기 키를 지웁니다. 계속할까요?']
    ]);
    panel.destroy();
  });

  test('sends nothing when the release confirm is cancelled', async () => {
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false)
    );
    const transport = vi.fn().mockResolvedValue({ ok: true });
    const { mount, panel } = renderExternalDetail({
      transport,
      actions: [
        {
          op: 'external_wait_stop',
          label: '[대기 해제]',
          placement: 'detail',
          confirm: '이어가지 않고 대기 키를 지웁니다. 계속할까요?',
          payload: { root_dir: '/repo', wait_id: 'w-0123456789ab' }
        }
      ]
    });

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-external-wait-op]')
    ).click();
    await Promise.resolve();

    expect(transport).not.toHaveBeenCalledWith(
      'external_wait_stop',
      expect.anything()
    );
    vi.unstubAllGlobals();
    panel.destroy();
  });

  test('copies the log path from the log cell button', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    });
    const { mount, panel } = renderExternalDetail();

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-external-wait__log')
    ).click();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledWith('/logs/job.log');
    panel.destroy();
  });
});

describe('views/detail-panel', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('shows one success sentence after applying an execution preset', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const execPresetStore = createExecPresetStore();
    execPresetStore.set({
      revision: 1,
      presets: [{ id: 'p1', name: '프리셋', settings: {}, compatible: true }]
    });
    const issue = {
      id: 'UI-1',
      title: '프리셋 적용',
      status: 'open',
      metadata: {}
    };
    const transport = vi.fn(async (/** @type {string} */ type) => {
      if (type === 'apply-impl-preset') {
        return { applied: true, conflict: false, revision: 1, issue };
      }
      return { values: {}, warnings: [] };
    });
    const panel = createDetailPanel(mount, {
      issueStores,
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
    await Promise.resolve();
    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('[data-impl-preset-select]')
    );
    select.value = 'p1';
    select.dispatchEvent(new Event('change'));

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-apply-impl-preset]')
    ).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.toast')?.textContent).toBe(
        '실행 프리셋을 적용했습니다.'
      );
    });

    expect(document.querySelectorAll('.toast')).toHaveLength(1);
    panel.destroy();
  });

  test('renders id / title / status from the detail snapshot store', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const panel = createDetailPanel(mount, {
      issueStores,
      onClose: vi.fn()
    });

    issueStores.register('detail:UI-1', {
      type: 'issue-detail',
      params: { id: 'UI-1' }
    });
    const store = issueStores.getStore('detail:UI-1');
    store?.applyPush({
      type: 'snapshot',
      id: 'detail:UI-1',
      revision: 1,
      issues: /** @type {any} */ ([
        {
          id: 'UI-1',
          title: '인증 모듈',
          status: 'in_progress',
          priority: 1,
          description: '설명 본문',
          updated_at: 1700000000000,
          created_at: 1700000000000
        }
      ])
    });

    panel.load('UI-1');

    expect(mount.querySelector('.detail-overlay__id')?.textContent).toContain(
      'UI-1'
    );
    expect(
      mount.querySelector('.detail-overlay__title')?.textContent
    ).toContain('인증 모듈');
    expect(mount.textContent).toContain('in_progress');
    expect(mount.textContent).toContain('설명 본문');
  });

  test('ignores a list subscription change with no selection (UI-hhn9 §5.1)', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const registry = createSubscriptionIssueStores();
    registry.register('tab:board:ready', { type: 'ready-issues' });
    const reads = { count: 0 };
    const issueStores = {
      /** @param {string} id */
      snapshotFor(id) {
        reads.count += 1;
        return registry.snapshotFor(id);
      },
      /** @param {(client_id: string) => void} fn */
      subscribe(fn) {
        return registry.subscribe(fn);
      }
    };
    createDetailPanel(mount, {
      issueStores: /** @type {any} */ (issueStores),
      onClose: vi.fn()
    });

    registry.getStore('tab:board:ready')?.applyPush({
      type: 'snapshot',
      id: 'tab:board:ready',
      revision: 1,
      issues: /** @type {any} */ ([
        { id: 'RD-1', title: 'ready one', updated_at: 1, created_at: 1 }
      ])
    });

    expect(reads.count).toBe(0);
  });

  test('ignores another subscription while a detail is selected (UI-hhn9 §5.1)', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const registry = createSubscriptionIssueStores();
    registry.register('detail:UI-1', {
      type: 'issue-detail',
      params: { id: 'UI-1' }
    });
    registry.register('tab:board:ready', { type: 'ready-issues' });
    registry.getStore('detail:UI-1')?.applyPush({
      type: 'snapshot',
      id: 'detail:UI-1',
      revision: 1,
      issues: /** @type {any} */ ([
        {
          id: 'UI-1',
          title: '인증 모듈',
          status: 'in_progress',
          updated_at: 1,
          created_at: 1
        }
      ])
    });
    const reads = { count: 0 };
    const issueStores = {
      /** @param {string} id */
      snapshotFor(id) {
        reads.count += 1;
        return registry.snapshotFor(id);
      },
      /** @param {(client_id: string) => void} fn */
      subscribe(fn) {
        return registry.subscribe(fn);
      }
    };
    const panel = createDetailPanel(mount, {
      issueStores: /** @type {any} */ (issueStores),
      onClose: vi.fn()
    });
    panel.load('UI-1');
    reads.count = 0;

    registry.getStore('tab:board:ready')?.applyPush({
      type: 'snapshot',
      id: 'tab:board:ready',
      revision: 1,
      issues: /** @type {any} */ ([
        { id: 'RD-1', title: 'ready one', updated_at: 1, created_at: 1 }
      ])
    });

    expect(reads.count).toBe(0);

    registry.getStore('detail:UI-1')?.applyPush({
      type: 'upsert',
      id: 'detail:UI-1',
      revision: 2,
      issue: /** @type {any} */ ({
        id: 'UI-1',
        title: '인증 모듈 v2',
        status: 'in_progress',
        updated_at: 2,
        created_at: 1
      })
    });

    expect(reads.count).toBeGreaterThan(0);
    expect(
      mount.querySelector('.detail-overlay__title')?.textContent
    ).toContain('인증 모듈 v2');
  });

  test('close button and backdrop invoke onClose', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const onClose = vi.fn();
    const panel = createDetailPanel(mount, { onClose });
    panel.load('UI-9');

    const closeBtn = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-overlay__close')
    );
    closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);

    const backdrop = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-overlay__backdrop')
    );
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(2);

    panel.destroy();
  });

  /**
   * Register a detail store + seed one issue, then build a panel over it.
   *
   * @param {HTMLElement} mount
   * @param {any} issue
   * @param {(type: string, payload: unknown) => Promise<unknown>} transport
   */
  function seedPanel(mount, issue, transport) {
    const issueStores = createSubscriptionIssueStores();
    const panel = createDetailPanel(mount, {
      issueStores,
      transport,
      onClose: vi.fn()
    });
    issueStores.register('detail:' + issue.id, {
      type: 'issue-detail',
      params: { id: issue.id }
    });
    const store = issueStores.getStore('detail:' + issue.id);
    store?.applyPush({
      type: 'snapshot',
      id: 'detail:' + issue.id,
      revision: 1,
      issues: /** @type {any} */ ([issue])
    });
    panel.load(issue.id);
    return { panel, issueStores, store };
  }

  const baseIssue = {
    id: 'UI-1',
    title: '인증 모듈',
    status: 'in_progress',
    priority: 1,
    description: '설명 본문',
    labels: ['area:auth', 'has:spec'],
    updated_at: 1700000000000,
    created_at: 1700000000000
  };

  test('loads each account catalog once per open issue and refreshes after reopen', async () => {
    const fetchMock = vi.fn((/** @type {string} */ url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({ available: false, accounts: [], endpoint: url })
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const panel = createDetailPanel(mount, { onClose: vi.fn() });

    panel.load('UI-accounts');
    panel.load('UI-accounts');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    panel.clear();
    panel.load('UI-accounts');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/claude-usage',
      '/api/codex-usage',
      '/api/claude-usage',
      '/api/codex-usage'
    ]);
    panel.destroy();
  });

  test('sends selected account through update-exec-settings', async () => {
    const fetchMock = vi.fn((url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            available: false,
            accounts:
              url === '/api/claude-usage'
                ? [
                    {
                      key: 'claude@example.com',
                      email: 'claude@example.com',
                      active: true,
                      status: 'ok'
                    }
                  ]
                : [
                    {
                      key: 'codex-key',
                      email: 'codex@example.com',
                      plan: 'team',
                      active: true,
                      status: 'ok'
                    }
                  ]
          })
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const transport = vi.fn((/** @type {string} */ type) =>
      Promise.resolve(type === 'get-session-defaults' ? { values: {} } : [])
    );
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      { ...baseIssue, metadata: {} },
      /** @type {any} */ (transport)
    );
    await vi.waitFor(() =>
      expect(
        mount.querySelector(
          'select[data-exec-key="codex_account"] option[value="codex-key"]'
        )
      ).not.toBe(null)
    );
    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('select[data-exec-key="codex_account"]')
    );

    select.value = 'codex-key';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith('update-exec-settings', {
      id: 'UI-1',
      key: 'codex_account',
      value: 'codex-key'
    });
    panel.destroy();
  });

  test('workflow detail separates normalized plan review and approval', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const review = 'codex@' + 'b'.repeat(12);
    const approval = 'user@' + 'a'.repeat(40);
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: {
          route: 'full_plan',
          plan_review: review,
          plan_approval: approval
        },
        workflow: {
          route: 'full_plan',
          route_source: 'explicit',
          stages: {
            spec: { stale: false },
            plan: {
              receipt: review,
              approval_receipt: approval,
              approval_state: 'fresh',
              stale: false
            },
            impl: { stale: false }
          }
        }
      },
      vi.fn()
    );

    const rows = Object.fromEntries(
      Array.from(mount.querySelectorAll('.detail-kv')).map((row) => [
        row.querySelector('.detail-kv__k')?.textContent?.trim(),
        row.querySelector('.detail-kv__v')?.textContent?.trim()
      ])
    );
    expect(rows.plan_review).toBe(review);
    expect(rows.plan_approval).toBe(approval);

    panel.destroy();
  });

  test('workflow detail marks an incomplete plan review record', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const review = 'codex@' + 'b'.repeat(12);
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: { route: 'full_plan', plan_review: review },
        workflow: {
          route: 'full_plan',
          route_source: 'explicit',
          stages: {
            spec: { stale: false },
            plan: {
              receipt: review,
              approval_receipt: null,
              approval_state: 'missing',
              review_state: 'incomplete',
              stale: false
            },
            impl: { stale: false }
          }
        }
      },
      vi.fn()
    );

    const rows = Object.fromEntries(
      Array.from(mount.querySelectorAll('.detail-kv')).map((row) => [
        row.querySelector('.detail-kv__k')?.textContent?.trim(),
        row.querySelector('.detail-kv__v')?.textContent?.trim()
      ])
    );
    expect(rows.plan_review).toBe(`${review} · 불완전(앵커 불일치)`);
    expect(rows.plan_approval).toBe('없음');

    panel.destroy();
  });

  test('workflow detail renders a derived route and its empty editor option as unset', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: {},
        workflow: {
          route: 'spec_backed',
          route_source: 'derived',
          stages: {
            spec: { stale: false },
            impl: { stale: false }
          }
        }
      },
      vi.fn()
    );

    const route_value = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-kv__v--derived')
    );
    const route_select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('select[data-edit="wfmeta-route"]')
    );
    expect(route_value.textContent?.trim()).toBe('unset');
    expect(route_value.title).toBe('route 미핀 (metadata unset)');
    expect(route_select.selectedOptions[0]?.textContent?.trim()).toBe(
      '(unset)'
    );

    panel.destroy();
  });

  test('quick_fix omits absent review rows and offers the route option', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: { route: 'quick_fix' },
        workflow: {
          route: 'quick_fix',
          route_source: 'explicit',
          stages: {
            impl: { stale: false },
            close: { fill: 'none', stale: false }
          }
        }
      },
      vi.fn()
    );
    const keys = Array.from(mount.querySelectorAll('.detail-kv__k')).map(
      (node) => node.textContent?.trim()
    );
    const route_select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('select[data-edit="wfmeta-route"]')
    );

    expect(keys).not.toContain('spec_review');
    expect(keys).not.toContain('impl_review');
    expect(
      Array.from(route_select.options).map((option) => option.value)
    ).toContain('quick_fix');

    panel.destroy();
  });

  test('quick_fix renders review rows when metadata carries them', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: {
          route: 'quick_fix',
          spec_review: 'codex@' + 'a'.repeat(40),
          impl_review: 'self@' + 'b'.repeat(40)
        },
        workflow: {
          route: 'quick_fix',
          route_source: 'explicit',
          stages: {
            spec: { stale: false },
            impl: { stale: false },
            close: { fill: 'none', stale: false }
          }
        }
      },
      vi.fn()
    );
    const keys = Array.from(mount.querySelectorAll('.detail-kv__k')).map(
      (node) => node.textContent?.trim()
    );

    expect(keys).toContain('spec_review');
    expect(keys).toContain('impl_review');

    panel.destroy();
  });

  /**
   * Seed one workflow-detail issue and read its `detail-kv` rows back as a map.
   *
   * @param {HTMLElement} mount
   * @param {any} metadata
   * @param {any} workflow
   */
  function seedWorkflowRows(mount, metadata, workflow) {
    const { panel } = seedPanel(
      mount,
      { ...baseIssue, metadata, workflow },
      vi.fn()
    );
    const rows = Object.fromEntries(
      Array.from(mount.querySelectorAll('.detail-kv')).map((row) => [
        row.querySelector('.detail-kv__k')?.textContent?.trim(),
        row.querySelector('.detail-kv__v')?.textContent?.trim()
      ])
    );
    panel.destroy();
    return rows;
  }

  const QUICK_FIX_STAGES = {
    impl: { stale: false },
    close: { fill: 'none', stale: false }
  };

  test('renders the quick_fix_review row on a quick_fix route', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const receipt = 'self@' + '3f9a21c4b0e7';

    const rows = seedWorkflowRows(
      mount,
      { route: 'quick_fix', quick_fix_review: receipt },
      {
        route: 'quick_fix',
        route_source: 'explicit',
        stages: QUICK_FIX_STAGES,
        quick_fix_review: {
          state: 'reviewed',
          missing: [],
          digest: '3f9a21c4b0e7'
        }
      }
    );

    expect(rows.quick_fix_review).toBe(receipt);
  });

  test('renders the quick_fix_review row on another route carrying the key', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const receipt = 'self@' + 'a1b2c3d4e5f6';

    const rows = seedWorkflowRows(
      mount,
      { route: 'spec_backed', quick_fix_review: receipt },
      {
        route: 'spec_backed',
        route_source: 'explicit',
        stages: { spec: { stale: false }, impl: { stale: false } }
      }
    );

    expect(rows.quick_fix_review).toBe(receipt);
  });

  test('omits the quick_fix_review row on another route without the key', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));

    const rows = seedWorkflowRows(
      mount,
      { route: 'spec_backed' },
      {
        route: 'spec_backed',
        route_source: 'explicit',
        stages: { spec: { stale: false }, impl: { stale: false } }
      }
    );

    expect(Object.hasOwn(rows, 'quick_fix_review')).toBe(false);
  });

  test('says 없음 when the quick_fix route carries no receipt', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));

    const rows = seedWorkflowRows(
      mount,
      { route: 'quick_fix' },
      {
        route: 'quick_fix',
        route_source: 'explicit',
        stages: QUICK_FIX_STAGES,
        quick_fix_review: { state: 'unreviewed', missing: [], digest: null }
      }
    );

    expect(rows.quick_fix_review).toBe('없음');
  });

  test('suffixes the quick_fix_review row with stale only on a stale judgement', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const receipt = 'self@' + '3f9a21c4b0e7';

    const suffixes = ['reviewed', 'stale', 'unreviewed', 'unknown'].map(
      (state) =>
        seedWorkflowRows(
          mount,
          { route: 'quick_fix', quick_fix_review: receipt },
          {
            route: 'quick_fix',
            route_source: 'explicit',
            stages: QUICK_FIX_STAGES,
            quick_fix_review: { state, missing: [], digest: null }
          }
        ).quick_fix_review
    );

    expect(suffixes).toEqual([receipt, `${receipt} · stale`, receipt, receipt]);
  });

  test('renders parsed planned and actual execution metadata rows', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: {
          route: 'spec_backed',
          exec_receipt: 'malformed',
          impl_entry: 'malformed'
        },
        workflow: {
          route: 'spec_backed',
          route_source: 'explicit',
          stages: { spec: {}, impl: {} },
          planned_execution: {
            kind: 'main',
            reason: '직접 통합 필요'
          },
          exec_receipt: {
            kind: 'delegated',
            actor: 'gpt-5.6-sol',
            effort: 'xhigh',
            sha: 'a'.repeat(40)
          },
          impl_entry: { actor: 'user', sha: 'b'.repeat(40) }
        }
      },
      vi.fn()
    );
    const rows = Array.from(mount.querySelectorAll('.detail-kv')).map(
      (row) => ({
        key: row.querySelector('.detail-kv__k')?.textContent?.trim(),
        value: row.querySelector('.detail-kv__v')?.textContent?.trim()
      })
    );

    expect(rows).toContainEqual({
      key: 'planned_execution',
      value: 'main'
    });
    expect(rows).toContainEqual({
      key: 'planned_execution_reason',
      value: '직접 통합 필요'
    });
    expect(rows).toContainEqual({
      key: 'exec_receipt',
      value: `delegated:gpt-5.6-sol:xhigh@${'a'.repeat(40)}`
    });
    expect(rows).toContainEqual({
      key: 'impl_entry',
      value: `user@${'b'.repeat(40)}`
    });
    panel.destroy();

    document.body.innerHTML = '<div id="m"></div>';
    const quiet_mount = /** @type {HTMLElement} */ (
      document.getElementById('m')
    );
    const { panel: quiet_panel } = seedPanel(
      quiet_mount,
      {
        ...baseIssue,
        metadata: { route: 'spec_backed' },
        workflow: {
          route: 'spec_backed',
          route_source: 'explicit',
          stages: { spec: {}, impl: {} },
          planned_execution: null,
          exec_receipt: null,
          impl_entry: null
        }
      },
      vi.fn()
    );
    const quiet_keys = Array.from(
      quiet_mount.querySelectorAll('.detail-kv__k')
    ).map((node) => node.textContent?.trim());
    expect(quiet_keys).not.toContain('planned_execution');
    expect(quiet_keys).not.toContain('planned_execution_reason');
    expect(quiet_keys).not.toContain('exec_receipt');
    expect(quiet_keys).not.toContain('impl_entry');
    quiet_panel.destroy();
  });

  test('renders an enumerated planned execution as unit rows', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: { route: 'full_plan' },
        workflow: {
          route: 'full_plan',
          route_source: 'explicit',
          stages: { spec: {}, impl: {} },
          planned_execution: {
            units: [
              { unit: 'P1', kind: 'delegated', reason: null },
              { unit: 'P2', kind: 'main', reason: '직접 통합 필요' }
            ]
          },
          exec_receipt: null,
          impl_entry: null
        }
      },
      vi.fn()
    );

    const rows = Array.from(mount.querySelectorAll('.detail-kv')).map(
      (row) => ({
        key: row.querySelector('.detail-kv__k')?.textContent?.trim(),
        value: row.querySelector('.detail-kv__v')?.textContent?.trim()
      })
    );

    expect(rows).toContainEqual({
      key: 'planned_execution',
      value: 'P1:delegated; P2:main'
    });
    expect(rows).toContainEqual({
      key: 'planned_execution_reason',
      value: 'P2:직접 통합 필요'
    });
    panel.destroy();
  });

  test('renders the conflict-resolution row beside a resolver impl_review', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const prior = 'd'.repeat(40);
    const result = 'e'.repeat(40);
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: {
          route: 'spec_backed',
          impl_review: `resolver-self:UI-1-1787-1:${prior}@${result}`
        },
        workflow: {
          route: 'spec_backed',
          route_source: 'explicit',
          stages: { spec: {}, impl: {} },
          resolver: { attempt: 'UI-1-1787-1', prior_sha: prior, sha: result }
        }
      },
      vi.fn()
    );

    const rows = Array.from(mount.querySelectorAll('.detail-kv')).map(
      (row) => ({
        key: row.querySelector('.detail-kv__k')?.textContent?.trim(),
        value: row.querySelector('.detail-kv__v')?.textContent?.trim()
      })
    );
    expect(rows).toContainEqual({
      key: '↳ 충돌 해소',
      value: 'ddddddd → eeeeeee'
    });
    panel.destroy();
  });

  test('omits the conflict-resolution row for an ordinary impl_review', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: {
          route: 'spec_backed',
          impl_review: `codex@${'a'.repeat(40)}`
        },
        workflow: {
          route: 'spec_backed',
          route_source: 'explicit',
          stages: { spec: {}, impl: {} },
          resolver: null
        }
      },
      vi.fn()
    );

    const keys = Array.from(mount.querySelectorAll('.detail-kv__k')).map(
      (node) => node.textContent?.trim()
    );
    expect(keys).not.toContain('↳ 충돌 해소');
    panel.destroy();
  });

  test('omits the planned reason row for delegated execution', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      {
        ...baseIssue,
        metadata: { route: 'spec_backed' },
        workflow: {
          route: 'spec_backed',
          route_source: 'explicit',
          stages: { spec: {}, impl: {} },
          planned_execution: { kind: 'delegated', reason: null }
        }
      },
      vi.fn()
    );

    const keys = Array.from(mount.querySelectorAll('.detail-kv__k')).map(
      (node) => node.textContent?.trim()
    );

    expect(keys).toContain('planned_execution');
    expect(keys).not.toContain('planned_execution_reason');
    panel.destroy();
  });

  test('title pencil opens an input; save sends edit-text title', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi
      .fn()
      .mockResolvedValue({ ...baseIssue, title: '인증 모듈 v2' });
    const { panel } = seedPanel(mount, baseIssue, transport);

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-edit-btn[data-edit="title"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    );
    expect(input).not.toBeNull();
    input.value = '인증 모듈 v2';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-edit="title-save"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith('edit-text', {
      id: 'UI-1',
      field: 'title',
      value: '인증 모듈 v2'
    });
    await Promise.resolve();
    await Promise.resolve();
    // Editor closed, fresh title rendered.
    expect(
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    ).toBeNull();
    expect(
      mount.querySelector('.detail-overlay__title')?.textContent
    ).toContain('인증 모듈 v2');
    panel.destroy();
  });

  test('a single-item array mutation reply (bd show list shape) is a success', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    // Some bd CLI versions emit `bd show --json` as a single-item ARRAY and the
    // server passes it through unnormalized — this must count as success.
    const transport = vi
      .fn()
      .mockResolvedValue([{ ...baseIssue, title: '배열 응답 제목' }]);
    const { panel } = seedPanel(mount, baseIssue, transport);

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-edit-btn[data-edit="title"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    );
    input.value = '배열 응답 제목';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-edit="title-save"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await Promise.resolve();
    await Promise.resolve();
    // Success path: editor closed and the fresh title rendered (a failure would
    // keep the editor open).
    expect(
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    ).toBeNull();
    expect(
      mount.querySelector('.detail-overlay__title')?.textContent
    ).toContain('배열 응답 제목');
    panel.destroy();
  });

  test('title cancel sends no message and closes the editor', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn().mockResolvedValue(baseIssue);
    const { panel } = seedPanel(mount, baseIssue, transport);

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-edit-btn[data-edit="title"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    );
    input.value = '버릴 값';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-edit="title-cancel"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    // Opening an issue fetches its comments (UI-ucq6 §변경 3), the workspace
    // session defaults (spec §E), the repo account defaults (UI-d3cb §6.2) and
    // the bead's Worker 이력 (record-timeline-retention §9), so the claim is
    // that cancel sent no MUTATION — not that the panel stayed silent.
    expect(
      transport.mock.calls.filter(
        (c) =>
          c[0] !== 'get-comments' &&
          c[0] !== 'get-session-defaults' &&
          c[0] !== 'get-workspace-accounts' &&
          c[0] !== 'get-bead-timeline'
      )
    ).toEqual([]);
    expect(
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    ).toBeNull();
    panel.destroy();
  });

  test('description pencil opens a textarea; save sends edit-text description', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn().mockResolvedValue(baseIssue);
    const { panel } = seedPanel(mount, baseIssue, transport);

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-edit-btn[data-edit="description"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const ta = /** @type {HTMLTextAreaElement} */ (
      mount.querySelector('.detail-edit__textarea[data-edit="description"]')
    );
    expect(ta).not.toBeNull();
    ta.value = '새 설명';
    ta.dispatchEvent(new Event('input', { bubbles: true }));

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-edit="description-save"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith('edit-text', {
      id: 'UI-1',
      field: 'description',
      value: '새 설명'
    });
    panel.destroy();
  });

  test('status select change sends update-status', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn().mockResolvedValue(baseIssue);
    const { panel } = seedPanel(mount, baseIssue, transport);

    const sel = /** @type {HTMLSelectElement} */ (
      mount.querySelector('select[data-edit="status"]')
    );
    expect(sel).not.toBeNull();
    sel.value = 'resolved';
    sel.dispatchEvent(new Event('change', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith('update-status', {
      id: 'UI-1',
      status: 'resolved'
    });
    panel.destroy();
  });

  test.each([
    ['open', undefined, true],
    ['resolved', 'https://github.com/o/r/pull/7', true],
    ['resolved', undefined, false],
    ['in_progress', 'https://github.com/o/r/pull/7', false],
    ['closed', undefined, false]
  ])('offers deferred from %s with PR %s: %s', (status, pr_url, allowed) => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      { ...baseIssue, status, metadata: { pr_url } },
      vi.fn().mockResolvedValue(baseIssue)
    );

    const options = Array.from(
      mount.querySelectorAll('select[data-edit="status"] option')
    ).map((option) => /** @type {HTMLOptionElement} */ (option).value);

    expect(options.includes('deferred')).toBe(allowed);
    expect(options).toContain('resolved');
    panel.destroy();
  });

  test('keeps deferred selected and offers only open for revival', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const deferred = { ...baseIssue, status: 'deferred' };
    const { panel } = seedPanel(
      mount,
      deferred,
      vi.fn().mockResolvedValue(deferred)
    );

    const sel = /** @type {HTMLSelectElement} */ (
      mount.querySelector('select[data-edit="status"]')
    );

    expect(sel.disabled).toBe(false);
    expect(sel.value).toBe('deferred');
    expect(Array.from(sel.options, (option) => option.value).sort()).toEqual([
      'deferred',
      'open'
    ]);
    expect(
      mount.querySelector('.detail-kv__defer-note')?.textContent?.trim()
    ).toContain('open');
    panel.destroy();
  });

  /**
   * @param {() => Promise<unknown>} write
   */
  function startRevival(write) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const workspace = { root: '/repo' };
    const transport = vi.fn(async (type) => {
      if (type === 'worker-bead-revive-preview') {
        return { ok: true, target: 'open' };
      }
      if (type === 'worker-bead-revive') {
        return write();
      }
      return [];
    });
    const panel = createDetailPanel(mount, {
      transport,
      getWorkspacePath: () => workspace.root,
      issueStores: {
        snapshotFor: (key) => [
          { ...baseIssue, id: key.slice(7), status: 'deferred' }
        ]
      },
      onClose: vi.fn()
    });
    onTestFinished(() => panel.destroy());
    panel.load('UI-1');
    const statusSelect = () =>
      /** @type {HTMLSelectElement} */ (
        mount.querySelector('[data-edit="status"]')
      );
    const chooseOpen = () => {
      const select = statusSelect();
      select.value = 'open';
      select.dispatchEvent(new Event('change'));
    };
    const confirmButton = () =>
      /** @type {HTMLButtonElement} */ (
        document.querySelector('.defer-dialog__confirm')
      );

    chooseOpen();
    return {
      mount,
      transport,
      panel,
      workspace,
      statusSelect,
      chooseOpen,
      confirmButton
    };
  }

  test.each([390, 1280])(
    'revives once and displays the server readback at width %i',
    async (width) => {
      vi.stubGlobal('innerWidth', width);
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const { mount, transport, statusSelect, chooseOpen, confirmButton } =
        startRevival(async () => ({
          outcome: 'applied',
          target: 'open',
          issue: { ...baseIssue, status: 'open', title: '새로 읽은 제목' }
        }));

      chooseOpen();
      expect(statusSelect().value).toBe('deferred');
      expect(statusSelect().disabled).toBe(true);
      await vi.waitFor(() => expect(confirmButton()?.disabled).toBe(false));
      const confirm = confirmButton();
      confirm.click();
      confirm.click();
      await vi.waitFor(() => expect(statusSelect().value).toBe('open'));

      expect(mount.textContent).toContain('새로 읽은 제목');
      expect(statusSelect().disabled).toBe(false);
      expect(
        transport.mock.calls.filter(
          ([type]) =>
            type.startsWith('worker-bead-') || type === 'update-status'
        )
      ).toEqual([
        ['worker-bead-revive-preview', { bead_id: 'UI-1', root_dir: '/repo' }],
        [
          'worker-bead-revive',
          {
            bead_id: 'UI-1',
            root_dir: '/repo',
            restore_edges: [],
            expected_target: 'open'
          }
        ]
      ]);
    }
  );

  test.each(['issue', 'workspace'])(
    'isolates a late revival after a change of %s',
    async (change) => {
      /** @type {(result: unknown) => void} */
      let finishWrite = () => {};
      const write = new Promise((resolve) => {
        finishWrite = resolve;
      });
      const { panel, workspace, statusSelect, confirmButton, mount } =
        startRevival(() => write);
      await vi.waitFor(() => expect(confirmButton()?.disabled).toBe(false));
      confirmButton().click();

      if (change === 'workspace') {
        workspace.root = '/other';
      }
      panel.load(change === 'issue' ? 'UI-2' : 'UI-1');
      const disabled = statusSelect().disabled;
      const dialog = document.querySelector('.defer-dialog');
      finishWrite({
        outcome: 'applied',
        target: 'open',
        issue: { ...baseIssue, title: '이전 응답', status: 'open' }
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(disabled).toBe(false);
      expect(dialog).toBeNull();
      expect(statusSelect().value).toBe('deferred');
      expect(mount.textContent).not.toContain('이전 응답');
    }
  );

  test.each(['cancel', 'refuse'])(
    'preserves deferred when leaving the revival dialog via %s',
    async (action) => {
      const write = vi.fn().mockResolvedValue({
        outcome: 'refused',
        reason: 'revive_target_mismatch'
      });
      const { statusSelect, confirmButton } = startRevival(write);
      await vi.waitFor(() => expect(confirmButton()?.disabled).toBe(false));

      if (action === 'refuse') {
        confirmButton().click();
        await vi.waitFor(() =>
          expect(
            document.querySelector('.defer-dialog__error')?.textContent
          ).toContain('Worker')
        );
      }
      document
        .querySelector('.defer-dialog__cancel')
        ?.dispatchEvent(new MouseEvent('click'));
      await vi.waitFor(() => expect(statusSelect().disabled).toBe(false));

      expect(statusSelect().value).toBe('deferred');
      expect(write).toHaveBeenCalledTimes(action === 'cancel' ? 0 : 1);
    }
  );

  test('keeps the confirmed status when refreshing restored dependencies fails', async () => {
    const { statusSelect, confirmButton } = startRevival(async () => ({
      outcome: 'applied',
      status: 'open',
      target: 'open',
      issue: null
    }));
    await vi.waitFor(() => expect(confirmButton()?.disabled).toBe(false));

    confirmButton().click();
    await vi.waitFor(() => expect(statusSelect().disabled).toBe(false));

    expect(statusSelect().value).toBe('open');
  });

  test('defers an open issue through the dedicated op without an empty confirmation', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn(async (type) => {
      if (type === 'worker-bead-defer-preview') {
        return { ok: true, status: 'open', dependents: [] };
      }
      if (type === 'worker-bead-defer') {
        return { outcome: 'applied', status: 'deferred' };
      }
      return baseIssue;
    });
    const { panel } = seedPanel(
      mount,
      { ...baseIssue, status: 'open' },
      transport
    );
    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('[data-edit="status"]')
    );

    select.value = 'deferred';
    select.dispatchEvent(new Event('change'));
    await vi.waitFor(() =>
      expect(
        /** @type {HTMLSelectElement} */ (
          mount.querySelector('[data-edit="status"]')
        ).value
      ).toBe('deferred')
    );

    expect(transport).toHaveBeenCalledWith('worker-bead-defer', {
      bead_id: 'UI-1',
      source: 'detail',
      remove_edges: []
    });
    expect(
      transport.mock.calls.some(([type]) => type === 'update-status')
    ).toBe(false);
    expect(document.querySelector('.defer-dialog')).toBeNull();
    expect(
      /** @type {HTMLSelectElement} */ (
        mount.querySelector('[data-edit="status"]')
      ).disabled
    ).toBe(false);
    panel.destroy();
  });

  test('restores the original status when the edge confirmation is cancelled', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn(async (type) =>
      type === 'worker-bead-defer-preview'
        ? {
            ok: true,
            status: 'open',
            dependents: [{ id: 'UI-2', title: '후행' }]
          }
        : baseIssue
    );
    const { panel } = seedPanel(
      mount,
      { ...baseIssue, status: 'open' },
      transport
    );
    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('[data-edit="status"]')
    );

    select.value = 'deferred';
    select.dispatchEvent(new Event('change'));
    await vi.waitFor(() =>
      expect(document.querySelector('.defer-dialog__cancel')).not.toBeNull()
    );
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.defer-dialog__cancel')
    ).click();
    await vi.waitFor(() => expect(select.disabled).toBe(false));

    expect(select.value).toBe('open');
    expect(
      transport.mock.calls.some(([type]) => type === 'worker-bead-defer')
    ).toBe(false);
    panel.destroy();
  });

  test('priority select change sends update-priority with a number', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn().mockResolvedValue(baseIssue);
    const { panel } = seedPanel(mount, baseIssue, transport);

    const sel = /** @type {HTMLSelectElement} */ (
      mount.querySelector('select[data-edit="priority"]')
    );
    expect(sel).not.toBeNull();
    sel.value = '3';
    sel.dispatchEvent(new Event('change', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith('update-priority', {
      id: 'UI-1',
      priority: 3
    });
    panel.destroy();
  });

  test('label chip × sends label-remove; add input Enter sends label-add', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn().mockResolvedValue(baseIssue);
    const { panel } = seedPanel(mount, baseIssue, transport);

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-label-chip__x[data-label="area:auth"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(transport).toHaveBeenCalledWith('label-remove', {
      id: 'UI-1',
      label: 'area:auth'
    });

    const add = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-label-add__input')
    );
    add.value = 'has:pr';
    add.dispatchEvent(new Event('input', { bubbles: true }));
    add.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    );
    expect(transport).toHaveBeenCalledWith('label-add', {
      id: 'UI-1',
      label: 'has:pr'
    });
    panel.destroy();
  });

  test('failed title save shows a toast and keeps the editor open with the value', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn().mockRejectedValue(new Error('bd failed'));
    const { panel } = seedPanel(mount, baseIssue, transport);

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-edit-btn[data-edit="title"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    );
    input.value = '실패할 값';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-edit="title-save"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await Promise.resolve();
    await Promise.resolve();

    // Toast shown.
    expect(document.querySelector('.toast')).not.toBeNull();
    // Editor still open, value preserved.
    const still = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    );
    expect(still).not.toBeNull();
    expect(still.value).toBe('실패할 값');
    panel.destroy();
  });

  test('an unrelated push does not wipe an open title editor', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn().mockResolvedValue(baseIssue);
    const { panel, store } = seedPanel(mount, baseIssue, transport);

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-edit-btn[data-edit="title"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    );
    input.value = '작성 중';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    // A push for an unrelated field (status) arrives mid-edit.
    store?.applyPush({
      type: 'snapshot',
      id: 'detail:UI-1',
      revision: 2,
      issues: /** @type {any} */ ([{ ...baseIssue, status: 'resolved' }])
    });

    const still = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-edit__input[data-edit="title"]')
    );
    expect(still).not.toBeNull();
    expect(still.value).toBe('작성 중');
    panel.destroy();
  });

  test('session-history lists a bead attempt and opens the transcript drawer', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          a7: {
            attempt_id: 'a7',
            bead_id: 'UI-1',
            status: 'done',
            runner: 'claude',
            model: 'opus',
            started_at: Date.now() - 60000
          }
        }
      })
    );
    const sessionLogStore = createSessionLogStore();
    sessionLogStore.set('a7', [
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'DONE'
      }
    ]);
    const transport = vi.fn().mockResolvedValue({ ok: true });

    const panel = createDetailPanel(mount, {
      queueStore,
      sessionLogStore,
      transport,
      onClose: vi.fn()
    });
    panel.load('UI-1');

    const row = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-session[data-attempt-id="a7"]')
    );
    expect(row).not.toBeNull();

    row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(transport).toHaveBeenCalledWith('subscribe-session-log', {
      id: 'session-log:a7',
      attempt_id: 'a7'
    });
    // The transcript drawer renders into its body-appended overlay mount.
    const drawer = document.querySelector('.session-log-root .sv');
    expect(drawer).not.toBeNull();
    expect(drawer?.querySelector('.sv__result--ok')).not.toBeNull();

    panel.destroy();
  });

  test.each([
    ['queued', null, '배포 대기'],
    ['retry_pending', null, '배포 대기'],
    ['running', 123, '배포 중']
  ])(
    'renders a %s deployment from the bead-detail snapshot',
    async (state, started_at, label) => {
      const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
      const beadDetailStore = createBeadDetailStore(async (_type, request) => ({
        ...request,
        attempts: {
          items: [
            {
              attempt_id: 'deploy-wait',
              quickfix_deploy: { state: 'failed', started_at: null },
              bead_id: 'UI-1',
              status: 'waiting',
              cause: 'landing_deploy_wait',
              quickfix_lane: true,
              session_id: 'sid-1',
              quickfix_landing: { deploy_wait: { state, started_at } }
            }
          ],
          cursor: null
        }
      }));
      const panel = createDetailPanel(mount, {
        beadDetailStore,
        getWorkspacePath: () => '/repo',
        transport: vi.fn().mockResolvedValue({ ok: true }),
        onClose: vi.fn()
      });
      onTestFinished(() => panel.destroy());

      panel.load('UI-1');
      await Promise.resolve();

      const row = mount.querySelector(
        '.detail-session--waiting[data-attempt-id="deploy-wait"]'
      );
      expect(row).not.toBeNull();
      expect(
        row?.querySelector('.detail-session__role')?.textContent?.trim()
      ).toBe(label);
      expect(
        mount.querySelector(
          '.detail-session__resume, .detail-session__cause, .detail-session--failed'
        )
      ).toBeNull();
    }
  );

  test('session-history includes an attempt the queue no longer holds', async () => {
    // §7: a transferred record is not in the client queue store at all, so the
    // panel reads the union `get-bead-timeline` carries.
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          live: {
            attempt_id: 'live',
            bead_id: 'UI-1',
            status: 'running',
            started_at: 2000,
            usage: { input_tokens: 10, output_tokens: 0 }
          }
        }
      })
    );
    const transport = vi.fn(async (/** @type {string} */ type) =>
      type === 'get-bead-timeline'
        ? {
            bead_id: 'UI-1',
            events: [],
            attempts: [
              {
                attempt_id: 'moved',
                bead_id: 'UI-1',
                status: 'done',
                started_at: 1000,
                usage: { input_tokens: 90, output_tokens: 0 }
              }
            ]
          }
        : { ok: true }
    );

    const panel = createDetailPanel(mount, {
      queueStore,
      transport,
      onClose: vi.fn()
    });
    panel.load('UI-1');
    await Promise.resolve();
    await Promise.resolve();

    expect(
      mount.querySelector('.detail-session[data-attempt-id="moved"]')
    ).not.toBeNull();
    expect(
      mount.querySelector('.detail-session[data-attempt-id="live"]')
    ).not.toBeNull();
    expect(mount.querySelector('.detail-usage-total')?.textContent).toContain(
      '100'
    );

    panel.destroy();
  });

  test('projects explicit or observed effort only for session history', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          observed: {
            attempt_id: 'observed',
            bead_id: 'UI-1',
            status: 'done',
            runner: 'claude',
            model: 'opus',
            observed_effort: 'high',
            started_at: 3000
          },
          explicit: {
            attempt_id: 'explicit',
            bead_id: 'UI-1',
            status: 'done',
            runner: 'claude',
            model: 'opus',
            effort: 'low',
            observed_effort: 'high',
            started_at: 2000
          },
          legacy: {
            attempt_id: 'legacy',
            bead_id: 'UI-1',
            status: 'done',
            runner: 'claude',
            model: 'opus',
            started_at: 1000
          }
        }
      })
    );
    const panel = createDetailPanel(mount, { queueStore, onClose: vi.fn() });

    panel.load('UI-1');

    expect(
      mount.querySelector(
        '.detail-session[data-attempt-id="observed"] .detail-session__meta'
      )?.textContent
    ).toBe('claude · opus · high');
    expect(
      mount.querySelector(
        '.detail-session[data-attempt-id="explicit"] .detail-session__meta'
      )?.textContent
    ).toBe('claude · opus · low');
    expect(
      mount.querySelector(
        '.detail-session[data-attempt-id="legacy"] .detail-session__meta'
      )?.textContent
    ).toBe('claude · opus');

    panel.destroy();
  });

  test('renders a native codex child observed on the WS attempt (UI-mn5u §6.4)', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          outer: {
            attempt_id: 'outer',
            bead_id: 'UI-1',
            status: 'running',
            runner: 'codex',
            session_id: '01a07fdf-ee94-7ac3-8e6f-bc0910eee0af',
            codex_children: [
              {
                thread_id: '01a07fe0-1e96-7443-b224-30d21a82419a',
                parent_thread_id: '01a07fdf-ee94-7ac3-8e6f-bc0910eee0af',
                launch_id: 'call_1',
                agent_path: '/root/create_child_note',
                model: 'gpt-5.6-terra',
                effort: 'low',
                status: 'done',
                started_at: 1788851789000,
                completed_at: 1788851826000,
                last_event_at: 1788851826165,
                usage: { input_tokens: 113441, total_tokens: 114343 }
              }
            ]
          }
        }
      })
    );
    const panel = createDetailPanel(mount, { queueStore, onClose: vi.fn() });

    panel.load('UI-1');

    expect(mount.textContent).toContain('native child');
    expect(mount.textContent).toContain('/root/create_child_note');
    panel.destroy();
  });

  test('passes delegation effort into the transcript drawer', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          outer: {
            attempt_id: 'outer',
            bead_id: 'UI-1',
            status: 'done',
            delegation_sessions: [
              {
                launch_id: 'launch-1',
                provider: 'codex',
                role: 'implementation',
                model: 'gpt-5.6-sol',
                effort: 'high',
                session_id: 'thread-1',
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
    const panel = createDetailPanel(mount, { queueStore, onClose: vi.fn() });
    panel.load('UI-1');

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-session__leg')
    ).click();

    expect(
      document.querySelector('.session-log-root .sv__meta')?.textContent
    ).toBe('gpt-5.6-sol · high');
    panel.destroy();
  });

  test('names agy in the delegated transcript drawer', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          outer: {
            attempt_id: 'outer',
            bead_id: 'UI-1',
            status: 'done',
            delegation_sessions: [
              {
                launch_id: 'launch-1',
                provider: 'agy',
                role: 'implementation',
                model: 'gemini-4-neon-high',
                session_id: 'thread-1',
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
    const panel = createDetailPanel(mount, { queueStore, onClose: vi.fn() });
    panel.load('UI-1');

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-session__leg')
    ).click();

    expect(
      document.querySelector('.session-log-root .sv__head')?.textContent
    ).toContain('agy · implementation');
    panel.destroy();
  });

  test('shows stored agy usage segments in expanded attempt history', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          outer: {
            attempt_id: 'outer',
            bead_id: 'UI-1',
            status: 'done',
            runner: 'agy',
            model: 'gemini-4-neon-high',
            usage_segments: [
              {
                provider: 'agy',
                model: 'gemini-4-neon-high',
                usage: {
                  input_tokens: 20,
                  output_tokens: 2,
                  reasoning_output_tokens: 7
                }
              }
            ]
          }
        }
      })
    );
    const panel = createDetailPanel(mount, { queueStore, onClose: vi.fn() });
    panel.load('UI-1');

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-session__usage-toggle')
    ).click();

    expect(
      mount.querySelector('.detail-session .detail-session__usage')?.textContent
    ).toContain('agy τ 22');
    const breakdown = mount.querySelector('.detail-session__usage-detail');
    expect(
      breakdown?.querySelector('.detail-session__usage-label')?.textContent
    ).toBe('agy');
    const reasoning = Array.from(
      breakdown?.querySelectorAll('.detail-session__usage-field') || []
    ).find(
      (row) =>
        row.querySelector('.detail-session__usage-label')?.textContent ===
        '추론 출력'
    );
    expect(
      reasoning?.querySelector('.detail-session__usage-value')?.textContent
    ).toBe('7');
    panel.destroy();
  });

  test('shows provider usage badges in the issue heading', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          claude: {
            attempt_id: 'claude',
            bead_id: 'UI-1',
            status: 'done',
            runner: 'claude',
            usage: { input_tokens: 10, output_tokens: 5 }
          },
          codex: {
            attempt_id: 'codex',
            bead_id: 'UI-1',
            status: 'done',
            runner: 'codex',
            usage: { input_tokens: 4, output_tokens: 2 }
          }
        }
      })
    );
    const panel = createDetailPanel(mount, { queueStore, onClose: vi.fn() });
    panel.load('UI-1');

    const badges = Array.from(
      mount.querySelectorAll('.detail-title-row .detail-usage-total')
    ).map((badge) => badge.textContent?.trim());

    expect(badges).toEqual([
      'Claude τ 15 · 단가 없음',
      'Codex τ 6 · 단가 없음'
    ]);

    panel.destroy();
  });

  test('session-history projects the session id (short) and carries it into the drawer (§2)', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          a8: {
            attempt_id: 'a8',
            bead_id: 'UI-1',
            status: 'done',
            runner: 'claude',
            model: 'opus',
            session_id: 'sid-999abc12',
            started_at: Date.now() - 60000
          }
        }
      })
    );
    const sessionLogStore = createSessionLogStore();
    sessionLogStore.set('a8', [
      { type: 'result', subtype: 'success', is_error: false, result: 'DONE' }
    ]);
    const transport = vi.fn().mockResolvedValue({ ok: true });

    const panel = createDetailPanel(mount, {
      queueStore,
      sessionLogStore,
      transport,
      onClose: vi.fn()
    });
    panel.load('UI-1');

    const sid = /** @type {HTMLElement} */ (
      mount.querySelector(
        '.detail-session[data-attempt-id="a8"] .detail-session__sid'
      )
    );
    expect(sid).not.toBeNull();
    expect(sid.textContent?.trim()).toBe('sid-999a');
    expect(sid.getAttribute('title')).toBe('sid-999abc12');

    // Opening the row carries the projected session id into the drawer bar.
    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-session[data-attempt-id="a8"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const barSid = /** @type {HTMLElement} */ (
      document.querySelector('.session-log-root .sv__session')
    );
    expect(barSid).not.toBeNull();
    expect(barSid.getAttribute('title')).toBe('sid-999abc12');

    panel.destroy();
  });

  test('session-history: only the newest eligible leaf gets an active ↻ 이어하기; ancestor/pre-session-id disabled; ↻ badge on resume attempts (§1)', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          old: {
            attempt_id: 'old',
            bead_id: 'UI-1',
            status: 'failed',
            started_at: 1000
          },
          anc: {
            attempt_id: 'anc',
            bead_id: 'UI-1',
            status: 'failed',
            session_id: 'sid-anc',
            started_at: 2000
          },
          kid: {
            attempt_id: 'kid',
            bead_id: 'UI-1',
            status: 'failed',
            session_id: 'sid-kid',
            resumed_from: 'anc',
            started_at: 3000
          }
        }
      })
    );
    const transport = vi.fn().mockResolvedValue({ resumed: true });
    const panel = createDetailPanel(mount, {
      queueStore,
      transport,
      onClose: vi.fn()
    });
    panel.load('UI-1');

    /**
     * @param {string} id
     * @returns {HTMLButtonElement}
     */
    const resumeBtn = (id) =>
      /** @type {HTMLButtonElement} */ (
        mount.querySelector(`.detail-session__resume[data-attempt-id="${id}"]`)
      );

    // Pre-session-id attempt → button present but disabled.
    expect(resumeBtn('old').disabled).toBe(true);
    // Ancestor spent (kid.resumed_from=anc) → disabled.
    expect(resumeBtn('anc').disabled).toBe(true);
    // Newest eligible leaf → active.
    expect(resumeBtn('kid').disabled).toBe(false);

    // The resume attempt (kid) shows a ↻ badge inside its row.
    expect(
      mount.querySelector(
        '.detail-session[data-attempt-id="kid"] .detail-session__resumed'
      )
    ).not.toBeNull();

    // Clicking the active button fires the resume mutation (and does NOT open
    // the transcript drawer — it is a sibling, not the row button).
    transport.mockClear();
    resumeBtn('kid').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.resume-instructions-dialog button')
    ).click();
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(transport).toHaveBeenCalledWith('worker-attempt-resume', {
      attempt_id: 'kid',
      expected_revision: 1
    });

    panel.destroy();
  });

  test('re-reads the queue revision for each resume send and never retries twice', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    const attempt = {
      attempt_id: 'kid',
      bead_id: 'UI-1',
      status: 'failed',
      session_id: 'sid-kid',
      started_at: 3000
    };
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: { kid: attempt }
      })
    );
    const transport = vi.fn().mockResolvedValue({
      resumed: false,
      conflict: true,
      queue: {
        revision: 7,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: { kid: attempt }
      }
    });
    const panel = createDetailPanel(mount, {
      queueStore,
      transport,
      onClose: vi.fn()
    });
    panel.load('UI-1');
    transport.mockClear();

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-session__resume[data-attempt-id="kid"]')
    ).click();
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.resume-instructions-dialog button')
    ).click();
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));

    expect(
      transport.mock.calls.map(([, payload]) => payload.expected_revision)
    ).toEqual([1, 7]);
    panel.destroy();
  });

  test('session-history asks about a session resume, never a settlement one', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          kid: {
            attempt_id: 'kid',
            bead_id: 'UI-1',
            status: 'failed',
            session_id: 'sid-kid',
            started_at: 3000,
            runner: 'codex',
            model: 'sol'
          }
        }
      })
    );
    const panel = createDetailPanel(mount, {
      queueStore,
      transport: vi.fn(),
      onClose: vi.fn()
    });
    panel.load('UI-1');

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-session__resume[data-attempt-id="kid"]')
    ).click();

    expect(
      document.querySelector('.resume-instructions-dialog h2')?.textContent
    ).toBe('세션 이어하기');
    expect(
      document.querySelector('.resume-instructions-dialog__target')?.textContent
    ).toBe('UI-1 · codex · sol');
    panel.destroy();
  });

  test('session-history preserves instructions through initial, conflict, and continuation sends', async () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    const attempt = {
      attempt_id: 'kid',
      bead_id: 'UI-1',
      status: 'failed',
      session_id: 'sid-kid',
      started_at: 3000
    };
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: { kid: attempt }
      })
    );
    const decision_token = { source_attempt_id: 'kid', digest: 'one' };
    const transport = vi.fn().mockResolvedValue({});
    const panel = createDetailPanel(mount, {
      queueStore,
      transport,
      onClose: vi.fn()
    });
    panel.load('UI-1');
    transport
      .mockReset()
      .mockResolvedValueOnce({
        resumed: false,
        conflict: true,
        queue: {
          revision: 7,
          auto_advance: false,
          queue: [],
          done: [],
          attempts: { kid: attempt }
        }
      })
      .mockResolvedValueOnce({
        resumed: false,
        conflict: false,
        reason: 'runner_mismatch',
        continuation_mismatch: {
          prior_available: true,
          prior: { runner: 'codex', model: 'sol' },
          current: { runner: 'claude', model: 'opus' },
          decision_token
        }
      })
      .mockResolvedValueOnce({ resumed: true, conflict: false });

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-session__resume[data-attempt-id="kid"]')
    ).click();
    /** @type {HTMLButtonElement} */ (
      document.querySelectorAll('.resume-instructions-dialog button')[1]
    ).click();
    const textarea = /** @type {HTMLTextAreaElement} */ (
      document.querySelector('.resume-instructions-dialog textarea')
    );
    textarea.value = '  테스트부터 실행  ';
    textarea.dispatchEvent(new Event('input'));
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.resume-instructions-dialog .op-btn--primary')
    ).click();
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
    /** @type {HTMLButtonElement} */ (
      document.querySelectorAll('.continuation-dialog button')[1]
    ).click();
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(3));

    expect(transport.mock.calls).toEqual([
      [
        'worker-attempt-resume',
        {
          attempt_id: 'kid',
          expected_revision: 1,
          instructions: '테스트부터 실행'
        }
      ],
      [
        'worker-attempt-resume',
        {
          attempt_id: 'kid',
          expected_revision: 7,
          instructions: '테스트부터 실행'
        }
      ],
      [
        'worker-attempt-resume',
        {
          attempt_id: 'kid',
          expected_revision: 7,
          instructions: '테스트부터 실행',
          continuation: 'fresh_current',
          decision_token
        }
      ]
    ]);
    panel.destroy();
  });

  test('session-history keeps ↻ 이어하기 active on a dismissed attempt (UI-qult §4)', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          dismissed: {
            attempt_id: 'dismissed',
            bead_id: 'UI-1',
            status: 'failed',
            session_id: 'sid-dismissed',
            dismissed_at: 5000,
            started_at: 4000
          }
        }
      })
    );
    const panel = createDetailPanel(mount, {
      queueStore,
      onClose: vi.fn()
    });
    panel.load('UI-1');

    const btn = /** @type {HTMLButtonElement} */ (
      mount.querySelector(
        '.detail-session__resume[data-attempt-id="dismissed"]'
      )
    );

    // The server's `scheduler.resume()` never reads `dismissed_at`, so the UI
    // must not be stricter than the API it calls.
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute('title')).toBe(
      '이 세션을 같은 워크트리에서 이어서 진행'
    );

    panel.destroy();
  });

  test('session-history renders the failure cause line with its detail tooltip (UI-qult §4)', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          a1: {
            attempt_id: 'a1',
            bead_id: 'UI-1',
            status: 'failed',
            session_id: 'sid-a1',
            started_at: 1000,
            cause: 'loud_fail_blocker',
            cause_detail: {
              reason: 'merge_guard',
              command: 'git merge --no-ff UI-1'
            }
          }
        }
      })
    );
    const panel = createDetailPanel(mount, { queueStore, onClose: vi.fn() });
    panel.load('UI-1');

    const line = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-session__cause')
    );

    expect(line.textContent?.trim()).toBe('loud_fail_blocker');
    expect(line.getAttribute('title')).toBe(
      'merge_guard · git merge --no-ff UI-1'
    );

    panel.destroy();
  });

  test('session-history tooltips a null cause_detail command as the reason alone', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          a1: {
            attempt_id: 'a1',
            bead_id: 'UI-1',
            status: 'orphaned',
            started_at: 1000,
            cause: 'runner_exit',
            cause_detail: { reason: 'merge_guard', command: null }
          }
        }
      })
    );
    const panel = createDetailPanel(mount, { queueStore, onClose: vi.fn() });
    panel.load('UI-1');

    const line = /** @type {HTMLElement} */ (
      mount.querySelector('.detail-session__cause')
    );

    expect(line.getAttribute('title')).toBe('merge_guard');

    panel.destroy();
  });

  test('session-history renders nothing for an attempt without a cause', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {
          a1: {
            attempt_id: 'a1',
            bead_id: 'UI-1',
            status: 'failed',
            started_at: 1000
          }
        }
      })
    );
    const panel = createDetailPanel(mount, { queueStore, onClose: vi.fn() });
    panel.load('UI-1');

    expect(mount.querySelector('.detail-session__cause')).toBeNull();

    panel.destroy();
  });

  test('renders a read-only notes section when the issue carries notes', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(
      mount,
      { ...baseIssue, notes: 'spec 게이트: REVISE\nfinding 1: §3 누락' },
      vi.fn()
    );

    const notes = mount.querySelector('.detail-overlay__notes');
    expect(notes?.textContent).toContain('finding 1: §3 누락');
    expect(mount.textContent).toContain('노트');

    panel.destroy();
  });

  test('renders no notes section when the issue has none', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const { panel } = seedPanel(mount, baseIssue, vi.fn());

    expect(mount.querySelector('.detail-overlay__notes')).toBe(null);

    panel.destroy();
  });
});

describe('views/detail-panel created/updated rows (UX v3 spec §1)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  test('renders read-only 생성/수정 rows with local YYYY-MM-DD HH:mm values', async () => {
    const { formatTimestampLocal } =
      await import('../../utils/relative-time.js');
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const panel = createDetailPanel(mount, {
      issueStores,
      onClose: vi.fn()
    });

    const created_at = Date.parse('2026-07-01T02:03:00.000Z');
    const updated_at = Date.parse('2026-07-15T11:22:00.000Z');
    issueStores.register('detail:UI-77', {
      type: 'issue-detail',
      params: { id: 'UI-77' }
    });
    issueStores.getStore('detail:UI-77')?.applyPush({
      type: 'snapshot',
      id: 'detail:UI-77',
      revision: 1,
      issues: /** @type {any} */ ([
        {
          id: 'UI-77',
          title: '시각 표시',
          status: 'open',
          created_at,
          updated_at
        }
      ])
    });

    panel.load('UI-77');

    const times = Array.from(mount.querySelectorAll('.detail-kv__v--time')).map(
      (el) => el.textContent?.trim()
    );
    expect(times).toEqual([
      formatTimestampLocal(created_at),
      formatTimestampLocal(updated_at)
    ]);
    expect(times[0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(mount.textContent).toContain('생성');
    expect(mount.textContent).toContain('수정');
  });
});

describe('views/detail-panel dependency edge types', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  /**
   * @param {unknown[]} dependencies
   * @returns {HTMLElement}
   */
  function mountWithDeps(dependencies) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const panel = createDetailPanel(mount, {
      issueStores,
      onClose: vi.fn(),
      onNavigate: vi.fn()
    });

    issueStores.register('detail:UI-1', {
      type: 'issue-detail',
      params: { id: 'UI-1' }
    });
    issueStores.getStore('detail:UI-1')?.applyPush({
      type: 'snapshot',
      id: 'detail:UI-1',
      revision: 1,
      issues: /** @type {any} */ ([{ id: 'UI-1', title: 't', dependencies }])
    });

    panel.load('UI-1');
    return mount;
  }

  /**
   * @param {HTMLElement} mount
   * @returns {string[]}
   */
  function depTexts(mount) {
    return Array.from(mount.querySelectorAll('.detail-dep')).map((el) =>
      String(el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
    );
  }

  test('renders the chain glyph and id for a blocks edge', () => {
    const mount = mountWithDeps([{ id: 'UI-0', dependency_type: 'blocks' }]);

    expect(depTexts(mount)).toEqual(['⛓ UI-0 ✕']);
  });

  test('renders a return icon for a discovered-from edge', () => {
    const mount = mountWithDeps([
      { id: 'UI-0', dependency_type: 'discovered-from' }
    ]);

    expect(depTexts(mount)).toEqual(['↩ UI-0']);
  });

  test('renders the bare type and id for an unknown edge type', () => {
    const mount = mountWithDeps([{ id: 'UI-0', dependency_type: 'mystery' }]);

    expect(depTexts(mount)).toEqual(['mystery UI-0']);
  });

  test('renders the bare id for a plain string edge', () => {
    const mount = mountWithDeps(['UI-0']);

    expect(depTexts(mount)).toEqual(['UI-0']);
  });

  test('renders the 선행 group before the 나머지 group', () => {
    const mount = mountWithDeps([
      { id: 'UI-9', dependency_type: 'parent-child' },
      { id: 'UI-0', dependency_type: 'blocks' }
    ]);

    expect(depTexts(mount)).toEqual(['⛓ UI-0 ✕', '⌸ UI-9']);
  });

  test('reports no dependencies when the edge list is empty', () => {
    const mount = mountWithDeps([]);

    expect(mount.textContent).toContain('의존성 없음');
  });
});

describe('views/detail-panel 선행 대기 참고 줄 (UI-cmx3 §7)', () => {
  const HOUR_MS = 3_600_000;

  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  /**
   * @param {unknown[]} dependencies
   * @param {Record<string, any>} queue
   * @returns {HTMLElement}
   */
  function mountWithQueue(dependencies, queue) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const queueStore = createWorkerQueueStore();
    queueStore.set(
      /** @type {any} */ ({
        revision: 1,
        auto_advance: false,
        queue: [],
        done: [],
        attempts: {},
        admission: {},
        ...queue
      })
    );
    const panel = createDetailPanel(mount, {
      issueStores,
      queueStore,
      onClose: vi.fn(),
      onNavigate: vi.fn()
    });

    issueStores.register('detail:UI-1', {
      type: 'issue-detail',
      params: { id: 'UI-1' }
    });
    issueStores.getStore('detail:UI-1')?.applyPush({
      type: 'snapshot',
      id: 'detail:UI-1',
      revision: 1,
      issues: /** @type {any} */ ([{ id: 'UI-1', title: 't', dependencies }])
    });

    panel.load('UI-1');
    return mount;
  }

  /**
   * @param {HTMLElement} mount
   * @returns {string}
   */
  function refText(mount) {
    return String(
      mount.querySelector('.detail-dep__ref')?.textContent || ''
    ).trim();
  }

  /**
   * @param {number} finished_at
   * @returns {Record<string, any>}
   */
  function waitingAttempt(finished_at) {
    return {
      'UI-1-1': {
        attempt_id: 'UI-1-1',
        bead_id: 'UI-1',
        status: 'waiting',
        cause: 'prerequisite_unmet',
        started_at: finished_at - 1000,
        finished_at,
        cause_detail: { blockers: [{ id: 'UI-0', rig: null, status: 'open' }] }
      }
    };
  }

  test('names the wait start, the release and the time since release', () => {
    const now = Date.now();
    const mount = mountWithQueue(
      [
        {
          id: 'UI-0',
          dependency_type: 'blocks',
          status: 'closed',
          closed_at: now - HOUR_MS
        }
      ],
      {
        attempts: waitingAttempt(now - 3 * HOUR_MS),
        bead_blocked_by: { 'UI-1': [] }
      }
    );

    const text = refText(mount);

    expect(text).toContain('선행 대기 시작');
    expect(text).toContain('해제 ');
    expect(text).toMatch(/해제 후 1시간 0분$/);
  });

  test('omits the release piece when the released edge carries no closed_at', () => {
    const now = Date.now();
    const mount = mountWithQueue(
      [{ id: 'UI-0', dependency_type: 'blocks', status: 'closed' }],
      {
        attempts: waitingAttempt(now - 2 * HOUR_MS),
        bead_blocked_by: { 'UI-1': [] }
      }
    );

    const text = refText(mount);

    expect(text).not.toContain('해제 후');
    expect(text).toMatch(/^선행 대기 시작 .+ · 2시간 0분 경과$/);
  });

  test('omits the release piece while the frozen blocker still blocks', () => {
    const now = Date.now();
    const mount = mountWithQueue(
      [
        {
          id: 'UI-0',
          dependency_type: 'blocks',
          status: 'closed',
          closed_at: now - HOUR_MS
        }
      ],
      {
        attempts: waitingAttempt(now - 2 * HOUR_MS),
        bead_blocked_by: { 'UI-1': ['UI-0'] }
      }
    );

    expect(refText(mount)).toMatch(/^선행 대기 시작 .+ · 2시간 0분 경과$/);
  });

  test('reads the admission record time when no attempt was recorded', () => {
    const now = Date.now();
    const mount = mountWithQueue(
      [{ id: 'UI-0', dependency_type: 'blocks', status: 'open' }],
      {
        admission: {
          'UI-1': {
            reason: 'prerequisite_unmet',
            at: now - 4 * HOUR_MS,
            blockers: [{ id: 'UI-0', rig: null, status: 'open' }]
          }
        },
        bead_blocked_by: { 'UI-1': ['UI-0'] }
      }
    );

    expect(refText(mount)).toMatch(/^선행 대기 시작 .+ · 4시간 0분 경과$/);
  });

  test('draws no line while an implementation attempt is running', () => {
    const now = Date.now();
    const attempts = waitingAttempt(now - 2 * HOUR_MS);
    attempts['UI-1-2'] = {
      attempt_id: 'UI-1-2',
      bead_id: 'UI-1',
      status: 'running',
      started_at: now - 60_000
    };
    const mount = mountWithQueue(
      [
        {
          id: 'UI-0',
          dependency_type: 'blocks',
          status: 'closed',
          closed_at: now - HOUR_MS
        }
      ],
      { attempts, bead_blocked_by: { 'UI-1': [] } }
    );

    expect(mount.querySelector('.detail-dep__ref')).toBeNull();
  });

  test('keeps the line when the only paused attempt was already resumed', () => {
    const now = Date.now();
    const attempts = waitingAttempt(now - 2 * HOUR_MS);
    attempts['UI-1-0'] = {
      attempt_id: 'UI-1-0',
      bead_id: 'UI-1',
      status: 'paused',
      started_at: now - 5 * HOUR_MS
    };
    attempts['UI-1-1'].resumed_from = 'UI-1-0';
    const mount = mountWithQueue(
      [
        {
          id: 'UI-0',
          dependency_type: 'blocks',
          status: 'closed',
          closed_at: now - HOUR_MS
        }
      ],
      { attempts, bead_blocked_by: { 'UI-1': [] } }
    );

    expect(refText(mount)).toMatch(/해제 후 1시간 0분$/);
  });

  test('draws no line without a prerequisite wait record', () => {
    const mount = mountWithQueue(
      [{ id: 'UI-0', dependency_type: 'blocks', status: 'open' }],
      { bead_blocked_by: { 'UI-1': ['UI-0'] } }
    );

    expect(mount.querySelector('.detail-dep__ref')).toBeNull();
  });
});

describe('views/detail-panel comments wiring (UI-ucq6 §변경 3)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  /**
   * Panel over a detail store, with a transport that answers `get-comments`
   * with `comments` and every other type with the issue object.
   *
   * @param {any} issue
   * @param {any[]} comments
   */
  function seedCommentPanel(issue, comments) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const transport = vi.fn((/** @type {string} */ type) =>
      Promise.resolve(type === 'get-comments' ? comments : issue)
    );
    const issueStores = createSubscriptionIssueStores();
    const panel = createDetailPanel(mount, {
      issueStores,
      transport: /** @type {any} */ (transport),
      onClose: vi.fn()
    });
    let revision = 0;
    /** @param {any} next */
    const push = (next) => {
      const key = 'detail:' + next.id;
      if (!issueStores.getStore(key)) {
        issueStores.register(key, {
          type: 'issue-detail',
          params: { id: next.id }
        });
      }
      revision += 1;
      issueStores.getStore(key)?.applyPush({
        type: 'snapshot',
        id: key,
        revision,
        issues: /** @type {any} */ ([next])
      });
    };
    push(issue);
    panel.load(issue.id);
    return { mount, panel, transport, push };
  }

  /** @param {(t: string) => boolean} pred */
  const countCalls = (/** @type {any} */ transport, pred) =>
    transport.mock.calls.filter((/** @type {any[]} */ c) => pred(c[0])).length;

  const commentIssue = {
    id: 'UI-1',
    title: '댓글 이슈',
    status: 'open',
    priority: 2,
    description: '설명',
    comment_count: 1
  };

  const one_comment = [
    {
      id: 'c1',
      author: 'ilsun yun',
      text: '사람 댓글',
      created_at: '2026-08-03T17:20:00Z'
    }
  ];

  test('fetches comments once when an issue is opened', async () => {
    const { transport, mount } = seedCommentPanel(commentIssue, one_comment);

    await Promise.resolve();
    await Promise.resolve();

    expect(transport).toHaveBeenCalledWith('get-comments', { id: 'UI-1' });
    expect(mount.textContent).toContain('사람 댓글');
  });

  test('refetches comments when the snapshot comment_count changes', async () => {
    const { transport, push } = seedCommentPanel(commentIssue, one_comment);
    await Promise.resolve();
    await Promise.resolve();
    const before = countCalls(transport, (t) => t === 'get-comments');

    push({ ...commentIssue, comment_count: 2 });
    await Promise.resolve();
    await Promise.resolve();

    expect(countCalls(transport, (t) => t === 'get-comments')).toBe(before + 1);
  });

  test('does not refetch comments when comment_count is unchanged', async () => {
    const { transport, push } = seedCommentPanel(commentIssue, one_comment);
    await Promise.resolve();
    await Promise.resolve();
    const before = countCalls(transport, (t) => t === 'get-comments');

    push({ ...commentIssue, title: '제목만 바뀜' });
    await Promise.resolve();
    await Promise.resolve();

    expect(countCalls(transport, (t) => t === 'get-comments')).toBe(before);
  });

  test('clears comment state when the panel switches issues', async () => {
    const { panel, mount, push } = seedCommentPanel(commentIssue, one_comment);
    await Promise.resolve();
    await Promise.resolve();
    expect(mount.textContent).toContain('사람 댓글');

    push({ ...commentIssue, id: 'UI-2', comment_count: 0 });
    panel.load('UI-2');

    expect(mount.textContent).not.toContain('사람 댓글');
  });
});

describe('views/detail-panel comment compose (UI-ucq6 §변경 2/3)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  const composeIssue = {
    id: 'UI-1',
    title: '댓글 이슈',
    status: 'open',
    priority: 2,
    description: '설명',
    comment_count: 1
  };

  const existing = [
    {
      id: 'c1',
      author: 'ilsun yun',
      text: '먼저 있던 댓글',
      created_at: '2026-08-03T17:20:00Z'
    }
  ];

  const after_add = [
    ...existing,
    {
      id: 'c2',
      author: 'ilsun yun',
      text: '새로 쓴 댓글',
      created_at: '2026-08-04T09:00:00Z'
    }
  ];

  /**
   * @param {(type: string, payload: unknown) => Promise<unknown>} transport
   */
  function mountComposePanel(transport) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const panel = createDetailPanel(mount, {
      issueStores,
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
      issues: /** @type {any} */ ([composeIssue])
    });
    panel.load('UI-1');
    return { mount, panel };
  }

  test('submitting sends add-comment and swaps in the reply payload', async () => {
    const transport = vi.fn((/** @type {string} */ type) =>
      Promise.resolve(type === 'get-comments' ? existing : after_add)
    );
    const { mount } = mountComposePanel(/** @type {any} */ (transport));
    await Promise.resolve();
    await Promise.resolve();

    const box = /** @type {HTMLTextAreaElement} */ (
      mount.querySelector('.detail-comment-compose__input')
    );
    box.value = '새로 쓴 댓글';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-comment-compose__btn')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith('add-comment', {
      id: 'UI-1',
      text: '새로 쓴 댓글'
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(mount.textContent).toContain('새로 쓴 댓글');
    // The reply payload IS the refresh — no second get-comments.
    expect(
      transport.mock.calls.filter((c) => c[0] === 'get-comments').length
    ).toBe(1);
  });

  test('clears the draft after a successful submission', async () => {
    const transport = vi.fn((/** @type {string} */ type) =>
      Promise.resolve(type === 'get-comments' ? existing : after_add)
    );
    const { mount } = mountComposePanel(/** @type {any} */ (transport));
    await Promise.resolve();
    await Promise.resolve();

    const box = /** @type {HTMLTextAreaElement} */ (
      mount.querySelector('.detail-comment-compose__input')
    );
    box.value = '새로 쓴 댓글';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-comment-compose__btn')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(
      /** @type {HTMLTextAreaElement} */ (
        mount.querySelector('.detail-comment-compose__input')
      ).value
    ).toBe('');
  });

  test('keeps the draft and the old list when the submission fails', async () => {
    const transport = vi.fn((/** @type {string} */ type) =>
      type === 'get-comments' ? Promise.resolve(existing) : Promise.resolve([])
    );
    const { mount } = mountComposePanel(/** @type {any} */ (transport));
    await Promise.resolve();
    await Promise.resolve();

    const box = /** @type {HTMLTextAreaElement} */ (
      mount.querySelector('.detail-comment-compose__input')
    );
    box.value = '실패할 댓글';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-comment-compose__btn')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(
      /** @type {HTMLTextAreaElement} */ (
        mount.querySelector('.detail-comment-compose__input')
      ).value
    ).toBe('실패할 댓글');
    expect(mount.textContent).toContain('먼저 있던 댓글');
  });

  test('shows the load failure line when get-comments rejects', async () => {
    const transport = vi.fn((/** @type {string} */ type) =>
      type === 'get-comments'
        ? Promise.reject(new Error('bd failed'))
        : Promise.resolve(composeIssue)
    );
    const { mount } = mountComposePanel(/** @type {any} */ (transport));

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(mount.querySelector('[data-seam="comments-error"]')).not.toBe(null);
    expect(mount.querySelector('.detail-comment-compose')).not.toBe(null);
  });
});

describe('views/detail-panel shared md viewer (UI-ajkn §4)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  /**
   * @returns {any}
   */
  function fakeViewer() {
    return { open: vi.fn(), close: vi.fn(), destroy: vi.fn() };
  }

  test('mounts its own md-viewer-root when no viewer is injected', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));

    const panel = createDetailPanel(mount, { onClose: vi.fn() });

    expect(document.querySelectorAll('.md-viewer-root').length).toBe(1);
    panel.destroy();
    expect(document.querySelectorAll('.md-viewer-root').length).toBe(0);
  });

  test('mounts no md-viewer-root of its own when one is injected', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));

    createDetailPanel(mount, { onClose: vi.fn(), mdViewer: fakeViewer() });

    expect(document.querySelectorAll('.md-viewer-root').length).toBe(0);
  });

  test('closes the injected viewer on clear', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const md_viewer = fakeViewer();
    const panel = createDetailPanel(mount, {
      onClose: vi.fn(),
      mdViewer: md_viewer
    });

    panel.clear();

    expect(md_viewer.close).toHaveBeenCalledTimes(1);
  });

  test('never destroys the injected viewer', () => {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const md_viewer = fakeViewer();
    const panel = createDetailPanel(mount, {
      onClose: vi.fn(),
      mdViewer: md_viewer
    });

    panel.destroy();

    expect(md_viewer.destroy).not.toHaveBeenCalled();
  });
});

describe('views/detail-panel session_ref rows (UI-4xzk §6.5)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  const VIEW = {
    index: 0,
    provider: 'claude',
    session_id: 'a1b2c3d4-5e6f',
    host: 'mac-studio',
    current: true,
    locality: 'local',
    last_event_at: 1_700_000_000_000,
    resume_command: "claude --resume 'a1b2c3d4-5e6f'"
  };

  /**
   * Panel over a detail store whose transport answers `get-session-refs` from a
   * queue the test controls, so a late reply can be released on demand.
   *
   * @param {any} issue
   * @param {(payload: any) => Promise<any>} onSessionRefs
   * @param {string} [workspace]
   */
  function seedSessionPanel(issue, onSessionRefs, workspace = '/tmp/repo-a') {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    let workspace_path = workspace;
    const transport = vi.fn((/** @type {string} */ type, payload) =>
      type === 'get-session-refs'
        ? onSessionRefs(payload)
        : Promise.resolve(type === 'get-comments' ? [] : issue)
    );
    const issueStores = createSubscriptionIssueStores();
    const panel = createDetailPanel(mount, {
      issueStores,
      transport: /** @type {any} */ (transport),
      getWorkspacePath: () => workspace_path,
      onClose: vi.fn()
    });
    let revision = 0;
    /** @param {any} next */
    const push = (next) => {
      const key = 'detail:' + next.id;
      if (!issueStores.getStore(key)) {
        issueStores.register(key, {
          type: 'issue-detail',
          params: { id: next.id }
        });
      }
      revision += 1;
      issueStores.getStore(key)?.applyPush({
        type: 'snapshot',
        id: key,
        revision,
        issues: /** @type {any} */ ([next])
      });
    };
    push(issue);
    panel.load(issue.id);
    return {
      mount,
      panel,
      transport,
      push,
      setWorkspace: (/** @type {string} */ next) => {
        workspace_path = next;
      }
    };
  }

  /** @param {any} transport */
  const sessionCalls = (transport) =>
    transport.mock.calls.filter(
      (/** @type {any[]} */ c) => c[0] === 'get-session-refs'
    );

  const withKey = {
    id: 'UI-1',
    title: '세션이 잡은 이슈',
    status: 'in_progress',
    priority: 2,
    description: '설명',
    metadata: { session_ref: 'claude:a1b2c3d4-5e6f@mac-studio' }
  };

  test('requests the sessions only for an issue carrying the metadata key', async () => {
    const { transport } = seedSessionPanel({ ...withKey, metadata: {} }, () =>
      Promise.resolve({ bead_id: 'UI-1', sessions: [VIEW] })
    );
    await Promise.resolve();

    expect(sessionCalls(transport)).toHaveLength(0);
  });

  test('draws a session row from the reply', async () => {
    const { mount, transport } = seedSessionPanel(withKey, () =>
      Promise.resolve({ bead_id: 'UI-1', sessions: [VIEW] })
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionCalls(transport)[0][1]).toEqual({ bead_id: 'UI-1' });
    expect(mount.querySelector('.detail-session__id')?.textContent).toBe(
      'claude · a1b2c3d4'
    );
  });

  test('re-requests when the contract value itself changes', async () => {
    const { transport, push } = seedSessionPanel(withKey, () =>
      Promise.resolve({ bead_id: 'UI-1', sessions: [VIEW] })
    );
    await Promise.resolve();
    await Promise.resolve();

    push({
      ...withKey,
      metadata: {
        session_ref: 'claude:a1b2c3d4-5e6f@mac-studio; codex:zz-9@mac-studio'
      }
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionCalls(transport)).toHaveLength(2);
  });

  test('does not re-request while the value is unchanged', async () => {
    const { transport, push } = seedSessionPanel(withKey, () =>
      Promise.resolve({ bead_id: 'UI-1', sessions: [VIEW] })
    );
    await Promise.resolve();
    await Promise.resolve();

    push({ ...withKey, title: '제목만 바뀜' });
    await Promise.resolve();

    expect(sessionCalls(transport)).toHaveLength(1);
  });

  test('drops the previous workspace rows when the same bead id is reopened elsewhere', async () => {
    /** @type {Array<(value: any) => void>} */
    const pending = [];
    const { mount, push, setWorkspace } = seedSessionPanel(
      withKey,
      () => new Promise((resolve) => pending.push(resolve))
    );
    await Promise.resolve();
    pending[0]({ bead_id: 'UI-1', sessions: [VIEW] });
    await Promise.resolve();
    await Promise.resolve();
    expect(mount.querySelector('.detail-session__id')).not.toBeNull();

    setWorkspace('/tmp/repo-b');
    push({ ...withKey, title: '다른 저장소의 같은 id' });
    await Promise.resolve();

    expect(mount.querySelector('.detail-session__id')).toBeNull();
  });

  test('discards a reply that arrives after the request generation moved on', async () => {
    /** @type {Array<(value: any) => void>} */
    const pending = [];
    const { mount, push } = seedSessionPanel(
      withKey,
      () => new Promise((resolve) => pending.push(resolve))
    );
    await Promise.resolve();

    push({
      ...withKey,
      metadata: { session_ref: 'codex:zz-9@mac-studio' }
    });
    await Promise.resolve();
    pending[0]({ bead_id: 'UI-1', sessions: [VIEW] });
    await Promise.resolve();
    await Promise.resolve();

    expect(mount.querySelector('.detail-session__id')).toBeNull();
  });

  test('offers a retry without reporting an empty history when the session read fails', async () => {
    const { mount } = seedSessionPanel(withKey, () =>
      Promise.reject(new Error('bd show failed'))
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(mount.querySelector('.detail-session__id')).toBeNull();
    expect(mount.querySelector('[data-seam="session-history"]')).toBeNull();
    expect(mount.querySelector('.detail-history-read')).not.toBeNull();
  });

  test('draws no rows for an empty sessions reply', async () => {
    const { mount } = seedSessionPanel(withKey, () =>
      Promise.resolve({ bead_id: 'UI-1', sessions: [] })
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(mount.querySelector('.detail-session__id')).toBeNull();
  });
});

describe('views/detail-panel 의존성 절 편집기 (UI-lx45 §4)', () => {
  const WS_A = '/tmp/example/repo-a';
  const WS_B = '/tmp/example/repo-b';

  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const el of Array.from(document.querySelectorAll('.toast'))) {
      el.remove();
    }
  });

  /**
   * @param {string} bead_id
   * @param {Partial<{ root_dir: string, workspace_name: string, title: string, lane: string }>} [patch]
   */
  function candIssue(bead_id, patch = {}) {
    return {
      bead_id,
      root_dir: WS_A,
      workspace_name: 'repo-a',
      title: `title ${bead_id}`,
      lane: 'runnable',
      ...patch
    };
  }

  /**
   * Panel over one seeded detail snapshot with the three dependency options.
   *
   * @param {any} issue
   * @param {any} [opts]
   */
  function depPanel(issue, opts = {}) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const panel = createDetailPanel(mount, {
      issueStores,
      transport: opts.transport,
      getWorkspacePath: opts.getWorkspacePath || (() => WS_A),
      depCandidates: opts.depCandidates,
      onDepChanged: opts.onDepChanged,
      subscribeCandidates: opts.subscribeCandidates,
      onNavigate: opts.onNavigate,
      onClose: vi.fn()
    });
    issueStores.register('detail:' + issue.id, {
      type: 'issue-detail',
      params: { id: issue.id }
    });
    issueStores.getStore('detail:' + issue.id)?.applyPush({
      type: 'snapshot',
      id: 'detail:' + issue.id,
      revision: 1,
      issues: /** @type {any} */ ([issue])
    });
    panel.load(issue.id);
    return { mount, panel, issueStores };
  }

  /**
   * The dependency ops one transport spy saw — the panel also fetches comments,
   * session defaults and accounts through the same seam.
   *
   * @param {any} transport
   * @returns {any[][]}
   */
  function depCalls(transport) {
    return transport.mock.calls.filter((/** @type {any[]} */ call) =>
      String(call[0]).startsWith('dep-')
    );
  }

  /**
   * @param {HTMLElement} mount
   * @returns {string[]}
   */
  function chipTexts(mount) {
    return Array.from(mount.querySelectorAll('.detail-dep')).map((el) =>
      String(el.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
    );
  }

  test('orders the chips 막는 → 막히는 → 나머지 with their glyph', () => {
    const { mount } = depPanel({
      id: 'UI-1',
      title: 't',
      dependencies: [
        { id: 'UI-rel', dependency_type: 'related' },
        { id: 'UI-pred', dependency_type: 'blocks' },
        { id: 'UI-disc', dependency_type: 'discovered-from' }
      ],
      dependents: [{ id: 'UI-succ', dependency_type: 'blocks' }]
    });

    expect(chipTexts(mount)).toEqual([
      '⛓ UI-pred ✕',
      '→ UI-succ',
      '↔ UI-rel',
      '↩ UI-disc'
    ]);
  });

  test('carries the relation word on the tooltip first line', () => {
    const { mount } = depPanel({
      id: 'UI-1',
      title: 't',
      dependencies: [
        {
          id: 'UI-pred',
          dependency_type: 'blocks',
          status: 'open',
          title: 'p'
        },
        { id: 'UI-rel', dependency_type: 'related' }
      ],
      dependents: [{ id: 'UI-succ', dependency_type: 'blocks' }]
    });

    expect(
      Array.from(mount.querySelectorAll('.detail-dep__link')).map((el) =>
        String(el.getAttribute('title') || '').split('\n')
      )
    ).toEqual([['막는', 'open · p'], ['막히는'], ['관련']]);
  });

  test('marks each chip kind with its own modifier class', () => {
    const { mount } = depPanel({
      id: 'UI-1',
      title: 't',
      dependencies: [
        { id: 'UI-pred', dependency_type: 'blocks' },
        { id: 'UI-par', dependency_type: 'parent-child' }
      ],
      dependents: [{ id: 'UI-succ', dependency_type: 'blocks' }]
    });

    expect(
      Array.from(mount.querySelectorAll('.detail-dep')).map((el) =>
        el.className.includes('detail-dep--pred')
          ? 'pred'
          : el.className.includes('detail-dep--succ')
            ? 'succ'
            : 'other'
      )
    ).toEqual(['pred', 'succ', 'other']);
  });

  test('renders the unlink button only on a 막는 chip', () => {
    const { mount } = depPanel({
      id: 'UI-1',
      title: 't',
      dependencies: [{ id: 'UI-pred', dependency_type: 'blocks' }],
      dependents: [{ id: 'UI-succ', dependency_type: 'blocks' }]
    });

    expect(
      Array.from(mount.querySelectorAll('.detail-dep__unlink')).map((el) =>
        el.getAttribute('data-dep-b')
      )
    ).toEqual(['UI-pred']);
  });

  test('drops a reverse non-blocks dependent from the chips', () => {
    const { mount } = depPanel({
      id: 'UI-1',
      title: 't',
      dependencies: [],
      dependents: [{ id: 'UI-rel', dependency_type: 'related' }]
    });

    expect(mount.textContent).toContain('의존성 없음');
  });

  test('keeps rendering the 막는 chips when the payload has no dependents', () => {
    const { mount } = depPanel({
      id: 'UI-1',
      title: 't',
      dependencies: [{ id: 'UI-0', dependency_type: 'blocks' }]
    });

    expect(chipTexts(mount)).toEqual(['⛓ UI-0 ✕']);
  });

  test('sends dep-remove with the current issue as a after a confirm', async () => {
    const transport = vi.fn(async () => ({ id: 'UI-1', title: 't' }));
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true)
    );
    const { mount } = depPanel(
      {
        id: 'UI-1',
        title: 't',
        dependencies: [{ id: 'UI-0', dependency_type: 'blocks' }]
      },
      { transport }
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep__unlink')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();

    expect(globalThis.confirm).toHaveBeenCalledWith(
      'UI-0가 UI-1를 막는 연결을 끊을까요?'
    );
    expect(transport).toHaveBeenCalledWith('dep-remove', {
      a: 'UI-1',
      b: 'UI-0',
      view_id: 'UI-1',
      root_dir: WS_A
    });
  });

  test('sends nothing when the unlink confirm is declined', async () => {
    const transport = vi.fn(async () => ({ id: 'UI-1', title: 't' }));
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false)
    );
    const { mount } = depPanel(
      {
        id: 'UI-1',
        title: 't',
        dependencies: [{ id: 'UI-0', dependency_type: 'blocks' }]
      },
      { transport }
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep__unlink')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();

    expect(depCalls(transport)).toEqual([]);
  });

  test('navigates to a chip with the root_dir the candidate model knows', () => {
    const onNavigate = vi.fn();
    const { mount } = depPanel(
      {
        id: 'UI-1',
        title: 't',
        dependencies: [{ id: 'UI-0', dependency_type: 'blocks' }]
      },
      {
        onNavigate,
        depCandidates: () => ({
          issues: [
            candIssue('UI-0', { root_dir: WS_B, workspace_name: 'repo-b' })
          ],
          blocked_by_map: new Map()
        })
      }
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep__link')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(onNavigate).toHaveBeenCalledWith('UI-0', WS_B);
  });

  test('navigates without a root_dir when the candidate model has no such id', () => {
    const onNavigate = vi.fn();
    const { mount } = depPanel(
      {
        id: 'UI-1',
        title: 't',
        dependencies: [{ id: 'UI-0', dependency_type: 'blocks' }]
      },
      {
        onNavigate,
        depCandidates: () => ({ issues: [], blocked_by_map: new Map() })
      }
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep__link')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(onNavigate).toHaveBeenCalledWith('UI-0');
  });

  test('reports the candidate list is unavailable when the model is null', () => {
    const { mount } = depPanel(
      { id: 'UI-1', title: 't', dependencies: [] },
      { depCandidates: () => null }
    );

    expect(mount.textContent).toContain('후보를 불러올 수 없음');
    expect(mount.querySelector('.detail-dep-add__input')).toBeNull();
  });

  test('opens the candidate list on input focus', () => {
    const { mount } = depPanel(
      { id: 'UI-1', title: 't', dependencies: [] },
      {
        depCandidates: () => ({
          issues: [candIssue('UI-2'), candIssue('UI-3')],
          blocked_by_map: new Map()
        })
      }
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__input')
    ).dispatchEvent(new FocusEvent('focus', { bubbles: true }));

    expect(
      Array.from(mount.querySelectorAll('.detail-dep-add__cand')).map((el) =>
        el.getAttribute('data-dep-cand')
      )
    ).toEqual(['UI-2', 'UI-3']);
  });

  test('narrows the candidate list by the typed query', () => {
    const { mount } = depPanel(
      { id: 'UI-1', title: 't', dependencies: [] },
      {
        depCandidates: () => ({
          issues: [candIssue('UI-2'), candIssue('UI-33')],
          blocked_by_map: new Map()
        })
      }
    );

    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );
    input.value = '33';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    expect(
      Array.from(mount.querySelectorAll('.detail-dep-add__cand')).map((el) =>
        el.getAttribute('data-dep-cand')
      )
    ).toEqual(['UI-33']);
  });

  test('disables a candidate that would close a cycle and names the reason', () => {
    const { mount } = depPanel(
      { id: 'UI-1', title: 't', dependencies: [] },
      {
        depCandidates: () => ({
          issues: [candIssue('UI-2')],
          blocked_by_map: new Map([['UI-2', ['UI-1']]])
        })
      }
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__input')
    ).dispatchEvent(new FocusEvent('focus', { bubbles: true }));

    const cand = /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-dep-add__cand')
    );
    expect([cand.disabled, cand.getAttribute('title')]).toEqual([
      true,
      '사이클'
    ]);
  });

  test('reports an empty candidate list', () => {
    const { mount } = depPanel(
      { id: 'UI-1', title: 't', dependencies: [] },
      {
        depCandidates: () => ({ issues: [], blocked_by_map: new Map() })
      }
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__input')
    ).dispatchEvent(new FocusEvent('focus', { bubbles: true }));

    expect(mount.textContent).toContain('후보 없음');
  });

  /**
   * @param {any} opts
   */
  function addPanel(opts) {
    return depPanel(
      { id: 'UI-1', title: 't', dependencies: [] },
      {
        depCandidates: () => ({
          issues: [candIssue('UI-2')],
          blocked_by_map: new Map()
        }),
        ...opts
      }
    );
  }

  test('sends dep-add for a clicked candidate and clears the input', async () => {
    const transport = vi.fn(async () => ({ id: 'UI-1', title: 't' }));
    const onDepChanged = vi.fn();
    const { mount } = addPanel({ transport, onDepChanged });
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );
    input.value = 'UI-2';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__cand')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(transport).toHaveBeenCalledWith('dep-add', {
      a: 'UI-1',
      b: 'UI-2',
      view_id: 'UI-1',
      root_dir: WS_A
    });
    expect(onDepChanged).toHaveBeenCalledWith({
      type: 'dep-add',
      a: 'UI-1',
      b: 'UI-2'
    });
    expect(
      /** @type {HTMLInputElement} */ (
        mount.querySelector('.detail-dep-add__input')
      ).value
    ).toBe('');
  });

  test('adds the only matching candidate on Enter', async () => {
    const transport = vi.fn(async () => ({ id: 'UI-1', title: 't' }));
    const { mount } = addPanel({ transport });
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );
    input.value = 'UI-2';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__input')
    ).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    );
    await Promise.resolve();

    expect(transport).toHaveBeenCalledWith('dep-add', {
      a: 'UI-1',
      b: 'UI-2',
      view_id: 'UI-1',
      root_dir: WS_A
    });
  });

  test('ignores Enter while more than one candidate matches', async () => {
    const transport = vi.fn(async () => ({ id: 'UI-1', title: 't' }));
    const { mount } = depPanel(
      { id: 'UI-1', title: 't', dependencies: [] },
      {
        transport,
        depCandidates: () => ({
          issues: [candIssue('UI-2'), candIssue('UI-3')],
          blocked_by_map: new Map()
        })
      }
    );

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__input')
    ).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    );
    await Promise.resolve();

    expect(depCalls(transport)).toEqual([]);
  });

  test('renders a direct add row for an id outside the candidate list', () => {
    const { mount } = addPanel({});
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );

    input.value = 'dotfiles-98gr';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    const direct = /** @type {HTMLElement} */ (
      mount.querySelector('[data-dep-direct]')
    );
    expect([
      direct.getAttribute('data-dep-cand'),
      String(direct.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
    ]).toEqual(['dotfiles-98gr', 'dotfiles-98gr 직접 추가']);
  });

  test('puts the direct add row after the matching candidates', () => {
    const { mount } = depPanel(
      { id: 'UI-1', title: 't', dependencies: [] },
      {
        depCandidates: () => ({
          issues: [candIssue('UI-9', { title: 'waits on dotfiles-98gr' })],
          blocked_by_map: new Map()
        })
      }
    );
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );

    input.value = 'dotfiles-98gr';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    expect(
      Array.from(mount.querySelectorAll('.detail-dep-add__cand')).map((el) =>
        el.getAttribute('data-dep-cand')
      )
    ).toEqual(['UI-9', 'dotfiles-98gr']);
  });

  test('omits the direct add row when a candidate has that exact id', () => {
    const { mount } = addPanel({});
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );

    input.value = 'UI-2';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    expect(mount.querySelector('[data-dep-direct]')).toBeNull();
  });

  test('omits the direct add row when the query is not id shaped', () => {
    const { mount } = addPanel({});
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );

    input.value = 'dotfiles';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    expect([
      mount.querySelector('[data-dep-direct]'),
      mount.textContent?.includes('후보 없음')
    ]).toEqual([null, true]);
  });

  test('omits the direct add row for this issue and its blockers', () => {
    const { mount } = depPanel(
      {
        id: 'UI-1',
        title: 't',
        dependencies: [{ id: 'dotfiles-98gr', dependency_type: 'blocks' }]
      },
      {
        depCandidates: () => ({ issues: [], blocked_by_map: new Map() })
      }
    );
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );

    input.value = 'dotfiles-98gr';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const blocker_row = mount.querySelector('[data-dep-direct]');
    input.value = 'UI-1';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    expect([blocker_row, mount.querySelector('[data-dep-direct]')]).toEqual([
      null,
      null
    ]);
  });

  test('sends dep-add for a clicked direct add row', async () => {
    const transport = vi.fn(async () => ({ id: 'UI-1', title: 't' }));
    const { mount } = addPanel({ transport });
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );
    input.value = 'dotfiles-98gr';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    /** @type {HTMLElement} */ (
      mount.querySelector('[data-dep-direct]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(transport).toHaveBeenCalledWith('dep-add', {
      a: 'UI-1',
      b: 'dotfiles-98gr',
      view_id: 'UI-1',
      root_dir: WS_A
    });
  });

  test('adds the typed id on Enter when no candidate matches', async () => {
    const transport = vi.fn(async () => ({ id: 'UI-1', title: 't' }));
    const { mount } = addPanel({ transport });
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );
    input.value = 'dotfiles-98gr';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    );
    await Promise.resolve();

    expect(transport).toHaveBeenCalledWith('dep-add', {
      a: 'UI-1',
      b: 'dotfiles-98gr',
      view_id: 'UI-1',
      root_dir: WS_A
    });
  });

  test('prefers the only matching candidate over the direct add row on Enter', async () => {
    const transport = vi.fn(async () => ({ id: 'UI-1', title: 't' }));
    const { mount } = depPanel(
      { id: 'UI-1', title: 't', dependencies: [] },
      {
        transport,
        depCandidates: () => ({
          issues: [candIssue('UI-9', { title: 'waits on dotfiles-98gr' })],
          blocked_by_map: new Map()
        })
      }
    );
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );
    input.value = 'dotfiles-98gr';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    );
    await Promise.resolve();

    expect(depCalls(transport)).toEqual([
      ['dep-add', { a: 'UI-1', b: 'UI-9', view_id: 'UI-1', root_dir: WS_A }]
    ]);
  });

  test('clears the query and closes the list on Escape', () => {
    const { mount } = addPanel({});
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );
    input.value = 'UI-2';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__input')
    ).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );

    expect(mount.querySelector('.detail-dep-add__list')).toBeNull();
    expect(
      /** @type {HTMLInputElement} */ (
        mount.querySelector('.detail-dep-add__input')
      ).value
    ).toBe('');
  });

  test('calls onDepChanged once when the write lands but the readback fails', async () => {
    const transport = vi.fn(async (/** @type {string} */ type) => {
      if (type !== 'dep-add') {
        return [];
      }
      const err = /** @type {any} */ (new Error('readback'));
      err.code = 'bd_readback_failed';
      throw err;
    });
    const onDepChanged = vi.fn();
    const { mount } = addPanel({ transport, onDepChanged });

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__input')
    ).dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__cand')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(depCalls(transport)).toHaveLength(1);
    expect(onDepChanged).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.toast')?.textContent).toBe(
      '저장됐으나 확인 실패 — 곧 갱신됩니다'
    );
  });

  test('leaves onDepChanged uncalled when the write itself fails', async () => {
    const transport = vi.fn(async (/** @type {string} */ type) => {
      if (type !== 'dep-add') {
        return [];
      }
      const err = /** @type {any} */ (new Error('nope'));
      err.code = 'bd_error';
      throw err;
    });
    const onDepChanged = vi.fn();
    const { mount } = addPanel({ transport, onDepChanged });

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__input')
    ).dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__cand')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(onDepChanged).not.toHaveBeenCalled();
    expect(document.querySelector('.toast')?.textContent).toBe(
      '의존 추가 실패 — nope'
    );
  });

  test('shows the bd rejection reason for a direct add row', async () => {
    const transport = vi.fn(async (/** @type {string} */ type) => {
      if (type !== 'dep-add') {
        return [];
      }
      const err = /** @type {any} */ (
        new Error('issue not found: dotfiles-98gr')
      );
      err.code = 'bd_error';
      throw err;
    });
    const { mount } = addPanel({ transport });
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );
    input.value = 'dotfiles-98gr';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    /** @type {HTMLElement} */ (
      mount.querySelector('[data-dep-direct]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelector('.toast')?.textContent).toBe(
      '의존 추가 실패 — issue not found: dotfiles-98gr'
    );
  });

  test('sends no op and warns when the workspace path is unknown', async () => {
    const transport = vi.fn(async () => ({ id: 'UI-1', title: 't' }));
    const { mount } = addPanel({ transport, getWorkspacePath: () => '' });

    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__input')
    ).dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    /** @type {HTMLElement} */ (
      mount.querySelector('.detail-dep-add__cand')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();

    expect(depCalls(transport)).toEqual([]);
    expect(document.querySelector('.toast')?.textContent).toBe(
      '레포를 알 수 없어 의존을 바꿀 수 없습니다'
    );
  });

  test('subscribes the candidate store on load and releases it on clear', () => {
    const unsubscribe = vi.fn();
    const subscribeCandidates = vi.fn(() => unsubscribe);
    const { panel } = addPanel({ subscribeCandidates });

    expect(subscribeCandidates).toHaveBeenCalledTimes(1);

    panel.clear();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  test('resets the query when another issue is loaded', () => {
    const { mount, panel, issueStores } = addPanel({});
    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector('.detail-dep-add__input')
    );
    input.value = 'UI-2';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    issueStores.register('detail:UI-9', {
      type: 'issue-detail',
      params: { id: 'UI-9' }
    });
    issueStores.getStore('detail:UI-9')?.applyPush({
      type: 'snapshot',
      id: 'detail:UI-9',
      revision: 1,
      issues: /** @type {any} */ ([
        { id: 'UI-9', title: 'other', dependencies: [] }
      ])
    });
    panel.load('UI-9');

    expect(
      /** @type {HTMLInputElement} */ (
        mount.querySelector('.detail-dep-add__input')
      ).value
    ).toBe('');
    expect(mount.querySelector('.detail-dep-add__list')).toBeNull();
  });
});

describe('views/detail-panel 헤더 복잡 chip (UI-8x90 §5.1, UI-7nhi §4)', () => {
  const COMPLEX_META = { complex_reason: 'hard_diagnosis' };

  /** The two mutations the removed 즉시 적용 path used to send. */
  const EXEC_MUTATIONS = ['update-exec-settings', 'update-impl-target'];

  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  /**
   * @param {Record<string, unknown>} metadata
   */
  function recPanel(metadata) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const transport = vi.fn(async (/** @type {string} */ type) =>
      type === 'get-session-defaults' ? { values: {}, warnings: [] } : []
    );
    const panel = createDetailPanel(mount, {
      issueStores,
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
      issues: /** @type {any} */ ([
        { id: 'UI-1', title: 't', labels: ['complex'], metadata }
      ])
    });
    panel.load('UI-1');
    return { mount, panel, transport };
  }

  /** @param {HTMLElement} mount */
  function complexChip(mount) {
    return /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-summary__chip--complex')
    );
  }

  test('writes no metadata when the chip is clicked', async () => {
    const { mount, panel, transport } = recPanel(COMPLEX_META);

    complexChip(mount).click();
    await Promise.resolve();
    await Promise.resolve();

    expect(
      transport.mock.calls
        .map((call) => String(call[0]))
        .filter((type) => EXEC_MUTATIONS.includes(type))
    ).toEqual([]);
    panel.destroy();
  });

  test('opens the 사유 팝업 on the chip click', () => {
    const { mount, panel } = recPanel(COMPLEX_META);

    complexChip(mount).click();

    expect(mount.querySelector('.chip-popover')?.textContent).toContain(
      '복잡한 작업으로 판정됨'
    );
    panel.destroy();
  });

  test('closes the 사유 팝업 on a second click of the same chip', () => {
    const { mount, panel } = recPanel(COMPLEX_META);

    complexChip(mount).click();
    complexChip(mount).click();

    expect(mount.querySelector('.chip-popover')).toBe(null);
    panel.destroy();
  });
});

describe('views/detail-panel [↴ 대기로] (UI-6g3t §6)', () => {
  /** A format-valid spec review receipt (`<reviewer>@<40-hex>`). */
  const RECEIPT = 'codex@' + 'a'.repeat(40);

  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const el of Array.from(document.querySelectorAll('.toast'))) {
      el.remove();
    }
  });

  /**
   * @param {Partial<any>} [over]
   * @returns {any}
   */
  function queueOf(over = {}) {
    return {
      revision: 7,
      auto_advance: false,
      auto_merge: false,
      slots: 2,
      queue: [],
      serial_lanes: [],
      serial_lane_count: 0,
      pr_wait: [],
      done: [],
      attempts: {},
      ...over
    };
  }

  /**
   * @param {Partial<any>} [issue_patch]
   * @param {any} [queue] - null이면 큐 스냅샷 없는 화면.
   * @param {any} [transport]
   */
  function placePanel(issue_patch = {}, queue = queueOf(), transport = null) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const queueStore = createWorkerQueueStore();
    if (queue) {
      queueStore.set(queue);
    }
    const panel = createDetailPanel(mount, {
      issueStores,
      queueStore: queue ? queueStore : undefined,
      transport: transport || undefined,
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
      issues: /** @type {any} */ ([
        {
          id: 'UI-1',
          title: '인증 모듈',
          status: 'open',
          description: '설명 본문',
          labels: [],
          spec_id: 'docs/specs/x.md',
          // route는 자격 식의 첫 조건이다 (UI-ff10 §4.1): 미핀 행은 발행된 스펙이
          // 있어도 서버 admission이 invalid_route로 거부하므로 배치 불가다.
          metadata: { route: 'spec_backed', spec_review: RECEIPT },
          ...issue_patch
        }
      ])
    });
    panel.load('UI-1');
    return { mount, panel, queueStore };
  }

  /**
   * @param {HTMLElement} mount
   * @returns {HTMLButtonElement|null}
   */
  function placeButton(mount) {
    return mount.querySelector('.detail-overlay__place');
  }

  test('draws no button without a queue snapshot', () => {
    const { mount, panel } = placePanel({}, null);

    expect(placeButton(mount)).toBeNull();
    panel.destroy();
  });

  test('draws no button for a closed bead', () => {
    const { mount, panel } = placePanel({ status: 'closed' });

    expect(placeButton(mount)).toBeNull();
    panel.destroy();
  });

  test('enables the button for a placeable bead', () => {
    const { mount, panel } = placePanel();

    const button = placeButton(mount);

    expect(button?.disabled).toBe(false);
    expect(button?.getAttribute('title')).toBe('대기 큐 맨 뒤에 추가');
    panel.destroy();
  });

  test('enables the button for a worker-ineligible bead with the session lane sentence', () => {
    const { mount, panel } = placePanel({ labels: ['worker-ineligible'] });

    const button = placeButton(mount);

    expect(button?.disabled).toBe(false);
    expect(button?.getAttribute('title')).toBe(
      '대기 큐 맨 뒤에 추가 — 세션 레인으로 실행된다'
    );
    panel.destroy();
  });

  test('disables the button for a bead already waiting in the parallel lane', () => {
    const { mount, panel } = placePanel(
      {},
      queueOf({ queue: [{ bead_id: 'OTHER' }, { bead_id: 'UI-1' }] })
    );

    const button = placeButton(mount);

    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('title')).toBe('이미 대기 중 · 병렬 #2');
    panel.destroy();
  });

  test('sends worker-queue-place with no lane when only the parallel lane exists', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      queue: queueOf({ revision: 8, queue: [{ bead_id: 'UI-1' }] })
    });
    const { mount, panel } = placePanel({}, queueOf(), transport);

    placeButton(mount)?.dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(transport).toHaveBeenCalledWith('worker-queue-place', {
      bead_id: 'UI-1',
      expected_revision: 7
    });
    panel.destroy();
  });

  test('opens the lane menu and sends the picked serial lane', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      queue: queueOf({
        revision: 8,
        serial_lane_count: 2,
        serial_lanes: [
          { id: 's1', entries: [] },
          { id: 's2', entries: [{ bead_id: 'UI-1' }] }
        ]
      })
    });
    const queue = queueOf({
      serial_lane_count: 2,
      serial_lanes: [
        { id: 's1', entries: [] },
        { id: 's2', entries: [] }
      ]
    });
    const { mount, panel } = placePanel({}, queue, transport);

    placeButton(mount)?.dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
    const lane = /** @type {HTMLElement} */ (
      mount.querySelector(
        '.detail-overlay__place-menu .worker-card__place-lane[data-lane="s2"]'
      )
    );
    lane.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(transport).toHaveBeenCalledWith('worker-queue-place', {
      bead_id: 'UI-1',
      lane: 's2',
      expected_revision: 7
    });
    expect(document.querySelector('.toast')?.textContent).toBe(
      '직렬 2 대기 #1에 추가'
    );
    expect(mount.querySelector('.detail-overlay__place-menu')).toBeNull();
    panel.destroy();
  });

  test('raises a toast when the server refuses admission', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: false,
      conflict: false,
      admission_reason: 'spec_missing',
      queue: queueOf()
    });
    const { mount, panel } = placePanel({}, queueOf(), transport);

    placeButton(mount)?.dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelector('.toast')?.textContent).toBe(
      '대기 적재 거부: spec_missing'
    );
    panel.destroy();
  });

  test('retries a conflict exactly once with the adopted revision', async () => {
    const replies = [
      { applied: false, conflict: true, queue: queueOf({ revision: 9 }) },
      {
        applied: true,
        conflict: false,
        queue: queueOf({ revision: 10, queue: [{ bead_id: 'UI-1' }] })
      }
    ];
    const transport = vi.fn(async (/** @type {string} */ type) =>
      type === 'worker-queue-place' ? replies.shift() : {}
    );
    const { mount, panel } = placePanel({}, queueOf(), transport);

    placeButton(mount)?.dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
    for (let i = 0; i < 8; i++) {
      await Promise.resolve();
    }

    expect(
      transport.mock.calls
        .filter((call) => call[0] === 'worker-queue-place')
        .map((call) => /** @type {any} */ (call)[1].expected_revision)
    ).toEqual([7, 9]);
    expect(document.querySelector('.toast')?.textContent).toBe(
      '병렬 대기 #1에 추가'
    );
    panel.destroy();
  });
});

describe('views/detail-panel plan 묶음 칩과 일괄 배치 (UI-ruwu §2·§3)', () => {
  const PLAN_PATH = 'docs/superpowers/plans/2026-09-29-plan-landing.md';
  const PLAN_GROUP = {
    plan_path: PLAN_PATH,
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
      },
      { id: 'UI-p3', anchor: 'Phase 4', status: 'open', blocked_by: ['UI-p2'] }
    ]
  };

  beforeEach(() => {
    document.body.innerHTML = '<div id="m"></div>';
  });

  afterEach(() => {
    for (const el of Array.from(document.querySelectorAll('.toast'))) {
      el.remove();
    }
  });

  /**
   * @param {Partial<any>} [over]
   * @returns {any}
   */
  function queueOf(over = {}) {
    return {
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
      attempts: {},
      ...over
    };
  }

  /**
   * @param {{ plan_group?: any, queue?: any, transport?: any, onNavigate?: any }} [over]
   */
  function planPanel(over = {}) {
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const queueStore = createWorkerQueueStore();
    const queue = 'queue' in over ? over.queue : queueOf();
    if (queue) {
      queueStore.set(queue);
    }
    const panel = createDetailPanel(mount, {
      issueStores,
      queueStore: queue ? queueStore : undefined,
      transport: over.transport || vi.fn().mockResolvedValue({}),
      onNavigate: over.onNavigate,
      getWorkspacePath: () => '/repo/plan',
      onClose: vi.fn()
    });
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
          labels: [],
          metadata: { route: 'spec_backed' },
          ...('plan_group' in over
            ? over.plan_group
              ? { plan_group: over.plan_group }
              : {}
            : { plan_group: PLAN_GROUP })
        }
      ])
    });
    panel.load('UI-p2');
    return { mount, panel, queueStore };
  }

  /** @param {HTMLElement} mount */
  function chip(mount) {
    return /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-summary [data-chip-key="plan"]')
    );
  }

  /** @param {HTMLElement} mount */
  function clickPlace(mount) {
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.chip-popover [data-action="plan-place"]')
    ).click();
  }

  test('draws the chip text in the header after the route chip', () => {
    const { mount, panel } = planPanel();

    const chips = Array.from(
      mount.querySelectorAll('.detail-summary__chips > *'),
      (node) => node.textContent?.trim()
    );

    expect(chips.slice(0, 3)).toEqual([
      'open',
      'spec_backed',
      'plan plan-landing 2/3'
    ]);
    panel.destroy();
  });

  test('draws no chip without a plan group', () => {
    const { mount, panel } = planPanel({ plan_group: null });

    expect(chip(mount)).toBeNull();
    panel.destroy();
  });

  test('opens the popup with the members in order and the current one emphasized', () => {
    const { mount, panel } = planPanel();

    chip(mount).click();

    const popup = /** @type {HTMLElement} */ (
      mount.querySelector('.chip-popover')
    );
    expect(popup.querySelector('.chip-popover__title')?.textContent).toBe(
      'plan plan-landing'
    );
    expect(
      Array.from(popup.querySelectorAll('li .worker-dep__open'), (node) =>
        node.textContent?.trim()
      )
    ).toEqual(['UI-p1', 'UI-p2', 'UI-p3']);
    expect(
      popup.querySelector('li.chip-popover__line--current .worker-dep__open')
        ?.textContent
    ).toContain('UI-p2');
    panel.destroy();
  });

  test('closes the popup on a second click of the same chip', () => {
    const { mount, panel } = planPanel();

    chip(mount).click();
    chip(mount).click();

    expect(mount.querySelector('.chip-popover')).toBeNull();
    panel.destroy();
  });

  test('opens a member issue from the popup', () => {
    const onNavigate = vi.fn();
    const { mount, panel } = planPanel({ onNavigate });
    chip(mount).click();

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.chip-popover [data-dep-id="UI-p3"]')
    ).click();

    expect(onNavigate).toHaveBeenCalledWith('UI-p3', '/repo/plan');
    panel.destroy();
  });

  test('sends the placement with repository, plan, default lane and revision', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      placed: ['UI-p2', 'UI-p3'],
      skipped: []
    });
    const { mount, panel } = planPanel({ transport });
    chip(mount).click();

    clickPlace(mount);
    await Promise.resolve();
    await Promise.resolve();

    expect(transport).toHaveBeenCalledWith('worker-queue-place-plan', {
      root_dir: '/repo/plan',
      plan_path: PLAN_PATH,
      lane: 's2',
      expected_revision: 7
    });
    panel.destroy();
  });

  test('sends the lane the user picked', async () => {
    const transport = vi.fn().mockResolvedValue({ applied: true, placed: [] });
    const { mount, panel } = planPanel({ transport });
    chip(mount).click();
    /** @type {HTMLSelectElement} */ (
      mount.querySelector('.chip-popover [data-plan-lane]')
    ).value = 's1';

    clickPlace(mount);
    await Promise.resolve();
    await Promise.resolve();

    expect(
      transport.mock.calls.find(
        (call) => call[0] === 'worker-queue-place-plan'
      )?.[1].lane
    ).toBe('s1');
    panel.destroy();
  });

  test('omits the exit line without a queue snapshot', () => {
    const { mount, panel } = planPanel({ queue: null });

    chip(mount).click();

    expect(mount.querySelector('.chip-popover')).not.toBeNull();
    expect(mount.querySelector('.chip-popover__exit')).toBeNull();
    panel.destroy();
  });

  test('omits the exit line when no serial lane is configured', () => {
    const { mount, panel } = planPanel({
      queue: queueOf({ serial_lane_count: 0, serial_lanes: [] })
    });

    chip(mount).click();

    expect(mount.querySelector('.chip-popover__exit')).toBeNull();
    panel.destroy();
  });

  test('toasts the skipped issues of the reply', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      placed: ['UI-p2'],
      skipped: [{ id: 'UI-p1', reason: 'worker-ineligible' }]
    });
    const { mount, panel } = planPanel({ transport });
    chip(mount).click();

    clickPlace(mount);
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelector('.toast')?.textContent).toBe(
      'plan 배치: 1개 추가 · 건너뜀 UI-p1(worker-ineligible)'
    );
    panel.destroy();
  });

  test('marks a blocker the placement skipped as 세션 필요', async () => {
    const transport = vi.fn().mockResolvedValue({
      applied: true,
      conflict: false,
      placed: ['UI-p2'],
      skipped: [{ id: 'UI-p1', reason: 'worker-ineligible' }]
    });
    const { mount, panel } = planPanel({ transport });
    chip(mount).click();

    clickPlace(mount);
    await Promise.resolve();
    await Promise.resolve();

    expect(
      mount
        .querySelector('.chip-popover .chip-popover__member-blocker')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    ).toBe('⛓ UI-p1 · 세션 필요');
    panel.destroy();
  });
});

describe('external wait sub-job table (UI-q15q §3.6)', () => {
  /**
   * @param {Record<string, any>} patch
   * @returns {any}
   */
  function spawnedRow(patch) {
    return {
      job_id: '201',
      name: '',
      rule: '',
      state: 'COMPLETED',
      submitted_at: '2026-09-21T09:10:00',
      started_at: '2026-09-21T09:11:00',
      ended_at: '2026-09-21T09:30:00',
      elapsed_seconds: 1140,
      time_limit_seconds: 3600,
      unlimited: false,
      cpus: 4,
      memory: '16G',
      exit_code: 0,
      ...patch
    };
  }

  /**
   * @param {Record<string, any>} job_patch
   */
  function renderSpawnedDetail(job_patch) {
    document.body.innerHTML = '<div id="m"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
    const issueStores = createSubscriptionIssueStores();
    const record = externalWait();
    record.jobs[0] = { ...record.jobs[0], ...job_patch };
    const panel = createDetailPanel(mount, {
      issueStores,
      onClose: vi.fn(),
      getWorkspacePath: () => '/repo',
      pipelineStore: {
        get: () => [{ root_dir: '/repo', external_waits: [record] }]
      }
    });
    issueStores.register('detail:A-1', {
      type: 'issue-detail',
      params: { id: 'A-1' }
    });
    issueStores.getStore('detail:A-1')?.applyPush({
      type: 'snapshot',
      id: 'detail:A-1',
      revision: 1,
      issues: /** @type {any} */ ([
        { id: 'A-1', title: '분석', status: 'open', issue_type: 'task' }
      ])
    });
    panel.load('A-1');
    return { mount, panel };
  }

  /**
   * @param {HTMLElement} mount
   * @returns {string[]}
   */
  function firstCells(mount) {
    return Array.from(
      mount.querySelectorAll('.detail-external-wait__jobs tbody tr')
    ).map((row) =>
      (row.querySelector('td')?.textContent || '').replace(/\s+/g, ' ').trim()
    );
  }

  const SPAWNED = {
    total: 4,
    counts: { running: 1, pending: 1, completed: 2, failed: 0, unknown: 0 },
    rows: [
      spawnedRow({ job_id: '201' }),
      spawnedRow({
        job_id: '202',
        rule: 'rule_sort',
        state: 'PENDING',
        started_at: null,
        ended_at: null,
        elapsed_seconds: 600,
        exit_code: null
      }),
      spawnedRow({
        job_id: '203',
        rule: 'rule_align',
        state: 'RUNNING',
        ended_at: null,
        elapsed_seconds: 1800,
        exit_code: null
      })
    ],
    omitted: 1
  };

  test('draws the columns of the external work table', () => {
    const { mount, panel } = renderSpawnedDetail({ spawned: SPAWNED });

    const headers = Array.from(
      mount.querySelectorAll('.detail-external-wait__jobs th')
    ).map((cell) => cell.textContent?.trim());

    expect(headers).toEqual([
      '이름',
      '상태',
      '경과 / 제한',
      '자원',
      '번호',
      'exit',
      'expected 경로별 결과',
      '로그'
    ]);
    panel.destroy();
  });

  test('indents open sub-jobs under the registered job, folding completed ones', () => {
    const { mount, panel } = renderSpawnedDetail({
      name: 'snake__20260921_090000_ab12',
      spawned: SPAWNED
    });

    const cells = firstCells(mount);

    expect(cells).toEqual([
      'wallace snake',
      '├ align',
      '├ sort',
      '├ 완료 2개 ▸',
      '└ 완료 중 1개는 목록에서 생략'
    ]);
    panel.destroy();
  });

  test('unfolds the completed sub-jobs in submission order', () => {
    const { mount, panel } = renderSpawnedDetail({ spawned: SPAWNED });

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.detail-external-wait__fold-btn')
    ).click();

    expect(firstCells(mount)).toEqual([
      'wallace 42',
      '├ align',
      '├ sort',
      '├ 완료 2개 ▾',
      '├ 201',
      '└ 완료 중 1개는 목록에서 생략'
    ]);
    panel.destroy();
  });

  test('fills the elapsed, resource and number cells of a sub-job row', () => {
    const { mount, panel } = renderSpawnedDetail({ spawned: SPAWNED });

    const running = mount.querySelector(
      '.detail-external-wait__sub[data-spawned-group="running"]'
    );
    const cells = Array.from(running?.querySelectorAll('td') || []).map(
      (cell) => cell.textContent?.trim()
    );

    expect(cells.slice(1, 6)).toEqual([
      'RUNNING',
      '30m / 1h00m',
      '4코어 16G',
      '203',
      ''
    ]);
    panel.destroy();
  });

  test('draws no sub-job row for an old record', () => {
    const { mount, panel } = renderSpawnedDetail({});

    const rows = mount.querySelectorAll('.detail-external-wait__jobs tbody tr');

    expect(rows).toHaveLength(1);
    panel.destroy();
  });
});
