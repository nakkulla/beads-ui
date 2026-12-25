/**
 * Only the incident list is shared. The row, opening and authority remain
 * singular until the scheduler has confirmed the previous pane's death.
 *
 * @import {Queue, InteractiveSession, StoredResolveOpening} from './queue-store.js'
 * @typedef {'verify'|'deploy'} ResolutionKind
 * @typedef {'claude'|'codex'|'agy'} Provider
 * @typedef {{kind:ResolutionKind, row:string, operation_id:string|null, id:string, pin:string, beads:string[], stage:string, early:boolean, summary:Record<string,unknown>}} ResolutionItem
 * @typedef {{item:ResolutionItem, opening_id:string, provider:Provider, session_id:string|null, launched_at:number, automatic?:boolean, recovered:boolean, closed:string[], reason?:string}} ResolutionOpening
 * @typedef {{bead_id:string, operation_id:string, session_id:string, discord_url:string, at:number, saved?:boolean}} ThreadLink
 * @typedef {{repo:string,kind:ResolutionKind,active:ResolutionOpening|null,pending:ResolutionItem[],history:Array<ResolutionOpening & {ended_at:number,result:string|null,opening?:StoredResolveOpening}>,links:ThreadLink[],blocked?:string}} RepoResolution
 * @typedef {Partial<Record<ResolutionKind,RepoResolution>>} RepoResolutions
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDiscordThread, isResolveWindow } from '../../app/protocol.js';
import { authoringId } from './authoring-evidence.js';
import { sanitizeOutput } from './output-sanitize.js';
import { operationIncidentFingerprint } from './resolution-ladder.js';

/** @param {string} repo */
export function resolutionRoot(repo) {
  try {
    return fs.realpathSync(repo);
  } catch {
    return path.resolve(repo);
  }
}

/** @param {unknown} value */
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** @param {any} item */
function validItem(item) {
  return (
    !!item &&
    ['verify', 'deploy'].includes(item.kind) &&
    typeof item.row === 'string' &&
    typeof item.stage === 'string' &&
    typeof item.id === 'string' &&
    typeof item.pin === 'string' &&
    Array.isArray(item.beads) &&
    item.beads.every(authoringId)
  );
}

/** @param {any} active */
function validOpening(active) {
  return (
    validItem(active?.item) &&
    authoringId(active.opening_id) &&
    ['claude', 'codex', 'agy'].includes(active.provider) &&
    (active.session_id === null || authoringId(active.session_id)) &&
    Array.isArray(active.closed) &&
    Number.isFinite(active.launched_at)
  );
}

/**
 * @param {any} raw
 * @returns {RepoResolutions}
 */
export function normalizeResolutions(raw) {
  /** @type {RepoResolutions} */
  const result = {};
  for (const kind of /** @type {const} */ (['verify', 'deploy'])) {
    const group = raw?.[kind];
    if (group === undefined) {
      continue;
    }
    if (
      group?.kind !== kind ||
      typeof group.repo !== 'string' ||
      !path.isAbsolute(group.repo) ||
      !(
        group.active === null ||
        (validOpening(group.active) && group.active.item.kind === kind)
      ) ||
      !Array.isArray(group.pending) ||
      !group.pending.every(validItem) ||
      !Array.isArray(group.history) ||
      !group.history.every(validOpening) ||
      !Array.isArray(group.links) ||
      !group.links.every(
        (/** @type {any} */ link) =>
          authoringId(link?.bead_id) &&
          authoringId(link.session_id) &&
          isDiscordThread(link.discord_url)
      )
    ) {
      // Corrupt data is not proof that the launch slot is free.
      result[kind] = {
        repo: '',
        kind,
        active: null,
        pending: [],
        history: [],
        links: [],
        blocked: '개설 기록 확인 필요'
      };
      continue;
    }
    result[kind] = group;
  }
  return result;
}

/**
 * The cleanup record of a row that stopped on one repository operation after
 * the row's completion had already ended, or null.
 *
 * A person's cleanup rerun leaves the old terminal in place and writes only
 * this record, and a base that moved in between starts a run no `retry_of`
 * chain links to the old one. The times alone tell which failure is current: an
 * equal time, a record that names two operations, and a time the store could
 * not read (kept as 0) decide nothing.
 *
 * @param {any} queue
 * @param {string} row
 * @returns {any}
 */
export function cleanupStoppedAgain(queue, row) {
  const intent = queue?.completion_intents?.[row];
  const stop = queue?.cleanup_failed?.[row];
  const ended_at =
    intent?.phase === 'needs_human' ? intent.terminal_reason?.at : null;
  return stop?.step === 'repo_operations' &&
    !stop.deploy_operation_id !== !stop.verify_operation_id &&
    Number.isFinite(ended_at) &&
    ended_at > 0 &&
    Number.isFinite(stop.at) &&
    stop.at > ended_at
    ? stop
    : null;
}

/**
 * A terminal stage alone never identifies an operation. Resolve via a pinned
 * hold, cleanup receipt, landing or explicit diagnosis request.
 *
 * @param {Queue} queue
 * @param {string} repo
 * @param {string} row
 * @param {string} stage
 * @param {string|null} [early_id]
 * @returns {ResolutionItem|null}
 */
export function resolutionItem(queue, repo, row, stage, early_id = null) {
  const manual = row.startsWith('repo-op:');
  const intent = queue.completion_intents?.[row];
  const hold =
    intent?.phase === 'holding' && intent.hold?.cause === 'verify_failure'
      ? intent.hold
      : null;
  const stop = queue.cleanup_failed?.[row];
  const terminal =
    intent?.phase === 'needs_human' ? intent.terminal_reason : null;
  const pr = queue.pr_wait?.find((entry) => entry.bead_id === row);
  const attempt = Object.values(queue.attempts || {})
    .filter((entry) => entry.bead_id === row && entry.quickfix_lane)
    .at(-1);
  const landing = attempt?.quickfix_landing;
  const early = !!early_id;
  if (
    !manual &&
    (queue.done?.some((entry) => entry.bead_id === row) ||
      queue.fix_waits?.[row]?.state === 'waiting' ||
      queue.fix_waits?.[row]?.state === 'rerunning')
  ) {
    return null;
  }
  let operation_id = early_id;
  /** @type {ResolutionKind|null} */
  let kind = null;
  if (manual) {
    operation_id = row.slice('repo-op:'.length);
    kind = stage === 'verify' ? 'verify' : 'deploy';
  } else if (early) {
    kind = 'deploy';
  } else if (hold && stage === 'verify') {
    kind = 'verify';
    operation_id = hold.operation_id;
    if (
      !intent.subject?.pr_url ||
      !hold.head_sha ||
      intent.subject.head_sha !== hold.head_sha ||
      (!operation_id && (!hold.base_sha || !Number.isFinite(hold.at)))
    ) {
      return null;
    }
  } else if (terminal?.op_id && !cleanupStoppedAgain(queue, row)) {
    const operation = queue.repo_operations[terminal.op_id];
    if (
      !operation ||
      operation.kind === 'job' ||
      (stop?.deploy_operation_id &&
        stop.deploy_operation_id !== terminal.op_id) ||
      (stop?.verify_operation_id && stop.verify_operation_id !== terminal.op_id)
    ) {
      return null;
    }
    kind = operation.kind;
    operation_id = terminal.op_id;
  } else if (
    stop?.step === 'repo_operations' &&
    (stop.deploy_operation_id || stop.verify_operation_id)
  ) {
    if (stop.deploy_operation_id && stop.verify_operation_id) {
      return null;
    }
    kind = stop.verify_operation_id ? 'verify' : 'deploy';
    operation_id = stop.verify_operation_id || stop.deploy_operation_id || null;
  } else if (
    landing?.cursor === 'repo_operations' &&
    attempt?.status === 'failed' &&
    !landing.deploy_skip_request_id
  ) {
    kind = 'deploy';
    operation_id = landing.deploy_operation_id || null;
  } else {
    const candidates = Object.entries(queue.repo_operations || {}).filter(
      ([, op]) =>
        op.kind === 'deploy' &&
        op.recovery &&
        op.state === 'failed' &&
        !op.superseded_by &&
        !op.dismissed &&
        !op.recovery.handoff?.handoff_bead_id &&
        op.subjects.some((subject) => subject.bead_id === row)
    );
    if (candidates.length !== 1) {
      return null;
    }
    kind = 'deploy';
    operation_id = candidates[0][0];
  }
  if (
    ![
      kind,
      'repo_operations',
      ...(kind === 'deploy' ? ['deployment_request'] : [])
    ].includes(stage)
  ) {
    return null;
  }
  const op = operation_id ? queue.repo_operations[operation_id] : null;
  const hold_only =
    !op &&
    hold?.head_sha &&
    hold.base_sha &&
    Number.isFinite(hold.at) &&
    kind === 'verify';
  const subjects = op?.subjects || [];
  const subject = subjects.find((entry) => entry.bead_id === row);
  if (
    operation_id &&
    !hold_only &&
    (!op ||
      op.kind !== kind ||
      resolutionRoot(op.repo_id) !== repo ||
      op.dismissed ||
      op.superseded_by ||
      op.cancel_request ||
      op.deploy_exclusion ||
      op.coverage_resumed?.[row] ||
      op.subject_coverage?.[row] ||
      op.pr_skips?.[row] ||
      (intent?.subject?.merged_sha &&
        subject &&
        intent.subject.merged_sha !== subject.merged_sha) ||
      (pr?.pr_url &&
        intent?.subject?.pr_url &&
        pr.pr_url !== intent.subject.pr_url) ||
      (op.verify_stage === 'pre_merge' && !!pr?.merge_sha && !hold) ||
      (op.verify_stage === 'post_merge' && !!hold) ||
      (early
        ? !(
            op.execution_hold === 'deployment_unconfirmed' ||
            op.failure?.code === 'condition_wait'
          )
        : op.state !== 'failed' || op.execution_hold) ||
      (manual
        ? !early &&
          (op.source !== 'manual' ||
            (kind === 'verify' && op.target !== 'base_only'))
        : op.source === 'manual' ||
          (!subject &&
            !(
              hold?.head_sha && op.verify_head_shas.includes(hold.head_sha)
            ))) ||
      (hold &&
        (!hold.head_sha ||
          (op.verify_head_shas.length > 0 &&
            !op.verify_head_shas.includes(hold.head_sha)) ||
          (hold.base_sha && op.effective_base_sha !== hold.base_sha))) ||
      (pr?.merge_sha && subject && pr.merge_sha !== subject.merged_sha) ||
      (landing &&
        landing.deploy_operation_id === operation_id &&
        landing.head_sha &&
        op.target_sha &&
        op.target_sha !== landing.head_sha))
  ) {
    return null;
  }
  if (!operation_id && !hold) {
    return null;
  }
  const beads = [
    ...new Set(
      subjects
        .map((entry) => entry.bead_id)
        .filter((id) => id !== 'manual' && authoringId(id))
    )
  ];
  if (!manual && !beads.includes(row)) {
    beads.push(row);
  }
  const pr_url = pr?.pr_url || intent?.subject?.pr_url || null;
  const head =
    hold?.head_sha ||
    pr?.cleanup_head_sha ||
    intent?.subject?.head_sha ||
    op?.verify_head_sha ||
    null;
  const base = hold?.base_sha || op?.effective_base_sha || null;
  const id = digest([
    repo,
    kind,
    operation_id,
    op?.attempt_id,
    op?.started_at,
    early,
    op ? null : [row, pr_url, base, head, hold?.at]
  ]);
  const pin = digest([
    id,
    row,
    stage,
    pr_url,
    head,
    base,
    hold?.at,
    stop?.at,
    stop?.reason,
    subject?.merged_sha,
    op?.state,
    op?.execution_hold,
    op?.source,
    op?.manual_request,
    op?.manual_run_id,
    op?.retry_of,
    op?.retry?.outcome,
    op?.failure?.fingerprint,
    op?.script_path,
    op?.script_object_type,
    op?.script_mode,
    op?.script_blob_sha,
    op?.target_sha,
    op?.target_tree,
    op?.target_base,
    op?.verify_stage,
    op?.verify_head_sha,
    landing?.head_sha,
    queue.merge_queue?.find((entry) => entry.bead_id === row)?.authority?.id,
    queue.direct_merges?.[row]?.merge_sha,
    intent?.phase,
    terminal?.stage,
    terminal?.reason,
    terminal?.at,
    terminal?.op_id,
    attempt?.attempt_id,
    landing?.deploy_operation_id,
    op?.retry?.consumed_key,
    op?.retry?.blocked_reason,
    op?.pr_verifications?.[row]
  ]);
  return {
    id,
    pin,
    row,
    operation_id,
    kind,
    stage,
    early,
    beads,
    summary: {
      row,
      operation_id,
      beads,
      pr_url,
      stage,
      base,
      head,
      target: op?.target_sha,
      script: op?.script_path,
      script_blob: op?.script_blob_sha,
      log: sanitizeOutput(op?.log_path || hold?.log_path),
      error: sanitizeOutput(
        op?.failure?.summary ||
          op?.failure?.detail ||
          hold?.summary ||
          stop?.reason
      ).slice(0, 400),
      retry_of: op?.retry_of,
      retry: op?.retry?.outcome,
      retry_blocked: sanitizeOutput(op?.retry?.blocked_reason),
      prior_repair: queue.fix_waits?.[row]?.state,
      prs: beads.map((id) => ({
        id,
        pr_url:
          queue.pr_wait.find((entry) => entry.bead_id === id)?.pr_url ||
          queue.completion_intents?.[id]?.subject?.pr_url,
        merged_sha: subjects.find((entry) => entry.bead_id === id)?.merged_sha
      })),
      repair: sanitizeOutput(hold?.verify_repair).slice(0, 240),
      next: early
        ? '읽기 전용 진단과 확인'
        : kind === 'verify'
          ? '검증 근거와 PR 소유 확인'
          : '실패와 배포 대상 확인'
    }
  };
}

/**
 * @param {Queue} queue
 * @param {RepoResolution} group
 * @param {ResolutionItem} item
 */
export function currentResolutionItem(queue, group, item) {
  const now = resolutionItem(
    queue,
    group.repo,
    item.row,
    item.stage,
    item.early ? item.operation_id : null
  );
  return now?.pin === item.pin ? now : null;
}

/**
 * @param {Queue} queue
 * @param {InteractiveSession} record
 */
function matchingOpening(queue, record) {
  const group =
    record.shared_kind && queue.repo_resolutions?.[record.shared_kind];
  const active = group?.active;
  if (
    !group ||
    !active ||
    active.opening_id !== record.opening_id ||
    active.item.row !== record.bead_id ||
    active.provider !== record.provider ||
    !record.session_id ||
    active.session_id !== record.session_id ||
    active.reason
  ) {
    return null;
  }
  return { group, active };
}

/**
 * @param {Queue} queue
 * @param {InteractiveSession} record
 */
export function resolutionMatches(queue, record) {
  if (!record.shared_kind) {
    return true;
  }
  const match = matchingOpening(queue, record);
  if (!match) {
    return false;
  }
  const { group, active } = match;
  return (
    !active.closed.includes(record.bead_id) &&
    !!currentResolutionItem(queue, group, active.item)
  );
}

/**
 * Whether the window is still this opening's own and no other failure waits
 * in it. Only then may a window whose target moved on be closed.
 *
 * @param {Queue} queue
 * @param {InteractiveSession} record
 */
export function resolutionAlone(queue, record) {
  const match = matchingOpening(queue, record);
  return (
    !!match &&
    !match.group.blocked &&
    match.group.pending.length === 0 &&
    match.active.launched_at === record.launched_at
  );
}

/**
 * A closed Bead alone does not prove the Worker finished cleanup.
 *
 * @param {Queue} queue
 * @param {InteractiveSession} record
 */
export function resolutionCompleted(queue, record) {
  const match = matchingOpening(queue, record);
  if (!match || !resolutionAlone(queue, record)) {
    return false;
  }
  const done = new Set(queue.done.map((row) => row.bead_id));
  return (
    done.has(record.bead_id) &&
    match.active.item.beads.every((id) => done.has(id))
  );
}

/** @param {string} opening_id */
export function resolutionMarker(opening_id) {
  return 'repo-resolve-' + opening_id;
}

/** @param {InteractiveSession} record */
export function windowKey(record) {
  return record.shared_kind && record.opening_id
    ? resolutionMarker(record.opening_id)
    : record.bead_id;
}

/**
 * @param {Queue} queue
 * @param {RepoResolution} group
 */
export function resolutionView(queue, group) {
  const active = group.active;
  if (!active) {
    return null;
  }
  const items = [active.item, ...group.pending];
  const beads = [
    ...new Set(
      items.flatMap((item) =>
        item.beads.filter((id) => {
          const op = item.operation_id
            ? queue.repo_operations[item.operation_id]
            : null;
          return (
            !active.closed.includes(id) &&
            !queue.done?.some((row) => row.bead_id === id) &&
            !op?.superseded_by &&
            !op?.dismissed &&
            !op?.deploy_exclusion &&
            op?.state !== 'cancelled' &&
            op?.state !== 'succeeded' &&
            !op?.coverage_resumed?.[id] &&
            !op?.subject_coverage?.[id] &&
            !op?.pr_skips?.[id]
          );
        })
      )
    )
  ];
  return {
    kind: group.kind,
    current: active.item.row,
    beads,
    operations: items.flatMap((item) =>
      item.operation_id ? [item.operation_id] : []
    ),
    reason:
      active.reason ||
      (!currentResolutionItem(queue, group, active.item)
        ? '현재 대상 변경 · 다시 확인 필요'
        : null) ||
      (group.links.some((link) => !link.saved)
        ? 'Discord 이력 저장 확인 필요'
        : null)
  };
}

/**
 * @param {Queue} queue
 * @param {string} row
 */
export function sharedWindow(queue, row) {
  for (const group of Object.values(queue.repo_resolutions || {})) {
    const view = resolutionView(queue, group);
    if (
      view &&
      (view.beads.includes(row) ||
        view.operations.some((id) => row === 'repo-op:' + id))
    ) {
      return queue.interactive_sessions[view.current + ':resolve'];
    }
  }
  return null;
}

/**
 * @param {Queue} queue
 * @param {InteractiveSession} record
 * @param {number} at
 */
export function finishResolution(queue, record, at) {
  const group =
    record.shared_kind && queue.repo_resolutions[record.shared_kind];
  if (
    !group ||
    !group.active ||
    group.active.opening_id !== record.opening_id
  ) {
    return;
  }
  const active = group.active;
  const opening = record.session_id
    ? queue.resolve_openings[record.session_id]
    : null;
  group.history.push({
    ...active,
    ended_at: at,
    result: record.conversation?.result?.kind || null,
    ...(opening?.opening_id === active.opening_id ? { opening } : {})
  });
  group.active = null;
  if (!record.session_id) {
    group.blocked = 'session_unconfirmed';
  }
  group.pending = group.pending.filter(
    (item) => !active.closed.includes(item.row)
  );
  if (
    record.turn_state === 'question' &&
    !record.conversation?.result &&
    !active.recovered &&
    record.session_id &&
    !active.closed.includes(record.bead_id)
  ) {
    group.pending.unshift(active.item);
  }
}

/**
 * @param {RepoResolution} group
 * @param {string} url
 * @param {number} at
 */
export function captureLinks(group, url, at) {
  const active = group.active;
  if (!active?.session_id || !isDiscordThread(url)) {
    return;
  }
  const session_id = active.session_id;
  for (const item of [active.item, ...group.pending]) {
    const operation_id = item.operation_id || item.id;
    for (const bead_id of item.beads) {
      if (
        group.links.some(
          (link) =>
            link.bead_id === bead_id &&
            link.operation_id === operation_id &&
            link.session_id === session_id &&
            link.discord_url === url
        )
      ) {
        continue;
      }
      group.links.push({
        bead_id,
        operation_id,
        session_id,
        discord_url: url,
        at
      });
    }
  }
}

/**
 * @param {ThreadLink} link
 * @param {ResolutionKind} kind
 */
export function threadEvent(link, kind) {
  return {
    bead_id: link.bead_id,
    kind: 'interactive_session',
    seq:
      'repo-resolution:' +
      digest([kind, link.operation_id, link.session_id, link.discord_url]),
    summary:
      '저장소 ' +
      (kind === 'verify' ? '검증' : '배포') +
      ' 문제 해결 · ' +
      link.operation_id,
    at: link.at,
    discord_url: link.discord_url,
    session_id: link.session_id,
    incident: link.operation_id
  };
}

/**
 * Read each bridge source once per queue snapshot.
 *
 * @param {any} launcher
 */
export function bridgeProjection(launcher) {
  /** @type {Map<string,any>|undefined} */
  let threads;
  let unreadable = false;
  try {
    threads = launcher?.readBridgeThreads?.();
    unreadable = launcher?.bridgeThreadsReadable?.(threads) === false;
  } catch {
    unreadable = true;
  }
  /** @type {boolean|null|undefined} */
  let active;
  /** @param {any} record */
  function sessionDiscord(record) {
    if (record.shared_kind && !isResolveWindow(record)) {
      return { discord_url: null, discord_pending: false };
    }
    const thread =
      typeof record.session_id === 'string' && record.session_id
        ? threads?.get(record.session_id)
        : null;
    const url = thread?.url || null;
    const resolve = isResolveWindow(record);
    if (
      active === undefined &&
      (resolve || (record.state === 'live' && !url))
    ) {
      try {
        active = launcher?.bridgeActive?.() ?? null;
      } catch {
        active = null;
      }
    }
    if (!resolve) {
      return {
        discord_url: url,
        discord_pending: !url && record.state === 'live' && active === true
      };
    }
    // A numeric snowflake may have lost precision in JSON. Compare only
    // identifiers whose original decimal spelling is known.
    const discord_url =
      isDiscordThread(url) &&
      [thread.guild_id, thread.thread_id].every(
        (value, index) =>
          (!record.shared_kind &&
            typeof value !== 'string' &&
            !Number.isSafeInteger(value)) ||
          ((typeof value === 'string' || Number.isSafeInteger(value)) &&
            String(value) === url.split('/')[index + 4])
      )
        ? url
        : null;
    const discord_state = unreadable
      ? 'unreadable'
      : url && !discord_url
        ? 'invalid'
        : active === false
          ? 'stopped'
          : !threads || active !== true || (thread && !url)
            ? 'checking'
            : discord_url
              ? 'ready'
              : 'pending';
    return {
      discord_url,
      discord_state,
      discord_pending: discord_state === 'pending'
    };
  }
  return { threads, sessionDiscord };
}

/** How many other rows the opening shows before pointing at the full list. */
const REMAINING_DEPLOY_LIMIT = 5;

/**
 * @typedef {{ failure: any, at: number|null, log_path: unknown }} DeployCause
 * @typedef {{ row: string, ids: string[], latest: any, causes: DeployCause[], fix: string|null, wait: string|null, exhausted: boolean, skipped: boolean }} RemainingDeploy
 */

/**
 * The record at the end of one deploy's replacements, or null once a success
 * covers `row`. A covering success can replace a record before its retry
 * settles, so `superseded_by` is read before `retry_of`.
 *
 * @param {Record<string, any>} operations
 * @param {string} operation_id
 * @param {string} row
 * @returns {string|null}
 */
function unresolvedTip(operations, operation_id, row) {
  /** @type {Set<string>} */
  const seen = new Set();
  let tip = operation_id;
  while (true) {
    const operation = operations[tip];
    if (
      operation.state === 'succeeded' ||
      operation.subject_coverage?.[row] ||
      operation.coverage_resumed?.[row]
    ) {
      return null;
    }
    seen.add(tip);
    const next = operations[operation.superseded_by]
      ? operation.superseded_by
      : Object.keys(operations)
          .filter((id) => operations[id]?.retry_of === tip)
          .sort(
            (left, right) =>
              (operations[left].requested_at || 0) -
              (operations[right].requested_at || 0)
          )[0];
    if (!next || seen.has(next)) {
      return tip;
    }
    tip = next;
  }
}

/**
 * @param {any} left
 * @param {any} right
 */
function sameFailure(left, right) {
  return (
    left.code === right.code &&
    left.fingerprint === right.fingerprint &&
    (left.summary || left.detail || '') ===
      (right.summary || right.detail || '')
  );
}

/**
 * The failures one record holds: its own, after the first one its script
 * retry replaced when the two differ.
 *
 * @param {any} operation
 * @returns {DeployCause[]}
 */
function deployCauses(operation) {
  const { failure, retry, finished_at, log_path } = operation;
  const first = retry?.first_failure;
  return [
    ...(first && !sameFailure(first, failure)
      ? [{ failure: first, at: retry.first_failed_at ?? finished_at, log_path }]
      : []),
    { failure, at: finished_at, log_path }
  ];
}

/**
 * @param {DeployCause} left
 * @param {DeployCause} right
 */
function byTime(left, right) {
  return (left.at || 0) - (right.at || 0);
}

/**
 * The fix wait of one row, and every wait whose spent repair counts for it. A
 * Bead-less deploy looks only at waits of this repository's deploys, because
 * a manual check waits under the same key form.
 *
 * @param {any} queue
 * @param {string} repo
 * @param {string} row
 * @param {string[]} chain - Every record of the row's retry chain.
 * @returns {{ own: any, spent: any[] }}
 */
function rowFixWaits(queue, repo, row, chain) {
  const operations = queue.repo_operations;
  if (!row.startsWith('repo-op:')) {
    const own = queue.fix_waits?.[row] ?? null;
    return { own, spent: own ? [own] : [] };
  }
  const waits = Object.entries(queue.fix_waits || {}).filter(([key]) => {
    const origin = key.startsWith('repo-op:')
      ? operations[key.slice('repo-op:'.length)]
      : null;
    return (
      origin?.kind === 'deploy' &&
      typeof origin.repo_id === 'string' &&
      resolutionRoot(origin.repo_id) === repo
    );
  });
  const own = waits
    .filter(
      ([key, wait]) =>
        chain.includes(key.slice('repo-op:'.length)) ||
        chain.includes(wait.rerun_operation_id) ||
        (Number.isInteger(wait.rerun_manual_run_id) &&
          chain.some(
            (id) => operations[id].manual_run_id === wait.rerun_manual_run_id
          ))
    )
    .map(([, wait]) => wait)
    .sort((left, right) => (left.entered_at || 0) - (right.entered_at || 0))
    .at(-1);
  return { own: own ?? null, spent: waits.map(([, wait]) => wait) };
}

/**
 * The unresolved deploy failures of one repository, one entry per row and
 * retry chain, newest first. Equal messages or fingerprints never join two
 * entries: one message has come from separate causes.
 *
 * @param {any} queue
 * @param {string} repo - A resolved root.
 * @returns {RemainingDeploy[]}
 */
function remainingDeploys(queue, repo) {
  /** @type {Record<string, any>} */
  const operations = queue.repo_operations || {};
  /** @type {Map<string, { bead: string|null, tip: string, ids: string[] }>} */
  const groups = new Map();
  for (const [id, operation] of Object.entries(operations)) {
    if (
      operation?.kind !== 'deploy' ||
      operation.state !== 'failed' ||
      !operation.failure ||
      operation.dismissed ||
      typeof operation.repo_id !== 'string' ||
      resolutionRoot(operation.repo_id) !== repo
    ) {
      continue;
    }
    const beads =
      operation.source === 'manual'
        ? []
        : (operation.subjects || []).map(
            (/** @type {any} */ subject) => subject.bead_id
          );
    for (const bead of beads.length > 0 ? beads : [null]) {
      const tip = unresolvedTip(operations, id, bead ?? '');
      if (tip === null || operations[tip].dismissed) {
        continue;
      }
      const key = JSON.stringify([tip, bead]);
      const group = groups.get(key);
      if (group) {
        group.ids.push(id);
      } else {
        groups.set(key, { bead, tip, ids: [id] });
      }
    }
  }
  return [...groups.values()]
    .map(({ bead, tip, ids }) => {
      const failed = ids
        .slice()
        .sort(
          (left, right) =>
            (operations[left].finished_at || 0) -
            (operations[right].finished_at || 0)
        );
      const latest_id = failed[failed.length - 1];
      const latest = operations[latest_id];
      const row = bead ?? 'repo-op:' + latest_id;
      const { own, spent } = rowFixWaits(queue, repo, row, [...ids, tip]);
      // Only a record of one Bead alone can say whose wait it carries.
      const wait =
        own ??
        failed
          .map((id) => operations[id])
          .filter(
            (operation) =>
              operation.fix_wait && operation.subjects?.length === 1
          )
          .at(-1)?.fix_wait;
      return {
        row,
        ids,
        latest,
        causes: failed
          .flatMap((id) => deployCauses(operations[id]))
          .sort(byTime)
          // Rechecks repeat one failure; its latest record stands for the run.
          .filter(
            ({ failure }, index, all) =>
              !all[index + 1] || !sameFailure(failure, all[index + 1].failure)
          ),
        fix: wait?.bead_id || latest.recovery?.handoff?.handoff_bead_id || null,
        wait: wait?.state || null,
        exhausted: [...spent, ...(own || !wait ? [] : [wait])].some((entry) => {
          const identity = operationIncidentFingerprint(
            entry.failure_repo || latest.repo_id,
            latest
          );
          return (
            // The Worker refuses a second wait for any identity used before.
            (entry.used_identities || []).includes(identity) ||
            (entry.state === 'exhausted' && entry.failure_identity === identity)
          );
        }),
        skipped: failed.some((id) => operations[id].pr_skips?.[row])
      };
    })
    .reverse()
    .sort((left, right) =>
      byTime(
        right.causes[right.causes.length - 1],
        left.causes[left.causes.length - 1]
      )
    );
}

/**
 * @param {unknown} value
 */
function flat(value) {
  return sanitizeOutput(value).replace(/\s+/g, ' ').trim();
}

/** @param {number|null} at */
function clock(at) {
  if (typeof at !== 'number') {
    return '시각 미상';
  }
  const date = new Date(at);
  /** @param {number} value */
  const two = (value) => String(value).padStart(2, '0');
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * @param {RemainingDeploy} item
 * @param {string} [mark]
 * @returns {string[]}
 */
function remainingDeployLines(item, mark = '') {
  return [
    `- ${flat(item.row)} · 대상 ${flat(item.latest.target_sha).slice(0, 7) || '미상'} · 수정 이슈 ${flat(item.fix) || '없음'}` +
      (item.wait ? ` · 수정 대기 ${flat(item.wait)}` : '') +
      ` · 자동 수리 ${item.exhausted ? '소진' : '가능'}` +
      (item.skipped ? ' · 건너뜀' : '') +
      mark,
    ...item.causes.map(
      (cause) =>
        `  - ${flat(cause.failure.code) || '원인 미상'} ${clock(cause.at)} ${flat(cause.log_path) || '로그 없음'}`
    )
  ];
}

/**
 * The unresolved deploy failures a deploy conversation reads beside its own
 * (dotfiles `worker-conversation-entry.md`, Remaining deployment failures).
 * It is evidence only and names no authority over another row. Only the retry
 * chain the opening is about stands outside the count; another chain of the
 * same row keeps its own target and logs.
 * The full-list command prints this same block without `list_command`, which
 * lifts the cap.
 *
 * @param {any} queue - A snapshot, or the queue file as stored.
 * @param {string} repo - A resolved root.
 * @param {string} row - The opening row.
 * @param {string|null} operation_id - The deploy the opening is about; without
 * one, the row's newest chain is.
 * @param {string} [list_command]
 * @returns {string} Empty when nothing remains to show.
 */
export function remainingDeployBlock(
  queue,
  repo,
  row,
  operation_id,
  list_command
) {
  const remaining = remainingDeploys(queue, repo);
  const opening = remaining.find(
    (item) =>
      item.row === row && (!operation_id || item.ids.includes(operation_id))
  );
  const others = remaining.filter((item) => item !== opening);
  const lines = opening?.causes.some(
    (cause) => !sameFailure(cause.failure, opening.latest.failure)
  )
    ? remainingDeployLines(opening, ' · 이번 실패')
    : [];
  if (others.length === 0 && lines.length === 0) {
    return '';
  }
  const shown = list_command ? others.slice(0, REMAINING_DEPLOY_LIMIT) : others;
  return [
    `남은 배포 실패: ${others.length}건`,
    ...lines,
    ...shown.flatMap((item) => remainingDeployLines(item)),
    ...(shown.length < others.length ? [`전체 목록: ${list_command}`] : [])
  ].join('\n');
}
