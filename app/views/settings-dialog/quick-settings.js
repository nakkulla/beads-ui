import { html } from 'lit-html';
import { accountRowLabel } from './account-catalog.js';
import { appliedPresetFieldFor } from './bulk-observation.js';
import { normalizeAppliesTo } from './session-model.js';

const UNKNOWN = '미확인';

/**
 * One repository, read through the same queue and account binding as its
 * detailed settings. A missing layer means unknown, never off or unset.
 *
 * @param {{
 *   queue: Record<string, any>|null,
 *   accounts: Record<string, string>|null,
 *   catalog: import('./account-catalog.js').AccountCatalog,
 *   presets: any[]|undefined,
 *   setAutomation?: (key:'auto_advance'|'auto_merge', on:boolean)=>void,
 *   open: (tab: string) => void
 * }} state
 */
export function quickSettings({
  queue,
  accounts,
  catalog,
  presets,
  open,
  setAutomation
}) {
  /** @param {'general'|'quick_fix'} profile */
  function presetName(profile) {
    const record = queue?.[appliedPresetFieldFor(profile)];
    if (record === null) {
      return '없음';
    }
    if (!record?.id || !presets) {
      return UNKNOWN;
    }
    const current = presets.find(
      (item) =>
        item.id === record.id && normalizeAppliesTo(item.applies_to) === profile
    );
    return current ? current.name : '삭제된 프리셋';
  }

  /** @param {'claude'|'codex'|'agy'} runner */
  function account(runner) {
    const key = accounts?.[runner + '_account'];
    const provider = catalog[runner];
    if (!key) {
      const active = provider?.active?.email;
      return active ? '활성 계정 · ' + active : '활성 계정 따름';
    }
    const row = provider?.accounts.find((item) => item.key === key);
    return row ? accountRowLabel(runner, row) : key;
  }
  /** @param {unknown} value */
  function switchLabel(value) {
    return typeof value === 'boolean' ? (value ? '켜짐' : '꺼짐') : UNKNOWN;
  }
  /**
   * @param {'auto_advance'|'auto_merge'} key
   * @param {string} label
   * @param {string} place
   */
  function automation(key, label, place) {
    const on = queue?.[key];
    if (!setAutomation || typeof on !== 'boolean') {
      return row(label, switchLabel(on), place);
    }
    const help =
      key === 'auto_merge'
        ? on
          ? '끄면 머지 대기 항목을 비웁니다. 진행 중인 머지는 계속됩니다.'
          : '켜면 조건을 충족한 PR을 계속 머지합니다.'
        : '켜면 슬롯이 비는 대로 다음 작업을 시작합니다.';
    return row(
      label,
      html`<span>${switchLabel(on)}</span>
        <button
          type="button"
          class="op-btn"
          data-quick-toggle=${key}
          aria-label=${label}
          aria-pressed=${String(on)}
          @click=${() => setAutomation(key, !on)}
        >
          ${on ? '끄기' : '켜기'}
        </button>`,
      help
    );
  }
  /**
   * @param {string} label
   * @param {unknown} value
   * @param {string} place
   * @param {string} [tab]
   */
  function row(label, value, place, tab) {
    return html`<div data-quick-setting>
      <strong>${label}</strong>
      <div class="preview-quick__value">${value}</div>
      ${tab
        ? html`<button
            type="button"
            class="op-btn"
            data-quick-detail=${tab}
            @click=${() => open(tab)}
          >
            ${place} ›
          </button>`
        : html`<span class="preview-quick__place">${place}</span>`}
    </div>`;
  }
  return html`<div class="preview-quick">
    ${automation('auto_advance', '자동 진행', 'Worker 상단 · 자동화')}
    ${automation('auto_merge', '자동 머지', 'Worker 상단 · 자동 머지')}
    ${row(
      '실행 프리셋',
      html`<span>워커 · ${presetName('general')}</span> ${queue &&
        Object.hasOwn(queue, appliedPresetFieldFor('quick_fix'))
          ? html`<span>quick fix · ${presetName('quick_fix')}</span>`
          : ''}`,
      '실행',
      'execution'
    )}
    ${row(
      '기본 계정',
      accounts
        ? html`<span>Claude · ${account('claude')}</span
            ><span>Codex · ${account('codex')}</span
            ><span>agy · ${account('agy')}</span>`
        : UNKNOWN,
      '계정',
      'account'
    )}
    ${row('동시 실행 수', queue?.slots ?? UNKNOWN, '저장소', 'repo')}
    ${row(
      '직렬 레인 수',
      queue?.serial_lane_count ?? UNKNOWN,
      '저장소',
      'repo'
    )}
  </div>`;
}
