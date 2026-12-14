/**
 * The jev pair question and the server constants of the placement judgment
 * (UI-izba §4.2–§4.4).
 *
 * The question definition is beads-ui's own (ADR dotfiles-hkski: a consumer
 * that calls jev directly keeps its question on its side). The model and
 * endpoint belong to dotfiles `shell.lib.decision`'s jev provider; the time
 * limit belongs to the workflow judge's `judge-questions.yaml` policy. They
 * are held here as a code registry rather than read from dotfiles at runtime
 * (ADR UI-u6ud-2); the cross-runtime test compares them with those owners.
 */
import crypto from 'node:crypto';

/** @type {string} The decision adapter's jev model. */
export const JEV_MODEL = 'jev-1.13.0';

/** @type {string} The decision adapter's jev endpoint. */
export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

/** @type {number} The workflow judge's time limit (`timeout_s` 5) in ms. */
export const JEV_TIMEOUT_MS = 5_000;

/**
 * The provider WAF rejects a client without its own agent string, so the call
 * names itself like the two dotfiles precedents do.
 *
 * @type {string}
 */
export const JEV_USER_AGENT =
  'beads-ui-placement/1 (+https://github.com/nakkulla/beads-ui)';

/**
 * The order question a placement request carries. Literal-typed so each of
 * the two questions keeps its own criteria type.
 *
 * @type {'placement_pair'}
 */
export const PLACEMENT_QUESTION = 'placement_pair';

/**
 * The preference question the same request carries (UI-unf5 §3.2): which
 * landing first makes the other easier, when no order is required.
 *
 * @type {'placement_prefer'}
 */
export const PLACEMENT_PREFER_QUESTION = 'placement_prefer';

/**
 * The five choices, with A the smaller id of the pair and B the larger one.
 *
 * @type {readonly ['independent', 'a_first', 'b_first', 'conflict', 'merge_only']}
 */
export const PLACEMENT_CHOICES = Object.freeze(
  /** @type {const} */ ([
    'independent',
    'a_first',
    'b_first',
    'conflict',
    'merge_only'
  ])
);

/**
 * The three preference choices, in the same A/B orientation.
 *
 * @type {readonly ['a_better_first', 'b_better_first', 'no_preference']}
 */
export const PLACEMENT_PREFER_CHOICES = Object.freeze(
  /** @type {const} */ (['a_better_first', 'b_better_first', 'no_preference'])
);

/**
 * The two questions as the request carries them (`questions` member shape of
 * the workflow judge: `type`, `instructions`, `criteria`). Both answers apply to same-file pairs too.
 */
export const PLACEMENT_QUESTIONS = Object.freeze({
  [PLACEMENT_QUESTION]: Object.freeze({
    type: 'choice',
    instructions:
      'Issues A and B (A has the smaller id) will be implemented and merged by separate workers. Use the provided descriptions, specifications and any declared overlap paths. You cannot see the actual edits. A matching folder or file name or a reference to the other issue alone does not establish a dependency or semantic conflict. Which relationship is required by their work?',
    criteria: Object.freeze({
      independent:
        'Each implementation can proceed without the other and their changes are compatible, even if both touch the same file.',
      a_first:
        'B requires a result that A must deliver first, such as a new or changed helper, schema, configuration or contract.',
      b_first:
        'A requires a result that B must deliver first, such as a new or changed helper, schema, configuration or contract.',
      conflict:
        "Neither requires the other's output, but the two would make incompatible changes to the same behavior, state, contract or deployment surface.",
      merge_only:
        'The implementations are independent but combining the edits may need manual work, for example separate functions or list entries in the same file.'
    })
  }),
  [PLACEMENT_PREFER_QUESTION]: Object.freeze({
    type: 'choice',
    instructions:
      'Issues A and B (A has the smaller id) will be implemented by separate workers and merged separately. The state may begin with a line naming the paths their declared scopes overlap on; that line is material about where the two may touch. A folder on that line only says both work somewhere under it, which by itself does not mean they change the same file. Assume neither has to land before the other. If one lands first, which order makes the other easier, smaller or less likely to be redone?',
    criteria: Object.freeze({
      a_better_first:
        'B is likely to reuse, extend or be simplified by what A adds or changes (a helper, a component, a schema, a contract, configuration, or a fix B leans on), or B would need changes if A landed after it.',
      b_better_first:
        'A is likely to reuse, extend or be simplified by what B adds or changes (a helper, a component, a schema, a contract, configuration, or a fix A leans on), or A would need changes if B landed after it.',
      no_preference:
        'Neither makes the other easier or safer, so the order does not materially matter.'
    })
  })
});

/**
 * The question version a cached answer is keyed by: a digest of the question
 * definition itself, so any wording change re-asks every pair without a
 * hand-maintained counter.
 *
 * @type {string}
 */
export const PLACEMENT_QUESTION_VERSION = crypto
  .createHash('sha256')
  .update(JSON.stringify(PLACEMENT_QUESTIONS))
  .digest('hex')
  .slice(0, 12);

// The confidence thresholds live in the import-free `wire.js`, because the
// browser's placement computation reads the 참고 threshold and this module's
// `node:crypto` import cannot enter the bundle.
export {
  ADOPT_CONFIDENCE,
  OVERLAP_INDEPENDENT_CONFIDENCE,
  PREFER_CONFIDENCE,
  REFERENCE_CONFIDENCE
} from './wire.js';

/** @type {number} Per-issue material cap in characters. */
export const ISSUE_MATERIAL_CAP = 12_000;

/** @type {number} Whole-state cap in characters. */
export const STATE_CAP = 24_000;

/** @type {number} Debounce of a workspace's changes before one computation. */
export const BATCH_DELAY_MS = 3_000;

/** @type {number} Server-wide concurrent jev calls. */
export const CONCURRENCY = 2;

/** @type {number} A failed pair is not asked again within this window. */
export const FAILURE_BACKOFF_MS = 10 * 60_000;

/** @type {number} A missing key is looked up again only after this window. */
export const KEY_RECHECK_MS = 10 * 60_000;

/** @type {number} A cached answer unused for this long is pruned. */
export const CACHE_UNUSED_TTL_MS = 30 * 24 * 60 * 60_000;

export const FOUNDATION_QUESTION = Object.freeze({
  foundation: {
    type: 'choice',
    instructions:
      'Does this issue introduce or change a reusable foundation for multiple tasks? Judge the work it delivers from its title, description and implementation material.',
    criteria: {
      provides_foundation:
        'Introduces or changes a shared schema, interface, service or infrastructure that several tasks can build on.',
      no_foundation:
        'Uses existing shared infrastructure for a feature, or does not establish that multiple tasks can use its deliverable.'
    }
  }
});
export const FOUNDATION_QUESTION_VERSION = crypto
  .createHash('sha256')
  .update(JSON.stringify(FOUNDATION_QUESTION))
  .digest('hex')
  .slice(0, 12);
