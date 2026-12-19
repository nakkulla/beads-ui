import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '../../app/data/keyed-patch.js';
import {
  controllerGradeSnapshot,
  finalizeController
} from '../controller-grade-table.js';
import { AGY_FAMILIES, agyFamilyEffort, agyModelId } from './agy-model-list.js';
import {
  assignmentInstallation,
  invokeAssignment
} from './assignment-contract.js';
import { loadExecutionDefaults } from './execution-defaults.js';
import { ORCHESTRATION_MODEL_FALLBACK, resolveExecSettings } from './policy.js';
import { modelRunner } from './runner-catalog.js';
import { runtimeCatalog } from './runner/index.js';
import { workspaceStateDir } from './state-paths.js';

/** @param {unknown} value */
function fingerprint(value) {
  return createHash('sha256')
    .update(canonicalJson(value) || '')
    .digest('hex');
}

const AXES = ['runtime', 'model', 'effort'];

/** @param {any} axes */
export function isAutomatic(axes) {
  return (
    axes.model === 'auto' || axes.effort === 'auto' || axes.runtime === 'auto'
  );
}

/** @param {any} bead
 * @param {any} defaults
 * @param {any} queue */
export function controllerAxes(bead, defaults, queue) {
  const profile = bead.route === 'quick_fix' ? 'quick_fix' : 'general';
  const previous = queue.assignment_profiles?.[profile]?.defaults;
  const policy = loadExecutionDefaults().session?.implementation?.delegation;
  const model =
    bead.model || defaults.orchestration_model || ORCHESTRATION_MODEL_FALLBACK;
  const pair = agyFamilyEffort(model);
  const runtime =
    bead.orchestration_runtime ||
    defaults.orchestration_runtime ||
    modelRunner(runtimeCatalog(), model) ||
    previous?.runtime ||
    policy?.controller?.defaults?.runtime;
  const effort =
    pair?.effort ||
    bead.effort ||
    defaults.orchestration_effort ||
    policy?.controller?.defaults?.effort;
  return { runtime, model: pair?.family || model, effort };
}

/** @param {string} workspace
 * @param {any} bead
 * @param {any} difficulty
 * @param {any} queue
 * @param {ReturnType<typeof controllerGradeSnapshot>} grades */
function requestFor(workspace, bead, difficulty, queue, grades) {
  const { axes } = difficulty.controller;
  const profile = bead.route === 'quick_fix' ? 'quick_fix' : 'general';
  const rating = bead.difficulty_input;
  const catalog = runtimeCatalog();
  const prefix = profile === 'quick_fix' ? 'quick_fix_' : '';
  const stored =
    queue[prefix + 'orchestration_model'] || queue.orchestration_model;
  const effort =
    queue[prefix + 'orchestration_effort'] || queue.orchestration_effort;
  const fixed = modelRunner(catalog, stored);
  const defaults = fixed
    ? {
        runtime: fixed,
        model: stored,
        ...(effort && effort !== 'auto' ? { effort } : {})
      }
    : queue.assignment_profiles?.[profile]?.defaults;
  const pair = agyFamilyEffort(defaults?.model);
  const delegation =
    loadExecutionDefaults().session?.implementation?.delegation;
  const manual_only =
    defaults &&
    delegation?.runtimes[defaults.runtime]?.explicit_only[defaults.model];
  return {
    schema_version: 1,
    role: 'controller',
    unit: 1,
    workspace,
    issue_id: bead.bead_id,
    route: bead.route || 'spec_backed',
    revision: rating.revision || 'unconfirmed',
    axes,
    speed: difficulty.values.orchestration_speed || 'default',
    candidate_revision: fingerprint([
      loadExecutionDefaults().digest,
      catalog.runners,
      grades.revision,
      grades.capabilities?.contract_digest,
      grades.error,
      grades.rows
    ]),
    ...(grades.rows
      ? {
          controller_grade_table: {
            version: grades.version,
            revision: grades.revision,
            rows: grades.rows
          }
        }
      : {}),
    defaults: manual_only
      ? undefined
      : pair
        ? { runtime: 'agy', model: pair.family, effort: pair.effort }
        : defaults,
    difficulty_status: rating.status,
    grade: rating.grade,
    scores: rating.scores,
    floors: rating.floors,
    work: rating.classification?.work,
    deliverable: rating.classification?.deliverable,
    verification: rating.classification?.verification,
    risks: rating.classification?.risks,
    ...(rating.protected ? { protected: true } : {}),
    ...(rating.transmission_allowed === false
      ? { transmission_allowed: false }
      : {})
  };
}

/** The selector owns the external reservation. This local index joins synchronous
 * card reads to it, without involving a child process or storing raw inputs.
 *
 * @param {string} workspace
 * @param {boolean} write
 * @param {(db:DatabaseSync)=>any} operation */
function journal(workspace, write, operation) {
  const dir = path.join(workspaceStateDir(workspace), 'assignment');
  const file = path.join(dir, 'controller.sqlite');
  if (!write && !existsSync(file)) {
    return null;
  }
  if (write) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    if (write) {
      db.exec(
        'PRAGMA busy_timeout=500; CREATE TABLE IF NOT EXISTS controller (target TEXT PRIMARY KEY, intake TEXT, revision INTEGER, digest TEXT, result TEXT, frozen INTEGER DEFAULT 0); BEGIN IMMEDIATE'
      );
    }
    const result = operation(db);
    if (write) {
      db.exec('COMMIT');
    }
    return result;
  } finally {
    db.close();
  }
}

/** @param {any} request
 * @param {string} digest
 * @param {string} [batch] */
function reserve(request, digest, batch) {
  return journal(request.workspace, true, (db) => {
    const target = fingerprint(request.issue_id);
    const prior = db
      .prepare('SELECT * FROM controller WHERE target=?')
      .get(target);
    const same = prior?.digest === digest;
    if (same) {
      return { ...prior, target, recovered: true };
    }
    const intake =
      prior && !prior.frozen ? String(prior.intake) : batch || randomUUID();
    const revision = Number(prior?.revision || 0) + 1;
    db.prepare(
      'INSERT OR REPLACE INTO controller (target,intake,revision,digest) VALUES (?,?,?,?)'
    ).run(target, intake, revision, digest);
    return { target, intake, revision, recovered: !!prior && !prior.frozen };
  });
}

/** @param {any} request */
function defaultsOnly(request) {
  const policy =
    loadExecutionDefaults().session?.implementation?.delegation?.controller;
  const row = request.defaults || policy?.defaults;
  const axes = request.axes;
  if (!row) {
    return { status: 'blocked', reason: 'selector_unavailable' };
  }
  const catalog = runtimeCatalog();
  const candidate =
    axes.model !== 'auto'
      ? axes.model
      : axes.runtime === 'auto' || axes.runtime === row.runtime
        ? row.model
        : catalog.runners[axes.runtime]?.default_model;
  const pair = agyFamilyEffort(candidate);
  const model = pair?.family || candidate;
  const runtime =
    axes.runtime === 'auto'
      ? AGY_FAMILIES.includes(model)
        ? 'agy'
        : modelRunner(catalog, model)
      : axes.runtime;
  const effort =
    axes.effort === 'auto'
      ? pair?.effort || row.effort || policy?.defaults?.effort
      : axes.effort;
  const name = runtime === 'agy' ? agyModelId(model, effort) : model;
  const model_id =
    runtime && name ? catalog.runners[runtime]?.models[name]?.id : null;
  if (!model_id || !effort || modelRunner(catalog, name) !== runtime) {
    return { status: 'blocked', reason: 'selector_unavailable' };
  }
  return {
    status: 'ready',
    reason: 'selector_unavailable',
    selection: {
      runtime,
      model,
      model_id,
      effort,
      source: Object.fromEntries(
        AXES.map((key) => [key, axes[key] === 'auto' ? 'default' : 'fixed'])
      )
    }
  };
}

/** @param {any} response
 * @param {any} input
 * @param {any} grades */
function publicDecision(response, input, grades) {
  if (
    !response ||
    response.status === 'pending' ||
    response.status === 'missing'
  ) {
    return { status: 'pending' };
  }
  if (response.status === 'unsupported') {
    return defaultsOnly(input);
  }
  const selection = response.selection;
  const table = selection?.controller_grade_table;
  const expected = input.controller_grade_table;
  if (
    response.status !== 'ready' ||
    !selection ||
    !isDeepStrictEqual(response.axes, input.axes) ||
    response.settings_revision !== input.settings_revision ||
    response.candidate_revision !== input.candidate_revision ||
    response.speed !== input.speed ||
    ((expected || table) &&
      grades.capabilities &&
      !isDeepStrictEqual(table, {
        version: 1,
        source: expected ? 'server' : 'installed',
        revision: expected?.revision ?? null,
        rows_digest: fingerprint(
          expected?.rows || grades.capabilities.defaults
        ),
        contract_digest: grades.capabilities.contract_digest
      })) ||
    AXES.some(
      (axis) =>
        typeof selection[axis] !== 'string' ||
        (input.axes[axis] !== 'auto' && selection[axis] !== input.axes[axis])
    )
  ) {
    return {
      status: 'blocked',
      reason:
        response.status === 'blocked'
          ? response.reason
          : 'exec_settings_changed'
    };
  }
  const {
    runtime,
    family,
    model,
    model_id,
    tier,
    effort,
    effort_range,
    source,
    reason,
    table_version,
    pool_revision,
    assessment
  } = selection;
  return {
    status: 'ready',
    reason: response.reason,
    selection: {
      runtime,
      family,
      model,
      model_id,
      tier,
      effort,
      effort_range,
      source,
      reason,
      table_version,
      pool_revision,
      controller_grade_table: table,
      assessment
    }
  };
}

/** @param {typeof invokeAssignment} [invoke]
 * @param {typeof controllerGradeSnapshot} [readGrades] */
export function createControllerAssignments(
  invoke = invokeAssignment,
  readGrades = controllerGradeSnapshot
) {
  /** @type {Map<string,Promise<any>>} */
  const preparing = new Map();

  /** @param {string} workspace
   * @param {any} bead
   * @param {any} exec
   * @param {any} queue
   * @param {string} action
   * @param {string} [batch] */
  async function prepare(workspace, bead, exec, queue, action, batch) {
    const d = exec?.difficulty;
    if (!d?.controller || !isAutomatic(d.controller.axes) || !bead.bead_id) {
      return;
    }
    if (action === 'finalize') {
      return finalizeController(() =>
        prepareCurrent(workspace, bead, d, queue, action, batch)
      );
    }
    return prepareCurrent(workspace, bead, d, queue, action, batch);
  }

  /** @param {string} workspace
   * @param {any} bead
   * @param {any} d
   * @param {any} queue
   * @param {string} action
   * @param {string} [batch] */
  async function prepareCurrent(workspace, bead, d, queue, action, batch) {
    const finalize = action === 'finalize';
    const grades = readGrades(finalize || !assignmentInstallation());
    const request = requestFor(workspace, bead, d, queue, grades);
    const digest = fingerprint(request);
    const key = action + digest;
    const current = preparing.get(key);
    if (current) {
      return current;
    }
    const run = async () => {
      const row = reserve(request, digest, batch);
      const input = {
        ...request,
        intake_id: row.intake,
        settings_revision: row.revision,
        ...(row.result || row.recovered ? { identity_status: 'resume' } : {})
      };
      let result;
      if (!assignmentInstallation()) {
        result = defaultsOnly(input);
      } else {
        try {
          const response = await invoke(action, input);
          result = publicDecision(response, input, grades);
        } catch {
          try {
            const lookup = await invoke('lookup', input);
            result =
              lookup.status === 'ready' && action !== 'finalize'
                ? publicDecision(lookup, input, grades)
                : publicDecision(
                    await invoke(action === 'finalize' ? 'finalize' : 'local', {
                      ...input,
                      identity_status: 'lost'
                    }),
                    input,
                    grades
                  );
          } catch {
            result = defaultsOnly(input);
          }
        }
      }
      const current_grades = readGrades();
      if (
        requestFor(workspace, bead, d, queue, current_grades)
          .candidate_revision !== request.candidate_revision
      ) {
        if (finalize) {
          throw Error('exec_settings_changed');
        }
        return;
      }
      const grade_table = {
        revision: grades.revision,
        error:
          result.reason === 'selector_unavailable'
            ? result.reason
            : grades.error
      };
      if (!finalize && result.status === 'pending') {
        return;
      }
      const record = JSON.stringify({ ...result, grade_table });
      // A preview finishing after finalization may only replace what it read.
      // An immutable previous result cannot stand in for a refused finalize.
      const committed = journal(
        workspace,
        true,
        (db) =>
          db
            .prepare(
              'UPDATE controller SET result=?, frozen=? WHERE target=? AND revision=? AND digest=? AND frozen=0 AND (? OR result IS ?)'
            )
            .run(
              record,
              Number(finalize && result.status === 'ready'),
              row.target,
              row.revision,
              digest,
              Number(finalize),
              row.result ?? null
            ).changes
      );
      if (
        finalize &&
        !committed &&
        (!row.frozen || result.status !== 'ready' || row.result !== record)
      ) {
        throw Error('exec_settings_changed');
      }
    };
    const task = run().finally(() => preparing.delete(key));
    preparing.set(key, task);
    return task;
  }

  /** @param {string} workspace
   * @param {any} bead
   * @param {any} exec
   * @param {any} queue
   * @param {boolean} preview */
  function project(workspace, bead, exec, queue, preview) {
    const d = exec.difficulty;
    if (!d?.controller || !isAutomatic(d.controller.axes)) {
      return exec;
    }
    const request = requestFor(workspace, bead, d, queue, readGrades());
    let frozen = false;
    try {
      const row = journal(workspace, false, (db) =>
        db
          .prepare(
            'SELECT result, frozen FROM controller WHERE target=? AND digest=?'
          )
          .get(fingerprint(bead.bead_id), fingerprint(request))
      );
      if (row?.result) {
        frozen = row.frozen === 1;
        Object.assign(d.controller, JSON.parse(row.result));
      }
    } catch {
      d.controller.status = 'blocked';
      d.controller.reason = 'assignment_unavailable';
    }
    const selected = d.controller.selection;
    if (d.controller.status !== 'ready' || !selected) {
      return {
        ...exec,
        orchestration_model: undefined,
        orchestration_effort: undefined,
        invalid_reason: d.controller.reason || 'assignment_pending'
      };
    }
    const launch =
      selected.runtime === 'agy' ? selected.model_id : selected.model;
    const catalog = runtimeCatalog();
    const model = catalog.runners[selected.runtime]?.models[launch];
    if (!model || model.id !== selected.model_id) {
      d.controller.status = 'blocked';
      d.controller.reason = 'model_unavailable';
      return { ...exec, invalid_reason: 'model_unavailable' };
    }
    const resolved = resolveExecSettings({
      bead: {
        ...bead,
        model: launch,
        effort: selected.effort,
        orchestration_speed: request.speed
      },
      defaults: {}
    });
    if (resolved.invalid_reason) {
      d.controller.status = 'blocked';
      d.controller.reason = resolved.invalid_reason;
    }
    d.values = {
      ...d.values,
      orchestration_runtime: selected.runtime,
      orchestration_model: launch,
      orchestration_effort: selected.effort
    };
    return {
      ...resolved,
      ...(!preview && !frozen && !resolved.invalid_reason
        ? { invalid_reason: 'assignment_pending' }
        : {}),
      difficulty: d
    };
  }
  return { project, prepare };
}
