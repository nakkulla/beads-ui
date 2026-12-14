/**
 * Run with a private compareIssueIndex export and the matching baseline
 * compare-snapshot. Read data files only. No Worker runtime or bd requests.
 */
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { writePrivateJson } from '../server/worker/compare-evidence-store.js';
import { prepareCompareSnapshot } from '../server/worker/compare-projection.js';
import { resolveCatalog } from '../server/worker/runner-catalog.js';
import { createWorkerSessionObservationStore } from '../server/worker/session-observation.js';
import {
  beadStateDir,
  queueFilePath,
  stateRootDir
} from '../server/worker/state-paths.js';

const HASH = '7d136168b22aa68bdf0f9be183ca81d4d8328821b262670895f5b61ef82f88f0';
/** @typedef {Record<string,any>} Row */

/** @param {string[]} ids */
function assertIds(ids) {
  if (
    ids.length !== 200 ||
    new Set(ids).size !== 200 ||
    createHash('sha256')
      .update([...ids].sort().join('\n'))
      .digest('hex') !== HASH
  ) {
    throw new Error('고정 대상 200건과 목록 해시를 확인할 수 없습니다.');
  }
}

/** @param {string} file */
async function json(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

/** @param {Row} task */
function preserved(task) {
  const {
    key,
    finished_at,
    session_count,
    outcome,
    review,
    first_review,
    verify,
    duration_ms,
    usage
  } = task;
  return {
    key,
    finished_at,
    session_count,
    outcome,
    review,
    first_review,
    verify,
    duration_ms,
    usage,
    sessions: task.sessions.map((/** @type {Row} */ item) => [
      item.attempt_id,
      item.status,
      item.duration_ms,
      item.usage
    ])
  };
}

/**
 * @param {string} root
 * @param {string} bead
 * @param {Row[]} live
 * @param {number} until
 */
async function history(root, bead, live, until) {
  const dir = path.join(beadStateDir(root, bead), 'attempts');
  const names = await readdir(dir).catch((err) => {
    if (err.code === 'ENOENT') {
      return [];
    }
    throw err;
  });
  const attempts = new Map();
  for (const name of names) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const record = await json(path.join(dir, name));
    if (record.bead_id === bead) {
      attempts.set(record.attempt_id, record);
    }
  }
  for (const attempt of live) {
    if (attempt.bead_id === bead) {
      attempts.set(attempt.attempt_id, attempt);
    }
  }
  return [...attempts.values()].filter(
    (item) => item.finished_at > 0 && item.finished_at < until
  );
}

/**
 * @param {string} issues
 * @param {string} before
 * @param {string} [mockup]
 */
export async function auditCompareModels(
  issues,
  before,
  mockup = path.join(
    os.homedir(),
    'tmp',
    'mockups',
    '2026-12-14-beads-model-matrix.html'
  )
) {
  const literal = /^\s*const raw=(\[.*\]);\s*$/mu.exec(
    await readFile(mockup, 'utf8')
  );
  if (!literal) {
    throw new Error('기준 목록을 읽을 수 없습니다.');
  }
  /** @type {any[][]} */
  const raw = JSON.parse(literal[1]);
  const targets = raw.filter((item) => item[5] === '관측 기록 없음');
  assertIds(targets.map((row) => row[0]));
  if (
    targets.filter((row) => row.at(-1) === 'Worker').length !== 195 ||
    targets.filter((row) => row.at(-1) === '세션').length !== 5
  ) {
    throw new Error('원본 유형이 달라졌습니다.');
  }
  const limits = new Map(
    targets.map(([id, time]) => [
      id,
      Date.parse('2026-' + time.replace(' ', 'T') + ':00+09:00') + 60000
    ])
  );
  /** @type {Row[]} */
  const baseline = (await json(before)).tasks;
  assertIds(baseline.map((task) => task.bead_id));
  /** @type {Array<{root_dir:string,name:string,issues:Record<string,Row>,attempts:Row[]}>} */
  const workspaces = await json(issues);
  assertIds(workspaces.flatMap((workspace) => Object.keys(workspace.issues)));
  for (const workspace of workspaces) {
    const queue = await json(queueFilePath(workspace.root_dir)).catch(
      (error) => {
        if (error.code === 'ENOENT') {
          return {};
        }
        throw error;
      }
    );
    workspace.attempts = [];
    for (const id of Object.keys(workspace.issues)) {
      workspace.attempts.push(
        ...(await history(
          workspace.root_dir,
          id,
          Object.values(queue.attempts ?? {}),
          Number(limits.get(id))
        ))
      );
    }
  }
  const snapshot = await prepareCompareSnapshot(
    {
      since: Date.parse('2026-11-14T00:00:00+09:00'),
      until: Date.parse('2026-12-14T16:14:00+09:00'),
      routes: ['quick_fix', 'spec_backed', 'full_plan'],
      group_by: 'impl_model'
    },
    {
      workspaces: /** @type {any} */ (workspaces),
      presets: [],
      catalog: resolveCatalog(),
      observations: createWorkerSessionObservationStore()
    }
  );
  const rows = baseline
    .map((previous) => {
      const { bead_id } = previous;
      const workspace = workspaces.find((item) =>
        Object.hasOwn(item.issues, bead_id)
      );
      const current = snapshot.tasks.find((item) => item.bead_id === bead_id);
      const until = Number(limits.get(bead_id));
      const mismatch =
        workspace?.root_dir !== previous.root_dir
          ? 'workspace_changed'
          : !current
            ? 'source_missing'
            : !(
                  previous.finished_at >= until - 60000 &&
                  previous.finished_at < until
                ) || !isDeepStrictEqual(preserved(previous), preserved(current))
              ? 'input_changed'
              : null;
      const role = current?.attribution;
      return {
        workspace: previous.workspace_name,
        bead_id,
        before: previous.impl_model,
        after: mismatch ? 'unavailable' : role.status,
        source: mismatch ? [] : role.sources,
        reason: mismatch ?? role.reason,
        models: mismatch ? [] : role.implementation_versions,
        scope: mismatch ? null : role.scope
      };
    })
    .sort((a, b) => a.bead_id.localeCompare(b.bead_id, 'en'));
  /** @type {Record<string,number>} */
  const counts = {};
  for (const row of rows) {
    const key = row.after + (row.reason ? '/' + row.reason : '');
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const report = { input_sha256: HASH, total: rows.length, counts, rows };
  const file = path.join(stateRootDir(), 'compare-audits', 'UI-sqz9.json');
  await writePrivateJson(file, report);
  const saved = await json(file);
  assertIds(saved.rows.map((/** @type {Row} */ row) => row.bead_id));
  if (
    ((await stat(file)).mode & 0o777) !== 0o600 ||
    !isDeepStrictEqual(saved, report) ||
    Object.values(counts).reduce((a, b) => a + b, 0) !== 200
  ) {
    throw new Error('비공개 감사 결과 검증에 실패했습니다.');
  }
  return { file, input_sha256: HASH, total: rows.length, counts };
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  if (!process.argv[2] || !process.argv[3]) {
    throw new Error('필요한 입력 파일은 issues.json과 before.json입니다.');
  }
  console.log(
    JSON.stringify(
      await auditCompareModels(
        process.argv[2],
        process.argv[3],
        process.argv[4]
      )
    )
  );
}
