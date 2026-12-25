import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { digest, privateRecord } from './verification-queue.js';

test('records a click once and skips first checks, retries and unrelated results', async () => {
  const { saveManualVerification } =
    await import('./verification-operations.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-verification-'));
  onTestFinished(() => removeTempDir(home));
  const repo_id = process.cwd();
  const op = {
    source: 'manual',
    kind: 'verify',
    repo_id,
    attempt_id: 'new',
    target_sha: 'a'.repeat(40),
    target_tree: 'b'.repeat(40),
    verify_stage: 'post_merge',
    target_base: 'main',
    deploy_worktree: repo_id
  };
  const previous = {
    ...op,
    source: 'automatic',
    state: 'failed',
    attempt_id: 'old',
    target_sha: 'c'.repeat(40),
    finished_at: 123,
    exit_code: 1
  };
  const file = path.join(
    home,
    '.local/state/bdui/verification-v1/manual-' + digest('click')
  );
  const save = (/** @type {any} */ prior) =>
    saveManualVerification(home, 'click', op, { prior });

  saveManualVerification(
    home,
    'click',
    { ...op, retry: { consumed_key: 'used' } },
    { previous }
  );
  expect(privateRecord(file)).toBeNull();
  for (const prior of [
    null,
    { ...previous, state: 'succeeded', exit_code: 0 },
    { ...previous, signal: 'SIGTERM' },
    { ...previous, exit_code: 124 },
    { ...previous, cancel_request: {} },
    { ...previous, target_base: 'side' },
    { ...previous, verify_stage: 'pre_merge' }
  ]) {
    save(prior);
    expect(privateRecord(file)).toBeNull();
  }
  save(previous);
  save({ ...previous, finished_at: 456 });

  expect(privateRecord(file)).toMatchObject({
    source: 'ui',
    approval_id: 'click',
    approved: true,
    request: {
      request_id: 'click',
      attempt_id: 'new',
      owner: 'new',
      bead_id: null
    },
    previous: { request_id: 'prior', finished_at: 123, exit_code: 1 }
  });
});
