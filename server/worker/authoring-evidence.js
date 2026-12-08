/** The authoring-v1 wire values owned by the dotfiles workflow contract. */
import path from 'node:path';

export const AUTHORING_VERSION = 'authoring-v1';
export const AUTHORING_DECISION_KEY = 'authoring_decision_v1';
export const AUTHORING_OPENING_PATH = '/api/worker/authoring-opening';
export const AUTHORING_DEPLOY_PROBE = 'repo-ops-deploy-probe';

/** @typedef {{ source: string, kind: 'prerequisite'|'followup', origin: 'automatic'|'click' }} AuthoringOrigin */
/** @typedef {AuthoringOrigin & { version: typeof AUTHORING_VERSION, session: string, root: string, target: string }} AuthoringOpening */
/** @typedef {{ version: typeof AUTHORING_VERSION, session: string, target: string, artifact: string, decision_sha256: string }} AuthoringVerification */

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** @param {unknown} value */
export function authoringId(value) {
  return typeof value === 'string' && ID.test(value);
}

/** @param {any} value */
export function authoringOrigin(value) {
  if (
    !authoringId(value?.source) ||
    (value.kind !== 'prerequisite' && value.kind !== 'followup') ||
    (value.origin !== 'automatic' && value.origin !== 'click')
  ) {
    return null;
  }
  return /** @type {AuthoringOrigin} */ ({
    source: value.source,
    kind: value.kind,
    origin: value.origin
  });
}

/**
 * @param {any} value
 * @returns {AuthoringOpening|null}
 */
export function authoringOpening(value) {
  const origin = authoringOrigin(value);
  if (
    !origin ||
    value.version !== AUTHORING_VERSION ||
    !authoringId(value.session) ||
    !authoringId(value.target) ||
    value.target === origin.source ||
    typeof value.root !== 'string' ||
    !path.isAbsolute(value.root)
  ) {
    return null;
  }
  return {
    ...origin,
    version: AUTHORING_VERSION,
    session: value.session,
    root: value.root,
    target: value.target
  };
}

/**
 * @param {any} value
 * @returns {AuthoringVerification|null}
 */
export function authoringVerification(value) {
  if (
    value?.version !== AUTHORING_VERSION ||
    !authoringId(value.session) ||
    !authoringId(value.target) ||
    typeof value.artifact !== 'string' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.artifact) ||
    typeof value.decision_sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.decision_sha256)
  ) {
    return null;
  }
  return {
    version: AUTHORING_VERSION,
    session: value.session,
    target: value.target,
    artifact: value.artifact,
    decision_sha256: value.decision_sha256
  };
}
