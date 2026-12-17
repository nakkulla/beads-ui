import { describe, expect, test, vi } from 'vitest';
import { createWorkspacePicker } from './workspace-picker.js';

/**
 * @param {any} workspace
 */
function makeStore(workspace, view = 'worker') {
  return {
    state: { workspace, view },
    getState() {
      return this.state;
    },
    /** @param {(state: any) => void} fn */
    subscribe(fn) {
      this._listener = fn;
      return () => void 0;
    },
    _listener: /** @type {(state: any) => void} */ (() => {})
  };
}

describe('views/workspace-picker', () => {
  test.each(['switch', 'pull'])(
    'feedback lifetime ends busy after a delayed workspace %s and accepts its late reply',
    async (kind) => {
      vi.useFakeTimers();
      const mount = document.createElement('div');
      const store = makeStore({
        current: { path: '/a' },
        available: [{ path: '/a' }, { path: '/b' }]
      });
      /** @type {()=>void} */
      let finish = () => {};
      const send = vi.fn(
        () =>
          new Promise(
            /** @param {(value:void)=>void} resolve */ (resolve) => {
              finish = resolve;
            }
          )
      );
      const picker = createWorkspacePicker(mount, store, send, send);
      const select = /** @type {HTMLSelectElement} */ (
        mount.querySelector('select')
      );
      const pull = /** @type {HTMLButtonElement} */ (
        mount.querySelector('.workspace-picker__git-pull-button')
      );
      try {
        if (kind === 'switch') {
          select.value = '/b';
          select.dispatchEvent(new Event('change'));
        } else {
          pull.click();
        }
        vi.advanceTimersByTime(30000);
        const delayed = mount.textContent;
        const busy = (kind === 'switch' ? select : pull).getAttribute(
          'aria-busy'
        );
        finish();
        await vi.advanceTimersByTimeAsync(0);

        expect(busy).not.toBe('true');
        expect(delayed).toContain('확인하지 못');
        expect(mount.textContent).not.toContain('확인하지 못');
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        picker.destroy();
        vi.useRealTimers();
      }
    }
  );
  test('forwards a same-workspace selection from Monitor', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore(
      {
        current: { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        available: [
          { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
          { path: '/repo-b', database: '/repo-b/.beads/ui.db' }
        ]
      },
      'monitor'
    );
    const onWorkspaceChange = vi.fn(async () => {});
    createWorkspacePicker(mount, /** @type {any} */ (store), onWorkspaceChange);

    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('.workspace-picker__select')
    );
    expect(select.value).toBe('');

    select.value = '/repo-a';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();

    expect(onWorkspaceChange).toHaveBeenCalledWith('/repo-a');
  });

  test('renders a real project choice from Monitor with one visible workspace', () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore(
      {
        current: { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        available: [{ path: '/repo-a', database: '/repo-a/.beads/ui.db' }]
      },
      'monitor'
    );

    createWorkspacePicker(mount, /** @type {any} */ (store), vi.fn());

    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('.workspace-picker__select')
    );
    expect(select.value).toBe('');
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      '',
      '/repo-a'
    ]);
  });

  test('restores the Monitor placeholder after rejection and forwards the same retry', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore(
      {
        current: { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        available: [
          { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
          { path: '/repo-b', database: '/repo-b/.beads/ui.db' }
        ]
      },
      'monitor'
    );
    const onWorkspaceChange = vi.fn(async () => {
      throw new Error('switch rejected');
    });
    createWorkspacePicker(mount, /** @type {any} */ (store), onWorkspaceChange);
    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('.workspace-picker__select')
    );

    select.value = '/repo-b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(select.value).toBe('');

    select.value = '/repo-b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(onWorkspaceChange).toHaveBeenCalledTimes(2);
    expect(select.value).toBe('');
  });

  test('restores the current workspace after rejection outside Monitor', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
      available: [
        { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        { path: '/repo-b', database: '/repo-b/.beads/ui.db' }
      ]
    });
    const onWorkspaceChange = vi.fn(async () => {
      throw new Error('switch rejected');
    });
    createWorkspacePicker(mount, /** @type {any} */ (store), onWorkspaceChange);
    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('.workspace-picker__select')
    );

    select.value = '/repo-b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(onWorkspaceChange).toHaveBeenCalledWith('/repo-b');
    expect(select.value).toBe('/repo-a');
  });

  test('ignores a same-workspace selection outside Monitor', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
      available: [
        { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        { path: '/repo-b', database: '/repo-b/.beads/ui.db' }
      ]
    });
    const onWorkspaceChange = vi.fn(async () => {});
    createWorkspacePicker(mount, /** @type {any} */ (store), onWorkspaceChange);

    /** @type {HTMLSelectElement} */ (
      mount.querySelector('.workspace-picker__select')
    ).dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();

    expect(onWorkspaceChange).not.toHaveBeenCalled();
  });

  test('renders Git Pull icon button for a single current workspace and calls git-pull handler', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
      available: [{ path: '/repo-a', database: '/repo-a/.beads/ui.db' }]
    });
    const onWorkspaceChange = vi.fn();
    const onWorkspaceGitPull = vi.fn(async () => {});

    createWorkspacePicker(
      mount,
      /** @type {any} */ (store),
      onWorkspaceChange,
      onWorkspaceGitPull
    );

    const label = mount.querySelector('.workspace-picker__label');
    const gitPullButton = /** @type {HTMLButtonElement} */ (
      mount.querySelector('.workspace-picker__git-pull-button')
    );

    // Sync is gone entirely.
    expect(mount.querySelector('.workspace-picker__sync-button')).toBeNull();
    expect(label?.textContent).toBe('repo-a');
    expect(gitPullButton).not.toBeNull();
    // Icon-only: the accessible name lives on aria-label, not the text.
    expect(gitPullButton.getAttribute('aria-label')).toBe('Git Pull');
    expect(gitPullButton.textContent?.trim()).toBe('⬇');

    gitPullButton.click();
    await Promise.resolve();

    expect(onWorkspaceChange).not.toHaveBeenCalled();
    expect(onWorkspaceGitPull).toHaveBeenCalledWith('/repo-a');
  });

  test('shows in-flight state while git pull is running for multiple workspaces', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: { path: '/repo-b', database: '/repo-b/.beads/ui.db' },
      available: [
        { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        { path: '/repo-b', database: '/repo-b/.beads/ui.db' }
      ]
    });
    const onWorkspaceChange = vi.fn();
    /** @type {() => void} */
    let resolvePull = () => {};
    const onWorkspaceGitPull = vi.fn(
      () =>
        /** @type {Promise<void>} */ (
          new Promise((resolve) => {
            resolvePull = () => resolve();
          })
        )
    );

    createWorkspacePicker(
      mount,
      /** @type {any} */ (store),
      onWorkspaceChange,
      onWorkspaceGitPull
    );

    const gitPullButton = /** @type {HTMLButtonElement} */ (
      mount.querySelector('.workspace-picker__git-pull-button')
    );
    const select = /** @type {HTMLSelectElement} */ (
      mount.querySelector('.workspace-picker__select')
    );

    gitPullButton.click();
    await Promise.resolve();

    expect(onWorkspaceGitPull).toHaveBeenCalledWith('/repo-b');
    expect(onWorkspaceChange).not.toHaveBeenCalled();
    expect(gitPullButton.disabled).toBe(true);
    expect(select.disabled).toBe(true);
    expect(mount.querySelector('.workspace-picker__loading')).not.toBeNull();

    resolvePull();
    await Promise.resolve();
    await Promise.resolve();

    expect(gitPullButton.disabled).toBe(false);
    expect(select.disabled).toBe(false);
    expect(mount.querySelector('.workspace-picker__loading')).toBeNull();
  });

  test('falls back to first available workspace when current workspace is absent', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: null,
      available: [{ path: '/repo-a', database: '/repo-a/.beads/ui.db' }]
    });
    const onWorkspaceChange = vi.fn();
    const onWorkspaceGitPull = vi.fn(async () => {});

    createWorkspacePicker(
      mount,
      /** @type {any} */ (store),
      onWorkspaceChange,
      onWorkspaceGitPull
    );

    const gitPullButton = /** @type {HTMLButtonElement} */ (
      mount.querySelector('.workspace-picker__git-pull-button')
    );

    gitPullButton.click();
    await Promise.resolve();

    expect(onWorkspaceChange).not.toHaveBeenCalled();
    expect(onWorkspaceGitPull).toHaveBeenCalledWith('/repo-a');
  });
});

describe('views/workspace-picker project management (hidden workspaces)', () => {
  test('dropdown excludes hidden workspaces but always shows the current one', () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: { path: '/repo-b', database: '/repo-b/.beads/ui.db' },
      available: [
        { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        { path: '/repo-b', database: '/repo-b/.beads/ui.db' },
        { path: '/repo-c', database: '/repo-c/.beads/ui.db' }
      ],
      // /repo-b is hidden AND current → must still appear; /repo-a hidden → gone.
      hidden: ['/repo-a', '/repo-b']
    });

    createWorkspacePicker(mount, /** @type {any} */ (store), vi.fn());

    const options = Array.from(
      mount.querySelectorAll('.workspace-picker__select option')
    ).map((o) => o.getAttribute('value'));
    expect(options).toEqual(['/repo-b', '/repo-c']);
  });

  test('프로젝트 관리 popover lists every available workspace with checkbox state', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: { path: '/repo-b', database: '/repo-b/.beads/ui.db' },
      available: [
        { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        { path: '/repo-b', database: '/repo-b/.beads/ui.db' }
      ],
      hidden: ['/repo-a']
    });

    createWorkspacePicker(mount, /** @type {any} */ (store), vi.fn());

    // Popover is closed until the manage button is clicked.
    expect(mount.querySelector('.workspace-picker__manage-popover')).toBeNull();

    const manageButton = /** @type {HTMLButtonElement} */ (
      mount.querySelector('.workspace-picker__manage-button')
    );
    expect(manageButton).not.toBeNull();
    manageButton.click();
    await Promise.resolve();

    const checkboxes = Array.from(
      mount.querySelectorAll(
        '.workspace-picker__manage-popover input[type="checkbox"]'
      )
    ).map((el) => /** @type {HTMLInputElement} */ (el));
    expect(checkboxes.length).toBe(2);
    // Checked = visible. /repo-a hidden → unchecked; /repo-b visible → checked.
    const byPath = new Map(checkboxes.map((c) => [c.value, c.checked]));
    expect(byPath.get('/repo-a')).toBe(false);
    expect(byPath.get('/repo-b')).toBe(true);
  });

  test('toggling a checkbox calls onWorkspaceVisibilityChange with the new visibility', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: { path: '/repo-b', database: '/repo-b/.beads/ui.db' },
      available: [
        { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        { path: '/repo-b', database: '/repo-b/.beads/ui.db' }
      ],
      hidden: []
    });
    const onVisibility = vi.fn(async () => {});

    createWorkspacePicker(
      mount,
      /** @type {any} */ (store),
      vi.fn(),
      undefined,
      onVisibility
    );

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.workspace-picker__manage-button')
    ).click();
    await Promise.resolve();

    const repoBCheckbox = /** @type {HTMLInputElement} */ (
      mount.querySelector(
        '.workspace-picker__manage-popover input[value="/repo-b"]'
      )
    );
    // Unchecking a currently-visible workspace hides it → visible=false.
    repoBCheckbox.checked = false;
    repoBCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();

    expect(onVisibility).toHaveBeenCalledWith('/repo-b', false);
  });

  test('popover closes on Escape', async () => {
    document.body.innerHTML = '<div id="mount"></div>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
      available: [
        { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        { path: '/repo-b', database: '/repo-b/.beads/ui.db' }
      ],
      hidden: []
    });

    createWorkspacePicker(mount, /** @type {any} */ (store), vi.fn());

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.workspace-picker__manage-button')
    ).click();
    await Promise.resolve();
    expect(
      mount.querySelector('.workspace-picker__manage-popover')
    ).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await Promise.resolve();
    expect(mount.querySelector('.workspace-picker__manage-popover')).toBeNull();
  });

  test('popover closes on outside click', async () => {
    document.body.innerHTML =
      '<div id="mount"></div><button id="outside">out</button>';
    const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
    const store = makeStore({
      current: { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
      available: [
        { path: '/repo-a', database: '/repo-a/.beads/ui.db' },
        { path: '/repo-b', database: '/repo-b/.beads/ui.db' }
      ],
      hidden: []
    });

    createWorkspacePicker(mount, /** @type {any} */ (store), vi.fn());

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.workspace-picker__manage-button')
    ).click();
    await Promise.resolve();
    expect(
      mount.querySelector('.workspace-picker__manage-popover')
    ).not.toBeNull();

    const outside = /** @type {HTMLElement} */ (
      document.getElementById('outside')
    );
    outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await Promise.resolve();
    expect(mount.querySelector('.workspace-picker__manage-popover')).toBeNull();
  });
});
