/**
 * @typedef {{request_id:string,failed_account_id:string,limit_kind:'usage_limit_reached'|'workspace_credits',resets_at?:number}} CodexLimit
 * @typedef {{status:'switched'|'already_changed',reason:string,target_account_id:string}|{status:'blocked'|'unknown',reason:string}} LimitResult
 * @typedef {{workspace:string,attempt_id:string,session_id:string,pane:string,applied_account_id:string,ready:()=>Promise<boolean>,policy:()=>import('./worker/queue-store.js').ProviderLimitPolicy}} WorkerOwner
 * @typedef {(limit:CodexLimit,worker?:WorkerOwner)=>Promise<LimitResult>} RecoverLimit
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stateHome } from './worker/state-paths.js';

/** Match the guardian's Python json.dumps((user, workspace)) encoding.
 *
 * @param {string} key
 */
export function accountHash(key) {
  const parts = key.split('::');
  if (parts.length !== 2 || parts.some((part) => !part.trim())) {
    return null;
  }
  const encoded = parts
    .map((part) => JSON.stringify(part))
    .join(', ')
    .replace(
      /[\u007f-\uffff]/g,
      (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
    );
  return createHash('sha256')
    .update('[' + encoded + ']')
    .digest('hex');
}

/** Reserve before invoking the account tool, including across uncertain exits.
 *
 * @param {string} request_id
 */
export function reserveLimitSwitch(request_id) {
  const dir = path.join(stateHome(), 'bdui', 'codex-limit-switches');
  const key = createHash('sha256').update(request_id).digest('hex');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(path.join(dir, key), '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}
