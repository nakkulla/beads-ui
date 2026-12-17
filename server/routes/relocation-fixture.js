import fs from 'node:fs';
import path from 'node:path';
import { registerWorkspace } from '../registry-watcher.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { queueFilePath } from '../worker/state-paths.js';
import * as routes from './worker-queue.js';

/**
 * Exercise both HTTP handlers with a real, isolated queue.
 *
 * @param {string} root_dir
 * @param {Record<string,unknown>} initial
 */
export function relocationFixture(root_dir, initial) {
  fs.mkdirSync(root_dir, { recursive: true });
  registerWorkspace({
    path: root_dir,
    database: path.join(root_dir, '.beads')
  });
  const file = queueFilePath(root_dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(initial));
  const store = getWorkerRuntime().queueStore;
  const snapshot = () => store.snapshot(root_dir);
  /** @param {Record<string,unknown>} [body] */
  async function request(body) {
    const response = {
      code: 200,
      data: /** @type {any} */ (null),
      set() {},
      /** @param {number} code */
      status(code) {
        this.code = code;
        return this;
      },
      /** @param {unknown} data */
      json(data) {
        this.data = data;
      }
    };
    const req = /** @type {any} */ ({ body, query: { root_dir } });
    const res = /** @type {any} */ (response);
    if (body) {
      await routes.workerQueueRelocateHandler(req, res);
    } else {
      routes.workerQueueGetHandler(req, res);
    }
    return response;
  }
  /** @param {Record<string,unknown>} input */
  const post = async (input) =>
    (
      await request({
        root_dir,
        expected_revision: snapshot().revision,
        ...input
      })
    ).data;
  return { file, store, snapshot, request, post };
}
