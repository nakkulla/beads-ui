import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { gradeEdit, gradeRequest } from '../../test/controller-grade.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { reviewFixture } from '../../test/review-selection-fixture.js';
import { createExecPresetStore } from '../exec-preset-store.js';
import {
  createDifficultyRequests,
  eligibleIssues
} from './difficulty-requests.js';
import {
  difficultyBead,
  installation,
  mergePolicy,
  recommendationEnv,
  validRecord
} from './difficulty.js';
import { createExecPresetCoordinator } from './exec-preset-coordinator.js';
import { createQueueStore } from './queue-store.js';

const SHA = 'a'.repeat(40);
const RECORD = {
  id: 'f'.repeat(32),
  source: 'design_ai',
  at: '2026-12-15T00:00:00Z',
  revision: SHA,
  rubric_version: 1,
  status: 'rated',
  scores: {
    requirements: 1,
    diagnosis: 1,
    impact: 1,
    state: 1,
    verification: 1,
    failure: 1
  },
  floors: [],
  total: 6,
  reason: 'integration',
  grade: 'complex'
};
const ISSUE = {
  id: 'A-1',
  title: 'add list',
  status: 'open',
  spec_id: 'docs/spec.md',
  metadata: {
    route: 'spec_backed',
    spec_review: 'codex@' + SHA,
    issue_difficulty: { schema_version: 1, current: RECORD, history: [] }
  }
};
const PRESET = {
  id: 'p',
  name: 'fast',
  applies_to: 'general',
  settings: {
    orchestration_model: 'sol',
    orchestration_effort: 'xhigh',
    impl_runtime: 'codex',
    impl_review_model: 'codex'
  }
};

/** @param {import('vitest').TestContext} context */
function fixture(context) {
  const dir = mkdtempSync(join(tmpdir(), 'assignment-'));
  context.onTestFinished(() => removeTempDir(dir));
  const queueStore = createQueueStore({
    filePathFor: (workspace) => join(dir, workspace + '.json')
  });
  const presetStore = createExecPresetStore({
    filePath: join(dir, 'presets.json'),
    randomUUID: () => PRESET.id
  });
  presetStore.create({
    ...PRESET,
    expected_revision: 0,
    applies_to: 'general'
  });
  const coordinator = createExecPresetCoordinator({ queueStore, presetStore });
  return { dir, queueStore, presetStore, coordinator };
}

test('keeps only verified classifications for selection and discards stale work', () => {
  const classification = {
    work: ['fixed_change'],
    deliverable: 'change',
    verification: 'specified_checks',
    risks: ['security'],
    title: 'private'
  };
  const current = { ...RECORD, classification };
  const issue = {
    ...ISSUE,
    metadata: {
      ...ISSUE.metadata,
      issue_difficulty: { schema_version: 1, current, history: [] }
    }
  };

  const input = difficultyBead(issue).difficulty_input;
  const stale = difficultyBead(issue, 'stale').difficulty_input;

  expect(input.classification).toEqual({
    work: ['fixed_change'],
    deliverable: 'change',
    verification: 'specified_checks',
    risks: ['security']
  });
  expect(stale.classification).toBeUndefined();
  expect(JSON.stringify(input)).not.toContain('private');
});

test('ignores late preparation after a new work revision and reads the last result across restart', async (context) => {
  const { queueStore, presetStore, dir } = fixture(context);
  const workspace = 'race';
  /** @type {()=>void} */
  let release = () => {};
  const promise = new Promise((resolve) => {
    release = () => resolve(null);
  });
  /** @type {any[]} */
  const inputs = [];
  const invokeAssignment = async (
    /** @type {string} */ action,
    /** @type {any} */ input
  ) => {
    inputs.push(input);
    if (input.revision === SHA) {
      await promise;
    }
    return {
      ...input,
      status: 'ready',
      selection: {
        runtime: 'claude',
        model: 'opus',
        model_id: 'opus',
        effort: input.revision === SHA ? 'high' : 'medium'
      }
    };
  };
  const make = () =>
    createExecPresetCoordinator({ queueStore, presetStore, invokeAssignment });
  const first = make();
  const bead = {
    ...difficultyBead(ISSUE),
    model: 'auto',
    effort: 'auto',
    orchestration_runtime: 'claude'
  };
  const next = {
    ...bead,
    difficulty_input: { ...bead.difficulty_input, revision: 'revision2' }
  };
  const private_workspace = workspace;
  context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv('XDG_STATE_HOME', dir);
  const task = first.prepareController(private_workspace, bead, 'select');
  const duplicate = first.prepareController(private_workspace, bead, 'select');

  await first.prepareController(private_workspace, next, 'select');
  release();
  await Promise.all([task, duplicate]);
  const restored = make().resolveForDispatch(private_workspace, next);

  expect(restored).toMatchObject({
    exec: {
      orchestration_model: 'opus',
      orchestration_effort: 'medium',
      invalid_reason: 'assignment_pending'
    }
  });
  expect(inputs).toHaveLength(2);
  expect(inputs[1].intake_id).toBe(inputs[0].intake_id);
  expect(inputs[1].settings_revision).toBeGreaterThan(
    inputs[0].settings_revision
  );
  expect(JSON.stringify(restored)).not.toContain(inputs[0].intake_id);
  expect(JSON.stringify(inputs)).not.toContain(ISSUE.title);
});

test('U3 drops the old table response, reuses intake and orders a save after in-flight finalization', async (context) => {
  const { queueStore, presetStore, dir } = fixture(context);
  vi.stubEnv('XDG_STATE_HOME', dir);
  context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const bead = {
    ...difficultyBead(ISSUE),
    model: 'auto',
    effort: 'auto',
    orchestration_runtime: 'claude'
  };
  function signal() {
    /** @type {()=>void} */
    let release = () => {};
    const promise = new Promise((resolve) => {
      release = () => resolve(null);
    });
    return { promise, release };
  }
  const waiting = signal();
  const started = signal();
  const finished = signal();
  /** @type {any[]} */
  const inputs = [];
  const invokeAssignment = async (
    /** @type {string} */ action,
    /** @type {any} */ input
  ) => {
    inputs.push(input);
    if (inputs.length === 1) {
      await waiting.promise;
    }
    if (action === 'finalize') {
      started.release();
      await finished.promise;
    }
    return { status: 'unsupported' };
  };
  const coordinator = createExecPresetCoordinator({
    queueStore,
    presetStore,
    invokeAssignment
  });
  const first = await gradeRequest();
  expect(first.ok).toBe(true);
  const initial = first.payload.snapshot;

  const late = coordinator.prepareController('race', bead, 'select');
  const save = await gradeRequest(
    gradeEdit(initial, initial.capabilities.defaults)
  );
  waiting.release();
  await late;
  const hidden = coordinator.resolveForDispatch('race', bead);
  const launch = coordinator.prepareController('race', bead, 'finalize');
  await started.promise;
  const reset = gradeRequest(gradeEdit(save.payload.snapshot, null));
  const current = await gradeRequest();
  finished.release();
  await launch;

  expect(hidden).toMatchObject({
    exec: { invalid_reason: 'assignment_pending' }
  });
  expect(current.payload.snapshot.revision).toBe(1);
  expect((await reset).payload.snapshot.revision).toBe(2);
  await coordinator.prepareController('race', bead, 'select');
  expect(inputs[1].intake_id).toBe(inputs[0].intake_id);
  expect(inputs[1].controller_grade_table.revision).toBe(1);
  expect(inputs[2].controller_grade_table).toBeUndefined();
  expect(inputs[2].settings_revision).toBeGreaterThan(
    inputs[1].settings_revision
  );
});

test('prevents a late preview from authorizing launch after a conflicting finalization', async (context) => {
  const { queueStore, presetStore, dir } = fixture(context);
  vi.stubEnv('XDG_STATE_HOME', dir);
  context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  /** @type {()=>void} */
  let release = () => {};
  const wait = new Promise((resolve) => {
    release = () => resolve(null);
  });
  const invokeAssignment = async (
    /** @type {string} */ action,
    /** @type {any} */ input
  ) => {
    if (action === 'finalize') {
      return { status: 'conflict', reason: 'stale_request' };
    }
    await wait;
    return {
      ...input,
      status: 'ready',
      selection: {
        runtime: 'claude',
        model: 'opus',
        model_id: 'opus',
        effort: 'high'
      }
    };
  };
  const coordinator = createExecPresetCoordinator({
    queueStore,
    presetStore,
    invokeAssignment
  });
  const bead = {
    ...difficultyBead(ISSUE),
    model: 'auto',
    effort: 'auto',
    orchestration_runtime: 'claude'
  };

  const preview = coordinator.prepareController('race', bead, 'select');
  await coordinator.prepareController('race', bead, 'finalize');
  release();
  await preview;
  const launch = coordinator.resolveForDispatch('race', bead);

  expect(launch).toMatchObject({
    exec: {
      invalid_reason: 'exec_settings_changed',
      difficulty: { controller: { status: 'blocked' } }
    }
  });
});

test('retains the exact agy family and effort when an open runtime falls back to the catalog', async (context) => {
  const { queueStore, presetStore, dir } = fixture(context);
  const { __setAgyModelListForTest } = await import('./agy-model-list.js');
  const { __resetRuntimeCatalogForTest } = await import('./runner/index.js');
  const id = 'gemini-4-neon-medium';
  vi.stubEnv('XDG_STATE_HOME', dir);
  __setAgyModelListForTest(
    /** @type {any} */ ({
      names: () => [id],
      revision: () => 1,
      status: () => null,
      stop: () => {}
    })
  );
  __resetRuntimeCatalogForTest();
  context.onTestFinished(() => {
    vi.unstubAllEnvs();
    __setAgyModelListForTest(null);
    __resetRuntimeCatalogForTest();
  });
  const coordinator = createExecPresetCoordinator({
    queueStore,
    presetStore,
    invokeAssignment: async () => ({ status: 'unsupported' })
  });
  const bead = {
    ...difficultyBead(ISSUE),
    orchestration_runtime: 'auto',
    model: id
  };

  await coordinator.prepareController('one', bead, 'finalize');
  const launch = coordinator.resolveForDispatch('one', bead);

  expect(launch).toMatchObject({
    exec: {
      runner: 'agy',
      orchestration_model: id,
      difficulty: {
        controller: {
          status: 'ready',
          selection: {
            runtime: 'agy',
            model: 'neon',
            model_id: id,
            effort: 'medium'
          }
        }
      }
    }
  });
});

test('keeps automatic delegated settings with a fixed controller without adding workspace review settings', (context) => {
  const { coordinator } = fixture(context);
  const bead = {
    ...difficultyBead(ISSUE),
    route: 'quick_fix',
    model: 'opus',
    effort: 'high',
    session_defaults: {
      impl_runtime: 'claude',
      quick_fix_impl_model: 'sol',
      quick_fix_impl_effort: 'auto',
      impl_review_model: 'self',
      impl_speed: 'fast'
    }
  };

  const first = coordinator.resolveForDispatch('one', bead);
  if (!first.ok) {
    throw Error('dispatch');
  }
  const env = recommendationEnv(first.exec.difficulty, ISSUE.id, 'new');

  expect(JSON.parse(env.BDUI_EXECUTION_RECOMMENDATION).settings).toEqual({
    impl_runtime: 'codex',
    impl_model: 'sol',
    impl_effort: 'auto',
    impl_speed: 'fast'
  });
});

test('rejects inconsistent totals, thresholds, floors and malformed external values without throwing', () => {
  const pending = {
    ...RECORD,
    status: 'pending',
    total: null,
    grade: null,
    scores: { ...RECORD.scores, diagnosis: null }
  };

  const malformed = [
    { ...RECORD, grade: 'moderate' },
    { ...RECORD, floors: ['irreversible_loss'] },
    { ...RECORD, grade: { toString: null } },
    { ...RECORD, floors: [{ toString: null }] },
    { ...RECORD, id: { toString: null } },
    { ...RECORD, at: { toString: null } },
    { ...RECORD, revision: 42 },
    { ...pending, total: 0 }
  ];

  expect(malformed.map((record) => validRecord(record))).toEqual(
    malformed.map(() => false)
  );
  expect(
    validRecord({
      ...RECORD,
      floors: ['concurrency', 'irreversible_loss'],
      grade: 'expert'
    })
  ).toBe(true);
  expect(validRecord(pending)).toBe(true);
});

test('keeps unsupported history separate from corrupt records and unverified shared revisions', () => {
  const old = {
    ...ISSUE.metadata.issue_difficulty,
    history: [{ ...RECORD, rubric_version: 999 }]
  };
  const historical = difficultyBead({
    ...ISSUE,
    metadata: { ...ISSUE.metadata, issue_difficulty: old }
  });
  const malformed = difficultyBead({
    ...ISSUE,
    metadata: { ...ISSUE.metadata, spec_review: { toString: null } }
  });

  expect(historical.difficulty_input.status).toBe('unsupported');
  expect(malformed.difficulty_input.grade).toBeUndefined();
});

for (const mode of ['effort', 'preset']) {
  test(`applies quick fix ${mode} with inherited general auto settings`, (context) => {
    const { coordinator, queueStore, presetStore } = fixture(context);
    presetStore.delete({ expected_revision: 1, id: PRESET.id });
    const created = presetStore.create({
      expected_revision: 2,
      name: 'quick',
      applies_to: 'quick_fix',
      settings: { orchestration_effort: 'high', impl_review_model: 'codex' }
    });
    queueStore.setDifficultyPolicy('one', 0, {
      mode,
      quick_fix_complex_effort: 'high',
      quick_fix_complex_preset: created.presets[0].id
    });
    const bead = {
      ...difficultyBead(ISSUE),
      route: 'quick_fix',
      session_defaults: {
        impl_runtime: 'auto',
        impl_model: 'auto',
        impl_review_model: 'astra'
      }
    };

    const result = coordinator.resolveForDispatch('one', bead);

    expect(result).toMatchObject({
      exec: {
        orchestration_model: 'opus',
        orchestration_effort: 'high',
        difficulty: {
          source: 'auto',
          reason: null,
          values: {
            impl_runtime: 'auto',
            impl_model: 'auto',
            impl_review_model: mode === 'preset' ? 'codex' : 'astra'
          }
        }
      }
    });
  });
}

test('skips the whole quick fix bundle when its model conflicts with a pinned implementation runtime', (context) => {
  const { coordinator, queueStore, presetStore } = fixture(context);
  presetStore.delete({ expected_revision: 1, id: PRESET.id });
  const created = presetStore.create({
    expected_revision: 2,
    name: 'quick',
    applies_to: 'quick_fix',
    settings: {
      orchestration_effort: 'high',
      impl_runtime: 'codex',
      impl_model: 'sol'
    }
  });
  queueStore.setDifficultyPolicy('one', 0, {
    mode: 'preset',
    quick_fix_complex_preset: created.presets[0].id
  });

  const result = coordinator.resolveForDispatch('one', {
    ...difficultyBead(ISSUE),
    route: 'quick_fix',
    impl_runtime: 'claude'
  });

  expect(result).toMatchObject({
    exec: {
      orchestration_effort: undefined,
      difficulty: {
        source: 'manual',
        reason: 'incompatible',
        settings: {},
        values: { impl_runtime: 'claude' }
      }
    }
  });
});

test('reuses recorded workspace implementation and review defaults only on resume', (context) => {
  const { coordinator } = fixture(context);
  const bead = difficultyBead({
    ...ISSUE,
    metadata: { ...ISSUE.metadata, impl_review_effort: 'high' }
  });
  const first = coordinator.resolveForDispatch('one', {
    ...bead,
    session_defaults: {
      impl_review_effort: 'medium',
      impl_review_model: 'codex',
      impl_model: 'opus',
      impl_runtime: 'claude',
      impl_speed: 'default'
    }
  });
  const next = coordinator.resolveForDispatch('one', {
    ...bead,
    session_defaults: { impl_review_model: 'fable' }
  });
  const unavailable = coordinator.resolveForDispatch('one', {
    ...bead,
    session_defaults: null
  });
  if (!first.ok || !next.ok || !unavailable.ok) {
    throw Error('dispatch');
  }

  const assignment = first.exec.difficulty;
  const resumed = recommendationEnv(
    { ...assignment, reused: true },
    ISSUE.id,
    'retry'
  );

  expect(recommendationEnv(assignment, ISSUE.id, 'new')).toEqual({});
  expect(JSON.parse(resumed.BDUI_EXECUTION_RECOMMENDATION).settings).toEqual({
    impl_review_model: 'codex',
    impl_model: 'opus',
    impl_runtime: 'claude',
    impl_speed: 'default'
  });
  expect(next.exec.difficulty.values.impl_review_model).toBe('fable');
  expect(unavailable.exec.difficulty.session_read_failed).toBe(true);
});

test('keeps workspace review sources only for the matching frozen request', () => {
  const { metadata, record } = reviewFixture();
  Object.assign(record, {
    model_source: 'workspace_kv',
    excluded_runtimes: [],
    quota: 'not_checked'
  });
  record.sources.model = 'workspace_kv';
  record.sources.speed = 'workspace_kv';
  const assignment = {
    settings: { impl_runtime: 'codex' },
    values: {
      impl_review_model: 'opus',
      impl_review_effort: 'auto',
      impl_review_speed: 'fast'
    },
    sources: {
      impl_review_model: 'workspace',
      impl_review_effort: 'workspace',
      impl_review_speed: 'workspace'
    },
    route: 'spec_backed',
    reused: true
  };
  /** @param {string} id */
  const resume = (id) =>
    JSON.parse(
      recommendationEnv(assignment, 'A-1', 'retry', { id, metadata })
        .BDUI_EXECUTION_RECOMMENDATION
    ).settings;

  const pinned = resume('A-1');
  const other = resume('A-2');
  Object.assign(record, { model_token: 'fable', model_id: 'fable' });
  const mismatch = resume('A-1');
  Object.assign(record, { model_token: 'opus', model_id: 'opus' });
  metadata.impl_review_model = 'opus';
  const explicit = resume('A-1');
  delete metadata.impl_review_model;
  record.model_source = 'execution_recommendation';
  record.sources.model = record.model_source;
  const different_source = resume('A-1');

  expect(pinned).toEqual(assignment.settings);
  expect(other).toEqual({
    ...assignment.settings,
    impl_review_model: 'opus',
    impl_review_speed: 'fast'
  });
  expect(mismatch).toEqual(other);
  expect(explicit).toEqual(other);
  expect(different_source).toEqual(other);
});

test('checks the entire writing chain when resuming a review comment before stats', () => {
  const { metadata, record, anchor, revision } = reviewFixture();
  record.sources.speed = 'execution_recommendation';
  Object.assign(record, {
    effort: 'medium',
    effort_source: 'workspace_kv',
    risk: []
  });
  const repair = { ...revision, anchor: 'c'.repeat(40), previous: anchor };
  metadata.review_authorship.implementation.push(repair);
  const issue = {
    id: 'A-1',
    metadata: { ...metadata, impl_review_model: 'auto' },
    comments: [
      {
        text:
          '## 🔎 리뷰 결과 · impl · r1\nVERDICT: REVISE\nanchor: ' +
          anchor +
          '\n\n1. blocking | file | problem | fix'
      }
    ]
  };
  const assignment = {
    settings: { impl_review_speed: 'fast' },
    values: {
      impl_review_model: 'auto',
      impl_review_effort: 'medium',
      impl_review_speed: 'fast'
    },
    sources: {
      impl_review_model: 'manual',
      impl_review_effort: 'workspace',
      impl_review_speed: 'auto'
    },
    route: 'spec_backed',
    reused: true
  };
  const resume = () =>
    JSON.parse(
      recommendationEnv(assignment, issue.id, 'retry', issue)
        .BDUI_EXECUTION_RECOMMENDATION
    ).settings;

  const original = resume();
  repair.previous = 'f'.repeat(40);
  const broken = resume();

  expect(original).toEqual(assignment.settings);
  expect(broken).toEqual({
    impl_review_effort: 'medium',
    impl_review_speed: 'fast'
  });
});

test('reconciles a lost manual set and clear by reading back each exact patch after restart', async (context) => {
  const { dir } = fixture(context);
  const issue = {
    ...ISSUE,
    metadata: /** @type {Record<string,any>} */ ({ ...ISSUE.metadata })
  };
  let offline = false;
  let writes = 0;
  const options = {
    directory: dir,
    authorize: () => true,
    tool: async () => {
      throw Error('unexpected provider');
    },
    read: async () => {
      if (offline) {
        throw Error('lost');
      }
      return { issue, version: 'one', revision: SHA };
    },
    update: async (
      /** @type {any} */ input,
      /** @type {Record<string,any>} */ patch
    ) => {
      writes++;
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) {
          delete issue.metadata[key];
        } else {
          issue.metadata[key] = value;
        }
      }
      offline = true;
      throw Error('lost');
    }
  };

  for (const [request_id, grade, mode] of [
    ['set', 'simple', 'fixed'],
    ['clear', '', 'inherit']
  ]) {
    const target = {
      request_id,
      root_dir: 'one',
      id: issue.id,
      version: 'one',
      grade,
      mode
    };
    const result = await createDifficultyRequests(options).apply(target, true);
    offline = false;
    const back = await createDifficultyRequests(options).lookup(target);

    expect(result.status).toBe('unknown');
    expect(back.status).toBe('applied');
  }
  expect(writes).toBe(2);
});

test('keeps workspace defaults until an eligible issue opts into effort or preset', (context) => {
  const { queueStore, coordinator } = fixture(context);
  const policy = {
    mode: 'fixed',
    general_complex_preset: 'p',
    general_complex_effort: 'high'
  };
  queueStore.setDifficultyPolicy('one', 0, policy);
  /** @param {any} patch */
  const resolve = (patch) =>
    coordinator.resolveForDispatch(
      'one',
      difficultyBead({ ...ISSUE, metadata: { ...ISSUE.metadata, ...patch } })
    );

  const fixed = resolve({});
  const effort = resolve({
    difficulty_mode: { schema_version: 1, mode: 'effort' }
  });
  const locked = resolve({
    difficulty_mode: { schema_version: 1, mode: 'preset' },
    orchestration_effort: 'high'
  });
  const bad = resolve({
    difficulty_mode: { schema_version: 1, mode: 'preset' },
    orchestration_model: 'invalid'
  });

  expect(fixed).toMatchObject({
    exec: {
      orchestration_model: 'opus',
      difficulty: { source: 'workspace', mismatch: true }
    }
  });
  expect(effort).toMatchObject({
    exec: { orchestration_model: 'opus', orchestration_effort: 'high' }
  });
  expect(locked).toMatchObject({
    exec: {
      orchestration_model: 'sol',
      orchestration_effort: 'high',
      difficulty: { source: 'mixed' }
    }
  });
  expect(bad).toMatchObject({ exec: { invalid_reason: expect.any(String) } });
});

test('freezes implementation and review values per attempt across preset deletion and two isolated repositories', (context) => {
  const { queueStore, coordinator, presetStore, dir } = fixture(context);
  if (!installation) {
    throw Error('missing difficulty projection');
  }
  const { tool } = installation;
  const current = JSON.parse(
    execFileSync(
      'python3',
      [
        '-B',
        '-c',
        `
import json,runpy,sys
tool=runpy.run_path(sys.argv[1])
record=json.load(sys.stdin)
answers={key:record[key] for key in ('scores','floors','reason')}
print(json.dumps(tool['make_record'](answers,'design_ai',record['revision'])))
`,
        tool
      ],
      { cwd: dir, encoding: 'utf8', input: JSON.stringify(RECORD) }
    )
  );
  for (const root of ['one', 'two']) {
    queueStore.setDifficultyPolicy(root, 0, {
      mode: 'preset',
      general_complex_preset: 'p'
    });
  }
  const issue = difficultyBead({
    ...ISSUE,
    metadata: {
      ...ISSUE.metadata,
      issue_difficulty: { schema_version: 1, current, history: [] }
    }
  });
  const first = coordinator.resolveForDispatch('one', issue);
  const second = coordinator.resolveForDispatch('two', issue);
  const card = coordinator.resolveForDispatch('one', issue, {
    queue: queueStore.snapshot('one'),
    presets: coordinator.snapshot()
  });
  if (!first.ok || !second.ok || !card.ok) {
    throw Error('dispatch');
  }

  presetStore.delete({ expected_revision: 1, id: 'p' });
  const env = recommendationEnv(first.exec.difficulty, 'A-1', 'retry-2');
  const selected = JSON.parse(
    execFileSync(
      'python3',
      [
        '-B',
        '-c',
        `
import json,runpy,sys
from pathlib import Path
tool=Path(sys.argv[1])
selector=runpy.run_path(str(tool.with_name('impl-selector.py')))
defaults=selector['load_defaults'](tool.parents[6]/'generated/contracts/execution-defaults.json')
print(json.dumps(selector['execution_recommendation'](json.load(sys.stdin),'spec_backed',defaults,[])))
`,
        tool
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        input: JSON.stringify(ISSUE),
        env: {
          ...process.env,
          ...env,
          BDUI_ATTEMPT_ID: 'retry-2',
          WORKFLOW_BEAD_ID: 'A-1'
        }
      }
    )
  );
  const next = coordinator.resolveForDispatch('one', issue);

  expect(first.exec.orchestration_model).toBe('sol');
  expect(card.exec.difficulty).toEqual(first.exec.difficulty);
  expect(selected).toEqual({
    impl_runtime: 'codex',
    impl_review_model: 'codex'
  });
  expect(first.exec.difficulty).toEqual(second.exec.difficulty);
  expect(JSON.parse(env.BDUI_EXECUTION_RECOMMENDATION)).toEqual({
    schema_version: 1,
    route: 'spec_backed',
    issue_id: 'A-1',
    attempt_id: 'retry-2',
    settings: { impl_runtime: 'codex', impl_review_model: 'codex' }
  });
  expect(next).toMatchObject({
    exec: {
      orchestration_model: 'opus',
      difficulty: { reason: 'preset_unavailable' }
    }
  });
});

test('clears a manual grade without releasing pinned settings or accepting a stale design', async (context) => {
  const { dir } = fixture(context);
  const issue = {
    ...ISSUE,
    metadata: /** @type {Record<string,any>} */ ({
      ...ISSUE.metadata,
      orchestration_model: 'opus'
    })
  };
  const input = {
    request_id: 'manual',
    root_dir: 'one',
    id: issue.id,
    version: 'one',
    grade: 'expert'
  };
  const service = createDifficultyRequests({
    directory: dir,
    authorize: () => true,
    read: async () => ({ issue, revision: SHA, version: 'one' }),
    tool: async () => {
      throw Error('unexpected send');
    },
    update: async (_, patch) => {
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) {
          delete issue.metadata[key];
        } else {
          issue.metadata[key] = value;
        }
      }
    }
  });

  await service.apply(input, true);
  const manual = difficultyBead(issue);
  await service.apply({ ...input, request_id: 'clear', grade: '' }, true);
  const restored = difficultyBead(issue);
  issue.metadata.spec_review = 'codex@' + 'b'.repeat(40);

  expect(manual.difficulty_input).toMatchObject({
    grade: 'expert',
    rating_source: 'manual'
  });
  expect(restored.difficulty_input).toMatchObject({
    grade: 'complex',
    rating_source: 'design_ai'
  });
  expect(restored.model).toBe('opus');
  expect(difficultyBead(issue).difficulty_input.status).toBe('stale');
});

test('rejects wrong preset profiles and unsupported effort while merging only edited policy keys', () => {
  const presets = { revision: 1, presets: [PRESET] };
  const current = { mode: 'effort', fallback: 'simple' };
  const next = mergePolicy(current, { fallback: 'complex' }, presets, {});

  expect(next).toEqual({ mode: 'effort', fallback: 'complex' });
  expect(
    mergePolicy(current, { quick_fix_complex_preset: 'p' }, presets, {})
  ).toBeNull();
  expect(
    mergePolicy(current, { general_complex_effort: 'invalid' }, presets, {})
  ).toBeNull();
});

test('excludes deferred and closed issues and deduplicates open and active rows', () => {
  const rows = [
    ISSUE,
    ISSUE,
    { ...ISSUE, id: 'A-2', status: 'in_progress' },
    { ...ISSUE, id: 'A-3', status: 'deferred' },
    { ...ISSUE, id: 'A-4', status: 'closed' }
  ];

  const eligible = eligibleIssues(rows);

  expect(eligible.map((row) => row.id)).toEqual(['A-1', 'A-2']);
});

test('distinguishes current pending records from stale or overridden ones without exposing private classification data', () => {
  const current = {
    ...RECORD,
    grade: null,
    status: 'pending',
    total: null,
    scores: { ...RECORD.scores, state: null },
    classification: {
      work: ['fixed_change', 'private'],
      transmission_allowed: false
    }
  };
  const metadata = {
    ...ISSUE.metadata,
    issue_difficulty: { schema_version: 1, current, history: [] }
  };
  const difficulty_manual = {
    schema_version: 1,
    source: 'manual',
    id: current.id,
    at: current.at,
    revision: SHA,
    grade: 'simple'
  };

  const row = difficultyBead({ ...ISSUE, metadata });
  const stale = difficultyBead({ ...ISSUE, metadata }, 'stale');
  const pinned = difficultyBead({
    ...ISSUE,
    metadata: { ...metadata, difficulty_manual }
  });

  expect(row.difficulty_input).toMatchObject({
    status: 'pending',
    classification: { work: ['fixed_change'] },
    transmission_allowed: false
  });
  expect(stale.difficulty_input.status).toBe('stale');
  expect(pinned.difficulty_input).toMatchObject({
    status: 'rated',
    rating_source: 'manual'
  });
});

test('protects one issue before validation and after a restart until the original call is resolved', async (context) => {
  const { dir } = fixture(context);
  const input = {
    request_id: 'first',
    id: ISSUE.id,
    root_dir: 'one',
    version: 'v1',
    confirmed: true
  };
  const other = { ...input, request_id: 'second', version: 'v2' };
  /** @type {()=>void} */
  let release = () => {};
  const pending = new Promise((resolve) => {
    release = () => resolve(null);
  });
  const tool = vi
    .fn()
    .mockResolvedValueOnce({ status: 'unknown', reason: 'timeout' })
    .mockResolvedValueOnce({ status: 'missing' })
    .mockResolvedValue({ status: 'failed', reason: 'invalid_response' });
  const options = {
    directory: join(dir, 'requests'),
    authorize: () => true,
    read: async (/** @type {any} */ row) => {
      if (row.request_id === input.request_id) {
        await pending;
      }
      return {
        issue: ISSUE,
        revision: SHA,
        version: row.version,
        fields: { summary: 'work', verification: 'tests', risks: 'none' }
      };
    },
    tool,
    update: vi.fn()
  };
  const service = createDifficultyRequests(options);

  const first = service.submit(input);
  const before = await service.lookup(input);
  const overlap = createDifficultyRequests(options).submit(other);
  release();
  const first_results = await Promise.all([first, overlap]);
  const restored = createDifficultyRequests(options);
  const unresolved = await restored.lookup(input);
  const blocked = await restored.submit(other);
  const unstarted = await restored.lookup({ ...input, id: 'A-2' });

  expect(
    [before, ...first_results, unresolved, blocked].map((r) => r.status)
  ).toEqual(Array(5).fill('unknown'));
  expect(unstarted.status).toBe('missing');
  expect(tool.mock.calls.map(([action]) => action)).toEqual(['jev', 'lookup']);
  await restored.lookup(input);
  await restored.submit(other);
  expect(
    tool.mock.calls.map(([action, body]) => [action, body.request_id])
  ).toEqual([
    ['jev', 'first'],
    ['lookup', 'first'],
    ['lookup', 'first'],
    ['jev', 'second']
  ]);
});

test('keeps an uncertain application read-only across restarts and new request IDs', async (context) => {
  const { dir } = fixture(context);
  const input = {
    request_id: 'apply',
    id: ISSUE.id,
    root_dir: 'one',
    version: 'v1',
    confirmed: true
  };
  const record = { ...RECORD, id: 'e'.repeat(32), source: 'jev' };
  const options = {
    directory: join(dir, 'requests'),
    authorize: () => true,
    read: async () => ({
      issue: ISSUE,
      revision: SHA,
      version: input.version,
      fields: { summary: 'work', verification: 'tests', risks: 'none' }
    }),
    tool: vi.fn().mockResolvedValue({ status: 'rated', record }),
    update: vi.fn().mockRejectedValue(Error('closed'))
  };
  const service = createDifficultyRequests(options);
  await service.submit(input);
  await service.apply(input);

  const restored = createDifficultyRequests(options);
  const back = await restored.lookup(input);
  const duplicate = await restored.apply(input);
  const other = await restored.submit({ ...input, request_id: 'new' });

  expect([back.status, duplicate.status, other.status]).toEqual([
    'unknown',
    'unknown',
    'unknown'
  ]);
  expect(options.tool).toHaveBeenCalledTimes(1);
  expect(options.update).toHaveBeenCalledTimes(1);
});

test.for(['pending', 'wrong_revision', 'legacy_pending'])(
  'checks a recovered proposal against its original reservation after a lost reply (%s)',
  async (kind, context) => {
    const { dir } = fixture(context);
    const directory = join(dir, 'requests');
    const input = {
      request_id: 'lost',
      root_dir: 'one',
      id: ISSUE.id,
      version: 'v1',
      confirmed: true
    };
    const record =
      kind === 'wrong_revision'
        ? { ...RECORD, source: 'jev', revision: 'b'.repeat(40) }
        : {
            ...RECORD,
            source: 'jev',
            status: 'pending',
            scores: { ...RECORD.scores, state: null },
            total: null,
            grade: null
          };
    const recovered = { status: record.status, record };
    const tool = vi
      .fn()
      .mockRejectedValueOnce(Error('closed'))
      .mockResolvedValue(recovered);
    const options = {
      directory,
      authorize: () => true,
      read: async () => ({
        issue: ISSUE,
        revision: SHA,
        version: input.version,
        fields: { summary: 'work', verification: 'tests', risks: 'none' }
      }),
      tool,
      update: vi.fn()
    };
    await createDifficultyRequests(options).submit(input);
    if (kind === 'legacy_pending') {
      const folder = join(directory, readdirSync(directory)[0]);
      const { schema_version, request_id, workspace, issue_id, revision } =
        tool.mock.calls[0][1];
      writeFileSync(
        join(folder, readdirSync(folder)[0]),
        JSON.stringify({
          schema_version,
          request_id,
          workspace,
          issue_id,
          revision,
          version: input.version,
          replace_manual: false
        })
      );
    }

    const result = await createDifficultyRequests(options).lookup(input);
    const duplicate = await createDifficultyRequests(options).submit(input);

    expect(result).toEqual(
      kind === 'legacy_pending'
        ? recovered
        : { status: 'failed', reason: 'missing_grade' }
    );
    expect(duplicate).toEqual(result);
    expect(tool.mock.calls.map(([action]) => action)).toEqual([
      'jev',
      'lookup'
    ]);
    expect(options.update).not.toHaveBeenCalled();
  }
);

test('preserves an unknown send across restarts and stops the request on a recovered rate limit without saving fields', async (context) => {
  const { dir } = fixture(context);
  const input = {
    request_id: 'unknown',
    root_dir: 'one',
    id: ISSUE.id,
    version: 'v1',
    confirmed: true
  };
  const tool = vi
    .fn()
    .mockResolvedValueOnce({ status: 'unknown', reason: 'timeout' })
    .mockResolvedValueOnce({ status: 'unknown' })
    .mockResolvedValue({ status: 'failed', reason: 'http_429' });
  const options = {
    directory: join(dir, 'requests'),
    authorize: () => true,
    read: async () => ({
      issue: ISSUE,
      revision: SHA,
      version: input.version,
      fields: {
        summary: 'private work',
        verification: 'private test',
        risks: 'private risk'
      }
    }),
    tool,
    update: vi.fn()
  };

  const first = await createDifficultyRequests(options).submit(input);
  const duplicate = await createDifficultyRequests(options).submit(input);
  const recovered = await createDifficultyRequests(options).lookup(input);
  const unsent = await createDifficultyRequests(options).submit({
    ...input,
    id: 'A-2'
  });

  expect(
    [first, duplicate, recovered, unsent].map((result) => result.status)
  ).toEqual(['unknown', 'unknown', 'failed', 'stopped']);
  expect(tool.mock.calls.map(([action]) => action)).toEqual([
    'jev',
    'lookup',
    'lookup'
  ]);
  const [folder] = readdirSync(options.directory);
  const journal = join(options.directory, folder);
  for (const file of readdirSync(journal)) {
    expect(readFileSync(join(journal, file), 'utf8')).not.toMatch(
      /private|add list/u
    );
  }
});

test('recovers a lost reply with lookup, stops unsent rows and rejects stale or unauthorized application', async (context) => {
  const { dir } = fixture(context);
  let calls = 0;
  let version = 'v1';
  let allowed = true;
  const record = { ...RECORD, id: 'e'.repeat(32), source: 'jev' };
  const input = {
    request_id: 'request1',
    root_dir: 'one',
    id: 'A-1',
    version,
    confirmed: true
  };
  const options = {
    directory: dir,
    read: async () => ({
      issue: ISSUE,
      version,
      revision: SHA,
      fields: { summary: 'list', risks: 'none', verification: 'test' }
    }),
    authorize: () => allowed,
    tool: async (/** @type {string} */ action) => {
      if (action === 'jev') {
        calls++;
        throw Error('lost');
      }
      return { status: 'rated', record };
    },
    update: async () => {
      throw Error('unexpected write');
    }
  };
  const service = createDifficultyRequests(options);
  expect(calls).toBe(0);

  await Promise.all([service.submit(input), service.submit(input)]);
  const recovered = createDifficultyRequests(options);
  const result = await recovered.lookup(input);
  await recovered.stop(input);
  const cancelled = await recovered.submit({ ...input, id: 'A-2' });
  allowed = false;
  const denied = await recovered.apply(input);
  allowed = true;
  version = 'v2';
  const changed = await recovered.apply(input);

  expect(calls).toBe(1);
  expect(result.status).toBe('rated');
  expect(cancelled.status).toBe('stopped');
  expect(denied.status).toBe('denied');
  expect(changed.status).toBe('changed');
});

test('appends a same-grade judgement exactly once and confirms uncertain writes by readback', async (context) => {
  const { dir } = fixture(context);
  let writes = 0;
  let reads = 0;
  const issue = structuredClone(ISSUE);
  const record = { ...RECORD, id: 'e'.repeat(32), source: 'jev' };
  const input = {
    request_id: 'request2',
    root_dir: 'one',
    id: 'A-1',
    version: 'v1',
    confirmed: true
  };
  const service = createDifficultyRequests({
    directory: dir,
    authorize: () => true,
    read: async () => {
      reads++;
      return {
        issue,
        version: 'v1',
        revision: SHA,
        fields: { summary: 'list', risks: 'none', verification: 'test' }
      };
    },
    tool: async () => ({ status: 'rated', record }),
    update: async (/** @type {any} */ target, /** @type {any} */ patch) => {
      writes++;
      Object.assign(issue.metadata, patch);
      throw Error('timeout');
    }
  });

  await service.submit(input);
  await Promise.all([service.apply(input), service.apply(input)]);

  expect(writes).toBe(1);
  expect(reads).toBeGreaterThanOrEqual(3);
  expect(issue.metadata.issue_difficulty).toEqual({
    schema_version: 1,
    current: record,
    history: [RECORD]
  });
});
