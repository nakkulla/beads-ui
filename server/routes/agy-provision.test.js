import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, test, vi } from 'vitest';
import { createAccountLoginManager } from './account-login.js';

const exec = promisify(execFile);
const LINK = 'https://accounts.google.com/o/oauth2/v2/auth?state=fake';
/** @type {string[]} */
const dirs = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeTool() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-provision-test-'));
  dirs.push(dir);
  const tool = path.join(dir, 'agy-auth');
  fs.writeFileSync(
    tool,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const stream = require('node:net');
const [cmd, slot, ...args] = process.argv.slice(2);
const read = (flag) => args[args.indexOf(flag) + 1];
const stage = read('--stage');
const stored = path.join(__dirname, 'state');
const journal = path.join(__dirname, 'journal');
const fault = path.join(__dirname, 'fault');
const failure = () => fs.existsSync(fault) ? fs.readFileSync(fault, 'utf8') : '';
const account = read('--account');
const readState = () => fs.existsSync(stored) ? JSON.parse(fs.readFileSync(stored)) : {};
const pending = (error, next, code) => {
  process.exitCode = code;
  console.log(JSON.stringify({ ok: false, status: code === 75 ? 'busy' : 'restore_pending', error,
    slot, account, isolated: 'unverified', shared: 'unverified', stage: cmd === 'provision' ? stage : null, next }));
};
const reject = (error, next = null) => {
  process.exitCode = 2;
  console.log(JSON.stringify({ ok: false, status: 'incomplete', error,
    slot, account, isolated: 'unverified', shared: 'unverified', stage, next }));
};
const answer = () => {
  const state = readState();
  const isolated = state.isolated ?? 'needs_login';
  const shared = state.shared ?? 'needs_login';
  const next = isolated === 'unverified' ? 'verify' : isolated !== 'ready' ? 'isolated' : shared !== 'ready' ? 'shared' : null;
  console.log(JSON.stringify({ ok: true, status: next ? 'incomplete' : 'complete',
    slot: cmd === 'provision' && failure() === 'wrong-result' ? 'wrong' : slot,
    account, isolated, shared, next, ...(cmd === 'provision' ? { stage } : {}) }));
};
if (cmd === 'provision-capabilities') {
  console.log(JSON.stringify({ ok: true, capabilities: {
    provision: failure() !== 'no-provision', provision_progress: failure() !== 'no-progress'
  } }));
} else if (cmd === 'list') {
  console.log(JSON.stringify({ ok: true, active: null, slots: [], capabilities: {
    ...(failure() === 'list-no-provision' ? {} : { provision: true }),
    ...(failure() === 'list-no-progress' ? {} : { provision_progress: true })
  } }));
} else if (stage === 'recover') {
  if (fs.existsSync(journal)) {
    if (read('--owner') !== fs.readFileSync(journal, 'utf8')) {
      pending('restore_pending', 'recover', 2);
    } else {
      fs.unlinkSync(journal);
      if (failure() === 'foreign-busy') {
        console.log(JSON.stringify({ ok: true, status: 'incomplete', slot, account, stage, isolated: 'ready', shared: 'unverified', next: 'wait' }));
      } else {
        answer();
      }
    }
  } else {
    answer();
  }
} else if (cmd === 'provision-status' && fs.existsSync(journal)) {
  if (failure() === 'foreign-busy') {
    pending('busy', null, 75);
  } else {
    pending('restore_pending', 'recover', 2);
  }
} else if (cmd === 'provision-status') {
  if (failure() === 'foreign-busy') {
    pending('restore_pending', 'wait', 2);
  } else {
    answer();
  }
} else if (stage === 'verify') {
  fs.writeFileSync(stored, JSON.stringify({ ...readState(), isolated: 'ready' }));
  answer();
} else if (cmd === 'provision' && readState()[stage] === 'ready' && !args.includes('--reauth')) {
  answer();
} else if (cmd === 'provision') {
  const fd = new stream.Socket({fd: Number(read('--ui-fd')), readable: true, writable: true});
  const progress = (phase) => JSON.stringify({ event: 'progress', slot, account, stage, phase }) + '\\n';
  const authorize = JSON.stringify({ event: 'authorization', url: '${LINK}',
    slot, account: failure() === 'wrong-event' ? 'foreign@example.test' : account, stage }) + '\\n';
  const finish = (frames, result) => fd.end(frames, () => {
    fd.destroy();
    result();
  });
  const start = (before = '') => {
    const first = progress('starting');
    fd.write(before + first.slice(0, 9));
    const duplicate = failure() === 'duplicate-authorization' ? authorize : '';
    setTimeout(() => fd.write(first.slice(9) + first + authorize + duplicate), 5);
  };
  if (failure() === 'silent') {
    fs.writeFileSync(path.join(__dirname, 'running'), '');
  } else if (failure() === 'long-copy') {
    fd.write(progress('checking_copy'));
    const timer = setInterval(() => {
      if (fs.existsSync(path.join(__dirname, 'release-copy'))) {
        clearInterval(timer);
        start(progress('restoring'));
      }
    }, 5);
    fd.on('close', () => clearInterval(timer));
  } else if (failure() === 'shared-check-failed' && !args.includes('--reauth')) {
    finish(progress('checking_copy') + progress('restoring'), () => reject('shared_check_failed', 'shared'));
  } else if (args.includes('--progress')) {
    start();
  } else {
    fd.write(authorize);
  }
  fd.on('end', () => {
    const restore = () => {
      fd.destroy();
      process.exitCode = 2;
      reject('cancelled');
    };
    if (failure() === 'delay-cancel') {
      setTimeout(restore, 500);
    } else {
      restore();
    }
  });
  fd.on('data', (chunk) => {
    const frame = JSON.parse(chunk);
    if (frame.code !== ('test-' + stage)) {
      process.exit(3);
    }
    if (['login_code_expired', 'login_code_rejected'].includes(failure())) {
      finish(progress('restoring'), () => reject(failure()));
      return;
    }
    fs.writeFileSync(stored, JSON.stringify({ ...readState(), [stage]: 'ready',
      ...(stage === 'isolated' && failure() === 'both-ready' ? { shared: 'ready' } : {}),
      ...(stage === 'shared' && failure() === 'lost-isolated' ? { isolated: 'needs_login' } : {}) }));
    process.stderr.write('opaque-token\\n');
    if (args.includes('--progress')) {
      finish(progress('verifying') + progress('restoring'), answer);
    } else {
      fd.destroy();
      answer();
    }
  });
}
`,
    { mode: 0o700 }
  );
  /** @type {import('./account-login.js').RunCommand} */
  const runCommand = async (bin, args) => {
    try {
      const result = await exec(bin, args);
      return { code: 0, ...result, not_found: false, timed_out: false };
    } catch (error) {
      const failed =
        /** @type {{ code?: number, stdout?: string, stderr?: string }} */ (
          error
        );
      return {
        code: typeof failed.code === 'number' ? failed.code : 127,
        stdout: failed.stdout ?? '',
        stderr: failed.stderr ?? '',
        not_found: false,
        timed_out: false
      };
    }
  };
  const slot = {
    name: 'main',
    account: 'main@example.test',
    active: true,
    saved_at: null,
    usage: null,
    usage_at: null
  };
  const begin = vi.fn(() => true);
  const end = vi.fn();
  const onLoginDone = vi.fn();
  const log = vi.fn();
  /** @param {Partial<import('./account-login.js').AccountLoginDeps>} [options] */
  const create = (options = {}) =>
    createAccountLoginManager({
      resolveBin: (name) => (name === 'agy-auth' ? tool : null),
      runCommand,
      provision_state_dir: path.join(dir, 'records'),
      agy: {
        isolation: async () => true,
        begin,
        end,
        busy: async () => false,
        settle: async () => {},
        capabilities: async () => ({
          save: true,
          switch: true,
          remove: true,
          restore: true
        }),
        slots: async () => [slot],
        list: async () => ({
          ok: true,
          slots: [slot],
          active: 'main',
          capabilities: {
            save: true,
            switch: true,
            remove: true,
            restore: true
          },
          checkpoint: null
        }),
        restore: async () => ({ code: 127, stdout: '', stderr: '' }),
        invalidate: vi.fn(),
        reread: async () => {}
      },
      onLoginDone,
      log,
      ...options
    });
  return { dir, create, manager: create(), begin, end, onLoginDone, log };
}

/** @param {ReturnType<typeof fakeTool>} h - @param {unknown} state */
function savedState(h, state) {
  fs.writeFileSync(path.join(h.dir, 'state'), JSON.stringify(state));
}

/** @param {ReturnType<typeof fakeTool>} h - @param {string} fault */
function inject(h, fault) {
  fs.writeFileSync(path.join(h.dir, 'fault'), fault);
}

/** @param {import('./account-login.js').AccountLoginManager} manager - @param {Record<string, unknown>} input */
async function start(manager, input) {
  const started = await manager.start({ provider: 'agy', ...input });
  if (!started.ok) {
    throw new Error(started.error);
  }
  return started.login_id;
}

/** @param {import('./account-login.js').AccountLoginManager} manager - @param {string} id @param {string} stage */
async function prompt(manager, id, stage) {
  return vi.waitFor(() => {
    const status = manager.status(id);
    expect(status).toMatchObject({
      state: 'awaiting_user',
      url: LINK,
      preparation: { stage }
    });
    return /** @type {{ preparation: { authorization_id: string, revision: number } }} */ (
      /** @type {unknown} */ (status)
    ).preparation;
  });
}

test('opens the shared authorization only after the isolated copy is ready', async () => {
  const h = fakeTool();
  const started = await h.manager.start({
    provider: 'agy',
    mode: 'add',
    email: '  NEW@example.test '
  });
  if (!started.ok) {
    throw new Error(started.error);
  }
  const id = started.login_id;
  const isolated = await prompt(h.manager, id, 'isolated');
  expect(h.begin).not.toHaveBeenCalled();

  await h.manager.submitCode(id, 'test-isolated', isolated.authorization_id);
  const shared = await prompt(h.manager, id, 'shared');

  expect(h.manager.status(id)).toMatchObject({
    preparation: { isolated: 'ready', shared: 'needs_login' }
  });
  expect(
    await h.manager.submitCode(id, 'test-isolated', isolated.authorization_id)
  ).toMatchObject({ ok: false });
  expect(shared.authorization_id).not.toBe(isolated.authorization_id);
  await h.manager.submitCode(id, 'test-shared', shared.authorization_id);
  await vi.waitFor(() =>
    expect(h.manager.status(id)).toMatchObject({
      state: 'done',
      url: null,
      needs_code: false,
      preparation: {
        isolated: 'ready',
        shared: 'ready',
        authorization_id: null
      },
      result: { key: 'new', email: 'new@example.test' }
    })
  );
  expect(h.begin).toHaveBeenCalledOnce();
  expect(h.end).toHaveBeenCalledOnce();
  expect(h.onLoginDone).not.toHaveBeenCalled();
  expect(JSON.stringify([h.log.mock.calls, h.manager.status(id)])).not.toMatch(
    /test-isolated|test-shared|opaque-token/
  );
});

const RELOGIN = {
  mode: 'relogin',
  number: 1,
  key: 'main',
  email: 'main@example.test'
};

test('checks an existing isolated copy before opening shared authorization', async () => {
  const h = fakeTool();
  savedState(h, { isolated: 'unverified' });
  const id = await start(h.manager, RELOGIN);

  const auth = await prompt(h.manager, id, 'shared');

  expect(h.manager.status(id)).toMatchObject({
    preparation: { isolated: 'ready', shared: 'needs_login' }
  });
  await h.manager.submitCode(id, 'test-shared', auth.authorization_id);
  await vi.waitFor(() =>
    expect(h.manager.status(id)).toMatchObject({ state: 'done' })
  );
});

test('completes a ready account only after authenticating the selected purpose', async () => {
  const h = fakeTool();
  savedState(h, { isolated: 'ready', shared: 'ready' });
  const id = await start(h.manager, RELOGIN);
  const revision = await vi.waitFor(() => {
    const status = h.manager.status(id);
    expect(status).toMatchObject({
      state: 'starting',
      url: null,
      result: null,
      preparation: { action: 'choose' }
    });
    return status && 'preparation' in status ? status.preparation.revision : -1;
  });

  await h.manager.start({
    provider: 'agy',
    login_id: id,
    action: 'isolated',
    revision
  });
  const auth = await prompt(h.manager, id, 'isolated');
  await h.manager.submitCode(id, 'test-isolated', auth.authorization_id);

  await vi.waitFor(() =>
    expect(h.manager.status(id)).toMatchObject({
      state: 'done',
      result: { outcome: 'updated', key: 'main' }
    })
  );
  expect(h.begin).not.toHaveBeenCalled();
});

test('keeps the existing readiness after cancelling a selected reauthorization', async () => {
  const h = fakeTool();
  savedState(h, { isolated: 'ready', shared: 'ready' });
  inject(h, 'delay-cancel');
  const id = await start(h.manager, RELOGIN);
  const choice = await vi.waitFor(() => {
    const status = h.manager.status(id);
    expect(status).toMatchObject({ preparation: { action: 'choose' } });
    return /** @type {{ preparation: { revision: number } }} */ (
      /** @type {unknown} */ (status)
    ).preparation;
  });
  await h.manager.start({
    provider: 'agy',
    login_id: id,
    action: 'shared',
    revision: choice.revision
  });
  await prompt(h.manager, id, 'shared');

  await h.manager.cancel(id);

  expect(h.manager.status(id)).toMatchObject({ state: 'verifying', url: null });
  expect(h.end).not.toHaveBeenCalled();
  await vi.waitFor(
    () =>
      expect(h.manager.status(id)).toMatchObject({
        state: 'cancelled',
        result: null,
        preparation: { isolated: 'ready', shared: 'ready', action: 'retry' }
      }),
    { timeout: 2000 }
  );
  expect(h.onLoginDone).not.toHaveBeenCalled();
  expect(h.end).toHaveBeenCalledOnce();
});

test.each(['wrong-result', 'lost-isolated'])(
  'rejects a shared-stage success that reports %s',
  async (fault) => {
    const h = fakeTool();
    savedState(h, { isolated: 'ready' });
    inject(h, fault);
    const id = await start(h.manager, RELOGIN);
    const auth = await prompt(h.manager, id, 'shared');

    await h.manager.submitCode(id, 'test-shared', auth.authorization_id);

    await vi.waitFor(() =>
      expect(h.manager.status(id)).toMatchObject({
        state: 'failed',
        result: null,
        error: 'provision_response_invalid',
        url: null
      })
    );
    expect(h.onLoginDone).not.toHaveBeenCalled();
  }
);

test('rejects an authorization frame for another account', async () => {
  const h = fakeTool();
  inject(h, 'wrong-event');

  const id = await start(h.manager, { mode: 'add', email: 'new@example.test' });

  await vi.waitFor(() =>
    expect(h.manager.status(id)).toMatchObject({
      state: 'failed',
      url: null,
      needs_code: false
    })
  );
  expect(JSON.stringify(h.manager.status(id))).not.toContain(
    'foreign@example.test'
  );
});

test.each([
  'no-progress',
  'no-provision',
  'list-no-progress',
  'list-no-provision'
])(
  'refuses a new authorization without both capabilities (%s)',
  async (fault) => {
    const h = fakeTool();
    inject(h, fault);

    const id = await start(h.manager, RELOGIN);

    await vi.waitFor(() =>
      expect(h.manager.status(id)).toMatchObject({
        state: 'failed',
        error: 'provision_unsupported',
        url: null
      })
    );
  }
);

test('processes split and combined progress events before authorization', async () => {
  const h = fakeTool();
  savedState(h, { isolated: 'ready' });

  const id = await start(h.manager, RELOGIN);
  const auth = await prompt(h.manager, id, 'shared');

  expect(h.manager.status(id)).toMatchObject({
    preparation_phase: 'awaiting_user',
    preparation_elapsed_seconds: expect.any(Number)
  });
  await h.manager.submitCode(id, 'test-shared', auth.authorization_id);
  await vi.waitFor(() => expect(h.manager.status(id)?.state).toBe('done'));
});

test('skips a second authorization when both purposes are ready after the first', async () => {
  const h = fakeTool();
  inject(h, 'both-ready');
  const id = await start(h.manager, { mode: 'add', email: 'new@example.test' });
  const auth = await prompt(h.manager, id, 'isolated');

  await h.manager.submitCode(id, 'test-isolated', auth.authorization_id);

  await vi.waitFor(() => expect(h.manager.status(id)?.state).toBe('done'));
  expect(h.begin).not.toHaveBeenCalled();
});

test('allows explicit shared reauthentication only after a verified copy check failure', async () => {
  const h = fakeTool();
  savedState(h, { isolated: 'ready', shared: 'unverified' });
  inject(h, 'shared-check-failed');
  const id = await start(h.manager, RELOGIN);
  const revision = await vi.waitFor(() => {
    const status = h.manager.status(id);
    expect(status).toMatchObject({
      error: 'shared_check_failed',
      preparation: { action: 'retry_shared', shared: 'unverified' }
    });
    return status && 'preparation' in status ? status.preparation.revision : -1;
  });

  await h.manager.start({
    provider: 'agy',
    login_id: id,
    action: 'shared',
    revision
  });

  const auth = await prompt(h.manager, id, 'shared');
  await h.manager.submitCode(id, 'test-shared', auth.authorization_id);
  await vi.waitFor(() => expect(h.manager.status(id)?.state).toBe('done'));
});

test('waits beyond the starting watchdog for a copy check before a second restoration', async () => {
  const h = fakeTool();
  savedState(h, { isolated: 'ready', shared: 'unverified' });
  inject(h, 'long-copy');
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const id = await start(h.manager, RELOGIN);
  try {
    await vi.waitFor(() =>
      expect(h.manager.status(id)).toMatchObject({
        preparation_phase: 'checking_copy',
        url: null
      })
    );
    await vi.advanceTimersByTimeAsync(36_000);
    expect(h.manager.status(id)).toMatchObject({
      preparation_phase: 'checking_copy'
    });
  } finally {
    vi.useRealTimers();
  }

  fs.writeFileSync(path.join(h.dir, 'release-copy'), '');
  const auth = await prompt(h.manager, id, 'shared');
  await h.manager.submitCode(id, 'test-shared', auth.authorization_id);

  await vi.waitFor(() => expect(h.manager.status(id)?.state).toBe('done'));
});

test('closes the socket on a second authorization event', async () => {
  const h = fakeTool();
  savedState(h, { isolated: 'ready' });
  inject(h, 'duplicate-authorization');

  const id = await start(h.manager, RELOGIN);

  await vi.waitFor(
    () =>
      expect(h.manager.status(id)).toMatchObject({
        state: 'failed',
        error: 'provision_response_invalid',
        url: null
      }),
    { timeout: 3000 }
  );
});

test('closes a silent child at 35 seconds and reports start timeout after restoration', async () => {
  const h = fakeTool();
  savedState(h, { isolated: 'ready' });
  inject(h, 'silent');
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const id = await start(h.manager, RELOGIN);
  try {
    await vi.waitFor(() =>
      expect(fs.existsSync(path.join(h.dir, 'running'))).toBe(true)
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.manager.status(id)).toMatchObject({
      preparation_phase: 'starting',
      error: 'login_start_timeout',
      url: null
    });
    await vi.advanceTimersByTimeAsync(5_000);
  } finally {
    vi.useRealTimers();
  }

  await vi.waitFor(() =>
    expect(h.manager.status(id)).toMatchObject({
      state: 'failed',
      error: 'login_start_timeout',
      preparation: { action: 'retry' }
    })
  );
});

test.each(['login_code_expired', 'login_code_rejected'])(
  'keeps a distinct retry for %s',
  async (fault) => {
    const h = fakeTool();
    savedState(h, { isolated: 'ready' });
    inject(h, fault);
    const id = await start(h.manager, RELOGIN);
    const auth = await prompt(h.manager, id, 'shared');

    await h.manager.submitCode(id, 'test-shared', auth.authorization_id);

    await vi.waitFor(() =>
      expect(h.manager.status(id)).toMatchObject({
        error: fault,
        url: null,
        preparation: { action: 'retry' }
      })
    );
  }
);

test('joins the same local slot and refuses to share its approval with another server', async () => {
  const h = fakeTool();
  const request = { mode: 'add', email: 'new@example.test' };
  const id = await start(h.manager, request);
  await prompt(h.manager, id, 'isolated');
  const other = h.create();
  const record = JSON.parse(
    fs.readFileSync(path.join(h.dir, 'records/new.json'), 'utf8')
  );

  const same = await h.manager.start({ provider: 'agy', ...request });
  const remote = await start(other, request);

  expect(same).toEqual({ ok: false, error: 'login_in_flight', login_id: id });
  await vi.waitFor(() =>
    expect(other.status(remote)).toMatchObject({
      url: null,
      error: 'provision_in_use',
      preparation: { action: 'wait' }
    })
  );
  expect(JSON.stringify(record)).not.toMatch(
    /accounts\.google\.com|test-isolated|opaque-token/
  );
  expect(fs.statSync(path.join(h.dir, 'records/new.json')).mode & 0o777).toBe(
    0o600
  );
  await h.manager.cancel(id);
  await vi.waitFor(() =>
    expect(h.manager.status(id)).toMatchObject({ state: 'cancelled' })
  );
});

test('recovers its dead server’s isolated journal while foreign shared recovery waits', async () => {
  const h = fakeTool();
  const dir = path.join(h.dir, 'records');
  const owner = 'bdui:555:12345678-0000-0000-0000-0123456789ab';
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(
    path.join(dir, 'main.json'),
    JSON.stringify({
      slot: 'main',
      email: 'main@example.test',
      id: owner.split(':')[2],
      owner,
      mode: 'relogin',
      server_id: '98765432-0000-0000-0000-0123456789ab',
      server_pid: 555,
      child_pid: 556,
      stage: 'isolated'
    }),
    { mode: 0o600 }
  );
  fs.writeFileSync(path.join(h.dir, 'journal'), owner);
  savedState(h, { isolated: 'ready' });
  inject(h, 'foreign-busy');
  const with_orphan = h.create({ processAlive: (pid) => pid !== 555 });
  const waiting_id = await start(with_orphan, RELOGIN);
  await vi.waitFor(() =>
    expect(with_orphan.status(waiting_id)).toMatchObject({
      url: null,
      error: 'provision_in_use'
    })
  );
  expect(fs.existsSync(path.join(h.dir, 'journal'))).toBe(true);
  const manager = h.create({
    processAlive: (pid) => ![555, 556].includes(pid)
  });

  const id = await start(manager, RELOGIN);

  await vi.waitFor(() =>
    expect(manager.status(id)).toMatchObject({
      state: 'verifying',
      url: null,
      preparation: { action: 'wait', isolated: 'ready', shared: 'unverified' }
    })
  );
  expect(fs.existsSync(path.join(h.dir, 'journal'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'main.json'))).toBe(false);
  expect(h.begin).not.toHaveBeenCalled();
});
