/**
 * @import { TestModule, TestSpecification, Vitest } from 'vitest/node'
 */
import { createHash } from 'node:crypto';
import { writeSync } from 'node:fs';
import process from 'node:process';
import { savePrivate } from './verification-queue.js';
import { ADVISORY } from './verification-rerun.js';

/**
 * Every error of one file with the test it belongs to. A failed hook or import
 * leaves its error on the suite or on the file instead of a test.
 *
 * @param {TestModule} module
 */
function moduleErrors(module) {
  return [
    { test: '', errors: module.errors() },
    ...[...module.children.allSuites()].map((suite) => ({
      test: suite.fullName,
      errors: suite.errors()
    })),
    ...[...module.children.allTests('failed')].map((test) => ({
      test: test.fullName,
      errors: test.result().errors ?? []
    }))
  ].flatMap(({ test, errors }) =>
    errors.map(({ message }) => ({ test, message: String(message) }))
  );
}

/** Only the Vitest module result channel can refresh the idle timer. */
export default class VerificationReporter {
  constructor() {
    this.requested = Number(process.env.VERIFICATION_SEATS);
    delete process.env.VERIFICATION_SEATS;
    this.file = process.env.VERIFICATION_MODULES_FILE;
    this.total = 0;
    /** @type {Set<string>} */
    this.advisories = new Set();
    // Test workers start later. A nested Vitest must not replace this run's
    // module results.
    delete process.env.VERIFICATION_MODULES_FILE;
  }

  /** @param {Vitest} vitest */
  async onInit(vitest) {
    if (this.requested > 1) {
      const { installSeatPool } = await import('./verification-seat-pool.js');
      this.open = installSeatPool(vitest, this.requested);
    }
  }

  /** @param {ReadonlyArray<TestSpecification>} specifications */
  onTestRunStart(specifications) {
    this.total = specifications.length;
    this.open?.(specifications);
  }

  /** @param {{id:string}} module */
  onTestModuleEnd({ id }) {
    if (typeof id === 'string' && id) {
      writeSync(3, createHash('sha256').update(id).digest('hex') + '\n');
    }
  }

  /** @param {{content:string}} log */
  onUserConsoleLog({ content }) {
    for (const line of content.split('\n')) {
      if (line.startsWith(ADVISORY)) {
        this.advisories.add(line.trimEnd());
      }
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
        advisories: [...this.advisories],
        modules: modules.map((module) => ({
          file: module.moduleId,
          project: module.project.name,
          ...(module.ok()
            ? { state: module.state() }
            : { state: 'failed', errors: moduleErrors(module) })
        }))
      });
    } catch {
      // The exit code still decides the run.
    }
  }
}
