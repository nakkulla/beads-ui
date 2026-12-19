import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, installation, validRecord } from './difficulty.js';
import { workspaceSlug } from './state-paths.js';

/** @param {any[]} rows */
export function eligibleIssues(rows) {
  return [
    ...new Map(
      rows
        .filter(
          (row) => row?.id && ['open', 'in_progress'].includes(row.status)
        )
        .map((row) => [row.id, row])
    ).values()
  ];
}

/** @type {Map<string,Promise<any>>} */
const writes = new Map();
// Validation awaits the workspace before the durable reservation exists.
/** @type {Map<string,string>} */
const submitting = new Map();

/** @param {string} key
 * @param {()=>Promise<any>} run
 */
function exclusive(key, run) {
  const previous = writes.get(key) || Promise.resolve();
  const pending = previous.then(run, run).finally(() => {
    if (writes.get(key) === pending) {
      writes.delete(key);
    }
  });
  writes.set(key, pending);
  return pending;
}

/** @param {string} file
 * @param {any} data
 */
function reserve(file, data) {
  try {
    writeFileSync(file, JSON.stringify(data), {
      mode: 0o600,
      flag: 'wx',
      flush: true
    });
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

/** @param {string} file */
function saved(file) {
  if (!existsSync(file)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { status: 'unknown' };
  }
}

/** @param {any} metadata
 * @param {any} patch */
function matchesPatch(metadata, patch) {
  return (
    patch &&
    typeof patch === 'object' &&
    Object.keys(patch).length > 0 &&
    Object.entries(patch).every(([key, value]) =>
      value === null
        ? !Object.hasOwn(metadata, key)
        : isDeepStrictEqual(metadata[key], value)
    )
  );
}

/** @typedef {{request_id:string,root_dir:string,id:string,version:string,confirmed?:boolean,replace_manual?:boolean,grade?:string,mode?:string}} Target */
/** @param {{directory:string,authorize:(target:Target)=>boolean,read:(target:Target)=>Promise<any>,update:(target:Target,patch:Record<string,any>)=>Promise<any>,tool:(action:string,body:any)=>Promise<any>}} options */
export function createDifficultyRequests({
  directory,
  authorize,
  read,
  update,
  tool
}) {
  /** @param {Target} input */
  function paths(input) {
    const { request_id, root_dir, id } = input;
    if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(request_id) || !id || !root_dir) {
      throw Error('invalid_target');
    }
    const dir = join(directory, digest(request_id));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const identity = {
      schema_version: 1,
      request_id,
      workspace: workspaceSlug(root_dir),
      issue_id: id
    };
    const file = join(dir, digest(JSON.stringify(identity)));
    const key = JSON.stringify([directory, identity.workspace, id]);
    return { identity, file, key, stop: join(dir, 'stop') };
  }

  /** Only inspect unfinished reservations. Versions differ across tabs.
   *
   * @param {{workspace:string, issue_id:string}} identity */
  function unresolved(identity) {
    for (const dir of readdirSync(directory, { withFileTypes: true })) {
      if (!dir.isDirectory() || !/^[a-f0-9]{64}$/u.test(dir.name)) {
        continue;
      }
      const folder = join(directory, dir.name);
      const files = new Set(readdirSync(folder));
      for (const name of files) {
        if (
          !/^[a-f0-9]{64}$/u.test(name) ||
          files.has(name + '.applied') ||
          (files.has(name + '.result') && !files.has(name + '.writing'))
        ) {
          continue;
        }
        const attempt = saved(join(folder, name));
        if (
          attempt?.workspace === identity.workspace &&
          attempt.issue_id === identity.issue_id &&
          attempt.revision
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /** @param {string} file
   * @param {string} stop
   * @param {{revision:string, grade_required?:boolean}} attempt
   * @param {any} result */
  function remember(file, stop, attempt, result) {
    if (
      installation?.contract.request.stop.includes(result.reason) ||
      result.status === 'stopped'
    ) {
      reserve(stop, { status: 'stopped' });
    }
    if (
      !['rated', 'pending', 'failed', 'stopped', 'conflict'].includes(
        result.status
      )
    ) {
      return result.status === 'unknown' ? result : { status: 'unknown' };
    }
    if (
      attempt.grade_required &&
      (result.status === 'pending' ||
        (result.status === 'rated' &&
          (result.record?.status !== 'rated' ||
            result.record.source !== 'jev' ||
            result.record.revision !== attempt.revision ||
            !validRecord(result.record))))
    ) {
      result = { status: 'failed', reason: 'missing_grade' };
    }
    reserve(file + '.result', result);
    return result;
  }

  /** @param {Target} input
   * @param {boolean} [applying] */
  async function lookup(input, applying = false) {
    if (!authorize(input)) {
      return { status: 'denied' };
    }
    const { file, identity, stop, key } = paths(input);
    if (submitting.get(key) === file || (!applying && writes.has(key))) {
      return { status: 'unknown' };
    }
    const attempt = saved(file);
    if (!attempt) {
      return { status: 'missing' };
    }
    if (attempt.version !== input.version) {
      return { status: 'changed' };
    }
    const applied = saved(file + '.applied');
    if (applied) {
      return applied;
    }
    if (existsSync(file + '.writing')) {
      const actual = await read(input);
      const intent = saved(file + '.writing');
      if (
        matchesPatch(actual.issue?.metadata || {}, intent.manual_patch) ||
        (actual.issue?.metadata?.issue_difficulty?.current?.id ===
          intent.record_id &&
          intent.record_id &&
          !actual.issue?.metadata?.difficulty_manual)
      ) {
        reserve(file + '.applied', { status: 'applied' });
        return { status: 'applied' };
      }
      return { status: 'unknown' };
    }
    const result = saved(file + '.result');
    if (result) {
      return result;
    }
    try {
      const back = await tool('lookup', identity);
      return remember(file, stop, attempt, back);
    } catch {
      /* An unknown reservation never authorizes another send. */
    }
    return { status: 'unknown' };
  }

  /** @param {Target} input */
  async function submit(input) {
    if (!authorize(input) || input.confirmed !== true) {
      return { status: 'denied' };
    }
    const reservation = paths(input);
    const { file, identity, stop, key } = reservation;
    if (existsSync(file)) {
      return lookup(input);
    }
    if (existsSync(stop)) {
      return { status: 'stopped' };
    }
    if (submitting.has(key) || writes.has(key) || unresolved(identity)) {
      return { status: 'unknown', reason: 'previous_request' };
    }
    submitting.set(key, file);
    try {
      return await confirm(input, reservation);
    } finally {
      submitting.delete(key);
    }
  }

  /** @param {Target} input
   * @param {ReturnType<typeof paths>} reservation */
  async function confirm(input, reservation) {
    const { file, identity, stop } = reservation;
    const context = await read(input).catch(() => null);
    if (!context) {
      return { status: 'read_error' };
    }
    if (context.version !== input.version) {
      return { status: 'changed' };
    }
    if (
      !context.fields ||
      !eligibleIssues([context.issue]).length ||
      !context.revision
    ) {
      return { status: 'failed', reason: 'invalid_input' };
    }
    if (
      context.issue.metadata?.difficulty_manual &&
      input.replace_manual !== true
    ) {
      return { status: 'denied' };
    }
    if (!authorize(input)) {
      return { status: 'denied' };
    }
    if (existsSync(stop)) {
      return { status: 'stopped' };
    }
    const attempt = {
      ...identity,
      version: input.version,
      revision: context.revision,
      replace_manual: input.replace_manual === true,
      grade_required: true
    };
    if (!reserve(file, attempt)) {
      return lookup(input);
    }
    try {
      const result = await tool('jev', {
        ...identity,
        revision: context.revision,
        confirmed: true,
        transmission_allowed: true,
        fields: context.fields
      });
      return remember(file, stop, attempt, result);
    } catch {
      return { status: 'unknown' };
    }
  }

  /** @param {Target} input
   * @param {boolean} [manual]
   */
  async function apply(input, manual = false) {
    if (!authorize(input) || !installation) {
      return { status: 'denied' };
    }
    const { contract } = installation;
    const { file, identity, key } = paths(input);
    if (!manual && submitting.has(key)) {
      return { status: 'unknown' };
    }
    return exclusive(key, async () => {
      if (existsSync(file + '.writing')) {
        return lookup(input, true);
      }
      const proposal = manual ? null : await lookup(input, true);
      const context = await read(input);
      if (
        context.version !== input.version ||
        !eligibleIssues([context.issue]).length
      ) {
        return { status: 'changed' };
      }
      const md = context.issue.metadata || {};
      /** @type {Record<string,any>} */
      const patch = {};
      if (manual) {
        if (input.grade !== undefined) {
          if (
            typeof input.grade !== 'string' ||
            (input.grade &&
              !Object.hasOwn(contract.rubric.minimum, input.grade))
          ) {
            return { status: 'failed' };
          }
          patch.difficulty_manual = input.grade
            ? {
                schema_version: 1,
                source: 'manual',
                id: randomUUID().replaceAll('-', ''),
                at: new Date().toISOString(),
                revision: context.revision,
                grade: input.grade
              }
            : null;
        }
        if (input.mode !== undefined) {
          if (!contract.mode.mode.includes(input.mode)) {
            return { status: 'failed' };
          }
          patch.difficulty_mode =
            input.mode === 'inherit'
              ? null
              : { schema_version: 1, mode: input.mode };
        }
        if (
          !Object.keys(patch).length ||
          !reserve(file, { ...identity, version: input.version })
        ) {
          return { status: 'changed' };
        }
      } else {
        const record = proposal?.record;
        if (
          proposal?.status !== 'rated' ||
          record?.status !== 'rated' ||
          record.source !== 'jev' ||
          !validRecord(record) ||
          record.revision !== context.revision
        ) {
          return { status: 'changed' };
        }
        if (md.difficulty_manual) {
          if (!input.replace_manual || !saved(file)?.replace_manual) {
            return { status: 'denied' };
          }
          patch.difficulty_manual = null;
        }
        const old = md.issue_difficulty;
        patch.issue_difficulty = {
          schema_version: 1,
          current: record,
          history: old ? [...old.history, old.current] : []
        };
      }
      if (!authorize(input)) {
        return { status: 'denied' };
      }
      if (
        !reserve(
          file + '.writing',
          manual
            ? { manual_patch: patch }
            : {
                record_id: patch.issue_difficulty.current.id
              }
        )
      ) {
        return { status: 'unknown' };
      }
      try {
        await update(input, patch);
      } catch {
        /* Read back even when the response was lost. */
      }
      try {
        const back = (await read(input)).issue.metadata || {};
        if (matchesPatch(back, patch)) {
          reserve(file + '.applied', { status: 'applied' });
          return { status: 'applied' };
        }
      } catch {
        /* The write intent is durable. */
      }
      return { status: 'unknown' };
    });
  }
  return {
    submit,
    lookup,
    apply,
    /** @param {Target} input */
    stop(input) {
      if (!authorize(input)) {
        return { status: 'denied' };
      }
      reserve(paths(input).stop, { status: 'stopped' });
      return { status: 'stopped' };
    }
  };
}
