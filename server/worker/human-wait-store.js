import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { workspaceStateDir } from './state-paths.js';

/** @typedef {{pid: number, pgid: number, started_at: number}} ProcessIdentity */
/** @typedef {{attempt_id: string|null, identity: ProcessIdentity, pane_id?: string, creator_bead_id?: string}} WaitOwner */
/** @typedef {{
 * root_dir: string, request_id: string, bead_id: string,
 * origin_status: 'open'|'in_progress', execution_generation: string,
 * kind: 'manual'|'automatic', wait_kind: 'response'|'fact', reason: string, attempt_id?: string,
 * session_ref?: string, session_pid?: number, session_start?: string,
 * request_evidence?: string, wait_target?: string, resume_verification?: string,
 * expected_date?: string
 * }} HumanWaitInput */
/** @typedef {HumanWaitInput & {
 * owner: WaitOwner, bead_assignee: string|null, stage: 'accepted'|'confirmed'|'rejected'|'revived',
 * completed_steps: string[], rejection_reason: string|null,
 * notification_status?: 'sending'|'sent'|'failed', notification_error?: string,
 * final_status: string|null, check_date: string, check_timezone: string
 * }} HumanWaitRecord */

/**
 * @param {HumanWaitRecord} row
 */
export function humanWaitReason(row) {
  return row.wait_kind === 'fact' && row.kind === 'automatic'
    ? row.wait_target || row.reason
    : row.reason;
}

/**
 * @param {(root: string) => string} [fileFor]
 */
export function createHumanWaitStore(
  fileFor = (root) => path.join(workspaceStateDir(root), 'human-wait.json')
) {
  /** @type {Map<string, HumanWaitRecord[]>} */
  const cache = new Map();

  /**
   * @param {string} root
   * @returns {HumanWaitRecord[]}
   */
  function read(root) {
    const file = fileFor(root);
    const hit = cache.get(file);
    if (hit) {
      return hit;
    }
    /** @type {HumanWaitRecord[]} */
    let records = [];
    try {
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (state.version !== 1 || !Array.isArray(state.records)) {
        throw new Error('invalid human-wait ledger');
      }
      records = state.records.map((/** @type {HumanWaitRecord} */ row) => ({
        ...row,
        wait_kind: row.wait_kind === undefined ? 'response' : row.wait_kind
      }));
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
        throw err;
      }
    }
    cache.set(file, records);
    return records;
  }

  return {
    /**
     * @param {string} root
     */
    list(root) {
      return structuredClone(read(root));
    },

    /**
     * @param {HumanWaitRecord} record
     */
    put(record) {
      const file = fileFor(record.root_dir);
      const records = read(record.root_dir).filter(
        (row) => row.request_id !== record.request_id
      );
      records.push(structuredClone(record));
      const tmp = `${file}.${randomUUID()}.tmp`;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      try {
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, records }), {
          mode: 0o600,
          flag: 'wx'
        });
        fs.renameSync(tmp, file);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      cache.set(file, records);
      return structuredClone(record);
    },

    /**
     * @param {string} root
     * @param {string} bead_id
     */
    blocks(root, bead_id) {
      return read(root).some(
        (row) =>
          row.bead_id === bead_id &&
          (row.stage === 'accepted' || row.stage === 'confirmed')
      );
    }
  };
}
