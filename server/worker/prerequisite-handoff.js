import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { RETRY_MAX } from './failure-class.js';
import {
  prefixOfBeadId,
  queryForeignBlockerStatus
} from './foreign-blocker-status.js';
import { noChangeCloseKind } from './quickfix-landing.js';
import { canonicalJson, validPrerequisite } from './result-record.js';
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
/** @typedef {import('./queue-store.js').PrerequisiteEvidence} PrerequisiteEvidence */
/** @typedef {import('./result-record.js').PrerequisiteCheck} PrerequisiteCheck */
/** @typedef {import('./result-record.js').PrerequisiteItem} PrerequisiteItem */

/**
 * Accept the single-issue and batch shapes of bd dep list. A malformed
 * response cannot establish the absence of a conflicting edge.
 *
 * @param {unknown} rows
 * @param {string} from
 */
export function relations(rows, from) {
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
export async function targetFacts(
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
    if (!found.ok || !found.owner_root || found.owner_root === workspace) {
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
    metadata: issue.metadata,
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

/** @param {unknown} value */
function digest(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/**
 * The first persisted copy was made before the conversation could disappear.
 * A new reader must not infer its format from the item keys.
 *
 * @param {PrerequisiteRequest[]} requests
 * @param {string} root
 */
export function validPrerequisiteRequests(requests, root) {
  if (!Array.isArray(requests)) {
    return false;
  }
  /** @type {Set<string>} */
  const seen = new Set();
  return requests.every((request) => {
    if (!request || !request.identity || seen.has(request.identity)) {
      return false;
    }
    seen.add(request.identity);
    const { binding, prerequisite, prerequisite_check, prerequisite_digest } =
      request;
    if (!validPrerequisite(prerequisite, root, prerequisite_check === true)) {
      return false;
    }
    try {
      const [session, turn, row] = JSON.parse(binding);
      return (
        typeof session === 'string' &&
        !!session &&
        typeof turn === 'string' &&
        !!turn &&
        row === root &&
        (prerequisite_check === true
          ? prerequisite_digest === digest([binding, prerequisite])
          : prerequisite_check === undefined &&
            prerequisite_digest === undefined)
      );
    } catch {
      return false;
    }
  });
}

/**
 * Only old requests use the text grammar.
 *
 * @param {PrerequisiteItem} item
 * @returns {PrerequisiteCheck|null}
 */
function checkFor({ condition, check }) {
  if (check) {
    return check;
  }
  if (!/병합|merge/iu.test(condition)) {
    return { kind: 'verify' };
  }
  const merge =
    /^(?:merge|병합) ([0-9a-f]{40}) (?:into )?([A-Za-z0-9][A-Za-z0-9._/-]*)$/iu.exec(
      condition
    );
  const branch_only = /^([A-Za-z0-9][A-Za-z0-9._/-]*) 병합$/u.exec(condition);
  const branch = merge?.[2] ?? branch_only?.[1];
  if (!branch || branch.includes('..') || branch.includes('//')) {
    return null;
  }
  return { kind: 'merge', branch, sha: merge?.[1] ?? 'merge_sha' };
}

const COMMIT = /^[0-9A-Fa-f]{40}$/;

/** @param {unknown} done
 * @param {string} id
 */
function completionCommit(done, id) {
  if (!Array.isArray(done)) {
    return null;
  }
  /** @type {Set<string>} */
  const commits = new Set();
  for (const row of done) {
    if (row?.bead_id !== id) {
      continue;
    }
    const others = row.other_merge_shas ?? [];
    if (!Array.isArray(others)) {
      return null;
    }
    for (const sha of [row.merge_sha, ...others]) {
      if (typeof sha !== 'string' || !COMMIT.test(sha)) {
        return null;
      }
      commits.add(sha.toLowerCase());
    }
  }
  return commits.size === 1 ? [...commits][0] : null;
}

/**
 * @param {SchedulerDeps} deps
 * @param {string} workspace
 * @param {string} id
 * @param {string} cwd
 * @param {Extract<PrerequisiteCheck,{kind:'merge'}>} check
 */
async function mergeEvidence(deps, workspace, id, cwd, check) {
  const git = deps.gitRun;
  if (!git || !cwd) {
    return null;
  }
  const { branch, sha } = check;
  const commit =
    sha === 'merge_sha'
      ? completionCommit(
          cwd === workspace
            ? deps.store.snapshot(workspace).done
            : JSON.parse(readFileSync(queueFilePath(cwd), 'utf8')).done,
          id
        )
      : sha.toLowerCase();
  if (!commit) {
    return null;
  }
  const tip = await git(
    ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
    { cwd }
  );
  const oid = tip.stdout.trim();
  if (tip.code !== 0 || !COMMIT.test(oid)) {
    return null;
  }
  const contained = await git(['merge-base', '--is-ancestor', commit, oid], {
    cwd
  });
  return contained.code === 0 ? { commit, branch, tip: oid } : null;
}

/**
 * A one-use reservation can change after verification. It is deliberately
 * separate from the evidence binding.
 *
 * @param {PrerequisiteRequest} request
 * @param {PrerequisiteEvidence[]} items
 */
function evidenceDigest(request, items) {
  return digest([
    request.attempt_id,
    request.identity,
    request.binding,
    request.prerequisite,
    items
  ]);
}

/** @param {PrerequisiteRequest[]} requests */
export function needsPrerequisiteEvidence(requests) {
  return requests.some((request) => {
    const { evidence } = request;
    if (!evidence) {
      return (
        request.prerequisite_check === true ||
        request.prerequisite.items.some(
          (item) => checkFor(item)?.kind !== 'verify'
        )
      );
    }
    // A replaced prerequisite leaves other rows than the request names. The
    // digest is what binds the rows to the request.
    return (
      !Array.isArray(evidence.items) ||
      evidence.digest !== evidenceDigest(request, evidence.items)
    );
  });
}

/** @param {string} id */
function droppedLine(id) {
  return `경고 · ${id} · 현재 blocks 관계가 아니어서 요구에서 뺐다`;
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
    const { use, prerequisite, evidence } = request;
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
    if (evidence) {
      for (const { id } of prerequisite.items) {
        if (!evidence.items.some((item) => item.id === id)) {
          lines.push(droppedLine(id));
        }
      }
    }
    for (const item of evidence?.items ?? prerequisite.items) {
      const check = checkFor(item);
      if (check?.kind === 'verify') {
        lines.push(
          `${item.id} · ${item.condition} · 세션이 의존 단계 전에 이 조건을 직접 확인한다. 확인할 수 없으면 해당 단계를 멈추고 이유를 남긴다.`
        );
      } else if (check?.kind === 'merge') {
        lines.push(
          `${item.id} · ${item.condition} · 의존 단계 전에 원래 요구와 위 병합 증거를 대조한다. 배포 등 추가 조건은 따로 확인한다. 확인할 수 없으면 해당 단계를 멈추고 이유를 남긴다.`
        );
      }
    }
  }
  return lines.join('\n');
}

/**
 * @param {{status:string,close_reason?:unknown}} facts
 * @param {boolean} conditioned
 * @param {boolean} [successor]
 */
export function prerequisiteCompleted(facts, conditioned, successor = false) {
  if (
    facts.status !== 'closed' ||
    (facts.close_reason != null && typeof facts.close_reason !== 'string')
  ) {
    return false;
  }
  const reason = facts.close_reason?.trim() ?? '';
  return !(
    (!reason && successor) ||
    reason.startsWith('refuted:') ||
    (/^no-delta\b/iu.test(reason) &&
      (conditioned || noChangeCloseKind(facts.close_reason) !== 'no_delta')) ||
    reason.startsWith('duplicate of ') ||
    /^(?:취소|폐기|철회|cancel(?:l)?ed|wontfix|abandoned)(?:$|[\s:])/iu.test(
      reason
    )
  );
}

/**
 * Judge the return by the prerequisites that block the work now. One that
 * replaced a requested prerequisite answers for its completion condition, and
 * an ID left only in the records is dropped with a warning.
 *
 * @param {SchedulerDeps} deps
 * @param {string} workspace
 * @param {string} root
 * @param {PrerequisiteRequest[]} requests
 * @param {string[]} waited - Every prerequisite recorded when the wait began.
 * @param {boolean} [restored] - A new blocker changes the authority to close a restored conversation.
 * @returns {Promise<{ok:true,block:string,requests:PrerequisiteRequest[],dropped:string[]}|{ok:false,reason:string}>}
 */
export async function verifyPrerequisites(
  deps,
  workspace,
  root,
  requests,
  waited,
  restored = false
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
    if (!validPrerequisiteRequests(requests, root)) {
      return { ok: false, reason: '선행 인계 기록 미확인' };
    }
    /** @type {Set<string>} */
    const required = new Set();
    for (const [id, type] of [...edges, ...confirmed]) {
      if (type === 'blocks') {
        required.add(id);
      }
    }
    if (!required.size) {
      return { ok: false, reason: '선행 기록 미확인' };
    }
    const asked = new Set(
      requests.flatMap((request) =>
        request.prerequisite.items.map((item) => item.id)
      )
    );
    const recorded = new Set(waited);
    if (
      restored &&
      [...required].some((id) => !asked.has(id) && !recorded.has(id))
    ) {
      return { ok: false, reason: '선행 관계 변경' };
    }
    const dropped = [...new Set([...asked, ...recorded])].filter(
      (id) => !required.has(id)
    );
    // A prerequisite the wait already recorded beside the request replaced
    // nothing, so it keeps answering with its closure alone.
    // Sorted, because the evidence rows of a successor follow this order and
    // two reads of the same relations must produce the same digest.
    const successors = dropped.some((id) => asked.has(id))
      ? [...required].filter((id) => !asked.has(id) && !recorded.has(id)).sort()
      : [];
    const conditioned = new Set([...asked, ...successors]);
    /** @type {Map<string,Pick<PrerequisiteEvidence,'owner_root'|'close_reason'|'closed_at'>>} */
    const closures = new Map();
    for (const id of required) {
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
        !prerequisiteCompleted(
          facts,
          conditioned.has(id),
          successors.includes(id)
        )
      ) {
        return { ok: false, reason: `${id} · 완료 사유 미확인` };
      }
      closures.set(id, {
        owner_root: facts.owner_root,
        close_reason: reason,
        closed_at: facts.closed_at ?? null
      });
    }
    /** @type {PrerequisiteRequest[]} */
    const verified = [];
    for (const request of requests) {
      /** @type {PrerequisiteEvidence[]} */
      const items = [];
      for (const item of request.prerequisite.items) {
        const removed = dropped.includes(item.id);
        // A successor inherits the condition as written: a named commit stays
        // that commit, and only `merge_sha` means the successor's own merge.
        const check = checkFor(item);
        for (const id of removed ? successors : [item.id]) {
          target = id;
          const closure = closures.get(id);
          if (!closure || !check) {
            return { ok: false, reason: `${id} · 완료 조건 미확인` };
          }
          /** @type {PrerequisiteEvidence} */
          const evidence = {
            ...item,
            ...(removed ? { id, check } : {}),
            ...closure
          };
          if (check.kind === 'merge') {
            const merge = await mergeEvidence(
              deps,
              workspace,
              id,
              closure.owner_root,
              check
            );
            if (!merge) {
              return {
                ok: false,
                reason: `${id} · ${check.branch} 커밋 포함 미확인`
              };
            }
            evidence.merge = merge;
          }
          items.push(evidence);
          required.delete(id);
        }
      }
      verified.push({
        ...request,
        evidence: { items, digest: evidenceDigest(request, items) }
      });
    }
    const lines = [
      prerequisiteBlock(verified, deps.store.snapshot(workspace).attempts)
    ];
    for (const id of required) {
      lines.push(
        JSON.stringify({ id, evidence: 'closed', ...closures.get(id) })
      );
    }
    for (const id of dropped) {
      // The block already names the dropped ones that a request asked for.
      if (!asked.has(id)) {
        lines.push(droppedLine(id));
      }
    }
    return { ok: true, block: lines.join('\n'), requests: verified, dropped };
  } catch {
    return { ok: false, reason: `${target} · 선행 증거 조회 실패` };
  }
}
