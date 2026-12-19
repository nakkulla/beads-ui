import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { gradeEdit, gradeRequest } from '../../test/controller-grade.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';

beforeEach((context) => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'controller-grade-'));
  vi.stubEnv('XDG_STATE_HOME', dir);
  context.onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    removeTempDir(dir);
  });
});

async function snapshot() {
  const reply = await gradeRequest();
  expect(reply).toMatchObject({
    ok: true,
    payload: { snapshot: { version: 1 } }
  });
  return reply.payload.snapshot;
}

test('U1 serializes two editors at the same revision and persists reset across connections', async () => {
  const table = await snapshot();
  const rows = {
    ...table.capabilities.defaults,
    simple: { model: 'deep', effort: 'high' }
  };

  const replies = await Promise.all([
    gradeRequest(gradeEdit(table, rows)),
    gradeRequest(gradeEdit(table, rows))
  ]);
  const changed = await snapshot();
  const reset = await gradeRequest(gradeEdit(changed, null));

  expect(table).toMatchObject({ revision: 0, rows: null });
  expect(replies.filter((reply) => reply.ok)).toHaveLength(1);
  expect(replies.find((reply) => !reply.ok)?.error).toMatchObject({
    code: 'conflict',
    details: { snapshot: changed }
  });
  expect(changed).toMatchObject({ revision: 1, rows });
  expect(reset.ok).toBe(true);
  expect(await snapshot()).toMatchObject({ revision: 2, rows: null });
});

test('U1 refuses a read-only connection and an obsolete contract before writing', async () => {
  const table = await snapshot();
  const payload = gradeEdit(table, table.capabilities.defaults);

  const denied = await gradeRequest(payload, true);
  const stale = await gradeRequest({
    ...payload,
    contract_digest: '0'.repeat(64)
  });

  expect(denied.error.code).toBe('read_only');
  expect(stale.error.code).toBe('conflict');
  expect(await snapshot()).toEqual(table);
});

test('U1 rejects invalid, incomplete and extended rows and envelopes', async () => {
  const table = await snapshot();
  const rows = table.capabilities.defaults;
  const payload = gradeEdit(table, rows);

  for (const patch of [
    { version: 2 },
    { rows: [] },
    { rows: { ...rows, expert: undefined } },
    { rows: { ...rows, extra: rows.simple } },
    { rows: { ...rows, simple: { ...rows.simple, model: 'astra' } } },
    { rows: { ...rows, simple: { ...rows.simple, effort: 'ultra' } } },
    { rows: { ...rows, simple: { ...rows.simple, other: true } } },
    { other: true }
  ]) {
    const reply = await gradeRequest({ ...payload, ...patch });

    expect(reply.error.code).toBe('invalid_controller_grade_table');
  }
  expect(await snapshot()).toEqual(table);
});

test('U1 preserves the last document after a failed atomic replacement', async () => {
  const table = await snapshot();
  await gradeRequest(gradeEdit(table, table.capabilities.defaults));
  const prior = await snapshot();
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
    throw Error('disk full');
  });

  const reply = await gradeRequest(gradeEdit(prior, null));

  expect(reply.error.code).toBe('write_failed');
  expect(await snapshot()).toEqual(prior);
});

test('U1 keeps a damaged document intact and exposes the fallback', async () => {
  const table = await snapshot();
  const file = join(
    String(process.env.XDG_STATE_HOME),
    'bdui',
    'controller-grade-table.json'
  );
  fs.mkdirSync(join(file, '..'), { recursive: true });
  fs.writeFileSync(file, '{');

  const damaged = await snapshot();
  const reply = await gradeRequest(
    gradeEdit(table, table.capabilities.defaults)
  );

  expect(damaged).toMatchObject({ error: 'read_failed', revision: null });
  expect(reply.ok).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe('{');
});
