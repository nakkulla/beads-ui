/* global document, window, performance, structuredClone */
import { render } from 'lit-html';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import process from 'node:process';
import { setImmediate } from 'node:timers/promises';
import { createMonitorPipelineStore } from '../../app/data/monitor-pipeline-store.js';
import { createWorkerQueueStore } from '../../app/data/worker-queue-store.js';
import { createActivityIndicator } from '../../app/utils/activity-indicator.js';
import { createExecutionPane } from '../../app/views/settings-dialog/execution-pane.js';
import { buildLanes } from '../../app/views/worker/lane-model.js';
import { candidateCard } from '../../app/views/worker/lanes.js';
import { createApp } from '../../server/app.js';
import { kvGetJson } from '../../server/bd.js';
import { SESSION_DEFAULTS_KV_KEY } from '../../server/session-defaults.js';
import { loadExecutionDefaults } from '../../server/worker/execution-defaults.js';
import { runtimeCatalog } from '../../server/worker/runner/index.js';
import { resolveExecProfile } from '../../server/worker/scheduler.js';
import { handleMessage } from '../../server/ws/connection.js';
import { setConnWorkspace } from '../../server/ws/context.js';
import { observeTimings } from '../../server/ws/request-timing.js';

const ISSUE = { bead_id: 'UI-1', route: 'spec_backed', priority: 1 };
const REVISION = 7;

/**
 * Exercise the Express handler through the HTTP boundary without listening.
 *
 * @param {ReturnType<typeof createApp>} app
 */
function health(app) {
  return new Promise((resolve, reject) => {
    const request = new IncomingMessage(new Socket());
    request.method = 'GET';
    request.url = '/healthz';
    const response = new ServerResponse(request);
    response.end = (body) => {
      const result = JSON.parse(String(body));
      if (response.statusCode !== 200 || result.ok !== true) {
        reject(new Error('health'));
      } else {
        resolve();
      }
    };
    app(request, response, reject);
  });
}

/**
 * @param {string} root_dir
 * @param {number} index
 */
function workspace(root_dir, index) {
  const name = index === 0 ? 'alpha' : 'beta';
  const attempt_id = 'run-1';
  return {
    root_dir,
    name,
    revision: REVISION,
    queue: [],
    serial_lanes: [],
    pr_wait: [],
    pr_observations: {},
    done: [{ bead_id: 'UI-2', status: 'closed', added_at: 1 }],
    runnable: [{ ...ISSUE, title: name + ' ' + '긴 제목 '.repeat(35) + '끝' }],
    attempts: {
      [attempt_id]: {
        attempt_id,
        bead_id: 'UI-3',
        session_id: 'session-1',
        status: 'running',
        started_at: 1
      }
    }
  };
}

/**
 * @param {string[]} roots
 * @param {HTMLElement} host
 */
function firstCard(roots, host) {
  const workspaces = roots.map(workspace);
  const monitor = createMonitorPipelineStore();
  monitor.set(workspaces, [], 1);
  const lanes = buildLanes(monitor.get());
  assert.equal(lanes.done.length, roots.length);
  assert.equal(lanes.runnable.length, roots.length);
  const item = lanes.runnable.find(
    (row) => row.root_dir === roots[0] && row.id === ISSUE.bead_id
  );
  render(candidateCard(item), host);
  assert.ok(host.textContent.includes(workspaces[0].runnable[0].title));
  return { monitor, workspaces };
}

/**
 * Resend a full snapshot after a skipped patch. The old session must no longer
 * own the attempt, even though both repositories carry the same attempt id.
 *
 * @param {ReturnType<typeof firstCard>} fixture
 */
function replayGap({ monitor, workspaces }) {
  const queue = createWorkerQueueStore();
  const [first] = workspaces;
  const root_dir = first.root_dir;
  queue.setSnapshot({ root_dir, queue: first, seq: 1 });
  const missed = { seq: 3, set: {}, unset: [] };
  assert.equal(queue.applyPatch(missed), false);
  assert.equal(monitor.applyPatch(missed), false);
  assert.equal(queue.get(), null);
  assert.equal(monitor.get(), null);
  const next = structuredClone(workspaces);
  next[0].attempts['run-1'].session_id = 'session-2';
  queue.setSnapshot({ root_dir, queue: next[0], seq: 4 });
  monitor.set(next, [], 4);
  assert.equal(queue.get().attempts['run-1'].session_id, 'session-2');
  assert.equal(monitor.get()[0].attempts['run-1'].session_id, 'session-2');
  if (next.length > 1) {
    assert.equal(monitor.get()[1].attempts['run-1'].session_id, 'session-1');
  }
}

/**
 * @param {string[]} roots
 * @param {<T>(run: () => Promise<T>) => Promise<T>} bounded
 */
export async function measureVisit(roots, bounded) {
  assert.equal(process.permission?.has('child'), false);
  assert.equal(process.permission.has('fs.write', import.meta.dirname), false);
  assert.equal(process.cwd(), process.env.HOME);
  assert.equal(roots[0], process.cwd());
  const root = roots[0];
  const app = createApp({
    root_dir: root,
    app_dir: root,
    frontend_mode: 'live',
    host: '127.0.0.1',
    port: 0
  });
  /** @type {Array<import('../../server/ws/request-timing.js').Timing>} */
  const events = [];
  const detach = observeTimings((event) => events.push(event));
  await Promise.all([bounded(() => health(app)), bounded(() => health(app))]);
  await bounded(() => health(app));
  const activity = createActivityIndicator(null);
  const queue = {
    revision: REVISION,
    slots: 1,
    runner_catalog: runtimeCatalog(),
    execution_defaults: loadExecutionDefaults()
  };
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  /** @type {Record<string,number>} */
  const milestones = {};
  const board = document.createElement('div');
  document.body.appendChild(board);
  const fixture = firstCard(roots, board);
  milestones.card = elapsed();
  const saved = Promise.withResolvers();
  let writes = 0;
  const transport = activity.wrapSend((type, payload) =>
    bounded(async () => {
      let reply;
      const ws = {
        /** @param {string} data */
        send(data) {
          reply = JSON.parse(data);
        }
      };
      setConnWorkspace(ws, {
        root_dir: root,
        db_path: root + '/.beads/fixture.db'
      });
      await handleMessage(
        ws,
        Buffer.from(JSON.stringify({ type, id: 'SECRET_CLIENT_ID', payload }))
      );
      assert.equal(reply.ok, true);
      if (type === 'get-session-defaults' || type === 'set-session-defaults') {
        assert.equal(reply.payload.worker_url.status, 'ok');
      }
      if (type === 'set-session-defaults') {
        writes++;
        assert.equal(reply.payload.values.impl_runtime, 'codex');
        milestones.saved = elapsed();
        saved.resolve();
      }
      return reply.payload;
    })
  );
  const panes = [null, ...roots].map((root_dir) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const pane = createExecutionPane(host, {
      root_dir,
      queue: () => queue,
      transport
    });
    const select = () => host.querySelector('select[data-key="impl_runtime"]');
    return { host, pane, select };
  });
  const [worker, monitor] = panes;
  const observer = new window.MutationObserver(() => {
    const select = worker.select();
    if (select && !select.disabled && select.value === 'claude') {
      milestones.editable = elapsed();
      observer.disconnect();
    }
  });
  observer.observe(worker.host, { subtree: true, childList: true });
  await Promise.all(panes.map(({ pane }) => pane.load()));
  assert.ok(milestones.editable >= milestones.card);
  for (const { select } of panes) {
    assert.equal(select().value, 'claude');
  }

  await bounded(async () => {
    const input = worker.select();
    input.value = 'codex';
    input.dispatchEvent(new window.Event('change'));
    await saved.promise;
  });
  await setImmediate();
  // Reopen the connected and explicit-target views. An optimistic selection
  // alone cannot count as either view's observation of the saved value.
  await Promise.all(
    [worker, monitor].map(async ({ pane, select }, index) => {
      await pane.load();
      assert.equal(select().value, 'codex');
      milestones[index === 0 ? 'worker' : 'monitor'] = elapsed();
    })
  );
  const read = await bounded(() =>
    kvGetJson(SESSION_DEFAULTS_KV_KEY, { cwd: root })
  );
  assert.equal(resolveExecProfile(ISSUE, read.value).impl_runtime, 'codex');
  milestones.dispatch = elapsed();
  assert.equal(writes, 1);
  assert.equal(activity.getCount(), 0);
  replayGap(fixture);
  for (const { pane } of panes) {
    pane.destroy();
  }
  document.body.replaceChildren();
  detach();
  assert.ok(events.every((event) => event.result === 'ok'));
  return { events, milestones };
}
