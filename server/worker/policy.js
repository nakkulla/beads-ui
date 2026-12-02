/**
 * Worker exec settings — resolution order.
 *
 * The three ORCHESTRATION keys (orchestration_model / orchestration_effort /
 * orchestration_speed) resolve bead metadata > workspace queue value > final
 * fallback, and invalid values fail closed — except a workspace speed under a
 * bead model that does not support it, which reads as `default`. Their only consumer is this
 * launcher, which passes them as CLI flags.
 *
 * The twelve SESSION keys (the three review model/effort/speed step
 * triples and the linked impl_runtime / impl_model / impl_effort target) resolve
 * from bead metadata ALONE here. Their workspace layer moved to
 * `bd kv workflow_session_defaults`, which the session's own workflow skill
 * reads (spec §A) — so an interactive session gets the same defaults a Worker
 * session does, and no stale copy of a default is written onto a Bead. An
 * invalid linked implementation target still blocks dispatch instead of
 * silently demoting. The final fallback is `opus` for orchestration_model
 * (worker-orchestration-model-default-opus), `default` for orchestration_speed,
 * and unset for the other 13 keys.
 *
 * The single `review_model` key is retired (dotfiles-mqcj): it is neither read
 * nor used to seed the per-step keys, so a bead still carrying it resolves the
 * same as one that never had it.
 *
 * The `merge_policy`/`drift_policy` axis is retired with the merge axis
 * (worker-phase2 §2): every session is PR-stop by construction and drift
 * behaviour is fixed at the contract default (auto_rereview), so neither is a
 * per-dispatch choice any more.
 *
 * The runner is NOT a separate axis either — it is DERIVED from the resolved
 * `orchestration_model` through the catalog's globally-unique model names
 * (worker-multi-provider-runner §C). That derivation also fixes the effort
 * vocabulary, which is per-model and therefore only knowable after the model
 * resolves.
 *
 * @import { ResolvedCatalog } from './runner-catalog.js'
 */
import {
  REVIEW_EFFORTS,
  REVIEW_SPEEDS,
  STORED_PLAN_REVIEW_MODELS,
  STORED_REVIEW_STEP_MODELS,
  validateImplSettings
} from './exec-enums.js';
import {
  modelOrchestrationEfforts,
  modelRunner,
  modelSpeedTiers
} from './runner-catalog.js';
import { dispatchCatalog } from './runner/index.js';

/**
 * Hardcoded final fallback for `orchestration_model`: what dispatch runs when
 * NEITHER the bead metadata NOR the workspace-global default resolves. Unlike
 * the global layer this never lands in `stamped_keys` — a constant carries no
 * information worth writing back to every bead's metadata.
 *
 * MIRROR: app/views/detail-panel/exec-settings.js DEFAULT_LABELS.
 */
export const ORCHESTRATION_MODEL_FALLBACK = 'opus';

/**
 * Catalog for callers that pass no `catalog`: the process-wide DISPATCH catalog
 * (builtin + `[runner]` config overrides + the listed agy ids), the same one
 * `createRunner` resolves through (impl review 2026-08-10 finding 1). A
 * builtin-only default here would let the store accept and the UI offer a
 * config-added model that dispatch then silently demotes to `opus`/claude.
 *
 * The only caller is the launch path, so a Bead whose `model` names a listed
 * agy id launches on agy even though no picker offers agy yet (UI-h0hwo Phase
 * 2); the queue values it merges are still filtered through the runtime
 * catalog, which carries no agy.
 *
 * @returns {ResolvedCatalog}
 */
function defaultCatalog() {
  return dispatchCatalog();
}

/**
 * @param {ReadonlyArray<string>} allowed
 * @param {unknown} value
 * @returns {value is string}
 */
function isEnum(allowed, value) {
  return typeof value === 'string' && allowed.includes(value);
}

/**
 * Pick a runner-independent SESSION enum value. Only the Bead layer is read:
 * the workspace default for every session key now lives in `bd kv`
 * (`workflow_session_defaults`) and is resolved by the session's own workflow
 * skill, not by the worker (spec §A/§C.3). A value the Bead does not carry
 * simply passes through to the layers below this process.
 *
 * @param {ReadonlyArray<string>} allowed
 * @param {unknown} beadVal
 * @returns {string|undefined}
 */
function pickBead(allowed, beadVal) {
  return isEnum(allowed, beadVal) ? /** @type {string} */ (beadVal) : undefined;
}

/**
 * Resolve an outer launch setting without treating an explicit incompatible
 * Bead or workspace value as absent. Dispatch must stop rather than silently
 * changing a requested model, effort, or speed to a lower-precedence value.
 *
 * The three orchestration keys keep their workspace layer: their only consumer
 * is this launcher, which passes them as CLI flags, so the value never needs to
 * reach the Bead's metadata.
 *
 * @param {ReadonlyArray<string>} allowed
 * @param {unknown} beadVal
 * @param {unknown} globalVal
 * @param {string|undefined} fallback
 * @returns {{ value: string|undefined, invalid: boolean }}
 */
function pickOuterFailClosed(allowed, beadVal, globalVal, fallback) {
  if (beadVal !== undefined) {
    return {
      value: isEnum(allowed, beadVal) ? beadVal : fallback,
      invalid: !isEnum(allowed, beadVal)
    };
  }
  if (globalVal !== undefined) {
    if (!isEnum(allowed, globalVal)) {
      return { value: fallback, invalid: true };
    }
    return { value: globalVal, invalid: false };
  }
  return { value: fallback, invalid: false };
}

/**
 * Infer a known model-only implementation runtime before merging a layer with
 * lower-precedence values. This prevents a lower preset runtime from changing
 * the provider implied by a Bead model.
 *
 * @param {{ impl_runtime?: unknown, impl_model?: unknown, impl_effort?: unknown }} layer
 * @param {ResolvedCatalog} catalog
 * @returns {{ values: Record<string, unknown>, inferred: boolean }}
 */
function normalizeImplLayer(layer, catalog) {
  /** @type {Record<string, unknown>} */
  const values = {};
  if (typeof layer.impl_runtime === 'string') {
    values.impl_runtime = layer.impl_runtime;
  }
  if (typeof layer.impl_model === 'string') {
    values.impl_model = layer.impl_model;
  }
  if (typeof layer.impl_effort === 'string') {
    values.impl_effort = layer.impl_effort;
  }
  const validation = validateImplSettings(values, {
    catalog,
    active_writer: false
  });
  if (
    validation.ok &&
    validation.inferred &&
    typeof validation.impl_runtime === 'string'
  ) {
    values.impl_runtime = validation.impl_runtime;
  }
  return { values, inferred: validation.ok && validation.inferred };
}

/**
 * @typedef {{
 *   model?: unknown,
 *   effort?: unknown,
 *   orchestration_speed?: unknown,
 *   spec_review_model?: unknown,
 *   spec_review_effort?: unknown,
 *   spec_review_speed?: unknown,
 *   impl_review_model?: unknown,
 *   impl_review_effort?: unknown,
 *   impl_review_speed?: unknown,
 *   plan_review_model?: unknown,
 *   plan_review_effort?: unknown,
 *   plan_review_speed?: unknown,
 *   impl_runtime?: unknown,
 *   impl_model?: unknown,
 *   impl_effort?: unknown
 * }} ExecBeadLayer
 * @typedef {{
 *   orchestration_model?: unknown,
 *   orchestration_effort?: unknown,
 *   orchestration_speed?: unknown
 * }} ExecDefaultsLayer
 */

/**
 * Resolve the 15 exec settings for one dispatch, plus the runner they imply
 * (worker-global-exec-defaults; worker-multi-provider-runner §C; dotfiles-mqcj).
 *
 * The three orchestration keys resolve bead metadata > workspace queue value >
 * final fallback; the twelve session keys resolve from bead metadata alone and
 * pass through to the session's own `bd kv` / harness layers when absent.
 * `orchestration_model` alone has a hardcoded final fallback (`opus`) and
 * therefore never resolves to undefined; speed finally falls back to `default`
 * and the other 13 keys still end at unset.
 *
 * The implementation runtime/model/effort group is validated as a unit.
 * Model-only legacy metadata infers a known model's provider read-only; a
 * provider mismatch, unknown model, or illegal effort produces
 * `invalid_reason` rather than silently selecting a lower-layer value.
 *
 * The returned `runner` is the reverse lookup of the resolved orchestration
 * model, never an independently-set key. A model no registered runner owns
 * yields `runner: null` and `invalid_reason: 'unknown_runner'` — never a
 * silent Claude fallback (UI-6o70), which would run the work on an account and
 * model nobody chose. The nine review keys are plain enum picks over the
 * stored vocabularies (a durable `neon` reads back) — their consumer is the
 * workflow skill inside the session, not the worker launcher — with
 * `plan_review_model` on the narrower vocabulary.
 *
 * `stamped_keys` is always EMPTY: no dispatch copies a resolved default onto a
 * Bead any more. It is retained so terminal cleanup of attempts recorded before
 * this change still reverts their durable stamps.
 *
 * The `bead` argument uses the BeadSnapshot field names (`model`/`effort` for
 * orchestration, the metadata name for everything else); `defaults` carries the
 * three orchestration values stored on the workspace queue.
 *
 * @param {{
 *   bead?: ExecBeadLayer | null,
 *   defaults?: ExecDefaultsLayer | null,
 *   catalog?: ResolvedCatalog
 * }} input
 * @returns {{
 *   orchestration_model: string,
 *   orchestration_effort: string|undefined,
 *   orchestration_speed: string,
 *   runner: string|null,
 *   spec_review_model: string|undefined,
 *   spec_review_effort: string|undefined,
 *   spec_review_speed: string|undefined,
 *   impl_review_model: string|undefined,
 *   impl_review_effort: string|undefined,
 *   impl_review_speed: string|undefined,
 *   plan_review_model: string|undefined,
 *   plan_review_effort: string|undefined,
 *   plan_review_speed: string|undefined,
 *   impl_runtime: string|undefined,
 *   impl_runtime_inferred: boolean,
 *   impl_model: string|undefined,
 *   impl_effort: string|undefined,
 *   invalid_reason: string|undefined,
 *   stamped_keys: string[]
 * }}
 */
export function resolveExecSettings(input) {
  const bead = (input && input.bead) || {};
  const defaults = (input && input.defaults) || {};
  const catalog = (input && input.catalog) || defaultCatalog();
  const model_names = Object.keys(catalog.model_index);
  /**
   * Always empty. The pre-spawn stamp existed only to deliver workspace
   * defaults for the twelve session keys into Bead metadata; `bd kv` now reaches
   * interactive and Worker sessions alike, so nothing is copied onto a Bead at
   * dispatch (spec §C.4). The field itself stays so attempts recorded before
   * this change still revert their durable stamps.
   *
   * @type {string[]}
   */
  const stamped_keys = [];

  const model_pick = pickOuterFailClosed(
    model_names,
    bead.model,
    defaults.orchestration_model,
    ORCHESTRATION_MODEL_FALLBACK
  );
  const orchestration_model = model_pick.value ?? ORCHESTRATION_MODEL_FALLBACK;
  const runner = modelRunner(catalog, orchestration_model);
  const model_efforts = modelOrchestrationEfforts(catalog, orchestration_model);
  // A model with no effort vocabulary (an agy id carries its effort in the
  // name) takes no effort at all, so a workspace effort chosen for another
  // model is not a reason to refuse it.
  const effort_pick =
    model_pick.invalid || model_efforts.length === 0
      ? { value: undefined, invalid: false }
      : pickOuterFailClosed(
          model_efforts,
          bead.effort,
          defaults.orchestration_effort,
          undefined
        );
  const orchestration_effort = effort_pick.value;
  const speed_tiers = modelSpeedTiers(catalog, orchestration_model);
  // A workspace speed was chosen for the workspace model. Under a bead model it
  // applies only where that model supports it, so an unsupported inherited
  // speed reads as `default` instead of refusing the dispatch (UI-kjb1r).
  const inherited_speed_unsupported =
    bead.model !== undefined &&
    bead.orchestration_speed === undefined &&
    defaults.orchestration_speed !== undefined &&
    !isEnum(speed_tiers, defaults.orchestration_speed);
  const speed_pick =
    model_pick.invalid || inherited_speed_unsupported
      ? { value: 'default', invalid: false }
      : pickOuterFailClosed(
          speed_tiers,
          bead.orchestration_speed,
          defaults.orchestration_speed,
          'default'
        );
  const orchestration_speed = speed_pick.invalid
    ? typeof bead.orchestration_speed === 'string'
      ? bead.orchestration_speed
      : typeof defaults.orchestration_speed === 'string'
        ? defaults.orchestration_speed
        : 'default'
    : (speed_pick.value ?? 'default');
  const spec_review_model = pickBead(
    STORED_REVIEW_STEP_MODELS,
    bead.spec_review_model
  );
  const spec_review_effort = pickBead(REVIEW_EFFORTS, bead.spec_review_effort);
  const spec_review_speed = pickBead(REVIEW_SPEEDS, bead.spec_review_speed);
  const plan_review_model = pickBead(
    STORED_PLAN_REVIEW_MODELS,
    bead.plan_review_model
  );
  const plan_review_effort = pickBead(REVIEW_EFFORTS, bead.plan_review_effort);
  const plan_review_speed = pickBead(REVIEW_SPEEDS, bead.plan_review_speed);
  const impl_review_model = pickBead(
    STORED_REVIEW_STEP_MODELS,
    bead.impl_review_model
  );
  const impl_review_effort = pickBead(REVIEW_EFFORTS, bead.impl_review_effort);
  const impl_review_speed = pickBead(REVIEW_SPEEDS, bead.impl_review_speed);
  const bead_impl = normalizeImplLayer(bead, catalog);
  const impl_validation = validateImplSettings(bead_impl.values, {
    catalog,
    active_writer: false,
    controller_runtime: runner ?? undefined
  });
  const impl_runtime = impl_validation.ok
    ? impl_validation.impl_runtime
    : undefined;
  const impl_runtime_inferred =
    impl_validation.ok && (bead_impl.inferred || impl_validation.inferred);
  const impl_model =
    impl_validation.ok && typeof bead_impl.values.impl_model === 'string'
      ? bead_impl.values.impl_model
      : undefined;
  const impl_effort =
    impl_validation.ok && typeof bead_impl.values.impl_effort === 'string'
      ? bead_impl.values.impl_effort
      : undefined;

  return {
    orchestration_model,
    orchestration_effort,
    orchestration_speed,
    runner,
    spec_review_model,
    spec_review_effort,
    spec_review_speed,
    plan_review_model,
    plan_review_effort,
    plan_review_speed,
    impl_review_model,
    impl_review_effort,
    impl_review_speed,
    impl_runtime,
    impl_runtime_inferred,
    impl_model,
    impl_effort,
    invalid_reason: model_pick.invalid
      ? 'invalid_orchestration_model'
      : runner === null
        ? 'unknown_runner'
        : effort_pick.invalid
          ? 'illegal_orchestration_effort'
          : speed_pick.invalid
            ? 'illegal_orchestration_speed'
            : impl_validation.ok
              ? undefined
              : impl_validation.reason,
    stamped_keys
  };
}
