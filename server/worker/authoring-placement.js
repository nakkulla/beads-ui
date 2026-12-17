import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { runShell } from '../bd.js';
import { debug } from '../logging.js';
import { resolveDotfilesRoot, resolveWorkflowPython } from './attempt-facts.js';
import { authoringVerification } from './authoring-evidence.js';
import { targetKeys } from './queue-actions.js';
import { verifySharedAuthoring } from './shared-authoring.js';
import { authoringDecision, sha256 } from './shared-design.js';

/** @import { AuthoringVerification } from './authoring-evidence.js' */
/** @import { Queue } from './queue-store.js' */

/** @typedef {{proof: AuthoringVerification, verify: (queue: Queue) => Promise<boolean>}} PlacementAuthorization */

/**
 * Only the decision authenticated by the verifier can identify the ordered
 * prefix it consulted. Older receipts with no readable member list retain
 * the full placement guard.
 *
 * @param {AuthoringVerification} proof
 * @param {import('./admission.js').AdmissionResult[]} admissions
 * @returns {string[]|null}
 */
function authoringKeys(proof, admissions) {
  for (const admission of admissions) {
    const metadata = admission.issue?.metadata;
    const raw = metadata?.authoring_decision_v1;
    if (typeof raw !== 'string' || sha256(raw) !== proof.decision_sha256) {
      continue;
    }
    const decision = authoringDecision(metadata);
    if (
      decision?.target !== proof.target ||
      !Array.isArray(decision.members) ||
      !decision.members.length ||
      !decision.members.every(
        (/** @type {any} */ row) => typeof row?.id === 'string' && row.id.length
      )
    ) {
      continue;
    }
    return [
      'authoring_openings:' + proof.session,
      ...targetKeys(proof.target),
      ...decision.members.flatMap((/** @type {{id:string}} */ row) =>
        targetKeys(row.id)
      )
    ];
  }
  return null;
}

/**
 * Run synchronously after the last await, including before recording a refusal.
 * Openings are outside the placement fingerprint.
 *
 * @param {ReturnType<typeof import('./queue-store.js').createQueueStore>} store
 * @param {string} root
 * @param {number} revision
 * @param {string} session
 * @param {Queue} checked
 * @param {boolean} valid
 * @param {{proof:AuthoringVerification,admissions:import('./admission.js').AdmissionResult[]}} [automatic]
 */
export function authoringFailure(
  store,
  root,
  revision,
  session,
  checked,
  valid,
  automatic
) {
  const queue = store.snapshot(root);
  const keys =
    automatic && authoringKeys(automatic.proof, automatic.admissions);
  // The verifier may have seen a temporary prefix between two identical seats.
  if (
    keys
      ? !store.actionRevisionMatches(root, revision, keys)
      : !store.placementRevisionMatches(root, revision) ||
        !store.placementRevisionMatches(root, checked.revision)
  ) {
    return { applied: false, conflict: true, queue };
  }
  if (
    !valid ||
    !isDeepStrictEqual(
      checked.authoring_openings[session],
      queue.authoring_openings[session]
    )
  ) {
    return {
      applied: false,
      conflict: false,
      reason: 'authoring_verification_invalid',
      queue
    };
  }
  return null;
}

const log = debug('worker:authoring-placement');
const verifier = fileURLToPath(
  new URL('./verify-authoring-placement.py', import.meta.url)
);

/**
 * Verify a guard receipt against the opened window and the current reviewed
 * artifact before seating or starting the authorized members.
 *
 * @param {string} root
 * @param {Queue} queue
 * @param {AuthoringVerification} proof
 * @param {string[]} members
 * @param {{ placed?: string[], base?: string, continuing?: boolean, shared?: boolean }} [context]
 */
export async function verifyAuthoringPlacement(
  root,
  queue,
  proof,
  members,
  context = {}
) {
  const opening = queue.authoring_openings[proof.session];
  if (
    opening?.origin !== 'automatic' ||
    opening.root !== root ||
    opening.target !== proof.target
  ) {
    return false;
  }
  if (context.shared) {
    return verifySharedAuthoring(root, opening, proof, members, context);
  }
  const dotfiles = await resolveDotfilesRoot({
    homeDir: os.homedir(),
    runner: 'codex',
    run: (args, options) =>
      runShell('git', args, { ...options, timeout_ms: 1500 })
  });
  if (!dotfiles) {
    return false;
  }
  const result = await runShell(
    resolveWorkflowPython(dotfiles) || 'python3',
    ['-B', verifier, path.join(dotfiles, 'src', 'shared', 'hooks')],
    {
      cwd: root,
      timeout_ms: 10_000,
      input: JSON.stringify({
        root,
        opening,
        members,
        placed: context.placed || [],
        base: context.base || null,
        continuing: context.continuing === true
      })
    }
  );
  if (result.code !== 0) {
    log(
      'cannot verify %s/%s via the workflow placement predicate (exit %s)',
      root,
      proof.target,
      result.code
    );
    return false;
  }
  try {
    return isDeepStrictEqual(
      authoringVerification(JSON.parse(result.stdout)),
      proof
    );
  } catch {
    return false;
  }
}

/**
 * @param {string} root
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {string} base
 * @param {boolean} [shared]
 * @returns {Promise<AuthoringVerification|null|false>} null for ordinary placements.
 */
export async function queuedAuthoringVerification(
  root,
  queue,
  bead_id,
  base,
  shared = false
) {
  if (!Object.hasOwn(queue.authoring_placements, bead_id)) {
    return null;
  }
  const proof = queue.authoring_placements[bead_id];
  return proof &&
    (await verifyAuthoringPlacement(root, queue, proof, [bead_id], {
      base,
      continuing: true,
      shared
    }))
    ? proof
    : false;
}
