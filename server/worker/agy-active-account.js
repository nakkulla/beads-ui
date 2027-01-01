/**
 * A saved slot's model observations authorize only that slot generation.
 *
 * @import { AgyAuthListWithCheckpoint, AgyAuthSlot } from '../routes/agy-usage.js'
 * @import { ActiveSwitchSettings } from '../limit-policy-settings.js'
 * @import { DepartureStore } from '../active-login-return-store.js'
 * @import { AgyUsageWindow } from './agy-model-list.js'
 * @typedef {'switched'|'deferred'|'none'} SwitchVerdict
 * @typedef {{ok:boolean,error?:string,active?:unknown,account?:unknown,usage?:unknown}} SwitchResult
 * @typedef {{ account: string, model: string, resets_at: number|null, limit_kind?: string }} ReviewLimit
 * @typedef {{ held: (key: string) => boolean, busy: () => boolean, alternate: boolean, eligible?: (slot: AgyAuthSlot) => boolean }} ReviewProbeOptions
 */
import { createHash } from 'node:crypto';
import { activeLoginReturnStore } from '../active-login-return-store.js';
import {
  activeSwitchHeadline,
  activeSwitchTriggerWindows,
  activeSwitchUsageReason
} from '../codex-active-return.js';
import { activeSwitchSettingsOf } from '../limit-policy-settings.js';
import { limitPolicySettingsStore } from '../limit-policy-settings.js';
import {
  agyActivityBusy,
  agyRunLive,
  listAgyAccounts,
  peekAgySlots,
  queryAgySlot,
  runAgyCredentialChange,
  runAgySwitch
} from '../routes/agy-usage.js';
import {
  activeAgySlot,
  agyCredentialChangeActive,
  agyCredentialGeneration,
  agyEmail,
  agyModelList,
  agySlotKey,
  agyUsageBuckets
} from './agy-model-list.js';
import { AGY_HOLD_ACCOUNT, AGY_QUOTA_CACHE_MS } from './agy-model-list.js';
import { balanceEnabled, chooseBalanceAccounts } from './balance-account.js';
import {
  balanceStartPending,
  registeredBalanceOccupancy,
  reportBalance,
  withBalanceRunner
} from './balance-runtime.js';
import {
  orderSwitchCandidates,
  reachesSwitchThreshold
} from './usage-switch-policy.js';

/**
 * @param {unknown} buckets
 * @returns {AgyUsageWindow[]}
 */
export function agyPolicyWindows(buckets) {
  if (!Array.isArray(buckets)) {
    return [];
  }
  /** @type {AgyUsageWindow[]} */
  const windows = [];
  for (const bucket of buckets) {
    if (!bucket || !['5h', 'weekly'].includes(bucket.window)) {
      continue;
    }
    const gemini = bucket.group === 'Gemini Models';
    if (!gemini && !/claude|gpt/i.test(bucket.group)) {
      continue;
    }
    const reset = Date.parse(bucket.reset_time);
    const resetsAt = reset > 0 ? new Date(reset).toISOString() : null;
    const fraction =
      bucket.remaining_fraction ?? (resetsAt ? 0 : reset === 0 ? 1 : null);
    if (typeof fraction !== 'number' || !Number.isFinite(fraction)) {
      return [];
    }
    const key = bucket.window === 'weekly' ? '7d' : '5h';
    windows.push({
      key: gemini ? key : 'Claude·GPT ' + key,
      pct: 100 - fraction * 100,
      resetsAt
    });
  }
  return windows;
}

/** @param {AgyAuthSlot|undefined} slot */
export function agySlotDigest(slot) {
  const key = agySlotKey(slot);
  return key === null ? null : createHash('sha256').update(key).digest('hex');
}

/**
 * @param {AgyAuthListWithCheckpoint} list
 * @param {string} digest
 */
export function matchingAgySlots(list, digest) {
  return list.ok
    ? list.slots.filter((slot) => agySlotDigest(slot) === digest)
    : null;
}

/**
 * @param {AgyUsageWindow[]} windows
 * @param {ActiveSwitchSettings} [settings]
 */
function hasRoom(windows, settings) {
  return (
    windows.some((w) => w.key === '5h' || w.key === '7d') &&
    windows.every((w) => !reachesSwitchThreshold(w, settings))
  );
}

/**
 * Observe the account and its available models through the isolated launcher.
 *
 * @param {AgyAuthSlot} slot
 * @param {string|null} model
 * @param {import('../limit-policy-settings.js').SwitchPreferences} policy
 * @param {import('../routes/agy-usage.js').RunAgyAuth} [run]
 */
export async function observeIsolatedAgy(slot, model, policy, run) {
  const [usage, models] = await Promise.all([
    queryAgySlot('usage', slot.name, run),
    model === null ? null : queryAgySlot('models', slot.name, run)
  ]);
  const windows = agyPolicyWindows(usage.slot?.usage);
  if (
    slot.isolated !== true ||
    usage.error === 'not_ready' ||
    usage.error === 'account_mismatch' ||
    models?.error === 'not_ready' ||
    (usage.ok &&
      (usage.slot?.isolated !== true ||
        agySlotDigest(usage.slot) !== agySlotDigest(slot)))
  ) {
    return { state: 'unready', windows };
  }
  if (
    models?.ok &&
    (!Array.isArray(models.models) || !models.models.includes(model))
  ) {
    return { state: 'unsupported', windows };
  }
  if (!usage.ok || models?.ok === false || windows.length === 0) {
    return { state: 'unknown', windows };
  }
  return {
    state: windows.some((window) => reachesSwitchThreshold(window, policy))
      ? 'limited'
      : 'ready',
    windows
  };
}

/**
 * Rank the allow list using the common policy, then require fresh confirmation
 * for each candidate before it can spend that account's quota.
 *
 * @param {{ accounts: string[], slots: AgyAuthSlot[], model: string|null, policy: import('../limit-policy-settings.js').ProviderLimitPolicy, eligible: (slot: AgyAuthSlot) => boolean, run?: import('../routes/agy-usage.js').RunAgyAuth }} input
 */
export async function chooseIsolatedAgy(input) {
  const ranked = orderSwitchCandidates(
    input.slots.filter(
      (slot) =>
        slot.isolated === true &&
        input.accounts.includes(agyEmail(slot.account) ?? '') &&
        input.eligible(slot)
    ),
    input.accounts,
    input.policy.candidate_order,
    (slot) => agyEmail(slot.account) ?? '',
    (slot) => agyPolicyWindows(slot.usage)
  );
  for (const slot of ranked) {
    const observation = await observeIsolatedAgy(
      slot,
      input.model,
      input.policy,
      input.run
    );
    if (observation.state === 'ready' && input.eligible(slot)) {
      return slot;
    }
  }
  return null;
}

/**
 * Choose a standby account from the user's order without changing credentials.
 *
 * @param {{settings:ActiveSwitchSettings,from:string,model:string,triggered:AgyUsageWindow[],slots:AgyAuthSlot[],reserved_default:string|null, supports:(slot:AgyAuthSlot,id:string)=>boolean}} input
 */
export function selectAgyCandidate({
  settings,
  from,
  model,
  triggered,
  slots,
  reserved_default,
  supports
}) {
  if (
    !settings.auto_switch ||
    !triggered.length ||
    (settings.default_account !== from && !settings.accounts.includes(from))
  ) {
    return undefined;
  }
  const candidates = settings.accounts.flatMap((email) => {
    if (email === from || email === reserved_default) {
      return [];
    }
    const slot = slots.find((row) => agyEmail(row.account) === email);
    if (
      !slot ||
      !slot.usage_at ||
      !agySlotKey(slot) ||
      !supports(slot, model)
    ) {
      return [];
    }
    const windows = agyPolicyWindows(slot.usage);
    return hasRoom(windows, settings) ? [{ slot, email, windows }] : [];
  });
  return orderSwitchCandidates(
    candidates,
    settings.accounts,
    settings.candidate_order,
    (row) => row.email,
    (row) => row.windows
  )[0]?.slot;
}

/** @typedef {(message: string, severity: 'info') => void} SwitchNotifier */

/**
 * @param {{
 * settings: () => ActiveSwitchSettings, departures: Pick<DepartureStore,'get'|'set'|'clear'>,
 * list: () => Promise<AgyAuthListWithCheckpoint>,
 * usage?: () => ReturnType<ReturnType<typeof agyModelList>['usage']> | Promise<ReturnType<ReturnType<typeof agyModelList>['usage']>>,
 * switchTo: (name:string) => Promise<SwitchResult>,
 * change: (action:()=>Promise<SwitchResult>) => Promise<SwitchResult>,
 * supports: (slot:AgyAuthSlot,id:string)=>boolean,
 * observedAt?: (slot:AgyAuthSlot)=>number|null,
 * observeStandby?: typeof observeIsolatedAgy,
 * identified?:()=>boolean,
 * isSource?: (slot:AgyAuthSlot)=>boolean,
 * verify: (slot:AgyAuthSlot, ids:string[], settings:ActiveSwitchSettings)=>Promise<boolean>,
 * notify?: SwitchNotifier,
 * now: ()=>number, log?: (message:string)=>void
 * }} deps
 */
export function createAgyActiveAccount(deps) {
  const { departures } = deps;
  // A null rejection lasts until the slot is saved again.
  /** @type {Map<string,string|null>} */
  const rejected = new Map();
  /** @type {{slot:string,ids:string[]}|null} */
  let pending = null;

  /**
   * @param {AgyAuthSlot} slot
   * @param {string} model
   */
  function observation(slot, model) {
    return {
      key: JSON.stringify([agySlotKey(slot), model]),
      stamp: JSON.stringify([slot.usage_at, deps.observedAt?.(slot)])
    };
  }

  /**
   * @param {string|null} model
   * @param {AgyUsageWindow[]} windows
   * @param {()=>boolean} [busy]
   * @param {string|null} [source_key]
   * @param {{ failed: AgyAuthSlot, eligible: (slot: AgyAuthSlot) => boolean }} [review]
   * @returns {Promise<SwitchVerdict>}
   */
  async function decide(
    model,
    windows,
    busy = () => false,
    source_key,
    review
  ) {
    const settings = deps.settings();
    let record = departures.get('agy');
    if (
      record &&
      (!settings.auto_switch ||
        settings.default_account !== record.default_account)
    ) {
      departures.clear('agy');
      record = null;
    }
    if (!settings.auto_switch) {
      pending = null;
      return 'none';
    }
    if (!record && !pending && (!model || !settings.accounts.length)) {
      return 'none';
    }
    const list = await deps.list();
    if (!list.ok) {
      return record || pending || deps.identified?.() ? 'deferred' : 'none';
    }
    if (!list.capabilities.switch) {
      return 'none';
    }
    if (list.checkpoint) {
      return 'deferred';
    }
    const from = activeAgySlot(list);
    const from_key = agySlotKey(from);
    if (source_key !== undefined && source_key !== from_key) {
      return 'deferred';
    }
    const email = agyEmail(from?.account);
    const home = list.slots.find(
      (slot) => agyEmail(slot.account) === settings.default_account
    );
    if (
      record &&
      (record.to_account !== email ||
        record.to_slot !== from?.name ||
        record.to_saved_at !== from?.saved_at ||
        !home ||
        home.name !== record.default_slot ||
        home.saved_at !== record.default_saved_at)
    ) {
      departures.clear('agy');
      record = null;
    }
    if (!from || !from_key || !email) {
      pending = null;
      return 'none';
    }
    let waiting = false;
    if (pending) {
      waiting =
        pending.slot === from_key &&
        !(await deps.verify(from, model ? [model] : pending.ids, settings));
      if (!waiting) {
        pending = null;
      }
    }
    if (!review && deps.isSource && model && !deps.isSource(from)) {
      return 'deferred';
    }
    const triggered = activeSwitchTriggerWindows(
      windows.filter((window) => window.key === '5h' || window.key === '7d'),
      settings,
      100
    );
    /** @type {AgyAuthSlot|undefined} */
    let target;
    const ids = model ? [model] : [];
    let returning = false;
    if (
      !review &&
      !balanceEnabled(settings) &&
      record &&
      home &&
      record.model &&
      (!record.until || Date.parse(record.until) <= deps.now())
    ) {
      const prior = home.usage_at ? agyPolicyWindows(home.usage) : [];
      const fresh_reset =
        record.until !== null ||
        (home.usage_at &&
          record.departed_at &&
          Date.parse(home.usage_at) >= Date.parse(record.departed_at)) ||
        (record.depleted_windows?.length &&
          record.windows?.every((key) =>
            record.depleted_windows?.includes(key)
          ));
      if (
        fresh_reset &&
        hasRoom(prior, settings) &&
        record.windows?.every((key) => prior.some((w) => w.key === key)) &&
        deps.supports(home, record.model) &&
        (!model || deps.supports(home, model))
      ) {
        target = home;
        returning = true;
        if (!ids.includes(record.model)) {
          ids.push(record.model);
        }
      }
    }
    const observe_standby = review ? undefined : deps.observeStandby;
    /** @type {Map<string, boolean>} */
    const checked = new Map();
    /**
     * @param {AgyAuthSlot} slot
     * @param {string} id
     */
    function supports(slot, id) {
      return (
        deps.supports(slot, id) ||
        (slot.isolated === true &&
          checked.get(observation(slot, id).key) === true)
      );
    }
    /**
     * @param {AgyAuthSlot[]} slots
     * @param {boolean} [allow_observation]
     */
    function pickStandby(slots, allow_observation = false) {
      if (!model) {
        return undefined;
      }
      return selectAgyCandidate({
        settings,
        from: /** @type {string} */ (
          review ? agyEmail(review.failed.account) : email
        ),
        model,
        triggered,
        slots,
        reserved_default: record?.default_account ?? null,
        supports: (slot, id) => {
          const { key, stamp } = observation(slot, id);
          const rejection = rejected.get(key);
          return (
            (!review ||
              (agySlotKey(slot) !== from_key && review.eligible(slot))) &&
            rejection !== null &&
            rejection !== stamp &&
            (supports(slot, id) ||
              (allow_observation &&
                slot.isolated === true &&
                deps.observedAt?.(slot) === null &&
                !checked.has(key)))
          );
        }
      });
    }
    if (!target && model) {
      target = pickStandby(list.slots, Boolean(observe_standby));
      while (target && observe_standby && !supports(target, model)) {
        if (busy()) {
          return 'deferred';
        }
        const { key } = observation(target, model);
        const result = await observe_standby(target, model, settings);
        checked.set(
          key,
          result.state === 'ready' && hasRoom(result.windows, settings)
        );
        target = pickStandby(list.slots, true);
      }
    }
    if (!target) {
      if (triggered.some((w) => w.pct >= 100)) {
        pending = null;
        return 'none';
      }
      return waiting ? 'deferred' : 'none';
    }
    if (busy()) {
      return 'deferred';
    }
    const chosen = target;
    const key = agySlotKey(chosen);
    if (!key) {
      return 'none';
    }
    const to_account = /** @type {string} */ (agyEmail(chosen.account));
    let matched = false;
    const result = await deps.change(async () => {
      const fresh = await deps.list();
      if (
        !fresh.ok ||
        fresh.checkpoint ||
        busy() ||
        agySlotKey(activeAgySlot(fresh)) !== from_key ||
        JSON.stringify(deps.settings()) !== JSON.stringify(settings) ||
        JSON.stringify(departures.get('agy')) !== JSON.stringify(record)
      ) {
        return { ok: false, error: 'busy' };
      }
      const slot = returning
        ? fresh.slots.find((s) => agySlotKey(s) === key)
        : pickStandby(fresh.slots);
      if (
        !slot ||
        agySlotKey(slot) !== key ||
        !slot.usage_at ||
        (returning &&
          !record?.windows?.every((key) =>
            agyPolicyWindows(slot.usage).some((w) => w.key === key)
          )) ||
        !ids.every((id) => supports(slot, id)) ||
        !hasRoom(agyPolicyWindows(slot.usage), settings)
      ) {
        return { ok: false, error: 'busy' };
      }
      const answer = await deps.switchTo(slot.name);
      if (!answer.ok) {
        return answer;
      }
      const after = await deps.list();
      if (
        answer.active !== slot.name ||
        agyEmail(answer.account) !== to_account ||
        agySlotKey(activeAgySlot(after)) !== key
      ) {
        return answer;
      }
      matched = true;
      if (returning) {
        departures.clear('agy');
      } else if (record || (email === settings.default_account && model)) {
        const resets = triggered.map((w) => w.resetsAt);
        const until =
          resets.length && resets.every(Boolean)
            ? new Date(
                Math.max(...resets.map((r) => Date.parse(String(r))))
              ).toISOString()
            : null;
        departures.set('agy', {
          ...(record ?? {
            departed_at: new Date(deps.now()).toISOString(),
            depleted_windows: agyPolicyWindows(from.usage)
              .filter((w) => reachesSwitchThreshold(w, settings))
              .map((w) => w.key),
            default_account: email,
            default_slot: from.name,
            default_saved_at: from.saved_at ?? undefined,
            until,
            model: model ?? undefined,
            windows: [...new Set(triggered.map((w) => w.key))]
          }),
          to_account,
          to_slot: slot.name,
          to_saved_at: slot.saved_at ?? undefined
        });
      }
      return answer;
    });
    if (!result.ok) {
      deps.log?.('agy switch ' + chosen.name + ': ' + result.error);
      if (model && result.error === 'unknown_slot') {
        const { key } = observation(chosen, model);
        if (checked.get(key) === true) {
          rejected.set(key, null);
        }
      }
      if (['busy', 'restore_pending'].includes(result.error ?? '')) {
        return 'deferred';
      }
      return agySlotKey(activeAgySlot(await deps.list())) === from_key
        ? 'none'
        : 'deferred';
    }
    if (!matched) {
      return 'deferred';
    }
    if (deps.notify) {
      let reason;
      if (returning) {
        reason = '기본 계정에서 다시 사용할 수 있는 여유를 확인했습니다.';
      } else if (review) {
        reason = '검토에 사용한 계정의 사용 한도가 확인됐습니다.';
      } else {
        reason = activeSwitchUsageReason(triggered);
      }
      deps.notify(
        agySwitchNotice(email, to_account, returning, reason, true),
        'info'
      );
    }
    pending = { slot: key, ids };
    const confirmed = await deps.verify(chosen, ids, settings);
    if (!confirmed || !hasRoom(agyPolicyWindows(result.usage), settings)) {
      const updated = activeAgySlot(await deps.list());
      if (updated && agySlotKey(updated) === key) {
        for (const id of ids) {
          const { key: rejection, stamp } = observation(updated, id);
          rejected.set(rejection, stamp);
        }
      }
      return 'deferred';
    }
    pending = null;
    return 'switched';
  }
  let evaluating = false;
  /**
   * @param {string|null} model
   * @param {AgyUsageWindow[]} windows
   * @param {()=>boolean} [busy]
   * @param {string|null} [source_key]
   * @param {{ failed: AgyAuthSlot, eligible: (slot: AgyAuthSlot) => boolean }} [review]
   * @returns {Promise<SwitchVerdict>}
   */
  async function evaluate(model, windows, busy, source_key, review) {
    if (evaluating) {
      return 'deferred';
    }
    evaluating = true;
    try {
      return await decide(model, windows, busy, source_key, review);
    } finally {
      evaluating = false;
    }
  }
  /**
   * @param {ReviewLimit} limit
   * @param {ReviewProbeOptions} options
   * @returns {Promise<{ state: 'absent'|'ambiguous'|'waiting' }|{ state: 'ready', account: string }>}
   */
  async function probeReview(limit, options) {
    const waiting = /** @type {const} */ ({ state: 'waiting' });
    const listed = await deps.list();
    const matches = matchingAgySlots(listed, limit.account);
    if (matches === null) {
      return waiting;
    }
    if (matches.length !== 1) {
      return { state: matches.length === 0 ? 'absent' : 'ambiguous' };
    }
    if ((listed.ok && listed.checkpoint) || evaluating || options.busy()) {
      return waiting;
    }
    const from = activeAgySlot(listed);
    const from_key = agySlotKey(from);
    const account = agySlotDigest(from);
    if (
      !from ||
      !from_key ||
      !account ||
      matchingAgySlots(listed, account)?.length !== 1
    ) {
      return waiting;
    }
    const settings = deps.settings();
    /** @param {AgyAuthSlot} slot */
    function eligible(slot) {
      const key = agySlotDigest(slot);
      return (
        key !== null && !options.held(key) && (options.eligible?.(slot) ?? true)
      );
    }
    const email = agyEmail(from.account);
    const allowed =
      options.alternate &&
      settings.auto_switch &&
      email !== null &&
      settings.accounts.includes(email) &&
      eligible(from);
    const awaiting_individual_reset =
      limit.limit_kind === 'gemini-individual' &&
      (limit.resets_at === null || limit.resets_at > deps.now());
    const can_verify =
      account === limit.account ? !awaiting_individual_reset : allowed;
    if (can_verify && (await deps.verify(from, [limit.model], settings))) {
      const fresh = await deps.list();
      if (
        fresh.ok &&
        !fresh.checkpoint &&
        !options.busy() &&
        agySlotDigest(activeAgySlot(fresh)) === account &&
        matchingAgySlots(fresh, limit.account)?.length === 1 &&
        matchingAgySlots(fresh, account)?.length === 1 &&
        JSON.stringify(deps.settings()) === JSON.stringify(settings)
      ) {
        return { state: 'ready', account };
      }
      return waiting;
    }
    if (!options.alternate || options.busy()) {
      return waiting;
    }
    const switched = await evaluate(
      limit.model,
      [
        {
          key: limit.limit_kind?.includes('weekly') ? '7d' : '5h',
          pct: 100,
          resetsAt:
            limit.resets_at === null
              ? null
              : new Date(limit.resets_at).toISOString()
        }
      ],
      options.busy,
      from_key,
      {
        failed: matches[0],
        eligible: (slot) =>
          agySlotDigest(slot) !== limit.account && eligible(slot)
      }
    );
    if (switched !== 'switched' || options.busy()) {
      return waiting;
    }
    const fresh = await deps.list();
    const slot = activeAgySlot(fresh);
    const key = agySlotDigest(slot);
    return slot &&
      key &&
      key !== limit.account &&
      matchingAgySlots(fresh, limit.account)?.length === 1 &&
      matchingAgySlots(fresh, key)?.length === 1 &&
      eligible(slot)
      ? { state: 'ready', account: key }
      : waiting;
  }

  /**
   * @param {string|null} requested_model
   * @param {()=>boolean} busy
   * @param {string|null} [default_model]
   */
  async function tick(requested_model, busy, default_model = null) {
    const settings = deps.settings();
    const departure = departures.get('agy');
    const model = requested_model ?? departure?.model ?? default_model;
    if (
      !departure &&
      (!settings.auto_switch || !settings.accounts.length || !model)
    ) {
      return 'none';
    }
    if (busy()) {
      return 'deferred';
    }
    const slots = await deps.list();
    const active = activeAgySlot(slots);
    const key = agySlotKey(active);
    const email = agyEmail(active?.account);
    const usage =
      model &&
      key &&
      email &&
      slots.ok &&
      !slots.checkpoint &&
      settings.auto_switch &&
      settings.accounts.length &&
      (settings.default_account === email || settings.accounts.includes(email))
        ? await deps.usage?.()
        : null;
    return evaluate(
      model,
      key && usage?.identity === key
        ? agyPolicyWindows(agyUsageBuckets(usage.groups))
        : [],
      busy,
      key
    );
  }

  return { evaluate, probeReview, tick };
}

/**
 * @param {string[]} ids
 * @param {ActiveSwitchSettings} [settings]
 * @param {AgyAuthSlot} [slot]
 * @param {Pick<import('./agy-model-list.js').AgyModelList,'refresh'|'confirmIdentity'|'names'|'quota'|'usage'|'isActive'>} [models]
 */
export async function verifyAgyModels(
  ids,
  settings,
  slot,
  models = agyModelList()
) {
  if (
    !(await models.refresh()) ||
    !(await models.confirmIdentity()) ||
    !ids.every((id) => models.names().includes(id))
  ) {
    return false;
  }
  const quota = await models.quota(true);
  const windows = agyPolicyWindows(agyUsageBuckets(models.usage()?.groups));
  const relevant = slot
    ? windows
    : windows.filter((w) => w.key === '5h' || w.key === '7d');
  return (
    quota.state === 'ok' &&
    (!slot || models.isActive(slot)) &&
    ids.every((id) => models.names().includes(id)) &&
    hasRoom(relevant, settings)
  );
}

/**
 * @param {string} key
 * @param {string} model
 * @param {string} failed_key
 */
export async function verifyAgyReviewAccount(key, model, failed_key) {
  const generation = agyCredentialGeneration();
  const listed = await listAgyAccounts();
  const slot = activeAgySlot(listed);
  const settings = activeSwitchSettingsOf('agy');
  return slot &&
    listed.ok &&
    !listed.checkpoint &&
    agySlotDigest(slot) === key &&
    matchingAgySlots(listed, key)?.length === 1 &&
    matchingAgySlots(listed, failed_key)?.length === 1 &&
    (key === failed_key ||
      (settings.auto_switch &&
        settings.accounts.includes(agyEmail(slot.account) ?? ''))) &&
    (await verifyAgyModels([model], settings, slot)) &&
    !agyCredentialChangeActive() &&
    generation === agyCredentialGeneration()
    ? generation
    : null;
}

/**
 * @param {string} from
 * @param {string} to
 * @param {boolean} returning
 * @param {string} reason
 * @param {boolean} verification_pending
 */
function agySwitchNotice(from, to, returning, reason, verification_pending) {
  const effect = verification_pending
    ? '새 실행에 쓸 계정을 바꿨고 요청한 모델을 쓸 수 있는지는 확인 중입니다.'
    : '새로 시작하는 실행부터 전환된 계정을 사용합니다.';
  const next = verification_pending
    ? '없음. 시스템이 전환된 계정의 모델과 사용 여유를 확인합니다.'
    : '없음';
  return [
    activeSwitchHeadline('Antigravity', from, to, returning),
    `무슨 일 · ${reason}`,
    `영향 · ${effect}`,
    `할 일 · ${next}`
  ].join('\n');
}

/** @type {SwitchNotifier|null} */
let switch_notifier = null;

/** @param {SwitchNotifier} notify */
export function registerAgySwitchNotifier(notify) {
  switch_notifier = notify;
}

export const agyActiveAccount = createAgyActiveAccount({
  settings: () => activeSwitchSettingsOf('agy'),
  departures: {
    get: (runner) => activeLoginReturnStore().get(runner),
    set: (runner, record) => activeLoginReturnStore().set(runner, record),
    clear: (runner) => activeLoginReturnStore().clear(runner)
  },
  list: listAgyAccounts,
  usage: async () => {
    const models = agyModelList();
    const quota = await models.quota();
    return quota.state === 'unknown' ? null : models.usage();
  },
  switchTo: runAgySwitch,
  change: runAgyCredentialChange,
  supports: (slot, id) => agyModelList().supports(slot, id),
  observedAt: (slot) => agyModelList().observedAt(slot),
  observeStandby: observeIsolatedAgy,
  isSource: (slot) => agyModelList().isActive(slot),
  identified: () => agyModelList().identified(),
  verify: (slot, ids, settings) => verifyAgyModels(ids, settings, slot),
  now: Date.now,
  notify: (message, severity) => switch_notifier?.(message, severity),
  log: console.warn
});

/** @type {string|null} */
let last_balance_model = null;

/** @param {string} model */
export function rememberAgyBalanceModel(model) {
  last_balance_model = model;
}

/** @param {string|null} [default_model] */
export async function checkAgyActiveAccount(default_model = null) {
  if (agyCredentialChangeActive() || (await agyActivityBusy())) {
    return;
  }
  // Credential changes recheck live agy use and take the CLI's machine lock.
  // A general queue record can outlive the process that held that login.
  const outcome = await agyActiveAccount.tick(
    last_balance_model,
    agyRunLive,
    default_model
  );
  if (outcome === 'none' && balanceEnabled(activeSwitchSettingsOf('agy'))) {
    await evaluateAgyBalance(null);
  }
}

/**
 * @param {unknown} buckets
 * @param {string} model
 */
export function agyBalanceWindows(buckets, model) {
  const claude_gpt = /^(claude|gpt)[.-]/i.test(model);
  if (!claude_gpt && !/^gemini[.-]/i.test(model)) {
    return [];
  }
  return agyPolicyWindows(buckets).flatMap((window) => {
    const other = window.key.startsWith('Claude·GPT ');
    return other === claude_gpt
      ? [{ ...window, key: window.key.replace('Claude·GPT ', '') }]
      : [];
  });
}

/**
 * Compare agy's saved snapshots for an observed model without touching its
 * quota or model refresh APIs. Credential change retains the agy-auth lock.
 *
 * @param {string|null} requested_model
 * @param {{launch?:boolean, reservation?:symbol, busy?:()=>boolean, serialized?:boolean}} [options]
 */
export async function evaluateAgyBalance(requested_model, options = {}) {
  if (!balanceEnabled(activeSwitchSettingsOf('agy'))) {
    return;
  }
  async function run() {
    const model =
      requested_model ?? (options.launch ? null : last_balance_model);
    const models = agyModelList();
    /** @param {import('./balance-account.js').BalanceReason} reason
     * @param {import('./balance-account.js').BalanceCandidate} [applied]
     */
    function publish(reason, applied) {
      reportBalance(
        'agy',
        {
          reason,
          account: applied?.key ?? null,
          credit_mode: false,
          scope: options.launch ? 'launch' : 'login'
        },
        applied
      );
    }
    function assess() {
      const settings = activeSwitchSettingsOf('agy');
      const occupancy = registeredBalanceOccupancy('agy');
      if (!balanceEnabled(settings)) {
        return { reason: /** @type {const} */ ('off') };
      }
      if (
        occupancy.busy ||
        options.busy?.() ||
        balanceStartPending('agy', options.reservation)
      ) {
        return { reason: /** @type {const} */ ('occupied') };
      }
      if (
        occupancy.runner_held ||
        occupancy.unresolved_hold ||
        occupancy.held.has(AGY_HOLD_ACCOUNT)
      ) {
        return { reason: /** @type {const} */ ('held') };
      }
      const slots = peekAgySlots();
      const active = activeAgySlot(slots);
      const usage = models.usage();
      if (
        !model ||
        !active ||
        !models.isActive(active) ||
        !models.supports(active, model)
      ) {
        return { reason: /** @type {const} */ ('model_unknown') };
      }
      last_balance_model = model;
      if (
        !slots.ok ||
        !slots.capabilities.switch ||
        slots.checkpoint ||
        !usage ||
        usage.identity !== agySlotKey(active) ||
        Date.now() - usage.read_at >= AGY_QUOTA_CACHE_MS
      ) {
        return { reason: /** @type {const} */ ('active_usage_unknown') };
      }
      const accounts = slots.slots.flatMap((slot, number) => {
        const email = agyEmail(slot.account);
        if (!email || !models.supports(slot, model)) {
          return [];
        }
        const windows = agyBalanceWindows(
          slot.name === active.name
            ? agyUsageBuckets(usage.groups)
            : slot.usage_at
              ? slot.usage
              : [],
          model
        );
        return [{ key: email, email, number, status: 'ok', windows }];
      });
      const outcome = chooseBalanceAccounts({
        runner: 'agy',
        settings,
        accounts,
        current: agyEmail(active.account),
        now: Date.now(),
        last: limitPolicySettingsStore().balanceSelection('agy'),
        launch: false,
        held: occupancy.held
      });
      const target = outcome.candidates[0];
      return {
        reason: outcome.reason,
        target,
        slot: target?.number == null ? null : slots.slots[target.number]
      };
    }
    const first = assess();
    if (!first.target || !first.slot || !model) {
      publish(first.reason);
      return;
    }
    if (await agyActivityBusy()) {
      publish('occupied');
      return;
    }
    const { target, slot } = first;
    const from = agyEmail(activeAgySlot(peekAgySlots())?.account);
    let matched = false;
    const result = await runAgyCredentialChange(async () => {
      // agy-auth list reads the saved slot file. Recheck its identities
      // after taking the credential lock; a quota read is unnecessary.
      const listed = await listAgyAccounts();
      if (!listed.ok) {
        return { ok: false, error: 'switch_failed' };
      }
      const confirmed = assess();
      if (
        confirmed.target?.key !== target.key ||
        agySlotKey(confirmed.slot ?? undefined) !== agySlotKey(slot)
      ) {
        return { ok: false, error: confirmed.reason };
      }
      const answer = await runAgySwitch(slot.name);
      matched =
        answer.ok &&
        answer.active === slot.name &&
        agyEmail(answer.account) === target.key;
      return answer;
    });
    if (result.ok && matched) {
      if (from && from !== target.key) {
        switch_notifier?.(
          agySwitchNotice(
            from,
            target.key,
            false,
            '주간 사용량이 더 낮은 계정을 확인해 전환했습니다.',
            false
          ),
          'info'
        );
      }
      publish('lower_weekly_usage', target);
    } else {
      const reason = result.error;
      publish(
        reason === 'busy'
          ? 'occupied'
          : reason === 'occupied' || reason === 'held' || reason === 'off'
            ? reason
            : 'switch_failed'
      );
    }
  }
  await (options.serialized ? run() : withBalanceRunner('agy', run));
}

/**
 * @param {string} id
 */
export async function confirmAgyModel(id) {
  const models = agyModelList();
  const quota = await models.quota(true);
  if (quota.state === 'exhausted') {
    const read = models.usage();
    const windows = agyPolicyWindows(agyUsageBuckets(read?.groups));
    return (
      (await agyActiveAccount.evaluate(
        id,
        windows,
        undefined,
        read?.identity
      )) === 'switched'
    );
  }
  if (quota.state !== 'ok') {
    return false;
  }
  const verdict = await agyActiveAccount.evaluate(
    id,
    [],
    undefined,
    models.usage()?.identity
  );
  return (
    verdict === 'switched' ||
    (verdict === 'none' && (await verifyAgyModels([id])))
  );
}
