/**
 * Only the isolated child installs fakes, before importing product modules.
 * No application path (including an unexpected one) can start a subprocess.
 */
/* global process, setTimeout, clearTimeout, performance */
import child_process from 'node:child_process';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const HOME = process.cwd();
const ROOTS = [HOME, path.join(HOME, 'second')];
const ROOT = path.resolve(import.meta.dirname, '../..');

function isolated() {
  const permissions = process.permission;
  return (
    permissions &&
    !permissions.has('child') &&
    !permissions.has('worker') &&
    !permissions.has('fs.write', ROOT) &&
    !permissions.has('fs.read', path.join(ROOT, '.beads')) &&
    permissions.has('fs.write', HOME) &&
    path.basename(HOME).startsWith('bdui-baseline-') &&
    fs.readdirSync(HOME).length === 0 &&
    process.env.HOME === HOME &&
    process.env.XDG_STATE_HOME === path.join(HOME, 'state') &&
    process.env.BDUI_CONFIG_PATH === path.join(HOME, 'config.toml') &&
    !process.env.BEADS_DB &&
    !process.env.BD_BIN &&
    process.env.PATH === ''
  );
}

if (!isolated()) {
  process.stdout.write('{"status":"isolation-failed","attempts":0}\n');
  process.exit(1);
}

/** @param {object} record */
function write(record) {
  fs.writeSync(3, JSON.stringify(record) + '\n');
}

/** @param {string} status */
function stop(status) {
  write({ status });
  process.exit(1);
}

const options = JSON.parse(process.argv[2]);
const request_ms = options['request-ms'];
const refuse = () => stop('isolation-failed');

/**
 * A timeout terminates the isolated process, including pending account reads,
 * timers and any in-flight write. The parent never starts a replacement.
 *
 * @template T
 * @param {() => Promise<T>} run
 */
async function bounded(run) {
  const deadline = performance.now() + request_ms;
  const expire = () => stop('request-timeout');
  const timer = setTimeout(expire, request_ms);
  try {
    const result = await run();
    if (performance.now() >= deadline) {
      expire();
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** @type {Map<string, string>} */
const defaults = new Map();
let delay_ms = 0;

/**
 * @param {string} bin
 * @param {string[]} argv
 * @param {{cwd: string, env: Record<string, string>}} opts
 */
function spawnFixture(bin, argv, opts) {
  const root = opts.cwd;
  if (
    bin !== 'bd' ||
    !defaults.has(root) ||
    opts.env.BEADS_DB !== path.join(root, '.beads', 'fixture.db') ||
    argv[0] !== '--sandbox'
  ) {
    refuse();
  }
  const [, command, op, key, value] = argv;
  let payload;
  if (command === 'version' || command === '--version') {
    payload = { version: '1.2.0' };
  } else if (command === 'list') {
    payload = [{ id: 'UI-1' }];
  } else if (
    command === 'kv' &&
    op === 'get' &&
    key === 'workspace_exec_accounts'
  ) {
    payload = { found: false };
  } else if (
    command === 'kv' &&
    key === 'workflow_session_defaults' &&
    (op === 'get' || op === 'set')
  ) {
    if (op === 'set') {
      defaults.set(root, value);
    }
    payload = { found: true, value: defaults.get(root) };
  } else {
    refuse();
  }
  const output =
    opts.env.BD_JSON_ENVELOPE === '1'
      ? { schema_version: 2, data: payload }
      : payload;
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  const timer = setTimeout(() => {
    child.stdout.end(JSON.stringify(output));
    child.emit('close', 0);
  }, delay_ms);
  child.kill = () => {
    clearTimeout(timer);
    child.emit('close', null);
    // runBdUnlocked kills this fixture only after its own deadline fires.
    stop('command-timeout');
  };
  return child;
}

/**
 * @param {string} bin
 * @param {string[]} argv
 * @param {object} _opts
 * @param {(error:null, stdout:string) => void} callback
 */
function execFixture(bin, argv, _opts, callback) {
  if (bin !== 'worker-url' || argv[0] !== 'resolve' || !defaults.has(argv[2])) {
    refuse();
  }
  const url = 'https://fixture.invalid/SECRET_URL';
  setTimeout(
    () =>
      callback(
        null,
        JSON.stringify({
          schema: 1,
          effective_url: url,
          source: 'common',
          warnings: [],
          common: { value: url, revision: '0'.repeat(64), state: 'configured' }
        })
      ),
    delay_ms
  );
  return {};
}

function installBoundaries() {
  net.Socket.prototype.connect = refuse;
  net.Server.prototype.listen = refuse;
  dns.lookup =
    dns.resolve =
    dns.promises.lookup =
    dns.promises.resolve =
      refuse;
  child_process.spawn = spawnFixture;
  child_process.execFile = execFixture;
  syncBuiltinESMExports();
  /** @param {string} endpoint */
  globalThis.fetch = async (endpoint) => {
    if (
      !['/api/claude-usage', '/api/codex-usage', '/api/agy-usage'].includes(
        endpoint
      )
    ) {
      refuse();
    }
    return { ok: true, json: async () => ({ accounts: [] }) };
  };
}

async function main() {
  installBoundaries();
  for (const root of ROOTS) {
    fs.mkdirSync(path.join(root, '.beads'), { recursive: true });
    fs.writeFileSync(path.join(root, '.beads', 'fixture.db'), '');
  }
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<body></body>', { url: 'https://fixture.invalid/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const { measureVisit } = await import('./ui-baseline-visit.mjs');
  const { resetBdCapabilityState } =
    await import('../../server/bd-capability.js');
  const { __resetBdProbeCacheForTest } = await import('../../server/health.js');
  const { registerWorkspace } =
    await import('../../server/registry-watcher.js');
  for (const root of ROOTS) {
    registerWorkspace({
      path: root,
      database: path.join(root, '.beads', 'fixture.db')
    });
  }
  for (let sample = 1; sample <= options.samples; sample += 1) {
    for (const repos of [1, 2]) {
      for (const load of ['normal', 'delayed']) {
        resetBdCapabilityState();
        __resetBdProbeCacheForTest();
        const roots = ROOTS.slice(0, repos);
        delay_ms = load === 'delayed' ? options['delay-ms'] : 0;
        for (const visit of ['first', 'return']) {
          defaults.clear();
          for (const root of roots) {
            defaults.set(
              root,
              JSON.stringify({
                impl_runtime: 'claude',
                private_note: 'SECRET_KV'
              })
            );
          }
          write({ started: true, sample, repos, visit, load });
          const data = await measureVisit(roots, bounded);
          write({ sample, repos, visit, load, ...data });
        }
      }
    }
  }
  dom.window.close();
  write({ status: 'ok' });
}

main().then(
  () => process.exit(0),
  () => stop('fixture-failed')
);
