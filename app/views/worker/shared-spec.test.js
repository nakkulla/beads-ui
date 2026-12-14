import { render } from 'lit-html';
import { expect, test, vi } from 'vitest';
import { summaryHeaderTemplate } from '../detail-panel/effective-settings-view.js';
import { CANDIDATE_FILTER_DEFAULT, buildLanes } from './lane-model.js';
import {
  candidateCard,
  judgementPopoverContent,
  planChipLabel,
  planChipTemplate
} from './lanes.js';

test.each([
  [false, 3, '공유 스펙 2/3'],
  [true, 3, 'plan 2/3'],
  [true, 1, 'plan']
])(
  'renders approved positions with plan=%s and total=%i',
  (planned, total, expected) => {
    const members = Array.from({ length: Number(total) }, (_, index) => ({
      id: 'A-' + (index + 1),
      status: index === 0 ? 'closed' : index === 1 ? 'open' : 'unknown',
      workspace: index === 0 ? 'a' : 'b',
      blocked_by: []
    }));
    const item = /** @type {any} */ ({
      id: 'A-2',
      plan_group: {
        shared_spec_version: 1,
        revision: 'a'.repeat(40),
        spec_id: 'docs/spec.md',
        slug: 'example',
        plan_path: planned ? 'docs/plan.md' : '',
        index: Math.min(2, Number(total)),
        total,
        members,
        repositories: Math.min(2, Number(total))
      }
    });
    const host = document.createElement('div');

    render(planChipTemplate(item), host);

    expect(planChipLabel(item)).toBe(expected);
    expect(
      host.querySelector('[data-chip-key=plan]')?.textContent?.trim()
    ).toBe(expected);
    if (total === 3) {
      expect(host.textContent).toContain('저장소 2개');
      expect(judgementPopoverContent(item, 'plan')?.title).toContain(
        '완료 1/3'
      );
    }
  }
);

test('keeps filtered Worker and Monitor coordinates in sync with a partially observed detail popup', () => {
  const plan_group = {
    shared_spec_version: 1,
    slug: 'A-1',
    spec_id: 'docs/shared.md',
    plan_path: '',
    index: 2,
    total: 2,
    revision: 'a'.repeat(40),
    repositories: 2,
    members: [
      { id: 'A-1', workspace: 'a', status: 'unknown', blocked_by: [] },
      { id: 'B-1', workspace: 'b', status: 'open', blocked_by: ['A-1'] }
    ]
  };
  const data = {
    id: 'B-1',
    status: 'open',
    metadata: { route: 'spec_backed' },
    plan_group
  };
  const host = document.createElement('div');
  const onChipToggle = vi.fn();
  const model = buildLanes(
    [
      {
        root_dir: 'b',
        name: 'b',
        runnable: [
          { bead_id: 'B-1', title: 'task', plan_group },
          { bead_id: 'C-1', title: 'other' }
        ]
      }
    ],
    [{ root_dir: 'b', name: 'b' }],
    {
      candidate_filter: { ...CANDIDATE_FILTER_DEFAULT, routes: ['shared_spec'] }
    }
  );

  render(
    summaryHeaderTemplate(data, { onChipToggle, isChipOpen: () => true }),
    host
  );
  host
    .querySelector('button[data-chip-key="plan"]')
    ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

  expect(model.runnable.map((item) => item.id)).toEqual(['B-1']);
  expect(host.textContent).toContain(planChipLabel(model.runnable[0]));
  expect(host.textContent).toContain('완료 0/2');
  expect(host.textContent).toContain('미확인');
  expect(host.querySelector('a[href^="/api/doc"]')).toBeNull();
  expect(onChipToggle).toHaveBeenCalledWith('plan');
});

test('leaves an ordinary unplanned spec without a group chip', () => {
  const host = document.createElement('div');

  render(planChipTemplate(/** @type {any} */ ({ id: 'A-1' })), host);

  expect(host.querySelector('button')).toBeNull();
});

test('names the missing registration on the card and detail panel', () => {
  const host = document.createElement('div');
  const data = {
    id: 'A-1',
    status: 'open',
    metadata: { route: 'spec_backed', shared_spec: { version: 1 } },
    shared_error: 'shared_spec_unregistered'
  };
  const item = /** @type {any} */ ({
    id: data.id,
    title: 'task',
    lane: 'runnable',
    route_ok: true,
    placement_spec: 'shared_unavailable',
    shared_error: data.shared_error
  });

  render(candidateCard(item), host);
  const card = host.innerHTML;
  render(summaryHeaderTemplate(data), host);

  expect(card).toContain('작업 등록 확인 필요');
  expect(host.textContent).toContain('작업 등록 확인 필요');
});
