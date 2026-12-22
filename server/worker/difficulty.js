import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseDescriptionScope } from './artifact-scope.js';
import { classificationOf } from './assignment-contract.js';
import { controllerAxes, isAutomatic } from './controller-assignment.js';
import {
  ORCHESTRATION_KEYS,
  QUICK_FIX_LANE_MAP,
  REVIEW_SPEEDS,
  inferImplRuntime,
  validateImplPresetSettings,
  validateOrchestrationPin
} from './exec-enums.js';
import { provenanceMatches } from './execution-defaults.js';
import { resolveExecSettings } from './policy.js';
import { implementationReviewForResume } from './review-selection.js';

/** @param {string} value */
export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

// Both the worker and the installed selector must understand the same projection.
function installedContract() {
  try {
    const dir = new URL('../../generated/contracts/', import.meta.url);
    const raw = readFileSync(new URL('issue-difficulty.json', dir), 'utf8');
    const pin = JSON.parse(
      readFileSync(new URL('issue-difficulty.provenance.json', dir), 'utf8')
    );
    const projection = JSON.parse(raw);
    const contract = projection.issue_difficulty;
    if (
      projection.schema_version !== 1 ||
      contract.version !== 1 ||
      pin.source_repo !== 'dotfiles' ||
      pin.source_path !== 'generated/contracts/issue-difficulty.json' ||
      !provenanceMatches(pin, Buffer.from(raw), digest(raw))
    ) {
      return null;
    }
    const tool = realpathSync(
      path.join(homedir(), '.codex/skills', contract.tool)
    );
    const installed = path.resolve(
      path.dirname(tool),
      '../../../../../..',
      pin.source_path
    );
    return readFileSync(installed, 'utf8') === raw ? { contract, tool } : null;
  } catch {
    return null;
  }
}
export const installation = installedContract();

/** @param {any} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {any} row */
export function inputRevision(row) {
  const md = row?.metadata || {};
  if (md.shared_spec !== undefined) {
    const ref = md.shared_spec;
    const group = row.shared_group;
    if (!isObject(ref) || typeof ref.task !== 'string' || row.shared_error) {
      return null;
    }
    // A non-owner has no registration ledger. Only its validated member
    // revision can identify this task when the group's current revision moved.
    const member =
      group?.shared_spec_version === 1 &&
      group.owner === ref.owner &&
      group.origin === ref.origin &&
      Array.isArray(group.members)
        ? group.members.find(
            (/** @type {any} */ item) =>
              item?.id === row.id &&
              item.anchor === ref.task &&
              item.status !== 'unknown'
          )
        : null;
    const registered = md.shared_registration?.members?.[ref.task];
    const revision =
      member?.revision ??
      (registered?.id === row.id ? registered?.revision : null);
    return typeof revision === 'string' && /^[0-9a-f]{40}$/u.test(revision)
      ? revision
      : null;
  }
  if (
    md.route === 'quick_fix' &&
    parseDescriptionScope(row.description)?.length
  ) {
    return digest(row.description).slice(0, 12);
  }
  if (
    ['spec_backed', 'full_plan'].includes(md.route) &&
    row.spec_id &&
    typeof md.spec_review === 'string'
  ) {
    const sha = /^[\w.:+-]+@([a-f0-9]{40})$/u.exec(md.spec_review)?.[1];
    if (sha) {
      return sha;
    }
  }
  // A user-confirmed JEV request can also target a legacy issue without a
  // published design. Only its explicit proposal may match this revision.
  return typeof row?.title === 'string' && row.title
    ? digest(
        JSON.stringify([
          row.title,
          row.description || '',
          row.acceptance_criteria || ''
        ])
      )
    : null;
}

/** @param {any} value
 * @param {number} limit */
function validText(value, limit) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    Array.from(value).length <= limit &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
  );
}

/** Check consistency against the installed rubric without assigning a new grade.
 *
 * @param {any} record
 * @param {boolean} [manual]
 * @returns {boolean}
 */
export function validRecord(record, manual = false) {
  const contract = installation?.contract;
  if (!contract || !isObject(record)) {
    return false;
  }
  const schema = manual ? contract.manual : contract.record;
  if (
    !schema.required.every((/** @type {string} */ key) =>
      Object.hasOwn(record, key)
    ) ||
    !Object.keys(record).every(
      (key) => schema.required.includes(key) || schema.optional?.includes(key)
    ) ||
    typeof record.id !== 'string' ||
    !/^[0-9a-f]{32}$/u.test(record.id) ||
    typeof record.at !== 'string' ||
    !/(?:Z|[+-]\d\d:\d\d)$/u.test(record.at) ||
    !Number.isFinite(Date.parse(record.at)) ||
    !validText(record.revision, 160) ||
    ['task', 'model'].some(
      (key) => Object.hasOwn(record, key) && !validText(record[key], 160)
    )
  ) {
    return false;
  }
  const { minimum, axes, floors } = contract.rubric;
  const grade =
    typeof record.grade === 'string' && Object.hasOwn(minimum, record.grade);
  if (manual) {
    return (
      grade &&
      record.schema_version === contract.version &&
      record.source === schema.source
    );
  }
  const { scores } = record;
  if (
    !schema.source.includes(record.source) ||
    record.rubric_version !== contract.rubric.version ||
    !validText(record.reason, 512) ||
    !isObject(scores) ||
    Object.keys(scores).length !== Object.keys(axes).length ||
    !Object.keys(axes).every((key) => [0, 1, 2, null].includes(scores[key])) ||
    !Array.isArray(record.floors) ||
    new Set(record.floors).size !== record.floors.length ||
    !record.floors.every(
      (/** @type {any} */ key) =>
        typeof key === 'string' && Object.hasOwn(floors, key)
    )
  ) {
    return false;
  }
  const points = Object.values(scores);
  if (points.includes(null)) {
    return (
      record.status === 'pending' &&
      record.total === null &&
      record.grade === null
    );
  }
  const total = points.reduce((sum, value) => sum + value, 0);
  if (record.status !== 'rated' || !grade || record.total !== total) {
    return false;
  }
  const required = Math.max(
    total,
    ...record.floors.map(
      (/** @type {string} */ key) => minimum[floors[key].grade]
    )
  );
  return (
    minimum[record.grade] ===
    Math.max(
      ...Object.keys(minimum)
        .map((key) => minimum[key])
        .filter((value) => value <= required)
    )
  );
}

/** @param {any} row
 * @param {string|null} [revision]
 */
export function difficultyBead(row, revision = inputRevision(row)) {
  const md = isObject(row?.metadata) ? row.metadata : {};
  const manual = md.difficulty_manual;
  const ratings = md.issue_difficulty;
  const current = ratings?.current;
  const mode = md.difficulty_mode;
  const contract = installation?.contract;
  const history = Array.isArray(ratings?.history) ? ratings.history : [];
  const unsupported =
    !contract ||
    [ratings, manual, mode].some(
      (value) =>
        isObject(value) &&
        Object.hasOwn(value, 'schema_version') &&
        value.schema_version !== contract.version
    ) ||
    [current, ...history].some(
      (value) =>
        isObject(value) &&
        Object.hasOwn(value, 'rubric_version') &&
        value.rubric_version !== contract.rubric.version
    );
  const invalid =
    (mode !== undefined &&
      (!isObject(mode) ||
        mode.schema_version !== contract?.version ||
        !contract?.mode.mode.includes(mode.mode) ||
        Object.keys(mode).length !== contract.mode.required.length)) ||
    (manual !== undefined && !validRecord(manual, true)) ||
    (ratings !== undefined &&
      (!isObject(ratings) ||
        ratings.schema_version !== contract?.version ||
        Object.keys(ratings).length !== contract?.record_set.required.length ||
        !validRecord(current) ||
        !Array.isArray(ratings.history) ||
        !history.every((/** @type {any} */ entry) => validRecord(entry))));
  const stale =
    current &&
    (current.revision !== revision ||
      (current.source !== 'jev' &&
        (revision?.length === 64 ||
          current.task !== md.shared_spec?.task ||
          (current.source === 'quick_fix_ai') !== (md.route === 'quick_fix'))));
  const status = unsupported
    ? 'unsupported'
    : invalid
      ? 'read_error'
      : manual
        ? 'rated'
        : !revision
          ? 'unconfirmed'
          : !current
            ? 'unrated'
            : stale
              ? 'stale'
              : current.status;
  const effective = status === 'rated' ? manual || current : null;
  return {
    ...md,
    bead_id: row?.id,
    model: md.orchestration_model,
    effort: md.orchestration_effort,
    difficulty_input: {
      status,
      revision,
      mode: invalid || unsupported ? 'inherit' : mode?.mode || 'inherit',
      grade: effective?.grade,
      rating_source: effective?.source,
      classification:
        !invalid && !unsupported && !stale
          ? classificationOf(current?.classification)
          : undefined,
      ...(effective?.scores
        ? { scores: effective.scores, floors: effective.floors }
        : {}),
      ...(md.protected === true ||
      row?.protected === true ||
      current?.classification?.protected === true
        ? { protected: true }
        : {}),
      ...(md.transmission_allowed === false ||
      row?.transmission_allowed === false ||
      current?.classification?.transmission_allowed === false
        ? { transmission_allowed: false }
        : {}),
      rating_id: effective?.id
    }
  };
}

/** @param {any} presets
 * @param {string} id
 * @param {string} profile
 */
function compatiblePreset(presets, id, profile) {
  const preset = presets.presets.find(
    (/** @type {any} */ entry) =>
      entry.id === id && entry.applies_to === profile
  );
  return preset &&
    preset.compatible !== false &&
    validateImplPresetSettings(preset.settings, { applies_to: profile }).ok &&
    validateOrchestrationPin(preset.settings).ok
    ? preset
    : null;
}

/** @param {Record<string,string>} current
 * @param {Record<string,string>} patch
 * @param {any} presets
 * @param {any} queue
 */
export function mergePolicy(current, patch, presets, queue) {
  if (!installation || !patch || !Object.keys(patch).length) {
    return null;
  }
  const grades = Object.keys(installation.contract.rubric.minimum);
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (typeof value !== 'string') {
      return null;
    }
    if (key === 'mode') {
      if (!['fixed', 'effort', 'preset'].includes(value)) {
        return null;
      }
    } else if (key === 'fallback') {
      if (value && !grades.includes(value)) {
        return null;
      }
    } else {
      const match = /^(general|quick_fix)_([a-z]+)_(effort|preset)$/u.exec(key);
      if (!match || !grades.includes(match[2])) {
        return null;
      }
      const profile = match[1];
      const model =
        (profile === 'quick_fix' && queue.quick_fix_orchestration_model) ||
        queue.orchestration_model ||
        'opus';
      if (value && match[3] === 'preset') {
        const preset = compatiblePreset(presets, value, profile);
        if (
          !preset ||
          !validateOrchestrationPin({
            orchestration_model: model,
            ...preset.settings
          }).ok
        ) {
          return null;
        }
      }
      if (
        value &&
        match[3] === 'effort' &&
        !validateOrchestrationPin({
          orchestration_model: model,
          orchestration_effort: value
        }).ok
      ) {
        return null;
      }
    }
    if (value) {
      next[key] = value;
    } else {
      delete next[key];
    }
  }
  return next;
}

/** @param {any} bead
 * @param {Record<string,string>} defaults
 * @param {any} queue
 * @param {any} presets
 * @param {Record<string,any>|null} [session]
 */
export function resolveAssignment(
  bead,
  defaults,
  queue,
  presets,
  session = {}
) {
  const rating = bead.difficulty_input;
  const base = resolveExecSettings({ bead, defaults });
  if (!rating) {
    return base;
  }
  const axes = controllerAxes(bead, defaults, queue);
  const profile = bead.route === 'quick_fix' ? 'quick_fix' : 'general';
  const migrated =
    queue.assignment_profiles?.[profile] ||
    bead.orchestration_runtime ||
    bead.model === 'auto' ||
    bead.effort === 'auto';
  const legacy = !migrated && installation && rating.status !== 'unsupported';
  const policy = legacy ? queue.difficulty_policy || {} : {};
  const mode =
    legacy && rating.mode !== 'inherit' ? rating.mode : policy.mode || 'fixed';
  const grade =
    rating.grade ||
    (['unrated', 'pending'].includes(rating.status) ? policy.fallback : null);
  const key = profile + '_' + grade;
  const preset_id = policy[key + '_preset'];
  const effort = policy[key + '_effort'];
  const preset = preset_id && compatiblePreset(presets, preset_id, profile);
  const effort_only = mode === 'effort' || (mode === 'fixed' && !preset_id);
  /** @type {Record<string,string>} */
  const proposed = effort_only
    ? effort
      ? { orchestration_effort: effort }
      : {}
    : preset?.settings || {};
  const keys = [
    ...ORCHESTRATION_KEYS,
    ...(installation?.contract.execution.settings || [])
  ];
  /** @type {Record<string,string>} */
  const recommendation = {};
  /** @type {Record<string,string>} */
  const direct = {};
  /** @type {Record<string,string>} */
  const workspace = {};
  const quick_provider =
    profile === 'quick_fix'
      ? inferImplRuntime({ impl_model: session?.quick_fix_impl_model })
      : undefined;
  for (const k of keys) {
    const by_issue =
      k === 'orchestration_model'
        ? bead.model
        : k === 'orchestration_effort'
          ? bead.effort
          : bead[k];
    const value =
      defaults[k] ??
      (profile === 'quick_fix'
        ? session?.[QUICK_FIX_LANE_MAP[k]]
        : undefined) ??
      (k === 'impl_runtime' ? quick_provider : undefined) ??
      session?.[k];
    if (typeof by_issue === 'string') {
      direct[k] = by_issue;
    }
    if (typeof value === 'string') {
      workspace[k] = value;
    }
    if (
      typeof proposed[k] === 'string' &&
      !(k.startsWith('impl_review_') && proposed[k] === 'auto')
    ) {
      recommendation[k] = proposed[k];
    }
  }
  const pinned = bead.applied_exec_preset;
  const configured = Object.keys(recommendation).length > 0;
  let reason = !grade
    ? rating.status
    : !configured
      ? effort_only
        ? 'effort_unavailable'
        : 'preset_unavailable'
      : null;
  const auto = { ...recommendation, ...direct };
  const candidate = resolveExecSettings({
    bead: {
      ...bead,
      ...auto,
      model: auto.orchestration_model,
      effort: auto.orchestration_effort
    },
    defaults
  });
  if (
    !reason &&
    (candidate.invalid_reason ||
      !validateOrchestrationPin({
        ...auto,
        orchestration_model: candidate.orchestration_model
      }).ok ||
      // Check the effective tuple as well as the sparse preset.
      (!effort_only &&
        !validateImplPresetSettings(
          { ...workspace, ...auto },
          { applies_to: 'general' }
        ).ok))
  ) {
    reason = 'incompatible';
  }
  const apply =
    ['effort', 'preset'].includes(mode) &&
    !reason &&
    !pinned &&
    !base.invalid_reason;
  const exec = apply ? candidate : base;
  /** @type {Record<string,string>} */
  const values = { ...workspace, ...(apply ? recommendation : {}), ...direct };
  const open = isAutomatic(axes);
  for (const k of ORCHESTRATION_KEYS) {
    if (k === 'orchestration_runtime' || open) {
      continue;
    }
    const value = /** @type {any} */ (exec)[k];
    if (value) {
      values[k] = value;
    } else {
      delete values[k];
    }
  }
  /** @type {Record<string,string>} */
  const sources = {};
  /** @type {Record<string,string>} */
  const settings = {};
  for (const k of Object.keys(values)) {
    sources[k] = direct[k]
      ? 'manual'
      : apply && recommendation[k]
        ? 'auto'
        : 'workspace';
    if (
      sources[k] === 'auto' &&
      installation?.contract.execution.settings.includes(k)
    ) {
      settings[k] = values[k];
    }
  }
  const manual = Object.keys(direct).length > 0 || pinned;
  const automatic = Object.values(sources).includes('auto');
  const source = manual
    ? automatic
      ? 'mixed'
      : 'manual'
    : automatic
      ? 'auto'
      : 'workspace';
  const identity =
    pinned ||
    (automatic && !effort_only
      ? preset?.id
      : queue[
          profile === 'quick_fix'
            ? 'applied_quick_fix_preset'
            : 'applied_exec_preset'
        ]?.id);
  const match = identity && compatiblePreset(presets, identity, profile);
  const name =
    automatic && effort_only
      ? 'effort'
      : match &&
          Object.entries(match.settings).every(([k, v]) => values[k] === v)
        ? match.name
        : null;
  const mismatch =
    !exec.invalid_reason &&
    Object.entries(recommendation).some(
      ([k, v]) => Object.hasOwn(values, k) && values[k] !== v
    );
  const selected = apply
    ? controllerAxes(
        {
          ...bead,
          model: exec.orchestration_model,
          effort: exec.orchestration_effort
        },
        defaults,
        queue
      )
    : axes;
  const conflict =
    !open && selected.runtime && selected.runtime !== exec.runner;
  const dispatch =
    bead.impl_dispatch ||
    (profile === 'quick_fix'
      ? session?.quick_fix_impl_dispatch ||
        (session?.quick_fix_impl_model &&
        session.quick_fix_impl_model !== 'auto'
          ? 'delegated'
          : 'main')
      : 'delegated');
  const automatic_implementation =
    dispatch === 'delegated' &&
    ['impl_runtime', 'impl_model', 'impl_effort'].some(
      (key) => values[key] === 'auto'
    );
  if ((open || automatic_implementation) && installation) {
    for (const key of installation.contract.execution.settings) {
      if (sources[key] === 'workspace' && !key.startsWith('impl_review_')) {
        settings[key] = values[key];
      }
    }
  }
  return {
    ...exec,
    ...(conflict && !exec.invalid_reason
      ? { invalid_reason: 'provider_model_mismatch' }
      : {}),
    difficulty: {
      controller: open
        ? { status: 'pending', axes }
        : {
            status: exec.invalid_reason || conflict ? 'blocked' : 'ready',
            axes: { ...selected, effort: exec.orchestration_effort },
            selection: {
              runtime: exec.runner,
              model: exec.orchestration_model,
              effort: exec.orchestration_effort,
              source: { runtime: 'fixed', model: 'fixed', effort: 'fixed' }
            }
          },
      dispatch,
      legacy: !!(legacy && ['effort', 'preset'].includes(mode)),
      ...rating,
      mode,
      policy,
      ...(session === null ? { session_read_failed: true } : {}),
      route: bead.route,
      preset_revision: presets.revision,
      preset_id: identity || null,
      source: open ? (manual ? 'mixed' : 'auto') : source,
      sources,
      settings,
      values,
      name,
      reason: mode === 'fixed' && !configured ? null : reason,
      recommendation,
      mismatch
    }
  };
}

/** Match the request, including "auto", before reusing any of its sources.
 *
 * @param {any} assignment
 * @param {Record<string,any>} issue
 */
function matchesReviewRequest(assignment, issue) {
  const pin = implementationReviewForResume(issue);
  if (!pin) {
    return false;
  }
  for (const [axis, source] of Object.entries(pin.sources)) {
    const key = 'impl_review_' + axis;
    const origin = assignment.sources?.[key];
    const value = assignment.values?.[key];
    const explicit = issue.metadata[key];
    if (explicit !== undefined && (origin !== 'manual' || value !== explicit)) {
      return false;
    }
    if (
      origin === undefined &&
      source === 'harness_default' &&
      value === undefined
    ) {
      continue;
    }
    const matches_source =
      (origin === 'workspace' &&
        source === 'workspace_kv' &&
        assignment.settings[key] === undefined) ||
      (origin === 'auto' &&
        source === 'execution_recommendation' &&
        assignment.settings[key] === value) ||
      (origin === 'manual' &&
        ['bead_metadata', 'current_user'].includes(source));
    if (
      !matches_source ||
      (axis === 'model' &&
        value !== (pin.model_source === 'auto' ? 'auto' : pin.model_token)) ||
      (axis === 'effort' &&
        value !== (pin.effort_source === 'auto' ? 'auto' : pin.effort)) ||
      (axis === 'speed' && !REVIEW_SPEEDS.includes(value))
    ) {
      return false;
    }
  }
  return true;
}

/** @param {any} assignment
 * @param {string} issue_id
 * @param {string} attempt_id
 * @param {Record<string,any>|null} [issue]
 * @returns {Record<string,string>}
 */
export function recommendationEnv(assignment, issue_id, attempt_id, issue) {
  if (!installation || !assignment?.settings) {
    return {};
  }
  const execution = installation.contract.execution;
  const pinned =
    assignment.reused &&
    issue?.id === issue_id &&
    matchesReviewRequest(assignment, issue);
  /** @type {Record<string,string>} */
  const settings = {};
  for (const key of execution.settings) {
    const value =
      assignment.reused &&
      assignment.sources?.[key] === 'workspace' &&
      !(pinned && key.startsWith('impl_review_'))
        ? assignment.values?.[key]
        : assignment.settings[key];
    if (
      assignment.sources?.[key] !== 'manual' &&
      !(key.startsWith('impl_review_') && value === 'auto') &&
      typeof value === 'string' &&
      value
    ) {
      settings[key] = value;
    }
  }
  if (!Object.keys(settings).length) {
    return {};
  }
  return {
    [execution.env]: JSON.stringify({
      schema_version: 1,
      issue_id,
      attempt_id,
      route: assignment.route,
      settings
    })
  };
}
