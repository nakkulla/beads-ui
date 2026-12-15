import { expect, test, vi } from 'vitest';
import { createRepoPane } from './repo-pane.js';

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
