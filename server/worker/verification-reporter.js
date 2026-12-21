import { createHash } from 'node:crypto';
import { writeSync } from 'node:fs';

/** Only the Vitest module result channel can refresh the idle timer. */
export default class VerificationReporter {
  /** @param {{id:string}} module */
  onTestModuleEnd({ id }) {
    if (typeof id === 'string' && id) {
      writeSync(3, createHash('sha256').update(id).digest('hex') + '\n');
    }
  }
}
