import { ADMISSION_RECEIPT_RE } from './admission.js';
import {
  judgeForeignPinShape,
  resolveForeignRemote,
  sameRepository
} from './foreign-target.js';

/** @import {ForeignPins, GitRun} from './foreign-target.js' */
/** @typedef {{ receipt_sha: string|null, target: ForeignPins|null, branch?: string, before?: string|null }} InitialDelivery */
/** @typedef {{ initial_delivery?:InitialDelivery, started_at?:number|null, expected_target?:ForeignPins|null }} DeliveryContext */
/** @typedef {{sha:string,target:ForeignPins|null}} ConfirmedPush */

const SHA = /^[0-9a-f]{40}$/i;

/** @param {unknown} value */
export function reviewSha(value) {
  const receipt = typeof value === 'string' ? value.trim() : '';
  return ADMISSION_RECEIPT_RE.test(receipt)
    ? receipt.slice(-40).toLowerCase()
    : null;
}

/**
 * An advertised absence differs from an unavailable read.
 *
 * @param {GitRun} gitRun
 * @param {string} cwd
 * @param {string} remote
 * @param {string} ref
 * @returns {Promise<{sha:string|null}|null>}
 */
export async function remoteRef(gitRun, cwd, remote, ref) {
  const result = await gitRun(['ls-remote', '--refs', remote, ref], { cwd });
  if (result.code !== 0) {
    return null;
  }
  const line = result.stdout.trim();
  if (!line) {
    return { sha: null };
  }
  const [sha, name, ...extra] = line.split(/\s+/);
  return SHA.test(sha) && name === ref && !extra.length
    ? { sha: sha.toLowerCase() }
    : null;
}

/**
 * A descendant can exist only on the server. Fetch exactly the advertised
 * object with no ref mapping and no FETCH_HEAD before asking Git about ancestry.
 *
 * @param {GitRun} gitRun
 * @param {string} cwd
 * @param {string} remote
 * @param {string} ancestor
 * @param {string} tip
 * @param {boolean} [strict]
 */
export async function remoteContains(
  gitRun,
  cwd,
  remote,
  ancestor,
  tip,
  strict = false
) {
  if (!SHA.test(ancestor) || !SHA.test(tip)) {
    return false;
  }
  if (ancestor === tip) {
    return true;
  }
  const known = await gitRun(['cat-file', '-e', tip + '^{commit}'], { cwd });
  if (known.code !== 0) {
    const fetched = await gitRun(
      [
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--no-recurse-submodules',
        '--refmap=',
        remote,
        tip
      ],
      { cwd }
    );
    if (fetched.code !== 0) {
      if (strict) {
        throw new Error('remote_fetch_failed');
      }
      return false;
    }
  }
  const ancestry = await gitRun(
    ['merge-base', '--is-ancestor', ancestor, tip],
    { cwd }
  );
  if (strict && ancestry.code !== 0 && ancestry.code !== 1) {
    throw new Error('remote_ancestry_unconfirmed');
  }
  return ancestry.code === 0;
}

/**
 * @param {ForeignPins|null|undefined} a
 * @param {ForeignPins|null|undefined} b
 */
export function sameDeliveryTarget(a, b) {
  return (
    (a?.repo ?? null) === (b?.repo ?? null) &&
    (a?.path ?? null) === (b?.path ?? null) &&
    (a?.base ?? null) === (b?.base ?? null)
  );
}

/**
 * Save the exact remote ref before the runner can publish. A session may pin a
 * previously undeclared foreign checkout after launch.
 *
 * @param {Record<string,unknown>} metadata
 * @param {string} bead_id
 * @param {boolean} quickfix
 * @param {GitRun|undefined} gitRun
 * @returns {Promise<InitialDelivery>}
 */
export async function initialDelivery(metadata, bead_id, quickfix, gitRun) {
  const pins = judgeForeignPinShape(metadata);
  const target = pins.ok ? pins.foreign : null;
  const initial = { target, receipt_sha: reviewSha(metadata.impl_review) };
  if (!target || !gitRun) {
    return initial;
  }
  const branch = quickfix ? target.base : bead_id;
  const bound = await resolveForeignRemote(target, gitRun, {
    match: quickfix ? 'exact' : 'repository'
  });
  if (!bound.ok) {
    return initial;
  }
  try {
    const ref = await remoteRef(
      gitRun,
      target.path,
      bound.remote,
      'refs/heads/' + branch
    );
    return ref ? { ...initial, branch, before: ref.sha } : initial;
  } catch {
    return initial;
  }
}

/**
 * When the target was pinned after launch there is no before/after remote ref.
 * Only a native push entry in this checkout's remote-tracking reflog can date
 * the publication. Git stores seconds, so exclude an ambiguous starting second.
 *
 * @param {GitRun} gitRun
 * @param {string} cwd
 * @param {string} remote
 * @param {string} branch
 * @param {string} sha
 * @param {number|null|undefined} started_at
 */
async function pushedSince(gitRun, cwd, remote, branch, sha, started_at) {
  if (typeof started_at !== 'number' || !Number.isFinite(started_at)) {
    return false;
  }
  const log = await gitRun(
    [
      'reflog',
      'show',
      '--date=raw',
      '--format=%H%x09%gD%x09%gs',
      '--since=@' + Math.ceil(started_at / 1000),
      'refs/remotes/' + remote + '/' + branch
    ],
    { cwd }
  );
  return (
    log.code === 0 &&
    log.stdout.split('\n').some((line) => {
      const [head, sel, action] = line.split('\t');
      const timestamp = sel?.match(/@\{(\d+) [+-]\d{4}\}$/);
      return (
        head === sha &&
        action === 'update by push' &&
        timestamp &&
        Number(timestamp[1]) * 1000 >= started_at
      );
    })
  );
}

/**
 * The rig guard never sees these pushes. Bind the recorded Bead result to an
 * actual change on the pinned checkout's own remote branch.
 *
 * @param {{ gitRun: GitRun, foreign: ForeignPins, initial?: InitialDelivery, started_at?: number|null, branch:string, sha:string, fresh:boolean, quickfix:boolean, merged_pr?:number|null, strict?:boolean }} input
 */
export async function foreignPublication({
  gitRun,
  foreign,
  initial,
  started_at,
  branch,
  sha,
  fresh,
  quickfix,
  merged_pr,
  strict = false
}) {
  if (
    !initial ||
    !SHA.test(sha) ||
    (initial.target && !sameDeliveryTarget(initial.target, foreign))
  ) {
    return false;
  }
  const bound = await resolveForeignRemote(foreign, gitRun, {
    match: quickfix ? 'exact' : 'repository'
  });
  if (!bound.ok) {
    if (strict) {
      throw new Error(bound.reason);
    }
    return false;
  }
  const remote = bound.remote;
  const cwd = foreign.path;
  let tip = await remoteRef(gitRun, cwd, remote, 'refs/heads/' + branch);
  if (tip && !tip.sha && merged_pr) {
    tip = await remoteRef(
      gitRun,
      cwd,
      remote,
      'refs/pull/' + merged_pr + '/head'
    );
  }
  if (strict && !tip) {
    throw new Error('remote_ref_unconfirmed');
  }
  if (
    !tip?.sha ||
    (quickfix
      ? !(await remoteContains(gitRun, cwd, remote, sha, tip.sha, strict))
      : tip.sha !== sha)
  ) {
    return false;
  }
  if (
    initial.target &&
    initial.branch === branch &&
    initial.before !== undefined
  ) {
    if (initial.before === sha) {
      return false;
    }
    if (
      quickfix &&
      (!initial.before ||
        !(await remoteContains(
          gitRun,
          cwd,
          remote,
          initial.before,
          sha,
          strict
        )))
    ) {
      return false;
    }
    if (fresh) {
      return true;
    }
  }
  // Multiple configured remotes can fetch this repository. The reflog belongs
  // to the alias the session pushed through, whose push URL must match the pin.
  const aliases = await gitRun(['remote'], { cwd });
  for (const alias of aliases.code === 0
    ? aliases.stdout.trim().split(/\r?\n/)
    : []) {
    if (
      !alias ||
      !(await pushedSince(gitRun, cwd, alias, branch, sha, started_at))
    ) {
      continue;
    }
    const url = await gitRun(['remote', 'get-url', '--push', alias], { cwd });
    if (
      url.code === 0 &&
      (quickfix
        ? url.stdout.trim() === foreign.repo
        : sameRepository(url.stdout.trim(), foreign.repo))
    ) {
      return true;
    }
  }
  return false;
}
