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

/** Read the installed interface only. No execution reads a development checkout. */
export function assignmentInstallation() {
  if (installed !== undefined) {
    return installed;
  }
  try {
    const dir = new URL('../../generated/contracts/', import.meta.url);
    const bytes = readFileSync(new URL('assignment.json', dir));
    const pin = JSON.parse(
      readFileSync(new URL('assignment.provenance.json', dir), 'utf8')
    );
    const expected = JSON.parse(bytes.toString());
    const defaults = loadExecutionDefaults();
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (
      pin.source_repo !== 'dotfiles' ||
      pin.source_path !== 'generated/contracts/assignment.json' ||
      !/^[a-f0-9]{40}$/u.test(pin.source_commit) ||
      !provenanceMatches(pin, bytes, digest) ||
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
