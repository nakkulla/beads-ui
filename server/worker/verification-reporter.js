/**
 * @import { TestCase, TestModule, TestSpecification, Vitest } from 'vitest/node'
 */
import { writeSync } from 'node:fs';
import process from 'node:process';
import { savePrivate } from './verification-queue.js';
import { ADVISORY, label, oneLine } from './verification-rerun.js';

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
    ...[...module.children.allTests('failed')].map((test) => {
      const errors = test.result().errors;
      // A failed case with no readable error must not disappear beside another failure.
      return { test: test.fullName, errors: errors?.length ? errors : [null] };
    })
  ].flatMap(({ test, errors }) =>
    errors.map((error) => {
      if (!error) {
        return { test };
      }
      const { message, diff, expected, actual } = error;
      return { test, message, ...(diff ? { diff } : { expected, actual }) };
    })
  );
}

/** @param {string} value */
function testName(value) {
  const name = oneLine(value);
  // Count Unicode code points without splitting a surrogate pair.
  const prefix = name.match(/^.{160}(?=.)/u);
  return prefix ? prefix[0] + '…' : name;
}

/**
 * Keep fd 3 separate from buffered console output. A queued module can
 * stall during import, before Vitest announces its first suite.
 *
 * @param {'queued'|'test'|'end'} type
 * @param {TestModule} module
 * @param {TestCase} [test]
 */
function progress(type, module, test) {
  try {
    const event = {
      type,
      file: label({ file: module.moduleId }),
      project: oneLine(module.project.name),
      ...(test ? { id: test.id, name: testName(test.fullName) } : {})
    };
    writeSync(3, JSON.stringify(event) + '\n');
  } catch {
    // Losing the idle signal cannot change a test's result.
  }
}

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

  /** @param {TestModule} module */
  onTestModuleQueued(module) {
    progress('queued', module);
  }

  /** @param {TestCase} test */
  onTestCaseResult(test) {
    progress('test', test.module, test);
  }

  /** @param {TestModule} module */
  onTestModuleEnd(module) {
    progress('end', module);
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
