import { execFile, spawnSync } from 'node:child_process';
import nodeCrypto from 'node:crypto';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { repoOperationPolicySupported } from './repo-operation-policy.js';
import {
  createVerificationQueue,
  digest,
  privateBytes,
  privateDirectory,
  privateRecord,
  savePrivate
} from './verification-queue.js';

const CONTRACTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'generated',
  'contracts'
);

export const WORK_RECOVERY_POLICY_PATH = path.join(
  CONTRACTS_DIR,
  'work-recovery-policy.json'
);
export const WORK_RECOVERY_POLICY_PROVENANCE_PATH = path.join(
  CONTRACTS_DIR,
  'work-recovery-policy.provenance.json'
);
export const WORK_RECOVERY_RESULT_LINE_PREFIX = '대기 · recovery:';
/**
 * The newest projection schema this consumer reads. Schema 3 adds the
 * `condition_wait` entry and its `condition` reason (dotfiles-rnyd9); schema 2
 * lacks them and is still read as before, so a `[deploy]` exit 75 classified
 * under it stays `unknown_error`. Every other schema fails closed.
 */
export const SUPPORTED_SCHEMA_VERSION = 3;

/** @type {ReadonlySet<unknown>} */
const SUPPORTED_SCHEMA_VERSIONS = new Set([2, SUPPORTED_SCHEMA_VERSION]);

/** @typedef {{ readFileSync: (path: string, encoding?: string) => Buffer|string }} WorkRecoveryFs */
/**
 * @typedef {Object} WorkRecoveryLoad
 * @property {number|null} schema_version
 * @property {boolean} supported
 * @property {string|null} source_commit
 * @property {string|null} digest
 * @property {Record<string, any>|null} policy
 */
/**
 * @typedef {Object} WorkRecoveryClassification
 * @property {string} classification
 * @property {string} disposition
 * @property {string|null} reason
 * @property {string|null} next
 */

/** @type {WorkRecoveryLoad|null} */
let cached = null;

/**
 * @param {Partial<WorkRecoveryLoad>} [facts]
 * @returns {WorkRecoveryLoad}
 */
function unsupported(facts = {}) {
  return {
    schema_version: null,
    supported: false,
    source_commit: null,
    digest: null,
    policy: null,
    ...facts
  };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function stringList(value) {
  return (
    Array.isArray(value) && value.length > 0 && value.every(nonEmptyString)
  );
}

/**
 * @param {Buffer} bytes
 */
function gitBlobSha(bytes) {
  return nodeCrypto
    .createHash('sha1')
    .update(Buffer.from(`blob ${bytes.length}\0`, 'utf8'))
    .update(bytes)
    .digest('hex');
}

/**
 * @param {unknown} provenance
 * @param {Buffer} bytes
 * @param {string} digest
 */
function provenanceMatches(provenance, bytes, digest) {
  return (
    isRecord(provenance) &&
    nonEmptyString(provenance.source_repo) &&
    nonEmptyString(provenance.source_path) &&
    nonEmptyString(provenance.source_commit) &&
    provenance.bytes === bytes.length &&
    provenance.sha256 === digest &&
    provenance.source_blob_sha === gitBlobSha(bytes)
  );
}

/**
 * Validate the schema-2 projection: `result_line_reasons` is an explicit list
 * drawn from `wait_reasons`, a `wait` entry names its reason, and a
 * `reconcile` entry names its `next` step instead of a reason.
 *
 * @param {unknown} policy
 * @returns {policy is Record<string, any>}
 */
function validPolicy(policy) {
  if (
    !isRecord(policy) ||
    !stringList(policy.dispositions) ||
    !stringList(policy.wait_reasons) ||
    !isRecord(policy.classification) ||
    !nonEmptyString(policy.readiness_env) ||
    !nonEmptyString(policy.readiness_value) ||
    !stringList(policy.result_line_reasons) ||
    !policy.result_line_reasons.every((/** @type {string} */ reason) =>
      policy.wait_reasons.includes(reason)
    )
  ) {
    return false;
  }
  return Object.values(policy.classification).every(
    (entry) =>
      isRecord(entry) &&
      policy.dispositions.includes(entry.disposition) &&
      (entry.disposition !== 'wait' || nonEmptyString(entry.reason)) &&
      (entry.disposition !== 'reconcile' || nonEmptyString(entry.next))
  );
}

/**
 * Load the pinned bytes once per process; injected fs fixtures bypass cache.
 *
 * @param {{ fs?: WorkRecoveryFs }} [deps]
 * @returns {WorkRecoveryLoad}
 */
export function loadWorkRecoveryPolicy(deps = {}) {
  if (cached && !deps.fs) {
    return cached;
  }
  const fs = deps.fs || nodeFs;
  /** @type {WorkRecoveryLoad} */
  let loaded;
  try {
    const raw = fs.readFileSync(WORK_RECOVERY_POLICY_PATH);
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const digest = nodeCrypto.createHash('sha256').update(bytes).digest('hex');
    const provenance = JSON.parse(
      String(fs.readFileSync(WORK_RECOVERY_POLICY_PROVENANCE_PATH, 'utf8'))
    );
    const artifact = JSON.parse(bytes.toString('utf8'));
    const schema_version = isRecord(artifact) ? artifact.schema_version : null;
    const source_commit = isRecord(provenance)
      ? provenance.source_commit
      : null;
    loaded =
      isRecord(artifact) &&
      SUPPORTED_SCHEMA_VERSIONS.has(schema_version) &&
      provenanceMatches(provenance, bytes, digest) &&
      validPolicy(artifact.work_recovery)
        ? {
            schema_version,
            supported: true,
            source_commit,
            digest,
            policy: artifact.work_recovery
          }
        : unsupported({
            schema_version:
              typeof schema_version === 'number' ? schema_version : null,
            source_commit:
              typeof source_commit === 'string' ? source_commit : null,
            digest
          });
  } catch {
    loaded = unsupported();
  }
  if (!deps.fs) {
    cached = loaded;
  }
  return loaded;
}

/** Report whether the pinned work_recovery contract validated. */
export function workRecoveryPolicySupported() {
  return loadWorkRecoveryPolicy().supported;
}

/** Enable recovery only after both pinned contracts validate. */
export function workRecoveryReady() {
  return workRecoveryPolicySupported() && repoOperationPolicySupported();
}

/**
 * @param {string} key
 * @returns {WorkRecoveryClassification|null}
 */
export function workRecoveryClassification(key) {
  const loaded = loadWorkRecoveryPolicy();
  if (
    !loaded.supported ||
    !loaded.policy ||
    !Object.hasOwn(loaded.policy.classification, key)
  ) {
    return null;
  }
  const entry = loaded.policy.classification[key];
  return {
    classification: key,
    disposition: entry.disposition,
    reason: typeof entry.reason === 'string' ? entry.reason : null,
    next: typeof entry.next === 'string' ? entry.next : null
  };
}

/**
 * Read the result-line tokens the pinned contract advertises, verbatim.
 *
 * @returns {string[]}
 */
export function recoveryResultLineReasons() {
  const loaded = loadWorkRecoveryPolicy();
  return loaded.supported && loaded.policy
    ? [...loaded.policy.result_line_reasons]
    : [];
}

/**
 * The schema version of the validated pin, or null while it is unsupported.
 * Recovery records stamp this so a later reader knows which projection
 * classified them.
 *
 * @returns {number|null}
 */
export function workRecoveryPolicySchema() {
  const loaded = loadWorkRecoveryPolicy();
  return loaded.supported ? loaded.schema_version : null;
}

/**
 * Advertise only a validated contract, never execution authority.
 *
 * @returns {Record<string, string>}
 */
export function workRecoveryReadinessEnv() {
  const loaded = loadWorkRecoveryPolicy();
  return workRecoveryReady() && loaded.policy
    ? { [loaded.policy.readiness_env]: loaded.policy.readiness_value }
    : {};
}

/**
 * @param {string} home
 * @param {string} runner
 */
function decisionScript(home, runner) {
  const root = runner === 'agy' ? path.join('.gemini', 'config') : '.' + runner;
  return path.join(
    home,
    root,
    'skills',
    'workflow',
    'scripts',
    'worker-decision.py'
  );
}

/**
 * Return null only for a confirmed legacy installation. A failed query
 * cannot downgrade a launch, especially a continuation.
 *
 * @param {{repo:string,runner:string,attempt_id:string,lane:string,home?:string}} input
 * @returns {Promise<Record<string, any>|null>}
 */
export async function negotiateWorkerDecision({
  home = os.homedir(),
  repo,
  runner,
  attempt_id,
  lane
}) {
  const loaded = loadWorkRecoveryPolicy();
  const policy = loaded.policy?.worker_decision;
  const helper = decisionScript(home, runner);
  const entry = path.join(repo, 'scripts', 'run-verification.js');
  const shell = path.join(repo, 'scripts', 'run-tests.sh');
  const direct = path.basename(repo) === 'dotfiles';
  if (
    !workRecoveryReady() ||
    !policy ||
    !['claude', 'codex', 'agy'].includes(runner) ||
    !nodeFs.existsSync(helper) ||
    !nodeFs.existsSync(direct ? shell : entry)
  ) {
    return null;
  }
  const options = {
    cwd: repo,
    env: { HOME: home, PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' },
    timeout: 7000,
    maxBuffer: 65536
  };
  const run = promisify(execFile);
  const [installed, repository, supported] = await Promise.all([
    run('python3', [helper, '--capabilities'], options),
    direct
      ? run(shell, ['--queue-version'], options)
      : run(process.execPath, [entry, 'capabilities', '--json'], options),
    createVerificationQueue(home).supports('progress')
  ]);
  const feature = direct ? null : JSON.parse(repository.stdout);
  if (
    !isDeepStrictEqual(policy, JSON.parse(installed.stdout)) ||
    policy.version !== 1 ||
    policy.feature !== 'worker-progress-v1' ||
    !policy.lanes.includes(lane) ||
    (direct
      ? !/^\d+$/.test(repository.stdout.trim())
      : !Number.isInteger(feature?.queue_version) ||
        !Array.isArray(feature.features))
  ) {
    throw new Error('worker_decision_unconfirmed');
  }
  if (
    !supported ||
    (direct
      ? repository.stdout.trim() !== '1'
      : feature.queue_version !== 1 ||
        !['run', 'result', 'pre-handoff', policy.feature].every((key) =>
          feature.features.includes(key)
        ))
  ) {
    return null;
  }
  return {
    version: policy.version,
    digest: loaded.digest,
    source_commit: loaded.source_commit,
    runner,
    lane,
    attempt_id,
    request_id: digest(['worker', attempt_id])
  };
}

/** @param {any} pin */
export function validWorkerDecision(pin) {
  const loaded = loadWorkRecoveryPolicy();
  return (
    !!pin &&
    workRecoveryReady() &&
    loaded.policy?.worker_decision?.version === 1 &&
    pin.version === 1 &&
    pin.digest === loaded.digest &&
    pin.source_commit === loaded.source_commit &&
    ['headless', 'session'].includes(pin.lane) &&
    ['claude', 'codex', 'agy'].includes(pin.runner) &&
    nonEmptyString(pin.attempt_id) &&
    pin.request_id === digest(['worker', pin.attempt_id])
  );
}

/**
 * @param {any} pin
 * @param {string} [home]
 */
function decisionFile(pin, home = os.homedir()) {
  return path.join(
    createVerificationQueue(home).directory,
    'decision-' + pin.request_id + '.json'
  );
}

/**
 * @param {any} pin
 * @param {string} [home]
 * @returns {Record<string,string>}
 */
export function workerDecisionEnv(pin, home = os.homedir()) {
  if (!validWorkerDecision(pin)) {
    return {};
  }
  const file = decisionFile(pin, home);
  privateDirectory(path.dirname(file));
  return {
    BDUI_WORKER_DECISION: '1',
    BDUI_WORKER_DECISION_FILE: file,
    BDUI_WORKER_DECISION_REQUEST: pin.request_id,
    BDUI_WORKER_ORIGINAL_ATTEMPT: pin.attempt_id
  };
}

/**
 * @param {any} pin
 * @param {any} decision
 * @param {string} [home]
 */
export function claimDecisionNotice(pin, decision, home = os.homedir()) {
  if (
    !validWorkerDecision(pin) ||
    decision?.action !== 'ask' ||
    !/^[a-f0-9]{64}$/.test(decision.question_id) ||
    decision.request_id !== pin.request_id ||
    decision.attempt_id !== pin.attempt_id
  ) {
    return false;
  }
  return savePrivate(
    decisionFile(pin, home) + '.notice-' + decision.question_id,
    { question_id: decision.question_id },
    true
  );
}

/**
 * An immutable notice is separate from reserving the question. A newly
 * supplied diagnosis or a crash before dispatch can leave the latter pending.
 *
 * @param {any} attempt
 * @param {string} [home]
 */
export function pendingWorkerConflict(attempt, home = os.homedir()) {
  const pin = attempt.worker_decision;
  if (
    !validWorkerDecision(pin) ||
    attempt.control ||
    attempt.withdrawn ||
    attempt.hub_close_intent ||
    attempt.dismissed_at ||
    !attempt.claim_actor ||
    (pin.owner && pin.owner !== attempt.claim_actor)
  ) {
    return false;
  }
  try {
    const file = decisionFile(pin, home);
    const event = privateRecord(file);
    if (
      !event ||
      event.answer ||
      event.paused ||
      event.cancelled ||
      event.held ||
      event.request_id !== pin.request_id ||
      event.attempt_id !== pin.attempt_id ||
      !['intent_conflict', 'adr_conflict'].includes(event.cause)
    ) {
      return false;
    }
    const saved = pin.outcome;
    if (saved?.question_id && saved.action === 'ask') {
      return (
        saved.target === event.target &&
        saved.stage === event.stage &&
        !privateRecord(file + '.notice-' + saved.question_id)
      );
    }
    return saved?.event_key !== digest(event);
  } catch {
    return false;
  }
}

/**
 * Only references and guard facts leave the server. The installed helper
 * owns question deduplication and current-answer consumption.
 *
 * @param {any} pin
 * @param {any} event
 * @param {string} [home]
 * @returns {Record<string,any>}
 */
export function workerDecision(pin, event, home = os.homedir()) {
  const unknown = { version: 1, action: 'reconcile' };
  if (
    !validWorkerDecision(pin) ||
    !isRecord(event) ||
    ![event.cause, event.target].every(
      (value) =>
        typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value)
    )
  ) {
    return unknown;
  }
  const context = {
    version: 1,
    request_id: pin.request_id,
    attempt_id: pin.attempt_id,
    lane: pin.lane
  };
  const fields = [
    'stage',
    'condition',
    'target',
    'cause',
    'evidence',
    'observed',
    'owner_verified',
    'authorized',
    'paused',
    'held',
    'cancelled',
    'legacy_question',
    'loss',
    'incompatible',
    'adr_id',
    'current_adr',
    'supersession_approved'
  ];
  const input = {
    ...context,
    ...Object.fromEntries(fields.map((key) => [key, event[key]])),
    ...(event.answer
      ? {
          answer: Object.fromEntries(
            ['question_id', 'target', 'source', 'reviewed', 'answer_ref'].map(
              (key) => [key, event.answer[key]]
            )
          )
        }
      : {})
  };
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    PYTHONDONTWRITEBYTECODE: '1',
    BDUI_ATTEMPT_ID: pin.attempt_id,
    BDUI_WORKER_DECISION: '1'
  };
  const script = decisionScript(home, pin.runner);
  try {
    const policy = loadWorkRecoveryPolicy().policy?.worker_decision;
    const options = {
      env,
      timeout: 3000,
      maxBuffer: 16384,
      encoding: /** @type {const} */ ('utf8')
    };
    const check = spawnSync('python3', [script, '--capabilities'], options);
    if (
      check.status !== 0 ||
      !isDeepStrictEqual(JSON.parse(check.stdout), policy)
    ) {
      return unknown;
    }
    const child = spawnSync('python3', [script, '--json'], {
      ...options,
      input: JSON.stringify(input)
    });
    const result = JSON.parse(child.stdout);
    if (
      child.status !== 0 ||
      result.version !== 1 ||
      !policy.actions.includes(result.action) ||
      result.attempt_id !== context.attempt_id ||
      result.request_id !== context.request_id ||
      result.stage !== event.stage ||
      result.condition !== event.condition ||
      !Array.isArray(event.evidence) ||
      !isDeepStrictEqual(
        result.evidence,
        [...new Set(event.evidence)].sort()
      ) ||
      (['ask', 'resume'].includes(result.action) &&
        !/^[a-f0-9]{64}$/.test(result.question_id))
    ) {
      return unknown;
    }
    return { ...result, cause: event.cause, target: event.target };
  } catch {
    return unknown;
  }
}

/**
 * Read the helper's reservation after a lost reply. receipt_store hashes
 * the pair with Python's default JSON separators. Only the provider can
 * establish that the reservation exists and whether it has an answer.
 *
 * @param {string} home
 * @param {any} result
 * @param {any} event
 */
function reservedQuestion(home, result, event) {
  if (!/^[a-f0-9]{64}$/.test(result.question_id)) {
    return null;
  }
  const key = nodeCrypto
    .createHash('sha256')
    .update('["worker-decision-v1", "' + result.question_id + '"]')
    .digest('hex');
  const row = privateRecord(
    path.join(
      home,
      '.local',
      'state',
      'dotfiles',
      'execution-evidence',
      key,
      'question.json'
    )
  );
  return row?.target === event.target &&
    ['request_id', 'attempt_id', 'stage', 'condition', 'evidence'].every(
      (field) => isDeepStrictEqual(row.request?.[field], result[field])
    )
    ? row
    : null;
}

/**
 * A terminal wait label carries no conflict evidence. A stage may supply
 * the private, attempt-bound event before parking, never an approval.
 *
 * @param {any} attempt
 * @param {string} reason
 * @param {string} [home]
 * @returns {Record<string,any>}
 */
export function decideWorkerStop(attempt, reason, home = os.homedir()) {
  const pin = attempt.worker_decision;
  if (!validWorkerDecision(pin)) {
    return { action: 'reconcile' };
  }
  try {
    const provided = privateRecord(decisionFile(pin, home));
    if (
      provided &&
      (provided.attempt_id !== pin.attempt_id ||
        provided.request_id !== pin.request_id ||
        provided.version !== 1 ||
        provided.lane !== pin.lane ||
        provided.answer)
    ) {
      return { action: 'reconcile' };
    }
    const causes = /** @type {Record<string,string>} */ ({
      authority: 'authority_required',
      no_progress: 'two_no_progress_repeats',
      credential: 'credential_missing',
      provider: 'usage_limit',
      prerequisite: 'prerequisite_missing',
      condition: 'condition_wait'
    });
    const event = provided || {
      stage: 'implementation',
      target: attempt.head_oid || attempt.attempt_id,
      condition: 'recheck_' + reason,
      cause: attempt.cause_detail?.tool_failure
        ? 'local_code_defect'
        : causes[reason] || 'unknown_outcome',
      evidence: [attempt.attempt_id],
      observed: true,
      authorized: true,
      owner_verified: true
    };
    const checked = {
      ...event,
      owner_verified: !!attempt.claim_actor && event.owner_verified === true,
      held: event.held || attempt.status === 'held',
      paused: event.paused || attempt.status === 'paused',
      cancelled: event.cancelled || !!attempt.control,
      legacy_question: event.legacy_question || !!attempt.leaf_limit_question
    };
    if (
      !provided ||
      !['intent_conflict', 'adr_conflict'].includes(event.cause) ||
      checked.held ||
      checked.paused ||
      checked.cancelled ||
      checked.legacy_question ||
      !checked.owner_verified ||
      event.observed !== true ||
      event.authorized !== true
    ) {
      return workerDecision(pin, checked, home);
    }
    const file = decisionFile(pin, home);
    const marker = file + '.dispatch-' + digest([attempt.claim_actor, checked]);
    const first = savePrivate(marker, { request_id: pin.request_id }, true);
    const result = workerDecision(pin, checked, home);
    if (
      !first &&
      result.action === 'hold' &&
      result.question_id &&
      privateRecord(marker)?.request_id === pin.request_id &&
      !privateRecord(file + '.notice-' + result.question_id)
    ) {
      const reservation = reservedQuestion(home, result, event);
      if (reservation && !reservation.answer_ref) {
        return { ...result, action: 'ask', event_key: digest(event) };
      }
    }
    return { ...result, event_key: digest(event) };
  } catch {
    return { action: 'reconcile' };
  }
}

/**
 * The conversation reviews the answer against the current target. Only the
 * original reservation may consume it, after the window has handed back.
 *
 * @param {any} attempt
 * @param {string|undefined} home
 * @param {string} current_target
 * @returns {Record<string,any>|null}
 */
export function workerAnswer(attempt, home = os.homedir(), current_target) {
  const pin = attempt.worker_decision;
  const question = pin?.outcome;
  if (
    !validWorkerDecision(pin) ||
    !attempt.claim_actor ||
    attempt.claim_actor !== pin.owner ||
    !current_target ||
    current_target !== question?.target ||
    attempt.withdrawn ||
    attempt.hub_close_intent ||
    attempt.control ||
    !(
      ['waiting', 'parked'].includes(attempt.status) ||
      (attempt.status === 'running' &&
        ['conversation', 'resuming'].includes(attempt.continuity?.phase))
    ) ||
    question?.action !== 'ask'
  ) {
    return null;
  }
  try {
    const event = privateRecord(decisionFile(pin, home));
    if (
      !event ||
      event.attempt_id !== pin.attempt_id ||
      event.request_id !== pin.request_id ||
      event.lane !== pin.lane ||
      event.stage !== question.stage ||
      event.target !== question.target ||
      event.cause !== question.cause ||
      event.answer?.source !== 'user' ||
      event.answer.reviewed !== true ||
      event.answer.question_id !== question.question_id ||
      event.answer.target !== question.target
    ) {
      return null;
    }
    if (
      event.authorized !== true ||
      event.owner_verified !== true ||
      event.observed !== true ||
      event.paused ||
      event.cancelled ||
      event.held ||
      event.legacy_question ||
      !Array.isArray(event.evidence) ||
      !isDeepStrictEqual([...new Set(event.evidence)].sort(), question.evidence)
    ) {
      return null;
    }
    const marker =
      decisionFile(pin, home) + '.answer-' + digest([pin.owner, event]);
    const first = savePrivate(
      marker,
      { question_id: question.question_id },
      true
    );
    const result = workerDecision(pin, event, home);
    if (
      !first &&
      result.action === 'hold' &&
      result.question_id === question.question_id &&
      privateRecord(marker)?.question_id === result.question_id &&
      reservedQuestion(home, result, event)?.answer_ref ===
        event.answer.answer_ref &&
      event.answer.answer_ref
    ) {
      return { ...result, action: 'resume' };
    }
    return result.action === 'resume' &&
      result.question_id === question.question_id
      ? result
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {any} attempt
 * @param {string} [home]
 */
export function pendingWorkerRecovery(attempt, home = os.homedir()) {
  const pin = attempt.worker_decision;
  try {
    return (
      validWorkerDecision(pin) &&
      Number.isSafeInteger(pin.at) &&
      privateRecord(decisionFile(pin, home))?.recovery?.since === pin.at
    );
  } catch {
    return false;
  }
}

/**
 * A handoff line is not evidence that a stopped Worker can continue.
 * Require a fresh private probe tied to the recorded stop and active head.
 *
 * @param {any} attempt
 * @param {string|undefined} home
 * @param {string} current_target
 */
export function workerRecoveryReady(
  attempt,
  home = os.homedir(),
  current_target
) {
  const pin = attempt.worker_decision;
  const stop = pin?.outcome;
  if (
    !validWorkerDecision(pin) ||
    !['wait', 'repair'].includes(stop?.action) ||
    !attempt.claim_actor ||
    attempt.claim_actor !== pin.owner ||
    !current_target ||
    !Number.isSafeInteger(pin.at) ||
    attempt.withdrawn ||
    attempt.control ||
    attempt.hub_close_intent ||
    ['credential_missing', 'usage_limit', 'prerequisite_missing'].includes(
      stop.cause
    )
  ) {
    return false;
  }
  try {
    const file = decisionFile(pin, home);
    const proof = privateRecord(file)?.recovery;
    if (
      !proof ||
      proof.exit !== 0 ||
      proof.target !== current_target ||
      proof.request_id !== pin.request_id ||
      proof.attempt_id !== pin.attempt_id ||
      proof.stage !== stop.stage ||
      proof.condition !== stop.condition ||
      proof.since !== pin.at ||
      !isDeepStrictEqual(proof.evidence, stop.evidence) ||
      !Array.isArray(proof.command) ||
      !proof.command.length ||
      !proof.command.every(
        (/** @type {any} */ arg) => typeof arg === 'string' && arg
      ) ||
      !/^[0-9a-zA-Z_-]{1,80}$/.test(proof.capture)
    ) {
      return false;
    }
    const capture = file + '.probe-' + proof.capture;
    const bytes = privateBytes(capture);
    return (
      bytes.length > 0 &&
      nodeFs.lstatSync(capture).mtimeMs >= pin.at &&
      nodeCrypto.createHash('sha256').update(bytes).digest('hex') ===
        proof.sha256
    );
  } catch {
    return false;
  }
}

/** Read the producer's optional leaf-limit question contract. */
export function leafLimitQuestionPolicy() {
  const fields = loadWorkRecoveryPolicy().policy?.leaf_limit_question;
  if (
    !isRecord(fields) ||
    !nonEmptyString(fields.readiness_env) ||
    !/^[A-Z_][A-Z0-9_]*$/.test(fields.readiness_env) ||
    !nonEmptyString(fields.readiness_value) ||
    !nonEmptyString(fields.wait_option) ||
    !nonEmptyString(fields.tag_prefix) ||
    !nonEmptyString(fields.resume_prefix) ||
    !nonEmptyString(fields.q_regex)
  ) {
    return null;
  }
  const suffix = '<bead_id> · q=';
  if (
    typeof fields.tag_line !== 'string' ||
    !fields.tag_line.startsWith(fields.tag_prefix + suffix) ||
    !fields.tag_line.endsWith(' · launch=<launch_id>') ||
    fields.resume_line !==
      fields.resume_prefix + suffix + '<같은 값> · launch=<같은 값>'
  ) {
    return null;
  }
  try {
    const q_pattern = new RegExp(fields.q_regex);
    return {
      readiness_env: fields.readiness_env,
      readiness_value: fields.readiness_value,
      tag_prefix: fields.tag_prefix,
      tag_line: fields.tag_line,
      resume_prefix: fields.resume_prefix,
      resume_line: fields.resume_line,
      wait_option: fields.wait_option,
      q_pattern
    };
  } catch {
    return null;
  }
}

/**
 * @param {string} bead_id
 * @param {string} q
 * @param {string} launch
 */
export function leafLimitResumeLine(bead_id, q, launch) {
  const policy = leafLimitQuestionPolicy();
  return policy && policy.q_pattern.test(q)
    ? `${policy.resume_prefix}${bead_id} · q=${q} · launch=${launch}`
    : null;
}

/**
 * @param {string} bead_id
 * @param {unknown} question
 */
export function parseLeafLimitQuestionTag(bead_id, question) {
  const policy = leafLimitQuestionPolicy();
  if (!policy || typeof question !== 'string') {
    return null;
  }
  const prefix = policy.tag_prefix + bead_id + ' · q=';
  const line = question.trimEnd().split(/\r?\n/).at(-1);
  if (!line?.startsWith(prefix)) {
    return null;
  }
  const match = /^([^ ·]+) · launch=([\w.:-]+)$/.exec(
    line.slice(prefix.length)
  );
  return match && policy.q_pattern.test(match[1])
    ? { q: match[1], launch: match[2] }
    : null;
}

/**
 * @param {any} raw
 * @param {string} bead_id
 */
export function hasTaggedLeafLimitQuestion(raw, bead_id) {
  const content = raw?.message?.content;
  return (
    Array.isArray(content) &&
    content.some(
      (/** @type {any} */ item) =>
        item?.type === 'tool_use' &&
        item.name === 'AskUserQuestion' &&
        Array.isArray(item.input?.questions) &&
        item.input.questions.some((/** @type {any} */ question) =>
          parseLeafLimitQuestionTag(bead_id, question?.question)
        )
    )
  );
}
