/**
 * Workspace-global SESSION defaults — the `bd kv` layer between a Bead's own
 * metadata pins and the harness defaults (spec §A).
 *
 * beads-ui is a CONSUMER of this contract: the key name, schema number, the
 * allowed keys, and the `invalid_value: ignore_key_and_warn` / `absent:
 * skip_layer` rules are owned by dotfiles `workflow-state.yaml
 * workspace_kv_defaults`. Nothing here may widen that vocabulary, and no
 * harness default is ever copied into this repository.
 *
 * `impl_dispatch` is deliberately NOT one of them (UI-bu6d §6): it is
 * `write_rule: user_write_only`, so a workspace-global copy of it would pin a
 * dispatch nobody chose for the bead it lands on. A value left behind in an
 * older kv object drops through the ordinary `unknown_key:` warning.
 * The quick_fix profile, `base_sync_accept_local_commits`, and `side_agent`
 * run the other way: all are kv-only keys with no bead-metadata layer.
 * `base_sync_accept_local_commits` is typed `type: bool` and judged here by
 * JSON type rather than against an enum; `side_agent` takes its enum from
 * `KV_ONLY_SESSION_DEFAULT_ENUMS`, outside the per-bead table.
 *
 * @import { ResolvedCatalog } from './worker/runner-catalog.js'
 * @typedef {(value: string) => boolean} SessionDefaultFormat
 */
import {
  KV_ONLY_SESSION_DEFAULT_ENUMS,
  WORKSPACE_KV_KEYS,
  sessionDefaultEnums,
  splitAgyWorkflowModels,
  storedSessionDefaultEnums,
  unsupportedReviewReplacement
} from './worker/exec-enums.js';

/** The single `bd kv` key holding every workspace session default. */
export const SESSION_DEFAULTS_KV_KEY = 'workflow_session_defaults';

/** Schema number the contract pins for that key's JSON object. */
export const SESSION_DEFAULTS_SCHEMA = 1;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * True for an absolute `http`/`https` origin written exactly as `URL`
 * normalizes it — scheme, host, and optional port, with no trailing slash,
 * path, query, fragment, or userinfo.
 *
 * Comparing the raw string against `url.origin` is the whole rule: it rejects
 * `http://host:3000/` in the same step as `host:3000`, so the stored value is
 * always safe to concatenate with the session's `/api/worker/queue` path
 * instead of producing `//api/...`.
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

/**
 * Session-default keys the contract types as a plain string with `enum: none`
 * (`workflow-state.yaml key_scoped`), mapped to the format that judges them.
 *
 * These keys deliberately have NO entry in `sessionDefaultEnums`: widening that
 * table with an empty list or a wildcard would make every enum-backed key's
 * check meaningless. The read and the write path both go through
 * {@link isValidSessionDefaultValue}, so one rule serves both.
 *
 * The client mirrors this in `app/views/settings-dialog/session-model.js`; the
 * two runtimes share no module, so the equality is asserted from both test
 * files instead.
 *
 * @type {Record<string, SessionDefaultFormat>}
 */
const SESSION_DEFAULT_FORMATS = {};

/**
 * Session-default keys the contract types `type: bool` — their kv value is a
 * JSON boolean, never the string `'true'`. `metadata_key: forbidden` and
 * `precedence: [workspace_kv]` make them kv-only: no bead pin and no current
 * user layer can carry one, so this file is the only place their type is
 * judged.
 *
 * `base_sync_accept_local_commits` is consumed by the dotfiles local base-sync
 * tail; absence and `false` mean the same thing to it, which is why the dialog
 * may store either for the off position.
 *
 * @type {ReadonlyArray<string>}
 */
export const SESSION_DEFAULT_BOOLEAN_KEYS = ['base_sync_accept_local_commits'];

/**
 * Judge one session-default value: by JSON type for a `type: bool` key, by
 * format when the contract gives the key no enum, otherwise against the key's
 * enum.
 *
 * @param {string} key
 * @param {unknown} value
 * @param {Record<string, ReadonlyArray<string>>} enums
 * @returns {value is string|boolean}
 */
function isValidSessionDefaultValue(key, value, enums) {
  if (SESSION_DEFAULT_BOOLEAN_KEYS.includes(key)) {
    return typeof value === 'boolean';
  }
  if (typeof value !== 'string') {
    return false;
  }
  const format = SESSION_DEFAULT_FORMATS[key];
  if (format) {
    return format(value);
  }
  return enums[key].includes(value);
}

/**
 * Read the durable kv object into the usable session-default layer.
 *
 * A key outside the contract's allowed keys, or one whose value leaves its enum (or its
 * format or JSON type, for the keys the contract gives no enum), is DROPPED
 * with a warning rather than failing the whole layer: the workspace default is
 * not an explicit pin, so it fails quiet (spec §A).
 *
 * @param {unknown} raw - The decoded kv JSON object, or undefined when absent.
 * @param {{ catalog?: ResolvedCatalog }} [options]
 * @returns {{ values: Record<string, string|boolean>, warnings: string[] }}
 */
export function normalizeSessionDefaults(raw, options = {}) {
  /** @type {Record<string, string|boolean>} */
  const values = {};
  /** @type {string[]} */
  const warnings = [];
  if (!isRecord(raw)) {
    return { values, warnings };
  }
  const enums = {
    ...storedSessionDefaultEnums(options.catalog),
    ...KV_ONLY_SESSION_DEFAULT_ENUMS
  };
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'schema' || (key === 'assignment_version' && value === 1)) {
      continue;
    }
    if (!WORKSPACE_KV_KEYS.includes(key)) {
      warnings.push(`unknown_key:${key}`);
      continue;
    }
    if (
      (raw.assignment_version !== 1 &&
        ['quick_fix_impl_runtime', 'quick_fix_impl_model'].includes(key) &&
        value === 'auto') ||
      !isValidSessionDefaultValue(key, value, enums)
    ) {
      warnings.push(`invalid_value:${key}`);
      continue;
    }
    values[key] = value;
  }
  return { values, warnings };
}

/**
 * Validate a client-requested session-default patch before any write. Unlike
 * the read path this is STRICT: an explicit user edit that names an unknown key
 * or an illegal value is refused rather than silently dropped.
 *
 * A `null` value is the deletion request for that key. So is `''`, which a
 * `type: bool` key never sends: its off position is the deletion, and its
 * `false` is an ordinary storable value meaning the same thing.
 *
 * An agy id in a workflow model slot is stored as its family and effort
 * ({@link splitAgyWorkflowModels}); `current`, the stored kv object, decides
 * whether a runtime the patch omits is filled in.
 *
 * @param {unknown} raw
 * @param {{ catalog?: ResolvedCatalog, current?: Record<string, unknown> }} [options]
 * @returns {{ ok: true, patch: Record<string, string|boolean|null> }|{ ok: false, reason: string }}
 */
export function validateSessionDefaultsPatch(raw, options = {}) {
  if (!isRecord(raw)) {
    return { ok: false, reason: 'values must be an object' };
  }
  const enums = {
    ...sessionDefaultEnums(options.catalog),
    ...KV_ONLY_SESSION_DEFAULT_ENUMS
  };
  if (unsupportedReviewReplacement(options.current, Object.keys(raw))) {
    return {
      ok: false,
      reason: '저장된 자동 리뷰 설정을 지원하는 설치가 필요합니다.'
    };
  }
  const split = splitAgyWorkflowModels(raw, options.current);
  if (!split.ok) {
    return { ok: false, reason: split.reason };
  }
  /** @type {Record<string, string|boolean|null>} */
  const patch = {};
  for (const [key, value] of Object.entries(split.settings)) {
    if (!WORKSPACE_KV_KEYS.includes(key)) {
      return { ok: false, reason: `unknown session-default key: ${key}` };
    }
    if (value === null || value === '') {
      patch[key] = null;
      continue;
    }
    if (!isValidSessionDefaultValue(key, value, enums)) {
      return {
        ok: false,
        reason: `invalid value for ${key}: ${String(value)}`
      };
    }
    patch[key] = value;
  }
  return { ok: true, patch };
}

/**
 * Merge a validated patch onto the durable kv object read moments earlier.
 * `bd kv` has no compare-and-swap, so the re-read immediately before this merge
 * is what makes the write last-write-wins per KEY rather than per object
 * (spec §C.2).
 *
 * @param {Record<string, unknown>|undefined} current
 * @param {Record<string, string|boolean|null>} patch
 * @returns {Record<string, unknown>}
 */
export function mergeSessionDefaults(current, patch) {
  /** @type {Record<string, unknown>} */
  const next = isRecord(current) ? { ...current } : {};
  next.schema = SESSION_DEFAULTS_SCHEMA;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  if (
    patch.quick_fix_impl_runtime === 'auto' ||
    patch.quick_fix_impl_model === 'auto'
  ) {
    next.assignment_version = 1;
  }
  return next;
}
