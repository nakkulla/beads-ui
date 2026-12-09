import nodeCrypto from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoOperationPolicySupported } from './repo-operation-policy.js';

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
