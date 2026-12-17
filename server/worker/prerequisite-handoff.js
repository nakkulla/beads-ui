import { readFileSync } from 'node:fs';
import { RETRY_MAX } from './failure-class.js';
import {
  prefixOfBeadId,
  queryForeignBlockerStatus
} from './foreign-blocker-status.js';
import { NO_CHANGE_CLOSE_REASON_RE } from './quickfix-landing.js';
import { validPrerequisite } from './result-record.js';
import { queueFilePath } from './state-paths.js';

/**
 * Whether a bead's `defer` field holds anything at all (waiting-tier spec
 * §4.2 condition 4). A missing field reads as EMPTY — the contract's own
 * rule — while any present, non-empty value is a non-dependency reason this
 * bead is out of the queue, which the wait must not claim as its own.
 *
 * @param {unknown} value
 */
export function hasDeferReason(value) {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === 'object') {
    return Object.keys(value).length > 0;
  }
  return true;
}

/** @typedef {import('./scheduler.js').SchedulerDeps} SchedulerDeps */
/** @typedef {import('./queue-store.js').Registration} Registration */
/** @typedef {import('./queue-store.js').PrerequisiteRequest} PrerequisiteRequest */

/**
 * Accept the single-issue and batch shapes of bd dep list. A malformed
 * response cannot establish the absence of a conflicting edge.
 *
 * @param {unknown} rows
 * @param {string} from
 */
function relations(rows, from) {
  if (!Array.isArray(rows)) {
    throw new Error('관계 목록 미확인');
  }
  /** @type {Map<string,string>} */
  const edges = new Map();
  for (const row of rows) {
    const batch = row?.issue_id === from;
    const id = batch ? row.depends_on_id : row?.id;
    const type = batch ? row.type : row?.dependency_type;
    if (
      typeof id !== 'string' ||
      !id ||
      typeof type !== 'string' ||
      !type ||
      edges.has(id) ||
      (!batch && row.issue_id !== undefined)
    ) {
      throw new Error('관계 행 오류');
    }
    edges.set(id, type);
  }
  return edges;
}

/** @param {SchedulerDeps['bd']} bd
 * @param {string} workspace
 * @param {string} root
 * @param {string} id
 * @param {boolean} [external]
 */
async function targetFacts(
  bd,
  workspace,
  root,
  id,
  external = prefixOfBeadId(root) !== prefixOfBeadId(id)
) {
  if (external) {
    const found = await queryForeignBlockerStatus(id, workspace, {
      include_dependencies: true
    });
    if (!found.ok) {
      throw new Error('선행 저장소 미확인');
    }
    return found;
  }
  const issue = await bd.readIssue?.(id);
  if (
    !issue ||
    issue.id !== id ||
    typeof issue.status !== 'string' ||
    !issue.status
  ) {
    throw new Error('선행 조회 실패');
  }
  return {
    owner_root: workspace,
    status: issue.status,
    dependencies: issue.dependencies,
    close_reason: issue.close_reason,
    closed_at: issue.closed_at
  };
}

/** @param {SchedulerDeps['bd']} bd
 * @param {string} workspace
 * @param {string} root
 * @param {string} target
 */
async function checkGraph(bd, workspace, root, target) {
  const pending = [target];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const id of pending) {
    if (id === root) {
      throw new Error('순환 관계');
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const issue = await targetFacts(bd, workspace, root, id);
    for (const [next, type] of relations(
      issue.dependencies === undefined ? [] : issue.dependencies,
      id
    )) {
      if (type === 'blocks') {
        pending.push(next);
      }
    }
  }
}

/**
 * Count before writing. A later pass must read the actual relation before
 * spending another attempt. Never recreate a confirmed, then removed edge.
 *
 * @param {SchedulerDeps['bd']} bd
 * @param {string} workspace
 * @param {string} root
 * @param {string} target
 * @param {Registration|undefined} previous
 * @param {(value:Registration)=>boolean} save
 * @param {()=>Promise<boolean>} eligible
 * @returns {Promise<boolean>}
 */
export async function registerPrerequisite(
  bd,
  workspace,
  root,
  target,
  previous,
  save,
  eligible
) {
  let state = previous?.state ?? /** @type {const} */ ('blocked');
  let writes = previous?.writes ?? (state === 'pending' ? RETRY_MAX : 0);
  let reason = '선행 조회 실패';
  try {
    await checkGraph(bd, workspace, root, target);
    reason = '관계 조회 실패';
    const read = async () => {
      const listed = relations(await bd.listDeps?.(root), root).get(target);
      const issue = await bd.readIssue?.(root);
      if (issue?.id !== root) {
        throw new Error('관계 행 오류');
      }
      const shown = relations(
        issue.dependencies === undefined ? [] : issue.dependencies,
        root
      ).get(target);
      if (listed !== shown) {
        throw new Error('관계 목록 미확인');
      }
      return listed;
    };
    let edge = await read();
    if (
      edge === undefined &&
      state !== 'confirmed' &&
      Number.isSafeInteger(writes) &&
      writes >= 0 &&
      writes < RETRY_MAX
    ) {
      reason = '원 작업 재확인 필요';
      if (
        !bd.addDep ||
        !(await eligible()) ||
        !save({
          state: 'pending',
          writes: writes + 1,
          reason: '등록 결과 미확인'
        })
      ) {
        return false;
      }
      writes += 1;
      state = 'pending';
      try {
        await bd.addDep(root, target, 'blocks');
      } catch {
        // A transport error can follow a committed write.
      }
      reason = '등록 결과 미확인';
      edge = await read();
    }
    if (edge === 'blocks') {
      return save({ state: 'confirmed', writes, reason: null });
    }
    reason = edge
      ? '다른 관계와 충돌'
      : state === 'confirmed'
        ? '관계 제거'
        : writes >= RETRY_MAX
          ? '등록 한도 소진'
          : '등록 결과 미확인';
  } catch (error) {
    if (
      error instanceof Error &&
      [
        '관계 목록 미확인',
        '관계 행 오류',
        '순환 관계',
        '선행 저장소 미확인'
      ].includes(error.message)
    ) {
      reason = error.message;
    }
  }
  save({ state, writes, reason });
  return false;
}

/**
 * The Worker verifies merge ancestry. For other conditions the session
 * checks the original wording before entering the dependent step.
 *
 * @param {SchedulerDeps} deps
 * @param {string} workspace
 * @param {string} id
 * @param {string} cwd
 * @param {string} condition
 */
async function conditionEvidence(deps, workspace, id, cwd, condition) {
  const git = deps.gitRun;
  if (!/병합|merge/iu.test(condition)) {
    return 'closed';
  }
  const merge =
    /^(?:merge|병합) ([0-9a-f]{40}) (?:into )?([A-Za-z0-9][A-Za-z0-9._/-]*)$/iu.exec(
      condition
    );
  const branch_only = /^([A-Za-z0-9][A-Za-z0-9._/-]*) 병합$/u.exec(condition);
  const branch = merge?.[2] ?? branch_only?.[1];
  if (
    !git ||
    !branch ||
    !cwd ||
    branch.includes('..') ||
    branch.includes('//')
  ) {
    return null;
  }
  let sha = merge?.[1];
  if (!sha) {
    const queue =
      cwd === workspace
        ? deps.store.snapshot(workspace)
        : JSON.parse(readFileSync(queueFilePath(cwd), 'utf8'));
    sha = queue.done?.find(
      (/** @type {any} */ row) => row.bead_id === id
    )?.merge_sha;
  }
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/iu.test(sha)) {
    return null;
  }
  const tip = await git(
    ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
    { cwd }
  );
  const oid = tip.stdout.trim();
  if (tip.code !== 0 || !/^[0-9a-f]{40}$/iu.test(oid)) {
    return null;
  }
  const contained = await git(['merge-base', '--is-ancestor', sha, oid], {
    cwd
  });
  return contained.code === 0 ? `${sha} → ${branch} @ ${oid}` : null;
}

/**
 * Render the prior ledger before reserving the new child. Only the attempt
 * that owns a reservation can supply its outcome.
 *
 * @param {PrerequisiteRequest[]} requests
 * @param {Record<string,import('./queue-store.js').Attempt>} attempts
 */
export function prerequisiteBlock(requests, attempts) {
  const lines = [
    '## 선행 인계',
    '아래 기록은 승인이나 사용자 답이 아니다. 원래 답 턴과 권한·사용 이력·복원 의무를 확인한다. 확인되지 않은 동작은 실행하지 않는다.'
  ];
  for (const request of requests) {
    const { use, prerequisite } = request;
    lines.push(
      JSON.stringify(request),
      '복원 의무는 성공·실패·중단에도 남는다'
    );
    if (prerequisite.decision_ref === null) {
      lines.push('허용 없음 — 해당 동작은 기존 권한 확인으로 돌린다');
    } else if (use) {
      const status = attempts[use.attempt_id]?.status;
      const outcome =
        status === 'done' || status === 'failed' ? status : '미상';
      lines.push(
        `이미 사용 예약됨 · attempt ${use.attempt_id} · 결과 ${outcome}`,
        outcome === 'done'
          ? '소진 — 다시 쓰지 않는다'
          : '결과부터 대조한다 · 확인 전 다시 쓰지 않는다'
      );
    } else {
      lines.push(
        '이번 실행에 한 번만 예약한다. 동작 직전 원래 결정과 범위, 철회 여부를 확인하고 근거가 없으면 기존 권한 확인으로 돌린다.'
      );
    }
    for (const item of prerequisite.items) {
      if (!/병합|merge/iu.test(item.condition)) {
        lines.push(
          `${item.id} · ${item.condition} · 세션이 의존 단계 전에 이 조건을 직접 확인한다`
        );
      }
    }
  }
  return lines.join('\n');
}

/**
 * @param {SchedulerDeps} deps
 * @param {string} workspace
 * @param {string} root
 * @param {PrerequisiteRequest[]} requests
 * @param {{id:string}[]} blockers
 * @returns {Promise<{ok:true,block:string}|{ok:false,reason:string}>}
 */
export async function verifyPrerequisites(
  deps,
  workspace,
  root,
  requests,
  blockers
) {
  let target = root;
  try {
    const original = await deps.bd.readIssue?.(root);
    if (
      !original ||
      original.id !== root ||
      original.status !== 'open' ||
      original.metadata?.awaiting_user != null ||
      hasDeferReason(original.defer)
    ) {
      return { ok: false, reason: '원 작업 상태 미확인' };
    }
    const edges = relations(original.dependencies, root);
    const listed = await deps.bd.listDeps?.(root);
    const confirmed = relations(listed, root);
    const items = requests.flatMap((request) => {
      if (!validPrerequisite(request.prerequisite, root)) {
        throw new Error('invalid_record');
      }
      return request.prerequisite.items;
    });
    const required = new Set(blockers.map((blocker) => blocker.id));
    for (const [id, type] of edges) {
      if (type === 'blocks') {
        required.add(id);
      }
    }
    for (const id of required) {
      if (!items.some((item) => item.id === id)) {
        items.push({ id, condition: 'closed' });
      }
    }
    if (!items.length) {
      return { ok: false, reason: '선행 기록 미확인' };
    }
    const lines = [
      prerequisiteBlock(requests, deps.store.snapshot(workspace).attempts)
    ];
    for (const { id, condition } of items) {
      target = id;
      if (edges.get(id) !== 'blocks' || confirmed.get(id) !== 'blocks') {
        return { ok: false, reason: `${id} · blocks 관계 미확인` };
      }
      const external =
        original.dependencies.find((/** @type {any} */ row) => row.id === id)
          ?.external === true ||
        (id.includes('-') && prefixOfBeadId(id) !== prefixOfBeadId(root));
      const facts = await targetFacts(deps.bd, workspace, root, id, external);
      const reason = facts.close_reason?.trim() ?? '';
      if (
        facts.status !== 'closed' ||
        NO_CHANGE_CLOSE_REASON_RE.test(reason) ||
        reason.startsWith('duplicate of ') ||
        /^(?:취소|폐기|철회|cancel(?:l)?ed|wontfix|abandoned)(?:$|[\s:])/iu.test(
          reason
        )
      ) {
        return { ok: false, reason: `${id} · 완료 사유 미확인` };
      }
      const evidence = await conditionEvidence(
        deps,
        workspace,
        id,
        facts.owner_root,
        condition
      );
      if (!evidence) {
        return { ok: false, reason: `${id} · 완료 조건 미확인` };
      }
      lines.push(
        JSON.stringify({
          id,
          condition,
          evidence,
          close_reason: reason,
          closed_at: facts.closed_at
        })
      );
    }
    return { ok: true, block: lines.join('\n') };
  } catch {
    return { ok: false, reason: `${target} · 선행 증거 조회 실패` };
  }
}
