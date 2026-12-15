/**
 * Read-only host lease display. Only the local Worker can establish ownership.
 *
 * @import { VerificationResource, MachineResources } from '../../types/worker-resources.js'
 * @typedef {VerificationResource & {workspace:string,run_id:string,bead_id:string|null,attempt_id:string|null,target_sha?:string,pgid?:number,at_ms:number}} Run
 * @typedef {Pick<MachineResources,'target'|'mode'|'recommended'|'reason'>} Policy
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

const WORKSPACES = ['beads-ui', 'dotfiles', 'hermes-ops'];
const UID = process.getuid?.();

/**
 * @param {string} directory
 * @param {boolean} [private_dir]
 */
async function safeDirectory(directory, private_dir = true) {
  const stat = await lstat(directory);
  return (
    stat.isDirectory() &&
    stat.uid === UID &&
    (private_dir ? (stat.mode & 0o7777) === 0o700 : (stat.mode & 0o022) === 0)
  );
}

/** @param {import('node:fs').Stats} stat */
function privateFile(stat) {
  return (
    stat.uid === UID &&
    stat.nlink === 1 &&
    stat.isFile() &&
    (stat.mode & 0o7777) === 0o600 &&
    stat.size <= 65536
  );
}

/**
 * @param {string} file
 * @param {number} now
 */
async function record(file, now) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    if (!privateFile(await handle.stat())) {
      return null;
    }
    const data = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile())
    );
    return data?.version === 1 &&
      Number.isSafeInteger(data.at_ms) &&
      data.at_ms >= 0 &&
      data.at_ms <= now
      ? data
      : null;
  } finally {
    await handle.close();
  }
}

/**
 * @param {any} row
 * @param {string} name
 * @param {number} now
 */
function validRun(row, name, now) {
  return (
    row &&
    now - row.at_ms < 15000 &&
    WORKSPACES.includes(row.workspace) &&
    typeof row.run_id === 'string' &&
    row.run_id.length > 0 &&
    name ===
      createHash('sha256')
        .update(row.workspace + '\n' + row.run_id)
        .digest('hex') +
        '.json' &&
    ['test', 'typecheck', 'install', 'build'].includes(row.kind) &&
    [row.bead_id, row.attempt_id].every(
      (value) => typeof value === 'string' || value === null
    ) &&
    Number.isSafeInteger(row.requested) &&
    row.requested > 0 &&
    (row.granted === null ||
      (Number.isSafeInteger(row.granted) &&
        row.granted >= 0 &&
        row.granted <= row.requested)) &&
    ['waiting', 'running'].includes(row.state) &&
    ['capacity', 'repo_limit', 'reserved', 'unknown', null].includes(
      row.reason
    ) &&
    Number.isSafeInteger(row.since_ms) &&
    row.since_ms >= 0 &&
    row.since_ms <= row.at_ms &&
    (row.next_check_ms === null ||
      (Number.isSafeInteger(row.next_check_ms) && row.next_check_ms >= 0))
  );
}

/**
 * @param {any} row
 * @returns {Policy}
 */
function policyOf(row) {
  const initial = /** @type {const} */ ({
    mode: 'observe',
    target: null,
    reason: null,
    recommended: null
  });
  if (
    !row ||
    !['observe', 'auto', 'fixed'].includes(row.mode) ||
    !Number.isSafeInteger(row.target) ||
    row.target < 1 ||
    typeof row.reason !== 'string' ||
    !row.revision ||
    typeof row.revision !== 'object' ||
    Array.isArray(row.revision) ||
    !(
      (row.comparison_id === null &&
        row.mode === 'observe' &&
        Object.keys(row.revision).length === 0) ||
      (typeof row.comparison_id === 'string' &&
        /^[0-9a-f]{64}$/.test(row.comparison_id) &&
        WORKSPACES.every((repo) => /^[0-9a-f]{40}$/.test(row.revision[repo])))
    ) ||
    !(row.mode === 'fixed' ? ['beads-ui'] : WORKSPACES).every(
      (repo) =>
        Number.isSafeInteger(row.limits?.[repo]) &&
        row.limits[repo] > 0 &&
        Number.isSafeInteger(row.recommended?.[repo]) &&
        row.recommended[repo] >= 0 &&
        row.recommended[repo] <= row.limits[repo]
    )
  ) {
    return initial;
  }
  const reason = [
    'initial',
    'sampling',
    'pressure_unavailable',
    'cpu_delay',
    'critical_memory',
    'recovery',
    'criteria',
    'insufficient',
    'rollback',
    'simulation'
  ].includes(row.reason)
    ? row.reason
    : null;
  return {
    mode: row.mode,
    target: row.target,
    reason,
    recommended: row.recommended['beads-ui']
  };
}

/**
 * @param {string} home
 * @param {number} now
 */
export async function readVerificationRecords(home, now) {
  const base = path.join(
    home,
    '.local',
    'state',
    'verification-resources',
    'v1'
  );
  /** @type {Run[]} */
  const runs = [];
  const missing = { base: null, policy: policyOf(null), runs };
  try {
    let current = home;
    for (const dir of ['.local', 'state', 'verification-resources', 'v1']) {
      current = path.join(current, dir);
      if (
        !(await safeDirectory(current, dir !== 'state' && dir !== '.local'))
      ) {
        return missing;
      }
    }
  } catch {
    return missing;
  }
  const policy = policyOf(
    await record(path.join(base, 'policy.json'), now).catch(() => null)
  );
  const directory = path.join(base, 'runs');
  // All writes replace the directory entry. No recent replacements means
  // that even the newest heartbeat has expired.
  if (
    (await safeDirectory(directory).catch(() => false)) &&
    now -
      (await lstat(directory).then(
        (stat) => stat.mtimeMs,
        () => -Infinity
      )) <
      15000
  ) {
    const names = (await readdir(directory).catch(() => [])).filter((name) =>
      /^[0-9a-f]{64}\.json$/.test(name)
    );
    // Keep finished receipts out of the read path without opening every file.
    for (let i = 0; i < names.length; i += 32) {
      await Promise.all(
        names.slice(i, i + 32).map(async (name) => {
          const file = path.join(directory, name);
          try {
            const stat = await lstat(file);
            if (!privateFile(stat) || now - stat.mtimeMs > 15000) {
              return;
            }
            const row = await record(file, now);
            if (validRun(row, name, now)) {
              runs.push(row);
            }
          } catch {
            // A concurrent replacement or unreadable record affects only this run.
          }
        })
      );
    }
  }
  return { base, policy, runs };
}

/**
 * @param {string} base
 * @param {object} sample
 */
export async function writePressure(base, sample) {
  if (!(await safeDirectory(base))) {
    return;
  }
  const target = path.join(base, 'pressure.json');
  const previous = await lstat(target).catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return null;
  });
  if (previous && !privateFile(previous)) {
    return;
  }
  const temp = path.join(base, '.pressure-' + randomUUID());
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(sample));
    } finally {
      await handle.close();
    }
    await rename(temp, target);
  } finally {
    await unlink(temp).catch(() => {});
  }
}
