import { Duplex } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { installSeatPool } from './verification-seat-pool.js';

const seen = vi.hoisted(() => ({
  /** @type {string[]} */
  log: [],
  /** @type {any} */
  socket: null,
  starting: () => {}
}));

vi.mock('node:net', () => ({
  Socket: class extends Duplex {
    constructor() {
      super();
      seen.socket = this;
    }
    ref() {}
    unref() {}
    _read() {}
    /**
     * @param {Buffer} bytes
     * @param {string} encoding
     * @param {()=>void} written
     */
    _write(bytes, encoding, written) {
      seen.log.push(Object.keys(JSON.parse(String(bytes)))[0]);
      written();
    }
  }
}));

vi.mock('vitest/node', () => ({
  ForksPoolWorker: class {
    async start() {
      seen.log.push('fork');
      seen.starting();
    }
    async stop() {
      seen.log.push('exit');
    }
    on() {}
    /** @param {{type:string}} message */
    send({ type }) {
      seen.log.push('sent ' + type);
    }
  }
}));

test('returns a seat only after a fork that was stopped while starting is gone', async () => {
  const config = {
    pool: 'forks',
    isolate: true,
    browser: { enabled: false },
    typecheck: { enabled: false }
  };
  const vitest = /** @type {any} */ ({
    config: { watch: false },
    projects: [{ config }]
  });
  installSeatPool(vitest, 2);
  const worker = /** @type {any} */ (config).poolRunner.createPoolWorker({
    project: { name: 'node', vitest: { onCancel: () => () => {} } }
  });
  /** @type {Promise<void>} */
  const stopped = new Promise((resolve) => {
    seen.starting = () =>
      queueMicrotask(() => worker.stop().then(() => resolve()));
  });
  const request = { __vitest_worker_request__: true };
  worker.send({ ...request, type: 'start' });
  worker.send({
    ...request,
    type: 'run',
    context: { files: [{ filepath: process.cwd() + '/a.test.js' }] }
  });

  seen.socket.push(
    JSON.stringify(JSON.stringify(['node', 'a.test.js'])) + '\n'
  );
  await stopped;

  expect(seen.log).toEqual(['take', 'fork', 'exit', 'done']);
});
