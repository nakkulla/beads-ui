/**
 * Shared exec-setting enums — the SINGLE source of truth for the 15 worker
 * exec-preference keys (orchestration_model / orchestration_effort /
 * orchestration_speed, the three
 * `*_review_model` / `*_review_effort` / `*_review_speed` step triples, and
 * the linked impl_runtime / impl_model / impl_effort target).
 *
 * Consumed by:
 *   - queue-store.js: the three orchestration values' validation and normalize
 *     (`setOrchestrationDefaults`).
 *   - policy.js: dispatch resolution (`resolveExecSettings`).
 *   - ws/mutation-handlers.js: the per-bead detail-panel edit surface, which
 *     synthesizes the extra `workflow_mode` key on top of these 15.
 *
 * `workflow_mode` is intentionally NOT part of this table: it is a SESSION key,
 * so its vocabulary lives in {@link sessionDefaultEnums} beside the other
 * session keys rather than in the worker launcher's table.
 *
 * The runner axis is retired (worker-phase1 §4): the runner is DERIVED from the
 * resolved model through the catalog's globally-unique model names, so there is
 * no `worker_runner` key to validate.
 *
 * `review_model` is RETIRED (2026-08-09, dotfiles-mqcj): the single review key
 * split into per-step `spec_/impl_/plan_` model+effort pairs. There is no dual
 * read and no fallback — a key with no entry in this table is simply unknown, so
 * a persisted `review_model` drops on load and a mutation naming it is rejected.
 *
 * The table is a FUNCTION rather than a constant because four of its entries are
 * catalog-derived, and the catalog is a config-time input: evaluating it at
 * module load would freeze `[runner]` overrides read before the config exists.
 *
 * @import { ResolvedCatalog } from './runner-catalog.js'
 */
import {
  AGY_EFFORTS,
  AGY_FAMILIES,
  agyFamilyEffort
} from './agy-model-list.js';
import { assignmentInstallation } from './assignment-contract.js';
import {
  loadExecutionDefaults,
  reviewAutoSupport
} from './execution-defaults.js';
import {
  catalogEfforts,
  catalogOrchestrationEfforts,
  catalogSpeedTiers,
  modelEfforts,
  modelOrchestrationEfforts,
  modelRunner,
  modelSpeedTiers
} from './runner-catalog.js';
import { runtimeCatalog } from './runner/index.js';

/**
 * `spec_review_model` / `impl_review_model` options. Consumed by the workflow
 * skill inside the session, not by the worker launcher — which is why `codex`
 * and the non-model verbs `self` / `skip` all belong here.
 *
 * @type {ReadonlyArray<string>}
 */
export const REVIEW_STEP_MODELS = [
  'codex',
  'astra',
  'opus',
  'fable',
  'neon',
  'self',
  'skip'
];

/**
 * Options for the legacy unprefixed `plan_review_model` key. Runtime-specific
 * session review keys use REVIEW_STEP_MODELS, including `self`.
 *
 * @type {ReadonlyArray<string>}
 */
export const PLAN_REVIEW_MODELS = REVIEW_STEP_MODELS.filter(
  (model) => model !== 'self'
);

/**
 * Durable records keep automatic requests even when installation checks fail.
 *
 * @type {ReadonlyArray<string>}
 */
export const STORED_REVIEW_STEP_MODELS = [...REVIEW_STEP_MODELS, 'auto'];

/** @type {ReadonlyArray<string>} */
export const STORED_PLAN_REVIEW_MODELS = PLAN_REVIEW_MODELS;

/**
 * Effort vocabulary for all three review steps. Fixed by the contract rather
 * than catalog-derived: the review legs are dispatched by the session, so their
 * effort is the workflow's own four-level scale, not a CLI flag.
 *
 * @type {ReadonlyArray<string>}
 */
export const REVIEW_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

export const STORED_REVIEW_EFFORTS = [...REVIEW_EFFORTS, 'auto'];

/** @param {Record<string,any>|undefined} before
 * @param {readonly string[]} keys */
export function unsupportedReviewReplacement(before, keys) {
  return keys.some(
    (key) =>
      before?.[key] === 'auto' &&
      ((key.endsWith('_review_model') && !reviewAutoSupport().model) ||
        (key.endsWith('_review_effort') && !reviewAutoSupport().effort))
  );
}

/** Speed vocabulary shared by all three review steps. */
export const REVIEW_SPEEDS = ['default', 'fast'];

/**
 * Implementation runtime choices from the workflow contract. `auto` is the
 * selector state "the controller picks a provider per delegated unit at run
 * time" — beads-ui never derives a provider from it (dotfiles-nv53).
 *
 * @type {ReadonlyArray<string>}
 */
export const IMPL_RUNTIMES = ['auto', 'claude', 'codex', 'agy'];

/**
 * Implementation runtimes a durable layer may carry. Equal to
 * {@link IMPL_RUNTIMES} since `agy` became writable (UI-ufgo).
 *
 * @type {ReadonlyArray<string>}
 */
export const STORED_IMPL_RUNTIMES = IMPL_RUNTIMES;

/**
 * Compatible legacy quick fix runtimes before the assignment v1 handshake.
 *
 * @type {ReadonlyArray<string>}
 */
export const QUICK_FIX_IMPL_RUNTIMES = ['claude', 'codex', 'agy'];

/**
 * `impl_dispatch` — whether the controller delegates the implementation leg or
 * implements it itself. Consumed by the workflow selector, never by the worker
 * launcher (dotfiles `workflow.yaml metadata.parent_keys`).
 *
 * @type {ReadonlyArray<string>}
 */
export const IMPL_DISPATCHES = ['delegated', 'main'];

/**
 * `impl_speed` vocabulary. Fixed by contract rather than catalog-derived: it is
 * a selector-level choice, not an orchestration CLI flag.
 *
 * @type {ReadonlyArray<string>}
 */
export const IMPL_SPEEDS = ['default', 'fast'];

/**
 * `workflow_mode` vocabulary. Both values are storable per bead: `standard` is
 * a LITERAL, not an absence, because a bead must be able to override a
 * `fast_track` workspace default (spec §E).
 *
 * @type {ReadonlyArray<string>}
 */
export const WORKFLOW_MODES = ['standard', 'fast_track'];

/**
 * The `auto` literal accepted by `impl_model` and `impl_effort`: the selector's
 * model/auto · effort/auto state, meaning "assign a tier from the task", not a
 * missing value.
 */
export const AUTO_LITERAL = 'auto';

/**
 * The 14 session keys a PER-BEAD write may carry: a preset applied to one bead
 * and the detail panel's individual edits. `impl_dispatch` belongs here and
 * nowhere else on the session axis — the contract makes it
 * `write_rule: user_write_only`, and both of these surfaces ARE the user
 * writing.
 *
 * @type {ReadonlyArray<string>}
 */
export const BEAD_APPLY_KEYS = [
  'impl_review_model',
  'impl_review_effort',
  'impl_review_speed',
  'impl_dispatch',
  'impl_runtime',
  'impl_model',
  'impl_effort',
  'impl_speed'
];

/** Worker-only per-bead account pins, intentionally outside every preset axis. */
export const ACCOUNT_KEYS = ['claude_account', 'codex_account'];

export const WORKSPACE_ACCOUNT_KEYS = [...ACCOUNT_KEYS, 'agy_account'];

/**
 * The route-scoped quick_fix kv profile (dotfiles `workflow-state.yaml
 * workspace_kv_defaults.route_scoped`). Each key overrides the same-name
 * general key for a `route=quick_fix` Bead only; an empty key falls through to
 * that general key and then to the harness.
 *
 * `quick_fix_impl_dispatch` is the one member with NO general layer: kv
 * `impl_dispatch` stays forbidden, so this key's fallthrough is the model
 * implication and then the harness route default.
 *
 * @type {ReadonlyArray<string>}
 */
export const QUICK_FIX_KV_KEYS = [
  'quick_fix_impl_dispatch',
  'quick_fix_impl_runtime',
  'quick_fix_impl_model',
  'quick_fix_impl_effort',
  'quick_fix_impl_speed',
  'quick_fix_impl_review_model',
  'quick_fix_impl_review_effort',
  'quick_fix_impl_review_speed'
];

/**
 * `side_agent` options: which runtime the herdr side-pane agent opens as
 * (dotfiles `workflow-state.yaml key_scoped.side_agent`). Absence means the
 * consumer's own rule, a runtime other than the session's.
 *
 * @type {ReadonlyArray<string>}
 */
export const SIDE_AGENTS = ['claude', 'codex', 'agy'];

/**
 * Enums of the kv-only string keys (`key_scoped`, `metadata_key: forbidden`).
 * Kept OUT of {@link sessionDefaultEnums} on purpose: that table also feeds the
 * per-bead edit surface, and these keys have no bead-metadata layer.
 *
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
export const KV_ONLY_SESSION_DEFAULT_ENUMS = Object.freeze({
  side_agent: SIDE_AGENTS
});

/**
 * The 24 keys that may be STORED workspace-wide through
 * `bd kv workflow_session_defaults` (dotfiles `workflow-state.yaml
 * workspace_kv_defaults.allowed_keys`), in that contract's own order.
 *
 * `impl_dispatch` is absent by contract: a workspace-global default would make
 * every later bead's dispatch a value nobody wrote for it, which is exactly
 * what `write_rule: user_write_only` forbids. A value left in an older kv
 * object therefore drops per key with a warning, never failing the layer.
 *
 * The list is NOT a subset of the per-bead list: it carries the route-scoped
 * {@link QUICK_FIX_KV_KEYS} profile, `base_sync_accept_local_commits`, and
 * `side_agent` (`key_scoped`, `metadata_key: forbidden`). None of those keys is
 * a {@link GENERAL_PRESET_KEYS} member, so {@link presetKvKeysFor} leaves them
 * out of the general profile and a general preset apply preserves them.
 *
 * The last two keys have no entry in {@link sessionDefaultEnums}: the contract
 * types `base_sync_accept_local_commits` `type: bool`, so it is judged in
 * `server/session-defaults.js` by JSON type, and `side_agent` is judged there
 * against {@link KV_ONLY_SESSION_DEFAULT_ENUMS}.
 *
 * @type {ReadonlyArray<string>}
 */
export const LEGACY_REVIEW_KEYS = ['spec', 'plan'].flatMap((stage) =>
  ['model', 'effort', 'speed'].map((field) => `${stage}_review_${field}`)
);
const SESSION_REVIEW_PREFIXES = ['claude', 'codex', 'agy'].flatMap((runtime) =>
  ['spec', 'plan'].map((stage) => `${runtime}_${stage}_review`)
);
export const SESSION_REVIEW_KEYS = SESSION_REVIEW_PREFIXES.flatMap((prefix) =>
  ['model', 'effort', 'speed'].map((field) => `${prefix}_${field}`)
);

export const WORKSPACE_KV_KEYS = [
  'workflow_mode',
  ...LEGACY_REVIEW_KEYS,
  ...SESSION_REVIEW_KEYS,
  ...BEAD_APPLY_KEYS.filter((key) => key !== 'impl_dispatch'),
  ...QUICK_FIX_KV_KEYS,
  'base_sync_accept_local_commits',
  'side_agent'
];

/**
 * The four controller settings stored directly in the queue.
 *
 * @type {ReadonlyArray<string>}
 */
export const ORCHESTRATION_KEYS = [
  'orchestration_runtime',
  'orchestration_model',
  'orchestration_effort',
  'orchestration_speed'
];

/** All seventeen keys available to the per-Bead execution editor. */
export const BEAD_PIN_KEYS = [...ORCHESTRATION_KEYS, ...BEAD_APPLY_KEYS];

/**
 * Bead metadata key naming WHICH preset the 17 pins came from. Deliberately
 * outside `BEAD_PIN_KEYS`: those carry values, this one carries origin, and
 * only `apply-impl-preset` writes it. beads-ui owns this key — dotfiles
 * contracts never read it (spec UI-xq3h §7).
 */
export const APPLIED_EXEC_PRESET_KEY = 'applied_exec_preset';

/**
 * The judgement chips a server-global preset binding may be hung on
 * (design UI-wg68 §3.1). The word `slot` is avoided on purpose: the queue
 * already owns it for parallel lanes.
 */
export const CHIP_BINDING_KEYS = ['complex', 'frontend', 'backend'];

/**
 * Bead metadata key naming WHICH chip set the current pins. Like
 * {@link APPLIED_EXEC_PRESET_KEY} it is outside `BEAD_PIN_KEYS` and outside
 * every profile's preset key set (design UI-wg68 §4.6).
 */
export const CHIP_PRESET_SOURCE_KEY = 'chip_preset_source';

/**
 * Bead metadata key holding the JSON object of the pins that stood BEFORE the
 * first chip click, so a second click can put them back (design UI-wg68 §4.3).
 */
export const CHIP_PRESET_RESTORE_KEY = 'chip_preset_restore';

/** Route-scoped queue keys used only for quick_fix dispatches. */
export const QUICK_FIX_ORCHESTRATION_KEYS = [
  'quick_fix_orchestration_runtime',
  'quick_fix_orchestration_model',
  'quick_fix_orchestration_effort',
  'quick_fix_orchestration_speed'
];

/**
 * Map one canonical key name onto the name the quick_fix layer STORES it
 * under: the route-scoped kv keys and the route-scoped queue keys.
 *
 * This is a storage-name mapping, not a preset profile mapping. An execution
 * preset carries canonical names in both profiles (design §3.2), and it is the
 * workspace apply path that still needs the prefixed names because the kv
 * object and the queue keep them.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const QUICK_FIX_LANE_MAP = Object.freeze({
  orchestration_runtime: 'quick_fix_orchestration_runtime',
  orchestration_model: 'quick_fix_orchestration_model',
  orchestration_effort: 'quick_fix_orchestration_effort',
  orchestration_speed: 'quick_fix_orchestration_speed',
  impl_dispatch: 'quick_fix_impl_dispatch',
  impl_runtime: 'quick_fix_impl_runtime',
  impl_model: 'quick_fix_impl_model',
  impl_effort: 'quick_fix_impl_effort',
  impl_speed: 'quick_fix_impl_speed',
  impl_review_model: 'quick_fix_impl_review_model',
  impl_review_effort: 'quick_fix_impl_review_effort',
  impl_review_speed: 'quick_fix_impl_review_speed'
});

/**
 * The `applies_to` vocabulary: an execution preset belongs to exactly one
 * profile, and the profile — not a key prefix — decides where its canonical
 * settings apply (design §3.1).
 *
 * @type {ReadonlyArray<string>}
 */
export const APPLIES_TO_VALUES = ['general', 'quick_fix'];

/**
 * Read any stored or requested value as one profile. An absent value and a
 * value outside the vocabulary both read as `general`, so a preset file
 * written before this field existed loads as a general preset.
 *
 * @param {unknown} value
 * @returns {'general'|'quick_fix'}
 */
export function normalizeAppliesTo(value) {
  return value === 'quick_fix' ? 'quick_fix' : 'general';
}

/** The eleven orchestration, implementation and implementation review keys. */
export const GENERAL_PRESET_KEYS = BEAD_PIN_KEYS;

/**
 * The five implementation keys shared by both profiles, in canonical names.
 *
 * @type {ReadonlyArray<string>}
 */
export const QUICK_FIX_IMPL_KEYS = [
  'impl_dispatch',
  'impl_runtime',
  'impl_model',
  'impl_effort',
  'impl_speed'
];

/**
 * The eleven canonical keys a quick fix preset may carry.
 *
 * @type {ReadonlyArray<string>}
 */
export const QUICK_FIX_PRESET_KEYS = [
  ...ORCHESTRATION_KEYS,
  ...QUICK_FIX_IMPL_KEYS,
  'impl_review_model',
  'impl_review_effort',
  'impl_review_speed'
];

/**
 * The seven kv keys a general apply replaces. `impl_dispatch` is the one
 * general preset key with no kv member: the contract makes it
 * `write_rule: user_write_only`, so it stays an issue pin.
 *
 * @type {ReadonlyArray<string>}
 */
export const GENERAL_PRESET_KV_KEYS = WORKSPACE_KV_KEYS.filter((key) =>
  GENERAL_PRESET_KEYS.includes(key)
);

/**
 * The `settings` key set of one profile. Replaces the retired 25-key
 * `IMPL_PRESET_KEYS`, which merged both profiles into one sparse object and
 * distinguished them by the `quick_fix_` key prefix.
 *
 * @param {unknown} applies_to
 * @returns {ReadonlyArray<string>}
 */
export function presetKeysFor(applies_to) {
  return normalizeAppliesTo(applies_to) === 'quick_fix'
    ? QUICK_FIX_PRESET_KEYS
    : GENERAL_PRESET_KEYS;
}

/**
 * The workspace kv STORAGE keys one profile's apply replaces (design §4).
 * Replaces the retired 18-key `PRESET_KV_KEYS`, which carried both profiles.
 *
 * The general profile stores canonical names, so its list is the canonical
 * keys themselves; the quick_fix profile stores its eight canonical
 * implementation and review keys under the prefixed {@link QUICK_FIX_KV_KEYS} names, so
 * that is the list an apply replaces there.
 *
 * @param {unknown} applies_to
 * @returns {ReadonlyArray<string>}
 */
export function presetKvKeysFor(applies_to) {
  return normalizeAppliesTo(applies_to) === 'quick_fix'
    ? QUICK_FIX_KV_KEYS
    : GENERAL_PRESET_KV_KEYS;
}

/**
 * Allowed values per per-bead session key. `impl_model`/`impl_effort` add the
 * `auto` literal to their catalog vocabulary; every other key reuses the
 * existing metadata enum so the kv layer cannot diverge from the pin layer.
 *
 * Quick fix opens the provider and model axes only with a compatible installed selector.
 *
 * @param {ResolvedCatalog} [catalog]
 * @returns {Record<string, ReadonlyArray<string>>}
 */
export function sessionDefaultEnums(catalog = runtimeCatalog()) {
  const base = execSettingEnums(catalog);
  return {
    ...Object.fromEntries(
      SESSION_REVIEW_KEYS.map((key) => [
        key,
        key.endsWith('_effort')
          ? base.impl_review_effort
          : key.endsWith('_speed')
            ? REVIEW_SPEEDS
            : base.impl_review_model
      ])
    ),
    workflow_mode: WORKFLOW_MODES,
    spec_review_model: REVIEW_STEP_MODELS,
    spec_review_effort: REVIEW_EFFORTS,
    spec_review_speed: REVIEW_SPEEDS,
    plan_review_model: PLAN_REVIEW_MODELS,
    plan_review_effort: REVIEW_EFFORTS,
    plan_review_speed: REVIEW_SPEEDS,
    impl_review_model: base.impl_review_model,
    impl_review_effort: base.impl_review_effort,
    impl_review_speed: REVIEW_SPEEDS,
    impl_dispatch: IMPL_DISPATCHES,
    impl_runtime: IMPL_RUNTIMES,
    impl_model: [AUTO_LITERAL, ...base.impl_model],
    impl_effort: [AUTO_LITERAL, ...base.impl_effort],
    impl_speed: IMPL_SPEEDS,
    quick_fix_impl_dispatch: IMPL_DISPATCHES,
    quick_fix_impl_runtime: assignmentInstallation()
      ? IMPL_RUNTIMES
      : QUICK_FIX_IMPL_RUNTIMES,
    quick_fix_impl_model: assignmentInstallation()
      ? [AUTO_LITERAL, ...base.impl_model]
      : base.impl_model,
    quick_fix_impl_effort: [AUTO_LITERAL, ...base.impl_effort],
    quick_fix_impl_speed: IMPL_SPEEDS,
    quick_fix_impl_review_model: base.impl_review_model,
    quick_fix_impl_review_effort: base.impl_review_effort,
    quick_fix_impl_review_speed: REVIEW_SPEEDS
  };
}

/**
 * Read automatic requests without allowing old installations to write them.
 *
 * @param {ResolvedCatalog} [catalog]
 * @returns {Record<string, ReadonlyArray<string>>}
 */
export function storedSessionDefaultEnums(catalog = runtimeCatalog()) {
  const values = sessionDefaultEnums(catalog);
  for (const key of [
    ...SESSION_REVIEW_KEYS,
    'impl_review_model',
    'impl_review_effort',
    'quick_fix_impl_review_model',
    'quick_fix_impl_review_effort'
  ]) {
    if (key.endsWith('_model')) {
      values[key] = STORED_REVIEW_STEP_MODELS;
    }
    if (key.endsWith('_effort')) {
      values[key] = STORED_REVIEW_EFFORTS;
    }
  }
  return values;
}

/**
 * Rewrite the agy ids a writer put in the workflow model slots
 * (`impl_model`, `quick_fix_impl_model`) into the dotfiles contract's shape:
 * the family in the model slot and the id's effort in the effort slot
 * (agy-runtime §3.3). A runtime the writer omitted becomes `agy` unless the
 * stored `current` one is already `agy` or `auto`; `auto` stays, since the
 * selector derives agy from the family. An explicit `null` or `''` runtime is
 * the writer's clear and stays one. An id outside the four families is left
 * as it is, so the model check refuses it rather than storing it.
 *
 * Refused: an id beside a different explicit effort (`agy_effort_conflict`)
 * or beside another provider's runtime (`provider_model_mismatch`).
 *
 * @param {Record<string, unknown>} settings
 * @param {Record<string, unknown>|null} [current] - The stored values the settings patch.
 * @returns {{ ok: true, settings: Record<string, unknown> }|{ ok: false, reason: string }}
 */
export function splitAgyWorkflowModels(settings, current = null) {
  /** @type {Record<string, unknown>} */
  const out = { ...settings };
  for (const prefix of ['', 'quick_fix_']) {
    const model_key = `${prefix}impl_model`;
    const pair = agyFamilyEffort(out[model_key]);
    if (!pair) {
      continue;
    }
    const effort_key = `${prefix}impl_effort`;
    const runtime_key = `${prefix}impl_runtime`;
    const effort = out[effort_key];
    if (
      typeof effort === 'string' &&
      effort !== '' &&
      effort !== AUTO_LITERAL &&
      effort !== pair.effort
    ) {
      return { ok: false, reason: 'agy_effort_conflict' };
    }
    const runtime = out[runtime_key];
    if (typeof runtime === 'string' && runtime !== '') {
      if (runtime !== 'agy' && runtime !== AUTO_LITERAL) {
        return { ok: false, reason: 'provider_model_mismatch' };
      }
    } else if (
      !Object.hasOwn(out, runtime_key) &&
      current?.[runtime_key] !== 'agy' &&
      current?.[runtime_key] !== AUTO_LITERAL
    ) {
      out[runtime_key] = 'agy';
    }
    out[model_key] = pair.family;
    out[effort_key] = pair.effort;
  }
  return { ok: true, settings: out };
}

/**
 * The runtime a workflow model token names: an agy family is agy's, a raw agy
 * id is no workflow model at all (its family and effort are what the contract
 * stores), and any other token is its catalog runner's.
 *
 * @param {ResolvedCatalog} catalog
 * @param {unknown} model
 * @returns {string|null}
 */
function workflowModelRunner(catalog, model) {
  if (typeof model === 'string' && AGY_FAMILIES.includes(model)) {
    return 'agy';
  }
  const runner = modelRunner(catalog, model);
  return runner === 'agy' ? null : runner;
}

/**
 * Allowed values per preset key, for one profile.
 *
 * Controller keys share one vocabulary. Implementation keys use the
 * session table for the requested profile, including assignment v1 support
 * for quick fix runtime and model auto.
 *
 * @param {unknown} applies_to
 * @param {ResolvedCatalog} [catalog]
 * @returns {Record<string, ReadonlyArray<string>>}
 */
export function implPresetEnums(applies_to, catalog = runtimeCatalog()) {
  const session_enums = sessionDefaultEnums(catalog);
  const exec_enums = execSettingEnums(catalog);
  const profile = normalizeAppliesTo(applies_to);
  /** @type {Record<string, ReadonlyArray<string>>} */
  const narrowed = {};
  for (const key of presetKeysFor(profile)) {
    if (ORCHESTRATION_KEYS.includes(key)) {
      narrowed[key] = exec_enums[key];
      continue;
    }
    narrowed[key] =
      profile === 'quick_fix'
        ? session_enums[QUICK_FIX_LANE_MAP[key]]
        : session_enums[key];
  }
  return narrowed;
}

/**
 * Whether one runner exposes a requested speed through any catalog model.
 *
 * @param {ResolvedCatalog} catalog
 * @param {unknown} runtime
 * @param {string} speed
 * @returns {boolean}
 */
function runnerSupportsSpeed(catalog, runtime, speed) {
  if (typeof runtime !== 'string' || !catalog.runners[runtime]) {
    return false;
  }
  return Object.keys(catalog.runners[runtime].models).some((model) =>
    modelSpeedTiers(catalog, model).includes(speed)
  );
}

/**
 * Reject fast only when a resolved execution target cannot accept it.
 *
 * @param {Record<string, unknown>} settings
 * @param {ResolvedCatalog} [catalog]
 * @returns {{ ok: true }|{ ok: false, reason: string }}
 */
export function validateExecSpeeds(settings, catalog = runtimeCatalog()) {
  const reviewers = loadExecutionDefaults().session?.review?.reviewers;
  for (const prefix of [
    'orchestration',
    'impl',
    'impl_review',
    ...SESSION_REVIEW_PREFIXES
  ]) {
    if (settings[`${prefix}_speed`] !== 'fast') {
      continue;
    }
    const token = settings[`${prefix}_model`];
    if (
      token === 'self' ||
      token === 'skip' ||
      (token === 'auto' && prefix.endsWith('_review'))
    ) {
      return { ok: false, reason: `${prefix}_speed_unsupported` };
    }
    const model =
      prefix.endsWith('_review') && typeof token === 'string'
        ? (reviewers?.[token]?.model ?? token)
        : token;
    // An agy family (`neon`) is no catalog model name, yet names its runner.
    const runtime =
      (typeof model === 'string' && AGY_FAMILIES.includes(model)
        ? 'agy'
        : null) ||
      modelRunner(catalog, model) ||
      (prefix === 'impl' &&
      typeof settings.impl_runtime === 'string' &&
      settings.impl_runtime !== 'auto'
        ? settings.impl_runtime
        : null);
    if (
      runtime &&
      !(modelRunner(catalog, model)
        ? modelSpeedTiers(catalog, model).includes('fast')
        : runnerSupportsSpeed(catalog, runtime, 'fast'))
    ) {
      return { ok: false, reason: `${prefix}_speed_unsupported` };
    }
  }
  return { ok: true };
}

/**
 * Validate one execution preset's sparse settings against its profile.
 *
 * The `auto` literal is a SELECTOR STATE, not a catalog model or effort, so it
 * is removed before the runtime/model/effort coherence check — otherwise
 * `impl_model: 'auto'` would read as an unknown model. `impl_dispatch: 'main'`
 * likewise suspends coherence: a controller-implemented unit has no delegation
 * target to be coherent with.
 *
 * Every reason is a canonical key name in both profiles. The retired
 * `quick_fix_` reason prefix went with the prefixed keys: one profile's
 * `impl_model` is judged by one check, so there is nothing to disambiguate
 * (design §3.2).
 *
 * Speed capabilities apply to both profiles and every execution leg. An auto
 * target with no model names no provider and stays unresolved here.
 *
 * @param {Record<string, unknown>} settings
 * @param {{ catalog?: ResolvedCatalog, applies_to?: unknown }} [options]
 * @returns {{ ok: true }|{ ok: false, reason: string }}
 */
export function validateImplPresetSettings(settings, options = {}) {
  const catalog = options.catalog ?? runtimeCatalog();
  const applies_to = normalizeAppliesTo(options.applies_to);
  const preset_keys = presetKeysFor(applies_to);
  const enums = implPresetEnums(applies_to, catalog);
  for (const [key, value] of Object.entries(settings)) {
    if (!preset_keys.includes(key)) {
      return { ok: false, reason: `unknown_impl_preset_key:${key}` };
    }
    if (typeof value !== 'string' || !enums[key].includes(value)) {
      return { ok: false, reason: `invalid_${key}` };
    }
  }

  /** @type {Record<string, unknown>} */
  const impl_target = {};
  for (const key of ['impl_runtime', 'impl_model', 'impl_effort']) {
    const value = settings[key];
    if (typeof value === 'string' && value !== AUTO_LITERAL) {
      impl_target[key] = value;
    }
  }
  if (settings.impl_dispatch !== 'main') {
    const coherence = validateImplSettings(impl_target, {
      catalog,
      active_writer: false
    });
    if (!coherence.ok) {
      return { ok: false, reason: coherence.reason };
    }
  }

  const check = validateExecSpeeds(settings, catalog);
  return check.ok ? validateOrchestrationPin(settings, { catalog }) : check;
}

/**
 * Canonical execution-setting key order shared by persistence, mutations, and
 * UI presentation. `workflow_mode` is intentionally absent.
 *
 * @type {ReadonlyArray<string>}
 */
export const EXEC_SETTING_KEYS = [
  'orchestration_runtime',
  'orchestration_model',
  'orchestration_effort',
  'orchestration_speed',
  'impl_review_model',
  'impl_review_effort',
  'impl_review_speed',
  'impl_runtime',
  'impl_model',
  'impl_effort'
];

/**
 * Return the provider inferred from a known legacy model-only setting. An
 * explicit runtime, including `auto`, always wins and disables inference.
 *
 * @param {{ impl_runtime?: unknown, impl_model?: unknown }} settings
 * @param {ResolvedCatalog} [catalog]
 * @returns {string|undefined}
 */
export function inferImplRuntime(settings, catalog = runtimeCatalog()) {
  if (typeof settings?.impl_runtime === 'string') {
    return undefined;
  }
  const runtime = workflowModelRunner(catalog, settings?.impl_model);
  return runtime ?? undefined;
}

/**
 * Return every effort accepted by at least one model of a provider.
 *
 * @param {ResolvedCatalog} catalog
 * @param {string} runtime
 * @returns {string[]}
 */
function runtimeEfforts(catalog, runtime) {
  if (runtime === 'agy') {
    return AGY_EFFORTS.slice();
  }
  const entry = catalog.runners[runtime];
  if (!entry) {
    return [];
  }
  /** @type {string[]} */
  const efforts = [];
  for (const model of Object.keys(entry.models)) {
    for (const effort of modelEfforts(catalog, model)) {
      if (!efforts.includes(effort)) {
        efforts.push(effort);
      }
    }
  }
  return efforts;
}

/**
 * Validate linked implementation runtime/model/effort values at server write
 * boundaries. Legacy readers may infer a missing runtime; active writers may
 * not store an exact model without its matching runtime. `auto` derives no
 * provider, so `provider_model_mismatch` cannot arise under it and a
 * model-less `auto` checks effort against the whole catalog union. An agy
 * model is a family (agy-runtime §3.3) whose efforts are {@link AGY_EFFORTS};
 * a raw agy id is unknown here, since the writer splits it first.
 *
 * @param {{ orchestration_model?: unknown, impl_runtime?: unknown, impl_model?: unknown, impl_effort?: unknown }} settings
 * @param {{ catalog?: ResolvedCatalog, active_writer?: boolean, controller_runtime?: string }} [options] - `controller_runtime`
 * is accepted for call-site compatibility and unused: no runtime value resolves
 * against the controller since `inherit` was retired.
 * @returns {{ ok: true, impl_runtime: string|undefined, inferred: boolean }|{ ok: false, reason: string }}
 */
export function validateImplSettings(settings, options = {}) {
  const catalog = options.catalog ?? runtimeCatalog();
  const active_writer = options.active_writer ?? true;
  const requested_runtime = settings?.impl_runtime;
  // `auto` on the model/effort axes is the selector's "unspecified" state, not
  // a catalog token: a stored `{auto, auto, auto}` Bead must validate as a
  // model-less `auto` runtime rather than as an unknown model. The runtime
  // axis keeps its literal — `auto` is a legal runtime value.
  const model =
    settings?.impl_model === AUTO_LITERAL ? undefined : settings?.impl_model;
  const effort =
    settings?.impl_effort === AUTO_LITERAL ? undefined : settings?.impl_effort;

  const runtimes = active_writer ? IMPL_RUNTIMES : STORED_IMPL_RUNTIMES;
  if (
    requested_runtime !== undefined &&
    (typeof requested_runtime !== 'string' ||
      !runtimes.includes(requested_runtime))
  ) {
    return { ok: false, reason: 'invalid_impl_runtime' };
  }
  if (model !== undefined && typeof model !== 'string') {
    return { ok: false, reason: 'unknown_impl_model' };
  }
  if (effort !== undefined && typeof effort !== 'string') {
    return { ok: false, reason: 'illegal_impl_effort' };
  }

  const model_runtime =
    model === undefined ? null : workflowModelRunner(catalog, model);
  if (model !== undefined && !model_runtime) {
    return { ok: false, reason: 'unknown_impl_model' };
  }
  if (model !== undefined && requested_runtime === undefined && active_writer) {
    return { ok: false, reason: 'impl_runtime_required' };
  }

  const inferred = requested_runtime === undefined && model_runtime !== null;
  const runtime = requested_runtime ?? model_runtime ?? undefined;
  // Under `auto` the model token alone decides the provider (the dotfiles
  // selector's rule), so an exact model resolves the effective runtime and a
  // model-less `auto` resolves nothing — the controller is irrelevant.
  const effective_runtime =
    runtime === AUTO_LITERAL ? (model_runtime ?? undefined) : runtime;

  if (
    model_runtime &&
    effective_runtime &&
    model_runtime !== effective_runtime
  ) {
    return { ok: false, reason: 'provider_model_mismatch' };
  }

  if (effort !== undefined) {
    const allowed =
      model_runtime === 'agy'
        ? AGY_EFFORTS.slice()
        : model_runtime
          ? modelEfforts(catalog, model)
          : effective_runtime && effective_runtime !== AUTO_LITERAL
            ? runtimeEfforts(catalog, effective_runtime)
            : catalogEfforts(catalog);
    if (!allowed.includes(effort)) {
      return { ok: false, reason: 'illegal_impl_effort' };
    }
  }

  return { ok: true, impl_runtime: runtime, inferred };
}

/**
 * Validate every present canonical exec setting against the current catalog,
 * then validate the linked implementation target as one coherent unit. Unlike
 * durable-state normalization this only reports incompatibility; callers that
 * read old state keep its strings available for display and diagnostics.
 *
 * @param {Record<string, unknown>} settings
 * @param {{ catalog?: ResolvedCatalog, active_writer?: boolean, controller_runtime?: string }} [options]
 * @returns {{ ok: true, impl_runtime: string|undefined, inferred: boolean }|{ ok: false, reason: string }}
 */
export function validateExecSettings(settings, options = {}) {
  const catalog = options.catalog ?? runtimeCatalog();
  const enums = execSettingEnums(catalog);
  for (const key of EXEC_SETTING_KEYS) {
    if (!Object.hasOwn(settings, key)) {
      continue;
    }
    const value = settings[key];
    if (typeof value === 'string' && enums[key].includes(value)) {
      continue;
    }
    if (key === 'impl_model') {
      return { ok: false, reason: 'unknown_impl_model' };
    }
    if (key === 'impl_effort') {
      return { ok: false, reason: 'illegal_impl_effort' };
    }
    if (key === 'impl_runtime') {
      return { ok: false, reason: 'invalid_impl_runtime' };
    }
    return { ok: false, reason: `invalid_${key}` };
  }
  const speed_check = validateExecSpeeds(settings, catalog);
  return speed_check.ok
    ? validateImplSettings(settings, { ...options, catalog })
    : speed_check;
}

/**
 * Validate projected orchestration pins against the selected model's limits.
 * Without a model pin, effort and speed use the global enum vocabulary.
 *
 * @param {Record<string, unknown>} settings
 * @param {{ catalog?: ResolvedCatalog }} [options]
 * @returns {{ ok: true }|{ ok: false, reason: string }}
 */
export function validateOrchestrationPin(settings, options = {}) {
  const catalog = options.catalog ?? runtimeCatalog();
  const enums = execSettingEnums(catalog);
  const model =
    settings.orchestration_model === AUTO_LITERAL
      ? undefined
      : settings.orchestration_model;
  const runtime = settings.orchestration_runtime;
  if (
    model !== undefined &&
    runtime &&
    runtime !== 'auto' &&
    modelRunner(catalog, model) &&
    modelRunner(catalog, model) !== runtime
  ) {
    return { ok: false, reason: 'provider_model_mismatch' };
  }
  if (model !== undefined && !modelRunner(catalog, model)) {
    return { ok: false, reason: 'invalid_orchestration_model' };
  }
  if (model !== undefined) {
    enums.orchestration_effort = [
      AUTO_LITERAL,
      ...modelOrchestrationEfforts(catalog, model)
    ];
    enums.orchestration_speed = modelSpeedTiers(catalog, model);
  }
  for (const key of ORCHESTRATION_KEYS) {
    const value = settings[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'string' || !enums[key].includes(value)) {
      return { ok: false, reason: `invalid_${key}` };
    }
  }
  return { ok: true };
}

/**
 * Allowed values per exec-preference key — the 15 workspace-global-capable keys
 * (`workflow_mode` excluded).
 *
 * `orchestration_model` takes the catalog's model names (claude aliases, the
 * codex short names, which pass through unexpanded — the worker never
 * assembles a full model id — and the listed agy ids). `impl_model` takes the
 * same names minus the agy ids plus the four agy families, the contract's
 * stored shape (agy-runtime §3.3). `orchestration_effort` uses the outer
 * catalog union and is narrowed per resolved model by `policy.js`; `impl_effort`
 * retains the implementation union because it names a leaf whose model is not
 * known at set time.
 *
 * @param {ResolvedCatalog} [catalog] - Defaults to the process-wide runtime
 * catalog; tests and the WS layer inject their own.
 * @returns {Record<string, ReadonlyArray<string>>}
 */
export function execSettingEnums(catalog = runtimeCatalog()) {
  const models = Object.keys(catalog.model_index);
  const workflow_models = [
    ...models.filter((model) => catalog.model_index[model] !== 'agy'),
    ...AGY_FAMILIES
  ];
  const orchestration_efforts = catalogOrchestrationEfforts(catalog);
  /** @type {string[]} */
  const impl_efforts = catalogEfforts(catalog);
  for (const effort of AGY_EFFORTS) {
    if (!impl_efforts.includes(effort)) {
      impl_efforts.push(effort);
    }
  }
  return {
    orchestration_runtime: [AUTO_LITERAL, ...Object.keys(catalog.runners)],
    orchestration_model: [AUTO_LITERAL, ...models],
    orchestration_effort: [AUTO_LITERAL, ...orchestration_efforts],
    orchestration_speed: catalogSpeedTiers(catalog),
    impl_review_model: reviewAutoSupport().model
      ? STORED_REVIEW_STEP_MODELS
      : REVIEW_STEP_MODELS,
    impl_review_effort: reviewAutoSupport().effort
      ? STORED_REVIEW_EFFORTS
      : REVIEW_EFFORTS,
    impl_review_speed: REVIEW_SPEEDS,
    impl_runtime: IMPL_RUNTIMES,
    impl_model: workflow_models,
    impl_effort: impl_efforts
  };
}
