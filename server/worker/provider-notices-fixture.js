/**
 * A fake `#beads-worker` for the tests of the provider posts (UI-r7q6). It
 * outlives the notifiers that write to it, as the channel outlives a restart of
 * this server. The record file is the real one, under the test's own
 * `XDG_STATE_HOME`.
 */
import { EventEmitter } from 'node:events';
import { createChannelNotices } from './channel-notices.js';
import { createNotifier } from './notify.js';
import { createProviderNotices } from './provider-notices.js';

/** @import {AccountNameRow} from '../../app/utils/account-display-name.js' */
/** @import {Attempt, Queue} from './queue-store.js' */

/** @typedef {ReturnType<typeof import('./queue-store.js').createQueueStore>} QueueStore */

const CHANNEL = '100000000000000001';

/** @typedef {{ text: string, edits: number, mention: boolean }} FakePost */

/**
 * @param {{ now?: () => number, titles?: Record<string, string>, accounts?: AccountNameRow[], asked?: (bead_id: string) => Promise<import('./worker-delivery.js').Asked|null> }} [options]
 */
export function createFakeChannel(options = {}) {
  /** @type {FakePost[]} */
  const posts = [];
  const section = {
    enabled: true,
    cmd: ['discord', '--channel', 'worker']
  };
  /** What the next bot calls answer; `lost` arrives without an answer. */
  /** @type {Array<'lost'|'refused'>} */
  const answers = [];

  /**
   * @param {string} text
   * @param {{ channel: string, id: string }|null} edit
   */
  async function discordProgress(text, edit) {
    const answer = answers.shift();
    if (answer === 'refused') {
      return null;
    }
    if (edit) {
      const post = posts[Number(edit.id)];
      post.text = text;
      post.edits += 1;
    } else {
      posts.push({ text, edits: 0, mention: false });
    }
    return answer === 'lost'
      ? null
      : (edit ?? { channel: CHANNEL, id: String(posts.length - 1) });
  }

  /**
   * @param {string} _command
   * @param {string[]} args
   */
  function spawnImpl(_command, args) {
    posts.push({
      text: /** @type {string} */ (args.at(-1)),
      edits: 0,
      mention: !args.includes('-q')
    });
    return Object.assign(new EventEmitter(), { unref() {} });
  }

  /** Start the server side anew over the same channel and record. */
  function start() {
    const notices = createChannelNotices({
      now: options.now,
      setTimer: (fn) => /** @type {any} */ (setImmediate(fn))
    });
    const provider = createProviderNotices({
      notices,
      now: options.now,
      sleep: async () => {}
    });
    return {
      notices,
      provider,
      /**
       * Take in one workspace, and return the notifier its scheduler uses.
       *
       * @param {string} workspace
       * @param {{ snapshot: (workspace: string) => Queue }} store
       */
      join(workspace, store) {
        const notifier = createNotifier({
          getConfig: () => ({ worker_notify: section }),
          notices,
          discordProgress: /** @type {any} */ (discordProgress),
          spawnImpl,
          log: () => {}
        });
        provider.register(workspace, {
          queue: () => store.snapshot(workspace),
          notifier,
          title: (bead_id) => options.titles?.[bead_id] ?? null,
          accounts: async () => options.accounts ?? [],
          asked: options.asked
        });
        return {
          ...notifier,
          /** @param {import('./provider-stops.js').ProviderChange} [change] */
          providerChanged: (change) => provider.changed(workspace, change)
        };
      }
    };
  }

  /** Wait until nothing is left to post. */
  async function idle() {
    for (let turn = 0; turn < 40; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  return { posts, section, answers, start, idle };
}

/**
 * Save what the scheduler saves when a provider stops one running attempt.
 *
 * @param {QueueStore} store
 * @param {string} workspace
 * @param {string} bead_id - Its attempt is `<bead_id>-1`.
 * @param {{ at: number, account?: string|null, detail?: string, model?: string, resets_at?: number|null, runner?: string, leaf?: boolean, switch_to?: string|null }} stop
 * `switch_to` is the account the scheduler chose; the store still decides.
 */
export function stopAttempt(store, workspace, bead_id, stop) {
  const attempt_id = `${bead_id}-1`;
  const {
    at,
    account = 'a@example.com',
    detail = 'usage_limit',
    model = 'opus',
    runner = 'claude'
  } = stop;
  store.appendAttempt(workspace, {
    expected_revision: store.snapshot(workspace).revision,
    attempt: {
      attempt_id,
      bead_id,
      repo: workspace,
      runner: 'claude',
      model,
      status: 'running',
      started_at: at - 60_000,
      claude_account: runner === 'claude' ? account : 'a@example.com'
    }
  });
  const kind = [
    'usage_limit',
    'early_provider_wait',
    'access_disabled'
  ].includes(detail)
    ? 'usage_limit'
    : 'outage';
  const saved = store.holdProviderAttempt(workspace, {
    attempt_id,
    patch: {
      status: 'paused',
      cause: `provider_outage:${detail}`,
      finished_at: at
    },
    runner,
    target: {
      kind,
      model,
      account,
      detail,
      last_error: detail,
      resets_at: stop.resets_at ?? null,
      rearm_count: 0,
      attempt_ids: []
    },
    ...(stop.leaf ? { cross_runner: true } : {}),
    ...(stop.switch_to === undefined
      ? {}
      : { auto_switch: { candidate_account: stop.switch_to } })
  });
  if (!saved.ok) {
    throw new Error('stop not saved');
  }
  return attempt_id;
}

/**
 * Save what the scheduler saves when it starts the resume its receipt reserved.
 *
 * @param {QueueStore} store
 * @param {string} workspace
 * @param {string} attempt_id
 * @param {number} at
 * @param {Partial<Attempt>} [patch]
 */
export function startReserved(store, workspace, attempt_id, at, patch = {}) {
  const queue = store.snapshot(workspace);
  const source = queue.attempts[attempt_id];
  const receipt = queue.auto_resume_pending.find(
    (entry) => entry.attempt_id === attempt_id
  );
  if (!receipt) {
    throw new Error(`no receipt for ${attempt_id}`);
  }
  const child_id = `${source.bead_id}-${Object.keys(queue.attempts).length + 1}`;
  store.appendAttempt(workspace, {
    expected_revision: queue.revision,
    attempt: {
      attempt_id: child_id,
      bead_id: source.bead_id,
      repo: workspace,
      runner: 'claude',
      status: 'running',
      started_at: at,
      resumed_from: attempt_id,
      auto_resume_kind: receipt.kind,
      claude_account: receipt.account ?? source.claude_account,
      account_switched_from: receipt.switched_from ?? null,
      ...patch
    }
  });
  store.consumeAutoResumePending(workspace, receipt);
  return child_id;
}
