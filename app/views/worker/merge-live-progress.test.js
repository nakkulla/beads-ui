import { nothing, render } from 'lit-html';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  mergeLiveProgressContent,
  mergeLiveProgressTemplate,
  setMergeLiveViewActive
} from './merge-live-progress.js';
import { createMergeLogPoller } from './merge-log-poller.js';

/**
 * @import { MergeLogSummary } from './merge-log-poller.js';
 * @import { MergeOperation } from './pr-wait-progress.js';
 */

const NOW = 2_000_000;
const PROGRESS = {
  label: '배포 중',
  index: 4,
  total: 6,
  percent: 67,
  operation: {
    state: 'running',
    id: 'op',
    started_at: NOW - 180_000,
    requested_at: NOW - 240_000,
    path: '/logs/op.log',
    retried: false
  }
};

/** @type {MergeLogSummary} */
const SUMMARY = {
  status: 'running',
  attempt: { started_at: NOW - 180_000, id: 'a', offset: 0 },
  line: 'vite building for production',
  output_at: NOW - 5000,
  step: { name: '번들 생성', index: 2, total: 5 },
  typical_ms: 240_000
};

/** @type {HTMLDivElement} */
let mount;

beforeEach(() => {
  mount = document.createElement('div');
  document.body.append(mount);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
});

afterEach(() => {
  render(nothing, mount);
  mount.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * @param {Partial<MergeLogSummary>|null} summary
 * @param {Partial<MergeOperation>} [operation]
 * @param {boolean} [delayed]
 */
function draw(summary, operation = {}, delayed = false) {
  render(
    mergeLiveProgressContent(
      { ...PROGRESS, operation: { ...PROGRESS.operation, ...operation } },
      '/repo',
      { summary: summary && { ...SUMMARY, ...summary }, delayed },
      NOW
    ),
    mount
  );
}

describe('merge progress card', () => {
  test('uses the current step ahead of the time estimate for manual runs', () => {
    const progress = { manual_repo: '/repo', operation: PROGRESS.operation };

    render(
      mergeLiveProgressContent(
        progress,
        '/repo',
        { summary: SUMMARY, delayed: false },
        NOW
      ),
      mount
    );

    expect(mount.querySelector('.merge-live__stage')?.textContent).toContain(
      '번들 생성'
    );
    expect(
      mount.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')
    ).toBe('40');
    expect(mount.textContent).toContain('2/5');
    expect(mount.textContent).toContain('3분 0초째');
    expect(mount.textContent).not.toContain('평소');
  });

  test('shows an indeterminate bar while an execution has no estimate', () => {
    draw({ typical_ms: null });

    const bar = mount.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute('aria-label')).toBe('실행 중');
    expect(bar?.hasAttribute('aria-valuenow')).toBe(false);
  });

  test('places the substep between the phase and the running clock', () => {
    draw({ attempt: { id: 'a', offset: 0, started_at: NOW - 192_000 } });

    expect(
      Array.from(mount.querySelectorAll('.merge-live__stage > span')).map(
        (element) => element.textContent.trim()
      )
    ).toEqual(['배포 중 4/6', '·', '번들 생성', '2/5', '·', '3분 12초째']);
  });

  test('omits a missing substep', () => {
    draw({ step: null });

    expect(mount.querySelector('.merge-live__stage-name')).toBeNull();
  });

  test('omits the clock when the operation has no start time', () => {
    draw(null, { started_at: null });

    expect(
      mount.querySelector('.merge-live__stage')?.textContent
    ).not.toContain('째');
  });

  test('counts queued time from the request without polling for output', () => {
    draw(null, { state: 'queued', requested_at: NOW - 61_000 });

    expect(mount.querySelector('.merge-live__stage')?.textContent).toContain(
      '1분 1초째'
    );
    expect(mount.querySelector('.merge-live__output')).toBeNull();
  });

  test.each([
    [5, '5초'],
    [59, '59초'],
    [60, '1분'],
    [121, '2분']
  ])(
    'formats %s seconds of output age with a full accessible label',
    (seconds, label) => {
      draw({ output_at: NOW - seconds * 1000 });

      const element = mount.querySelector('.merge-live__log-badge');
      expect(element?.textContent).toBe(label);
      expect(element?.getAttribute('aria-label')).toBe(
        `마지막 출력 ${label} 전`
      );
      expect(element?.getAttribute('title')).toBe(`마지막 출력 ${label} 전`);
    }
  );

  test.each([
    [false, '출력 대기', '첫 출력 대기'],
    [true, '조회 지연', '로그 조회 지연']
  ])(
    'describes the empty output state (delayed=%s)',
    (delayed, text, label) => {
      draw(null, {}, delayed);

      const element = mount.querySelector('.merge-live__log-badge');
      expect(element?.textContent).toBe(text);
      expect(element?.getAttribute('aria-label')).toBe(label);
      expect(element?.getAttribute('title')).toBe(label);
    }
  );

  test('retains the output and its age alongside the delay badge', () => {
    draw({}, {}, true);

    expect(mount.querySelector('.merge-live__line')?.textContent).toBe(
      'vite building for production'
    );
    expect(
      Array.from(mount.querySelectorAll('.merge-live__log-badge')).map(
        (element) => element.textContent
      )
    ).toEqual(['5초', '조회 지연']);
  });

  test('shows the estimate using the median duration', () => {
    draw({});

    const bar = mount.querySelector('[role=progressbar]');
    expect(bar?.getAttribute('aria-valuenow')).toBe('75');
    expect(bar?.getAttribute('title')).toBe(
      '최근 성공 실행의 중앙값으로 어림한 진행'
    );
    expect(bar?.getAttribute('aria-label')).toBe(bar?.getAttribute('title'));
    expect(mount.querySelector('.merge-live__estimate')?.textContent).toContain(
      '평소 4분 중 3분 · 약 75%'
    );
  });

  test('caps an overdue estimate at one hundred percent', () => {
    draw({ typical_ms: 120_000 });

    expect(
      mount.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')
    ).toBe('100');
    expect(mount.querySelector('.merge-live__estimate')?.textContent).toContain(
      '평소 2분 · 평소보다 오래 걸림'
    );
  });

  test.each([
    ['queued', 240_000],
    ['retry_pending', 240_000]
  ])('omits the estimate for %s with median %s', (state, typical_ms) => {
    draw({ typical_ms }, { state });

    expect(mount.querySelector('[role=progressbar]')).toBeNull();
  });
});

/** @param {Partial<MergeLogSummary>} [patch] */
function summaryResponse(patch = {}) {
  return new Response(JSON.stringify({ ok: true, ...SUMMARY, ...patch }));
}

describe('live summary updates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubGlobal('IntersectionObserver', undefined);
  });

  test('keeps a direct deployment ended until an explicit new invocation', async () => {
    const operation = {
      ...PROGRESS.operation,
      id: 'direct',
      attempt_id: 'a',
      first_failed_at: null,
      invocation: 'first'
    };
    const progress = { operation };
    const get = vi
      .fn()
      .mockResolvedValueOnce(summaryResponse({ line: null, step: null }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(summaryResponse({ line: 'first line' }))
      .mockResolvedValueOnce(summaryResponse({ line: 'second line' }))
      .mockResolvedValueOnce(summaryResponse({ status: 'ended' }))
      .mockResolvedValueOnce(
        summaryResponse({
          attempt: { id: 'a', started_at: NOW + 16000, offset: 120 }
        })
      );
    vi.stubGlobal('fetch', get);

    render(mergeLiveProgressTemplate(progress, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(0);

    expect(mount.textContent).toContain('아직 출력 없음');
    expect(mount.querySelector('.merge-live__indeterminate')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(3000);
    expect(mount.textContent).toContain('로그 확인 불가');
    expect(mount.textContent).toContain('3분 3초째');
    for (const line of ['first line', 'second line']) {
      await vi.advanceTimersByTimeAsync(3000);
      expect(mount.textContent).toContain(line);
    }
    await vi.advanceTimersByTimeAsync(3000);
    render(nothing, mount);
    render(mergeLiveProgressTemplate(progress, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(6000);
    expect(mount.textContent).toContain('배포 결과 확인 중');
    expect(mount.textContent).toContain(
      'Worker가 서비스에 반영됐는지 자동으로 확인하고 있습니다.'
    );
    expect(mount.querySelector('[role=progressbar]')).toBeNull();
    expect(get).toHaveBeenCalledTimes(5);
    const next = {
      ...progress,
      operation: {
        ...operation,
        invocation: 'second',
        retried: true,
        started_at: null
      }
    };
    render(mergeLiveProgressTemplate(next, '/repo'), mount);
    expect(mount.textContent).not.toContain('째');
    expect(mount.querySelector('.merge-live__indeterminate')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(mount.textContent).toContain('2초째');
    expect(
      mount.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')
    ).toBe('40');
    render(
      mergeLiveProgressTemplate(
        { ...next, operation: { ...next.operation, state: 'succeeded' } },
        '/repo'
      ),
      mount
    );
    render(mergeLiveProgressTemplate(next, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mount.textContent).toContain('배포 결과 확인 중');
    expect(get).toHaveBeenCalledTimes(6);
  });

  test('stops manual summaries at end and resets the clock and output on retry', async () => {
    const progress = {
      manual_repo: '/repo',
      operation: { ...PROGRESS.operation, id: 'check' }
    };
    const get = vi
      .fn()
      .mockResolvedValueOnce(summaryResponse({ step: null }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        summaryResponse({
          status: 'ended',
          attempt: null,
          step: null,
          line: null
        })
      )
      .mockResolvedValueOnce(
        summaryResponse({ attempt: null, step: null, line: null })
      );
    vi.stubGlobal('fetch', get);

    render(mergeLiveProgressTemplate(progress, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(3000);

    expect(mount.textContent).toContain('약 76%');
    expect(mount.textContent).toContain('조회 지연');
    expect(mount.textContent).toContain(SUMMARY.line);
    await vi.advanceTimersByTimeAsync(3000);
    render(nothing, mount);
    render(mergeLiveProgressTemplate(progress, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(3000);
    expect(get).toHaveBeenCalledTimes(3);
    expect(mount.textContent).toContain('결과 확인 중');
    expect(mount.querySelector('[data-log-id="check"]')).not.toBeNull();
    expect(mount.querySelector('[role=progressbar]')).toBeNull();
    render(
      mergeLiveProgressTemplate(
        { ...progress, operation: { ...progress.operation, retried: true } },
        '/repo'
      ),
      mount
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(4);
    expect(mount.textContent).toContain('출력 대기');
    expect(mount.textContent).not.toContain('째');
    expect(mount.querySelector('.merge-live__indeterminate')).not.toBeNull();
  });

  test('accepts only the current direct deployment boundary while polling', async () => {
    const operation = {
      ...PROGRESS.operation,
      id: 'retry',
      invocation: 'retry-2',
      attempt_id: 'current',
      retried: true,
      first_failed_at: NOW - 5000,
      started_at: null
    };
    const get = vi
      .fn()
      .mockResolvedValueOnce(
        summaryResponse({
          status: 'ended',
          attempt: { id: 'other', started_at: NOW, offset: 0 }
        })
      )
      .mockResolvedValueOnce(
        summaryResponse({
          attempt: { id: 'current', started_at: NOW - 6000, offset: 0 }
        })
      )
      .mockResolvedValueOnce(
        summaryResponse({
          attempt: null,
          status: 'ended',
          line: 'previous output'
        })
      )
      .mockResolvedValueOnce(
        summaryResponse({ attempt: null, line: null, step: null })
      )
      .mockResolvedValueOnce(
        summaryResponse({
          attempt: { id: 'current', started_at: NOW + 2000, offset: 100 },
          line: 'current output'
        })
      );
    vi.stubGlobal('fetch', get);

    render(mergeLiveProgressTemplate({ operation }, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(0);

    expect(mount.textContent).toContain('🚀 배포 중');
    await vi.advanceTimersByTimeAsync(3000);
    expect(mount.textContent).not.toMatch(/vite|번들 생성|째/);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mount.textContent).not.toMatch(/previous output|결과 확인 중/);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mount.textContent).toContain('아직 출력 없음');
    await vi.advanceTimersByTimeAsync(3000);
    expect(mount.textContent).toContain('10초째');
    expect(mount.textContent).toContain('current output');
  });

  test.each([
    ['[0] Server listening on :3000', '[0] Server listening on :3000'],
    ['[ ] pending check', '[ ] pending check'],
    ['Restarted service [1]', 'Restarted service [1]'],
    ['deploy ok {} done', 'deploy ok {} done'],
    ['{"internal":true}', '구조화된 출력'],
    ['[{"internal":true}]', '구조화된 출력'],
    ['[0]', '구조화된 출력'],
    ['{}', '구조화된 출력'],
    ['status: [0]', 'status'],
    ['done {"internal":"truncated', 'done']
  ])(
    'distinguishes progress tokens from structured output in %s',
    (line, expected) => {
      const operation = {
        ...PROGRESS.operation,
        invocation: 'text',
        attempt_id: 'a',
        first_failed_at: null
      };
      const summary = {
        ...SUMMARY,
        line,
        step: { name: line, index: 1, total: 2 }
      };

      render(
        mergeLiveProgressContent(
          { operation },
          '/repo',
          { summary, delayed: false },
          NOW
        ),
        mount
      );

      expect(mount.querySelector('.merge-live__line')?.textContent).toBe(
        expected
      );
      expect(mount.querySelector('.merge-live__stage-name')?.textContent).toBe(
        expected
      );
    }
  );

  test('keeps bracketed progress without exposing embedded JSON or long paths', () => {
    const operation = {
      ...PROGRESS.operation,
      invocation: 'text',
      attempt_id: 'a',
      first_failed_at: null
    };
    const summary = {
      ...SUMMARY,
      line:
        '[1/3] building /work/' + 'x'.repeat(60) + ' payload={"internal":true}',
      step: { name: '[2/3] deploy', index: 2, total: 3 }
    };

    render(
      mergeLiveProgressContent(
        { operation },
        '/repo',
        { summary, delayed: false },
        NOW
      ),
      mount
    );

    expect(mount.textContent).toContain('[1/3] building');
    expect(mount.textContent).toContain('[2/3] deploy');
    expect(mount.textContent).not.toMatch(/internal|\/work|xxx/);
  });

  test('resets the age when polling returns the same line with a new time', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(summaryResponse())
      .mockResolvedValueOnce(summaryResponse({ output_at: NOW + 3000 }));
    vi.stubGlobal('fetch', get);
    render(mergeLiveProgressTemplate(PROGRESS, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(3000);

    expect(mount.querySelector('.merge-live__log-badge')?.textContent).toBe(
      '0초'
    );
  });

  test('clears the delay badge on the first successful poll after a failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(summaryResponse())
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(summaryResponse())
    );
    render(mergeLiveProgressTemplate(PROGRESS, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mount.textContent).toContain('조회 지연');

    await vi.advanceTimersByTimeAsync(3000);

    expect(mount.textContent).not.toContain('조회 지연');
  });

  test('discards a late response from the previous invocation of the same operation', async () => {
    /** @type {(response: Response) => void} */
    let finish_first = () => {};
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish_first = resolve;
            })
        )
        .mockResolvedValueOnce(summaryResponse({ line: 'new invocation' }))
    );
    render(mergeLiveProgressTemplate(PROGRESS, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(0);

    render(
      mergeLiveProgressTemplate(
        { ...PROGRESS, operation: { ...PROGRESS.operation, retried: true } },
        '/repo'
      ),
      mount
    );
    await vi.advanceTimersByTimeAsync(0);
    finish_first(summaryResponse({ line: 'stale invocation' }));
    await vi.advanceTimersByTimeAsync(0);

    expect(mount.querySelector('.merge-live__line')?.textContent).toBe(
      'new invocation'
    );
  });

  test('stops updates on card removal even when a response arrives afterward', async () => {
    /** @type {(response: Response) => void} */
    let finish = () => {};
    const get = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    vi.stubGlobal('fetch', get);
    render(mergeLiveProgressTemplate(PROGRESS, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(0);

    render(nothing, mount);
    finish(summaryResponse());
    await vi.advanceTimersByTimeAsync(6000);

    expect(get).toHaveBeenCalledTimes(1);
    expect(mount.querySelector('.merge-live')).toBeNull();
  });

  test('stops polling when the server observes the execution end', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(summaryResponse({ status: 'ended' }));
    vi.stubGlobal('fetch', get);
    render(mergeLiveProgressTemplate(PROGRESS, '/repo'), mount);

    await vi.advanceTimersByTimeAsync(6000);

    expect(get).toHaveBeenCalledTimes(1);
    expect(mount.querySelector('.merge-live__output')).toBeNull();
  });

  test('stops requests in a paused board tab', async () => {
    const get = vi.fn().mockResolvedValueOnce(summaryResponse());
    vi.stubGlobal('fetch', get);
    render(mergeLiveProgressTemplate(PROGRESS, '/repo'), mount);
    await vi.advanceTimersByTimeAsync(0);

    setMergeLiveViewActive(mount, false);
    await vi.advanceTimersByTimeAsync(6000);

    expect(get).toHaveBeenCalledTimes(1);
  });

  test('skips a subscription outside the viewport and stops when the page is hidden', async () => {
    const get = vi.fn().mockResolvedValueOnce(summaryResponse());
    vi.stubGlobal('fetch', get);
    const poller = createMergeLogPoller();
    const offscreen = poller.subscribe('/repo', 'offscreen', '1', () => {});
    const onscreen = poller.subscribe('/repo', 'onscreen', '1', () => {});
    onscreen.setVisible(true);
    await vi.advanceTimersByTimeAsync(0);

    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(6000);
    offscreen.unsubscribe();
    onscreen.unsubscribe();

    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]?.[0]).toContain('id=onscreen');
  });

  test('shares matching lookups and starts the fifth operation after a slot frees', async () => {
    /** @type {Array<(response: Response) => void>} */
    const finish = [];
    const get = vi.fn(() => new Promise((resolve) => finish.push(resolve)));
    vi.stubGlobal('fetch', get);
    const poller = createMergeLogPoller();
    const subscriptions = ['one', 'one', 'two', 'three', 'four', 'five'].map(
      (id) => poller.subscribe('/repo', id, '1', () => {})
    );

    for (const subscription of subscriptions) {
      subscription.setVisible(true);
    }
    const first_count = get.mock.calls.length;
    finish[0](summaryResponse());
    await vi.advanceTimersByTimeAsync(0);
    for (const subscription of subscriptions) {
      subscription.unsubscribe();
    }

    expect(first_count).toBe(4);
    expect(get).toHaveBeenCalledTimes(5);
  });
});
