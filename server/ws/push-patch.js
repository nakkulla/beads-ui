/**
 * Subscriber-local sequencing and change detection for keyed push channels.
 *
 * @import { WebSocket } from 'ws'
 * @import { KeyedMap } from '../../app/data/keyed-patch.js'
 * @typedef {{ ws: WebSocket, client_id: string, summary?: boolean, seq?: number, last?: Map<string, string|undefined> }} KeyedSubscriber
 * @typedef {{ values: KeyedMap, canonical: Map<string, string|undefined> }} PreparedKeyed
 */
import {
  canonicalJson,
  splitMonitorPipeline,
  splitWorkerQueue
} from '../../app/data/keyed-patch.js';
import { log } from './context.js';
import { summarizeQueue } from './queue-summary.js';

/** @type {ReturnType<typeof import('../worker/resource-sampler.js').createResourceSampler> | undefined} */
let sampler;

/** @param {ReturnType<typeof import('../worker/resource-sampler.js').createResourceSampler>|undefined} source */
export function bindResourceSampler(source) {
  sampler = source;
}

/**
 * Advance only the sampled keys on the last successfully sent subscription.
 * The monitor's own ordered roots determine visibility even on reconnect.
 *
 * @param {Iterable<KeyedSubscriber>} subscribers
 * @param {'worker-queue'|'monitor-pipeline'} channel
 */
export function pushResources(subscribers, channel) {
  const worker = channel === 'worker-queue';
  for (const sub of subscribers) {
    if (!sub.last) {
      continue;
    }
    const root_dir = worker
      ? JSON.parse(sub.last.get('root_dir') || 'null')
      : null;
    const roots = worker
      ? [root_dir]
      : JSON.parse(sub.last.get('ws-order') || '[]');
    const canonical = new Map(sub.last);
    /** @type {KeyedMap} */
    const values = new Map();
    for (const root of roots) {
      const key = worker ? 'queue/resources' : `ws/${root}/resources`;
      const resources = sampler?.get(root);
      if (resources) {
        canonical.set(key, canonicalJson(resources));
        values.set(key, resources);
      } else {
        canonical.delete(key);
      }
    }
    pushKeyed(sub, channel, { root_dir }, { values, canonical });
  }
}

/**
 * Callers share both maps across subscribers and never mutate them afterward.
 * Advance the baseline only after send returns successfully.
 *
 * @param {KeyedSubscriber} sub
 * @param {'worker-queue'|'monitor-pipeline'} channel
 * @param {Record<string, unknown>} body
 * @param {PreparedKeyed} keyed
 * @returns {boolean} Whether a frame was sent.
 */
export function pushKeyed(sub, channel, body, keyed) {
  const first = sub.last === undefined;
  /** @type {Record<string, unknown>} */
  const set = Object.create(null);
  /** @type {string[]} */
  const unset = [];
  if (sub.last !== undefined) {
    for (const [key, canonical] of keyed.canonical) {
      if (!sub.last.has(key) || sub.last.get(key) !== canonical) {
        set[key] = keyed.values.get(key);
      }
    }
    for (const key of sub.last.keys()) {
      if (!keyed.canonical.has(key)) {
        unset.push(key);
      }
    }
    if (Object.keys(set).length === 0 && unset.length === 0) {
      return false;
    }
  }
  const seq = first ? 1 : (sub.seq || 0) + 1;
  const type = `${channel}-${first ? 'snapshot' : 'patch'}`;
  const payload = first
    ? { type, id: sub.client_id, seq, ...body }
    : {
        type,
        id: sub.client_id,
        seq,
        set,
        unset,
        ...(channel === 'worker-queue' ? { root_dir: body.root_dir } : {})
      };
  try {
    if (sub.ws.readyState !== sub.ws.OPEN) {
      log('push %s socket not open id=%s', type, sub.client_id);
      return false;
    }
    sub.ws.send(
      JSON.stringify({ id: `evt-${Date.now()}`, ok: true, type, payload })
    );
  } catch (err) {
    log('push %s send failed id=%s: %o', type, sub.client_id, err);
    return false;
  }
  sub.seq = seq;
  sub.last = keyed.canonical;
  return true;
}

/**
 * @param {Iterable<KeyedSubscriber>} subscribers
 * @param {'worker-queue'|'monitor-pipeline'} channel
 * @param {Record<string, any>} body
 */
export function pushQueueFrames(subscribers, channel, body) {
  if (sampler) {
    /**
     * @param {Record<string,any>} queue
     * @param {string} root
     */
    const sampled = (queue, root) => {
      const resources = sampler?.get(root);
      return resources ? { ...queue, resources } : queue;
    };
    body =
      channel === 'worker-queue'
        ? { ...body, queue: sampled(body.queue, body.root_dir) }
        : {
            ...body,
            workspaces: body.workspaces.map((/** @type {any} */ entry) =>
              sampled(entry, entry.root_dir)
            )
          };
  }
  /** @type {Map<boolean, { body: Record<string, any>, keyed: PreparedKeyed }>} */
  const frames = new Map();
  for (const sub of subscribers) {
    const summary = sub.summary === true;
    let frame = frames.get(summary);
    if (!frame) {
      const projected = !summary
        ? body
        : channel === 'worker-queue'
          ? { ...body, queue: summarizeQueue(body.queue) }
          : {
              ...body,
              workspaces: body.workspaces.map(
                (/** @type {Record<string, any>} */ workspace) => {
                  const state = body.workspaces_state.find(
                    (/** @type {any} */ row) =>
                      row.root_dir === workspace.root_dir
                  );
                  return summarizeQueue(
                    workspace,
                    state?.runner_catalog ?? workspace.runner_catalog
                  );
                }
              )
            };
      const values =
        channel === 'worker-queue'
          ? splitWorkerQueue({
              root_dir: projected.root_dir,
              queue: projected.queue
            })
          : splitMonitorPipeline({
              workspaces: projected.workspaces,
              workspaces_state: projected.workspaces_state
            });
      const canonical = new Map(
        [...values].map(([key, value]) => [key, canonicalJson(value)])
      );
      frame = { body: projected, keyed: { values, canonical } };
      frames.set(summary, frame);
    }
    pushKeyed(sub, channel, frame.body, frame.keyed);
  }
}
