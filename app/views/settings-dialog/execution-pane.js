/**
 * The settings dialog's `실행` and `계정` panes for ONE target repository
 * (UI-32oq §4.4).
 *
 * The pane owns one state machine — session-defaults draft over a server
 * baseline, the UI-only orchestration runtime selection, the orchestration
 * draft over the queue snapshot, and execution presets — and draws ONE of its
 * two sections at a time through `render(section)`: `execution` (the worker
 * profile, then the route-scoped quick fix profile folded under it, each with
 * its own preset bar) and `account` (this repo's pinned accounts and limit
 * policy). The automation switches are NOT here: the Worker toolbar is their
 * one editing surface (UI-7yh2 §3.12). What only the repository itself owns
 * (concurrency, main sync, stored-only values) is the `저장소` tab's
 * `repo-pane.js`.
 *
 * `binding.root_dir` is the ONE axis that separates the connected workspace
 * from any other target:
 * - `null` — the connected workspace. No payload carries a `root_dir` key.
 * - a string — another repo. Every op carries `root_dir`, and the queue-CAS ops
 *   retry ONCE with the revision the conflict response carried, because a
 *   foreign repo's revision moves without this client noticing.
 *
 * The pane uses classes and `data-*` only — never `id`.
 *
 * Failure handling follows the dialog's contract (spec §F): a kv value that
 * cannot be parsed shows a warning banner and leaves the layer empty, and a save
 * failure notifies while KEEPING the user's edits in the draft.
 *
 * @typedef {import('lit-html').TemplateResult} TemplateResult
 */
import { html, render } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import { errorText } from '../../utils/error-text.js';
import { resolveExecutionSettings } from '../../utils/execution-defaults.js';
import {
  disabledModelsOf,
  visibleChoicesForKey
} from '../../utils/model-visibility.js';
import { showToast } from '../../utils/toast.js';
import { promptBlockTemplate, promptStatusTemplate } from '../prompt-block.js';
import {
  accountDefaultLabel,
  accountRowLabel,
  policyAccountCatalog,
  loadAccountCatalog as readAccountCatalog
} from './account-catalog.js';
import {
  PINNED_EMPTY_WARNING,
  accountTabStatusText,
  departureSignature,
  warnsPinnedEmpty
} from './active-login-status.js';
import { assignmentCriteria } from './assignment-controls.js';
import { appliedPresetFieldFor } from './bulk-observation.js';
import { createCodexCreditControls } from './codex-credit-controls.js';
import {
  SESSION_REVIEW_NOTICE,
  executionSubtabs
} from './execution-subtabs.js';
import { createLimitPolicyEditor } from './limit-policy-editor.js';
import { quickSettings } from './quick-settings.js';
import {
  confirmedRevision,
  hasRevision,
  saveValues
} from './save-confirmation.js';
import {
  AUTO_LITERAL,
  IMPL_DISPATCHES,
  IMPL_RUNTIMES,
  IMPL_SPEEDS,
  ORCHESTRATION_KEYS,
  PLAN_REVIEW_MODELS,
  QUICK_FIX_LANE_MAP,
  QUICK_FIX_ORCHESTRATION_KEYS,
  REVIEW_EFFORTS,
  REVIEW_SPEEDS,
  REVIEW_STEP_MODELS,
  WORKSPACE_KV_KEYS,
  adoptSessionDefaultValues,
  buildExecutionOptionView,
  buildOrchestrationPatch,
  buildPresetDiff,
  buildSessionDefaultsPatch,
  implEffortOptions,
  implModelOptions,
  narrowImplTarget,
  normalizeAppliesTo,
  orchestrationEffortOptions,
  orchestrationModelOptions,
  orchestrationRuntimeInitial,
  orchestrationRuntimeOptions,
  presetKeysFor,
  sessionReviewSpeedVisibility,
  speedVisible,
  writablePresetSettings
} from './session-model.js';
import { sessionReviewRuntime } from './session-review-runtime.js';

/** The `(기본)` sentinel a select uses for "no explicit value". */
const UNSET = '';

/** The three coupled implementation keys one runtime change re-narrows. */
const IMPL_TARGET_KEYS = ['impl_runtime', 'impl_model', 'impl_effort'];

/** Concrete quick fix runtime choices for pre-assignment servers. */
const QUICK_FIX_IMPL_RUNTIMES = ['claude', 'codex', 'agy'];

/** Copy a server with no quick_fix lane locks that whole tab with (§6.1). */
const QUICK_FIX_UNSUPPORTED = '서버가 quick_fix 레인을 지원하지 않습니다';

/**
 * What every preset bar says about the list it edits: one list lives on the
 * server, so a save or a delete here is seen by every workspace (§6.1).
 */
const PRESET_LIST_GLOBAL =
  '프리셋 목록은 서버 전역이라 저장·삭제가 모든 저장소의 목록을 바꿉니다';

/** Preset keys the QUEUE stores; the rest of the preset lives in workspace kv. */
const QUEUE_PRESET_KEYS = [
  ...ORCHESTRATION_KEYS,
  ...QUICK_FIX_ORCHESTRATION_KEYS
];

/** The 속도 keys stored on the QUEUE rather than in workspace kv. */
const QUEUE_SPEED_KEYS = [
  'orchestration_speed',
  'quick_fix_orchestration_speed'
];

/** The repo-scoped account keys the `실행 계정` section edits. */
const ACCOUNT_ROW_KEYS = ['claude_account', 'codex_account', 'agy_account'];

/**
 * The `적용` button's title: why it is locked, or what an apply that changes no
 * value still does. An apply also WRITES the profile's apply record (§4.1), so
 * a preset whose values already match is still appliable until that record
 * names it. An empty string leaves no tooltip, as before.
 *
 * @param {{ lane_locked: boolean, chosen: boolean, value_change: boolean, record_matches: boolean }} state
 * @returns {string}
 */
function presetApplyTitle(state) {
  if (state.lane_locked) {
    return '서버가 quick_fix 값을 받지 않습니다';
  }
  if (!state.chosen) {
    return '적용할 프리셋을 고르세요';
  }
  if (state.value_change) {
    return '';
  }
  return state.record_matches
    ? '이 프리셋이 이미 적용되어 있고 바뀔 값도 없습니다'
    : '값은 이미 같습니다 — 이 프리셋을 적용했다는 기록만 남깁니다';
}

/**
 * The two sections one mounted pane can draw, by the dialog tab ids that show
 * them.
 *
 * @type {ReadonlyArray<string>}
 */
export const PANE_SECTIONS = ['execution', 'assignment', 'account'];

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @typedef {Object} ExecutionPaneBinding
 * @property {string|null} root_dir - `null` = the connected workspace.
 * @property {() => any} queue - The queue-like snapshot this pane edits: the
 * dialog hands `queueStore.get()`, the monitor hands that repo's
 * `workspaces_state` row.
 * @property {(type: any, payload?: unknown) => Promise<any>} transport
 * @property {import('./execution-subtabs.js').ExecutionSubtab} [executionSubtab]
 * @property {(tab: import('./execution-subtabs.js').ExecutionSubtab) => void} [onExecutionSubtabChange]
 * @property {{ get: () => any }} [implPresetStore]
 * @property {{ get: () => any }} [modelVisibilityStore] - Server-global model
 * visibility; its disabled list filters the model and reviewer choices.
 * @property {(message: string) => void} [notify]
 * @property {(queue: any) => void} [onQueueAdopt] - Where an authoritative queue
 * snapshot from a mutation response goes. The dialog writes it back into the
 * shared queue store; the monitor deck adopts it for the tile it belongs to.
 * @property {{ get: () => any, set?: (state: any) => void, subscribe?: (fn: () => void) => () => void }} [codexCreditStore]
 * - Server-global Codex credit settings and today's consumption (UI-9y1k
 * §4.5); without it the credit rows are not drawn.
 * @property {{ get: () => any, subscribe?: (fn: () => void) => () => void }} [limitPolicySettingsStore]
 * - Server-global active-login auto switch and departure records (UI-32oq
 * §4.4); without it the `계정` tab draws no active-login status line and no
 * pinned-empty warning.
 * @property {() => void} [onOpenActiveAccount] - Switch the dialog to the
 * `활성 계정` tab; without it the status line has no link.
 * @property {(tab: string) => void} [openQuickDetail]
 * @property {{get:()=>any}} [autoPoolStore]
 * @property {()=>ReturnType<typeof import('./controller-grade-editor.js').createControllerGradeEditor>|null} [grades]
 * @property {()=>string} [targetName]
 * @property {()=>void} [onOpenAssignment]
 * @property {()=>boolean} [working]
 */

/**
 * Mount the `실행` pane into `mount_element`.
 *
 * @param {HTMLElement} mount_element
 * @param {ExecutionPaneBinding} binding
 */
export function createExecutionPane(mount_element, binding) {
  const transport = binding.transport;
  const root_dir =
    typeof binding.root_dir === 'string' && binding.root_dir.length > 0
      ? binding.root_dir
      : null;
  const notify =
    binding.notify || ((message) => showToast(message, 'error', 4000));

  /** Values last read from the server; the diff baseline. */
  /** @type {Record<string, string>} */
  let session_baseline = {};
  /** The user's in-progress edits — deliberately NOT reset on a save failure. */
  /** @type {Record<string, string>} */
  let session_draft = {};
  /** @type {string[]} */
  let session_warnings = [];
  let session_loading = false;
  let session_read = false;
  /** @type {import('./save-confirmation.js').SettingsRevision|null} */
  let session_revision = null;
  /** @type {import('./save-confirmation.js').SettingsRevision|null} */
  let account_revision = null;
  const save_state = { execution: '', account: '' };
  let session_conflicts = 0;
  let account_conflicts = 0;
  let applying = false;
  let generation = 0;
  let session_query = 0;

  /**
   * The repo's `bd kv` exec account layer as the server last reported it
   * (UI-d3cb §6.1). `unusable` is a normal response, not a failure: it means
   * this repo's dispatch is refused right now, which is exactly what the banner
   * must say.
   *
   * @type {{ state: 'absent'|'usable'|'unusable', values: Record<string, string>, warnings: string[] }}
   */
  let account_layer = { state: 'absent', values: {}, warnings: [] };
  /** The user's account edits — kept as-is when a save fails. */
  /** @type {Record<string, string>} */
  let account_draft = {};
  /** What the server last confirmed; the draft is diffed against this. */
  /** @type {Record<string, string>} */
  let account_baseline = {};
  /**
   * Whether this load read the pinned accounts. Until then — and after a
   * failed read — an empty draft does not mean an empty pin.
   */
  let account_read = false;
  /**
   * Account writes run one at a time. `bd kv` has no CAS, so the handler's
   * read-merge-write narrows the clobber window but does not close it: two
   * concurrent single-key writes can each merge onto the pre-write object and
   * drop the other's key. Serializing also keeps a late response from adopting
   * over an edit the user made after that request left.
   *
   * @type {Promise<void>}
   */
  let account_save_chain = Promise.resolve();
  /**
   * The same serialization for the session-defaults writes, and for the same
   * two reasons. The second one bites hardest on a checkbox: check-then-uncheck
   * while the first write is in flight would otherwise diff the second edit
   * against a baseline that has not moved yet, send nothing, and then adopt the
   * first response over the user's last choice.
   *
   * @type {Promise<void>}
   */
  let session_save_chain = Promise.resolve();
  /**
   * The per-runner `한도 대응` rows, shared with the `활성 계정` tab
   * (UI-giog §4.5). They read this repo's STORED policy from the queue and
   * write it through the queue CAS; a pending allow-list save overlays the
   * stored set so a re-sent CAS payload cannot undo a newer click.
   */
  const limit_editor = createLimitPolicyEditor({
    policyOf: (runner) => {
      const queue = queueOf();
      const all =
        queue && isRecord(queue.provider_limit_policy)
          ? queue.provider_limit_policy
          : null;
      return all ? all[runner] : null;
    },
    save: (runner, patch) => saveLimitPolicy(runner, patch),
    catalogOf: (/** @type {'claude'|'codex'|'agy'} */ runner) =>
      account_catalog[runner],
    render: () => doRender()
  });
  /**
   * Accounts are MACHINE-local, so this list is independent of `root_dir` and
   * is read once per mounted pane rather than once per bound repo.
   *
   * @type {import('./account-catalog.js').AccountCatalog}
   */
  let account_catalog = { claude: null, codex: null, agy: null };
  let account_catalog_loaded = false;
  let account_catalog_loading = false;
  let account_catalog_generation = 0;

  /**
   * The orchestration provider the model list is narrowed to. UI-only: the
   * queue stores `orchestration_model` alone. `null` means "not chosen yet",
   * and the row then shows the runner the STORED model belongs to.
   *
   * @type {string|null}
   */
  let orchestration_runtime = null;
  /** @type {Record<string, string|null>} */
  let worker_draft = {};

  /**
   * The selected preset, PER PROFILE. One shared variable would carry a
   * general preset's id into the `quick fix` tab's bar the moment the user
   * switched tabs, and the bar there lists only quick_fix presets (§6.1).
   *
   * @type {Record<string, string>}
   */
  const preset_choice = { general: '', quick_fix: '' };
  /**
   * Draft name for saving the current execution settings as a preset, per
   * profile for the same reason.
   *
   * @type {Record<string, string>}
   */
  const preset_name_draft = { general: '', quick_fix: '' };

  // The worker system prompt: read-only, server-assembled. It moved here with
  // the retired exec-defaults dialog so the surface is not lost (UI-rxp3 §4).
  let prompt_expanded = false;
  let prompt_loading = false;
  let prompt_error = false;
  /** @type {any} */
  let prompt_data = null;

  /** Which of {@link PANE_SECTIONS} this mount currently draws. */
  let active_section = 'execution';
  /** @type {import('./execution-subtabs.js').ExecutionSubtab} */
  let execution_subtab = binding.executionSubtab || 'worker';
  const supportsAssignment = () => queueOf()?.assignment_version === 1;
  let review_runtime = 'claude';

  let destroyed = false;

  /**
   * The server-global credit rows under the Codex limit policy (UI-9y1k §4.5).
   * The same module draws the bulk window's credit section.
   */
  const codex_credit_controls = createCodexCreditControls({
    store: binding.codexCreditStore,
    transport,
    notify,
    onChange: () => doRender()
  });

  /**
   * The departure records last seen, so a change re-reads the account list
   * whose `active` row the status line names.
   */
  let departure_signature = departureSignature(limitPolicyState());
  const unsubscribe_limit_policy =
    binding.limitPolicySettingsStore?.subscribe?.(() => {
      const signature = departureSignature(limitPolicyState());
      if (signature !== departure_signature) {
        departure_signature = signature;
        if (account_catalog_loaded) {
          void loadAccountCatalog();
        }
      }
      doRender();
    }) ?? null;

  /**
   * The server-global limit-policy settings snapshot, or null.
   *
   * @returns {any}
   */
  function limitPolicyState() {
    const state = binding.limitPolicySettingsStore?.get() ?? null;
    return isRecord(state) && isRecord(state.runners) ? state : null;
  }

  /** @returns {any} */
  function queueOf() {
    const queue = binding.queue ? binding.queue() : null;
    return isRecord(queue) ? queue : null;
  }

  /** @returns {any} */
  function runnerCatalog() {
    const queue = queueOf();
    return queue ? queue.runner_catalog : null;
  }

  /** @returns {Record<string, any>|null} */
  function executionProjection() {
    const queue = queueOf();
    return queue && isRecord(queue.execution_defaults)
      ? queue.execution_defaults
      : null;
  }

  /**
   * Whether the server takes quick_fix values at all. An old server silently
   * applies a preset to the general lane only, so the `적용` button refuses to
   * send rather than dropping the quick_fix half (UI-7yh2 §3.6). A false value
   * is a capability probe, false by absence.
   *
   * @returns {boolean}
   */
  function supportsQuickFixLane() {
    const queue = queueOf();
    return Boolean(
      queue && Object.hasOwn(queue, 'quick_fix_orchestration_model')
    );
  }

  /** @returns {{ revision: number, presets: any[] }|null} */
  function presetState() {
    const state = binding.implPresetStore?.get();
    return isRecord(state) && Array.isArray(state.presets)
      ? /** @type {any} */ (state)
      : null;
  }

  /**
   * The `root_dir` half of a payload. An unbound pane sends NOTHING extra so
   * its wire format is byte-for-byte what the dialog sent before extraction.
   *
   * @returns {Record<string, string>}
   */
  function rootPayload() {
    return root_dir === null ? {} : { root_dir };
  }

  /**
   * Every op goes through here so `destroy()` is a hard stop: a detached
   * control that still carries lit's listener can no longer reach the server.
   *
   * @param {string} type
   * @param {Record<string, unknown>} payload
   * @returns {Promise<any>}
   */
  async function send(type, payload) {
    if (destroyed || !transport) {
      return null;
    }
    const request_generation = generation;
    const request_root = root_dir;
    const response = await transport(/** @type {any} */ (type), payload);
    return isCurrent(request_generation, request_root) ? response : null;
  }

  /**
   * @param {number} request_generation
   * @param {string|null} request_root
   */
  function isCurrent(request_generation, request_root) {
    return (
      !destroyed &&
      generation === request_generation &&
      root_dir === request_root
    );
  }

  /** Re-read the kv layer on focus without discarding pending edits. */
  function onWindowFocus() {
    void loadSessionDefaults();
  }

  /** @param {any} res */
  function adoptQueue(res) {
    if (res && isRecord(res.queue)) {
      binding.onQueueAdopt?.(res.queue);
    }
  }

  /**
   * Send one queue-CAS op. A bound pane retries ONCE on conflict with the
   * revision the response carried (§12); an unbound pane keeps the dialog's
   * single-shot behaviour, where the connected queue store is already live.
   *
   * @param {string} type
   * @param {Record<string, unknown>} payload
   * @returns {Promise<any>}
   */
  async function sendQueueCas(type, payload) {
    const queue = queueOf();
    if (!hasRevision(queue) || destroyed) {
      return null;
    }
    let res = await send(type, {
      ...payload,
      ...rootPayload(),
      expected_revision: queue.revision
    });
    adoptQueue(res);
    if (root_dir !== null && res && res.conflict && hasRevision(res.queue)) {
      const fresh =
        res.queue && typeof res.queue.revision === 'number'
          ? res.queue.revision
          : (queueOf()?.revision ?? queue.revision);
      res = await send(type, {
        ...payload,
        ...rootPayload(),
        expected_revision: fresh
      });
      adoptQueue(res);
    }
    return res;
  }

  /**
   * Read the workspace session defaults. A refresh adopts the readback only
   * while the draft holds no unsaved edit, so it never hides one.
   *
   * @param {{ initial?: boolean }} [options]
   */
  async function loadSessionDefaults({ initial = false } = {}) {
    const request_generation = generation;
    const request_root = root_dir;
    const query = ++session_query;
    session_loading = initial;
    doRender();
    try {
      const res = await send('get-session-defaults', {
        ...rootPayload(),
        ...(supportsAssignment() ? { with_revision: true } : {})
      });
      if (
        !res ||
        !isCurrent(request_generation, request_root) ||
        query !== session_query
      ) {
        return;
      }
      if (
        !isRecord(res.values) ||
        (res.root_dir !== undefined && !confirmedRevision(res, root_dir))
      ) {
        session_read = false;
        return;
      }
      if (
        initial ||
        Object.keys(buildSessionDefaultsPatch(session_baseline, session_draft))
          .length === 0
      ) {
        session_revision = confirmedRevision(res, root_dir);
        session_read = true;
        session_baseline = adoptSessionDefaultValues(res.values);
        session_draft = { ...session_baseline };
      }
      session_warnings = Array.isArray(res?.warnings) ? res.warnings : [];
    } catch (err) {
      if (
        !isCurrent(request_generation, request_root) ||
        query !== session_query
      ) {
        return;
      }
      session_warnings = ['kv_read_failed'];
      session_read = false;
      notify(`세션 기본값을 읽지 못했습니다: ${errorText(err)}`);
    } finally {
      if (
        isCurrent(request_generation, request_root) &&
        query === session_query
      ) {
        session_loading = false;
        doRender();
      }
    }
  }

  /**
   * Adopt a fresh baseline without discarding an edit made while the write was
   * in flight. A key still holding what that request carried takes the server's
   * value; a key the user moved since keeps their newer choice, so the chained
   * next save diffs it against the new baseline and actually sends it.
   *
   * Without this, check-then-uncheck on a boolean row ends up stored the wrong
   * way round: the second edit diffs against a baseline the first write has not
   * updated yet and sends nothing, and the arriving response then puts the
   * first choice back.
   *
   * @param {Record<string, string>} sent - The draft as the request left.
   * @param {Record<string, string>} baseline - The readback the reply carried.
   * @returns {Record<string, string>}
   */
  function reconcileSessionDraft(sent, baseline) {
    /** @type {Record<string, string>} */
    const next = { ...baseline };
    for (const key of WORKSPACE_KV_KEYS) {
      const current = session_draft[key];
      if (current === sent[key]) {
        continue;
      }
      if (typeof current === 'string') {
        next[key] = current;
      } else {
        delete next[key];
      }
    }
    return next;
  }

  /**
   * Queue one session-defaults save behind the ones already in flight, so a
   * later edit always diffs against the baseline its predecessor established.
   */
  function queueSessionSave() {
    const request_generation = generation;
    const request_root = root_dir;
    const conflicts = session_conflicts;
    session_save_chain = session_save_chain.then(() => {
      if (
        isCurrent(request_generation, request_root) &&
        conflicts === session_conflicts
      ) {
        return saveSessionDefaults();
      }
    });
  }

  /** Save the session-defaults diff. On failure the draft is KEPT (spec §F). */
  async function saveSessionDefaults() {
    const request_generation = generation;
    const request_root = root_dir;
    const patch = buildSessionDefaultsPatch(session_baseline, session_draft);
    if (!session_read || Object.keys(patch).length === 0) {
      return;
    }
    const sent = { ...session_draft };
    try {
      const payload = {
        ...(supportsAssignment() ? { assignment_version: 1 } : {}),
        values: patch,
        ...rootPayload(),
        ...(session_revision
          ? {
              root_dir: session_revision.root_dir,
              expected_revision: session_revision.revision
            }
          : {})
      };
      const res = session_revision
        ? await saveValues(transport, 'set-session-defaults', payload)
        : await send('set-session-defaults', payload);
      if (!res || !isCurrent(request_generation, request_root)) {
        return;
      }
      ++session_query;
      session_loading = false;
      session_revision = confirmedRevision(res, root_dir);
      save_state.execution = res.verified ? 'verified' : 'saved';
      session_baseline = adoptSessionDefaultValues(res?.values);
      session_draft = reconcileSessionDraft(sent, session_baseline);
      session_warnings = Array.isArray(res?.warnings) ? res.warnings : [];
    } catch (err) {
      if (!isCurrent(request_generation, request_root)) {
        return;
      }
      const failure = /** @type {any} */ (err);
      save_state.execution = failure?.code || 'failed';
      if (failure?.code === 'revision_conflict' && failure.current) {
        session_conflicts += 1;
        const previous = session_baseline;
        session_revision = confirmedRevision(failure.current, root_dir);
        session_baseline = adoptSessionDefaultValues(failure.current.values);
        session_draft = reconcileSessionDraft(previous, session_baseline);
      } else if (
        failure?.code === 'unconfirmed' ||
        failure?.code === 'revision_conflict'
      ) {
        session_read = false;
      }
      notify(`세션 기본값 저장 실패: ${errorText(err)}`);
    }
    doRender();
  }

  /**
   * Adopt one `get`/`set` account response as the new baseline. A null response
   * means the pane is detached or has no transport, which must not be read as
   * "the repo has no defaults".
   *
   * Only a READ resets the draft. A write response must not, because the user
   * may have moved a select while it was in flight, and §6.1 keeps their edit
   * state; the next save simply diffs that edit against the new baseline.
   *
   * @param {any} res
   * @param {boolean} reset_draft
   */
  function adoptAccountResponse(res, reset_draft) {
    if (!isRecord(res)) {
      return;
    }
    account_revision = confirmedRevision(res, root_dir);
    const state = res.state;
    account_layer = {
      state:
        state === 'usable' || state === 'unusable' || state === 'absent'
          ? state
          : 'absent',
      values: isRecord(res.values) ? { ...res.values } : {},
      warnings: Array.isArray(res.warnings) ? res.warnings : []
    };
    account_baseline = { ...account_layer.values };
    if (reset_draft) {
      account_draft = { ...account_baseline };
    }
  }

  /** Read the repo's exec account defaults. */
  async function loadWorkspaceAccounts() {
    const account_generation = generation;
    account_read = false;
    try {
      const res = await send('get-workspace-accounts', {
        ...rootPayload()
      });
      if (
        isRecord(res) &&
        isRecord(res.values) &&
        (res.root_dir === undefined || confirmedRevision(res, root_dir))
      ) {
        adoptAccountResponse(res, true);
        account_read = true;
      }
    } catch (err) {
      if (destroyed || generation !== account_generation) {
        return;
      }
      account_layer = {
        state: 'unusable',
        values: {},
        warnings: ['kv_read_failed']
      };
      account_baseline = {};
      account_draft = {};
      notify(`실행 계정 기본값을 읽지 못했습니다: ${errorText(err)}`);
    }
    doRender();
  }

  /** Read each provider independently and publish partial catalogs. */
  async function loadAccountCatalog() {
    const generation = ++account_catalog_generation;
    account_catalog_loaded = true;
    account_catalog_loading = true;
    await readAccountCatalog((catalog) => {
      if (destroyed || generation !== account_catalog_generation) {
        return;
      }
      account_catalog = policyAccountCatalog(catalog);
      account_catalog_loading = false;
      doRender();
    });
  }

  /**
   * The account edits the server has not confirmed yet. Built at save time,
   * not at change time, so a key whose own write was still queued when a later
   * change arrived travels in the same request instead of racing it.
   *
   * @returns {Record<string, string|null>}
   */
  function accountPatch() {
    /** @type {Record<string, string|null>} */
    const patch = {};
    for (const key of ACCOUNT_ROW_KEYS) {
      const next = Object.hasOwn(account_draft, key)
        ? account_draft[key]
        : null;
      const previous = Object.hasOwn(account_baseline, key)
        ? account_baseline[key]
        : null;
      if (next !== previous) {
        patch[key] = next;
      }
    }
    return patch;
  }

  /**
   * Save the account-section diff, the way the session defaults save theirs. On
   * failure the draft is KEPT so a retry costs no re-entry (§6.1).
   */
  async function saveWorkspaceAccounts() {
    const patch = accountPatch();
    if (destroyed || !account_read || Object.keys(patch).length === 0) {
      return;
    }
    const request_generation = generation;
    try {
      const payload = {
        values: patch,
        ...rootPayload(),
        ...(account_revision
          ? {
              root_dir: account_revision.root_dir,
              expected_revision: account_revision.revision
            }
          : {})
      };
      const res = account_revision
        ? await saveValues(transport, 'set-workspace-accounts', payload)
        : await send('set-workspace-accounts', payload);
      if (!res || !isCurrent(request_generation, root_dir)) {
        return;
      }
      adoptAccountResponse(res, false);
      save_state.account = res.verified ? 'verified' : 'saved';
    } catch (err) {
      if (!isCurrent(request_generation, root_dir)) {
        return;
      }
      const failure = /** @type {any} */ (err);
      save_state.account = failure?.code || 'failed';
      if (failure?.code === 'revision_conflict' && failure.current) {
        account_conflicts += 1;
        const edits = accountPatch();
        adoptAccountResponse(failure.current, true);
        for (const [key, value] of Object.entries(edits)) {
          if (value === null) {
            delete account_draft[key];
          } else {
            account_draft[key] = value;
          }
        }
      } else if (
        failure?.code === 'unconfirmed' ||
        failure?.code === 'revision_conflict'
      ) {
        account_read = false;
      }
      notify(`실행 계정 기본값 저장 실패: ${errorText(err)}`);
    }
    doRender();
  }

  /**
   * @param {string} key
   * @param {string} value
   */
  function onAccountChange(key, value) {
    if (value === UNSET) {
      delete account_draft[key];
    } else {
      account_draft[key] = value;
    }
    doRender();
    const conflicts = account_conflicts;
    const request_generation = generation;
    account_save_chain = account_save_chain.then(() => {
      if (
        isCurrent(request_generation, root_dir) &&
        conflicts === account_conflicts
      ) {
        return saveWorkspaceAccounts();
      }
    });
  }

  /**
   * @param {string} key
   * @param {string} value
   */
  function onSessionChange(key, value) {
    if (IMPL_TARGET_KEYS.includes(key)) {
      onImplTargetChange(key, value);
      return;
    }
    if (value === UNSET) {
      delete session_draft[key];
    } else {
      session_draft[key] = value;
    }
    const pruned =
      supportsAssignment() &&
      /^(quick_fix_)?impl_(runtime|model|effort)$/u.test(key)
        ? { queue: false }
        : pruneHiddenSpeeds(key);
    doRender();
    queueSessionSave();
    if (pruned.queue) {
      void saveOrchestration();
    }
  }

  /**
   * @param {string} key
   * @param {string|undefined} value
   */
  function writeImplTargetKey(key, value) {
    if (typeof value === 'string' && value.length > 0) {
      session_draft[key] = value;
    } else {
      delete session_draft[key];
    }
  }

  /**
   * Edit one of the three coupled implementation keys, then drop whatever the
   * new delegation target cannot run. One render and ONE save: the patch
   * builder sends the cleared keys as `null` alongside the edited one.
   *
   * @param {string} key
   * @param {string} value
   */
  function onImplTargetChange(key, value) {
    const next = value === UNSET ? undefined : value;
    const narrowed = narrowImplTarget(
      {
        impl_runtime:
          key === 'impl_runtime' ? next : session_draft.impl_runtime,
        impl_model: key === 'impl_model' ? next : session_draft.impl_model,
        impl_effort: key === 'impl_effort' ? next : session_draft.impl_effort
      },
      runnerCatalog()
    );
    writeImplTargetKey('impl_runtime', narrowed.impl_runtime);
    writeImplTargetKey('impl_model', narrowed.impl_model);
    writeImplTargetKey('impl_effort', narrowed.impl_effort);
    if (!supportsAssignment()) {
      pruneHiddenSpeeds();
    }
    doRender();
    queueSessionSave();
  }

  /** Save the orchestration diff under the queue CAS.
   *
   * @param {Record<string,string|null>} [changes] */
  async function saveOrchestration(changes = { ...worker_draft }) {
    const queue = queueOf();
    if (!queue) {
      return;
    }
    const baseline = {
      orchestration_runtime: queue.orchestration_runtime ?? null,
      quick_fix_orchestration_runtime:
        queue.quick_fix_orchestration_runtime ?? null,
      orchestration_model: queue.orchestration_model ?? null,
      orchestration_effort: queue.orchestration_effort ?? null,
      orchestration_speed: queue.orchestration_speed ?? null,
      quick_fix_orchestration_model:
        queue.quick_fix_orchestration_model ?? null,
      quick_fix_orchestration_effort:
        queue.quick_fix_orchestration_effort ?? null,
      quick_fix_orchestration_speed: queue.quick_fix_orchestration_speed ?? null
    };
    const patch = buildOrchestrationPatch(baseline, {
      ...baseline,
      ...changes
    });
    if (Object.keys(patch).length === 0) {
      for (const key of Object.keys(changes)) {
        delete worker_draft[key];
      }
      return;
    }
    try {
      const res = await sendQueueCas(
        'worker-queue-set-orchestration-defaults',
        {
          ...(supportsAssignment() ? { assignment_version: 1 } : {}),
          values: patch
        }
      );
      if (res && res.applied === false) {
        notify(
          res.conflict === true
            ? 'Worker 설정 저장 실패: 다른 클라이언트와 충돌'
            : 'Worker 설정 저장 실패: 서버가 값 조합을 거부'
        );
        return;
      }
      for (const key of Object.keys(changes)) {
        if (worker_draft[key] === changes[key]) {
          delete worker_draft[key];
        }
      }
    } catch (err) {
      notify(`Worker 설정 저장 실패: ${errorText(err)}`);
    }
    doRender();
  }

  /**
   * @param {string} key
   * @param {string} value
   */
  function onWorkerChange(key, value) {
    worker_draft[key] = value === UNSET ? null : value;
    const pruned = supportsAssignment()
      ? { session: false }
      : pruneHiddenSpeeds();
    doRender();
    void saveOrchestration();
    if (pruned.session) {
      queueSessionSave();
    }
  }

  /**
   * Pick the orchestration provider, then drop the stored model and effort that
   * provider cannot run — the same narrow-then-save one edit does in
   * {@link onImplTargetChange}. An unset model stays unset: its default belongs
   * to the projection, not to this layer.
   *
   * @param {string} runtime
   */
  function onOrchestrationRuntimeChange(runtime) {
    orchestration_runtime = runtime;
    const catalog = runnerCatalog();
    const current = currentOrchestrationValues();
    let model = current.orchestration_model;
    if (model && !orchestrationModelOptions(catalog, runtime).includes(model)) {
      worker_draft.orchestration_model = null;
      worker_draft.orchestration_effort = null;
      model = null;
    }
    const effort = current.orchestration_effort;
    if (
      effort &&
      !orchestrationEffortOptions(
        catalog,
        runtime,
        model || AUTO_LITERAL
      ).includes(effort)
    ) {
      worker_draft.orchestration_effort = null;
    }
    const pruned = pruneHiddenSpeeds();
    doRender();
    void saveOrchestration();
    if (pruned.session) {
      queueSessionSave();
    }
  }

  /**
   * Write one runner's policy patch. The failure path is the automation one so
   * a save error reads the same wherever this pane writes the queue.
   *
   * @param {'claude'|'codex'|'agy'} runner
   * @param {Record<string, unknown>} patch
   */
  async function saveLimitPolicy(runner, patch) {
    try {
      await sendQueueCas('worker-provider-limit-policy-set', { runner, patch });
    } catch (err) {
      notify(`자동화 설정 저장 실패: ${errorText(err)}`);
    }
    doRender();
  }

  /**
   * The provider the orchestration rows are narrowed to: the user's pick, or —
   * before they touch the row — the runner of the stored model, falling back to
   * the projection's default orchestration model.
   *
   * @returns {string|null}
   */
  function orchestrationRuntime() {
    if (supportsAssignment()) {
      const current = currentOrchestrationValues();
      return (
        current.orchestration_runtime ||
        orchestrationRuntimeInitial(
          runnerCatalog(),
          current.orchestration_model,
          null
        )
      );
    }
    if (orchestration_runtime !== null) {
      return orchestration_runtime;
    }
    const projection = executionProjection();
    const projected =
      projection && isRecord(projection.orchestration)
        ? projection.orchestration.model
        : null;
    return orchestrationRuntimeInitial(
      runnerCatalog(),
      currentOrchestrationValues().orchestration_model,
      typeof projected === 'string' ? projected : null
    );
  }

  /**
   * The catalog token a review gate's reviewer stands for. A reviewer name the
   * projection maps to a catalog alias resolves through that map, so the row's
   * provider is the one that will actually run it. `self`, `skip`, and an unset
   * gate name no runner at all.
   *
   * @param {string|undefined} reviewer
   * @returns {string|null}
   */
  function reviewerModelToken(reviewer) {
    if (
      typeof reviewer !== 'string' ||
      reviewer.length === 0 ||
      reviewer === 'self' ||
      reviewer === 'skip'
    ) {
      return null;
    }
    const projection = executionProjection();
    const reviewers = projection?.session?.review?.reviewers;
    const mapped =
      isRecord(reviewers) && isRecord(reviewers[reviewer])
        ? reviewers[reviewer].model
        : null;
    return typeof mapped === 'string' && mapped.length > 0 ? mapped : reviewer;
  }

  /**
   * Which `속도` rows the catalog admits right now, keyed by their stored key.
   * The template and {@link pruneHiddenSpeeds} read the SAME map, so a hidden
   * row and a cleared value can never disagree.
   *
   * @returns {Record<string, boolean>}
   */
  function speedVisibility() {
    const catalog = runnerCatalog();
    const orchestration = currentOrchestrationValues();
    const worker_runtime = orchestrationRuntime();
    const quick_fix_orchestration_model =
      orchestration.quick_fix_orchestration_model;
    return {
      ...(execution_subtab === 'session_review'
        ? sessionReviewSpeedVisibility(
            review_runtime,
            session_draft,
            catalog,
            reviewerModelToken
          )
        : {}),
      orchestration_speed: speedVisible(catalog, { runtime: worker_runtime }),
      impl_review_speed: speedVisible(catalog, {
        model: reviewerModelToken(session_draft.impl_review_model)
      }),
      quick_fix_impl_review_speed: speedVisible(catalog, {
        model: reviewerModelToken(
          session_draft.quick_fix_impl_review_model ||
            session_draft.impl_review_model
        )
      }),
      impl_speed: speedVisible(catalog, {
        runtime: session_draft.impl_runtime,
        model: session_draft.impl_model
      }),
      // An unset quick_fix orchestration model falls through to the general
      // profile, so the row follows the general provider until it names one.
      quick_fix_orchestration_speed: quick_fix_orchestration_model
        ? speedVisible(catalog, { model: quick_fix_orchestration_model })
        : speedVisible(catalog, { runtime: worker_runtime }),
      quick_fix_impl_speed: speedVisible(catalog, {
        runtime: session_draft.quick_fix_impl_runtime,
        model: session_draft.quick_fix_impl_model
      })
    };
  }

  /**
   * Clear every stored 속도 whose row just disappeared, so a runner that cannot
   * take `fast` never keeps one behind an invisible row (UI-7yh2 §3.4). The
   * caller saves: the return says which store moved.
   *
   * @returns {{ session: boolean, queue: boolean }}
   * @param {string} [changed_key]
   */
  function pruneHiddenSpeeds(changed_key) {
    const visibility = speedVisibility();
    const orchestration = currentOrchestrationValues();
    let session_changed = false;
    let queue_changed = false;
    for (const [key, visible] of Object.entries(visibility)) {
      if (
        visible ||
        (key.startsWith(review_runtime + '_') &&
          key !== changed_key?.replace(/_model$/, '_speed'))
      ) {
        continue;
      }
      if (QUEUE_SPEED_KEYS.includes(key)) {
        if (typeof orchestration[key] === 'string') {
          worker_draft[key] = null;
          queue_changed = true;
        }
        continue;
      }
      if (typeof session_draft[key] === 'string') {
        delete session_draft[key];
        session_changed = true;
      }
    }
    return { session: session_changed, queue: queue_changed };
  }

  /**
   * The `실행 방식` a quick_fix Bead would actually run under, resolved through
   * the shared resolver with no pin — the workspace layer alone. `delegated` is
   * what puts the delegation rows on screen (UI-7yh2 §3.5).
   *
   * @returns {boolean}
   */
  function quickFixDelegated() {
    const rows = resolveExecutionSettings({
      pin: null,
      global: { ...session_draft },
      execution_defaults: executionProjection(),
      runner_catalog: runnerCatalog(),
      route: 'quick_fix'
    });
    return rows.impl_dispatch?.value === 'delegated';
  }

  /**
   * The storage key one canonical preset key is read from and written to on
   * screen. A quick_fix preset carries canonical names, but the kv object and
   * the queue keep the prefixed ones, which is what the rows edit (§3.2).
   *
   * @param {string} key - A canonical preset key.
   * @param {'general'|'quick_fix'} profile
   * @returns {string}
   */
  function storageKeyOf(key, profile) {
    return profile === 'quick_fix' ? QUICK_FIX_LANE_MAP[key] : key;
  }

  /**
   * Current explicit execution values of ONE profile as preset settings, in
   * canonical key names — what the pane shows, not what the stores hold.
   * Orchestration reads the same draft-over-queue overlay the rows render, so
   * a value whose queue save failed is still the one a save captures.
   *
   * @param {'general'|'quick_fix'} profile
   * @returns {Record<string, string>}
   */
  function executionDraftSettings(profile) {
    /** @type {Record<string, string>} */
    const settings = {};
    const orchestration = currentOrchestrationValues();
    for (const key of presetKeysFor(profile)) {
      const storage_key = storageKeyOf(key, profile);
      const value = QUEUE_PRESET_KEYS.includes(storage_key)
        ? orchestration[storage_key]
        : session_draft[storage_key];
      if (typeof value === 'string' && value.length > 0) {
        settings[key] = value;
      }
    }
    return settings;
  }

  /**
   * The presets of ONE profile, in store order. A preset written before
   * `applies_to` existed reads as `general` (§3.1).
   *
   * @param {'general'|'quick_fix'} profile
   * @returns {any[]}
   */
  function presetsOf(profile) {
    const state = presetState();
    return (state?.presets || []).filter(
      (/** @type {any} */ preset) =>
        normalizeAppliesTo(preset?.applies_to) === profile
    );
  }

  /**
   * The id this workspace's queue records as the applied preset OF ONE
   * PROFILE, or `null` with no record. The two records are independent, so a
   * tab reads only its own field (§4.1) — the names are the server's
   * `APPLIED_PRESET_FIELDS`, mirrored by `appliedPresetFieldFor`.
   *
   * @param {'general'|'quick_fix'} profile
   * @returns {string|null}
   */
  function appliedPresetIdOf(profile) {
    const queue = queueOf();
    const record = queue ? queue[appliedPresetFieldFor(profile)] : null;
    return isRecord(record) && typeof record.id === 'string' ? record.id : null;
  }

  /**
   * The selected preset of one profile, or `null`. The lookup stays inside
   * that profile's list, so a stale id from the other tab selects nothing.
   *
   * @param {'general'|'quick_fix'} profile
   * @returns {any}
   */
  function selectedPresetOf(profile) {
    const id = preset_choice[profile];
    return id
      ? (presetsOf(profile).find(
          (/** @type {any} */ preset) => preset.id === id
        ) ?? null)
      : null;
  }

  /**
   * Save this tab's execution settings as a preset OF THIS TAB'S PROFILE:
   * create when no preset is selected, update the selected one otherwise.
   * Conflicts notify and re-render — the store snapshot arrives through the
   * presets fanout.
   *
   * Presets are workspace-independent (one global catalog), so these three ops
   * take no `root_dir`.
   *
   * @param {'general'|'quick_fix'} profile
   */
  async function onSavePreset(profile) {
    const state = presetState();
    if (!state) {
      return;
    }
    const settings = writablePresetSettings(executionDraftSettings(profile));
    if (Object.keys(settings).length === 0) {
      notify('저장할 실행 설정이 없습니다 — 먼저 실행 값을 선택하세요');
      return;
    }
    const selected = selectedPresetOf(profile);
    const name =
      preset_name_draft[profile].trim() || (selected ? selected.name : '');
    if (!name) {
      notify('프리셋 이름을 입력하세요');
      return;
    }
    try {
      const res = selected
        ? await send('impl-preset-update', {
            ...(supportsAssignment() ? { assignment_version: 1 } : {}),
            expected_revision: state.revision,
            id: selected.id,
            name,
            settings
          })
        : await send('impl-preset-create', {
            expected_revision: state.revision,
            name,
            applies_to: profile,
            settings
          });
      if (res && res.applied) {
        preset_name_draft[profile] = '';
        if (!selected && Array.isArray(res.presets)) {
          const created = res.presets.find(
            (/** @type {any} */ preset) =>
              preset.name === name &&
              normalizeAppliesTo(preset?.applies_to) === profile
          );
          preset_choice[profile] = created
            ? created.id
            : preset_choice[profile];
        }
        doRender();
      } else {
        notify('프리셋 저장 실패: 다른 곳에서 방금 변경되었습니다');
        doRender();
      }
    } catch (err) {
      notify(`프리셋 저장 실패: ${errorText(err)}`);
    }
  }

  /**
   * Delete this tab's selected execution preset.
   *
   * @param {'general'|'quick_fix'} profile
   */
  async function onDeletePreset(profile) {
    const state = presetState();
    const selected = selectedPresetOf(profile);
    if (!state || !selected) {
      return;
    }
    try {
      const res = await send('impl-preset-delete', {
        expected_revision: state.revision,
        id: selected.id
      });
      if (res && res.applied) {
        preset_choice[profile] = '';
        doRender();
      } else {
        notify('프리셋 삭제 실패: 다른 곳에서 방금 변경되었습니다');
        doRender();
      }
    } catch (err) {
      notify(`프리셋 삭제 실패: ${errorText(err)}`);
    }
  }

  /**
   * Adopt the kv + queue halves of an `apply-impl-preset-global` response. The
   * response carries the WHOLE kv layer and the whole queue, so the profile
   * the server did not touch — and both `applied_*_preset` records — arrive
   * with their preserved values (§4.1).
   *
   * @param {any} res
   */
  function adoptPresetApply(res) {
    session_revision = confirmedRevision(
      { ...res, revision: res.session_revision },
      root_dir
    );
    save_state.execution = res.queue_applied === false ? 'partial' : 'saved';
    session_baseline = adoptSessionDefaultValues(res.values);
    session_draft = { ...session_baseline };
    session_warnings = Array.isArray(res.warnings) ? res.warnings : [];
    if (isRecord(res.queue)) {
      binding.onQueueAdopt?.(res.queue);
      worker_draft = {};
      orchestration_runtime = null;
    }
  }

  /**
   * Apply this tab's chosen execution preset to this workspace. The payload is
   * unchanged: the SERVER reads the preset's `applies_to` and decides which
   * keys it replaces, and the other profile's values are preserved (§4).
   *
   * @param {'general'|'quick_fix'} profile
   */
  async function onApplyPresetGlobally(profile) {
    const state = presetState();
    const queue = queueOf();
    const selected = selectedPresetOf(profile);
    if (
      !state ||
      !hasRevision(state) ||
      !hasRevision(queue) ||
      !selected ||
      applying ||
      !session_read
    ) {
      return;
    }
    // Only a quick_fix apply needs the lane: a general preset replaces general
    // keys alone, so an old server drops nothing (§4).
    if (profile === 'quick_fix' && !supportsQuickFixLane()) {
      return;
    }
    /** @param {number} queue_revision */
    const payloadFor = (queue_revision) => ({
      preset_id: selected.id,
      expected_revision: state.revision,
      expected_queue_revision: queue_revision,
      ...rootPayload(),
      ...(session_revision
        ? {
            root_dir: session_revision.root_dir,
            expected_session_revision: session_revision.revision
          }
        : {})
    });
    applying = true;
    try {
      let res = await send(
        'apply-impl-preset-global',
        payloadFor(queue.revision)
      );
      if (res && res.applied) {
        adoptPresetApply(res);
      }
      // Only legacy panes retry the queue race. A confirmed kv write and a
      // refused queue update must stay visible as a partial save.
      if (
        root_dir !== null &&
        res &&
        res.queue_applied === false &&
        res.queue_conflict !== true &&
        !session_revision
      ) {
        const fresh =
          res.queue && typeof res.queue.revision === 'number'
            ? res.queue.revision
            : (queueOf()?.revision ?? queue.revision);
        res = await send('apply-impl-preset-global', payloadFor(fresh));
        if (res && res.applied) {
          adoptPresetApply(res);
        }
      }
      if (res && res.applied) {
        if (res.queue_applied === false) {
          notify('오케스트레이션 값은 적용되지 않았습니다 — 다시 시도하세요');
        }
      } else if (res && res.conflict) {
        save_state.execution = 'revision_conflict';
        notify('실행 프리셋 적용 실패: 프리셋이 방금 변경되었습니다');
      } else if (res?.queue_conflict) {
        adoptQueue(res);
        save_state.execution = 'revision_conflict';
        notify('실행 프리셋 적용 실패: 저장소 설정이 변경되었습니다');
      }
    } catch (err) {
      save_state.execution = /** @type {any} */ (err)?.code || 'failed';
      notify(`실행 프리셋 적용 실패: ${errorText(err)}`);
    } finally {
      applying = false;
    }
    doRender();
  }

  /** Fetch the assembled contract; the client holds no copy to drift from it. */
  async function fetchSystemPrompt() {
    prompt_loading = true;
    prompt_error = false;
    doRender();
    try {
      const res = await send('get-worker-system-prompt', {});
      if (!res || typeof res !== 'object' || Array.isArray(res)) {
        prompt_error = true;
      } else {
        prompt_data = res;
      }
    } catch {
      prompt_error = true;
    } finally {
      prompt_loading = false;
      doRender();
    }
  }

  function toggleSystemPrompt() {
    prompt_expanded = !prompt_expanded;
    if (prompt_expanded && !prompt_data) {
      void fetchSystemPrompt();
      return;
    }
    doRender();
  }

  /**
   * @returns {TemplateResult|''}
   */
  function systemPromptBody() {
    const status = promptStatusTemplate({
      loading: prompt_loading,
      error: prompt_error
    });
    if (status) {
      return status;
    }
    if (!prompt_data) {
      return '';
    }
    const variants = Array.isArray(prompt_data.variants)
      ? prompt_data.variants
      : [];
    return html`<div class="settings-dialog__sp-body">
      ${prompt_data.target_base_placeholder
        ? html`<div class="prompt-block__meta">
            \`${prompt_data.target_base_placeholder}\`는 디스패치 시점에 해석된
            base로 치환됩니다.
          </div>`
        : ''}
      ${variants.map(
        (/** @type {any} */ v) =>
          html`<div class="settings-dialog__sp-variant" data-variant=${v.key}>
            <div class="settings-dialog__sp-cond">${v.condition}</div>
            ${promptBlockTemplate(v.label, v.system_prompt)}
          </div>`
      )}
    </div>`;
  }

  /**
   * @returns {TemplateResult}
   */
  function systemPromptSection() {
    return html`<section
      class="settings-dialog__group"
      data-seam="system-prompt"
    >
      <div class="settings-dialog__group-title">
        워커 시스템 프롬프트
        <span class="settings-dialog__hint">읽기 전용 — 서버가 조립</span>
      </div>
      <button
        type="button"
        class="op-btn settings-dialog__btn"
        data-seam="system-prompt-toggle"
        aria-expanded=${prompt_expanded ? 'true' : 'false'}
        @click=${toggleSystemPrompt}
      >
        ${prompt_expanded ? '접기' : '전문 보기'}
      </button>
      ${prompt_expanded ? systemPromptBody() : ''}
    </section>`;
  }

  /**
   * The bare `(기본)`-first select control. `?selected` covers the first
   * render (a `.value` property binding lands before the option children
   * exist) and `live(...)` re-syncs later renders against DOM state.
   *
   * @param {string} key
   * @param {string} label
   * @param {ReadonlyArray<string>} choices
   * @param {(key: string, value: string) => void} onChange
   * @param {Record<string, string|null|undefined>} source
   * @param {boolean} [disabled]
   * @param {Record<string, string|null|undefined>} [resolution_source] - Label
   * resolution input when the row's own source is not the whole workspace layer.
   * @param {string|null} [route]
   * @returns {TemplateResult}
   */
  function selectControl(
    key,
    label,
    choices,
    onChange,
    source,
    disabled,
    resolution_source,
    route
  ) {
    const selected = source[key] ?? UNSET;
    const visible = visibleChoicesForKey(
      key,
      choices,
      disabledModelsOf(binding.modelVisibilityStore),
      executionProjection()
    );
    const view = buildExecutionOptionView(
      key,
      visible.choices,
      source,
      executionProjection(),
      runnerCatalog(),
      resolution_source,
      route,
      visible.hidden_choices
    );
    const selected_option = view.options.find(
      (option) => option.value === selected
    );
    const full_value =
      selected === UNSET ? view.full_value : selected_option?.full_value;
    return html`<select
        class=${selected === UNSET
          ? 'ui-select ui-select--bare settings-dialog__unset'
          : 'ui-select ui-select--bare'}
        data-key=${key}
        aria-label=${label}
        title=${full_value || ''}
        ?disabled=${disabled === true ||
        ((route !== 'quick_fix' || key.includes('_review_')) && view.disabled)}
        .value=${live(String(selected))}
        @change=${(/** @type {Event} */ ev) =>
          onChange(
            key,
            String(/** @type {HTMLSelectElement} */ (ev.target).value)
          )}
      >
        <option value=${UNSET} ?selected=${selected === UNSET}>
          ${view.unset_label}
        </option>
        ${view.options.map(
          (option) =>
            html`<option
              value=${option.value}
              title=${option.full_value || ''}
              ?selected=${option.value === selected}
            >
              ${option.label}
            </option>`
        )}
      </select>
      ${selected === UNSET
        ? html`<span class="settings-dialog__source-badge">기본</span>`
        : ''}`;
  }

  /**
   * One `(기본)`-first select row.
   *
   * @param {string} key
   * @param {string} label
   * @param {ReadonlyArray<string>} choices
   * @param {(key: string, value: string) => void} onChange
   * @param {Record<string, string|null|undefined>} source
   * @param {boolean} [disabled]
   * @param {Record<string, string|null|undefined>} [resolution_source]
   * @param {string|null} [route]
   * @param {string|null} [disabled_title]
   * @returns {TemplateResult}
   */
  function selectRow(
    key,
    label,
    choices,
    onChange,
    source,
    disabled = false,
    resolution_source,
    route = null,
    disabled_title = null
  ) {
    return html`<div
      class=${`settings-dialog__row${disabled ? ' settings-dialog__row--off' : ''}`}
      title=${disabled && disabled_title ? disabled_title : ''}
    >
      <span class="settings-dialog__row-label">${label}</span>
      <span class="settings-dialog__controls">
        ${selectControl(
          key,
          label,
          choices,
          onChange,
          source,
          disabled,
          resolution_source,
          route
        )}
      </span>
    </div>`;
  }

  /**
   * One repo-scoped account row. A stored value the list does not carry stays
   * as its own option, so an unreadable list never silently drops a selection.
   *
   * @param {string} key
   * @param {string} label
   * @param {'claude'|'codex'|'agy'} provider_key
   * @returns {TemplateResult}
   */
  function accountRow(key, label, provider_key) {
    const provider = account_catalog[provider_key];
    const selected = Object.hasOwn(account_draft, key)
      ? account_draft[key]
      : UNSET;
    const known = Boolean(
      provider?.accounts.some((/** @type {any} */ row) => row.key === selected)
    );
    return html`<div class="settings-dialog__row">
      <span class="settings-dialog__row-label">${label}</span>
      <span class="settings-dialog__controls">
        <select
          class="ui-select ui-select--bare"
          aria-label=${`${provider_key === 'agy' ? 'agy' : provider_key === 'claude' ? 'Claude' : 'Codex'} ${label}`}
          data-account-key=${key}
          ?disabled=${!account_read}
          @change=${(/** @type {Event} */ ev) =>
            onAccountChange(
              key,
              String(/** @type {HTMLSelectElement} */ (ev.target).value)
            )}
        >
          <option value=${UNSET} ?selected=${selected.length === 0}>
            ${accountDefaultLabel(provider)}
          </option>
          ${selected.length > 0 && !known
            ? html`<option value=${selected} selected>
                ${selected} (목록에 없음)
              </option>`
            : ''}
          ${provider?.accounts.map(
            (/** @type {any} */ row) =>
              html`<option value=${row.key} ?selected=${row.key === selected}>
                ${accountRowLabel(provider_key, row)}
              </option>`
          ) || ''}
        </select>
        ${provider
          ? ''
          : html`<span class="settings-dialog__hint"
              >계정 목록을 불러올 수 없습니다</span
            >`}
      </span>
    </div>`;
  }

  /**
   * The account layer's own banner. `unusable` states the CONSEQUENCE rather
   * than the code, because that is what the user is looking at this pane to
   * undo — re-picking a value rewrites a legal object and clears it (§6.1).
   *
   * @returns {string|null}
   */
  function accountBannerText() {
    const detail = account_layer.warnings.join(', ');
    if (account_layer.state === 'unusable') {
      return `실행 계정 기본값을 해석할 수 없어 이 레포의 디스패치가 거부됩니다 — ${detail} · 계정을 다시 고르면 해소됩니다`;
    }
    if (account_layer.warnings.length > 0) {
      return `실행 계정 기본값에 알 수 없는 키가 있습니다 — ${detail}`;
    }
    return null;
  }

  /**
   * One review gate row: the gate's stage dot, its model select, and its
   * effort select side by side (spec §D — 게이트당 모델+effort 쌍).
   *
   * @param {string} label
   * @param {string} stage - Stage token suffix (spec|plan|impl).
   * @param {string} model_key
   * @param {ReadonlyArray<string>} model_choices
   * @param {string} effort_key
   * @param {string} speed_key
   * @param {boolean} speed_visible - `false` drops the 속도 control entirely.
   * @returns {TemplateResult}
   */
  function gateRow(
    label,
    stage,
    model_key,
    model_choices,
    effort_key,
    speed_key,
    speed_visible
  ) {
    return html`<div class="settings-dialog__row">
      <span class="settings-dialog__row-label">
        <i
          class="settings-dialog__stage-dot"
          style=${`background: var(--stage-${stage}-on)`}
        ></i>
        ${label}
      </span>
      <span class="settings-dialog__controls">
        ${selectControl(
          model_key,
          `${label} 모델`,
          model_choices,
          onSessionChange,
          session_draft,
          model_key.startsWith('quick_fix_') && !supportsQuickFixLane(),
          { ...session_draft, ...currentOrchestrationValues() },
          model_key.startsWith('quick_fix_') ? 'quick_fix' : null
        )}
        ${selectControl(
          effort_key,
          `${label} effort`,
          REVIEW_EFFORTS,
          onSessionChange,
          session_draft,
          model_key.startsWith('quick_fix_') && !supportsQuickFixLane(),
          { ...session_draft, ...currentOrchestrationValues() },
          model_key.startsWith('quick_fix_') ? 'quick_fix' : null
        )}
        ${speed_visible
          ? selectControl(
              speed_key,
              `${label} 속도`,
              REVIEW_SPEEDS,
              onSessionChange,
              session_draft,
              model_key.startsWith('quick_fix_') && !supportsQuickFixLane(),
              { ...session_draft, ...currentOrchestrationValues() },
              model_key.startsWith('quick_fix_') ? 'quick_fix' : null
            )
          : ''}
      </span>
    </div>`;
  }

  /**
   * The `현재 → 프리셋` preview for the selected preset — only the keys that
   * change. One apply REPLACES the compared keys, so a key the preset omits
   * reads as `기본(해제)`.
   *
   * @param {{ rows: import('./session-model.js').PresetDiffRow[], ignored_keys: string[] }} diff
   * @returns {TemplateResult}
   */
  function presetDiffTemplate(diff) {
    return html`<div class="settings-dialog__preset-diff" data-preset-diff>
      <div class="settings-dialog__preset-diff-head">
        ${diff.rows.length > 0
          ? `변경 ${diff.rows.length}개 · 적용하면 아래와 같이 바뀝니다`
          : '현재 설정과 같습니다 — 적용할 변경이 없습니다'}
      </div>
      ${diff.rows.map(
        (row) =>
          html`<div
            class="settings-dialog__preset-diff-row"
            data-diff-kind=${row.kind}
          >
            <span class="settings-dialog__preset-diff-label">${row.label}</span>
            <span class="settings-dialog__preset-diff-value"
              >${row.before ?? '기본'}</span
            >
            <span class="settings-dialog__preset-diff-arrow">→</span>
            <span
              class="settings-dialog__preset-diff-value settings-dialog__preset-diff-after"
              >${row.after ?? '기본(해제)'}</span
            >
          </div>`
      )}
      ${diff.ignored_keys.length > 0
        ? html`<div class="settings-dialog__preset-diff-note">
            ${diff.ignored_keys.join(', ')}은(는) 적용이 쓰지 않는 키라
            무시됩니다
          </div>`
        : ''}
    </div>`;
  }

  /** @returns {Record<string, string|null>} */
  function currentOrchestrationValues() {
    const queue = queueOf();
    /** @type {Record<string, string|null>} */
    const current = {};
    for (const key of [
      ...ORCHESTRATION_KEYS,
      ...QUICK_FIX_ORCHESTRATION_KEYS
    ]) {
      current[key] = Object.prototype.hasOwnProperty.call(worker_draft, key)
        ? worker_draft[key]
        : queue && typeof queue[key] === 'string'
          ? queue[key]
          : null;
    }
    return current;
  }

  /** @returns {TemplateResult|''} */
  function sessionWarningBanner() {
    if (session_warnings.length === 0) {
      return '';
    }
    return html`<div class="settings-dialog__banner" role="alert">
      워크스페이스 기본값을 일부 읽지 못했습니다 —
      ${session_warnings.join(', ')}
    </div>`;
  }

  /** @returns {TemplateResult|''} */
  function projectionBanner() {
    if (executionProjection()?.supported === true) {
      return '';
    }
    return html`<div
      class="settings-dialog__banner settings-dialog__banner--projection"
      data-execution-defaults-warning
      role="alert"
    >
      실행 기본값 projection을 확인할 수 없습니다 — 기본값 확인 불가
    </div>`;
  }

  /** @returns {TemplateResult|''} */
  function accountBanner() {
    const text = accountBannerText();
    if (!text) {
      return '';
    }
    return html`<div
      class="settings-dialog__banner"
      data-account-warning
      role="alert"
    >
      ${text}
    </div>`;
  }

  /**
   * One profile's preset bar: preset select · `적용` · name · save · delete on
   * one line, with the changed-keys preview under it. The list, the selection
   * and the name box are all that profile's own, so a choice made here never
   * reaches the other tab's bar (§6.1).
   *
   * A server with no quick_fix lane locks the WHOLE quick fix bar, not its
   * `적용` alone (§6.1); the general bar is untouched by that probe because a
   * general apply writes no quick_fix key (§4).
   *
   * @param {'general'|'quick_fix'} profile
   * @returns {TemplateResult}
   */
  function presetStripTemplate(profile) {
    const presets = presetsOf(profile);
    const chosen_id = preset_choice[profile];
    const selected_preset = selectedPresetOf(profile);
    const preset_diff = selected_preset
      ? buildPresetDiff(
          executionDraftSettings(profile),
          isRecord(selected_preset.settings) ? selected_preset.settings : {},
          profile
        )
      : null;
    const lane_locked = profile === 'quick_fix' && !supportsQuickFixLane();
    const lane_title = lane_locked ? QUICK_FIX_UNSUPPORTED : '';
    const value_change = Boolean(preset_diff && preset_diff.rows.length > 0);
    const record_matches =
      selected_preset !== null &&
      appliedPresetIdOf(profile) === selected_preset.id;
    const apply_title = presetApplyTitle({
      lane_locked,
      chosen: selected_preset !== null,
      value_change,
      record_matches
    });
    const save_title = lane_locked
      ? QUICK_FIX_UNSUPPORTED
      : `${
          selected_preset
            ? '현재 화면의 실행 설정을 이 프리셋에 저장합니다 (프리셋 → 설정 방향이 아님)'
            : '현재 화면의 실행 설정을 새 프리셋으로 저장합니다'
        } — ${PRESET_LIST_GLOBAL}`;
    return html`
      ${assignmentCriteria({
        ...queueOf(),
        grade_snapshot: binding.grades?.()?.snapshot(),
        auto_pool: binding.autoPoolStore?.get()
      })}
      <div class="settings-dialog__preset-bar" data-preset-bar=${profile}>
        <select
          class="ui-select"
          aria-label="실행 프리셋"
          title=${lane_title}
          ?disabled=${lane_locked}
          .value=${live(chosen_id)}
          @change=${(/** @type {Event} */ ev) => {
            preset_choice[profile] = String(
              /** @type {HTMLSelectElement} */ (ev.target).value
            );
            doRender();
          }}
        >
          <option value="" ?selected=${chosen_id === ''}>실행 프리셋…</option>
          ${presets.map(
            (preset) =>
              html`<option
                value=${preset.id}
                ?selected=${preset.id === chosen_id}
              >
                ${preset.name}
              </option>`
          )}
        </select>
        <button
          type="button"
          class="op-btn op-btn--primary settings-dialog__btn settings-dialog__btn--primary"
          data-preset-apply-global
          title=${apply_title}
          ?disabled=${applying ||
          lane_locked ||
          selected_preset === null ||
          (!value_change && record_matches)}
          @click=${() => onApplyPresetGlobally(profile)}
        >
          적용
        </button>
        <input
          type="text"
          class="ui-input settings-dialog__preset-name"
          placeholder=${selected_preset
            ? '이름 (비우면 유지)'
            : '새 프리셋 이름'}
          aria-label="프리셋 이름"
          title=${lane_title}
          ?disabled=${lane_locked}
          .value=${live(preset_name_draft[profile])}
          @input=${(/** @type {Event} */ ev) => {
            preset_name_draft[profile] = String(
              /** @type {HTMLInputElement} */ (ev.target).value
            );
          }}
        />
        <button
          type="button"
          class="op-btn settings-dialog__btn"
          data-preset-save
          title=${save_title}
          ?disabled=${lane_locked}
          @click=${() => onSavePreset(profile)}
        >
          ${selected_preset ? '현재 설정으로 덮어쓰기' : '새 프리셋 저장'}
        </button>
        <button
          type="button"
          class="op-btn settings-dialog__btn"
          data-preset-delete
          title=${lane_title}
          ?disabled=${lane_locked || selected_preset === null}
          @click=${() => onDeletePreset(profile)}
        >
          삭제
        </button>
      </div>
      ${preset_diff ? presetDiffTemplate(preset_diff) : ''}
    `;
  }

  /**
   * @param {Record<string, boolean>} visibility
   * @returns {TemplateResult}
   */
  function orchestrationGroup(visibility) {
    const catalog = runnerCatalog();
    const orchestration = currentOrchestrationValues();
    const runtime = orchestrationRuntime();
    const models = [
      ...(supportsAssignment() ? ['auto'] : []),
      ...orchestrationModelOptions(
        catalog,
        supportsAssignment() ? orchestration.orchestration_runtime : runtime
      )
    ];
    const efforts = orchestrationEffortOptions(
      catalog,
      supportsAssignment() ? orchestration.orchestration_runtime : runtime,
      orchestration.orchestration_model || AUTO_LITERAL
    ).filter((effort) => supportsAssignment() || effort !== AUTO_LITERAL);
    return html`<div class="settings-dialog__group">
      <div class="settings-dialog__group-title">총괄</div>
      ${supportsAssignment()
        ? selectRow(
            'orchestration_runtime',
            '런타임',
            ['auto', ...orchestrationRuntimeOptions(catalog)],
            onWorkerChange,
            orchestration
          )
        : html`<div class="settings-dialog__row">
            <span class="settings-dialog__row-label">런타임</span>
            <span class="settings-dialog__controls">
              <select
                class="ui-select ui-select--bare"
                aria-label="런타임"
                data-key="orchestration_runtime"
                .value=${live(runtime || UNSET)}
                @change=${(/** @type {Event} */ ev) =>
                  onOrchestrationRuntimeChange(
                    String(/** @type {HTMLSelectElement} */ (ev.target).value)
                  )}
              >
                ${orchestrationRuntimeOptions(catalog).map(
                  (option) =>
                    html`<option
                      value=${option}
                      ?selected=${option === runtime}
                    >
                      ${option}
                    </option>`
                )}
              </select>
              <span class="settings-dialog__hint"
                >이 provider의 모델만 냅니다</span
              >
            </span>
          </div>`}
      ${selectRow(
        'orchestration_model',
        '모델',
        models,
        onWorkerChange,
        orchestration
      )}
      ${selectRow(
        'orchestration_effort',
        '추론 강도',
        efforts,
        onWorkerChange,
        orchestration
      )}
      ${visibility.orchestration_speed
        ? selectRow(
            'orchestration_speed',
            '속도',
            IMPL_SPEEDS,
            onWorkerChange,
            orchestration
          )
        : ''}
    </div>`;
  }

  /**
   * @param {Record<string, boolean>} visibility
   * @returns {TemplateResult}
   */
  function implGroup(visibility) {
    const catalog = runnerCatalog();
    // No 실행 방식 row here: `impl_dispatch` is user_write_only per bead and has
    // no workspace-global storage (UI-bu6d §6), so this layer can never disable
    // the delegation rows and never offers the choice that would.
    const runtime = session_draft.impl_runtime;
    const model = session_draft.impl_model;
    return html`<div class="settings-dialog__group">
      <div class="settings-dialog__group-title">
        구현
        <span class="settings-dialog__hint"
          >이슈 핀이 있으면 핀이 우선합니다</span
        >
      </div>
      ${selectRow(
        'impl_runtime',
        '위임 대상',
        IMPL_RUNTIMES,
        onSessionChange,
        session_draft
      )}
      ${selectRow(
        'impl_model',
        '모델',
        implModelOptions(catalog, runtime),
        onSessionChange,
        session_draft
      )}
      ${selectRow(
        'impl_effort',
        'effort',
        implEffortOptions(catalog, runtime, model),
        onSessionChange,
        session_draft
      )}
      ${visibility.impl_speed
        ? selectRow(
            'impl_speed',
            '속도',
            IMPL_SPEEDS,
            onSessionChange,
            session_draft
          )
        : ''}
    </div>`;
  }

  /**
   * @param {Record<string, boolean>} visibility
   * @returns {TemplateResult}
   */
  function reviewGatesGroup(visibility) {
    return html`<div class="settings-dialog__group">
      <div class="settings-dialog__group-title">
        리뷰 게이트
        <span class="settings-dialog__hint">모델 · effort · 속도</span>
      </div>
      ${execution_subtab === 'session_review'
        ? html`${sessionReviewRuntime(review_runtime, (runtime) => {
            review_runtime = runtime;
            doRender();
          })}${gateRow(
            '사양 리뷰',
            'spec',
            `${review_runtime}_spec_review_model`,
            REVIEW_STEP_MODELS,
            `${review_runtime}_spec_review_effort`,
            `${review_runtime}_spec_review_speed`,
            visibility[`${review_runtime}_spec_review_speed`]
          )}
          ${gateRow(
            '계획 리뷰',
            'plan',
            `${review_runtime}_plan_review_model`,
            [...PLAN_REVIEW_MODELS, 'self'],
            `${review_runtime}_plan_review_effort`,
            `${review_runtime}_plan_review_speed`,
            visibility[`${review_runtime}_plan_review_speed`]
          )} `
        : gateRow(
            '구현 리뷰',
            'impl',
            execution_subtab === 'quick_fix'
              ? 'quick_fix_impl_review_model'
              : 'impl_review_model',
            REVIEW_STEP_MODELS,
            execution_subtab === 'quick_fix'
              ? 'quick_fix_impl_review_effort'
              : 'impl_review_effort',
            execution_subtab === 'quick_fix'
              ? 'quick_fix_impl_review_speed'
              : 'impl_review_speed',
            execution_subtab === 'quick_fix'
              ? visibility.quick_fix_impl_review_speed
              : visibility.impl_review_speed
          )}
    </div>`;
  }

  /** Copy a server with no quick_fix lane locks the whole tab with (§6.1). */
  function quickFixDisabledTitle() {
    return supportsQuickFixLane() ? null : QUICK_FIX_UNSUPPORTED;
  }

  /**
   * One quick_fix row. The rows edit the PREFIXED storage keys the kv object
   * and the queue keep, and the label resolution sees the general layer behind
   * them so an empty row names what it falls through to.
   *
   * @param {string} key
   * @param {string} label
   * @param {ReadonlyArray<string>} choices
   * @param {(key: string, value: string) => void} onChange
   * @param {Record<string, string|null|undefined>} source
   * @returns {TemplateResult}
   */
  function quickFixRow(key, label, choices, onChange, source) {
    return selectRow(
      key,
      label,
      choices,
      onChange,
      source,
      !supportsQuickFixLane(),
      { ...session_draft, ...currentOrchestrationValues() },
      'quick_fix',
      quickFixDisabledTitle()
    );
  }

  /**
   * The quick_fix tab's orchestration group — what carries a quick fix Bead's
   * own worker model, effort and speed (§6.1).
   *
   * @param {Record<string, boolean>} visibility
   * @returns {TemplateResult}
   */
  function quickFixOrchestrationGroup(visibility) {
    const catalog = runnerCatalog();
    const orchestration = currentOrchestrationValues();
    const disabled_title = quickFixDisabledTitle();
    const orchestration_efforts = orchestrationEffortOptions(
      catalog,
      null,
      null
    ).filter((effort) => supportsAssignment() || effort !== AUTO_LITERAL);
    return html`<div
      class="settings-dialog__group"
      data-quick-fix-group="orchestration"
      title=${disabled_title || ''}
    >
      <div class="settings-dialog__group-title">
        오케스트레이션
        <span class="settings-dialog__hint"
          >${'비어 있는 값은 일반 프로파일로 떨어집니다.'}</span
        >
      </div>
      ${supportsAssignment()
        ? quickFixRow(
            'quick_fix_orchestration_runtime',
            '런타임',
            ['auto', ...orchestrationRuntimeOptions(catalog)],
            onWorkerChange,
            orchestration
          )
        : ''}
      ${quickFixRow(
        'quick_fix_orchestration_model',
        '모델',
        [
          ...(supportsAssignment() ? ['auto'] : []),
          ...orchestrationModelOptions(
            catalog,
            orchestration.quick_fix_orchestration_runtime
          )
        ],
        onWorkerChange,
        orchestration
      )}
      ${quickFixRow(
        'quick_fix_orchestration_effort',
        'effort',
        orchestration_efforts,
        onWorkerChange,
        orchestration
      )}
      ${visibility.quick_fix_orchestration_speed
        ? quickFixRow(
            'quick_fix_orchestration_speed',
            '속도',
            IMPL_SPEEDS,
            onWorkerChange,
            orchestration
          )
        : ''}
    </div>`;
  }

  /**
   * The quick_fix tab's implementation group. `실행 방식` leads it because it
   * governs whether the delegation rows exist at all; on `main` those rows are
   * absent from the template, not hidden, and the values they would edit stay
   * stored (UI-7yh2 §3.5).
   *
   * @param {Record<string, boolean>} visibility
   * @returns {TemplateResult}
   */
  function quickFixImplGroup(visibility) {
    const catalog = runnerCatalog();
    const disabled_title = quickFixDisabledTitle();
    // A quick fix model can supply the runtime when the route omits one.
    const models = implModelOptions(catalog, undefined).filter(
      (token) => supportsAssignment() || token !== AUTO_LITERAL
    );
    const efforts = implEffortOptions(catalog, undefined, undefined);
    return html`<div
      class="settings-dialog__group"
      data-quick-fix-group="impl"
      title=${disabled_title || ''}
    >
      <div class="settings-dialog__group-title">
        구현
        <span class="settings-dialog__hint"
          >${'실행 방식은 quick fix에서만 저장소 값입니다 · 이슈 핀이 있으면 핀이 우선합니다'}</span
        >
      </div>
      ${quickFixRow(
        'quick_fix_impl_dispatch',
        '실행 방식',
        IMPL_DISPATCHES,
        onSessionChange,
        session_draft
      )}
      ${quickFixDelegated()
        ? html`
            ${quickFixRow(
              'quick_fix_impl_runtime',
              '위임 대상',
              supportsAssignment() ? IMPL_RUNTIMES : QUICK_FIX_IMPL_RUNTIMES,
              onSessionChange,
              session_draft
            )}
            ${quickFixRow(
              'quick_fix_impl_model',
              '모델',
              models,
              onSessionChange,
              session_draft
            )}
            ${quickFixRow(
              'quick_fix_impl_effort',
              'effort',
              efforts,
              onSessionChange,
              session_draft
            )}
            ${visibility.quick_fix_impl_speed
              ? quickFixRow(
                  'quick_fix_impl_speed',
                  '속도',
                  IMPL_SPEEDS,
                  onSessionChange,
                  session_draft
                )
              : ''}
          `
        : html`<div class="settings-dialog__row" data-quick-fix-main-hint>
            <span class="settings-dialog__row-label"></span>
            <span class="settings-dialog__controls">
              <span class="settings-dialog__hint"
                >메인 세션이 직접 구현합니다</span
              >
            </span>
          </div>`}
    </div>`;
  }

  /** @param {'general'|'quick_fix'} profile */
  function controllerSummary(profile) {
    const queue = queueOf();
    if (!queue || (profile === 'quick_fix' && !supportsQuickFixLane())) {
      return '설정 미확인';
    }
    const rows = resolveExecutionSettings({
      global: queue,
      execution_defaults: executionProjection(),
      runner_catalog: runnerCatalog(),
      route: profile
    });
    const model = rows.orchestration_model.value;
    const effort = rows.orchestration_effort.value;
    if (!model) {
      return '모델 미확인';
    }
    const name = model[0].toUpperCase() + model.slice(1);
    if (model === 'auto') {
      return effort === 'auto'
        ? '난이도 기준 자동'
        : '모델 자동 · 강도 ' + (effort ? effort + ' 고정' : '기본값');
    }
    if (effort === 'auto') {
      return '모델 ' + name + ' 고정 · 강도 자동';
    }
    return '난이도와 무관하게 ' + name + ' · ' + (effort || 'CLI 기본');
  }

  /** @param {'general'|'quick_fix'} profile */
  function controllerGroup(profile) {
    const quick = profile === 'quick_fix';
    const prefix = quick ? 'quick_fix_' : '';
    const label = quick ? '빠른 수정' : '일반';
    const automatic = () => {
      const patch = {
        [prefix + 'orchestration_model']: 'auto',
        [prefix + 'orchestration_effort']: 'auto'
      };
      Object.assign(worker_draft, patch);
      doRender();
      void saveOrchestration(patch);
    };
    return html`<section
      data-controller-profile=${profile}
      aria-label=${label + ' 총괄'}
    >
      <div class="settings-dialog__controls">
        <strong>${label}</strong>
        ${supportsAssignment()
          ? html`<button
              type="button"
              class="op-btn"
              data-controller-auto=${profile}
              aria-label=${label + ' 모델·강도 자동'}
              ?disabled=${(quick && !supportsQuickFixLane()) ||
              binding.working?.() === false}
              @click=${automatic}
            >
              모델·강도 자동
            </button>`
          : ''}
      </div>
      ${quick
        ? quickFixOrchestrationGroup(speedVisibility())
        : orchestrationGroup(speedVisibility())}
    </section>`;
  }

  function assignmentSection() {
    return html`<div class="difficulty-stack">
      <div class="ui-notice" data-controller-summary>
        <strong
          >${binding.targetName?.() || root_dir || '연결된 저장소'}</strong
        >
        <div>일반 · ${controllerSummary('general')}</div>
        <div>빠른 수정 · ${controllerSummary('quick_fix')}</div>
      </div>
      ${supportsAssignment()
        ? ''
        : html`<div class="ui-notice ui-notice--warn">
            자동 배정을 확인하지 못했습니다. 고정 설정은 계속 사용할 수
            있습니다.
          </div>`}
      ${controllerGroup('general')} ${controllerGroup('quick_fix')}
      ${binding.grades?.()?.template()}
    </div>`;
  }

  function assignmentLink() {
    return html`<div class="settings-dialog__controls">
      <button
        type="button"
        class="op-btn op-btn--ghost"
        data-open-assignment
        @click=${binding.onOpenAssignment}
      >
        총괄 모델·강도 · 배정 기준 ›
      </button>
    </div>`;
  }

  /**
   * The execution sub tab selector and the selected repository form.
   *
   * @returns {TemplateResult}
   */
  function executionSection() {
    const subtabs = executionSubtabs(execution_subtab, (tab) => {
      execution_subtab = tab;
      binding.onExecutionSubtabChange?.(tab);
      doRender();
    });
    if (session_loading) {
      return html`<div class="settings-dialog__empty">불러오는 중…</div>`;
    }
    const visibility = speedVisibility();
    return html`
      ${subtabs} ${sessionWarningBanner()} ${projectionBanner()}
      ${execution_subtab === 'worker'
        ? html`
            <section class="settings-dialog__block" data-exec-block="worker">
              <div class="settings-dialog__block-title">
                워커
                <span class="settings-dialog__hint"
                  >Worker와 대화형 세션이 함께 쓰는 실행 프로파일</span
                >
              </div>
              ${presetStripTemplate('general')}
              ${supportsAssignment() && binding.onOpenAssignment
                ? assignmentLink()
                : orchestrationGroup(visibility)}
              ${implGroup(visibility)} ${reviewGatesGroup(visibility)}
              ${systemPromptSection()}
            </section>
          `
        : execution_subtab === 'quick_fix'
          ? html`<section
              class="settings-dialog__block"
              data-exec-block="quick_fix"
              title=${quickFixDisabledTitle() || ''}
            >
              <div class="settings-dialog__block-title">quick fix</div>
              ${supportsQuickFixLane()
                ? ''
                : html`<p class="settings-dialog__hint">
                    ${QUICK_FIX_UNSUPPORTED}
                  </p>`}
              ${presetStripTemplate('quick_fix')}
              ${supportsAssignment() && binding.onOpenAssignment
                ? assignmentLink()
                : quickFixOrchestrationGroup(visibility)}
              ${quickFixImplGroup(visibility)} ${reviewGatesGroup(visibility)}
            </section>`
          : html`<section
              class="settings-dialog__block"
              data-exec-block="session_review"
            >
              <p class="settings-dialog__hint">${SESSION_REVIEW_NOTICE}</p>
              ${reviewGatesGroup(visibility)}
            </section>`}
    `;
  }

  /**
   * One runner's `한도 대응` rows: always this repo's own policy, editable —
   * no server-global setting overrides it (UI-32oq §4.1).
   *
   * @param {'claude'|'codex'|'agy'} runner
   * @param {string} label
   * @returns {TemplateResult}
   */
  function limitRows(runner, label) {
    return html`${limit_editor.template(runner, label, {
      mode_label: '자동 전환',
      default_row: accountRow(`${runner}_account`, 'default 계정', runner)
    })}
    ${runner === 'agy' ? '' : pinnedEmptyWarning(runner)}`;
  }

  /**
   * The warning a runner gets when this repo waits, its pin is empty and the
   * active-login auto switch is on (UI-32oq §4.4) — an empty pin follows that
   * switch, so `기다림` alone does not keep the account. Nothing is locked.
   *
   * @param {'claude'|'codex'} runner
   * @returns {TemplateResult|''}
   */
  function pinnedEmptyWarning(runner) {
    const state = limitPolicyState();
    if (!state || !account_read) {
      return '';
    }
    const key = `${runner}_account`;
    const warns = warnsPinnedEmpty({
      mode: limit_editor.policyOf(runner).mode,
      pinned: Object.hasOwn(account_draft, key) ? account_draft[key] : UNSET,
      auto_switch: state.runners[runner]?.auto_switch === true
    });
    if (!warns) {
      return '';
    }
    return html`<div
      class="settings-dialog__banner"
      data-limit-pinned-warning=${runner}
      role="note"
    >
      ${PINNED_EMPTY_WARNING}
    </div>`;
  }

  /**
   * The active-login status line with its `활성 계정` link (UI-32oq §4.4).
   *
   * @returns {TemplateResult|''}
   */
  function activeLoginLine() {
    const state = account_catalog_loading ? null : limitPolicyState();
    if (!binding.limitPolicySettingsStore) {
      return '';
    }
    const open = binding.onOpenActiveAccount;
    return html`<p
      class="settings-dialog__hint-block settings-dialog__login-line"
      data-account-login-status
    >
      <span data-account-login-text
        >${accountTabStatusText(account_catalog, state)}</span
      >
      ${open
        ? html`<button
            type="button"
            class="op-btn op-btn--ghost"
            data-open-active-account
            @click=${() => open()}
          >
            활성 계정 ›
          </button>`
        : ''}
    </p>`;
  }

  /**
   * This repo's pinned accounts and per-runner limit policy. Neither is part of
   * an execution preset, so neither belongs on the `실행` tab.
   *
   * Two lines come from the active-login settings (UI-32oq §4.4): the
   * active-login status line with its `활성 계정` link above the group, and
   * the per-runner pinned-empty warning under each runner's limit rows.
   *
   * @returns {TemplateResult}
   */
  function accountSection() {
    return html`
      ${accountBanner()} ${activeLoginLine()}
      <div class="settings-dialog__group" data-exec-accounts-group="claude">
        <div class="settings-dialog__group-title">Claude 이 저장소 Worker</div>
        ${limitRows('claude', 'Claude')}
      </div>
      <div class="settings-dialog__group" data-exec-accounts-group="codex">
        <div class="settings-dialog__group-title">Codex 이 저장소 Worker</div>
        ${limitRows('codex', 'Codex')}
        ${codex_credit_controls.template(account_catalog.codex?.accounts || [])}
      </div>
      <div class="settings-dialog__group" data-exec-accounts-group="agy">
        <div class="settings-dialog__group-title">agy 이 저장소 Worker</div>
        ${limitRows('agy', 'agy')}
      </div>
    `;
  }

  /**
   * Use the same repository binding, revision and conflict budget as other
   * queue settings. The two switches never imply each other or bulk mode.
   *
   * @param {'auto_advance'|'auto_merge'} key
   * @param {boolean} on
   */
  async function setAutomation(key, on) {
    if (!binding.working?.() || destroyed || queueOf()?.[key] !== !on) {
      return;
    }
    try {
      const result = await sendQueueCas(
        key === 'auto_merge'
          ? 'worker-merge-auto-toggle'
          : 'worker-automation-toggle',
        { on }
      );
      if (!destroyed && result?.applied !== true) {
        notify('자동화 설정을 변경하지 못했습니다. 최신 상태를 확인하세요.');
      }
    } catch (err) {
      if (!destroyed) {
        notify(errorText(err));
      }
    }
    doRender();
  }

  /**
   * @returns {TemplateResult}
   */
  function paneTemplate() {
    if (active_section === 'quick' && binding.openQuickDetail) {
      return quickSettings({
        queue: queueOf(),
        accounts:
          account_read && account_layer.state !== 'unusable'
            ? account_baseline
            : null,
        catalog: account_catalog,
        presets: presetState()?.presets,
        setAutomation: binding.working?.() ? setAutomation : undefined,
        open: binding.openQuickDetail
      });
    }
    const account = active_section === 'account';
    const state = account ? save_state.account : save_state.execution;
    const status =
      state === 'revision_conflict'
        ? '다른 창에서 변경됨 · 최신값을 확인하세요'
        : state === 'unconfirmed'
          ? '저장 결과 미확인 · 다시 열어 확인하세요'
          : state === 'partial'
            ? '실행 설정만 저장됨 · 오케스트레이션 미적용'
            : state === 'verified'
              ? '저장값 재확인 · 다음 실행부터 적용'
              : state === 'saved'
                ? '저장됨 · 다음 실행부터 적용'
                : '';
    return html`${status
      ? html`<div
          class=${state === 'saved' || state === 'verified'
            ? 'ui-notice'
            : 'ui-notice ui-notice--warn'}
          role="status"
          data-save-state=${state}
        >
          ${status}
        </div>`
      : ''}
    ${account
      ? accountSection()
      : active_section === 'assignment'
        ? assignmentSection()
        : executionSection()}`;
  }

  function doRender() {
    if (destroyed) {
      return;
    }
    render(paneTemplate(), mount_element);
  }

  return {
    hasDraft: () =>
      Object.keys(buildSessionDefaultsPatch(session_baseline, session_draft))
        .length > 0 ||
      Object.keys(accountPatch()).length > 0 ||
      Object.keys(worker_draft).length > 0 ||
      Object.values(preset_name_draft).some(Boolean),
    /** Reset the per-open drafts and read the bound repo's kv layers. */
    load() {
      ++generation;
      session_read = false;
      session_revision = null;
      account_revision = null;
      account_read = false;
      account_baseline = {};
      account_draft = {};
      account_layer = { state: 'absent', values: {}, warnings: [] };
      save_state.account = '';
      save_state.execution = '';
      session_baseline = {};
      session_draft = {};
      session_warnings = [];
      window.addEventListener('focus', onWindowFocus);
      worker_draft = {};
      orchestration_runtime = null;
      /** @type {Promise<void>[]} */
      const pending = [
        loadSessionDefaults({ initial: true }),
        loadWorkspaceAccounts()
      ];
      if (!account_catalog_loaded) {
        pending.push(loadAccountCatalog());
      }
      return Promise.all(pending).then(() => undefined);
    },
    /**
     * Draw one of {@link PANE_SECTIONS}. Called with nothing it redraws
     * whatever section is on screen, which is what a store fanout wants.
     *
     * @param {string} [section]
     */
    render(section) {
      if (
        typeof section === 'string' &&
        (PANE_SECTIONS.includes(section) ||
          (section === 'quick' && binding.openQuickDetail))
      ) {
        active_section = section;
      }
      doRender();
    },
    /** Test/inspection seam: the draft this pane would save. */
    sessionDraft: () => ({ ...session_draft }),
    destroy() {
      destroyed = true;
      ++generation;
      codex_credit_controls.destroy();
      unsubscribe_limit_policy?.();
      window.removeEventListener('focus', onWindowFocus);
      // lit owns every listener it installed inside this host, so clearing the
      // host through lit is what releases them. The clear MUST go through
      // `render` — `replaceChildren()` would
      // eject lit's marker nodes and break the next pane mounted on this same
      // host (the monitor panel reuses one host for every repo).
      render(html``, mount_element);
    }
  };
}
