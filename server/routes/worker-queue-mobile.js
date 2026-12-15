/**
 * T7 loopback only. In this process every attachment, request and runner belongs
 * to a temporary home. No production Worker transport is installed.
 */
import { build } from 'esbuild';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-mobile-'));
process.env.HOME = home;
process.env.XDG_STATE_HOME = path.join(home, 'state');
const root = path.join(home, 'demo');
fs.mkdirSync(root);
const { registerWorkspace } = await import('../registry-watcher.js');
const { getWorkerRuntime } = await import('../worker/runtime.js');
const { __registerWorkerAttachmentForTest } =
  await import('../worker/attach.js');
const { deploymentFixture } =
  await import('../worker/deploy-exclusion-fixture.js');
const { quickfixDeployDisplay } =
  await import('../worker/repo-operation-coordinator.js');
const { deploymentProjection } = await import('../ws/worker-handlers.js');
const {
  workerQueueGetHandler,
  workerRepoOperationCancelHandler,
  workerRepoOperationSkipHandler
} = await import('./worker-queue.js');
registerWorkspace({ path: root, database: path.join(root, '.beads') });
const env = await deploymentFixture(root, getWorkerRuntime().queueStore);
__registerWorkerAttachmentForTest(
  root,
  /** @type {never} */ ({
    repo: root,
    repoOperationCoordinator: env.coordinator,
    scheduler: { observeQuickfixDeployWaits: () => {} }
  })
);
const app = express();
const client = await build({
  stdin: {
    contents: `
    import {createWorkerView} from './app/views/worker/index.js';
    import {createMonitorView} from './app/views/monitor/index.js';
    import {createMonitorPipelineStore} from './app/data/monitor-pipeline-store.js';
    import {createWorkerQueueStore} from './app/data/worker-queue-store.js';
    const query=new URLSearchParams(location.search);
    const monitor=query.get('tab')==='monitor';
    const tab=monitor?'monitor':'worker';
    const mount=document.createElement('section');
    mount.id=tab+'-root';
    mount.className='route '+tab;
    document.getElementById('app').appendChild(mount);
    const queueStore=createWorkerQueueStore(),pipelineStore=createMonitorPipelineStore();
    const read=()=>fetch('/fixture?lanes='+query.get('lanes')).then(res=>res.json());
    const first=await read();
    function update(queue){
      queueStore.set(queue);
      pipelineStore.set([queue],[{root_dir:queue.root_dir,revision:queue.revision,slots:2,serial_lane_count:queue.serial_lane_count}]);
    }
    update(first);
    const common={getWorkspacePath:()=>first.root_dir,transport:async type=>type==='get-session-defaults'?{values:{},warnings:[]}:null,gotoIssue:()=>{},switchWorkspace:async()=>null};
    const view=monitor?createMonitorView(mount,{...common,router:{gotoView:()=>{}},pipelineStore})
      :createWorkerView(mount,{...common,queueStore,issueStores:{snapshotFor:()=>[],subscribe:()=>()=>{}}});
    view.load();
    let revision=first.revision;
    setInterval(async()=>{
      const q=await read();
      if(q.revision!==revision){revision=q.revision;update(q);}
    },500);
`,
    resolveDir: process.cwd()
  },
  write: false,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'esnext'
});
app.get('/', (_req, res) =>
  res
    .type('html')
    .send(
      '<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles/tokens.css"><link rel="stylesheet" href="/styles/base.css"><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/styles/components.css"></head><body><main id="app" class="app-shell"></main><script type="module" src="/client.js"></script></body></html>'
    )
);
app.get('/client.js', (_req, res) =>
  res.type('js').send(client.outputFiles[0].text)
);
for (const file of [
  'styles.css',
  'styles/tokens.css',
  'styles/base.css',
  'styles/components.css'
]) {
  const css = fs.readFileSync(path.resolve('app', file), 'utf8');
  app.get('/' + file, (_req, res) => res.type('css').send(css));
}
app.get('/fixture', (req, res) => {
  const queue = env.snapshot();
  const repo_id = root;
  const key = 'repo-op:' + env.ids.a;
  const sessions = {
    [key + ':resolve']: {
      bead_id: key,
      kind: 'resolve',
      provider: 'codex',
      turn_state: 'idle',
      state: 'live',
      settled_at: null,
      launched_at: Date.now() - 60000,
      tmux_session: 'demo',
      tmux_window: 'deploy',
      conversation: { early_diagnosis: true }
    }
  };
  const attempts = Object.fromEntries(
    Object.entries(queue.attempts).map(([id, attempt]) => [
      id,
      {
        ...attempt,
        quickfix_deploy: quickfixDeployDisplay(
          queue.repo_operations,
          attempt,
          repo_id
        )
      }
    ])
  );
  res.set('Cache-Control', 'no-store').json({
    ...queue,
    ...deploymentProjection(queue, repo_id, queue.repo_operations, sessions),
    attempts,
    root_dir: root,
    workspace_info: { repo_ops: { repo_id }, slots: 2 },
    serial_lane_count: req.query.lanes === '2' ? 2 : 1,
    serial_lanes: Array.from(
      { length: req.query.lanes === '2' ? 2 : 1 },
      (_, index) => ({ id: 's' + (index + 1), entries: [] })
    ),
    interactive_sessions: sessions,
    bead_titles: {
      'Demo-a': '첫 번째 배포',
      'Demo-b': '두 번째 배포',
      'Demo-c': '세 번째 배포'
    },
    deploy_cards: env.coordinator.deployCards(queue),
    starts: env.starts
  });
});
app.use('/api/worker', express.json(), (req, res, next) => {
  if (
    (req.method === 'POST' ? req.body?.root_dir : req.query.root_dir) !== root
  ) {
    res.sendStatus(403);
    return;
  }
  next();
});
app.get('/api/worker/queue', workerQueueGetHandler);
app.post(
  '/api/worker/repo-operations/cancel',
  workerRepoOperationCancelHandler
);
app.post(
  '/api/worker/repo-operations/skip-deploy',
  workerRepoOperationSkipHandler
);
const server = app.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') {
    process.stdout.write('http://127.0.0.1:' + address.port + '/\n');
  }
});
function shutdown() {
  server.close(() => {
    fs.rmSync(home, { recursive: true, force: true });
    process.exit(0);
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
