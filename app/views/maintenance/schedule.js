import { html, nothing } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import { timedRead } from '../../data/channel-recovery.js';

/** @typedef {{scheduled?:string, auto:string, interval_days:number}} Settings */

const UNKNOWN =
  '저장 결과를 확인하지 못했습니다. 다시 읽은 값을 확인한 뒤 변경하세요.';

/** @param {unknown} value */
export function switchLabel(value) {
  if (value === 'on') {
    return '켜짐';
  }
  return value === 'off' ? '꺼짐' : '';
}

/** @param {number} value */
function validInterval(value) {
  return Number.isInteger(value) && value >= 1 && value <= 90;
}

/**
 * @param {any} value
 * @param {boolean} legacy
 * @returns {Settings|null}
 */
function settingsOf(value, legacy = false) {
  if (!switchLabel(value?.auto) || !validInterval(value.interval_days)) {
    return null;
  }
  const cleanup = { auto: value.auto, interval_days: value.interval_days };
  if (legacy) {
    return cleanup;
  }
  return switchLabel(value.scheduled)
    ? { scheduled: value.scheduled, ...cleanup }
    : null;
}

/**
 * @param {Settings} original
 * @param {Settings} settings
 */
function differences(original, settings) {
  /** @type {string[]} */
  const changes = [];
  if (original.scheduled !== settings.scheduled) {
    changes.push(
      `정기 작업 ${switchLabel(original.scheduled)} → ${switchLabel(settings.scheduled)}`
    );
  }
  if (original.auto !== settings.auto) {
    changes.push(
      `자동 정리 ${switchLabel(original.auto)} → ${switchLabel(settings.auto)}`
    );
  }
  if (original.interval_days !== settings.interval_days) {
    changes.push(
      `주기 ${original.interval_days}일 → ${settings.interval_days}일`
    );
  }
  return changes.join(' · ');
}

/**
 * @param {object} actions
 * @param {HTMLElement} actions.root
 * @param {()=>boolean} [actions.working]
 * @param {(label:string, action:()=>unknown, disabled?:boolean)=>unknown} actions.button
 * @param {(endpoint:string, payload:object, delayed:()=>void)=>Promise<any>} actions.post
 * @param {()=>boolean} actions.canWrite
 * @param {()=>any} actions.cleanup
 * @param {()=>void} actions.draw
 * @param {()=>void} actions.refresh
 */
export function createSchedule({
  root,
  working,
  button,
  post,
  canWrite,
  cleanup,
  draw,
  refresh
}) {
  /** @type {Settings|null} */
  let saved = null;
  /** @type {{original:Settings, settings:Settings, interval_text:string}|null} */
  let draft = null;
  let confirming = false;
  let busy = false;
  let legacy = false;
  let loading = false;
  let generation = 0;
  let failure = '';
  let outcome = '';
  let write_generation = 0;

  function discard() {
    draft = null;
    confirming = false;
  }

  function pause() {
    generation++;
    discard();
    saved = null;
    legacy = false;
    loading = false;
    failure = '';
    if (!busy) {
      outcome = '';
    }
  }

  function current() {
    return legacy ? settingsOf(cleanup(), true) : saved;
  }

  function cleanupStatus() {
    const settings = current();
    const report = cleanup();
    if (!settings) {
      return null;
    }
    return {
      ...settings,
      next_due:
        report?.auto === settings.auto &&
        report.interval_days === settings.interval_days
          ? report.next_due
          : undefined
    };
  }

  async function read() {
    if (busy) {
      return;
    }
    const started = ++generation;
    loading = true;
    failure = '';
    draw();
    try {
      const response = await timedRead(
        fetch('/api/maintenance/schedule-settings', {
          cache: 'no-store'
        })
      );
      const data = await response.json();
      if (started !== generation) {
        return;
      }
      legacy = response.status === 501 && data?.unsupported === true;
      saved = response.ok ? settingsOf(data) : null;
      if (!legacy && !saved) {
        throw new Error();
      }
    } catch {
      if (started === generation) {
        saved = null;
        legacy = false;
        discard();
        failure = '설정을 읽지 못했습니다. 현재 상태를 알 수 없습니다.';
      }
    } finally {
      if (started === generation) {
        loading = false;
        draw();
      }
    }
  }

  /** @param {string} selector */
  function focus(selector) {
    const target = root.querySelector(selector);
    if (target instanceof HTMLElement) {
      target.focus();
    }
  }

  async function submit() {
    const value = current();
    if (
      !confirming ||
      busy ||
      !canWrite() ||
      !draft ||
      !value ||
      differences(value, draft.original)
    ) {
      return;
    }
    const { original, settings } = draft;
    const old = legacy;
    const operation = ++write_generation;
    let checked = false;
    function check() {
      if (!checked && operation === write_generation) {
        checked = true;
        busy = false;
        outcome = UNKNOWN;
        refresh();
      }
    }
    generation++;
    discard();
    busy = true;
    loading = false;
    legacy = false;
    saved = null;
    outcome = '설정을 저장하고 있습니다.';
    draw();
    focus('.maintenance-schedule__status');
    try {
      const data = old
        ? await post('cleanup-settings', { ...settings, original }, check)
        : await post('schedule-settings', { original, settings }, check);
      if (operation !== write_generation) {
        return;
      }
      const result = settingsOf(data?.result, old);
      if (data?.ok === true && result && !differences(result, settings)) {
        if (checked && !old) {
          generation++;
          loading = false;
          failure = '';
          saved = result;
        }
        outcome = old
          ? `설정 저장됨 · ${switchLabel(result.auto)} · ${result.interval_days}일`
          : '설정을 저장했습니다.';
      } else if (data?.stale) {
        outcome = '설정 충돌이 발생했습니다. 최신 값을 확인한 뒤 변경하세요.';
      } else if (data?.busy) {
        outcome = '다른 요청을 처리 중입니다. 잠시 후 설정을 다시 읽으세요.';
      } else {
        outcome = UNKNOWN;
      }
    } catch {
      if (operation === write_generation) {
        outcome = UNKNOWN;
      }
    } finally {
      if (operation === write_generation) {
        busy = false;
        if (!checked) {
          refresh();
        } else {
          draw();
        }
      }
    }
  }

  /** @param {Settings} original */
  function fields(original) {
    const settings = draft?.settings ?? original;
    const changes = differences(original, settings);
    const interval_text =
      draft?.interval_text ?? String(original.interval_days);
    const locked = busy || confirming || working?.() === false;

    /**
     * @param {Partial<Settings>} change
     * @param {string} text
     */
    function edit(change, text = interval_text) {
      if (!locked) {
        write_generation++;
        outcome = '';
        draft = {
          original,
          settings: { ...settings, ...change },
          interval_text: text
        };
        draw();
      }
    }

    /**
     * @param {'scheduled'|'auto'} key
     * @param {string} label
     * @param {string} description
     */
    function toggle(key, label, description) {
      return html`<div>
        <div class="maintenance-report__actions">
          <label class="ui-field maintenance-schedule__switch">
            ${label}
            <input
              type="checkbox"
              role="switch"
              aria-label=${label}
              aria-describedby="maintenance-${key}-scope maintenance-${key}-saved"
              .checked=${live(settings[key] === 'on')}
              ?disabled=${locked}
              @change=${(/** @type {Event} */ event) =>
                edit({
                  [key]: /** @type {HTMLInputElement} */ (event.currentTarget)
                    .checked
                    ? 'on'
                    : 'off'
                })}
            />
            <span aria-hidden="true">${switchLabel(settings[key])}</span>
          </label>
          <span id="maintenance-${key}-saved"
            >저장된 상태 ${switchLabel(original[key])}</span
          >
        </div>
        <div id="maintenance-${key}-scope">${description}</div>
      </div>`;
    }

    function review() {
      confirming = true;
      draw();
      focus('.maintenance-schedule__confirm button');
    }

    function cancel() {
      const field =
        original.scheduled !== settings.scheduled
          ? '[role=switch]'
          : original.auto !== settings.auto
            ? '[aria-label="자동 정리"]'
            : 'input[type=number]';
      discard();
      draw();
      focus('.maintenance-schedule ' + field);
    }

    return html`<div class="maintenance-schedule__switches">
        ${legacy
          ? nothing
          : toggle(
              'scheduled',
              '정기 작업',
              '자동 조사와 개선 이슈 생성·배치, 주간 알림, 정기 측정을 실행합니다.'
            )}
        ${toggle(
          'auto',
          '자동 정리',
          '설정한 주기마다 교정 기록을 정리합니다.'
        )}
      </div>
      <div class="maintenance-report__actions">
        <label class="ui-field">
          정리 주기 (일)
          <input
            class="ui-input"
            type="number"
            min="1"
            max="90"
            step="1"
            aria-describedby="maintenance-interval-saved"
            .value=${live(interval_text)}
            ?disabled=${locked}
            @input=${(/** @type {Event} */ event) => {
              const text = /** @type {HTMLInputElement} */ (event.currentTarget)
                .value;
              edit({ interval_days: Number(text) }, text);
            }}
          />
        </label>
        <span id="maintenance-interval-saved"
          >저장된 주기 ${original.interval_days}일</span
        >
        ${button(
          '설정 저장',
          review,
          locked ||
            !canWrite() ||
            !changes ||
            !validInterval(settings.interval_days)
        )}
        ${validInterval(settings.interval_days)
          ? nothing
          : html`<span class="ui-notice" role="alert"
              >1~90일 사이 정수를 입력하세요.</span
            >`}
      </div>
      ${confirming
        ? html`<div
            class="maintenance-report__actions maintenance-schedule__confirm"
          >
            <span id="maintenance-changes">${changes}</span>
            <button
              type="button"
              class="op-btn"
              aria-describedby="maintenance-changes"
              ?disabled=${!canWrite()}
              @click=${submit}
            >
              설정 저장 확정
            </button>
            ${button('취소', cancel)}
          </div>`
        : nothing}`;
  }

  function section() {
    const settings = current();
    if (settings && draft && differences(draft.original, settings)) {
      discard();
      outcome = '저장된 설정이 바뀌었습니다. 최신 값을 확인한 뒤 변경하세요.';
    }
    return html`<section
      class="maintenance-report__section maintenance-schedule"
    >
      <h3 aria-busy=${String(loading || busy)}>예약 설정 · 모든 저장소 공통</h3>
      <div class="maintenance-schedule__status" role="status" tabindex="-1">
        ${outcome} ${loading ? '설정 조회 중' : failure}
        ${legacy
          ? '설치된 버전에서 정기 작업 상태를 읽을 수 없습니다. 자동 정리는 보고서에서 확인합니다.'
          : nothing}
      </div>
      ${failure || legacy ? button('설정 다시 읽기', read, loading) : nothing}
      ${settings
        ? fields(settings)
        : legacy
          ? button('설정 저장', () => {}, true)
          : nothing}
      ${saved
        ? html`<p>
            둘 다 끄면 예약 시각에 설정만 확인합니다. 기존 이슈와 기록, 진행
            중인 실행과 수동 조작은 그대로 유지됩니다.
          </p>`
        : nothing}
    </section>`;
  }

  return {
    section,
    hasDraft: () =>
      !!draft &&
      (!!differences(draft.original, draft.settings) ||
        draft.interval_text !== String(draft.original.interval_days)),
    pause,
    read,
    cleanupStatus,
    get busy() {
      return busy;
    }
  };
}
