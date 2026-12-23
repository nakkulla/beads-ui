/**
 * Judge the files that failed in one normally finished full Vitest run by
 * running each of them alone, once, inside the same execution.
 *
 * @import { VerificationQueue } from './verification-queue.js'
 * @typedef {{file:string,project:string,state:string}} ModuleResult
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { privateRecord, savePrivate } from './verification-queue.js';

// The common runner marks an item it saw this often in its recorded week.
const REPEATED = 3;

/**
 * Join an option with its separate value so one rule reads both forms.
 *
 * @param {string[]} options
 */
export function joinOptions(options) {
  const joined = [...options];
  for (let i = 0; i < joined.length; i++) {
    if (/^--(?:maxWorkers|max-workers|reporter)$/.test(joined[i])) {
      joined[i] += '=' + joined.splice(i + 1, 1)[0];
    }
  }
  return joined;
}

/**
 * Only a run without a file or name filter reports on every file.
 *
 * @param {string[]} command
 */
export function wholeSuite(command) {
  return (
    command[0] === 'vitest' &&
    command[1] === 'run' &&
    joinOptions(command.slice(2)).every((arg) =>
      /^--(?:reporter=.+|max(?:Workers|-workers)=[1-9]\d*%?|no-file-parallelism)$/.test(
        arg
      )
    )
  );
}

/**
 * Read what the reporter left at the end of one run. A file without its own
 * result makes the whole record unusable.
 *
 * @param {string} file
 * @returns {{reason:string,errors:number,modules:ModuleResult[]}|null}
 */
function runRecord(file) {
  try {
    const record = privateRecord(file);
    if (
      record?.version !== 1 ||
      !Array.isArray(record.modules) ||
      record.modules.length !== record.total ||
      !record.modules.every(
        (/** @type {any} */ module) =>
          typeof module?.file === 'string' &&
          path.isAbsolute(module.file) &&
          typeof module.project === 'string' &&
          ['passed', 'skipped', 'failed'].includes(module.state)
      )
    ) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

/** @param {string} file */
function failedModules(file) {
  const record = runRecord(file);
  if (record?.reason !== 'failed' || record.errors !== 0) {
    return [];
  }
  const failed = record.modules.filter(({ state }) => state === 'failed');
  return failed.length < record.modules.length
    ? failed.sort((a, b) => (a.file < b.file ? -1 : 1))
    : [];
}

/**
 * @param {string} file
 * @param {ModuleResult} module
 * @param {number|null} code
 * @returns {'passed'|'failed'|null}
 */
function aloneResult(file, module, code) {
  const record = runRecord(file);
  const [only] = record?.modules ?? [];
  if (
    record?.modules.length !== 1 ||
    only.file !== module.file ||
    only.project !== module.project
  ) {
    return null;
  }
  if (code === 0) {
    return record.reason === 'passed' &&
      record.errors === 0 &&
      only.state === 'passed'
      ? 'passed'
      : null;
  }
  return code === 1 && record.reason === 'failed' ? 'failed' : null;
}

/** @param {ModuleResult} module */
function label({ file }) {
  return path.relative(process.cwd(), file).replace(/[\r\n]+/g, ' ');
}

/**
 * Leave retried files to the common runner and show each on its own line.
 * Neither step can change the verdict.
 *
 * @param {VerificationQueue} host
 * @param {ModuleResult[]} retried
 * @param {(line:string)=>void} say
 */
async function warnRetried(host, retried, say) {
  const items = retried.map((module) => ({
    file: label(module),
    key: createHash('sha256')
      .update(['beads-ui', module.project, label(module)].join(':'))
      .digest('hex')
  }));
  let available = true;
  /** @type {any} */
  let seen = {};
  try {
    const file = process.env.VERIFICATION_WARNING_FILE;
    if (!file) {
      throw new Error('warning record not offered');
    }
    savePrivate(file, {
      version: 1,
      items: Object.fromEntries(items.map(({ key }) => [key, 'retried']))
    });
  } catch {
    available = false;
  }
  try {
    seen = (await host.history()).warning_items ?? {};
  } catch {
    available = false;
  }
  say(
    `warnings: ${items.length} (retried=${items.length} baseline=0 advisory=0)`
  );
  for (const { file, key } of items) {
    const count =
      1 +
      (Number(seen[key]?.retried) || 0) +
      (Number(seen[key]?.baseline) || 0);
    say(
      `warning: retried: ${file} failed in the full run and passed alone` +
        (count >= REPEATED ? ` repeated=${count}` : '')
    );
  }
  if (!available) {
    say('verification: warn: warning items unavailable');
  }
}

/**
 * An isolated run without a readable result leaves the full run's failure
 * open. Only a file that also failed alone makes that failure final.
 *
 * @param {VerificationQueue} host
 * @param {string} output
 * @param {(module:ModuleResult,modules_file:string)=>Promise<number|null>} isolate
 * @param {(line:string)=>void} say
 * @returns {Promise<{passed:boolean,record:{version:number,failed:string[],retried:string[],final:boolean}}|null>}
 */
export async function rerunAlone(host, output, isolate, say) {
  const modules = failedModules(output + '.modules');
  if (!modules.length) {
    return null;
  }
  /** @type {ModuleResult[]} */
  const failed = [];
  /** @type {ModuleResult[]} */
  const retried = [];
  for (const [index, module] of modules.entries()) {
    const file = output + '.modules-' + (index + 1);
    say('verification: rerunning alone: ' + label(module));
    const result = aloneResult(file, module, await isolate(module, file));
    if (!result) {
      break;
    }
    (result === 'passed' ? retried : failed).push(module);
  }
  if (retried.length) {
    await warnRetried(host, retried, say);
  }
  if (failed.length) {
    say('verification: failed alone: ' + failed.map(label).join(','));
  }
  return {
    passed: retried.length === modules.length,
    record: {
      version: 1,
      failed: failed.map(label),
      retried: retried.map(label),
      final:
        failed.length > 0 && failed.length + retried.length === modules.length
    }
  };
}
