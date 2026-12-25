/**
 * The settings dialog's `저장소` tab for ONE target repository (UI-f2sy §7,
 * UI-32oq §4.4–§4.5).
 *
 * What a repository owns beyond its execution profile lives here, in this
 * order: the concurrency cap, serial-lane count and declared base; `main 동기화`
 * (the `base_sync_accept_local_commits` session default); `옆 창` (the
 * `side_agent` session default); `작업 중 생긴 선행·후속` (opening their spec
 * windows, placing what those windows finished, and placing the small ones);
 * the repo-operation declaration block the Worker tab draws inline, with the
 * button that opens the same timeline drawer the monitor badge opens; and a
 * stored `workflow_mode` that no screen edits any more, drawn read-only with
 * `지우기` only while one is stored.
 *
 * The queue material is that repository's monitor pipeline entry. A repository
 * whose entry is absent still has its `workspaces_state` row, so only the two
 * concurrency controls and the spec window switch are drawn for it
 * (fail-quiet): the declaration, the base and the timeline need the entry's
 * `workspace_info`, `declared_base` and `repo_operations`. The session-default
 * material is this pane's own `get-session-defaults` read.
 *
 * Every mutation carries this repository's `root_dir`; a queue CAS conflict is
 * retried once on the revision the server answered with, except for the spec
 * window switch, which shows the latest value instead; and a session-default
 * write sends the one key it changes so it never clobbers another surface's.
 */
import { html, render } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import { errorText } from '../../utils/error-text.js';
import { showToast } from '../../utils/toast.js';
import { createRepoOpsLogViewer } from '../worker/repo-ops-log-viewer.js';
import { createRepoOpsSettings } from '../worker/repo-ops-settings.js';
import { createQueueSwitch } from './queue-switch.js';
import {
  confirmedRevision,
  hasRevision,
  saveValues
} from './save-confirmation.js';
import { SIDE_AGENTS } from './session-model.js';

/** Lower bound of the concurrency cap, mirroring the server's `MIN_SLOTS`. */
const MIN_SLOTS = 1;

/** Upper bound of the fixed serial-lane set, mirroring the server's 1..5. */
const SERIAL_LANE_MAX = 5;

/** The session-default key the `main 동기화` row writes (a contract bool). */
const BASE_SYNC_KEY = 'base_sync_accept_local_commits';

/** The session-default key the `옆 창` row writes (a contract enum). */
const SIDE_AGENT_KEY = 'side_agent';

/** Placing what an automatically opened spec window finished (absent is on). */
const AUTHORING_PLACEMENT_KEY = 'authoring_auto_placement';

/** Placing small prerequisites and follow-ups (absent is on). */
const FOLLOWUP_PLACEMENT_KEY = 'followup_auto_placement';

/** What applies now for opening spec windows; the queue carries it. */
const AUTHORING_OPEN_FIELD = 'spec_authoring_auto_open_effective';

/**
 * Stored session defaults no screen edits any more (UI-32oq §4.5), in display
 * order, with what the read-only line calls each.
 *
 * @type {ReadonlyArray<{ key: string, label: string, hint: string }>}
 */
export const STORED_ONLY_KEYS = [
  {
    key: 'workflow_mode',
    label: '워크플로 모드',
    hint: '대화형 세션의 진입 질문 여부입니다 — 지우면 계약 기본값을 따릅니다'
  }
];

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {any} queue
 * @returns {number}
 */
function revisionOf(queue) {
  return isRecord(queue) && typeof queue.revision === 'number'
    ? queue.revision
    : 0;
}

/**
 * Mount the tab into `host`.
 *
 * @param {HTMLElement} host
 * @param {{
 *   root_dir: string,
 *   transport: (type: any, payload?: unknown) => Promise<any>,
 *   stateRow: () => any,
 *   pipelineItem: () => any,
 *   adopted: () => any,
 *   onQueueAdopt: (queue: any) => void,
 *   onOpenRepoOps: () => void,
 *   notify?: (message: string) => void
 * }} options
 * @returns {{ load: () => Promise<void>, render: () => void, destroy: () => void, hasDraft: () => boolean }}
 */
export function createRepoPane(host, options) {
  const root_dir = options.root_dir;
  const notify =
    options.notify || ((message) => showToast(message, 'error', 4000));
  let destroyed = false;

  /**
   * The repository's session-default values as the server last reported them,
   * or `null` before the first read lands (the rows are not drawn then).
   *
   * @type {Record<string, unknown>|null}
   */
  let session_values = null;
  /** @type {import('./save-confirmation.js').SettingsRevision|null} */
  let revision = null;
  /** @type {string[]} */
  let session_warnings = [];
  let session_failed = false;
  /** Session-default writes run one at a time, like the execution pane's. */
  /** @type {Promise<void>} */
  let session_chain = Promise.resolve();

  /** @param {any} res */
  function adoptSessionReply(res) {
    if (!isRecord(res)) {
      return;
    }
    revision = confirmedRevision(res, root_dir);
    session_values = isRecord(res.values) ? { ...res.values } : {};
    session_warnings = Array.isArray(res.warnings) ? res.warnings : [];
    session_failed = false;
  }

  /** Read this repository's session defaults. */
  async function loadSessionDefaults() {
    try {
      const res = await options.transport('get-session-defaults', { root_dir });
      if (destroyed) {
        return;
      }
      adoptSessionReply(res);
    } catch (err) {
      if (destroyed) {
        return;
      }
      session_failed = true;
      notify(`저장소 세션 기본값을 읽지 못했습니다: ${errorText(err)}`);
    }
    doRender();
  }

  /**
   * Write ONE session-default key. `null` is the server's deletion request.
   *
   * @param {string} key
   * @param {string|boolean|null} value
   */
  function writeSessionKey(key, value) {
    session_chain = session_chain.then(async () => {
      if (destroyed) {
        return;
      }
      try {
        const payload = {
          values: { [key]: value },
          ...(revision ? { expected_revision: revision.revision } : {}),
          root_dir
        };
        const res = revision
          ? await saveValues(options.transport, 'set-session-defaults', payload)
          : await options.transport('set-session-defaults', payload);
        if (destroyed) {
          return;
        }
        adoptSessionReply(res);
      } catch (err) {
        if (destroyed) {
          return;
        }
        if (/** @type {any} */ (err)?.current) {
          adoptSessionReply(/** @type {any} */ (err).current);
        }
        notify(`저장소 설정 저장 실패: ${errorText(err)}`);
      }
      doRender();
    });
  }

  /**
   * The newest queue facts. A mutation reply wins only while it is not older
   * than what the monitor pushed since.
   *
   * @param {string} [field] - Take only a source that reports this boolean.
   * @returns {any}
   */
  function freshestQueue(field) {
    /** @type {any} */
    let best = null;
    for (const candidate of [
      options.adopted(),
      options.pipelineItem(),
      options.stateRow()
    ]) {
      if (
        isRecord(candidate) &&
        (field === undefined || typeof candidate[field] === 'boolean') &&
        (best === null || revisionOf(candidate) > revisionOf(best))
      ) {
        best = candidate;
      }
    }
    return best;
  }

  /**
   * The decorated queue the declaration block reads: the pipeline entry, with
   * a mutation reply laid over it while the reply is not older. `null` when the
   * repository has no entry.
   *
   * @returns {any}
   */
  function entryQueue() {
    const item = options.pipelineItem();
    if (!isRecord(item)) {
      return null;
    }
    const adopted = options.adopted();
    return isRecord(adopted) && revisionOf(adopted) >= revisionOf(item)
      ? adopted
      : item;
  }

  /**
   * @param {unknown} res
   */
  function adopt(res) {
    const queue = isRecord(res) ? res.queue : null;
    if (isRecord(queue)) {
      options.onQueueAdopt(queue);
    }
  }

  /**
   * One repo-scoped CAS mutation. A conflict is retried ONCE on the revision the
   * reply carried, the way every other repo mutation on the monitor does. A
   * reply that lands after `destroy()` (the window closed or moved to another
   * target) is dropped: no adoption, no retry, no notice.
   *
   * @param {string} type
   * @param {Record<string, unknown>} payload
   * @returns {Promise<any>}
   */
  async function sendCas(type, payload) {
    if (destroyed || !hasRevision(freshestQueue())) {
      return null;
    }
    const attempt = () =>
      options.transport(type, {
        ...payload,
        root_dir,
        expected_revision: revisionOf(freshestQueue())
      });
    try {
      let res = await attempt();
      if (destroyed) {
        return null;
      }
      adopt(res);
      if (res && res.conflict) {
        res = await attempt();
        if (destroyed) {
          return null;
        }
        adopt(res);
      }
      return res;
    } catch (err) {
      if (!destroyed) {
        notify(`저장소 설정 저장 실패: ${errorText(err)}`);
      }
      return null;
    }
  }

  /**
   * @param {Event} ev
   */
  async function onSlotsChange(ev) {
    const input = /** @type {HTMLInputElement} */ (ev.target);
    const parsed = Number.parseInt(input.value, 10);
    if (Number.isFinite(parsed)) {
      await sendCas('worker-queue-set-slots', {
        slots: Math.max(MIN_SLOTS, parsed)
      });
    }
    doRender();
  }

  /**
   * A shrink that returns waiting entries to the parallel lane is announced, so
   * the move is never silent.
   *
   * @param {Event} ev
   */
  async function onSerialLanesChange(ev) {
    const select = /** @type {HTMLSelectElement} */ (ev.target);
    const count = Number.parseInt(select.value, 10);
    if (!Number.isInteger(count) || count < 1 || count > SERIAL_LANE_MAX) {
      doRender();
      return;
    }
    const lanes = freshestQueue()?.serial_lanes;
    const truncated = (Array.isArray(lanes) ? lanes : [])
      .slice(count)
      .reduce(
        (/** @type {number} */ sum, /** @type {any} */ lane) =>
          sum + (Array.isArray(lane?.entries) ? lane.entries.length : 0),
        0
      );
    const res = await sendCas('worker-queue-set-serial-lane-count', { count });
    if (res && res.applied && truncated > 0) {
      showToast(`직렬 레인 축소 — ${truncated}개 항목이 병렬 대기로 이동`);
    }
    doRender();
  }

  const authoring_open = createQueueSwitch({
    type: 'worker-queue-set-spec-authoring-auto-open',
    field: AUTHORING_OPEN_FIELD,
    failed: '스펙 작성 창 자동 열기 설정을 확인하지 못했습니다.',
    transport: (type, payload) =>
      destroyed ? Promise.resolve(null) : options.transport(type, payload),
    adopt: (_root, queue) => {
      if (!destroyed && revisionOf(queue) >= revisionOf(freshestQueue())) {
        options.onQueueAdopt(queue);
      }
    },
    render: () => doRender(),
    report: (message) => {
      if (!destroyed) {
        notify(message);
      }
    }
  });

  const log_viewer = createRepoOpsLogViewer({ parent: host });

  /** @param {MouseEvent} event */
  function openLog(event) {
    const control =
      event.target instanceof Element
        ? event.target.closest('[data-seam="log-view-open"]')
        : null;
    if (control instanceof HTMLElement) {
      log_viewer.openFrom(control);
    }
  }

  const repo_ops_settings = createRepoOpsSettings({
    getWorkspacePath: () => (destroyed ? '' : root_dir),
    queueStore: {
      get: () => entryQueue() || {},
      set: (queue) => {
        if (!destroyed) {
          options.onQueueAdopt(queue);
        }
      }
    },
    // The declaration block sends its own ops without a repository; this window
    // is bound to one, so the wrapper names it on every request. After
    // `destroy()` it sends nothing, so the block's conflict retry cannot write
    // the old target once the window moved on.
    transport: (type, payload) =>
      destroyed
        ? Promise.resolve(null)
        : options.transport(type, {
            .../** @type {Record<string, unknown>} */ (payload),
            root_dir
          }),
    // No `onOpenScript`: the script popup mounts on `document.body`, beneath a
    // modal dialog's top layer, so this window leaves that viewer to the
    // repository's Worker tab.
    onChanged: () => doRender()
  });

  /**
   * @param {any} queue
   * @returns {import('lit-html').TemplateResult|string}
   */
  function concurrencyRows(queue) {
    const slots = typeof queue.slots === 'number' ? queue.slots : null;
    const lane_count =
      typeof queue.serial_lane_count === 'number'
        ? queue.serial_lane_count
        : null;
    return html`${slots === null
      ? ''
      : html`<div class="settings-dialog__row">
          <span class="settings-dialog__row-label">동시 실행 수</span>
          <div class="settings-dialog__controls">
            <input
              type="number"
              class="ui-input"
              data-seam="repo-slots"
              aria-label="동시 실행 수"
              min=${MIN_SLOTS}
              step="1"
              title="동시에 실행할 세션 수 (최소 1 = 순차 실행)"
              .value=${String(slots)}
              @change=${onSlotsChange}
            />
          </div>
        </div>`}
    ${lane_count === null
      ? ''
      : html`<div class="settings-dialog__row">
          <span class="settings-dialog__row-label">직렬 레인 수</span>
          <div class="settings-dialog__controls">
            <select
              class="ui-select ui-select--bare"
              data-seam="repo-serial-lanes"
              aria-label="직렬 레인 수"
              title="고정 직렬 레인 수 (1~5). 축소 시 잘린 레인의 대기 항목은 병렬 대기로 돌아갑니다"
              @change=${onSerialLanesChange}
            >
              ${Array.from({ length: SERIAL_LANE_MAX }, (_, i) => i + 1).map(
                (n) =>
                  html`<option value=${String(n)} ?selected=${lane_count === n}>
                    ${n}
                  </option>`
              )}
            </select>
          </div>
        </div>`}`;
  }

  /**
   * @param {any} entry
   * @returns {import('lit-html').TemplateResult}
   */
  function baseRow(entry) {
    const base =
      typeof entry.declared_base === 'string' && entry.declared_base
        ? entry.declared_base
        : null;
    return html`<div class="settings-dialog__row">
      <span class="settings-dialog__row-label">base 브랜치</span>
      <div class="settings-dialog__controls">
        <span
          class="ui-chip"
          data-seam="repo-base"
          title=${base
            ? '이 저장소가 선언한 target base (읽기 전용)'
            : '선언 파일을 읽지 못했습니다 — target base 확인 불가'}
          >${base ?? '?'}</span
        >
      </div>
    </div>`;
  }

  /**
   * `main 동기화`: whether a commit made directly on the local base checkout
   * is rebased onto the new base and pushed (`base_sync_accept_local_commits`).
   * A stored `false` and absence are the same fact, so `손대지 않음` deletes.
   * Every click is queued, never compared with the last read, so a choice made
   * back while an earlier write is in flight still lands last.
   *
   * @returns {import('lit-html').TemplateResult|string}
   */
  function mainSyncGroup() {
    if (session_values === null) {
      return session_failed
        ? html`<section class="settings-dialog__group" data-seam="main-sync">
            <div class="settings-dialog__group-title">main 동기화</div>
            <div class="settings-dialog__empty">
              이 저장소의 세션 기본값을 읽지 못했습니다
            </div>
          </section>`
        : '';
    }
    const on = session_values[BASE_SYNC_KEY] === true;
    /** @type {Array<[boolean, string]>} */
    const choices = [
      [true, '위에 다시 쌓아 push'],
      [false, '손대지 않음']
    ];
    return html`<section class="settings-dialog__group" data-seam="main-sync">
      <div class="settings-dialog__group-title">
        main 동기화
        <span class="settings-dialog__hint"
          >PR 머지 뒤 로컬 main을 따라 올릴 때</span
        >
      </div>
      <div class="settings-dialog__row">
        <span class="settings-dialog__row-label">main에 직접 한 커밋</span>
        <span class="settings-dialog__controls">
          <span class="settings-dialog__seg" role="group">
            ${choices.map(
              ([value, label]) =>
                html`<button
                  type="button"
                  class=${on === value ? 'op-btn is-active' : 'op-btn'}
                  data-seam="main-sync-choice"
                  data-value=${String(value)}
                  aria-pressed=${String(on === value)}
                  @click=${() =>
                    writeSessionKey(BASE_SYNC_KEY, value ? true : null)}
                >
                  ${label}
                </button>`
            )}
          </span>
        </span>
      </div>
    </section>`;
  }

  /**
   * `옆 창`: which runtime the herdr side pane opens as (`side_agent`). The
   * empty choice deletes the key, leaving the consumer's own rule. Drawn only
   * once the session defaults are read; `main 동기화` reports a failed read.
   *
   * Every `change` is queued, never compared with the last read: a choice made
   * back to the stored value while an earlier write is in flight must still
   * land last. `live` puts a refused choice back to the stored value.
   *
   * @returns {import('lit-html').TemplateResult|string}
   */
  function sideAgentGroup() {
    if (session_values === null) {
      return '';
    }
    const stored = session_values[SIDE_AGENT_KEY];
    const current = typeof stored === 'string' ? stored : '';
    return html`<section class="settings-dialog__group" data-seam="side-agent">
      <div class="settings-dialog__group-title">
        옆 창
        <span class="settings-dialog__hint"
          >herdr 옆 창에 열 상대 에이전트</span
        >
      </div>
      <div class="settings-dialog__row">
        <span class="settings-dialog__row-label">옆 창 상대</span>
        <div class="settings-dialog__controls">
          <select
            class="ui-select ui-select--bare"
            data-seam="side-agent-select"
            aria-label="옆 창 상대"
            .value=${live(current)}
            @change=${(/** @type {Event} */ ev) => {
              const value = /** @type {HTMLSelectElement} */ (ev.target).value;
              writeSessionKey(SIDE_AGENT_KEY, value === '' ? null : value);
            }}
          >
            <option value="" ?selected=${current === ''}>
              기본 규칙(다른 런타임)
            </option>
            ${SIDE_AGENTS.map(
              (value) =>
                html`<option value=${value} ?selected=${current === value}>
                  ${value}
                </option>`
            )}
          </select>
        </div>
      </div>
    </section>`;
  }

  /**
   * One 켜짐/꺼짐 switch and the line that says what each side does.
   *
   * @param {{ seam: string, label: string, hint: string, on: boolean, disabled?: boolean, onPick: (value: boolean) => void }} input
   * @returns {import('lit-html').TemplateResult}
   */
  function switchTemplate(input) {
    return html`<div data-seam=${input.seam}>
      <div class="settings-dialog__row">
        <span class="settings-dialog__row-label">${input.label}</span>
        <span class="settings-dialog__controls">
          <span
            class="settings-dialog__seg"
            role="group"
            aria-label=${input.label}
          >
            ${[true, false].map(
              (value) =>
                html`<button
                  type="button"
                  class=${input.on === value ? 'op-btn is-active' : 'op-btn'}
                  data-value=${String(value)}
                  aria-pressed=${String(input.on === value)}
                  ?disabled=${input.disabled === true}
                  @click=${() => input.onPick(value)}
                >
                  ${value ? '켜짐' : '꺼짐'}
                </button>`
            )}
          </span>
        </span>
      </div>
      <p class="settings-dialog__hint-block">${input.hint}</p>
    </div>`;
  }

  /**
   * A switch over one session default whose absence means on, so turning it
   * on deletes the key.
   *
   * @param {{ seam: string, key: string, label: string, hint: string }} input
   * @returns {import('lit-html').TemplateResult|string}
   */
  function placementSwitch(input) {
    return session_values === null
      ? ''
      : switchTemplate({
          ...input,
          on: session_values[input.key] !== false,
          onPick: (value) => writeSessionKey(input.key, value ? null : false)
        });
  }

  /**
   * Whether this repository opens the spec windows by itself. The buttons show
   * what applies, which is the server's setting until someone chooses.
   *
   * @returns {import('lit-html').TemplateResult|string}
   */
  function authoringOpenSwitch() {
    const queue = freshestQueue(AUTHORING_OPEN_FIELD);
    if (queue === null) {
      return '';
    }
    const current = authoring_open.current(root_dir, queue);
    const hint =
      '켜면 스펙이 없는 선행·후속의 작성 창을 엽니다. 끄면 카드의 [스펙 작성 세션]으로만 엽니다.';
    return switchTemplate({
      seam: 'spec-authoring-auto-open',
      label: '스펙 작성 창 자동 열기',
      hint:
        typeof current.spec_authoring_auto_open === 'boolean'
          ? hint
          : `${hint} 아직 고르지 않아 서버 설정을 따릅니다.`,
      on: current[AUTHORING_OPEN_FIELD],
      disabled: authoring_open.busy(root_dir) || !hasRevision(current),
      onPick: (value) => {
        void authoring_open.save(root_dir, current.revision, value);
      }
    });
  }

  /**
   * What happens by itself to the prerequisites and follow-ups found during
   * other work (UI-ntsg §1). Each switch writes its own value only.
   *
   * @returns {import('lit-html').TemplateResult|string}
   */
  function followupAutomationGroup() {
    const open = authoringOpenSwitch();
    if (open === '' && session_values === null) {
      return '';
    }
    return html`<section
      class="settings-dialog__group"
      data-seam="followup-automation"
    >
      <div class="settings-dialog__group-title">작업 중 생긴 선행·후속</div>
      <p class="settings-dialog__hint-block">
        다른 저장소에 만든 선행·후속은 그 저장소의 버튼을 따릅니다. 이미
        대기열에 오른 항목은 그대로입니다.
      </p>
      ${open}
      ${placementSwitch({
        seam: 'authoring-auto-placement',
        key: AUTHORING_PLACEMENT_KEY,
        label: '스펙 작성 후 자동 배치',
        hint: '켜면 자동으로 열린 스펙 작성 창이 리뷰를 마친 이슈를 Worker에 배치합니다. 끄면 배치할지 묻습니다.'
      })}
      ${placementSwitch({
        seam: 'followup-auto-placement',
        key: FOLLOWUP_PLACEMENT_KEY,
        label: '작은 후속·선행 자동 배치',
        hint: '켜면 본문 점검을 마친 작은 이슈(quick_fix)를 Worker에 배치합니다. 끄면 이슈만 남기고 대기열에는 직접 올립니다.'
      })}
    </section>`;
  }

  /**
   * The stored-only values: one read-only line with `지우기` per key that is
   * stored (or stored in a shape the server refused), nothing otherwise.
   *
   * @returns {import('lit-html').TemplateResult|string}
   */
  function storedOnlyGroup() {
    if (session_values === null) {
      return '';
    }
    const values = session_values;
    const lines = STORED_ONLY_KEYS.filter(
      (entry) =>
        Object.hasOwn(values, entry.key) ||
        session_warnings.includes(`invalid_value:${entry.key}`)
    );
    if (lines.length === 0) {
      return '';
    }
    return html`<section class="settings-dialog__group" data-seam="stored-only">
      <div class="settings-dialog__group-title">
        저장만 된 값
        <span class="settings-dialog__hint">편집 칸이 없어진 값입니다</span>
      </div>
      ${lines.map((entry) => {
        const value = values[entry.key];
        return html`<div
          class="settings-dialog__row"
          data-stored-only=${entry.key}
        >
          <span class="settings-dialog__row-label">${entry.label}</span>
          <span class="settings-dialog__controls">
            <span class="ui-chip" data-stored-only-value
              >${typeof value === 'string' ? value : '형식 오류'}</span
            >
            <button
              type="button"
              class="op-btn"
              data-stored-only-clear=${entry.key}
              @click=${() => writeSessionKey(entry.key, null)}
            >
              지우기
            </button>
            <span class="settings-dialog__hint">${entry.hint}</span>
          </span>
        </div>`;
      })}
    </section>`;
  }

  /**
   * @returns {import('lit-html').TemplateResult}
   */
  function template() {
    const queue = freshestQueue();
    if (queue === null) {
      return html`<div class="settings-dialog__empty">
        저장소 상태를 불러오는 중…
      </div>`;
    }
    const entry = entryQueue();
    return html`<section class="settings-dialog__group" data-seam="repo-tab">
        <div class="settings-dialog__group-title">동시 실행</div>
        ${concurrencyRows(queue)} ${entry ? baseRow(entry) : ''}
      </section>
      ${mainSyncGroup()} ${sideAgentGroup()} ${followupAutomationGroup()}
      ${entry
        ? html`<section
            class="settings-dialog__group"
            data-seam="repo-ops-group"
            @click=${openLog}
          >
            <div class="settings-dialog__group-title">저장소 작업</div>
            ${repo_ops_settings.template()}
            <div class="settings-dialog__controls">
              <button
                type="button"
                class="op-btn"
                data-seam="repo-ops-open"
                @click=${() => options.onOpenRepoOps()}
              >
                저장소 작업 기록 열기
              </button>
            </div>
          </section>`
        : ''}
      ${storedOnlyGroup()}`;
  }

  function doRender() {
    if (destroyed) {
      return;
    }
    render(template(), host);
  }

  return {
    load: loadSessionDefaults,
    hasDraft() {
      const slots = host.querySelector('[data-seam="repo-slots"]');
      const saved = freshestQueue()?.slots;
      return (
        slots instanceof HTMLInputElement &&
        typeof saved === 'number' &&
        slots.value !== String(saved)
      );
    },
    render: doRender,
    destroy() {
      destroyed = true;
      log_viewer.destroy();
      render(html``, host);
    }
  };
}
