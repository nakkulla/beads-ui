import { describe, expect, test, vi } from 'vitest';
import { createRepoPane } from './repo-pane.js';
import { createSettingsTransport } from './save-confirmation.js';

test.each([
  { values: {}, on: true, expected: false },
  { values: { authoring_auto_placement: false }, on: false, expected: null }
])(
  'toggles automatic placement from $values',
  async ({ values, on, expected }) => {
    const host = document.createElement('div');
    const transport = vi.fn().mockResolvedValue({ values });
    const pane = createRepoPane(host, {
      root_dir: '/repo',
      transport,
      stateRow: () => ({ slots: 1, revision: 1 }),
      pipelineItem: () => null,
      adopted: () => null,
      onQueueAdopt: vi.fn(),
      onOpenRepoOps: vi.fn()
    });

    try {
      await pane.load();
      const group = host.querySelector(
        '[data-seam="authoring-auto-placement"]'
      );
      const active = group?.querySelector('[aria-pressed="true"]');
      const other = group?.querySelector('button[aria-pressed="false"]');
      other?.dispatchEvent(new MouseEvent('click'));
      await Promise.resolve();

      expect(active?.getAttribute('data-value')).toBe(String(on));
      expect(transport).toHaveBeenCalledWith('set-session-defaults', {
        root_dir: '/repo',
        values: { authoring_auto_placement: expected }
      });
    } finally {
      pane.destroy();
    }
  }
);

test('opens a finished manual run inside settings after switching repositories', () => {
  const dialog = document.createElement('dialog');
  const host = document.createElement('div');
  dialog.append(host);
  document.body.append(dialog);
  const get = vi.fn(async () => Response.json({ error: 'log_missing' }));
  vi.stubGlobal('fetch', get);
  const options = {
    transport: vi.fn(),
    stateRow: () => null,
    adopted: () => null,
    onQueueAdopt: vi.fn(),
    onOpenRepoOps: vi.fn(),
    pipelineItem: () => ({
      workspace_info: { repo_ops: { status: 'resolved', repo_id: '/repo' } },
      repo_operations: [
        {
          operation_id: 'verify-1',
          source: 'manual',
          kind: 'verify',
          repo_id: '/repo',
          state: 'succeeded',
          log_path: '/logs/check'
        }
      ]
    })
  };
  const previous = createRepoPane(host, { ...options, root_dir: '/old' });
  previous.render();
  previous.destroy();
  const pane = createRepoPane(host, { ...options, root_dir: '/worktree' });
  try {
    pane.render();
    host.querySelector('details')?.setAttribute('open', '');
    host
      .querySelector('button[data-log-id="verify-1"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(dialog.querySelector('.repo-ops-log-viewer')).not.toBeNull();
    expect(get).toHaveBeenCalledExactlyOnceWith(
      '/api/repo-ops-log?workspace=%2Fworktree&source=operation&id=verify-1',
      expect.anything()
    );
    expect(host.querySelector('[role=progressbar]')).toBeNull();
    pane.destroy();
    expect(dialog.querySelector('.repo-ops-log-viewer')).toBeNull();
  } finally {
    dialog.remove();
    vi.unstubAllGlobals();
  }
});

describe('작업 중 생긴 선행·후속 (UI-ntsg §1)', () => {
  const ROOT = '/repo';
  const SAVE = 'worker-queue-set-spec-authoring-auto-open';
  const DEFAULTS = {
    root_dir: ROOT,
    revision: 'r1',
    values: {},
    worker_url: {},
    warnings: []
  };

  /**
   * The pane over the dialog's own transport, so a reply lost on the way is
   * read back the way the real window does it.
   *
   * @param {Record<string, any>} queue - The repository's `workspaces_state` row.
   * @param {(payload: any) => any} [save] - Answers the queue switch.
   * @param {Record<string, any>} [readback] - `queue_settings` of a re-read.
   */
  async function mountPane(queue, save = () => null, readback = {}) {
    const host = document.createElement('div');
    /** @type {any} */
    let adopted = null;
    const send = vi.fn(
      async (/** @type {string} */ type, /** @type {any} */ payload) => {
        if (type === SAVE) {
          return save(payload);
        }
        return {
          ...DEFAULTS,
          ...(payload.with_queue ? { queue_settings: readback } : {})
        };
      }
    );
    const notify = vi.fn();
    const pane = createRepoPane(host, {
      root_dir: ROOT,
      transport: createSettingsTransport({
        send,
        connectedRoot: () => ROOT,
        queueFor: () => queue,
        refresh: async () => null
      }),
      stateRow: () => queue,
      pipelineItem: () => null,
      adopted: () => adopted,
      onQueueAdopt: (next) => {
        adopted = next;
      },
      onOpenRepoOps: () => {},
      notify
    });
    await pane.load();
    return { host, pane, send, notify };
  }

  /**
   * @param {HTMLElement} host
   * @param {string} seam
   */
  function switchOf(host, seam) {
    const row = /** @type {HTMLElement} */ (
      host.querySelector(`[data-seam="${seam}"]`)
    );
    return {
      row,
      active: () =>
        row.querySelector('[aria-pressed="true"]')?.getAttribute('data-value'),
      /** @param {boolean} value */
      press: (value) =>
        /** @type {HTMLButtonElement} */ (
          row.querySelector(`button[data-value="${value}"]`)
        ).click()
    };
  }

  const OPEN = 'spec-authoring-auto-open';
  const PLACE = 'authoring-auto-placement';
  const SMALL = 'followup-auto-placement';

  test('draws the three switches in one group, in order', async () => {
    const { host } = await mountPane({
      revision: 3,
      spec_authoring_auto_open: true,
      spec_authoring_auto_open_effective: true
    });

    const group = host.querySelector('[data-seam="followup-automation"]');
    expect(
      group?.querySelector('.settings-dialog__group-title')?.textContent?.trim()
    ).toBe('작업 중 생긴 선행·후속');
    expect(
      Array.from(
        group?.querySelectorAll('.settings-dialog__row-label') || [],
        (label) => label.textContent?.trim()
      )
    ).toEqual([
      '스펙 작성 창 자동 열기',
      '스펙 작성 후 자동 배치',
      '작은 후속·선행 자동 배치'
    ]);
    expect(group?.textContent).toContain('그 저장소의 버튼을 따릅니다');
  });

  test.each([
    { chosen: true, effective: true, active: 'true', follows: false },
    { chosen: false, effective: false, active: 'false', follows: false },
    { chosen: null, effective: true, active: 'true', follows: true },
    { chosen: null, effective: false, active: 'false', follows: true }
  ])(
    'shows what applies now for a choice of $chosen under $effective',
    async ({ chosen, effective, active, follows }) => {
      const { host } = await mountPane({
        revision: 3,
        spec_authoring_auto_open: chosen,
        spec_authoring_auto_open_effective: effective
      });

      const open = switchOf(host, OPEN);

      expect(open.active()).toBe(active);
      expect(open.row.textContent?.includes('서버 설정을 따릅니다')).toBe(
        follows
      );
    }
  );

  test('leaves out the queue switch a server does not report', async () => {
    const { host } = await mountPane({ revision: 3 });

    expect(switchOf(host, OPEN).row).toBeNull();
    expect(switchOf(host, SMALL).row).not.toBeNull();
  });

  test('writes only the queue value from the first switch', async () => {
    const { host, send } = await mountPane(
      {
        revision: 3,
        spec_authoring_auto_open: null,
        spec_authoring_auto_open_effective: true
      },
      () => ({
        applied: true,
        queue: {
          revision: 4,
          spec_authoring_auto_open: false,
          spec_authoring_auto_open_effective: false
        }
      })
    );
    send.mockClear();

    switchOf(host, OPEN).press(false);

    await vi.waitFor(() => expect(switchOf(host, OPEN).active()).toBe('false'));
    expect(send.mock.calls).toEqual([
      [SAVE, { root_dir: ROOT, expected_revision: 3, enabled: false }]
    ]);
  });

  test.each([
    { seam: PLACE, key: 'authoring_auto_placement' },
    { seam: SMALL, key: 'followup_auto_placement' }
  ])('writes only $key from its switch', async ({ seam, key }) => {
    const { host, send } = await mountPane({
      revision: 3,
      spec_authoring_auto_open: true,
      spec_authoring_auto_open_effective: true
    });
    send.mockClear();

    switchOf(host, seam).press(false);

    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send.mock.calls).toEqual([
      [
        'set-session-defaults',
        { root_dir: ROOT, expected_revision: 'r1', values: { [key]: false } }
      ]
    ]);
  });

  test.each([
    { stored: {}, active: 'true', press: false, sent: false },
    {
      stored: { followup_auto_placement: false },
      active: 'false',
      press: true,
      sent: null
    }
  ])(
    'reads and toggles small follow-up placement from $stored',
    async ({ stored, active, press, sent }) => {
      const host = document.createElement('div');
      const transport = vi.fn().mockResolvedValue({ values: stored });
      const pane = createRepoPane(host, {
        root_dir: ROOT,
        transport,
        stateRow: () => ({ slots: 1, revision: 1 }),
        pipelineItem: () => null,
        adopted: () => null,
        onQueueAdopt: vi.fn(),
        onOpenRepoOps: vi.fn()
      });
      await pane.load();
      const before = switchOf(host, SMALL).active();

      switchOf(host, SMALL).press(press);
      await Promise.resolve();

      expect(before).toBe(active);
      expect(transport).toHaveBeenLastCalledWith('set-session-defaults', {
        root_dir: ROOT,
        values: { followup_auto_placement: sent }
      });
    }
  );

  test('shows the latest value after a conflict without sending again', async () => {
    const { host, send, notify } = await mountPane(
      {
        revision: 3,
        spec_authoring_auto_open: true,
        spec_authoring_auto_open_effective: true
      },
      () => ({
        applied: false,
        conflict: true,
        queue: {
          revision: 8,
          spec_authoring_auto_open: null,
          spec_authoring_auto_open_effective: true
        }
      })
    );

    switchOf(host, OPEN).press(false);

    await vi.waitFor(() =>
      expect(switchOf(host, OPEN).row.textContent).toContain(
        '서버 설정을 따릅니다'
      )
    );
    expect(switchOf(host, OPEN).active()).toBe('true');
    expect(send.mock.calls.filter(([type]) => type === SAVE)).toHaveLength(1);
    expect(notify).toHaveBeenCalledOnce();
  });

  test('shows what one re-read found after a lost reply', async () => {
    const { host, send, notify } = await mountPane(
      {
        revision: 3,
        spec_authoring_auto_open: true,
        spec_authoring_auto_open_effective: true
      },
      () => {
        throw new Error('ws disconnected');
      },
      {
        revision: 4,
        spec_authoring_auto_open: false,
        spec_authoring_auto_open_effective: false
      }
    );
    send.mockClear();

    switchOf(host, OPEN).press(false);

    await vi.waitFor(() => expect(switchOf(host, OPEN).active()).toBe('false'));
    expect(send.mock.calls.map(([type]) => type)).toEqual([
      SAVE,
      'get-session-defaults'
    ]);
    expect(notify).not.toHaveBeenCalled();
  });

  test('keeps the shown value when the re-read fails too', async () => {
    const { host, notify } = await mountPane(
      {
        revision: 3,
        spec_authoring_auto_open: true,
        spec_authoring_auto_open_effective: true
      },
      () => {
        throw new Error('ws disconnected');
      },
      { revision: 1 }
    );

    switchOf(host, OPEN).press(false);

    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(switchOf(host, OPEN).active()).toBe('true');
  });

  test('drops a reply that lands after the window moved on', async () => {
    /** @type {(reply: any) => void} */
    let answer = () => {};
    const { host, pane, notify } = await mountPane(
      {
        revision: 3,
        spec_authoring_auto_open: true,
        spec_authoring_auto_open_effective: true
      },
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    switchOf(host, OPEN).press(false);
    pane.destroy();

    answer({ applied: false, conflict: true, queue: { revision: 8 } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(notify).not.toHaveBeenCalled();
    expect(host.textContent?.trim()).toBe('');
  });
});
