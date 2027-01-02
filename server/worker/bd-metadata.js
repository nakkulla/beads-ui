/**
 * bd metadata adapter for the scheduler's `bd` dependency (spec §5.2).
 *
 * Encodes the confirmed bd argv (matching server/ws/mutation-handlers.js):
 *   set    → `bd update <id> --set-metadata key=value`
 *   unset  → `bd update <id> --unset-metadata key`
 *   read   → `bd show <id> --json` then read `.metadata[key]`
 *   status → `bd update <id> --status <status>` / `bd show <id> --json .status`
 *   children → `bd list --json --all --metadata-field parent=<id>`
 *   scan   → `bd list --json --all --limit 0` → external PR rows + status map
 *   combined → `bd update <id> [--set-metadata k=v ...] [--unset-metadata k ...]
 *              [--status <s>] [--append-notes <text>]` (one atomic write)
 *
 * The status pair exists for the worker's `resolved` back-fill on the PR
 * observation verdict (worker-phase2 §1) — the same contract vocabulary the
 * session writes, written by the server when the session omitted it.
 *
 * This is the live wiring adapter; the scheduler is unit-tested with a fake bd,
 * so this module is proven via an injected runner that captures argv (never a
 * real bd process).
 */
import { requireBdJsonCapabilityForWorkspace } from '../bd-effect-gate.js';
import { runBd, runBdJsonProjected } from '../bd.js';
import { FOREIGN_PIN_KEYS } from './foreign-target.js';
import { RECEIPT_METADATA_KEYS } from './receipt-check.js';

/**
 * One `resolved` bead the whole-list scan found a `metadata.pr_url` on.
 *
 * `metadata` is the projection of the bead's metadata onto
 * `RECEIPT_METADATA_KEYS` — the WHOLE set, not just the receipt itself
 * (UI-17mj §2.2). `checkReceipts` judges a `main:*` receipt against
 * `impl_dispatch`, `route` and `planned_execution`, so a partial projection
 * would turn a perfectly backed receipt into `main_receipt_unbacked`.
 *
 * @typedef {Object} ExternalPrScanRow
 * @property {string} bead_id
 * @property {string} pr_url
 * @property {Record<string, string>} metadata - Only the present receipt keys
 * and enclosed foreign landing pins (`foreign_repo`·`foreign_path`·
 * `foreign_base`, UI-k467 §3.1); an absent key is OMITTED rather than carried
 * as null.
 */

/**
 * One bead whose delivery the direct-session notices judge (UI-r7q6): every
 * `closed` bead, and every `resolved` or `deferred` one carrying a PR.
 *
 * @typedef {Object} DeliveryScanRow
 * @property {string} bead_id
 * @property {string} status
 * @property {string|null} title
 * @property {string|null} close_reason
 * @property {number|null} created_at - Epoch ms, whichever way the row was read.
 * @property {number|null} closed_at
 * @property {Record<string, string>} metadata - Only the present
 * `DELIVERY_METADATA_KEYS`.
 * @property {{ id: string, title: string|null }[]} followups - The beads a
 * Worker attempt of this one created (`worker_created_from`).
 */

/**
 * What tells who delivered a bead, and where. Kept apart from the receipt
 * projection, whose keys decide when a receipt is checked again.
 */
const DELIVERY_METADATA_KEYS = Object.freeze([
  'pr_url',
  'route',
  'session_ref',
  'exec_receipt',
  'impl_review',
  ...FOREIGN_PIN_KEYS
]);

/**
 * What {@link closeAfterLanding} needs of a `bd` adapter.
 *
 * @typedef {{
 *   setStatus: (bead_id: string, status: string) => Promise<void>,
 *   listDeps?: (bead_id: string) => Promise<Record<string, any>[]>,
 *   closeForced?: (bead_id: string, reason: string) => Promise<void>
 * }} LandingCloser
 */

/**
 * Close an issue the Worker landed and leave the landed commit as its reason.
 * A reasoned close can also close a parent, which the caller's rollback would
 * not reopen, so an issue with one, or whose relations cannot be read, only
 * changes its status. So does one whose commit is unknown. The caller owns the
 * readback and the rollback.
 *
 * @param {LandingCloser} bd
 * @param {string} bead_id
 * @param {'merged'|'landed'} kind
 * @param {string|null} [sha]
 */
export async function closeAfterLanding(bd, bead_id, kind, sha) {
  /** @type {Record<string, any>[]|null} */
  let deps = null;
  if (bd.closeForced && /^[0-9a-f]{40}$/i.test(sha ?? '')) {
    try {
      deps = (await bd.listDeps?.(bead_id)) ?? null;
    } catch {
      // Unread relations name no parent to spare.
    }
  }
  const alone = deps?.every(
    ({ dependency_type: type }) =>
      typeof type === 'string' && type.trim() && type.trim() !== 'parent-child'
  );
  if (!alone || !bd.closeForced) {
    await bd.setStatus(bead_id, 'closed');
    return;
  }
  await bd.closeForced(bead_id, kind + ': ' + sha);
}

/**
 * @param {{
 *   run?: (args: string[], options?: any) => Promise<{ code: number, stdout: string, stderr: string }>,
 *   requireCapability?: (command_family: string) => Promise<{ ok: true } | { ok: false, error: { code: string } }>,
 *   runJson?: typeof runBdJsonProjected,
 *   cwd?: string,
 *   requestSnapshot?: (workspace: string, cause: string) => Promise<{ ok: boolean, stale?: boolean, fresh?: boolean, snapshot?: { generation?: number, all?: unknown[] } }>,
 *   onReadback?: (issue: unknown) => void
 * }} [deps]
 * @returns {{
 *   setMetadata: (bead_id: string, key: string, value: string) => Promise<void>,
 *   pinQuickFix: (bead_id: string, receipt: string) => Promise<void>,
 *   comment: (bead_id: string, text: string) => Promise<void>,
 *   unsetMetadata: (bead_id: string, key: string) => Promise<void>,
 *   readMetadata: (bead_id: string, key: string) => Promise<string|null>,
 *   setStatus: (bead_id: string, status: string) => Promise<void>,
 *   closeForced: (bead_id: string, reason: string) => Promise<void>,
 *   ensureWorkerClaim: (bead_id:string, actor:string,current?:()=>boolean,expected?:{updated_at:string}) => Promise<{claimed:true}|{claimed:false,reason:string}>,
 *   proveLegacyClaim: (id:string,actor:string,updated_at:string,start:number,end:number) => Promise<boolean>,
 *   heldSinceRelease: (id:string) => Promise<boolean>,
 *   releaseWorkerClaim: (bead_id:string, actor:string,current?:()=>boolean) => Promise<'released'|'not_held'|'unknown'>,
 *   readStatus: (bead_id: string) => Promise<string|null>,
 *   readIssue: (bead_id: string) => Promise<Record<string, any>>,
 *   findIssue: (bead_id: string) => Promise<Record<string, any>|null>,
 *   deleteIssues: (bead_ids: string[]) => Promise<void>,
 *   createIssue: (input: { id: string, title: string, description: string, type: string, priority: number, dependency?: string }) => Promise<void>,
 *   createTopLevelIssue: (input: { title: string, description?: string, type: string, priority: number, metadata?: Record<string, string> }) => Promise<string>,
 *   addDep: (from_id: string, to_id: string, type: string) => Promise<void>,
 *   closeWithReason: (bead_id: string, reason: string) => Promise<void>,
 *   listByMetadataField: (key: string, value: string) => Promise<Record<string, any>[]>,
 *   listDeps: (bead_id: string) => Promise<Record<string, any>[]>,
 *   updateFields: (bead_id: string, input: { set?: Record<string, string>, unset?: string[], status?: string, append_notes?: string }) => Promise<void>,
 *   listChildren: (bead_id: string) => Promise<{ id: string, status: string }[]>,
 *   scanBeads: () => Promise<{ pr_rows: ExternalPrScanRow[], deferred_pr_rows?: ExternalPrScanRow[], closed_pr_rows?: ExternalPrScanRow[], delivery_rows?: DeliveryScanRow[], statuses: Record<string, string>, generation?: number, fresh?: boolean }>
 * }}
 */
export function createBdMetadata(deps = {}) {
  const run_unguarded = deps.run || ((args, options) => runBd(args, options));
  const runJson = deps.runJson || runBdJsonProjected;
  const cwd = deps.cwd;
  const opts = cwd ? { cwd } : undefined;
  const requireCapability =
    deps.requireCapability ||
    ((command_family) =>
      requireBdJsonCapabilityForWorkspace(command_family, cwd));

  /**
   * Every bd WRITE goes through this wrapper, which is the workspace effect
   * gate: a workspace whose bd JSON protocol this build cannot read must not
   * receive writes, and routing all writers through one door is what keeps a
   * new mutator from quietly bypassing the gate.
   *
   * @param {string[]} args
   * @param {any} [options]
   * @param {()=>boolean} [current]
   * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
   */
  const run = async (args, options, current = () => true) => {
    const allowed = await requireCapability('write');
    if (allowed.ok !== true) {
      throw new Error(`bd write refused: ${allowed.error.code}`);
    }
    if (!current()) {
      throw new Error('worker_owner_changed');
    }
    return run_unguarded(args, options);
  };
  const requestSnapshot =
    typeof deps.requestSnapshot === 'function' ? deps.requestSnapshot : null;
  const onReadback =
    typeof deps.onReadback === 'function' ? deps.onReadback : null;

  /**
   * Hand one successfully read issue to the readback observer (UI-eey2 §9.2).
   *
   * Every `bd show --json` here is a CONFIRMING readback of a write this server
   * just made, so it is the freshest authoritative view of that bead in the
   * process — which is exactly what the title cache wants instead of waiting out
   * its TTL. Fail-quiet: an observer fault must never turn a successful readback
   * into a failed one.
   *
   * @param {unknown} issue
   */
  function announceReadback(issue) {
    if (!onReadback) {
      return;
    }
    try {
      onReadback(issue);
    } catch {
      // A display cache is never allowed to break a fail-closed readback.
    }
  }

  // Named rather than returned inline so one member can reuse another as a
  // confirming readback (`closeWithReason` reads `readStatus`) without a second
  // copy of the fail-closed `bd show` handling.
  const adapter = {
    /**
     * Older sessions left the assignee on reopening. Follow the uninterrupted
     * assignment back to an unassigned → claimed transition during this run.
     *
     * @param {string} id
     * @param {string} actor
     * @param {string} updated_at
     * @param {number} start
     * @param {number} end
     */
    async proveLegacyClaim(id, actor, updated_at, start, end) {
      const result = await runJson('history', ['history', id, '--json'], {
        ...opts,
        expected_id: id
      });
      if (!result.ok) {
        throw new Error('claim history unavailable');
      }
      const rows = result.data;
      if (
        !updated_at ||
        rows[0]?.Issue.updated_at !== updated_at ||
        rows[0].Issue.status !== 'open'
      ) {
        return false;
      }
      let claimed_at = null;
      for (const { Issue: issue, CommitDate: date } of rows) {
        if (issue.status === 'open' && !issue.assignee) {
          return (
            claimed_at !== null && claimed_at >= start && claimed_at <= end
          );
        }
        if (issue.assignee !== actor) {
          return false;
        }
        if (issue.status === 'in_progress') {
          claimed_at = Date.parse(date);
        } else if (issue.status !== 'open' || claimed_at !== null) {
          return false;
        }
      }
      return false;
    },
    /**
     * Whether the issue was deferred, blocked or closed after its session last
     * released it. `bd show` no longer tells once the hold has been undone.
     *
     * @param {string} id
     * @returns {Promise<boolean>}
     */
    async heldSinceRelease(id) {
      const result = await runJson('history', ['history', id, '--json'], {
        ...opts,
        expected_id: id
      });
      if (!result.ok || !Array.isArray(result.data)) {
        throw new Error('issue history unavailable');
      }
      const last = result.data.find(
        ({ Issue: issue }) => issue.status !== 'open'
      );
      return last !== undefined && last.Issue.status !== 'in_progress';
    },
    /**
     * The CLI claims an unassigned issue atomically. Only its own actor can
     * reuse the claim, including after an unconfirmed response.
     *
     * @param {string} bead_id
     * @param {string} actor
     * @param {()=>boolean} [current]
     * @param {{updated_at:string}} [expected] - The exact legacy assignment that was proven.
     * @returns {Promise<{claimed:true}|{claimed:false,reason:string}>}
     */
    async ensureWorkerClaim(bead_id, actor, current = () => true, expected) {
      const issue = await adapter.readIssue(bead_id).catch(() => null);
      if (!current()) {
        return { claimed: false, reason: 'claim_cancelled' };
      }
      if (!issue || issue.id !== bead_id) {
        return { claimed: false, reason: 'claim_read_failed' };
      }
      if (!actor || (issue.assignee && issue.assignee !== actor)) {
        return { claimed: false, reason: 'owner_mismatch' };
      }
      if (
        expected &&
        (issue.assignee !== actor ||
          issue.updated_at !== expected.updated_at ||
          issue.status !== 'open')
      ) {
        return { claimed: false, reason: 'claim_changed' };
      }
      if (issue.status === 'in_progress') {
        return issue.assignee === actor
          ? { claimed: true }
          : { claimed: false, reason: 'claim_unproven' };
      }
      if (issue.status !== 'open') {
        return { claimed: false, reason: 'claim_status_changed' };
      }
      const result = await run(
        ['update', bead_id, '--claim', '--actor', actor, '--json'],
        opts,
        current
      ).catch(() => null);
      // A lost reply can follow a committed write. Never repeat the claim here.
      const claimed = await adapter.readIssue(bead_id).catch(() => null);
      if (!current()) {
        return { claimed: false, reason: 'claim_cancelled' };
      }
      if (!claimed || claimed.id !== bead_id) {
        return { claimed: false, reason: 'claim_readback_failed' };
      }
      if (claimed.assignee && claimed.assignee !== actor) {
        return { claimed: false, reason: 'owner_mismatch' };
      }
      if (claimed.status === 'in_progress' && claimed.assignee === actor) {
        return { claimed: true };
      }
      return {
        claimed: false,
        reason:
          result?.code === 0 ? 'claim_readback_failed' : 'claim_write_failed'
      };
    },
    /**
     * Give one claim back and say what bd shows afterwards. The write runs at
     * most once here; its own answer decides nothing, because a lost or failed
     * reply can follow a committed write.
     *
     * @param {string} bead_id
     * @param {string} actor
     * @param {()=>boolean} [current]
     * @returns {Promise<'released'|'not_held'|'unknown'>} `not_held` when this
     * actor holds no claim, `unknown` when bd could not be read, the claim
     * still stands, or the caller stopped being the owner at any point.
     */
    async releaseWorkerClaim(bead_id, actor, current = () => true) {
      const readHeld = async () => {
        const issue = await adapter.readIssue(bead_id).catch(() => null);
        return issue?.id === bead_id
          ? issue.status === 'in_progress' && issue.assignee === actor
          : null;
      };
      const held = await readHeld();
      if (held === null || !actor || !current()) {
        return 'unknown';
      }
      if (!held) {
        return 'not_held';
      }
      await run(
        [
          'update',
          bead_id,
          // The CLI rechecks the same actor's claim before applying fields.
          // A different assignee or a terminal status stops the update.
          '--claim',
          '--assignee',
          '',
          '--status',
          'open',
          '--actor',
          actor,
          '--json'
        ],
        opts,
        current
      ).catch(() => null);
      return (await readHeld()) === false && current() ? 'released' : 'unknown';
    },
    /**
     * A non-zero bd exit MUST surface as a throw — callers (workflow_mode
     * stamp/revert) are fail-closed and a swallowed failure would let a stray
     * fast_track survive as if reverted (implementation review 2026-07-22).
     *
     * @param {string} bead_id
     * @param {string} key
     * @param {string} value
     */
    async setMetadata(bead_id, key, value) {
      const r = await run(
        ['update', bead_id, '--set-metadata', `${key}=${value}`],
        opts
      );
      if (r.code !== 0) {
        throw new Error(
          `bd set-metadata ${key} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
    },

    /**
     * Append one COMMENT to a bead (UI-hk74 §6). Comments are bd's append-only
     * log; `notes` is a single field of user prose, so an automation trace
     * belongs here and not there. `bd comment <id> <text>` takes the text as an
     * argument, the same idiom `--append-notes` already uses — no stdin plumbing
     * and no new dependency.
     *
     * @param {string} bead_id
     * @param {string} text
     */
    async comment(bead_id, text) {
      const r = await run(['comment', bead_id, text], opts);
      if (r.code !== 0) {
        throw new Error(
          `bd comment ${bead_id} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
    },

    /**
     * @param {string} bead_id
     * @param {string} key
     */
    async unsetMetadata(bead_id, key) {
      const r = await run(['update', bead_id, '--unset-metadata', key], opts);
      if (r.code !== 0) {
        throw new Error(
          `bd unset-metadata ${key} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
    },

    /**
     * Read one metadata key, FAIL-CLOSED (implementation review 2026-07-26).
     *
     * `null` means exactly one thing: the query succeeded and the key is absent.
     * A failed `bd show` (non-zero exit) or a payload that is not a readable
     * issue object THROWS. The distinction is load-bearing for every caller that
     * uses this as a confirming readback — [폐기]'s `pr_url` removal readback
     * passed while bd was DOWN when a failure could return `null`, which is the
     * same shape as "the key really is gone".
     *
     * @param {string} bead_id
     * @param {string} key
     * @returns {Promise<string|null>}
     */
    async readMetadata(bead_id, key) {
      const r = await runJson('show', ['show', bead_id, '--json'], {
        ...(opts || {}),
        expected_id: bead_id
      });
      if (!r || r.ok !== true) {
        throw new Error(
          `bd show ${bead_id} failed (${r && r.error ? r.error.code : 'no result'})`
        );
      }
      const issue = r.data;
      if (!issue || typeof issue !== 'object') {
        throw new Error(`bd show ${bead_id} returned an unreadable payload`);
      }
      announceReadback(issue);
      const md = issue.metadata;
      const v =
        md && typeof md === 'object'
          ? /** @type {Record<string, unknown>} */ (md)[key]
          : undefined;
      return v == null ? null : String(v);
    },

    /**
     * A non-zero bd exit throws, mirroring {@link setMetadata}: the PR
     * observation verdict treats a failed back-fill as a fail-closed refusal,
     * which only works if the failure surfaces.
     *
     * @param {string} bead_id
     * @param {string} status
     */
    async setStatus(bead_id, status) {
      const r = await run(['update', bead_id, '--status', status], opts);
      if (r.code !== 0) {
        throw new Error(
          `bd update --status ${status} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
    },

    /**
     * Read the issue status, FAIL-CLOSED on the same rule as
     * {@link readMetadata}: `null` means the query succeeded and the issue
     * carries no status, while a failed `bd show` or an unreadable payload
     * THROWS. Every caller uses this as a confirming readback or as a claim
     * probe, and a bd outage collapsed to `null` is indistinguishable from
     * "the status really is not what we are looking for".
     *
     * @param {string} bead_id
     * @returns {Promise<string|null>}
     */
    async readStatus(bead_id) {
      const r = await runJson('show', ['show', bead_id, '--json'], {
        ...(opts || {}),
        expected_id: bead_id
      });
      if (!r || r.ok !== true) {
        throw new Error(
          `bd show ${bead_id} failed (${r && r.error ? r.error.code : 'no result'})`
        );
      }
      const issue = r.data;
      if (!issue || typeof issue !== 'object') {
        throw new Error(`bd show ${bead_id} returned an unreadable payload`);
      }
      announceReadback(issue);
      const status = issue.status;
      return typeof status === 'string' ? status : null;
    },

    /**
     * The whole issue object, FAIL-CLOSED on the same rule as
     * {@link readStatus}: a failed `bd show` or an unreadable payload THROWS.
     * The REVISE-parking observation needs `status` AND `metadata` AND `notes`
     * from ONE query — reading them through three separate calls would spawn
     * three `bd` processes per candidate and could observe three different
     * moments of a bead the disposition click is about to mutate.
     *
     * @param {string} bead_id
     * @returns {Promise<Record<string, any>>}
     */
    async readIssue(bead_id) {
      const r = await runJson('show', ['show', bead_id, '--json'], {
        ...(opts || {}),
        expected_id: bead_id
      });
      if (!r || r.ok !== true) {
        throw new Error(
          `bd show ${bead_id} failed (${r && r.error ? r.error.code : 'no result'})`
        );
      }
      const issue = r.data;
      if (!issue || typeof issue !== 'object') {
        throw new Error(`bd show ${bead_id} returned an unreadable payload`);
      }
      announceReadback(issue);
      return /** @type {Record<string, any>} */ (issue);
    },

    /**
     * Exact-id lookup whose successful empty array means genuinely absent.
     * Unlike `bd show`, this can distinguish absence from an operational
     * failure without parsing stderr, which is required for idempotent repair
     * Bead creation.
     *
     * @param {string} bead_id
     * @returns {Promise<Record<string, any>|null>}
     */
    async findIssue(bead_id) {
      const r = await runJson(
        'list',
        ['list', '--json', '--all', '--limit', '0', '--id', bead_id],
        opts
      );
      if (!r || r.ok !== true) {
        throw new Error(
          `bd list --id ${bead_id} failed (${r && r.error ? r.error.code : 'no result'})`
        );
      }
      const rows = r.data;
      if (rows.length === 0) {
        return null;
      }
      if (rows.length !== 1 || rows[0].id !== bead_id) {
        throw new Error(
          `bd list --id ${bead_id} returned an ambiguous payload`
        );
      }
      return /** @type {Record<string, any>} */ (rows[0]);
    },

    /**
     * Permanently delete only caller-validated exact issue IDs. The Worker
     * never cascades phase children because an unexpected descendant is a
     * fail-closed ownership conflict, not disposable residue.
     *
     * @param {string[]} bead_ids
     */
    async deleteIssues(bead_ids) {
      if (!Array.isArray(bead_ids) || bead_ids.length === 0) {
        throw new Error('bd delete requires non-empty issue IDs');
      }
      if (
        bead_ids.some(
          (bead_id) =>
            typeof bead_id !== 'string' ||
            bead_id.length === 0 ||
            bead_id.startsWith('-') ||
            /\s/.test(bead_id)
        )
      ) {
        throw new Error('bd delete requires explicit issue IDs');
      }
      if (new Set(bead_ids).size !== bead_ids.length) {
        throw new Error('bd delete rejects duplicate issue IDs');
      }
      const r = await run(['delete', ...bead_ids, '--force'], opts);
      if (r.code !== 0) {
        throw new Error(
          `bd delete ${bead_ids.join(' ')} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
    },

    /**
     * Create one preallocated repair issue. The caller always follows this
     * with {@link findIssue}; a collision therefore becomes an adoptable
     * readback instead of a second identity.
     *
     * @param {{ id: string, title: string, description: string, type: string, priority: number, dependency?: string }} input
     */
    async createIssue(input) {
      const args = [
        'create',
        '--id',
        input.id,
        '--title',
        input.title,
        '--description',
        input.description,
        '--type',
        input.type,
        '--priority',
        String(input.priority)
      ];
      if (typeof input.dependency === 'string' && input.dependency.length > 0) {
        args.push('--deps', input.dependency);
      }
      args.push('--json');
      const r = await run(args, opts);
      if (r.code !== 0) {
        throw new Error(
          `bd create ${input.id} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
    },

    /**
     * Create ONE issue whose id bd allocates, returning that id.
     *
     * `--parent` is deliberately not reachable from here: the issue this
     * creates is a TOP-LEVEL bead, and a wrapper able to pass `--parent` would
     * let a caller rebuild a parent-child relation the caller has no business
     * making.
     *
     * Identity metadata is written AT CREATE (`--metadata` JSON), not by a
     * following update: a retry lookup finds an already-created issue by that
     * metadata, so an issue created without it would be invisible to the next
     * attempt, which would then create a SECOND one.
     *
     * @param {{ title: string, description?: string, type: string, priority: number, metadata?: Record<string, string> }} input
     * @returns {Promise<string>} The id bd allocated.
     */
    async createTopLevelIssue(input) {
      /** @type {string[]} */
      const args = [
        'create',
        '--title',
        input.title,
        '--description',
        typeof input.description === 'string' ? input.description : '',
        '--type',
        input.type,
        '--priority',
        String(input.priority)
      ];
      if (input.metadata && Object.keys(input.metadata).length > 0) {
        args.push('--metadata', JSON.stringify(input.metadata));
      }
      args.push('--json');
      const r = await run(args, opts);
      if (r.code !== 0) {
        throw new Error(
          `bd create ${input.title} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
      const created_id = createdIdOf(r.stdout);
      if (created_id === null) {
        throw new Error('bd create returned an unreadable payload');
      }
      return created_id;
    },

    /**
     * One dependency edge, `<from_id>` depending on `<to_id>`. A non-zero exit
     * throws like every other mutator: a caller that verifies its edges before
     * moving on would otherwise proceed over an edge that never landed.
     *
     * @param {string} from_id
     * @param {string} to_id
     * @param {string} type
     */
    async addDep(from_id, to_id, type) {
      const r = await run(['dep', 'add', from_id, to_id, '--type', type], opts);
      if (r.code !== 0) {
        throw new Error(
          `bd dep add ${from_id} ${to_id} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
    },

    /**
     * Close one issue with a reason even while a prerequisite is open. It can
     * also close a parent, and it confirms nothing by itself; see
     * {@link closeAfterLanding}.
     *
     * @param {string} bead_id
     * @param {string} reason
     */
    async closeForced(bead_id, reason) {
      const r = await run(
        ['close', bead_id, '--force', '--reason', reason],
        opts
      );
      if (r.code !== 0) {
        throw new Error(
          `bd close ${bead_id} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
    },

    /**
     * Close one issue WITH its contract reason, then confirm it.
     *
     * A reasoned close is a different act from {@link setStatus}: the reason is
     * the durable record of WHY a bead is being closed without having been
     * executed, and a caller must not be able to produce a reasonless close for
     * it. The readback is
     * the same rule the parent close follows — a close nobody confirmed is not
     * a close.
     *
     * @param {string} bead_id
     * @param {string} reason
     */
    async closeWithReason(bead_id, reason) {
      const r = await run(['close', bead_id, '--reason', reason], opts);
      if (r.code !== 0) {
        throw new Error(
          `bd reasoned close ${bead_id} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
      const status = await adapter.readStatus(bead_id);
      if (status !== 'closed') {
        throw new Error(
          `bd reasoned close ${bead_id} readback returned ${status ?? 'no status'}`
        );
      }
    },

    /**
     * Every issue carrying one exact metadata key=value, WHOLE rows.
     *
     * A lookup needs the candidate's own `metadata` to verify its identity, so
     * this returns bd's rows untouched instead of the `{id, status}` projection
     * {@link listChildren} builds.
     *
     * Fail-closed like the other listings: a failed query THROWS rather than
     * reading as "no such issue exists", which is the one answer that would make
     * a caller create a duplicate.
     *
     * @param {string} key
     * @param {string} value
     * @returns {Promise<Record<string, any>[]>}
     */
    async listByMetadataField(key, value) {
      const r = await runJson(
        'list',
        [
          'list',
          '--json',
          '--all',
          '--limit',
          '0',
          '--metadata-field',
          `${key}=${value}`
        ],
        opts
      );
      if (!r || r.ok !== true) {
        throw new Error(
          `bd list --metadata-field ${key}=${value} failed (${
            r && r.error ? r.error.code : 'no result'
          })`
        );
      }
      return /** @type {Record<string, any>[]} */ (r.data);
    },

    /**
     * The dependency rows of ONE issue, as bd prints them.
     *
     * Asked for a single id, `bd dep list` answers with the TARGET issues, each
     * carrying a `dependency_type` (see `server/list-adapters.js`); the batch
     * shape is bare `{issue_id, depends_on_id, type}` edges. Both survive here
     * untouched because interpreting them is the caller's job.
     *
     * Fail-closed: an unreadable dependency list must stop the caller, not read
     * as "the edges are missing".
     *
     * @param {string} bead_id
     * @returns {Promise<Record<string, any>[]>}
     */
    async listDeps(bead_id) {
      const r = await runJson('dep', ['dep', 'list', bead_id, '--json'], opts);
      if (!r || r.ok !== true) {
        throw new Error(
          `bd dep list ${bead_id} failed (${
            r && r.error ? r.error.code : 'no result'
          })`
        );
      }
      return /** @type {Record<string, any>[]} */ (r.data);
    },

    /**
     * ONE `bd update` carrying every field of a single logical transition
     * (metadata set/unset + status + notes lineage). The REVISE disposition
     * contract (dotfiles `docs/contracts/workflow.md`) requires the receipt
     * refresh, the notes lineage and the `awaiting_user` clear to land in the
     * SAME write: a split write can leave a bead unparked with a stale
     * receipt, which the admission gate would then admit as if the disposition
     * had never happened. `status` stays available for other transitions.
     *
     * A non-zero exit throws, like every other mutator here.
     *
     * @param {string} bead_id
     * @param {{ set?: Record<string, string>, unset?: string[], status?: string, append_notes?: string }} input
     */
    async updateFields(bead_id, input) {
      /** @type {string[]} */
      const args = ['update', bead_id];
      for (const [key, value] of Object.entries(input.set || {})) {
        args.push('--set-metadata', `${key}=${value}`);
      }
      for (const key of input.unset || []) {
        args.push('--unset-metadata', key);
      }
      if (typeof input.status === 'string' && input.status.length > 0) {
        args.push('--status', input.status);
      }
      if (
        typeof input.append_notes === 'string' &&
        input.append_notes.length > 0
      ) {
        args.push('--append-notes', input.append_notes);
      }
      if (args.length === 2) {
        return;
      }
      const r = await run(args, opts);
      if (r.code !== 0) {
        throw new Error(
          `bd update ${bead_id} failed (${r.code}): ${(r.stderr || '').trim()}`
        );
      }
    },

    /**
     * Pin the checker receipt and route in the same bd update.
     *
     * @param {string} bead_id
     * @param {string} receipt
     */
    async pinQuickFix(bead_id, receipt) {
      const result = await run(
        [
          'update',
          bead_id,
          '--set-metadata',
          'route=quick_fix',
          '--set-metadata',
          `quick_fix_review=${receipt}`,
          '--json'
        ],
        opts
      );
      if (result.code !== 0) {
        throw new Error(
          `bd quick_fix pin ${bead_id} failed (${result.code}): ${(result.stderr || '').trim()}`
        );
      }
    },

    /**
     * Direct children of a bead, for the discard coordinator's child handling.
     *
     * TWO relations are queried and unioned, because they are genuinely
     * different things and either one alone under-reports:
     *   - `--parent <id>` — the canonical `parent-child` DEPENDENCY that
     *     `bd create --parent` records (AGENTS.md's documented relation),
     *   - `--metadata-field parent=<id>` — the phase-child metadata convention
     *     written separately by the workflow skill.
     * A child carrying only one of them is still a child, and a caller that
     * missed it would act over an open leaf.
     *
     * `--all` is required: the caller must SEE already-closed children so it can
     * skip them, and the default listing hides closed issues. A non-zero bd exit
     * THROWS, mirroring the other mutators — an unreadable child list must stop
     * the caller rather than read as "this bead has no children".
     *
     * A MALFORMED payload on a zero exit throws for the same reason
     * (implementation review 2026-07-26): skipping a selector whose rows are not
     * an array silently reduced the listing to nothing. The exit code and the
     * payload shape are BOTH checked; an empty array is the only thing that may
     * mean "no children".
     *
     * @param {string} bead_id
     * @returns {Promise<{ id: string, status: string }[]>}
     */
    async listChildren(bead_id) {
      /** @type {Map<string, { id: string, status: string }>} */
      const merged = new Map();
      /** @type {string[][]} */
      const selectors = [
        ['--parent', bead_id],
        ['--metadata-field', `parent=${bead_id}`]
      ];
      for (const flags of selectors) {
        const r = await runJson(
          'list',
          ['list', '--json', '--all', '--limit', '0', ...flags],
          opts
        );
        if (!r || r.ok !== true) {
          throw new Error(
            `bd list ${flags.join(' ')} failed (${
              r && r.error ? r.error.code : 'no result'
            })`
          );
        }
        const rows = r.data;
        for (const raw of rows) {
          if (!raw || typeof raw !== 'object') {
            continue;
          }
          const row = /** @type {Record<string, unknown>} */ (raw);
          if (
            typeof row.id !== 'string' ||
            row.id.length === 0 ||
            row.id === bead_id
          ) {
            continue;
          }
          if (!merged.has(row.id)) {
            merged.set(row.id, {
              id: row.id,
              status: typeof row.status === 'string' ? row.status : ''
            });
          }
        }
      }
      return [...merged.values()];
    },

    /**
     * ONE whole-list scan serving both consumers of it:
     *   - `pr_rows` — every bead a normal session already delivered a PR for:
     *     `resolved` with a `metadata.pr_url` (UI-7agi §1). The source of the
     *     external PR registry.
     *   - `deferred_pr_rows` — the same row shape for every `deferred` bead
     *     still carrying a `metadata.pr_url` (UI-0d9i §3.4). Not registry
     *     material: only the foreign-target table reads them, so a deferred
     *     pinned foreign PR stays observed while it is hidden from the lane.
     *   - `closed_pr_rows` — the same row shape for every `closed` bead
     *     still carrying a `metadata.pr_url` (UI-26du). Only the foreign
     *     target of a closed bead's leftover `pr_wait` row is read from it.
     *   - `delivery_rows` — what a session outside the Worker may have
     *     delivered, judged by `direct-session-notices.js` (UI-r7q6).
     *   - `statuses` — every row's `id → status`, unfiltered. The queue sweep
     *     (UI-m6bg) needs an authoritative status per queued bead, and riding
     *     the response this call already makes is what satisfies its "no extra
     *     `bd` process per bead" requirement; a per-bead `bd show` would spawn
     *     one process for each waiting row on every poller pass.
     *
     * `--limit 0` is REQUIRED: bd's default listing stops at 50 rows, and a
     * silently truncated scan would make an external PR invisible in the lane
     * for no reason a reader could see. `--all` is required for the same class
     * of reason — the filter is done here, not by bd's default status view, and
     * the sweep's `closed` rows are exactly what the default view hides.
     *
     * Fail-closed like {@link listChildren}: a non-zero exit or a non-array
     * payload THROWS rather than reading as "no external PRs", which would
     * silently empty the lane every time bd is unavailable. The sweep depends on
     * the same throw — an unread status must move nothing.
     *
     * @returns {Promise<{ pr_rows: ExternalPrScanRow[], deferred_pr_rows?: ExternalPrScanRow[], closed_pr_rows?: ExternalPrScanRow[], delivery_rows?: DeliveryScanRow[], statuses: Record<string, string>, generation?: number, fresh?: boolean }>}
     */
    async scanBeads() {
      if (requestSnapshot) {
        const snapshot_result = await requestSnapshot(
          cwd || '',
          'worker-external'
        );
        if (!snapshot_result || !snapshot_result.ok || snapshot_result.stale) {
          throw new Error('workspace snapshot is unavailable');
        }
        const snapshot = snapshot_result.snapshot;
        if (!snapshot || !Array.isArray(snapshot.all)) {
          throw new Error('workspace snapshot returned a non-array payload');
        }
        return {
          ...scanRows(snapshot.all),
          generation:
            typeof snapshot.generation === 'number' ? snapshot.generation : 0,
          fresh: snapshot_result.fresh !== false
        };
      }
      const r = await runJson(
        'list',
        ['list', '--json', '--all', '--limit', '0'],
        opts
      );
      if (!r || r.ok !== true) {
        throw new Error(
          `bd list --all failed (${r && r.error ? r.error.code : 'no result'})`
        );
      }
      return scanRows(r.data);
    }
  };
  return adapter;
}

/**
 * The id `bd create --json` reports, or `null` when the payload cannot be read.
 *
 * bd has printed the created issue as a bare object and as a single-item array
 * across builds, and older wrappers nested it under `issue`; all three are
 * accepted because the id is the only field this reads. Anything else returns
 * `null` so the caller can fail closed rather than carry an invented id.
 *
 * @param {unknown} stdout
 * @returns {string|null}
 */
export function createdIdOf(stdout) {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) {
    return null;
  }
  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return null;
  }
  const candidate = Array.isArray(payload) ? payload[0] : payload;
  if (!candidate || typeof candidate !== 'object') {
    return null;
  }
  const record = /** @type {Record<string, unknown>} */ (candidate);
  const nested =
    record.issue && typeof record.issue === 'object'
      ? /** @type {Record<string, unknown>} */ (record.issue)
      : null;
  const id = typeof record.id === 'string' ? record.id : nested?.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * Project external PR rows and the closed-sweep status map from one successful
 * whole-workspace generation.
 *
 * @param {unknown[]} rows
 * @returns {{ pr_rows: ExternalPrScanRow[], deferred_pr_rows: ExternalPrScanRow[], closed_pr_rows: ExternalPrScanRow[], delivery_rows: DeliveryScanRow[], statuses: Record<string, string> }}
 */
function scanRows(rows) {
  /** @type {ExternalPrScanRow[]} */
  const pr_rows = [];
  /** @type {ExternalPrScanRow[]} */
  const deferred_pr_rows = [];
  /** @type {ExternalPrScanRow[]} */
  const closed_pr_rows = [];
  /** @type {DeliveryScanRow[]} */
  const delivery_rows = [];
  /** @type {Map<string, DeliveryScanRow['followups']>} */
  const followups = new Map();
  /** @type {Record<string, string>} */
  const statuses = {};
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const row = /** @type {Record<string, unknown>} */ (raw);
    if (typeof row.id !== 'string' || row.id.length === 0) {
      continue;
    }
    if (typeof row.status === 'string' && row.status.length > 0) {
      statuses[row.id] = row.status;
    }
    const title = typeof row.title === 'string' ? row.title : null;
    const { worker_created_from: source } = stringFieldsOf(row.metadata, [
      'worker_created_from'
    ]);
    if (source) {
      const created = followups.get(source) ?? [];
      created.push({ id: row.id, title });
      followups.set(source, created);
    }
    if (
      row.status !== 'resolved' &&
      row.status !== 'deferred' &&
      row.status !== 'closed'
    ) {
      continue;
    }
    const md = row.metadata;
    const pr_url =
      md && typeof md === 'object'
        ? /** @type {Record<string, unknown>} */ (md).pr_url
        : undefined;
    const has_pr = typeof pr_url === 'string' && pr_url.length > 0;
    if (has_pr || row.status === 'closed') {
      delivery_rows.push({
        bead_id: row.id,
        status: row.status,
        title,
        close_reason:
          typeof row.close_reason === 'string' ? row.close_reason : null,
        created_at: epochOf(row.created_at),
        closed_at: epochOf(row.closed_at),
        metadata: stringFieldsOf(md, DELIVERY_METADATA_KEYS),
        followups: []
      });
    }
    if (!has_pr) {
      continue;
    }
    (row.status === 'resolved'
      ? pr_rows
      : row.status === 'deferred'
        ? deferred_pr_rows
        : closed_pr_rows
    ).push({
      bead_id: row.id,
      pr_url,
      metadata: receiptMetadataOf(md)
    });
  }
  for (const row of delivery_rows) {
    row.followups = followups.get(row.bead_id) ?? [];
  }
  return { pr_rows, deferred_pr_rows, closed_pr_rows, delivery_rows, statuses };
}

/**
 * A bead's timestamp as epoch ms. The shared snapshot already carries numbers;
 * `bd list` prints dates.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function epochOf(value) {
  const at = typeof value === 'string' ? Date.parse(value) : value;
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * The receipt-relevant slice of one bead's metadata (UI-17mj §2.2), plus the
 * three foreign pins every PR observation re-derives its target from (UI-k467
 * §3.1) — riding the one scan instead of a `bd show` per row.
 *
 * Absent keys are omitted, not nulled: the scan's cache key already encodes
 * absence, and `checkReceipts` reads "the key is missing" off the absence of
 * the property.
 *
 * @param {unknown} metadata
 * @returns {Record<string, string>}
 */
function receiptMetadataOf(metadata) {
  return stringFieldsOf(metadata, [
    ...RECEIPT_METADATA_KEYS,
    ...FOREIGN_PIN_KEYS
  ]);
}

/**
 * @param {unknown} metadata
 * @param {readonly string[]} keys
 * @returns {Record<string, string>} The keys that hold a string.
 */
function stringFieldsOf(metadata, keys) {
  /** @type {Record<string, string>} */
  const projected = {};
  if (!metadata || typeof metadata !== 'object') {
    return projected;
  }
  const source = /** @type {Record<string, unknown>} */ (metadata);
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string') {
      projected[key] = value;
    }
  }
  return projected;
}
