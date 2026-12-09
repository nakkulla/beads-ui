/**
 * Independent completion verification — SERVER OBSERVATION (worker-phase2 §1).
 *
 * A session exit 0 is NOT sufficient to call a bead done, and neither is the
 * session's own bd bookkeeping. The dual-lane verdict this module used to run
 * (auto_merge = observed merge_sha + bd `closed` / pr_stop = bd `resolved` +
 * `pr_url`) is GONE: unattended merging is gone with it, and judging pr_stop
 * from the session's self-report failed real work that merely forgot to write
 * bd. The single verdict is now what the SERVER can see on GitHub:
 *
 *   is there an OPEN pull request for this attempt's branch (= the bead id)?
 *
 * Three-state, fail-closed (the gh adapter's contract):
 *   - observed a PR              → success.
 *   - observed successfully, none → `no_pr` + the bd `status`/`awaiting_user`
 *     readback the failure tiers judge that ending with (spec §3.1-§3.3).
 *   - could not observe          → short retry, then `gh_observation_failed`.
 *     An observation error is NEVER downgraded to `no_pr`; a `gh` outage
 *     must not read as "the session never opened a PR".
 *
 * On success the WORKER back-fills bd itself — `metadata.pr_url` = the observed
 * URL, status = `resolved`, each with a readback. The session's own write stays
 * a contract obligation; this is the fallback that makes "work done, record
 * missing" stop being a failure. The writes are idempotent, so a session that
 * already recorded both passes straight through. A bd write or readback that
 * fails is NOT swallowed: it yields `bd_record_failed` (see the reason table
 * below), because the contract keys are what every later consumer (the PR
 * queue, pr-finish cleanup, the human reading the board) reads — silently
 * passing would recreate the same record/reality divergence in the opposite
 * direction, with the worker believing a bead is resolved that bd shows open.
 *
 * ---------------------------------------------------------------------------
 * THE `pr_url` FALLBACK (UI-b8n8 §접근 B)
 * ---------------------------------------------------------------------------
 * The branch query alone binds completion to ONE ref name. Force push is a
 * push-safety hard invariant, so a session whose PR went `dirty` rebases and
 * re-issues on a different ref (`<bead-id>-r2`); that PR is real, recorded in
 * `metadata.pr_url`, and permanently invisible to a `--head <bead-id>` query.
 * A branch `empty` therefore falls back to the contract key the worker itself
 * back-fills — but only through a STRICT parse (`/pull/<n>`, same `--repo` as
 * origin resolves, url echoed back by gh), because the board's tolerant
 * `parsePrNumber` would accept an issue link or a foreign repo's URL and let an
 * unrelated MERGED PR certify this bead as done.
 *
 * MERGED counts as success: the question verify answers is "is the work done",
 * and a merged PR answers it more strongly than an open one. Everything else
 * stays fail-closed — a gh failure is still `gh_observation_failed`, a bd query
 * failure is `bd_read_failed`, and CLOSED-unmerged is still `no_pr`.
 *
 * @import { GhResult, PrObservation, PrDetail } from './gh.js'
 */
import {
  parsePrUrlStrict,
  readForeignPins,
  repositorySlugOf,
  sameRepository
} from './foreign-target.js';
import {
  foreignPublication,
  remoteRef,
  reviewSha,
  sameDeliveryTarget
} from './hub-delivery.js';
import { branchForBead } from './worktree.js';

/**
 * @typedef {Object} VerifyResult
 * @property {boolean} ok - An open PR was observed AND bd carries the record.
 * @property {'ok'|'no_pr'|'gh_observation_failed'|'bd_record_failed'|'bd_read_failed'|'foreign_pr_repo_mismatch'|'foreign_landing_unpinned:foreign_repo'|'foreign_landing_unpinned:foreign_path'|'foreign_landing_unpinned:foreign_base'} reason
 * `no_pr` = successful observation, no PR that proves completion. It is a
 * FACT, not a verdict (2026-08-28 worker-failure-tiers spec §3.1-§3.3): the
 * retired `pr_missing` verdict called every such ending a failure, and the
 * tiers now decide between `parked`, `individual` and `env` from the two
 * readbacks this result carries.
 * `gh_observation_failed` = the observation itself could not be completed
 * (retried). `bd_record_failed` = PR observed, but the worker's
 * `pr_url`/`resolved` back-fill did not stick. `bd_read_failed` = the fallback's
 * bd query itself failed, which is NOT downgraded to `no_pr` for the same
 * reason a gh outage is not. `foreign_pr_repo_mismatch` and
 * `foreign_landing_unpinned:<key>` are the enclosed foreign landing's own
 * failure tokens (2026-10-11 foreign-pr-worker-merge spec §3.2): a pinned Bead
 * whose `pr_url` names another repository, or whose pins are partial.
 * @property {string|null} pr_url - Observed PR URL (null unless observed).
 * @property {number|null} pr_number - Observed PR number (null unless observed).
 * @property {string|null} gh_reason - The gh adapter's own failure reason,
 * kept for the banner; null unless the observation errored.
 * @property {'OPEN'|'MERGED'|null} pr_state - State of the PR the verdict stands
 * on. Durable record only (it rides the attempt's `verify_result`), so "this
 * attempt passed on a MERGED PR" is reconstructible from `queue.json`.
 * @property {boolean} already_finished - The bead was ALREADY `closed` when the
 * merged PR was observed: bd was left untouched and the scheduler must route the
 * bead to `done` instead of `pr_wait`, so a finished cleanup is not re-run.
 * @property {string|null} [bead_status] - bd status read back at the moment of
 * a `no_pr` observation (spec §3.1). Only the `no_pr` result carries it.
 * @property {string|null} [awaiting_user] - The bead's `awaiting_user`
 * metadata at that same moment; its PRESENCE is what separates a parked
 * session from an unresolved one. Null means the key is absent, which is a
 * successful read — a failed read is `bd_read_failed` instead.
 */

/** Extra observation attempts after the first (worker-phase2 §1 "짧은 재시도"). */
const DEFAULT_RETRIES = 2;

/** Delay between observation retries (ms). */
const DEFAULT_RETRY_DELAY_MS = 1000;

/** @typedef {{ identity: string, target_base: string, target?: import('./foreign-target.js').ForeignPins|null, resumed_publication?: boolean }} ConfirmedPr */

/**
 * Create the observation verifier.
 *
 * @param {{
 *   gh: {
 *     openPrForBranch: (repo_dir: string, branch: string) => Promise<GhResult<PrObservation>>,
 *     prDetail: (repo_dir: string, number: number, include_head_repository?: boolean) => Promise<GhResult<PrDetail>>,
 *     repoSlug: (repo_dir: string) => Promise<string|null>,
 *     forSlug?: (slug: string) => { prDetail: (repo_dir: string, number: number) => Promise<GhResult<PrDetail>> }
 *   },
 *   gitRun?: (args: string[], options: { cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>,
 *   bd: {
 *     setMetadata: (bead_id: string, key: string, value: string) => Promise<void>,
 *     readMetadata: (bead_id: string, key: string) => Promise<string|null>,
 *     setStatus: (bead_id: string, status: string) => Promise<void>,
 *     readStatus: (bead_id: string) => Promise<string|null>
 *   },
 *   retries?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   retry_delay_ms?: number
 * }} deps
 * @returns {{ verifyPrSubmitted: (input: { repo: string, bead_id: string, confirmed_pr?: ConfirmedPr }) => Promise<VerifyResult>, observePushedPr: (input: { repo: string, bead_id: string, target_base: string, pushes: Record<string, unknown>[], recorded_pr?: string, resumed_session?: boolean, strict?: boolean } & import('./hub-delivery.js').DeliveryContext) => Promise<string|null> }}
 */
export function createVerifier(deps) {
  const retries =
    typeof deps.retries === 'number' && deps.retries >= 0
      ? deps.retries
      : DEFAULT_RETRIES;
  const retry_delay_ms =
    typeof deps.retry_delay_ms === 'number'
      ? deps.retry_delay_ms
      : DEFAULT_RETRY_DELAY_MS;
  const sleep =
    deps.sleep ||
    ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));

  /**
   * Observe the branch's open PR, retrying ONLY the error state (an empty
   * result is an answer, not a failure — retrying it would just delay the
   * `no_pr` verdict).
   *
   * @param {string} repo
   * @param {string} branch
   * @returns {Promise<GhResult<PrObservation>>}
   */
  async function observe(repo, branch) {
    /** @type {GhResult<PrObservation>} */
    let last = { state: 'error', reason: 'gh_not_called' };
    for (let i = 0; i <= retries; i += 1) {
      try {
        last = await deps.gh.openPrForBranch(repo, branch);
      } catch {
        last = { state: 'error', reason: 'gh_spawn_failed' };
      }
      if (last.state !== 'error') {
        return last;
      }
      if (i < retries) {
        await sleep(retry_delay_ms);
      }
    }
    return last;
  }

  /**
   * Back-fill the contract keys the session was supposed to write, each with a
   * confirming readback. Returns false on any throw or mismatch.
   *
   * @param {string} bead_id
   * @param {string} pr_url
   * @returns {Promise<boolean>}
   */
  async function recordToBd(bead_id, pr_url) {
    try {
      await deps.bd.setMetadata(bead_id, 'pr_url', pr_url);
      if ((await deps.bd.readMetadata(bead_id, 'pr_url')) !== pr_url) {
        return false;
      }
      await deps.bd.setStatus(bead_id, 'resolved');
      if ((await deps.bd.readStatus(bead_id)) !== 'resolved') {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  /**
   * The back-fill for a MERGED fallback PR. Unlike {@link recordToBd} it reads
   * the status FIRST: a bead already `closed` (pr-finish, the merge click, an
   * earlier cleanup) must not be pushed back to `resolved` — that reopens it
   * into `pr_wait` and re-runs a cleanup and deploy that already ran.
   *
   * The status read is a QUERY, not a write, so its failure is `bd_read_failed`
   * like the fallback's `readMetadata` — `bd_record_failed` is reserved for a
   * back-fill that did not stick.
   *
   * @param {string} bead_id
   * @param {string} pr_url
   * @returns {Promise<{ ok: boolean, already_finished: boolean, reason: 'ok'|'bd_read_failed'|'bd_record_failed' }>}
   */
  async function recordMergedToBd(bead_id, pr_url) {
    /** @type {string|null} */
    let status;
    try {
      status = await deps.bd.readStatus(bead_id);
    } catch {
      return { ok: false, already_finished: false, reason: 'bd_read_failed' };
    }
    if (status === 'closed') {
      return { ok: true, already_finished: true, reason: 'ok' };
    }
    const ok = await recordToBd(bead_id, pr_url);
    return {
      ok,
      already_finished: false,
      reason: ok ? 'ok' : 'bd_record_failed'
    };
  }

  /**
   * Complete a `no_pr` observation with the two bd readbacks the failure tiers
   * judge it by (spec §3.1-§3.3): the bead's status and whether it carries an
   * `awaiting_user` key. Neither read is a verdict here — this module reports
   * the FACT and `failure-class.js` decides what it means.
   *
   * A read that FAILS is not downgraded to "the key is absent", for the same
   * reason a gh outage is not downgraded to "no PR": absence is what makes an
   * ending an individual failure rather than a park, so an unreadable bd would
   * silently fail a parked bead. It yields `bd_read_failed`, which is itself an
   * environmental cause.
   *
   * @param {string} bead_id
   * @param {VerifyResult} base
   * @returns {Promise<VerifyResult>}
   */
  async function noPr(bead_id, base) {
    /** @type {string|null} */
    let bead_status;
    /** @type {string|null} */
    let awaiting_user;
    try {
      bead_status = await deps.bd.readStatus(bead_id);
      awaiting_user = await deps.bd.readMetadata(bead_id, 'awaiting_user');
    } catch {
      return { ...base, reason: 'bd_read_failed' };
    }
    return { ...base, bead_status, awaiting_user };
  }

  /**
   * Second-stage observation: the PR recorded in `metadata.pr_url`, admitted
   * only when it PROVES it is this repository's pull request.
   *
   * @param {string} repo
   * @param {string} bead_id
   * @returns {Promise<VerifyResult>}
   */
  async function verifyByRecordedUrl(repo, bead_id) {
    /** @type {VerifyResult} */
    const missing = {
      ok: false,
      reason: 'no_pr',
      pr_url: null,
      pr_number: null,
      gh_reason: null,
      pr_state: null,
      already_finished: false
    };
    /** @type {string|null} */
    let recorded;
    try {
      recorded = await deps.bd.readMetadata(bead_id, 'pr_url');
    } catch {
      // `readMetadata` throws on a failed query and returns null only for a
      // successful "key absent" (bd-metadata.js). A bd outage must not read as
      // "the session left no PR", so it gets its own terminal reason instead of
      // being downgraded — and it is not retried, matching `bd_record_failed`.
      return { ...missing, reason: 'bd_read_failed' };
    }
    if (recorded === null) {
      return noPr(bead_id, missing);
    }
    const parsed = parsePrUrlStrict(recorded);
    if (parsed === null) {
      return noPr(bead_id, missing);
    }
    /** @type {string|null} */
    let slug;
    try {
      slug = await deps.gh.repoSlug(repo);
    } catch {
      slug = null;
    }
    if (slug === null) {
      // Origin became unresolvable between the branch query and here. That is a
      // failed observation, not a verdict: the fail-closed boundary forbids
      // reading a gh/origin failure as "no PR exists".
      return {
        ...missing,
        reason: 'gh_observation_failed',
        gh_reason: 'origin_unresolvable'
      };
    }
    if (slug.toLowerCase() !== parsed.slug.toLowerCase()) {
      return noPr(bead_id, missing);
    }
    return admitRecorded(bead_id, recorded, missing, () =>
      deps.gh.prDetail(repo, parsed.number)
    );
  }

  /**
   * Admit the recorded PR once its repository is proven: read it, require the
   * url to echo back and the state to be OPEN or MERGED, then back-fill bd.
   * Shared by the workspace fallback and the foreign target, so the two can
   * never disagree about what makes a recorded PR completion evidence.
   *
   * @param {string} bead_id
   * @param {string} recorded
   * @param {VerifyResult} missing
   * @param {() => Promise<GhResult<PrDetail>>} read
   * @returns {Promise<VerifyResult>}
   */
  async function admitRecorded(bead_id, recorded, missing, read) {
    /** @type {GhResult<PrDetail>} */
    let detail;
    try {
      detail = await read();
    } catch {
      detail = { state: 'error', reason: 'gh_spawn_failed' };
    }
    if (detail.state !== 'ok') {
      return {
        ...missing,
        reason: 'gh_observation_failed',
        gh_reason: detail.state === 'error' ? detail.reason : 'gh_bad_json'
      };
    }
    const pr = detail.data;
    if (pr.url !== recorded) {
      // The number resolved to a different PR than the one recorded — the url
      // is the identity, not the number.
      return noPr(bead_id, missing);
    }
    if (pr.state !== 'OPEN' && pr.state !== 'MERGED') {
      return noPr(bead_id, missing);
    }
    /** @type {{ ok: boolean, already_finished: boolean, reason: 'ok'|'bd_read_failed'|'bd_record_failed' }} */
    let record;
    if (pr.state === 'MERGED') {
      record = await recordMergedToBd(bead_id, pr.url);
    } else {
      const ok = await recordToBd(bead_id, pr.url);
      record = {
        ok,
        already_finished: false,
        reason: ok ? 'ok' : 'bd_record_failed'
      };
    }
    return {
      ok: record.ok,
      reason: record.reason,
      pr_url: pr.url,
      pr_number: pr.number,
      gh_reason: null,
      pr_state: pr.state,
      already_finished: record.already_finished
    };
  }

  /**
   * The enclosed foreign landing's PR delivery (2026-10-11
   * foreign-pr-worker-merge spec §3.2). A pinned Bead lands entirely in the
   * target — the contract forbids a mixed rig+target landing — so the rig
   * branch search is skipped and the recorded `pr_url` alone decides: it must
   * name `foreign_repo`, and it is read with `gh --repo <pinned slug>`, never
   * through the rig checkout's origin.
   *
   * @param {string} repo
   * @param {string} bead_id
   * @param {{ repo: string, path: string, base: string }} foreign
   * @returns {Promise<VerifyResult>}
   */
  async function verifyForeign(repo, bead_id, foreign) {
    /** @type {VerifyResult} */
    const missing = {
      ok: false,
      reason: 'no_pr',
      pr_url: null,
      pr_number: null,
      gh_reason: null,
      pr_state: null,
      already_finished: false
    };
    /** @type {string|null} */
    let recorded;
    try {
      recorded = await deps.bd.readMetadata(bead_id, 'pr_url');
    } catch {
      return { ...missing, reason: 'bd_read_failed' };
    }
    if (recorded === null) {
      return noPr(bead_id, missing);
    }
    const parsed = parsePrUrlStrict(recorded);
    if (parsed === null) {
      return noPr(bead_id, missing);
    }
    if (!sameRepository(recorded, foreign.repo)) {
      return { ...missing, reason: 'foreign_pr_repo_mismatch' };
    }
    const forSlug = deps.gh.forSlug;
    if (typeof forSlug !== 'function') {
      return {
        ...missing,
        reason: 'gh_observation_failed',
        gh_reason: 'foreign_slug_unsupported'
      };
    }
    return admitRecorded(bead_id, recorded, missing, () =>
      forSlug(parsed.slug).prDetail(repo, parsed.number)
    );
  }

  /**
   * Read the Bead's foreign pins. Without an injected git the branch-name
   * check is skipped; the shape judgment still applies.
   *
   * @param {string} repo
   * @param {string} bead_id
   */
  async function readPins(repo, bead_id) {
    return readForeignPins(
      {
        readMetadata: deps.bd.readMetadata,
        gitRun:
          deps.gitRun || (async () => ({ code: 0, stdout: '', stderr: '' })),
        cwd: repo
      },
      bead_id
    );
  }

  /**
   * A resumed window can recover the reviewed commit from the same repository's
   * live branch. Read the push URL again because the gh slug can be cached and
   * origin's fetch and push URLs can differ.
   *
   * @param {string} repo
   * @param {string} slug
   * @param {string} bead_id
   * @param {PrDetail} pr
   * @param {string} receipt_sha
   */
  async function matchesResumedPublication(
    repo,
    slug,
    bead_id,
    pr,
    receipt_sha
  ) {
    const branch = branchForBead(bead_id);
    if (
      pr.state !== 'OPEN' ||
      pr.is_cross_repository !== false ||
      pr.head_ref !== branch ||
      pr.head_sha.toLowerCase() !== receipt_sha ||
      !/^[0-9a-f]{40}$/.test(receipt_sha)
    ) {
      return false;
    }
    const gitRun = deps.gitRun;
    if (!gitRun) {
      throw new Error('resumed_pr_remote_lookup_unavailable');
    }
    const origin = await gitRun(['remote', 'get-url', '--push', 'origin'], {
      cwd: repo
    });
    if (origin.code !== 0) {
      throw new Error('origin_unresolvable');
    }
    const remote = origin.stdout.trim();
    if (repositorySlugOf(remote)?.toLowerCase() !== slug.toLowerCase()) {
      return false;
    }
    const ref = await remoteRef(gitRun, repo, remote, 'refs/heads/' + branch);
    if (!ref) {
      throw new Error('resumed_pr_remote_ref_unconfirmed');
    }
    return ref.sha === receipt_sha;
  }

  return {
    /** @param {Parameters<ReturnType<typeof createVerifier>['observePushedPr']>[0]} input */
    async observePushedPr({
      repo,
      bead_id,
      target_base,
      pushes,
      initial_delivery,
      started_at,
      expected_target,
      recorded_pr,
      resumed_session = false,
      strict = false
    }) {
      const pins = await readPins(repo, bead_id);
      if (
        (strict || recorded_pr !== undefined) &&
        !pins.ok &&
        pins.reason === 'bd_read_failed'
      ) {
        throw new Error(pins.reason);
      }
      const resume_sha =
        resumed_session &&
        recorded_pr &&
        !pushes.length &&
        !initial_delivery?.target
          ? initial_delivery?.receipt_sha
          : null;
      if (!pins.ok || (!pins.foreign && !pushes.length && !resume_sha)) {
        return null;
      }
      const foreign = pins.foreign;
      if (
        (expected_target !== undefined &&
          !sameDeliveryTarget(expected_target, foreign)) ||
        (initial_delivery?.target &&
          !sameDeliveryTarget(initial_delivery.target, foreign))
      ) {
        return null;
      }
      const slug = foreign
        ? repositorySlugOf(foreign.repo)
        : await deps.gh.repoSlug(repo);
      if (!slug) {
        if (strict || recorded_pr !== undefined) {
          throw new Error('origin_unresolvable');
        }
        return null;
      }
      const base = pins.foreign?.base ?? target_base;
      const target_slug = slug.toLowerCase();
      /** @param {PrObservation|PrDetail} pr */
      function matches(pr) {
        const push = pushes
          .filter((entry) => entry.remote_ref === 'refs/heads/' + pr.head_ref)
          .at(-1);
        return (
          parsePrUrlStrict(pr.url)?.slug.toLowerCase() === target_slug &&
          ['OPEN', 'MERGED'].includes(pr.state) &&
          pr.base_ref === base &&
          /^[0-9a-f]{40}$/i.test(pr.head_sha) &&
          (foreign
            ? pr.head_ref === branchForBead(bead_id)
            : push?.local_oid === pr.head_sha &&
              push.remote_oid !== pr.head_sha)
        );
      }
      if (!pins.foreign && recorded_pr === undefined) {
        const branch = await deps.gh.openPrForBranch(
          repo,
          branchForBead(bead_id)
        );
        if (branch.state === 'error') {
          if (strict) {
            throw new Error(branch.reason);
          }
          return null;
        }
        if (branch.state === 'ok' && matches(branch.data)) {
          return branch.data.url + '@' + branch.data.head_sha;
        }
      }
      const recorded =
        recorded_pr ?? (await deps.bd.readMetadata(bead_id, 'pr_url'));
      const parsed = parsePrUrlStrict(recorded);
      if (!parsed || parsed.slug.toLowerCase() !== slug.toLowerCase()) {
        return null;
      }
      const client = pins.foreign ? deps.gh.forSlug?.(parsed.slug) : deps.gh;
      const detail =
        resume_sha && !foreign
          ? await deps.gh.prDetail(repo, parsed.number, true)
          : await client?.prDetail(repo, parsed.number);
      if (
        (strict || recorded_pr !== undefined) &&
        (!detail || detail.state === 'error')
      ) {
        throw new Error(detail?.reason ?? 'foreign_slug_unsupported');
      }
      if (detail?.state !== 'ok' || detail.data.url !== recorded) {
        return null;
      }
      if (resume_sha && !foreign) {
        return detail.data.number === parsed.number &&
          detail.data.base_ref === base &&
          (await matchesResumedPublication(
            repo,
            slug,
            bead_id,
            detail.data,
            resume_sha
          ))
          ? detail.data.url + '@' + detail.data.head_sha
          : null;
      }
      if (!matches(detail.data)) {
        return null;
      }
      if (pins.foreign) {
        if (!deps.gitRun || !initial_delivery) {
          return null;
        }
        const sha = detail.data.head_sha.toLowerCase();
        const receipt = reviewSha(
          await deps.bd.readMetadata(bead_id, 'impl_review')
        );
        const published = await foreignPublication({
          gitRun: deps.gitRun,
          foreign: pins.foreign,
          initial: initial_delivery,
          started_at,
          branch: detail.data.head_ref,
          sha,
          fresh: receipt === sha && receipt !== initial_delivery.receipt_sha,
          quickfix: false,
          strict,
          merged_pr: detail.data.state === 'MERGED' ? detail.data.number : null
        });
        if (!published) {
          return null;
        }
      }
      return detail.data.url + '@' + detail.data.head_sha;
    },
    /**
     * @param {{ repo: string, bead_id: string, confirmed_pr?: ConfirmedPr }} input
     * @returns {Promise<VerifyResult>}
     */
    async verifyPrSubmitted(input) {
      const pins = await readPins(input.repo, input.bead_id);
      if (!pins.ok) {
        return {
          ok: false,
          reason: /** @type {VerifyResult['reason']} */ (pins.reason),
          pr_url: null,
          pr_number: null,
          gh_reason: null,
          pr_state: null,
          already_finished: false
        };
      }
      if (input.confirmed_pr) {
        const { identity, target_base, target, resumed_publication } =
          input.confirmed_pr;
        const split = identity.lastIndexOf('@');
        const url = identity.slice(0, split);
        const head = identity.slice(split + 1);
        const parsed = parsePrUrlStrict(url);
        const slug = pins.foreign
          ? repositorySlugOf(pins.foreign.repo)
          : await deps.gh.repoSlug(input.repo);
        const client =
          pins.foreign && parsed ? deps.gh.forSlug?.(parsed.slug) : deps.gh;
        const base = pins.foreign?.base ?? target_base;
        const missing = {
          ok: false,
          reason: /** @type {const} */ ('no_pr'),
          pr_url: null,
          pr_number: null,
          gh_reason: null,
          pr_state: null,
          already_finished: false
        };
        return admitRecorded(input.bead_id, url, missing, async () => {
          if (
            !slug ||
            !parsed ||
            !client ||
            parsed.slug.toLowerCase() !== slug.toLowerCase() ||
            (target !== undefined && !sameDeliveryTarget(pins.foreign, target))
          ) {
            return { state: 'error', reason: 'pr_identity_changed' };
          }
          if (
            (pins.foreign || resumed_publication) &&
            (await deps.bd.readMetadata(input.bead_id, 'pr_url')) !== url
          ) {
            return { state: 'error', reason: 'pr_identity_changed' };
          }
          if (resumed_publication) {
            if (
              pins.foreign ||
              (await deps.bd.readStatus(input.bead_id)) !== 'resolved'
            ) {
              return { state: 'error', reason: 'pr_identity_changed' };
            }
            const detail = await deps.gh.prDetail(
              input.repo,
              parsed.number,
              true
            );
            if (detail.state !== 'ok') {
              return detail;
            }
            try {
              return detail.data.url === url &&
                detail.data.number === parsed.number &&
                detail.data.base_ref === base &&
                (await matchesResumedPublication(
                  input.repo,
                  slug,
                  input.bead_id,
                  detail.data,
                  head.toLowerCase()
                ))
                ? detail
                : { state: 'error', reason: 'pr_identity_changed' };
            } catch {
              return {
                state: 'error',
                reason: 'resumed_pr_remote_ref_unconfirmed'
              };
            }
          }
          const detail = await client.prDetail(input.repo, parsed.number);
          return detail.state === 'ok' &&
            (detail.data.head_sha !== head ||
              detail.data.base_ref !== base ||
              (pins.foreign &&
                detail.data.head_ref !== branchForBead(input.bead_id)))
            ? { state: 'error', reason: 'pr_identity_changed' }
            : detail;
        });
      }
      if (pins.foreign !== null) {
        return verifyForeign(input.repo, input.bead_id, pins.foreign);
      }
      const observation = await observe(
        input.repo,
        branchForBead(input.bead_id)
      );

      if (observation.state === 'error') {
        return {
          ok: false,
          reason: 'gh_observation_failed',
          pr_url: null,
          pr_number: null,
          gh_reason: observation.reason,
          pr_state: null,
          already_finished: false
        };
      }
      if (observation.state === 'empty') {
        // No OPEN PR on the bead's own branch. Before calling the attempt
        // failed, ask the contract key whether the PR simply lives elsewhere.
        return verifyByRecordedUrl(input.repo, input.bead_id);
      }

      const pr = observation.data;
      const recorded = await recordToBd(input.bead_id, pr.url);
      return {
        ok: recorded,
        reason: recorded ? 'ok' : 'bd_record_failed',
        pr_url: pr.url,
        pr_number: pr.number,
        gh_reason: null,
        pr_state: 'OPEN',
        already_finished: false
      };
    }
  };
}
