import { afterEach, expect, test, vi } from 'vitest';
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
      is: () => headers['Content-Type'] !== 'text/plain',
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
test.each(['/open', '/decide'])('guards writes on %s', async (url) => {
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
