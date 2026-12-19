import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  loadExecutionDefaults,
  provenanceMatches
} from './execution-defaults.js';

/** @type {any} */
let installed;

/** @param {string} name */
function pinnedContract(name) {
  const dir = new URL('../../generated/contracts/', import.meta.url);
  const bytes = readFileSync(new URL(name + '.json', dir));
  const pin = JSON.parse(
    readFileSync(new URL(name + '.provenance.json', dir), 'utf8')
  );
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (
    pin.source_repo !== 'dotfiles' ||
    pin.source_path !== 'generated/contracts/' + name + '.json' ||
    !/^[a-f0-9]{40}$/u.test(pin.source_commit) ||
    !provenanceMatches(pin, bytes, digest)
  ) {
    throw Error('unsupported');
  }
  return JSON.parse(bytes.toString());
}

/** An absent or incompatible extension leaves base assignments available.
 *
 * @param {any} reply */
function gradeCapabilities(reply) {
  try {
    const caps = reply.controller_grade_table;
    const expected = pinnedContract('controller-grade-table');
    const spec = expected.controller_grade_table;
    const policy = reply.table;
    if (
      spec.version !== 1 ||
      !isDeepStrictEqual(caps.contract, expected) ||
      caps.version !== spec.version ||
      !/^[a-f0-9]{64}$/u.test(caps.contract_digest) ||
      !isDeepStrictEqual(caps.models, spec.request.row.model) ||
      !isDeepStrictEqual(caps.efforts, spec.request.row.effort) ||
      !isDeepStrictEqual(caps.defaults, policy.controller.grade) ||
      !isDeepStrictEqual(caps.auto_runtimes, policy.auto_runtimes) ||
      caps.risk_tier !== policy.risk_tier ||
      caps.diagnostic_minimum !== policy.diagnostic_minimum ||
      !isDeepStrictEqual(
        Object.keys(caps.runtimes).sort(),
        Object.keys(policy.runtimes).sort()
      )
    ) {
      return null;
    }
    for (const name of Object.keys(policy.runtimes)) {
      const entry = policy.runtimes[name];
      const runtime = caps.runtimes[name];
      if (
        !isDeepStrictEqual(runtime.effort, policy.controller.effort[name]) ||
        !isDeepStrictEqual(runtime.explicit_only, entry.explicit_only) ||
        caps.models.some(
          (/** @type {string} */ tier) =>
            runtime.tiers[tier] !== entry.tiers[tier]
        )
      ) {
        return null;
      }
    }
    return caps;
  } catch {
    return null;
  }
}

/** Read the installed interface only. No execution reads a development checkout.
 *
 * @param {boolean} [refresh] */
export function assignmentInstallation(refresh = false) {
  if (!refresh && installed !== undefined) {
    return installed;
  }
  try {
    const expected = pinnedContract('assignment');
    const defaults = loadExecutionDefaults();
    if (
      expected.schema_version !== 1 ||
      expected.assignment.version !== 1 ||
      expected.assignment.tool !== 'workflow/scripts/assignment-selector.py' ||
      !defaults.supported
    ) {
      throw Error('unsupported');
    }
    const tool = path.join(
      homedir(),
      '.codex/skills',
      expected.assignment.tool
    );
    const reply = JSON.parse(
      execFileSync('python3', [tool, 'capabilities'], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    );
    if (
      reply.schema_version !== 1 ||
      reply.status !== 'ready' ||
      !isDeepStrictEqual(reply.contract, expected) ||
      !isDeepStrictEqual(
        reply.table,
        defaults.session?.implementation.delegation
      )
    ) {
      throw Error('unsupported');
    }
    installed = {
      tool,
      contract: expected.assignment,
      controller_grade_table: gradeCapabilities(reply),
      table: reply.table,
      vocabulary: reply.vocabulary
    };
  } catch {
    installed = null;
  }
  return installed;
}

/** @param {string} action
 * @param {any} input
 * @returns {Promise<any>}
 */
export function invokeAssignment(action, input) {
  return new Promise((resolve, reject) => {
    const tool = assignmentInstallation()?.tool;
    if (!tool) {
      reject(Error('unavailable'));
      return;
    }
    const child = execFile(
      'python3',
      [tool, action],
      { timeout: 15000, maxBuffer: 65536 },
      (error, stdout) => {
        try {
          const result = JSON.parse(stdout);
          if (
            result.schema_version !== 1 ||
            (error &&
              !['blocked', 'conflict', 'unsupported'].includes(result.status))
          ) {
            throw Error('invalid_response');
          }
          resolve(result);
        } catch {
          reject(Error('unavailable'));
        }
      }
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify(input));
  });
}

/** @param {any} input */
export function classificationOf(input) {
  const spec = assignmentInstallation()?.vocabulary;
  if (!input || !spec) {
    return undefined;
  }
  /** @type {Record<string,any>} */
  const result = {};
  for (const field of ['work', 'risks']) {
    const options = field === 'work' ? Object.keys(spec.work) : spec.risks;
    if (Array.isArray(input[field])) {
      result[field] = input[field].filter((/** @type {unknown} */ token) =>
        options.includes(token)
      );
    }
  }
  for (const field of ['deliverable', 'verification']) {
    if (spec[field].includes(input[field])) {
      result[field] = input[field];
    }
  }
  return result;
}
