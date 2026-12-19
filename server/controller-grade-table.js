import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assignmentInstallation,
  invokeAssignment
} from './worker/assignment-contract.js';
import { stateHome } from './worker/state-paths.js';

const INVALID = 'invalid_controller_grade_table';

function documentPath() {
  return path.join(stateHome(), 'bdui', 'controller-grade-table.json');
}

/** JSON.parse keeps only the last occurrence of a key. The document and
 * the wire request must reject the same ambiguities as the selector.
 *
 * @param {string} raw
 * @param {unknown} parsed */
export function uniqueGradeKeys(raw, parsed) {
  /** @param {string} text */
  const count = (text) => text.match(/"(?:[^"\\]|\\.)*"\s*:/gu)?.length || 0;
  try {
    return count(raw) === count(JSON.stringify(parsed));
  } catch {
    return false;
  }
}

/** @param {any} value
 * @param {string[]} keys */
function exact(value, keys) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

/** @param {any} rows
 * @param {any} caps */
function validRows(rows, caps) {
  const grades = Object.keys(caps.defaults);
  return (
    rows === null ||
    (exact(rows, grades) &&
      grades.every((key) => {
        const row = rows[key];
        return (
          exact(row, ['model', 'effort']) &&
          caps.models.includes(row.model) &&
          caps.efforts.includes(row.effort)
        );
      }))
  );
}

/** @param {boolean} [refresh] */
export function controllerGradeSnapshot(refresh = false) {
  const installation = assignmentInstallation(refresh);
  const capabilities = installation?.controller_grade_table || null;
  const error = capabilities
    ? null
    : installation
      ? 'unsupported'
      : 'selector_unavailable';
  const base = { version: 1, capabilities, error };
  try {
    const raw = fs.readFileSync(documentPath(), 'utf8');
    const state = JSON.parse(raw);
    if (
      !uniqueGradeKeys(raw, state) ||
      !exact(state, ['version', 'revision', 'rows']) ||
      state.version !== 1 ||
      !Number.isSafeInteger(state.revision) ||
      state.revision < 0 ||
      (capabilities && !validRows(state.rows, capabilities))
    ) {
      throw Error('invalid_document');
    }
    return {
      ...base,
      revision: Number(state.revision),
      rows: capabilities ? state.rows : null
    };
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
      return { ...base, revision: 0, rows: null };
    }
    return { ...base, revision: null, rows: null, error: 'read_failed' };
  }
}

/** Finalizations may overlap each other, but a save waits for all earlier
 * finalizations and prevents a subsequent one from reading the old revision. */
let writes = Promise.resolve();
/** @type {Set<Promise<void>>} */
const launches = new Set();

/** @param {()=>Promise<void>} run */
export function finalizeController(run) {
  const task = writes.then(run).finally(() => launches.delete(task));
  launches.add(task);
  return task;
}

/** @param {any} document */
async function accepted(document) {
  // lookup validates the exact optional input before reading the selector
  // journal. A fresh scope cannot reserve a call or ask the provider.
  try {
    const result = await invokeAssignment('lookup', {
      schema_version: 1,
      role: 'controller',
      unit: 1,
      route: 'spec_backed',
      workspace: 'grade-validation',
      intake_id: randomUUID(),
      revision: 'validation',
      settings_revision: document.revision,
      speed: 'default',
      axes: { runtime: 'auto', model: 'auto', effort: 'auto' },
      ...(document.rows ? { controller_grade_table: document } : {})
    });
    return result.status === 'missing' ? null : result.reason || INVALID;
  } catch {
    return 'selector_unavailable';
  }
}

/** @param {any} payload */
async function replace(payload) {
  const before = controllerGradeSnapshot(true);
  /** @param {string} code */
  const reject = (code) => ({ ok: false, code, snapshot: before });
  if (before.error || before.revision === null) {
    return reject(before.error || 'read_failed');
  }
  if (
    !exact(payload, [
      'version',
      'expected_revision',
      'contract_digest',
      'rows'
    ]) ||
    payload.version !== 1 ||
    !Number.isSafeInteger(payload.expected_revision) ||
    payload.expected_revision < 0 ||
    typeof payload.contract_digest !== 'string' ||
    !validRows(payload.rows, before.capabilities) ||
    !Number.isSafeInteger(before.revision + 1)
  ) {
    return reject(INVALID);
  }
  if (
    payload.expected_revision !== before.revision ||
    payload.contract_digest !== before.capabilities.contract_digest
  ) {
    return reject('conflict');
  }
  const next = {
    version: 1,
    revision: before.revision + 1,
    rows: payload.rows
  };
  const refused = await accepted(next);
  if (refused) {
    return reject(refused);
  }
  const current = controllerGradeSnapshot(true);
  if (
    current.error ||
    current.revision !== before.revision ||
    current.capabilities.contract_digest !== payload.contract_digest
  ) {
    return { ok: false, code: 'conflict', snapshot: current };
  }
  const file = documentPath();
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2), {
      mode: 0o600,
      flag: 'wx'
    });
    fs.renameSync(temporary, file);
  } catch {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Failure to discard an uncommitted file cannot change the live revision.
    }
    return reject('write_failed');
  }
  return { ok: true, code: null, snapshot: { ...current, ...next } };
}

/** @param {unknown} payload */
export function saveControllerGrades(payload) {
  const task = Promise.allSettled([writes, ...launches]).then(() =>
    replace(payload)
  );
  writes = task.then(
    () => {},
    () => {}
  );
  return task;
}
