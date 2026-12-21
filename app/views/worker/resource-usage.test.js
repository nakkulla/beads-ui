import { render } from 'lit-html';
import { expect, test } from 'vitest';
import {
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
