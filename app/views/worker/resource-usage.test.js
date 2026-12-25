import { render } from 'lit-html';
import { expect, test } from 'vitest';
import {
  applyResource,
  createResourceView,
  refreshResourceTime,
  resourceProgress,
  resourceUsage
} from './resource-usage.js';

/** @returns {import('../../../types/worker-resources.js').WorkerResources} */
function device() {
  return {
    at_ms: 5000,
    cores: 8,
    bytes: 2 ** 35,
    memory_used: null,
    memory_pressure: null,
    idle_pct: null,
    issues: { cpu: null, rss: null },
    shared: { cpu: null, rss: null },
    mode: 'observe',
    target: null,
    granted: null,
    recommended: null,
    reason: null,
    rows: {}
  };
}

test('reveals only the matching repository card until focus leaves it', () => {
  const mount = document.createElement('div');
  document.body.append(mount);
  try {
    const header = document.createElement('div');
    mount.innerHTML =
      '<div data-root-dir="/other"><div class="worker-card" data-bead-id="UI-a"></div></div><div data-root-dir="/repo"><div class="worker-card" data-bead-id="UI-a"><button data-usage="running">상세</button></div></div>';
    mount.prepend(header);
    const view = createResourceView(mount);
    const value = device();
    value.rows['UI-a'] = {
      valid: false,
      cpu: null,
      rss: null,
      history: [],
      queue_check: {
        phase: 'turn',
        kind: 'test',
        since_ms: 1000,
        at_ms: 5000,
        ahead: 0
      }
    };
    render(
      view.workspaceHeader([{ root_dir: '/repo', resources: value }]),
      header
    );
    const card = mount.querySelector('[data-root-dir="/repo"] .worker-card');
    const filter = /** @type {HTMLButtonElement} */ (
      header.querySelector('[data-resource-filter="waiting"]')
    );

    filter.click();
    header.querySelector('summary')?.click();
    header
      .querySelector('details button')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(document.activeElement === card).toBe(true);
    expect(header.textContent).toContain('앞선 요청 0건');
    card?.querySelector('button')?.focus();
    expect(card?.hasAttribute('hidden')).toBe(false);
    filter.focus();
    expect(card?.hasAttribute('hidden')).toBe(true);
    expect(filter.getAttribute('aria-pressed')).toBe('true');
  } finally {
    mount.remove();
  }
});

test('shows each concurrent verification once on the issue card', () => {
  const mount = document.createElement('div');
  const value = device();
  const run = /** @type {const} */ ({
    kind: 'build',
    state: 'running',
    at_ms: 5000,
    since_ms: 1000,
    workspace: 'beads-ui',
    granted: 1,
    requested: 1,
    next_check_ms: null,
    reason: null
  });
  value.verification_runs = [
    run,
    { ...run, kind: 'test', state: 'waiting', granted: 0, reason: 'capacity' }
  ];
  value.rows['UI-a'] = {
    valid: false,
    cpu: null,
    rss: null,
    history: [],
    run_indexes: [0, 1, 0]
  };
  const item = /** @type {import('./lane-model.js').LaneItem} */ ({
    id: 'UI-a',
    lane: 'running'
  });

  applyResource(item, value);
  render(resourceProgress(item.resource), mount);
  refreshResourceTime(mount, 6000);

  expect(mount.textContent?.match(/빌드/g)).toHaveLength(1);
  expect(mount.textContent).toMatch(
    /테스트.*검증 자리 대기 5초.*기기 검증 자리 부족/s
  );
});

test('distinguishes operation order from capacity and shows only measured work', () => {
  const mount = document.createElement('div');
  const value = device();
  const common = {
    workspace: 'new-repo',
    kind: /** @type {const} */ ('test'),
    at_ms: 5000,
    since_ms: 1000,
    next_check_ms: null,
    requested: 6
  };
  value.verification_runs = [
    {
      ...common,
      state: 'waiting',
      reason: 'repo_operation',
      origin: 'repo-ops',
      effective_scope: 'full',
      granted: 0,
      diagnostic_gap: true
    },
    {
      ...common,
      state: 'running',
      reason: null,
      origin: 'issue',
      effective_scope: 'short',
      granted: 2,
      initial_granted: 1,
      current_granted: 2,
      peak_granted: 3,
      issue_granted: 4,
      pending: 5,
      running: 2
    }
  ];

  render(createResourceView(mount).header(value), mount);
  const rows = Array.from(
    mount.querySelectorAll('.verification-run'),
    (row) => row.textContent
  );

  expect(rows[0]).toMatch(/전체.*저장소 작업 순번 대기.*관측 누락/s);
  expect(rows[0]).not.toMatch(/자리 부족|남은 작업/);
  expect(rows[1]).toMatch(
    /지정.*이슈.*최초 1.*현재 2.*최대 3.*이슈.*4.*진행 2.*남은 작업 5/s
  );
});

test('shows when the wait for a seat ends, its resubmission and its raised order', () => {
  const mount = document.createElement('div');
  const value = device();
  value.verification_runs = [
    {
      workspace: 'dotfiles',
      kind: 'test',
      state: 'waiting',
      at_ms: 5000,
      since_ms: 1000,
      next_check_ms: null,
      granted: 0,
      requested: 1,
      reason: 'capacity',
      seat_deadline_ms: new Date(2026, 11, 26, 3, 10).getTime(),
      seat_resubmits_used: 1,
      seat_resubmitted_ms: new Date(2026, 11, 25, 3, 10).getTime(),
      promoted_ms: new Date(2026, 11, 25, 3, 40).getTime()
    }
  ];

  render(createResourceView(mount).header(value), mount);

  const row = mount.querySelector('.verification-run')?.textContent;
  expect(row).toContain('자리 대기 마감 2026-12-26 03:10');
  expect(row).toContain('자동 재접수 1회 2026-12-25 03:10');
  expect(row).toContain('순서 올림 2026-12-25 03:40');
});

test('tells a check that was not resubmitted yet from one without that fact', () => {
  const mount = document.createElement('div');
  const value = device();
  const run = /** @type {const} */ ({
    workspace: 'dotfiles',
    kind: 'test',
    state: 'waiting',
    at_ms: 5000,
    since_ms: 1000,
    next_check_ms: null,
    granted: 0,
    requested: 1,
    reason: 'capacity'
  });
  value.verification_runs = [{ ...run, seat_resubmits_used: 0 }, run];

  render(createResourceView(mount).header(value), mount);

  const [unspent, unknown] = Array.from(
    mount.querySelectorAll('.verification-run'),
    (row) => row.textContent
  );
  expect(unspent).toContain('자동 재접수 0회');
  expect(unknown).not.toContain('재접수');
});

test('leaves out the seat wait facts that a waiting check has no value for', () => {
  const mount = document.createElement('div');
  const value = device();
  value.verification_runs = [
    {
      workspace: 'dotfiles',
      kind: 'test',
      state: 'waiting',
      at_ms: 5000,
      since_ms: 1000,
      next_check_ms: null,
      granted: 0,
      requested: 1,
      reason: 'capacity'
    }
  ];

  render(createResourceView(mount).header(value), mount);

  expect(mount.querySelector('.verification-run')?.textContent).not.toMatch(
    /마감|재접수|올림/
  );
});

test('counts a shared execution once and keeps its observers and other waits across refreshes', () => {
  const mount = document.createElement('div');
  const view = createResourceView(mount);
  const value = device();
  const run = /** @type {const} */ ({
    workspace: 'beads-ui',
    kind: 'test',
    state: 'running',
    at_ms: 5000,
    since_ms: 1000,
    next_check_ms: null,
    granted: 2,
    requested: 6,
    reason: null
  });
  value.verification_runs = [
    run,
    {
      ...run,
      workspace: 'dotfiles',
      state: 'waiting',
      granted: 0,
      reason: 'repo_limit'
    }
  ];
  value.granted = 2;
  value.limits = { 'beads-ui': 6, dotfiles: 4 };
  for (const id of ['UI-a', 'UI-b']) {
    value.rows[id] = {
      valid: false,
      cpu: null,
      rss: null,
      history: [],
      queue_check: {
        phase: 'running',
        kind: 'test',
        since_ms: 1000,
        at_ms: 5000,
        handed_off: true,
        run_index: 0
      }
    };
  }
  const other = device();
  other.rows['dot-c'] = {
    valid: false,
    cpu: null,
    rss: null,
    history: [],
    run_indexes: [1]
  };
  const draw = () =>
    render(
      view.workspaceHeader([
        { root_dir: '/beads-ui', resources: value },
        { root_dir: '/dotfiles', resources: other }
      ]),
      mount
    );

  draw();
  const panel = mount.querySelector('details.verification-panel');
  expect(panel).toBeInstanceOf(HTMLDetailsElement);
  if (!(panel instanceof HTMLDetailsElement)) {
    return;
  }
  panel.open = true;
  draw();
  refreshResourceTime(mount, 6000);

  expect(panel.open && mount.contains(panel)).toBe(true);
  expect(panel.querySelectorAll('.verification-run')).toHaveLength(2);
  expect(panel.textContent).toMatch(/실행 1건.*대기 1건/s);
  expect(panel.textContent).toMatch(/beads-ui 2 \/\s*6/);
  expect(panel.textContent).toMatch(/dotfiles 0 \/\s*4/);
  expect(panel.textContent).toMatch(/2개 배정.*6개 요청/s);
  expect(panel.textContent).toContain('구현 자리 반환');
  expect(panel.textContent).toContain('저장소 검증 한도');
  expect(panel.textContent).toContain('5초');
  expect(
    Array.from(panel.querySelectorAll('button'), (button) =>
      button.textContent?.trim()
    )
  ).toEqual(['UI-a', 'UI-b', 'dot-c']);
});

test('names the issue of a run that no card observes', () => {
  const mount = document.createElement('div');
  const value = device();
  const run = /** @type {const} */ ({
    workspace: 'beads-ui',
    kind: 'test',
    state: 'running',
    at_ms: 5000,
    since_ms: 1000,
    next_check_ms: null,
    granted: 5,
    requested: 15,
    reason: null
  });
  value.verification_runs = [
    { ...run },
    { ...run, issue: null },
    { ...run, issue: { id: 'UI-8w5m', source: 'folder' } }
  ];

  render(
    createResourceView(mount).workspaceHeader([
      { root_dir: '/beads-ui', resources: value }
    ]),
    mount
  );

  const rows = Array.from(mount.querySelectorAll('.verification-run'));
  expect(rows[0].querySelector('button')?.textContent?.trim()).toBe('UI-8w5m');
  expect(rows[0].querySelector('button')?.title).toContain('작업 폴더');
  expect(rows[1].textContent).toContain('이슈 연결 미확인');
  expect(rows[2].textContent).toContain('직접 실행 · 이슈 없음');
});

test('직접 전환한 자동 정책의 사유를 직접 전환으로 표시한다', () => {
  const mount = document.createElement('div');

  render(
    createResourceView(mount).header({
      ...device(),
      mode: 'auto',
      reason: 'owner'
    }),
    mount
  );

  expect(mount.textContent).toContain('직접 전환');
});

test('leaves missing machine samples empty without zero-valued bars', () => {
  const mount = document.createElement('div');

  render(createResourceView(mount).header(device()), mount);

  expect(
    mount.querySelectorAll('[role="meter"], .resource-track i')
  ).toHaveLength(0);
  expect(mount.textContent).toContain('메모리 압박 미확인');
  expect(mount.textContent).not.toMatch(/0%|NaN/);
});

test('shows only the measured busy bar when attributed estimates exceed it', () => {
  const mount = document.createElement('div');
  const value = device();
  value.idle_pct = 75;
  value.issues.cpu = 3;
  value.shared.cpu = 1;

  render(createResourceView(mount).header(value), mount);

  expect(
    mount
      .querySelector('[aria-label="전체 CPU"]')
      ?.getAttribute('aria-valuenow')
  ).toBe('25');
  expect(mount.querySelector('.resource-cpu-track')).toBeNull();
  expect(mount.textContent).toContain('기타/미분류 미확인');
  expect(mount.textContent).toContain('추정 합계가 전체 사용량을 초과');
});

test('shows only observed queue facts and freezes elapsed time after samples stop', () => {
  const mount = document.createElement('div');
  /** @type {import('../../../types/worker-resources.js').CardResource} */
  const resource = {
    ...device(),
    valid: false,
    cpu: null,
    rss: null,
    history: [],
    queue_check: {
      kind: 'test',
      phase: 'turn',
      since_ms: 1000,
      at_ms: 5000,
      ahead: 2,
      base_changed: true
    }
  };

  render(resourceProgress(resource), mount);
  refreshResourceTime(mount, 30000);

  expect(mount.textContent).toMatch(/반영 차례 대기\s*4초/);
  render(resourceUsage(resource, 'UI-1'), mount);
  expect(mount.textContent).toMatch(/앞선 요청 2건/);
  expect(mount.textContent).toContain('기준 변경');
  expect(mount.textContent).not.toContain('0개 배정');
});
