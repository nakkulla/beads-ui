import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createMaintenanceRoutes } from '../../../server/routes/maintenance.js';
import { createMaintenanceView } from './index.js';

const item = 'dotfiles-example#2';
const revision = '012345abcdef';
const amended = 'abcdef123456';
const missing = {
  item,
  revision,
  kind: '예산 정리',
  days: 1,
  plain: '대상 파일 정리',
  body: '대상: a.js',
  missing_fields: ['검증'],
  approve_block_reason: '재료 부족',
  amendment_eligible: true
};
const evidence = {
  item,
  revision,
  target: ['a.js'],
  repo: 'example',
  base: '1'.repeat(40),
  result: 'target_absent',
  digest: 'a'.repeat(64)
};

/** @param {ReturnType<typeof createMaintenanceRoutes>} router */
function routeFetch(router) {
  vi.stubGlobal(
    'fetch',
    (/** @type {string} */ url, /** @type {RequestInit} */ init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('Host', 'localhost');
      headers.set('Origin', 'http://localhost');
      const req = {
        url: url.replace(/^\/api\/maintenance/, ''),
        method: init.method ?? 'GET',
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        query: Object.fromEntries(
          new URL(url, 'http://localhost').searchParams
        ),
        is: (/** @type {string} */ type) =>
          headers.get('Content-Type') === type,
        get: (/** @type {string} */ key) => headers.get(key) ?? undefined
      };
      return new Promise((resolve) => {
        let status = 200;
        const res = {
          status(/** @type {number} */ code) {
            status = code;
            return this;
          },
          json(/** @type {unknown} */ data) {
            resolve(Response.json(data, { status }));
          },
          sendStatus(/** @type {number} */ code) {
            resolve(new Response(null, { status: code }));
          }
        };
        router(/** @type {any} */ (req), /** @type {any} */ (res), () =>
          res.sendStatus(404)
        );
      });
    }
  );
}

/** @param {boolean} absent */
async function setup(absent) {
  /** @type {any[]} */
  let pending = [absent ? { ...missing, stale_evidence: evidence } : missing];
  /** @type {object[]} */
  const stale_decisions = [];
  /** @type {object[]} */
  const fixes = [];
  /** @type {string[][]} */
  const commands = [];
  /**
   * @param {object} data
   * @param {number} code
   */
  function answer(data, code = 0) {
    return { code, stdout: JSON.stringify(data), stderr: '' };
  }
  /** @param {string[]} args */
  async function run(args) {
    if (args[0] === '--report') {
      return answer({
        schema_version: 1,
        decision_version: 1,
        amendment_version: 1,
        pending_approvals: pending,
        stale_decisions,
        effect: { fixes }
      });
    }
    if (args[0] === '--schedule-settings') {
      return answer({ scheduled: 'on', auto: 'off', interval_days: 7 });
    }
    commands.push(args);
    if (
      !pending.length ||
      args[3] !== item ||
      args[5] !== pending[0].revision
    ) {
      return answer({ item, status: 'conflict', reason: '판본 변경' }, 1);
    }
    if (args[0] === '--open' && args[1] === 'amendment') {
      return answer({ item, status: 'opened', revision, session_ref: 'tab-5' });
    }
    if (args[0] === '--decide' && args[1] === 'approve') {
      const bead_id = 'dotfiles-fix';
      fixes.push({ bead_id });
      pending = [];
      return answer({ item, status: 'approved', bead_id });
    }
    if (
      args[0] === '--decide' &&
      args[1] === 'stale' &&
      absent &&
      args[7] === evidence.digest
    ) {
      const record = { item, revision, evidence_digest: evidence.digest };
      stale_decisions.push({ ...record, evidence, source: 'tab' });
      pending = [];
      return answer({ ...record, status: 'stale' });
    }
    return answer({ status: 'error', item, reason: '인자 오류' }, 2);
  }
  routeFetch(createMaintenanceRoutes(run, () => ({})));
  const root = document.createElement('div');
  const view = createMaintenanceView(root, {
    gotoIssue: vi.fn(),
    switchWorkspace: vi.fn(),
    getWorkspacePath: () => undefined
  });
  onTestFinished(() => {
    view.pause();
    vi.unstubAllGlobals();
  });
  /** @param {string} label */
  function click(label) {
    const button = Array.from(root.querySelectorAll('button')).find(
      (b) => b.textContent.trim() === label
    );
    expect(button?.disabled, label).toBe(false);
    button?.click();
  }
  view.load();
  await vi.waitFor(() => expect(root.textContent).toContain(item));
  return {
    root,
    click,
    commands,
    fixes,
    saveAmendment() {
      pending = [
        {
          item,
          kind: missing.kind,
          days: 1,
          plain: missing.plain,
          revision: amended,
          previous_revision: revision,
          previous_body: missing.body,
          body: missing.body + '\n검증: npm test'
        }
      ];
    }
  };
}

describe('amend_roundtrip', () => {
  test('approves the saved revision once after reviewing the amendment', async () => {
    const { root, click, commands, fixes, saveAmendment } = await setup(false);
    expect(root.textContent).toContain('승인 재료 부족: 검증');

    click('보완 세션 열기');
    await vi.waitFor(() => expect(root.textContent).toContain('tab-5'));
    expect(commands).toEqual([
      ['--open', 'amendment', '--item', item, '--revision', revision, '--json']
    ]);
    saveAmendment();
    click('새로고침');
    await vi.waitFor(() =>
      expect(root.querySelector('ins')?.textContent).toBe('검증: npm test')
    );
    expect(root.textContent).toContain(amended);
    click('승인');
    expect(commands).toHaveLength(1);
    click('확정');

    await vi.waitFor(() => expect(root.textContent).toContain('승인됨'));
    expect(commands.slice(1)).toEqual([
      ['--decide', 'approve', '--item', item, '--revision', amended, '--json']
    ]);
    expect(fixes).toHaveLength(1);
  });

  test('records an absent target separately without creating a fix', async () => {
    const { root, click, commands, fixes } = await setup(true);
    expect(root.textContent).toContain('대상 없음');

    click('대상 사라짐 정리');
    expect(commands).toEqual([]);
    click('확정');

    await vi.waitFor(() =>
      expect(root.textContent).toContain('대상 사라짐 정리 1건')
    );
    expect(root.querySelector('.maintenance-report__approval')).toBeNull();
    expect(root.textContent).toContain(item);
    expect(root.textContent).toContain(revision);
    expect(commands).toEqual([
      [
        '--decide',
        'stale',
        '--item',
        item,
        '--revision',
        revision,
        '--evidence',
        evidence.digest,
        '--json'
      ]
    ]);
    expect(fixes).toHaveLength(0);
  });
});
