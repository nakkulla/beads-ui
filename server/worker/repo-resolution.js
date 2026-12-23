/**
 * Only the incident list is shared. The row, opening and authority remain
 * singular until the scheduler has confirmed the previous pane's death.
 *
 * @import {Queue, InteractiveSession, StoredResolveOpening} from './queue-store.js'
 * @typedef {'verify'|'deploy'} ResolutionKind
 * @typedef {'claude'|'codex'|'agy'} Provider
 * @typedef {{kind:ResolutionKind, row:string, operation_id:string|null, id:string, pin:string, beads:string[], stage:string, early:boolean, summary:Record<string,unknown>}} ResolutionItem
 * @typedef {{item:ResolutionItem, opening_id:string, provider:Provider, session_id:string|null, launched_at:number, recovered:boolean, closed:string[], reason?:string}} ResolutionOpening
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
  } else if (terminal?.op_id) {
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
