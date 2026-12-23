/**
 * @import { TestModule, TestSpecification } from 'vitest/node'
 */
import { createHash } from 'node:crypto';
import { writeSync } from 'node:fs';
import process from 'node:process';
import { savePrivate } from './verification-queue.js';

/** Only the Vitest module result channel can refresh the idle timer. */
export default class VerificationReporter {
  constructor() {
    this.file = process.env.VERIFICATION_MODULES_FILE;
    this.total = 0;
    // Test workers start later. A nested Vitest must not replace this run's
    // module results.
    delete process.env.VERIFICATION_MODULES_FILE;
  }

  /** @param {ReadonlyArray<TestSpecification>} specifications */
  onTestRunStart(specifications) {
    this.total = specifications.length;
  }

  /** @param {{id:string}} module */
  onTestModuleEnd({ id }) {
    if (typeof id === 'string' && id) {
      writeSync(3, createHash('sha256').update(id).digest('hex') + '\n');
    }
  }

  /**
   * Leave the per-file results of a run that reached its end. Without this
   * record the original exit remains the only result.
   *
   * @param {ReadonlyArray<TestModule>} modules
   * @param {ReadonlyArray<unknown>} errors
   * @param {string} reason
   */
  onTestRunEnd(modules, errors, reason) {
    if (!this.file) {
      return;
    }
    try {
      savePrivate(this.file, {
        version: 1,
        reason,
        total: this.total,
        errors: errors.length,
        modules: modules.map((module) => ({
          file: module.moduleId,
          project: module.project.name,
          state: module.ok() ? module.state() : 'failed'
        }))
      });
    } catch {
      // The exit code still decides the run.
    }
  }
}
