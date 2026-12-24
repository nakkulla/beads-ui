/**
 * The work behind each exit of the table (`exits.js`), keyed
 * `<target kind>.<action>`. `exits.test.js` holds the two together.
 *
 * @import { ForceExitWork } from './handler.js'
 */
import { endAttempt } from './attempts.js';
import { clearBead } from './beads.js';
import { runCleanupAgain, skipCleanup } from './cleanups.js';
import { settleConversation } from './conversations.js';
import {
  abandonDiscardOperation,
  discardAttempt,
  finishDiscardOperation
} from './discards.js';
import { patchQueue } from './patch.js';
import { mergePr, releaseReviewHold, removePr, settlePr } from './pr-waits.js';
import {
  endOperation,
  fixForBead,
  fixOperation,
  runOperation
} from './repo-operations.js';
import {
  endExternalWait,
  releaseProviderHold,
  removeSeat,
  resumeAttempt,
  resumeExternalWait,
  skipPrerequisite,
  startBead
} from './waits.js';

/** @type {Readonly<Record<string, ForceExitWork>>} */
export const FORCE_ACTIONS = Object.freeze({
  'attempt.end': endAttempt,
  'attempt.resume': resumeAttempt,
  'attempt.discard': discardAttempt,
  'bead.clear': clearBead,
  'bead.pass': fixForBead,
  'bead.fail': fixForBead,
  'bead.skip': fixForBead,
  'queue_entry.remove': removeSeat,
  'queue_entry.start': startBead,
  'prerequisite.skip': skipPrerequisite,
  'provider_hold.release': releaseProviderHold,
  'review_hold.release': releaseReviewHold,
  'pr_wait.merge': mergePr,
  'pr_wait.settle': settlePr,
  'pr_wait.remove': removePr,
  'repo_operation.run': runOperation,
  'repo_operation.pass': fixOperation,
  'repo_operation.fail': fixOperation,
  'repo_operation.skip': fixOperation,
  'repo_operation.cancel': endOperation,
  'cleanup.run': runCleanupAgain,
  'cleanup.skip': skipCleanup,
  'discard.abandon': abandonDiscardOperation,
  'discard.finish': finishDiscardOperation,
  'conversation.settle': settleConversation,
  'external_wait.resume': resumeExternalWait,
  'external_wait.end': endExternalWait,
  'queue.patch': patchQueue
});
