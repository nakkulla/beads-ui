/**
 * The work behind each exit of the table (`exits.js`), keyed
 * `<target kind>.<action>`. An exit with no entry here answers `failed` with
 * the step `<target kind>.<action>`, never a refusal.
 *
 * @import { ForceExitWork } from './handler.js'
 */
import { settleConversation } from './conversations.js';

/** @type {Readonly<Record<string, ForceExitWork>>} */
export const FORCE_ACTIONS = Object.freeze({
  'conversation.settle': settleConversation
});
