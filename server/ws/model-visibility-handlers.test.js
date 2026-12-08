import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createAgyModelList } from '../worker/agy-model-list.js';
import { resolveCatalog } from '../worker/runner-catalog.js';
import { runtimeCatalog } from '../worker/runner/index.js';
import * as handlers from './model-visibility-handlers.js';

vi.mock('../worker/runner/index.js', () => ({ runtimeCatalog: vi.fn() }));

const VISIBLE = 'gemini-4-neon-high';
const HIDDEN = 'gemini-4-argon-low';

/** @type {string} */
let tmp_dir;

beforeEach(() => {
  tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-visibility-ws-'));
  vi.stubEnv('XDG_STATE_HOME', tmp_dir);
});

afterEach(() => {
  handlers.__resetModelVisibilityForTest();
  vi.unstubAllEnvs();
  removeTempDir(tmp_dir);
});

function subscribe() {
  const send = vi.fn();
  handlers.handleSubscribeModelVisibility(/** @type {any} */ ({ send }), {
    id: 'subscribe',
    type: 'subscribe-model-visibility'
  });
  send.mockClear();
  return send;
}

test('hides new agy ids outside the default set in the pushed snapshot', () => {
  const names = [VISIBLE, HIDDEN];
  vi.mocked(runtimeCatalog).mockReturnValue(
    resolveCatalog({ agy_names: names })
  );
  const send = subscribe();

  handlers.observeAgyModelList({ names });

  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({
    type: 'model-visibility-snapshot',
    payload: {
      disabled_models: expect.arrayContaining([HIDDEN]),
      runners: { agy: names.map((id) => ({ name: id, id })) }
    }
  });
});

test('publishes model-list changes after agy startup', async () => {
  const list = createAgyModelList({
    filePath: () => path.join(tmp_dir, 'agy-models.json'),
    credentialPaths: () => [],
    command: () => '/fake/agy',
    execFile: async () => ({ stdout: `${VISIBLE}\tGemini 4 Neon\n` }),
    warn: () => {},
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  });
  vi.mocked(runtimeCatalog).mockImplementation(() =>
    resolveCatalog({ agy_names: list.names() })
  );
  const send = subscribe();
  const notify = vi.fn();

  handlers.startAgyModelList(list, notify);
  await list.settle();

  expect(notify).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(2);
  expect(JSON.parse(send.mock.calls[1][0]).payload.runners.agy).toEqual([
    { name: VISIBLE, id: VISIBLE }
  ]);
});
