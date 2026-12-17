import { afterEach, describe, expect, test, vi } from 'vitest';
import * as workspaces from '../worker/foreign-blocker-status.js';
import { createMaintenanceRoutes } from './maintenance.js';

const row = {
  item: 'dotfiles-example#2',
  revision: '012345abcdef',
  decision: 'approve'
};
const report = {
  schema_version: 1,
  decision_version: 1,
  pending_approvals: [{ ...row, plain: '내용', kind: '권한 변경', days: 0 }]
};
/**
 * @param {unknown} data
 * @param {number} code
 */
function answer(data, code = 0) {
  return { stdout: JSON.stringify(data), code, stderr: '' };
}

/** @param {boolean} use_registry */
function setup(use_registry = false) {
  const run = vi.fn().mockResolvedValue(answer(report));
  const router = createMaintenanceRoutes(
    run,
    use_registry ? undefined : () => ({})
  );
  /**
   * @param {string} url
   * @param {any} [body]
   * @param {Record<string,string>} [headers]
   */
  function request(url, body, headers = {}) {
    const http_headers = { Host: 'localhost', ...headers };
    const req = {
      url,
      method: body ? 'POST' : 'GET',
      body,
      query: { refresh: url.includes('?') ? '1' : '' },
      is: () => Boolean(body) && headers['Content-Type'] !== 'text/plain',
      get: (/** @type {keyof typeof http_headers} */ key) => http_headers[key]
    };
    return new Promise(
      /** @param {(result:any)=>void} resolve */ (resolve) => {
        let code = 200;
        const res = {
          status(/** @type {number} */ value) {
            code = value;
            return this;
          },
          json(/** @type {unknown} */ data) {
            resolve({ code, data });
          },
          sendStatus(/** @type {number} */ value) {
            resolve({ code: value });
          }
        };
        router(/** @type {any} */ (req), /** @type {any} */ (res), () =>
          resolve({ code: 404 })
        );
      }
    );
  }
  return { run, request };
}
afterEach(() => vi.useRealTimers());
test('shares simultaneous refreshes and expires the successful report after five minutes', async () => {
  vi.useFakeTimers();
  const { request, run } = setup();
  const responses = await Promise.all([
    request('/report'),
    request('/report?refresh=1')
  ]);
  expect(responses[0]).toEqual(responses[1]);
  vi.setSystemTime(Date.now() + 299999);
  await request('/report');
  expect(run).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 1);
  await request('/report');
  expect(run).toHaveBeenCalledTimes(2);
});
test.each([
  [124, '', 'timeout'],
  [1, '', 'command_failed'],
  [0, '{', 'parse_failed'],
  [0, '{"schema_version":2}', 'unsupported_version']
])('retains last success for %s %s %s', async (code, stdout, reason) => {
  const { request, run } = setup();
  const first = await request('/report');
  run.mockResolvedValueOnce({ code, stdout, stderr: 'failed' });

  const result = await request('/report?refresh=1');

  expect(result.data).toMatchObject({
    report,
    fetched_at: first.data.fetched_at,
    error: { reason }
  });
});
test.each(['calibration', 'budget-cleanup'])(
  'shares one %s open',
  async (kind) => {
    const { request, run } = setup();
    run.mockResolvedValue(
      answer({ result: 'existing', bead_id: 'dotfiles-x' })
    );

    const results = await Promise.all([
      request('/open', { kind }),
      request('/open', { kind })
    ]);

    expect(results[0].data.ok).toBe(true);
    expect(run.mock.calls).toEqual([[['--open', kind]]]);
  }
);
test('rejects unknown session kinds', async () => {
  expect((await setup().request('/open', { kind: 'other' })).code).toBe(400);
});
test('feedback lifetime reports a failed session command without sending raw stderr', async () => {
  const { request, run } = setup();
  run.mockResolvedValueOnce({
    code: 1,
    stdout: '',
    stderr: 'private@example.com'
  });

  const response = await request('/open', { kind: 'calibration' });

  expect(response).toEqual({ code: 502, data: { ok: false, unknown: true } });
});
test.each([
  '/open',
  '/decide',
  '/tidy-learnings',
  '/cleanup-settings',
  '/schedule-settings'
])('guards writes on %s', async (url) => {
  const { request, run } = setup();

  expect((await request(url, row, { 'Content-Type': 'text/plain' })).code).toBe(
    415
  );
  expect((await request(url, row, { Origin: 'https://other' })).code).toBe(403);
  expect(
    (await request(url, row, { 'Sec-Fetch-Site': 'same-site' })).code
  ).toBe(403);
  expect(run).not.toHaveBeenCalled();
});
test('overlays the confirmed revision on a delayed report', async () => {
  const { request, run } = setup();
  let finish = /** @type {(data:any)=>void} */ (() => {});
  const delayed = new Promise((resolve) => {
    finish = resolve;
  });
  run
    .mockReturnValueOnce(delayed)
    .mockResolvedValueOnce(
      answer({ status: 'approved', item: row.item, bead_id: 'dotfiles-x' })
    );
  const first = request('/report');
  await request('/decide', row);
  finish(answer(report));

  const result = await first;
  expect(result.data.report.pending_approvals[0].revision).toBeUndefined();
  expect(result.data.decisions[row.item]).toMatchObject({
    status: 'approved',
    revision: row.revision
  });
  expect(run).toHaveBeenCalledTimes(3);
});
test('returns provider conflict and starts a fresh report', async () => {
  const { request, run } = setup();
  run.mockResolvedValueOnce(
    answer(
      { status: 'conflict', item: row.item, reason: '주간 검토 진행 중' },
      1
    )
  );

  expect(await request('/decide', row)).toMatchObject({
    code: 409,
    data: { conflict: true, reason: '주간 검토 진행 중' }
  });
  expect(run).toHaveBeenLastCalledWith(['--report', '--json']);
});
test('leaves an unreadable decision unconfirmed', async () => {
  const { request, run } = setup();
  run.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });

  expect((await request('/decide', row)).data.unknown).toBe(true);
  expect((await request('/report')).data.decisions).toEqual({});
});

test('reconciles a repeated decision with the provider record', async () => {
  const { request, run } = setup();
  run.mockImplementation(async (args) =>
    args[0] === '--decide'
      ? answer({ status: 'approved', item: row.item, bead_id: 'dotfiles-fix' })
      : answer(report)
  );
  const first = await request('/decide', row);

  const second = await request('/decide', row);

  expect(second.data).toMatchObject({
    ok: true,
    status: first.data.status,
    bead_id: first.data.bead_id
  });
});

test('drops a decision once a subsequent report omits its item', async () => {
  const { request, run } = setup();
  run.mockResolvedValueOnce(
    answer({ item: row.item, status: 'approved', bead_id: 'dotfiles-fix' })
  );
  await request('/decide', row);
  const before = await request('/report');
  expect(before.data.decisions[row.item]?.status).toBe('approved');
  run.mockResolvedValueOnce(answer({ ...report, pending_approvals: [] }));

  const after = await request('/report?refresh=1');

  expect(after.data.decisions).toEqual({});
});

describe('amend_controls', () => {
  const { item, revision } = row;
  const amendment = { kind: 'amendment', item, revision };
  const supported = { ...report, amendment_version: 1 };
  const opened = { status: 'opened', item, revision, session_ref: 'session-1' };
  const evidence = 'a'.repeat(64);
  const stale = { item, revision, decision: 'stale', evidence };
  const recorded = {
    status: 'stale',
    item,
    revision,
    evidence_digest: evidence
  };

  test.each(['opened', 'existing'])(
    'shares one fixed amendment command for %s',
    async (status) => {
      const { request, run } = setup();
      run
        .mockResolvedValueOnce(answer(supported))
        .mockResolvedValueOnce(answer({ ...opened, status }));
      await request('/report');

      const results = await Promise.all([
        request('/open', amendment),
        request('/open', amendment)
      ]);

      expect(results).toEqual(
        Array(2).fill({ code: 200, data: { ok: true, ...opened, status } })
      );
      expect(run.mock.calls.slice(1)).toEqual([
        [
          [
            '--open',
            'amendment',
            '--item',
            item,
            '--revision',
            revision,
            '--json'
          ]
        ],
        [['--report', '--json']]
      ]);
    }
  );

  test.each([
    { item: '/path#1' },
    { revision: 'fffffffffff' },
    { body: 'text' },
    { item: [item] }
  ])('rejects malformed amendment %j', async (change) => {
    const { request, run } = setup();

    const result = await request('/open', { ...amendment, ...change });

    expect(result.code).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  test('requires advertised amendment support', async () => {
    const { request, run } = setup();
    await request('/report');

    const result = await request('/open', amendment);

    expect(result).toEqual({
      code: 501,
      data: { ok: false, unsupported: true }
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('refreshes on an amendment conflict', async () => {
    const { request, run } = setup();
    const reason = '다른 항목 보완 중';
    run
      .mockResolvedValueOnce(answer(supported))
      .mockResolvedValueOnce(answer({ status: 'conflict', item, reason }, 1));
    await request('/report');

    const result = await request('/open', amendment);

    expect(result).toEqual({
      code: 409,
      data: { ok: false, conflict: true, reason }
    });
    expect(run).toHaveBeenLastCalledWith(['--report', '--json']);
  });

  test.each([
    { item: 'other#2' },
    { revision: 'bbbbbbbbbbbb' },
    { session_ref: ' ' },
    { status: 'error' }
  ])('refuses an invalid session response %j', async (change) => {
    const { request, run } = setup();
    run
      .mockResolvedValueOnce(answer(supported))
      .mockResolvedValueOnce(answer({ ...opened, ...change }));
    await request('/report');

    const result = await request('/open', amendment);

    expect(result).toEqual({ code: 502, data: { ok: false, unknown: true } });
  });

  test('records stale only for the reviewed evidence without a fix', async () => {
    const { request, run } = setup();
    run
      .mockResolvedValueOnce(answer(supported))
      .mockResolvedValueOnce(answer(recorded));
    await request('/report');

    const result = await request('/decide', stale);
    const next = await request('/report');

    expect(run.mock.calls[1]).toEqual([
      [
        '--decide',
        'stale',
        '--item',
        item,
        '--revision',
        revision,
        '--evidence',
        evidence,
        '--json'
      ]
    ]);
    expect(result).toMatchObject({
      code: 200,
      data: { ok: true, status: 'stale', revision, item, bead_roots: {} }
    });
    expect(next.data.report.pending_approvals[0].decision_result).toMatchObject(
      { status: 'stale', revision, at: expect.any(String), bead_roots: {} }
    );
  });

  test.each([
    { ...row, decision: 'stale' },
    { ...stale, evidence: 'b'.repeat(63) },
    { ...stale, evidence: [evidence] },
    { ...stale, path: 'x' },
    { ...row, evidence },
    { ...row, decision: 'decline', evidence },
    { ...row, extra: true }
  ])('rejects invalid decision fields %j', async (body) => {
    const { request, run } = setup();

    const result = await request('/decide', body);

    expect(result.code).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  test.each([
    { revision: 'aaaaaaaaaaaa' },
    { evidence_digest: 'b'.repeat(64) }
  ])('leaves a mismatched stale result unconfirmed %j', async (change) => {
    const { request, run } = setup();
    run
      .mockResolvedValueOnce(answer(supported))
      .mockResolvedValueOnce(answer({ ...recorded, ...change }));
    await request('/report');

    const result = await request('/decide', stale);

    expect(result).toEqual({ code: 502, data: { ok: false, unknown: true } });
    expect((await request('/report')).data.decisions).toEqual({});
  });

  test('leaves the new revision visible when a decision races the report', async () => {
    const { request, run } = setup();
    const delayed = delayedAnswer();
    const updated = { ...row, revision: 'bbbbbbbbbbbb' };
    const latest = answer({ ...supported, pending_approvals: [updated] });
    run
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(
        answer({ item, status: 'approved', bead_id: 'dotfiles-x' })
      )
      .mockResolvedValue(latest);
    const reading = request('/report');

    await request('/decide', row);
    delayed.resolve(latest);
    const result = await reading;

    expect(result.data.report.pending_approvals).toEqual([updated]);
    expect((await request('/report')).data.decisions).toEqual({});
  });
});

test('warms missing prefixes without registering a requesting workspace', async () => {
  vi.spyOn(workspaces, 'visibleWorkspaceRoots').mockReturnValue([
    '/known',
    '/cold'
  ]);
  vi.spyOn(workspaces, 'cachedIssuePrefixFor').mockImplementation((root) =>
    root === '/known' ? 'dotfiles' : null
  );
  const prewarm = vi
    .spyOn(workspaces, 'prewarmIssuePrefix')
    .mockImplementation(() => {});
  const { run, request } = setup(true);
  run.mockResolvedValue(
    answer({
      ...report,
      open_investigations: [
        { bead_id: 'dotfiles-fix' },
        { bead_id: 'cold-issue' }
      ]
    })
  );

  const { data } = await request('/report');

  expect(data.bead_roots).toEqual({ 'dotfiles-fix': '/known' });
  expect(prewarm.mock.calls).toEqual([['/cold']]);
});

const correction_report = {
  ...report,
  learnings: { lines: 5, target: 15, rule_candidates: 0, last_tidy: null },
  cleanup: { auto: 'off', interval_days: 7, next_due: null }
};
const tidy_original = { lines: 5, last_tidy: null };
const tidy_result = {
  before: 5,
  after: 3,
  merged: 1,
  moved: 1,
  rule_candidates: 1,
  archive: '/archive/learnings.md'
};
const settings_body = {
  auto: 'off',
  interval_days: 21,
  original: { auto: 'off', interval_days: 7 }
};

/** Create a delayed provider response. */
function delayedAnswer() {
  /** @type {(value:ReturnType<typeof answer>)=>void} */
  let resolve = () => {};
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

const schedule = { scheduled: 'on', auto: 'off', interval_days: 7 };
const schedule_body = {
  original: schedule,
  settings: { ...schedule, scheduled: 'off', auto: 'on' }
};

test('reads the schedule without a body while the report is pending', async () => {
  const { request, run } = setup();
  const pending = delayedAnswer();
  run
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(answer(schedule));
  const reading = request('/report');

  const result = await request('/schedule-settings');
  pending.resolve(answer(null, 1));
  await reading;

  expect(result).toEqual({ code: 200, data: schedule });
  expect(run).toHaveBeenLastCalledWith(['--schedule-settings', '--json']);
});

test.each([
  [
    2,
    'self-improvement-sync: error: unrecognized arguments: --schedule-settings',
    501
  ],
  [2, 'configuration error', 502],
  [4, '', 502],
  [124, '', 502],
  [0, '', 502]
])(
  'distinguishes unsupported schedule reads from failure (%s %s)',
  async (code, stderr, status) => {
    const { request, run } = setup();
    run.mockResolvedValueOnce({
      ...answer({ invalid: true }, Number(code)),
      stderr
    });

    const result = await request('/schedule-settings');

    expect(result.code).toBe(status);
    expect(Boolean(result.data.unsupported)).toBe(status === 501);
  }
);

test('sends exactly the original and requested schedule on stdin without a report', async () => {
  const { request, run } = setup();
  run.mockResolvedValueOnce(answer(schedule_body.settings));

  const result = await request('/schedule-settings', schedule_body);

  expect(result).toEqual({
    code: 200,
    data: { ok: true, result: schedule_body.settings }
  });
  const [[args, input]] = run.mock.calls;
  expect(args).toEqual(['--set-schedule-settings', '--json']);
  expect(JSON.parse(input)).toEqual(schedule_body);
});

test.each([
  { original: null },
  { original: { ...schedule, scheduled: false } },
  { settings: { ...schedule, auto: 'maybe' } },
  { settings: { ...schedule, interval_days: '7' } },
  { settings: { ...schedule, interval_days: 0 } },
  { settings: { ...schedule, interval_days: 91 } },
  { settings: { ...schedule, interval_days: 2.5 } },
  { settings: { ...schedule, other: 'untrusted' } },
  { args: ['--open'] }
])(
  'rejects malformed schedule data %j before calling the provider',
  async (change) => {
    const { request, run } = setup();

    const result = await request('/schedule-settings', {
      ...schedule_body,
      ...change
    });

    expect(result.code).toBe(400);
    expect(run).not.toHaveBeenCalled();
  }
);

test.each([
  ['success', answer(schedule_body.settings), 200],
  ['stale', answer({ stale: true }, 3), 409],
  ['lost response', { ...answer(null), stdout: '' }, 502],
  ['timeout', answer(schedule_body.settings, 124), 502],
  ['mismatched result', answer(schedule), 502],
  ['malformed conflict', answer({}, 3), 502]
])(
  'retires old reports and legacy cleanup eligibility on schedule %s',
  async (_label, response, status) => {
    const { request, run } = setup();
    const old_report = delayedAnswer();
    run
      .mockResolvedValueOnce(answer(correction_report))
      .mockReturnValueOnce(old_report.promise)
      .mockResolvedValueOnce(response)
      .mockResolvedValue(answer(null, 1));
    await request('/report');
    const reading = request('/report?refresh=1');

    const result = await request('/schedule-settings', schedule_body);
    old_report.resolve(answer(correction_report));
    const retired = await reading;
    const legacy = await request('/cleanup-settings', settings_body);

    expect(result.code).toBe(status);
    if (status === 409) {
      expect(result.data.stale).toBe(true);
    } else if (status === 502) {
      expect(result.data.unknown).toBe(true);
    }
    expect(retired.data.report).toBeUndefined();
    expect(legacy).toMatchObject({ code: 409, data: { stale: true } });
    expect(
      run.mock.calls.filter(([args]) => args[0] !== '--report')
    ).toHaveLength(1);
  }
);

test.each([
  ['/open', { kind: 'calibration' }],
  ['/decide', row],
  ['/tidy-learnings', tidy_original],
  ['/cleanup-settings', settings_body],
  ['/schedule-settings', schedule_body]
])('excludes a schedule write while %s is running', async (url, body) => {
  const { request, run } = setup();
  const command = delayedAnswer();
  run
    .mockResolvedValueOnce(answer(correction_report))
    .mockReturnValueOnce(command.promise);
  await request('/report');
  const first = request(String(url), body);

  const result = await request('/schedule-settings', schedule_body);
  command.resolve(answer(null, 1));
  await first;

  expect(result).toMatchObject({ code: 409, data: { busy: true } });
  expect(
    run.mock.calls.filter(([args]) => args[0] !== '--report')
  ).toHaveLength(1);
});

test('excludes other mutations and stale schedule reads through a schedule write', async () => {
  const { request, run } = setup();
  const previous = delayedAnswer();
  const command = delayedAnswer();
  run
    .mockReturnValueOnce(previous.promise)
    .mockReturnValueOnce(command.promise);
  const reading = request('/schedule-settings');
  const first = request('/schedule-settings', schedule_body);

  const blocked = Promise.all([
    request('/open', { kind: 'calibration' }),
    request('/decide', row),
    request('/tidy-learnings', tidy_original),
    request('/cleanup-settings', settings_body),
    request('/schedule-settings')
  ]);
  command.resolve(answer(schedule_body.settings));
  await first;
  previous.resolve(answer(schedule));

  for (const result of [...(await blocked), await reading]) {
    expect(result).toMatchObject({ code: 409, data: { busy: true } });
  }
  expect(
    run.mock.calls.filter(([args]) => args[0] !== '--report')
  ).toHaveLength(2);
});

test('runs tidy with fixed arguments after checking the source values', async () => {
  const { request, run } = setup();
  run
    .mockResolvedValueOnce(answer(correction_report))
    .mockResolvedValueOnce(answer(tidy_result));
  await request('/report');

  const response = await request('/tidy-learnings', tidy_original);

  expect(response).toEqual({
    code: 200,
    data: { ok: true, result: tidy_result }
  });
  expect(run.mock.calls.filter(([args]) => args[0] !== '--report')).toEqual([
    [['--tidy-learnings', '--json']]
  ]);
});

test('saves a changed interval while automatic cleanup stays off', async () => {
  const { request, run } = setup();
  const saved = { auto: 'off', interval_days: 21 };
  run
    .mockResolvedValueOnce(answer(correction_report))
    .mockResolvedValueOnce(answer(saved));
  await request('/report');

  const response = await request('/cleanup-settings', settings_body);

  expect(response).toEqual({ code: 200, data: { ok: true, result: saved } });
  expect(run.mock.calls.filter(([args]) => args[0] !== '--report')).toEqual([
    [['--set-cleanup', 'auto=off', 'interval_days=21']]
  ]);
});

test.each([0, 91, 1.5, '7'])(
  'rejects an invalid cleanup interval %s',
  async (interval_days) => {
    const { request, run } = setup();

    const result = await request('/cleanup-settings', {
      ...settings_body,
      interval_days
    });

    expect(result.code).toBe(400);
    expect(run).not.toHaveBeenCalled();
  }
);

test.each([
  ['/tidy-learnings', { lines: 5 }],
  ['/tidy-learnings', { lines: '5', last_tidy: null }],
  ['/cleanup-settings', { ...settings_body, auto: 'yes' }],
  ['/cleanup-settings', { ...settings_body, original: null }]
])('rejects a malformed body on %s', async (path, body) => {
  const { request, run } = setup();

  const result = await request(path, body);

  expect(result.code).toBe(400);
  expect(run).not.toHaveBeenCalled();
});

test.each([
  ['/tidy-learnings', { ...tidy_original, lines: 4 }],
  ['/tidy-learnings', { ...tidy_original, last_tidy: '2026-12-09T12:00:00Z' }],
  [
    '/cleanup-settings',
    { ...settings_body, original: { auto: 'on', interval_days: 7 } }
  ],
  [
    '/cleanup-settings',
    { ...settings_body, original: { auto: 'off', interval_days: 21 } }
  ]
])('rejects a changed source value on %s', async (path, body) => {
  const { request, run } = setup();
  run.mockResolvedValue(answer(correction_report));
  await request('/report');

  const result = await request(path, body);

  expect(result).toMatchObject({ code: 409, data: { stale: true } });
  expect(run.mock.calls).toEqual([[['--report', '--json']]]);
});

test.each([
  ['/tidy-learnings', tidy_original],
  ['/cleanup-settings', settings_body]
])('rejects confirmation on a legacy report on %s', async (path, body) => {
  const { request, run } = setup();
  await request('/report');

  const result = await request(path, body);

  expect(result).toMatchObject({ code: 409, data: { stale: true } });
  expect(run).toHaveBeenCalledTimes(1);
});

test('rejects confirmation after five minutes', async () => {
  vi.useFakeTimers();
  const { request, run } = setup();
  run.mockResolvedValue(answer(correction_report));
  await request('/report');
  vi.setSystemTime(Date.now() + 300_000);

  const result = await request('/tidy-learnings', tidy_original);

  expect(result).toMatchObject({ code: 409, data: { stale: true } });
  expect(run).toHaveBeenCalledTimes(1);
});

test('retires write eligibility when a fresh read fails', async () => {
  const { request, run } = setup();
  run
    .mockResolvedValueOnce(answer(correction_report))
    .mockResolvedValueOnce(answer(null, 1));
  await request('/report');
  await request('/report?refresh=1');

  const result = await request('/tidy-learnings', tidy_original);

  expect(result).toMatchObject({ code: 409, data: { stale: true } });
  expect(run).toHaveBeenCalledTimes(2);
});

test('rejects both duplicate tidy and cross-operation writes while a client is running tidy', async () => {
  const { request, run } = setup();
  const command = delayedAnswer();
  run.mockResolvedValue(answer(correction_report));
  await request('/report');
  run.mockReturnValueOnce(command.promise);

  const first = request('/tidy-learnings', tidy_original);
  const duplicate = await request('/tidy-learnings', tidy_original);
  const settings = await request('/cleanup-settings', settings_body);
  command.resolve(answer(tidy_result));
  await first;

  expect([duplicate, settings]).toEqual([
    { code: 409, data: { ok: false, busy: true } },
    { code: 409, data: { ok: false, busy: true } }
  ]);
  expect(
    run.mock.calls.filter(([args]) => args[0] !== '--report')
  ).toHaveLength(1);
});

test('prevents old and during-write reads from restoring an eligible pre-write report', async () => {
  const { request, run } = setup();
  const previous_read = delayedAnswer();
  const command = delayedAnswer();
  const next_read = delayedAnswer();
  run.mockResolvedValueOnce(answer(correction_report));
  await request('/report');
  run
    .mockReturnValueOnce(previous_read.promise)
    .mockReturnValueOnce(command.promise)
    .mockReturnValueOnce(next_read.promise);

  const old = request('/report?refresh=1');
  const write = request('/tidy-learnings', tidy_original);
  const during = await request('/report?refresh=1');
  command.resolve(answer(tidy_result));
  await write;
  const stale = await request('/tidy-learnings', tidy_original);
  const latest = request('/report');
  const updated = {
    ...tidy_original,
    lines: 3,
    last_tidy: '2026-12-09T12:00:00Z'
  };
  next_read.resolve(answer({ ...correction_report, learnings: updated }));
  const after = await latest;
  previous_read.resolve(answer(correction_report));

  expect(during.data.state).toBe('busy');
  expect(stale.data.stale).toBe(true);
  expect(after.data.report.learnings).toEqual(updated);
  expect((await old).data.report.learnings).toEqual(updated);
  expect(run.mock.calls).toEqual([
    [['--report', '--json']],
    [['--report', '--json']],
    [['--tidy-learnings', '--json']],
    [['--report', '--json']]
  ]);
});

test('returns a valid zero-change tidy result without a copy', async () => {
  const { request, run } = setup();
  const result = {
    before: 5,
    after: 5,
    merged: 0,
    moved: 0,
    rule_candidates: 0,
    archive: null
  };
  run
    .mockResolvedValueOnce(answer(correction_report))
    .mockResolvedValueOnce(answer(result));
  await request('/report');

  const response = await request('/tidy-learnings', tidy_original);

  expect(response.data).toEqual({ ok: true, result });
});

test.each([
  ['exit failure', answer(tidy_result, 1)],
  ['timeout', answer(tidy_result, 124)],
  ['broken JSON', { ...answer(null), stdout: '{' }],
  ['negative count', answer({ ...tidy_result, moved: -1 })],
  ['fractional count', answer({ ...tidy_result, merged: 0.5 })],
  ['missing count', answer({ ...tidy_result, rule_candidates: undefined })],
  ['invalid archive', answer({ ...tidy_result, archive: 1 })]
])(
  'invalidates the report for an unknown tidy result from %s',
  async (_label, response) => {
    const { request, run } = setup();
    run
      .mockResolvedValueOnce(answer(correction_report))
      .mockResolvedValueOnce(response);
    await request('/report');

    const result = await request('/tidy-learnings', tidy_original);

    expect(result).toEqual({ code: 502, data: { ok: false, unknown: true } });
    expect(run.mock.calls).toEqual([
      [['--report', '--json']],
      [['--tidy-learnings', '--json']],
      [['--report', '--json']]
    ]);
  }
);

test.each([
  { auto: 'on', interval_days: 21 },
  { auto: 'off', interval_days: 7 }
])('rejects a settings result different from the request', async (saved) => {
  const { request, run } = setup();
  run
    .mockResolvedValueOnce(answer(correction_report))
    .mockResolvedValueOnce(answer(saved));
  await request('/report');

  const response = await request('/cleanup-settings', settings_body);

  expect(response).toEqual({ code: 502, data: { ok: false, unknown: true } });
});
