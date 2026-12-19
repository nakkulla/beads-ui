/**
 * Pure view-model for the unified settings dialog.
 *
 * beads-ui CONSUMES the workflow contract's vocabulary; the canonical
 * definitions live in dotfiles `workflow.yaml` (`workspace_kv_defaults`,
 * `metadata.parent_keys`) and are mirrored on the server in
 * `server/worker/exec-enums.js`. Nothing here may widen them. Concrete unset
 * labels come from the pinned projection through the shared resolver.
 *
 * @typedef {{ key: string, label: string, before: string|null, after: string|null, kind: 'added'|'removed'|'changed' }} PresetDiffRow
 */
import {
  REVIEWER_OPTION_LABELS,
  buildOptionView,
  reviewChoices
} from '../../utils/execution-defaults.js';

/**
 * The fourteen session keys a PER-BEAD write may carry — the per-bead preset
 * apply and the detail panel's individual edits. Mirrors
 * `server/worker/exec-enums.js BEAD_APPLY_KEYS`. `workflow_mode` is NOT one of
 * them: a bead's mode is not a value a preset decides (UI-7yh2 §3.7).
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

/**
 * The route-scoped quick_fix kv profile. Each key overrides the same-name
 * general key for a `route=quick_fix` Bead only, and an empty key falls through
 * to that general key. Mirrors `server/worker/exec-enums.js QUICK_FIX_KV_KEYS`.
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
 * The 24 keys `bd kv workflow_session_defaults` may STORE, in the
 * contract's own order. `impl_dispatch` is absent by contract
 * (`write_rule: user_write_only`): a workspace-global dispatch would decide for
 * every later bead, so the session-defaults group offers no such row.
 * The quick_fix profile, `base_sync_accept_local_commits`, and `side_agent`
 * are kv-only keys — none has a per-bead layer, so no preset and no pin can
 * carry them.
 */
const LEGACY_REVIEW_KEYS = ['spec', 'plan'].flatMap((stage) =>
  ['model', 'effort', 'speed'].map((field) => `${stage}_review_${field}`)
);
export const SESSION_REVIEW_KEYS = ['claude', 'codex', 'agy'].flatMap(
  (runtime) => LEGACY_REVIEW_KEYS.map((key) => `${runtime}_${key}`)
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
 * `side_agent` values: the runtime the herdr side pane opens as. Absence is
 * the consumer's own rule (a runtime other than the session's). Mirrors
 * `server/worker/exec-enums.js SIDE_AGENTS`.
 */
export const SIDE_AGENTS = ['claude', 'codex', 'agy'];

/**
 * Workspace kv keys the contract types `type: bool` (`workflow-state.yaml
 * key_scoped`): the STORED value is a JSON boolean, and `false` means exactly
 * what absence means to the consumer.
 *
 * The dialog's draft is a flat `Record<string, string>` that every enum row
 * reads, so a boolean is kept out of it: {@link adoptSessionDefaultValues}
 * turns a stored `true` into {@link BOOLEAN_DRAFT_ON} on the way in and
 * {@link buildSessionDefaultsPatch} turns it back into a real boolean on the
 * way out. The server enforces the JSON type in `server/session-defaults.js`.
 */
export const SESSION_DEFAULT_BOOLEAN_KEYS = ['base_sync_accept_local_commits'];

/** The draft marker standing in for a stored `true` on a bool key. */
export const BOOLEAN_DRAFT_ON = 'true';

/**
 * Adopt one server `values` map as the dialog's draft and baseline: a bool key
 * becomes the {@link BOOLEAN_DRAFT_ON} marker when stored `true` and drops when
 * stored `false`, and every other key keeps its string value.
 *
 * Dropping a stored `false` is what keeps the diff honest: the off position
 * sends the deletion request, so a baseline that remembered `false` would
 * re-send it on the next unrelated edit.
 *
 * @param {unknown} values - A `get`/`set` reply's `values`, or nothing.
 * @returns {Record<string, string>}
 */
export function adoptSessionDefaultValues(values) {
  /** @type {Record<string, string>} */
  const adopted = {};
  if (!isRecord(values)) {
    return adopted;
  }
  for (const [key, value] of Object.entries(values)) {
    if (SESSION_DEFAULT_BOOLEAN_KEYS.includes(key)) {
      if (value === true) {
        adopted[key] = BOOLEAN_DRAFT_ON;
      }
      continue;
    }
    if (typeof value === 'string') {
      adopted[key] = value;
    }
  }
  return joinAgyWorkflowModels(adopted);
}

/**
 * True for an absolute `http`/`https` origin written exactly as `URL`
 * normalizes it — no trailing slash, path, query, fragment, or userinfo.
 *
 * The common Worker address is checked before offering to save it.
 * The server enforces the same rule in `server/session-defaults.js`; the two
 * runtimes share no module, so the equality is asserted from both test files.
 *
 * @param {string} value
 */
export function isHttpOriginValue(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    value === url.origin
  );
}

/** The three orchestration keys the workspace queue stores as values. */
export const ORCHESTRATION_KEYS = [
  'orchestration_runtime',
  'orchestration_model',
  'orchestration_effort',
  'orchestration_speed'
];

/** The 17 per-Bead preset pin keys; mirrors server BEAD_PIN_KEYS. */
export const BEAD_PIN_KEYS = [...ORCHESTRATION_KEYS, ...BEAD_APPLY_KEYS];

/**
 * Bead metadata key naming which preset the pins came from; mirrors server
 * `APPLIED_EXEC_PRESET_KEY`. It is not one of the 17 pin keys.
 */
export const APPLIED_EXEC_PRESET_KEY = 'applied_exec_preset';

/** Judgement chips a preset binding may hang on; mirrors server `CHIP_BINDING_KEYS`. */
export const CHIP_BINDING_KEYS = ['complex', 'frontend', 'backend'];

/** Bead metadata key naming the chip that set the pins; mirrors server constant. */
export const CHIP_PRESET_SOURCE_KEY = 'chip_preset_source';

/** Bead metadata key holding the pre-click pins as JSON; mirrors server constant. */
export const CHIP_PRESET_RESTORE_KEY = 'chip_preset_restore';

/** Route-scoped queue keys used only for quick_fix dispatches. */
export const QUICK_FIX_ORCHESTRATION_KEYS = [
  'quick_fix_orchestration_runtime',
  'quick_fix_orchestration_model',
  'quick_fix_orchestration_effort',
  'quick_fix_orchestration_speed'
];

/**
 * One canonical key name mapped onto the name the quick_fix layer STORES it
 * under — the route-scoped kv keys and the route-scoped queue keys.
 *
 * A storage-name mapping, not a preset profile mapping: a preset carries
 * canonical names in BOTH profiles, and it is the workspace kv object and the
 * queue that still keep the prefixed names. Mirrors `server/worker/exec-enums.js
 * QUICK_FIX_LANE_MAP`.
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
 * The `applies_to` vocabulary: one execution preset belongs to exactly one
 * profile, and the profile — not a key prefix — decides where its canonical
 * settings apply. Mirrors `server/worker/exec-enums.js APPLIES_TO_VALUES`.
 */
export const APPLIES_TO_VALUES = ['general', 'quick_fix'];

/**
 * Read any stored or requested value as one profile. An absent value and a
 * value outside the vocabulary both read as `general`, so a preset written
 * before this field existed loads as a general preset.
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
 * The five implementation keys a `quick_fix` preset may carry, in CANONICAL
 * names. Review keys are listed separately in the preset key set. Mirrors server `QUICK_FIX_IMPL_KEYS`.
 */
export const QUICK_FIX_IMPL_KEYS = [
  'impl_dispatch',
  'impl_runtime',
  'impl_model',
  'impl_effort',
  'impl_speed'
];

/** The eleven canonical keys a quick fix preset carries; mirrors server. */
export const QUICK_FIX_PRESET_KEYS = [
  ...ORCHESTRATION_KEYS,
  ...QUICK_FIX_IMPL_KEYS,
  'impl_review_model',
  'impl_review_effort',
  'impl_review_speed'
];

/**
 * The seven kv keys a general apply replaces. `impl_dispatch` is the one
 * general preset key with no kv member — the contract keeps it
 * `write_rule: user_write_only`. Mirrors server `GENERAL_PRESET_KV_KEYS`.
 */
export const GENERAL_PRESET_KV_KEYS = WORKSPACE_KV_KEYS.filter((key) =>
  GENERAL_PRESET_KEYS.includes(key)
);

/**
 * The `settings` key set of one profile, in canonical names. Replaces the
 * retired 25-key `IMPL_PRESET_KEYS`, which merged both profiles into one
 * sparse object and told them apart by the `quick_fix_` key prefix.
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
 * The workspace kv STORAGE keys one profile's apply replaces. The general
 * profile stores canonical names; the quick_fix profile stores its five
 * canonical implementation keys under the prefixed {@link QUICK_FIX_KV_KEYS}
 * names. Replaces the retired 18-key `PRESET_KV_KEYS`.
 *
 * @param {unknown} applies_to
 * @returns {ReadonlyArray<string>}
 */
export function presetKvKeysFor(applies_to) {
  return normalizeAppliesTo(applies_to) === 'quick_fix'
    ? QUICK_FIX_KV_KEYS
    : GENERAL_PRESET_KV_KEYS;
}

/** 실행 방식: 위임(기존 runtime matrix) 또는 메인(컨트롤러 직접 구현). */
export const IMPL_DISPATCHES = ['delegated', 'main'];

/** Which runtime the delegated implementation leg runs on. */
export const IMPL_RUNTIMES = ['auto', 'claude', 'codex', 'agy'];

/**
 * The agy families a workflow model slot stores, and the efforts an agy id
 * carries. Mirrors server/worker/agy-model-list.js `AGY_FAMILIES`/`AGY_EFFORTS`
 * (the two runtimes share no module; the test file asserts the equality).
 */
export const AGY_WORKFLOW_FAMILIES = ['neon', 'carbon', 'argon', 'hydrogen'];
export const AGY_WORKFLOW_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

const AGY_WORKFLOW_ID_RE = /^gemini-4-([a-z]+)-([a-z]+)$/;

/**
 * The (family, effort) pair an agy id of the four workflow families splits
 * into, or null for any other value.
 *
 * @param {unknown} model
 * @returns {{ family: string, effort: string }|null}
 */
export function agyWorkflowPair(model) {
  const match =
    typeof model === 'string' ? AGY_WORKFLOW_ID_RE.exec(model) : null;
  if (
    !match ||
    !AGY_WORKFLOW_FAMILIES.includes(match[1]) ||
    !AGY_WORKFLOW_EFFORTS.includes(match[2])
  ) {
    return null;
  }
  return { family: match[1], effort: match[2] };
}

/**
 * Show a stored workflow (family, effort) pair as the agy id it came from
 * (agy-runtime §3.3): the server splits a chosen id into the contract's pair,
 * and every screen edits the id. The effort stays beside it, equal to the
 * id's own, so a save sends a pair the server's split accepts.
 *
 * @template {Record<string, any>} T
 * @param {T} values - Canonical names; `impl_*` and `quick_fix_impl_*`.
 * @returns {T}
 */
export function joinAgyWorkflowModels(values) {
  if (!isRecord(values)) {
    return values;
  }
  /** @type {Record<string, any>} */
  const out = { ...values };
  for (const prefix of ['', 'quick_fix_']) {
    const family = out[`${prefix}impl_model`];
    const effort = out[`${prefix}impl_effort`];
    if (
      AGY_WORKFLOW_FAMILIES.includes(family) &&
      AGY_WORKFLOW_EFFORTS.includes(effort)
    ) {
      out[`${prefix}impl_model`] = `gemini-4-${family}-${effort}`;
    }
  }
  return /** @type {T} */ (out);
}

/** Service tier for the implementation leg; `fast` is Codex-only. */
export const IMPL_SPEEDS = ['default', 'fast'];

/** Both `workflow_mode` values are storable — `standard` is a literal. */
export const WORKFLOW_MODES = ['standard', 'fast_track'];

export const REVIEW_STEP_MODELS = [
  'codex',
  'astra',
  'opus',
  'fable',
  'neon',
  'self',
  'skip'
];
export const PLAN_REVIEW_MODELS = REVIEW_STEP_MODELS.filter(
  (model) => model !== 'self'
);
export const REVIEW_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
export const REVIEW_SPEEDS = ['default', 'fast'];

/** The selector's model/auto · effort/auto state, offered as a real choice. */
export const AUTO_LITERAL = 'auto';

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `[runner_name, model_names]` pairs from a worker-snapshot catalog, in catalog
 * order. An unresolvable catalog yields an empty list rather than a guess.
 *
 * @param {any} catalog
 * @returns {Array<[string, string[]]>}
 */
function runnerModels(catalog) {
  if (!isRecord(catalog) || !isRecord(catalog.runners)) {
    return [];
  }
  /** @type {Array<[string, string[]]>} */
  const pairs = [];
  for (const [runner, entry] of Object.entries(catalog.runners)) {
    if (isRecord(entry) && isRecord(entry.models)) {
      pairs.push([runner, Object.keys(entry.models)]);
    }
  }
  return pairs;
}

/**
 * `메인` means the controller implements the unit itself, so the delegation
 * target and its model/effort/speed rows carry no meaning and are disabled.
 *
 * @param {Record<string, string>} draft
 * @returns {boolean}
 */
export function isDelegationDisabled(draft) {
  return draft?.impl_dispatch === 'main';
}

/**
 * Model options for the implementation target, narrowed by 위임 대상.
 * `auto` derives no provider, so it offers every model; the exact model token is
 * what decides the provider, and the server still refuses an incoherent pair.
 *
 * @param {any} catalog
 * @param {string|undefined} runtime
 * @returns {string[]}
 */
export function implModelOptions(catalog, runtime) {
  const pairs = runnerModels(catalog);
  const selected =
    runtime && runtime !== AUTO_LITERAL
      ? pairs.filter(([runner]) => runner === runtime)
      : pairs;
  // A workflow slot takes only the four agy families (agy-runtime §3.3).
  return [
    AUTO_LITERAL,
    ...selected.flatMap(([runner, models]) =>
      runner === 'agy' ? models.filter((m) => agyWorkflowPair(m)) : models
    )
  ];
}

/**
 * Union of one effort vocabulary over every catalog model the runtime/model
 * pair still admits. `vocabularyOf` names WHICH vocabulary — implementation and
 * orchestration efforts are different lists over the same catalog.
 *
 * @param {any} catalog
 * @param {string|null|undefined} runtime
 * @param {string|null|undefined} model
 * @param {(entry: Record<string, any>, model_entry: any, model_name: string, runner: string) => unknown} vocabularyOf
 * @returns {string[]}
 */
function effortUnion(catalog, runtime, model, vocabularyOf) {
  if (!isRecord(catalog) || !isRecord(catalog.runners)) {
    return [AUTO_LITERAL];
  }
  /** @type {string[]} */
  const efforts = [];
  for (const [runner, entry] of Object.entries(catalog.runners)) {
    if (!isRecord(entry) || !isRecord(entry.models)) {
      continue;
    }
    if (runtime && runtime !== AUTO_LITERAL && runner !== runtime) {
      continue;
    }
    for (const [model_name, model_entry] of Object.entries(entry.models)) {
      if (model && model !== AUTO_LITERAL && model_name !== model) {
        continue;
      }
      const list = vocabularyOf(entry, model_entry, model_name, runner);
      if (!Array.isArray(list)) {
        continue;
      }
      for (const effort of list) {
        if (typeof effort === 'string' && !efforts.includes(effort)) {
          efforts.push(effort);
        }
      }
    }
  }
  return [AUTO_LITERAL, ...efforts];
}

/**
 * Effort options for the implementation target: the chosen model's own efforts,
 * or the target runtime's union while the model is `자동`. A model that declares
 * no `efforts` inherits its runner's list — the same fallback the detail panel's
 * `effortsOf` applies, without which a runner-level-only catalog (claude) offers
 * nothing but `auto`.
 *
 * @param {any} catalog
 * @param {string|undefined} runtime
 * @param {string|undefined} model
 * @returns {string[]}
 */
export function implEffortOptions(catalog, runtime, model) {
  return effortUnion(
    catalog,
    runtime,
    model,
    (entry, model_entry, name, runner) => {
      // An agy id carries its effort; a non-workflow agy id offers none.
      if (runner === 'agy') {
        const pair = agyWorkflowPair(name);
        return pair ? [pair.effort] : [];
      }
      return isRecord(model_entry) && Array.isArray(model_entry.efforts)
        ? model_entry.efforts
        : entry.efforts;
    }
  );
}

/**
 * Effort options for the OUTER Worker leg, whose vocabulary is its own key:
 * `orchestration_efforts` when the model declares it, then the implementation
 * `efforts`, then the runner's list (`orchestrationEffortsOf`). The dialog's
 * orchestration effort row and the runtime-filter reset both read this, so a
 * value can never survive a list that no longer offers it.
 *
 * @param {any} catalog
 * @param {string|null|undefined} runtime
 * @param {string|null|undefined} model
 * @returns {string[]}
 */
export function orchestrationEffortOptions(catalog, runtime, model) {
  return effortUnion(catalog, runtime, model, (entry, model_entry) => {
    if (
      isRecord(model_entry) &&
      Array.isArray(model_entry.orchestration_efforts)
    ) {
      return model_entry.orchestration_efforts;
    }
    return isRecord(model_entry) && Array.isArray(model_entry.efforts)
      ? model_entry.efforts
      : entry.efforts;
  });
}

/**
 * Keep all controller models available while runtime inherits or stays open.
 *
 * @param {any} catalog
 * @param {string|null|undefined} runtime
 * @returns {string[]}
 */
export function orchestrationModelOptions(catalog, runtime) {
  const pairs = runnerModels(catalog);
  const selected =
    runtime && runtime !== 'auto'
      ? pairs.filter(([runner]) => runner === runtime)
      : pairs;
  return selected.flatMap(([, models]) => models);
}

/**
 * Drop the implementation model/effort a newly chosen delegation target cannot
 * run, so one edit saves one coherent triple.
 *
 * Unlike the detail panel's `normalizeImplTarget`, an UNKNOWN effective runtime
 * changes nothing: this layer is the workspace default, where a model without a
 * runtime is legal by contract (the kv model's runtime is DERIVED from the
 * catalog), so an unjudgeable target is "cannot judge", not "illegal". `auto`
 * derives no provider either — only an exact model token does, so `auto` narrows
 * effort to that model's list and narrows nothing at all while the model is
 * `auto`.
 *
 * @param {{ impl_runtime?: string, impl_model?: string, impl_effort?: string }} target
 * @param {any} catalog
 * @returns {{ impl_runtime: string|undefined, impl_model: string|undefined, impl_effort: string|undefined }}
 */
export function narrowImplTarget(target, catalog) {
  const narrowed = {
    impl_runtime: target?.impl_runtime,
    impl_model: target?.impl_model,
    impl_effort: target?.impl_effort
  };
  if (narrowed.impl_runtime === AUTO_LITERAL) {
    if (!narrowed.impl_model || narrowed.impl_model === AUTO_LITERAL) {
      return narrowed;
    }
    if (
      narrowed.impl_effort &&
      !implEffortOptions(catalog, AUTO_LITERAL, narrowed.impl_model).includes(
        narrowed.impl_effort
      )
    ) {
      narrowed.impl_effort = undefined;
    }
    return withAgyIdEffort(narrowed);
  }
  const effective_runtime =
    narrowed.impl_runtime === 'claude' ||
    narrowed.impl_runtime === 'codex' ||
    narrowed.impl_runtime === 'agy'
      ? narrowed.impl_runtime
      : null;
  if (!effective_runtime) {
    return narrowed;
  }
  if (
    narrowed.impl_model &&
    !implModelOptions(catalog, effective_runtime).includes(narrowed.impl_model)
  ) {
    narrowed.impl_model = undefined;
  }
  if (
    narrowed.impl_effort &&
    !implEffortOptions(
      catalog,
      effective_runtime,
      narrowed.impl_model || AUTO_LITERAL
    ).includes(narrowed.impl_effort)
  ) {
    narrowed.impl_effort = undefined;
  }
  return withAgyIdEffort(narrowed);
}

/**
 * An agy id names its effort, so the effort slot follows the id; the server's
 * split refuses a different explicit effort (`agy_effort_conflict`).
 *
 * @param {{ impl_runtime: string|undefined, impl_model: string|undefined, impl_effort: string|undefined }} target
 * @returns {{ impl_runtime: string|undefined, impl_model: string|undefined, impl_effort: string|undefined }}
 */
function withAgyIdEffort(target) {
  const pair = agyWorkflowPair(target.impl_model);
  return pair ? { ...target, impl_effort: pair.effort } : target;
}

/**
 * Speed tiers one catalog runner offers, unioned over its models. A model that
 * declares no `speed_tiers` counts as Standard only — the same conservative
 * default the server catalog applies (`modelSpeedTiers`).
 *
 * @param {any} catalog
 * @param {string} runtime
 * @returns {string[]}
 */
function runnerSpeedTiers(catalog, runtime) {
  const entry =
    isRecord(catalog) && isRecord(catalog.runners)
      ? catalog.runners[runtime]
      : null;
  if (!isRecord(entry) || !isRecord(entry.models)) {
    return [];
  }
  /** @type {string[]} */
  const tiers = [];
  for (const model_entry of Object.values(entry.models)) {
    const declared =
      isRecord(model_entry) && Array.isArray(model_entry.speed_tiers)
        ? model_entry.speed_tiers
        : ['default'];
    for (const tier of declared) {
      if (typeof tier === 'string' && !tiers.includes(tier)) {
        tiers.push(tier);
      }
    }
  }
  return tiers;
}

/**
 * The runner a row's stored values name: an explicit runtime when it is
 * concrete, otherwise the runner owning the exact model token (matched on the
 * catalog's model NAME or its `id`, the same derivation `deriveModelRuntime`
 * uses). `auto` names no provider, so it derives nothing.
 *
 * @param {any} catalog
 * @param {{ runtime?: string|null, model?: string|null }} row
 * @returns {string|null}
 */
export function rowRunner(catalog, row) {
  const runtime = row?.runtime;
  if (
    typeof runtime === 'string' &&
    runtime.length > 0 &&
    runtime !== AUTO_LITERAL
  ) {
    return runtime;
  }
  const model = row?.model;
  if (
    typeof model !== 'string' ||
    model.length === 0 ||
    model === AUTO_LITERAL
  ) {
    return null;
  }
  for (const [runner, entry] of Object.entries(
    isRecord(catalog) && isRecord(catalog.runners) ? catalog.runners : {}
  )) {
    if (!isRecord(entry) || !isRecord(entry.models)) {
      continue;
    }
    for (const [name, model_entry] of Object.entries(entry.models)) {
      if (
        name === model ||
        (isRecord(model_entry) && model_entry.id === model)
      ) {
        return runner;
      }
    }
  }
  return null;
}

/**
 * Whether a `속도` row belongs on screen. The catalog decides: a row is drawn
 * only when its effective runner publishes two or more `speed_tiers`, so no
 * runner name is written into this rule (UI-7yh2 §3.4). A row whose runner
 * cannot be derived is hidden rather than guessed.
 *
 * @param {any} catalog
 * @param {{ runtime?: string|null, model?: string|null }} row
 * @returns {boolean}
 */
export function speedVisible(catalog, row) {
  const runner = rowRunner(catalog, row);
  if (runner === null) {
    return false;
  }
  return runnerSpeedTiers(catalog, runner).length >= 2;
}

/**
 * A preset save validates fast against a named model before the runner.
 *
 * @param {any} catalog
 * @param {{ runtime?: string, model?: string }} row
 * @returns {ReadonlyArray<string>}
 */
export function presetSpeedOptions(catalog, row) {
  const model_runner = rowRunner(catalog, { model: row.model });
  if (model_runner !== null) {
    const entry = Object.entries(catalog.runners[model_runner].models).find(
      ([name, model]) => name === row.model || model?.id === row.model
    )?.[1];
    return entry?.speed_tiers?.includes('fast') ? IMPL_SPEEDS : ['default'];
  }
  return speedVisible(catalog, row) ? IMPL_SPEEDS : ['default'];
}

/**
 * Speed controls for configured stages in the currently edited runtime.
 *
 * @param {string} runtime
 * @param {Record<string,string>} values
 * @param {any} catalog
 * @param {(reviewer:string) => string|null} modelToken
 */
export function sessionReviewSpeedVisibility(
  runtime,
  values,
  catalog,
  modelToken
) {
  /** @type {Record<string,boolean>} */
  const visibility = {};
  for (const stage of ['spec', 'plan']) {
    const prefix = `${runtime}_${stage}_review_`;
    const reviewer = values[prefix + 'model'];
    if (reviewer) {
      visibility[prefix + 'speed'] = presetSpeedOptions(catalog, {
        model: modelToken(reviewer) || undefined
      }).includes('fast');
    }
  }
  return visibility;
}

/**
 * The orchestration runtime choices, in catalog order. There is no `전체`
 * option: the row picks ONE provider and the model list follows it.
 *
 * @param {any} catalog
 * @returns {string[]}
 */
export function orchestrationRuntimeOptions(catalog) {
  return runnerModels(catalog).map(([runner]) => runner);
}

/**
 * The runtime the orchestration row starts on: the runner of the STORED
 * orchestration model, or of the projection's default model while nothing is
 * stored. An undecidable catalog yields the first offered runner, and an empty
 * catalog `null`.
 *
 * @param {any} catalog
 * @param {string|null|undefined} model - Stored `orchestration_model`.
 * @param {string|null|undefined} fallback_model - The projection default model.
 * @returns {string|null}
 */
export function orchestrationRuntimeInitial(catalog, model, fallback_model) {
  const stored = rowRunner(catalog, { model: model ?? null });
  if (stored !== null) {
    return stored;
  }
  const projected = rowRunner(catalog, { model: fallback_model ?? null });
  if (projected !== null) {
    return projected;
  }
  return orchestrationRuntimeOptions(catalog)[0] ?? null;
}

/**
 * Korean labels for every key a preset diff can name — the same vocabulary the
 * dialog's own rows use. The quick_fix half keeps its prefix so a diff row is
 * never mistaken for the general profile's row of the same name.
 *
 * @type {Record<string, string>}
 */
export const PRESET_DIFF_LABELS = {
  spec_review_model: '스펙 리뷰어',
  spec_review_effort: '스펙 리뷰 effort',
  spec_review_speed: '스펙 리뷰 속도',
  plan_review_model: '계획 리뷰어',
  plan_review_effort: '계획 리뷰 effort',
  plan_review_speed: '계획 리뷰 속도',
  impl_review_model: '구현 리뷰어',
  impl_review_effort: '구현 리뷰 effort',
  impl_review_speed: '구현 리뷰 속도',
  impl_runtime: '위임 대상',
  impl_model: '구현 모델',
  impl_effort: '구현 effort',
  impl_speed: '구현 속도',
  impl_dispatch: '실행 방식',
  orchestration_runtime: '총괄 런타임',
  orchestration_model: '워커 모델',
  orchestration_effort: '워커 effort',
  orchestration_speed: '워커 속도'
};

/**
 * Exactly the canonical keys one profile's apply replaces, in declaration
 * order. A general apply writes its seven kv keys and the three queue
 * orchestration keys; a quick fix apply writes all eleven of its keys, because
 * `impl_dispatch` IS a contract-allowed global there (design §4).
 *
 * @param {unknown} applies_to
 * @returns {ReadonlyArray<string>}
 */
function presetDiffKeysFor(applies_to) {
  return normalizeAppliesTo(applies_to) === 'quick_fix'
    ? QUICK_FIX_PRESET_KEYS
    : [...GENERAL_PRESET_KV_KEYS, ...ORCHESTRATION_KEYS];
}

/**
 * Declared keys of one profile that its apply does NOT write. In the general
 * profile `impl_dispatch` is `user_write_only` and `workflow_mode`
 * have no preset layer at all; the quick_fix profile writes every key it may
 * carry, so its list is empty.
 *
 * @param {unknown} applies_to
 * @returns {string[]}
 */
function presetIgnoredKeysFor(applies_to) {
  const profile = normalizeAppliesTo(applies_to);
  const diff_keys = presetDiffKeysFor(profile);
  const declared =
    profile === 'quick_fix'
      ? [...QUICK_FIX_PRESET_KEYS]
      : [...GENERAL_PRESET_KEYS, ...WORKSPACE_KV_KEYS];
  return declared.filter(
    (key, index, list) =>
      list.indexOf(key) === index && !diff_keys.includes(key)
  );
}

/**
 * The value list a preset save may store for each enumerated canonical key.
 * A stored kv value outside these lists would make the preset write refuse
 * the whole set (UI-6o70); `agy`/`neon` joined the lists in UI-ufgo.
 */
const PRESET_WRITE_VALUES = Object.freeze({
  impl_runtime: IMPL_RUNTIMES,
  impl_review_model: [...REVIEW_STEP_MODELS, AUTO_LITERAL]
});

/**
 * Drop the values a preset write cannot store, so a save keeps every other
 * key instead of failing as a whole (UI-6o70).
 *
 * @param {Record<string, string>} settings - Canonical preset settings.
 * @returns {Record<string, string>}
 */
export function writablePresetSettings(settings) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(settings)) {
    if (LEGACY_REVIEW_KEYS.includes(key) || SESSION_REVIEW_KEYS.includes(key)) {
      continue;
    }
    const allowed = Object.hasOwn(PRESET_WRITE_VALUES, key)
      ? PRESET_WRITE_VALUES[
          /** @type {keyof typeof PRESET_WRITE_VALUES} */ (key)
        ]
      : null;
    if (allowed === null || allowed.includes(value)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Preview what applying a preset would change, key by key.
 *
 * The comparison set is the one the SERVER replaces for that profile, not the
 * workspace kv list: a key the apply preserves must never be previewed as
 * cleared, and the other profile's keys are preserved by construction.
 *
 * @param {Record<string, string>} current - `executionDraftSettings()` of the
 * same profile, in canonical names.
 * @param {Record<string, string>} preset - `preset.settings` (sparse).
 * @param {unknown} [applies_to] - The preset's profile; `general` by default.
 * @returns {{ rows: PresetDiffRow[], ignored_keys: string[] }}
 */
export function buildPresetDiff(current, preset, applies_to = 'general') {
  const before_values = isRecord(current) ? current : {};
  const after_values = isRecord(preset) ? joinAgyWorkflowModels(preset) : {};
  const diff_keys = presetDiffKeysFor(applies_to);
  /** @type {PresetDiffRow[]} */
  const rows = [];
  for (const key of diff_keys) {
    const before = before_values[key] ?? null;
    const after = after_values[key] ?? null;
    if (before === after) {
      continue;
    }
    rows.push({
      key,
      label: PRESET_DIFF_LABELS[key] || key,
      before,
      after,
      kind: before === null ? 'added' : after === null ? 'removed' : 'changed'
    });
  }
  /** @type {string[]} */
  const ignored_keys = [];
  for (const key of [
    ...presetIgnoredKeysFor(applies_to),
    ...Object.keys(after_values)
  ]) {
    if (
      !diff_keys.includes(key) &&
      !ignored_keys.includes(key) &&
      Object.hasOwn(after_values, key)
    ) {
      ignored_keys.push(key);
    }
  }
  return { rows, ignored_keys };
}

/**
 * Build labels for the dialog's own layer: it edits the workspace-global values
 * directly, so its unset option names the result without naming a layer.
 * Dependent selectors remain in the draft and immediately affect that label.
 *
 * @param {string} key
 * @param {ReadonlyArray<string>} choices
 * @param {Record<string, string|null|undefined>} draft
 * @param {Record<string, any>|null|undefined} execution_defaults
 * @param {Record<string, any>|null|undefined} runner_catalog
 * @param {Record<string, string|null|undefined>} [resolution_draft] - Values the
 * OTHER keys resolve against when the session draft is not the whole workspace
 * layer; `draft` stays the edited and saved source.
 * @param {string|null} [route]
 * @param {ReadonlyArray<string>} [hidden_choices] - Choices the model
 * visibility filter removed; a stored one reads `(비활성)`.
 * @returns {{ unset_label: string, full_value: string|null, unavailable: boolean, disabled: boolean, options: Array<{ value: string, label: string, full_value: string|null }> }}
 */
export function buildExecutionOptionView(
  key,
  choices,
  draft,
  execution_defaults,
  runner_catalog,
  resolution_draft,
  route = null,
  hidden_choices = []
) {
  if (SESSION_REVIEW_KEYS.includes(key)) {
    const stored = draft[key];
    const supported = key.endsWith('_speed')
      ? choices
      : reviewChoices(key, choices, execution_defaults?.review_auto);
    const options =
      stored && !supported.includes(stored)
        ? [stored, ...supported]
        : supported;
    const model_key = key.replace(/_(effort|speed)$/, '_model');
    return {
      unset_label: key === model_key ? '시작할 때 묻기' : '기본값',
      full_value: null,
      unavailable: false,
      disabled:
        key !== model_key && ['self', 'skip'].includes(draft[model_key] || ''),
      options: options.map((value) => ({
        value,
        label:
          value === 'auto'
            ? key === model_key
              ? REVIEWER_OPTION_LABELS.auto
              : '자동(auto)'
            : hidden_choices.includes(value)
              ? `${value} (비활성)`
              : value,
        full_value: value
      }))
    };
  }
  return buildOptionView({
    key,
    choices,
    hidden_choices,
    layer: 'global',
    global: draft,
    resolution_global: resolution_draft,
    execution_defaults,
    runner_catalog,
    route
  });
}

/**
 * Diff a draft against the values last read from the server.
 *
 * Only CHANGED keys are sent, and a key the draft dropped is sent as `null` —
 * the server's deletion request. `workflow_mode: 'standard'` is an ordinary
 * value here, never a deletion: it must be able to override a `fast_track`
 * workspace default when pinned, and to BE the workspace default itself.
 *
 * A `type: bool` key leaves the draft's marker representation here: checked
 * sends the JSON boolean the contract stores, unchecked sends the deletion
 * rather than a stored `false`, which the consumer reads identically.
 *
 * @param {Record<string, string>} baseline
 * @param {Record<string, string>} draft
 * @returns {Record<string, string|boolean|null>}
 */
export function buildSessionDefaultsPatch(baseline, draft) {
  /** @type {Record<string, string|boolean|null>} */
  const patch = {};
  for (const key of WORKSPACE_KV_KEYS) {
    if (LEGACY_REVIEW_KEYS.includes(key)) {
      continue;
    }
    const before = baseline?.[key];
    const after = draft?.[key];
    if (before === after) {
      continue;
    }
    if (SESSION_DEFAULT_BOOLEAN_KEYS.includes(key)) {
      patch[key] = after === BOOLEAN_DRAFT_ON ? true : null;
      continue;
    }
    patch[key] = typeof after === 'string' && after.length > 0 ? after : null;
  }
  return patch;
}

/**
 * Diff the Worker tab's six orchestration values. A session key offered here
 * is dropped rather than forwarded — the two storages are disjoint by contract.
 *
 * @param {Record<string, string|null>} baseline
 * @param {Record<string, string|null>} draft
 * @returns {Record<string, string|null>}
 */
export function buildOrchestrationPatch(baseline, draft) {
  /** @type {Record<string, string|null>} */
  const patch = {};
  for (const key of [...ORCHESTRATION_KEYS, ...QUICK_FIX_ORCHESTRATION_KEYS]) {
    const before = baseline?.[key] ?? null;
    const after = draft?.[key] ?? null;
    if (before === after) {
      continue;
    }
    patch[key] = typeof after === 'string' && after.length > 0 ? after : null;
  }
  return patch;
}
/**
 * Keep the edit-start revision until explicit adoption or a successful save.
 *
 * @param {{ value: string, revision: string|null, dirty: boolean }} draft
 * @param {{ value: string|null, revision: string|null }|null} common
 * @param {boolean} [force]
 */
export function adoptWorkerCommon(draft, common, force = false) {
  if (draft.dirty && !force) {
    return draft;
  }
  return {
    value: common?.value ?? '',
    revision: common?.revision ?? null,
    dirty: false
  };
}

/** @param {any} worker_url */
export function workerUrlMessage(worker_url) {
  if (!worker_url) {
    return '적용 주소를 확인할 수 없습니다 (서버 갱신 필요)';
  }
  if (worker_url.status !== 'ok') {
    return worker_url.error?.code === 'workspace_unavailable'
      ? '적용 주소를 확인할 수 없습니다 (저장소 설정 읽기 오류)'
      : '적용 주소를 확인할 수 없습니다 (주소 도우미 설치/실행 필요)';
  }
  /** @type {Record<string, string>} */
  const labels = {
    common: '공통 기본값',
    unset: '미설정'
  };
  return `${worker_url.effective_url ?? ''} · ${labels[worker_url.source]}`;
}
/** @param {any} warning */
export function workerUrlWarning(warning) {
  const code = typeof warning === 'string' ? warning : warning?.code;
  switch (code) {
    case 'common_invalid':
      return '공통 설정 형식이 잘못되어 공통값을 사용하지 않습니다';
    case 'common_unavailable':
      return '공통 설정을 읽지 못해 공통값을 사용하지 않습니다';
    default:
      return '주소 설정 경고가 있습니다';
  }
}
