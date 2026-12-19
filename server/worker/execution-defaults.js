import nodeCrypto from 'node:crypto';
import nodeFs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { ORCHESTRATION_MODEL_FALLBACK } from './policy.js';

const CONTRACTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'generated',
  'contracts'
);

export const EXECUTION_DEFAULTS_PATH = path.join(
  CONTRACTS_DIR,
  'execution-defaults.json'
);

export const EXECUTION_DEFAULTS_PROVENANCE_PATH = path.join(
  CONTRACTS_DIR,
  'execution-defaults.provenance.json'
);

/** @typedef {{ readFileSync: (path: string, encoding?: string) => Buffer|string }} ExecutionDefaultsFs */
/**
 * @typedef {Object} ExecutionDefaultsLoad
 * @property {number|null} schema_version
 * @property {boolean} supported
 * @property {string|null} source_commit
 * @property {string|null} digest
 * @property {Record<string, any>|null} session
 */

/** @type {ExecutionDefaultsLoad|null} */
let cached = null;

/**
 * @param {Record<string, any>} [facts]
 * @returns {ExecutionDefaultsLoad}
 */
function unsupported(facts = {}) {
  return {
    schema_version: null,
    supported: false,
    source_commit: null,
    digest: null,
    session: null,
    ...facts
  };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const AUTO_POOL_RUNTIMES = /** @type {const} */ ([
  'claude',
  'codex',
  'agy'
]);
export const IMPLEMENTATION_TIERS = /** @type {const} */ ([
  'standard',
  'deep',
  'expert'
]);

/**
 * @typedef {Object} AutoPoolRules
 * @property {string[]} models
 * @property {string[]} efforts
 * @property {Record<string, string>} roles
 * @property {boolean} auto_runtime
 * @property {{tiers: Record<string, string>, effort: {min: string, max: string}}} defaults
 */

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isNameList(value) {
  return (
    Array.isArray(value) &&
    value.every((name) => typeof name === 'string' && name.length > 0)
  );
}

/**
 * Read only the delegation fields shared with the dotfiles pool reader. A
 * missing or incompatible table disables this editor independently of other
 * execution defaults, including the direct-model selectors.
 *
 * @param {Record<string, any>|null|undefined} implementation
 * @returns {Record<string, AutoPoolRules>|null}
 */
export function projectAutoPool(implementation) {
  const policy = implementation?.delegation;
  const roles = ['extract', ...IMPLEMENTATION_TIERS];
  if (
    !implementation ||
    !isRecord(policy) ||
    policy.version !== 1 ||
    !isNameList(policy.tiers) ||
    policy.tiers.length !== roles.length ||
    !isNameList(policy.implementation_tiers) ||
    policy.implementation_tiers.length !== IMPLEMENTATION_TIERS.length ||
    !roles.every((name, index) => policy.tiers[index] === name) ||
    !IMPLEMENTATION_TIERS.every(
      (name, index) => policy.implementation_tiers[index] === name
    ) ||
    !isNameList(policy.auto_runtimes) ||
    !isRecord(policy.runtimes)
  ) {
    return null;
  }
  /** @type {Record<string, AutoPoolRules>} */
  const rules = {};
  for (const runtime of AUTO_POOL_RUNTIMES) {
    const row = policy.runtimes[runtime];
    const catalog = implementation.model_catalog?.[runtime];
    const families = Array.isArray(catalog) ? catalog : catalog?.families;
    const order = implementation.effort_catalog?.[runtime];
    if (
      !isRecord(row) ||
      !isRecord(row.tiers) ||
      Object.keys(row.tiers).length !== roles.length ||
      !isRecord(row.effort) ||
      !isRecord(row.explicit_only) ||
      !isNameList(families) ||
      !isNameList(order) ||
      !roles.every((tier) => families.includes(row.tiers[tier]))
    ) {
      return null;
    }
    const models = families.filter(
      (name) => !Object.hasOwn(row.explicit_only, name)
    );
    const efforts = order.slice(
      0,
      order.indexOf(policy.auto_effort_ceiling) + 1
    );
    const { min, max } = row.effort;
    if (
      efforts.indexOf(min) < 0 ||
      efforts.indexOf(max) < efforts.indexOf(min) ||
      !Object.entries(row.explicit_only).every(
        ([name, fallback]) =>
          families.includes(name) && models.includes(fallback)
      )
    ) {
      return null;
    }
    /** @type {Record<string, string>} */
    const tiers = {};
    for (const tier of policy.implementation_tiers) {
      const name = row.tiers[tier];
      tiers[tier] = Object.hasOwn(row.explicit_only, name)
        ? row.explicit_only[name]
        : name;
    }
    rules[runtime] = {
      models,
      efforts,
      roles: Object.fromEntries(roles.map((tier) => [tier, row.tiers[tier]])),
      auto_runtime: policy.auto_runtimes.includes(runtime),
      defaults: { tiers, effort: { min, max } }
    };
  }
  return rules;
}

/**
 * The Git blob object name of these exact bytes. Recomputing it is what proves
 * the provenance names THIS artifact and not another revision of it — the byte
 * count and SHA-256 alone would still accept a provenance file copied from a
 * different pin.
 *
 * @param {Buffer} bytes
 * @returns {string}
 */
function gitBlobSha(bytes) {
  return nodeCrypto
    .createHash('sha1')
    .update(Buffer.from(`blob ${bytes.length}\0`, 'utf8'))
    .update(bytes)
    .digest('hex');
}

/**
 * @param {unknown} provenance
 * @param {Buffer} bytes
 * @param {string} digest
 * @returns {boolean}
 */
export function provenanceMatches(provenance, bytes, digest) {
  return (
    isRecord(provenance) &&
    typeof provenance.source_repo === 'string' &&
    provenance.source_repo.length > 0 &&
    typeof provenance.source_path === 'string' &&
    provenance.source_path.length > 0 &&
    typeof provenance.source_commit === 'string' &&
    provenance.source_commit.length > 0 &&
    provenance.bytes === bytes.length &&
    provenance.sha256 === digest &&
    provenance.source_blob_sha === gitBlobSha(bytes)
  );
}

/**
 * @param {Record<string, any>} artifact
 */
function sessionFacts(artifact) {
  const session = { ...artifact };
  delete session.schema_version;
  return session;
}

/**
 * The session facts with the default implementation model's id attached. The
 * id comes from the runtime catalog (Codex aliases resolve from the CLI list),
 * then from a pinned alias -> id map when an older pin carries one, else the
 * token itself. Computed per call because the catalog changes with the list.
 *
 * @param {Record<string, any>} session
 * @param {import('./runner-catalog.js').ResolvedCatalog|null|undefined} runner_catalog
 * @returns {Record<string, any>}
 */
function withDefaultModelId(session, runner_catalog) {
  const defaults = session.implementation?.default;
  if (
    !isRecord(defaults) ||
    typeof defaults.runtime !== 'string' ||
    typeof defaults.model !== 'string'
  ) {
    return session;
  }
  const catalog_runtime = runner_catalog?.model_index?.[defaults.model];
  const catalog_id =
    typeof catalog_runtime === 'string'
      ? runner_catalog?.runners?.[catalog_runtime]?.models?.[defaults.model]?.id
      : null;
  const runtime_models =
    session.implementation?.model_catalog?.[defaults.runtime];
  const pinned_id =
    isRecord(runtime_models) && !Array.isArray(runtime_models.families)
      ? runtime_models[defaults.model]
      : null;
  const model_id =
    typeof catalog_id === 'string'
      ? catalog_id
      : typeof pinned_id === 'string'
        ? pinned_id
        : defaults.model;
  return {
    ...session,
    implementation: {
      ...session.implementation,
      default: { ...defaults, model_id }
    }
  };
}

/**
 * Read the pinned artifact once per process. Injected filesystems bypass cache
 * so tests can exercise each failure independently.
 *
 * @param {{ fs?: ExecutionDefaultsFs }} [deps]
 */
export function loadExecutionDefaults(deps = {}) {
  if (cached && !deps.fs) {
    return cached;
  }
  const fs = deps.fs || nodeFs;
  let loaded;
  try {
    const raw = fs.readFileSync(EXECUTION_DEFAULTS_PATH);
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const digest = nodeCrypto.createHash('sha256').update(bytes).digest('hex');
    const provenance = JSON.parse(
      String(fs.readFileSync(EXECUTION_DEFAULTS_PROVENANCE_PATH, 'utf8'))
    );
    const artifact = JSON.parse(bytes.toString('utf8'));
    const schema_version = isRecord(artifact) ? artifact.schema_version : null;
    const source_commit = isRecord(provenance)
      ? provenance.source_commit
      : null;
    const valid =
      isRecord(artifact) &&
      schema_version === 1 &&
      provenanceMatches(provenance, bytes, digest);
    loaded = valid
      ? {
          schema_version,
          supported: true,
          source_commit,
          digest,
          session: sessionFacts(artifact)
        }
      : unsupported({
          schema_version:
            typeof schema_version === 'number' ? schema_version : null,
          source_commit:
            typeof source_commit === 'string' ? source_commit : null,
          digest
        });
  } catch {
    loaded = unsupported();
  }
  if (!deps.fs) {
    cached = loaded;
  }
  return loaded;
}

/** @typedef {{model:boolean, effort:boolean, selection:boolean}} ReviewSupport */
/** @type {ReviewSupport|undefined} */
let review_support;

/**
 * Check the installed selector's two projections without invoking a review.
 *
 * @param {string} [selector]
 * @returns {ReviewSupport}
 */
export function reviewAutoSupport(selector) {
  if (selector === undefined && review_support) {
    return review_support;
  }
  const result = { model: false, effort: false, selection: false };
  try {
    const tool = nodeFs.realpathSync(
      selector ??
        path.join(
          homedir(),
          '.codex/skills/workflow/scripts/review-selector.py'
        )
    );
    const dir = path.resolve(
      path.dirname(tool),
      '../../../../../../generated/contracts'
    );
    const bytes = nodeFs.readFileSync(
      path.join(CONTRACTS_DIR, 'workflow-keys.json')
    );
    const pin = JSON.parse(
      nodeFs.readFileSync(
        path.join(CONTRACTS_DIR, 'workflow-keys.provenance.json'),
        'utf8'
      )
    );
    const expected = JSON.parse(bytes.toString()).review_auto;
    const defaults = loadExecutionDefaults();
    if (
      pin.source_repo !== 'dotfiles' ||
      pin.source_path !== 'generated/contracts/workflow-keys.json' ||
      !/^[a-f0-9]{40}$/u.test(pin.source_commit) ||
      !provenanceMatches(
        pin,
        bytes,
        nodeCrypto.createHash('sha256').update(bytes).digest('hex')
      ) ||
      expected.version !== 1 ||
      !defaults.supported ||
      !defaults.session?.review?.auto
    ) {
      throw Error('unsupported');
    }
    const installed = JSON.parse(
      nodeFs.readFileSync(path.join(dir, 'workflow-keys.json'), 'utf8')
    ).review_auto;
    if (installed?.version === 1) {
      result.selection =
        isDeepStrictEqual(expected.selection, installed.selection) &&
        isDeepStrictEqual(expected.authorship, installed.authorship);
      const review = JSON.parse(
        nodeFs.readFileSync(path.join(dir, 'execution-defaults.json'), 'utf8')
      ).review;
      const policy = defaults.session.review.auto;
      result.model =
        isDeepStrictEqual(policy.order, review?.auto?.order) &&
        isDeepStrictEqual(installed.requests?.model, expected.requests.model);
      result.effort =
        isDeepStrictEqual(policy.effort, review?.auto?.effort) &&
        isDeepStrictEqual(installed.requests?.effort, expected.requests.effort);
    }
  } catch {
    // An unreadable installation grants no additional choices.
  }
  if (selector === undefined) {
    review_support = result;
  }
  return result;
}

/**
 * @param {import('./runner-catalog.js').ResolvedCatalog|null|undefined} runner_catalog
 * @param {{ fs?: ExecutionDefaultsFs }} [deps]
 */
export function projectExecutionDefaults(runner_catalog, deps = {}) {
  const loaded = loadExecutionDefaults(deps);
  if (!loaded.supported || !loaded.session) {
    return { ...loaded, orchestration: null };
  }
  const runtime = runner_catalog?.model_index?.[ORCHESTRATION_MODEL_FALLBACK];
  const model_entry =
    typeof runtime === 'string'
      ? runner_catalog?.runners?.[runtime]?.models?.[
          ORCHESTRATION_MODEL_FALLBACK
        ]
      : null;
  return {
    ...loaded,
    review_auto: reviewAutoSupport(),
    session: withDefaultModelId(loaded.session, runner_catalog),
    orchestration: {
      runtime: typeof runtime === 'string' ? runtime : null,
      model: ORCHESTRATION_MODEL_FALLBACK,
      model_id:
        model_entry && typeof model_entry.id === 'string'
          ? model_entry.id
          : ORCHESTRATION_MODEL_FALLBACK,
      effort: null,
      speed: 'default'
    }
  };
}
