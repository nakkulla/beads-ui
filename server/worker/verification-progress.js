/**
 * Repo-operation checks have their own execution journal. A workflow
 * pre-handoff ticket never authorizes a PR action or a cleanup retry.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lastAttemptOutput, scanBoundaryLines } from './repo-operation-log.js';
import { digest, privateBytes, privateRecord } from './verification-queue.js';
import { validWorkerDecision, workerDecision } from './work-recovery-policy.js';

/**
 * @param {any} pin
 * @param {string} operation_id
 */
export function verificationProgressFile(pin, operation_id) {
  const state =
    process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(
    state,
    'bdui',
    'verification-progress',
    digest([pin.request_id, pin.attempt_id, operation_id]),
    'repair.json'
  );
}

/**
 * @param {any} queue
 * @param {string} id
 */
export function verificationStop(queue, id) {
  const intent = queue.completion_intents?.[id];
  const pin = intent?.worker_decision;
  if (
    !validWorkerDecision(pin) ||
    !queue.auto_merge ||
    intent.subject.role !== 'root' ||
    !intent.subject.pr_url ||
    queue.merge_shelved?.[id] ||
    queue.repo_ops_opt_out?.verify ||
    queue.auto_merge_skips?.[id] ||
    queue.verify_repairs?.[intent.subject.pr_url]?.reservation ||
    intent.active_op
  ) {
    return null;
  }
  const pre =
    intent.phase === 'holding' &&
    intent.hold?.cause === 'verify_failure' &&
    intent.hold.head_sha === intent.subject.head_sha &&
    !intent.subject.merged_sha;
  const post =
    intent.phase === 'cleaning' &&
    intent.subject.merged_sha &&
    queue.cleanup_failed?.[id]?.step === 'repo_operations';
  const operation_id = pre
    ? intent.hold.operation_id
    : post
      ? queue.cleanup_failed[id].verify_operation_id
      : null;
  const op = operation_id && queue.repo_operations?.[operation_id];
  const stage = pre ? 'pre_merge' : 'post_merge';
  const head_sha = intent.merge_head_sha || intent.subject.head_sha;
  const candidate = pre ? head_sha : intent.subject.merged_sha;
  if (
    !op ||
    op.kind !== 'verify' ||
    op.source !== 'automatic' ||
    op.verify_stage !== stage ||
    op.target ||
    op.target_sha !== candidate ||
    op.target_base !== intent.target_base ||
    op.verify_head_sha !== head_sha ||
    !op.subjects?.some(
      (/** @type {any} */ row) =>
        row.bead_id === id && row.merged_sha === candidate
    ) ||
    (pre &&
      (op.effective_base_sha !== intent.hold.base_sha ||
        op.pr_verifications?.[id]?.pr_url !== intent.subject.pr_url)) ||
    op.state !== 'failed' ||
    !op.script_path ||
    !op.script_blob_sha ||
    op.failure?.code !== 'script_failed' ||
    !op.failure.evidence_confirmed ||
    op.failure.interrupted ||
    op.cancel_request ||
    op.dismissed ||
    op.signal ||
    op.execution_hold ||
    op.recovery?.outcome_uncertain ||
    !Number.isInteger(op.exit_code) ||
    op.exit_code < 1 ||
    op.exit_code >= 124 ||
    !Number.isSafeInteger(op.started_at) ||
    !Number.isSafeInteger(op.finished_at) ||
    op.finished_at < op.started_at ||
    !op.log_digest ||
    !op.log_path ||
    (intent.reverify_results || []).some(
      (/** @type {any} */ result) =>
        result.operation_id === operation_id && result.outcome === 'cancelled'
    )
  ) {
    return null;
  }
  return {
    pin,
    op,
    operation_id,
    candidate,
    head_sha,
    stage,
    pr_url: intent.subject.pr_url
  };
}

/** @param {any} stop */
export function progressInstructions(stop) {
  const { pin, op, operation_id, stage, candidate } = stop;
  const file = verificationProgressFile(pin, operation_id);
  const binding = {
    version: 1,
    request_id: pin.request_id,
    attempt_id: pin.attempt_id,
    stage,
    operation_id,
    candidate,
    base_sha: op.effective_base_sha,
    failure_sha256: op.log_digest
  };
  return [
    '자동 진단이다. 질문과 권한 변경 없이 원인과 회복을 확인한다. 병합·배포·전체 검사 명령은 실행하지 않는다.',
    '같은 입력에서 실제 관련 검사를 실행해 실패·영향 항목이 모두 통과했을 때만 아래 디렉터리를 0700으로 만들고 비공개 파일에 0600으로 원자 저장한다. 근거가 없으면 기존 대기로 끝낸다.',
    file,
    JSON.stringify(binding),
    '위 JSON에 causes(실패 항목별 안정된 원인 ID), affected_items, related 배열을 넣는다. related 각 항목은 items, candidate, command 배열, exit, capture(같은 디렉터리의 비공개 파일명), sha256이다. 순환 때는 관련 원인을 함께 검증한다. 같은 원인의 독립된 회복 근거는 execution-dispatch.md의 recovery.observations 두 검사와 before, after로 기록한다. 원문을 대화에 복사하지 않는다.'
  ].join('\n');
}

/** @param {unknown} value */
function reference(value) {
  return typeof value === 'string' && /^[a-z0-9_.:-]{1,160}$/i.test(value);
}

/** @param {Buffer} bytes */
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** @param {string} value */
function stableCause(value) {
  return value
    .toLowerCase()
    .replace(/[-_.:](?:run|pid|tmp|job|attempt)?[0-9]{4,}$/, '');
}

/**
 * Repeated failures of one cause need an independently observed transition.
 * Both probes use the same command, items and resource, before related tests.
 *
 * @param {any} proof
 * @param {string} directory
 * @param {number} start
 * @param {number} end
 * @param {Set<string>} signals
 */
function recoverySignal(proof, directory, start, end, signals) {
  const recovery = proof.recovery;
  const probes = recovery?.observations;
  if (
    !Array.isArray(probes) ||
    probes.length !== 2 ||
    recovery.before !== proof.failure_sha256 ||
    !signals.has(recovery.after)
  ) {
    return null;
  }
  const [first, last] = probes;
  if (
    !Number.isInteger(first.exit) ||
    first.exit < 1 ||
    first.exit >= 124 ||
    last.exit !== 0 ||
    !Array.isArray(first.command) ||
    !first.command.length ||
    digest(first.command) !== digest(last.command) ||
    !Array.isArray(first.items) ||
    !first.items.length ||
    digest(first.items) !== digest(last.items)
  ) {
    return null;
  }
  /** @type {any[]} */
  const observations = [];
  let at = start;
  for (const probe of probes) {
    if (probe.candidate !== proof.candidate || !reference(probe.capture)) {
      return null;
    }
    const file = path.join(directory, probe.capture);
    const bytes = privateBytes(file);
    const modified = fs.lstatSync(file).mtimeMs;
    if (sha256(bytes) !== probe.sha256 || modified < at || modified > end) {
      return null;
    }
    at = modified;
    observations.push(JSON.parse(bytes.toString()));
  }
  const [before, after] = observations;
  if (
    !reference(before.cause) ||
    !reference(before.resource) ||
    before.cause !== after.cause ||
    before.resource !== after.resource ||
    !['failed', 'unavailable', 'degraded'].includes(before.state) ||
    after.state !== 'healthy' ||
    !first.items.every(
      (/** @type {string} */ item) => proof.causes[item] === before.cause
    )
  ) {
    return null;
  }
  return digest([
    stableCause(before.cause),
    stableCause(before.resource),
    before.state
  ]);
}

/**
 * Read back the last actual invocation and fresh related checks. Never
 * count another PR's comparison log as the cause or the recovery.
 *
 * @param {any} queue
 * @param {string} id
 * @returns {Record<string,any>|null}
 */
export function verificationProgress(queue, id) {
  try {
    const stop = verificationStop(queue, id);
    if (!stop) {
      return null;
    }
    const { pin, op, operation_id, stage, candidate, pr_url, head_sha } = stop;
    const file = verificationProgressFile(pin, operation_id);
    const proof = privateRecord(file);
    if (
      !proof ||
      proof.version !== 1 ||
      proof.request_id !== pin.request_id ||
      proof.attempt_id !== pin.attempt_id ||
      proof.operation_id !== operation_id ||
      proof.stage !== stage ||
      proof.candidate !== candidate ||
      proof.failure_sha256 !== op.log_digest ||
      proof.base_sha !== op.effective_base_sha ||
      !Array.isArray(proof.affected_items) ||
      !proof.affected_items.length ||
      !Array.isArray(proof.related) ||
      !proof.related.length ||
      !proof.causes ||
      Array.isArray(proof.causes)
    ) {
      return null;
    }
    // The server records the process launch. The child records the actual
    // command start later, so use its matching start/end pair for the digest.
    const bytes = fs.readFileSync(op.log_path);
    const [start, end] = scanBoundaryLines(bytes).slice(-2);
    if (
      start?.event !== 'start' ||
      end?.event !== 'end' ||
      start.payload.attempt_id !== op.attempt_id ||
      end.payload.attempt_id !== op.attempt_id ||
      end.payload.exit_code !== op.exit_code ||
      end.payload.at !== op.finished_at ||
      typeof start.payload.at !== 'number' ||
      start.payload.at > op.finished_at ||
      end.payload.signal ||
      end.payload.timed_out ||
      end.payload.cancelled ||
      end.payload.cleanup_unconfirmed
    ) {
      return null;
    }
    const log = lastAttemptOutput(bytes, start.payload.at);
    if (
      !log.confirmed ||
      !log.bytes.length ||
      sha256(log.bytes) !== op.log_digest
    ) {
      return null;
    }
    const items = Object.keys(proof.causes).sort();
    const causes = items.map((item) => proof.causes[item]);
    if (!items.length || !causes.every(reference) || !items.every(reference)) {
      return null;
    }
    const stable = causes.map(stableCause);
    /** @type {Set<string>} */
    const covered = new Set();
    /** @type {Set<string>} */
    const signals = new Set();
    let earliest = Infinity;
    for (const related of proof.related) {
      if (
        related.exit !== 0 ||
        related.candidate !== candidate ||
        !Array.isArray(related.command) ||
        !related.command.length ||
        !related.command.every(
          (/** @type {unknown} */ arg) => typeof arg === 'string' && arg
        ) ||
        !Array.isArray(related.items) ||
        !related.items.length ||
        !related.items.every(reference) ||
        !reference(related.capture) ||
        ['.', '..', 'repair.json'].includes(related.capture)
      ) {
        return null;
      }
      const capture = path.join(path.dirname(file), related.capture);
      const bytes = privateBytes(capture);
      earliest = Math.min(earliest, fs.lstatSync(capture).mtimeMs);
      if (
        !bytes.length ||
        sha256(bytes) !== related.sha256 ||
        related.sha256 === proof.failure_sha256 ||
        earliest < op.finished_at
      ) {
        return null;
      }
      signals.add(related.sha256);
      for (const item of related.items) {
        covered.add(item);
      }
    }
    const prior = (
      queue.completion_intents[id].verification_progress || []
    ).filter((/** @type {any} */ item) => item.stage === stage);
    const repeated = prior.findIndex((/** @type {any} */ old) =>
      stable.some((cause) => old.causes.includes(cause))
    );
    const transition = proof.recovery?.observations
      ? recoverySignal(
          proof,
          path.dirname(file),
          op.finished_at,
          earliest,
          signals
        )
      : null;
    if (proof.recovery?.observations && !transition) {
      return null;
    }
    if (repeated !== -1) {
      const interval = prior.slice(repeated);
      const combined = new Set([
        ...stable,
        ...interval.flatMap((/** @type {any} */ old) => old.causes)
      ]);
      const cycle = new Set([
        ...items,
        ...interval.flatMap((/** @type {any} */ old) => old.items)
      ]);
      const joint =
        combined.size > 1 &&
        !interval.some((/** @type {any} */ old) =>
          [...cycle].every((item) => old.covered.includes(item))
        );
      const recovered =
        transition &&
        !interval.some(
          (/** @type {any} */ old) => old.transition === transition
        );
      if (
        ![...cycle].every((item) => covered.has(item)) ||
        !(joint || recovered)
      ) {
        return null;
      }
    }
    if (
      ![...items, ...proof.affected_items].every((item) => covered.has(item)) ||
      prior.some(
        (/** @type {any} */ old) =>
          old.operation_id === operation_id ||
          (!transition &&
            old.signals.some((/** @type {string} */ signal) =>
              signals.has(signal)
            ))
      )
    ) {
      return null;
    }
    const decision = workerDecision(pin, {
      stage,
      cause: 'verification_failure',
      condition: 'related_checks_passed',
      target: candidate,
      observed: true,
      authorized: true,
      owner_verified: true,
      evidence: [op.log_digest, ...signals]
    });
    if (decision.action !== 'repair') {
      return null;
    }
    return {
      stage,
      operation_id,
      request_id: pin.request_id,
      candidate,
      head_sha,
      pr_url,
      base_sha: op.effective_base_sha,
      script_path: op.script_path,
      script_blob_sha: op.script_blob_sha,
      failure_sha256: op.log_digest,
      related_sha256: digest(proof),
      items,
      causes: stable,
      covered: [...covered].sort(),
      signals: [...signals].sort(),
      transition,
      round: prior.length + 1
    };
  } catch {
    return null;
  }
}

/**
 * @param {any} intent
 * @param {any} basis
 */
export function reservedProgress(intent, basis) {
  return (
    !!basis?.related_sha256 &&
    validWorkerDecision(intent?.worker_decision) &&
    intent.verification_progress?.some(
      (/** @type {any} */ record) =>
        record.stage === 'pre_merge' &&
        record.operation_id === basis.operation_id &&
        record.head_sha === basis.head_sha &&
        record.pr_url === basis.pr_url &&
        record.script_path === basis.script_path &&
        record.script_blob_sha === basis.script_blob_sha &&
        record.related_sha256 === basis.related_sha256 &&
        record.request_id === intent.worker_decision.request_id
    )
  );
}

/**
 * A live PR/cleanup owner must still hold the same reservation when the
 * detached verify checkout is ready. Never use it to launch a deploy.
 *
 * @param {any} queue
 * @param {string} id
 * @param {string} prior
 * @param {string} stage
 */
export function progressGrant(queue, id, prior, stage) {
  const intent = queue.completion_intents[id];
  const operation = queue.repo_operations[prior];
  const grant = intent?.verification_progress?.find(
    (/** @type {any} */ row) =>
      row.operation_id === prior && row.stage === stage
  );
  if (
    !grant ||
    !validWorkerDecision(intent.worker_decision) ||
    !queue.auto_merge ||
    queue.merge_shelved?.[id] ||
    queue.repo_ops_opt_out?.verify ||
    queue.auto_merge_skips?.[id] ||
    operation?.state !== 'failed' ||
    operation.source !== 'automatic' ||
    operation.kind !== 'verify' ||
    operation.cancel_request ||
    operation.dismissed ||
    operation.failure?.interrupted ||
    operation.log_digest !== grant.failure_sha256 ||
    operation.effective_base_sha !== grant.base_sha ||
    operation.target_sha !== grant.candidate ||
    operation.script_blob_sha !== grant.script_blob_sha ||
    operation.script_path !== grant.script_path ||
    intent.subject.pr_url !== grant.pr_url ||
    intent.worker_decision.request_id !== grant.request_id
  ) {
    return false;
  }
  if (stage === 'post_merge') {
    return (
      intent.phase === 'cleaning' &&
      intent.active_op?.kind === 'retry_cleanup' &&
      intent.active_op.op_id === grant.completion_op_id &&
      intent.subject.merged_sha === grant.candidate &&
      queue.cleanup_failed[id]?.verify_operation_id === prior
    );
  }
  const authority = queue.merge_queue.find(
    (/** @type {any} */ row) => row.bead_id === id
  )?.authority;
  return (
    authority?.source === 'auto_reverify' &&
    reservedProgress(intent, authority.reverify) &&
    authority.reverify.operation_id === prior &&
    authority.reverify_base_sha === grant.base_sha &&
    authority.requested_head_sha === grant.head_sha &&
    intent.subject.head_sha === grant.head_sha
  );
}
