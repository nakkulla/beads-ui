import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  agyCredentialChangeActive,
  beginAgyCredentialChange,
  endAgyCredentialChange
} from '../worker/agy-model-list.js';
import {
  AGY_URL_DEADLINE_MS,
  LOCK_RETRY_LIMIT,
  LOCK_RETRY_MS,
  LOGIN_TIMEOUT_MS,
  POLL_MS,
  claudeLoginArgv,
  codexIdentityOf,
  createAccountLoginHandlers,
  createAccountLoginManager,
  createLoginFiles,
  deviceCodeOf,
  lastJsonObjectOf,
  lastOutputLine,
  loginUrlOf
} from './account-login.js';
import {
  __resetSwitchStateForTest,
  acquireSwitchLock,
  isSwitchInFlight,
  releaseSwitchLock
} from './account-switch.js';
import { parseAgyAuthList } from './agy-usage.js';

/**
 * @import { CommandResult, LoginFiles } from './account-login.js'
 * @typedef {EventEmitter & { pid: number, stdout: EventEmitter & { setEncoding: () => void }, stderr: EventEmitter & { setEncoding: () => void } }} FakeChild
 */

const DEVICE_URL = 'https://auth.openai.com/codex/device';
const DEVICE_CODE = 'K7QX-M2P9D';
// `codex login --device-auth` output rebuilt on the line structure of one
// masked capture (codex-cli 0.162.0, 2026-11-10: a leading blank line, the
// link and the code each alone on an indented, newline-terminated line, ANSI
// colors); the words are typical and the code is invented.
const DEVICE_OUTPUT = [
  '',
  '\u001b[1mWelcome to Codex\u001b[0m [v0.162.0]',
  "\u001b[90mOpenAI's command-line coding agent\u001b[0m",
  '',
  'Follow these steps to sign in with ChatGPT using device code authorization:',
  '',
  '1. Open this link in your browser and sign in to your account',
  `   \u001b[94m${DEVICE_URL}\u001b[0m`,
  '',
  '2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m',
  `   \u001b[94m${DEVICE_CODE}\u001b[0m`,
  '',
  '\u001b[90mDevice codes are a common phishing target. Never share this code.\u001b[0m',
  ''
].join('\n');

const KEY_A = 'user-AAA::11111111-1111-1111-1111-111111111111';
const KEY_B = 'user-BBB::22222222-2222-2222-2222-222222222222';
const KEY_C = 'user-CCC::33333333-3333-3333-3333-333333333333';

const CLAUDE_URL =
  'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile+user%3Ainference&code_challenge=abcDEF123&code_challenge_method=S256&state=xyz789';
const CLAUDE_CODE = 'pasteCODE-abc_123#state789';
const CLAUDE_SCREEN = [
  'Logging in Account-2 (two@example.com) [isolated login]',
  '',
  "Browser didn't open? Use the url below to sign in (c to copy)",
  '',
  CLAUDE_URL,
  '',
  'Paste code here if prompted >'
].join('\n');

// `cswap login --json` / `cswap remove --yes --json` result lines as
// claude-swap a279d67 prints them: one unindented JSON line, stdout's last.
const CSWAP_LOGIN_UPDATED =
  '{"schemaVersion": 1, "ok": true, "outcome": "updated", "number": 2, "email": "two@example.com"}';
const CSWAP_LOGIN_ADDED =
  '{"schemaVersion": 1, "ok": true, "outcome": "added", "number": 5, "email": "new@example.com"}';
const CSWAP_LOGIN_MISMATCH =
  '{"schemaVersion": 1, "ok": false, "error": "identity_mismatch", "message": "The login is other@example.com [personal], not Account-2 (two@example.com [personal]); nothing was saved."}';
const CSWAP_LOGIN_CANCELLED =
  '{"schemaVersion": 1, "ok": false, "error": "login_incomplete", "message": "Cancelled."}';

/** @type {(code: number, stdout?: string, stderr?: string) => CommandResult} */
function commandResult(code, stdout = '', stderr = '') {
  return { code, stdout, stderr, not_found: false, timed_out: false };
}

/**
 * @param {number} [rounds]
 */
async function drain(rounds = 60) {
  for (let round = 0; round < rounds; round += 1) {
    await Promise.resolve();
  }
}

/**
 * @param {{ user: string, workspace: string, email: string }} identity
 * @returns {Buffer}
 */
function codexAuthJson(identity) {
  /** @param {unknown} value */
  const b64 = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    email: identity.email,
    'https://api.openai.com/auth': {
      chatgpt_user_id: identity.user,
      chatgpt_account_id: identity.workspace,
      user_id: identity.user
    }
  };
  return Buffer.from(
    JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: `${b64({ alg: 'none' })}.${b64(claims)}.sig`,
        access_token: 'at-secret-token',
        refresh_token: 'rt-secret-token',
        account_id: identity.workspace
      },
      last_refresh: '2026-11-10T00:00:00Z'
    })
  );
}

/**
 * @param {string} key
 * @param {string} email
 */
function authFor(key, email) {
  const [user, workspace] = key.split('::');
  return codexAuthJson({ user, workspace, email });
}

/**
 * A codex-auth stand-in holding the §2 measured behaviour (codex-auth
 * 0.3.0-alpha.11): `import` writes only the account file — `imported` for a
 * new key, `updated` for a known one — and never the active key or the
 * global auth.json; `switch` to another account first backs the global
 * auth.json up into the account it leaves.
 *
 * @param {{ accounts: Array<[string, string]>, active_key: string|null }} initial
 */
function codexAuthModel(initial) {
  /** @type {Map<string, { email: string, bytes: Buffer }>} */
  const accounts = new Map();
  for (const [key, email] of initial.accounts) {
    accounts.set(key, { email, bytes: authFor(key, `${email}`) });
  }
  const model = {
    accounts,
    active_key: initial.active_key,
    /** @type {Buffer|null} */
    auth_json: initial.active_key
      ? /** @type {Buffer} */ (accounts.get(initial.active_key)?.bytes)
      : null,
    /**
     * @param {Buffer|undefined} bytes
     * @returns {CommandResult}
     */
    import(bytes) {
      const identity = bytes ? codexIdentityOf(bytes) : null;
      if (!bytes || !identity) {
        return commandResult(
          1,
          'Import Summary: 0 imported, 1 skipped\n',
          '  skipped   auth.json: MissingEmail\n'
        );
      }
      const known = accounts.has(identity.key);
      accounts.set(identity.key, {
        email: identity.email || '',
        bytes
      });
      return commandResult(
        0,
        known ? '  updated   auth.json\n' : '  imported  auth.json\n'
      );
    },
    /**
     * @param {string} key
     */
    switchTo(key) {
      if (key === model.active_key) {
        return;
      }
      if (model.active_key && model.auth_json) {
        const leaving = accounts.get(model.active_key);
        if (leaving) {
          leaving.bytes = model.auth_json;
        }
      }
      model.active_key = key;
      model.auth_json = accounts.get(key)?.bytes ?? null;
    },
    list() {
      return {
        ok: /** @type {const} */ (true),
        accounts: [...accounts].map(([key, row], index) => ({
          key,
          number: index + 1,
          email: row.email,
          active: key === model.active_key
        })),
        active_key: model.active_key
      };
    }
  };
  return model;
}

/**
 * In-memory login files.
 */
function fakeFiles() {
  let next = 0;
  const state = {
    /** @type {Set<string>} */
    homes: new Set(),
    /** @type {string[]} */
    removed_homes: [],
    /** @type {Map<string, Buffer>} */
    auth: new Map(),
    /** @type {Map<string, { owner: number|null, pid: number|null }>} */
    pid_records: new Map(),
    /** @type {Buffer[]} */
    replaced: []
  };
  /** @type {LoginFiles} */
  const files = {
    createTempHome: vi.fn(async (/** @type {number} */ owner) => {
      next += 1;
      const home = `/state/account-login/codex-tmp/home-${owner}-${next}`;
      state.homes.add(home);
      return home;
    }),
    removeTempHome: vi.fn(async (/** @type {string} */ home) => {
      state.homes.delete(home);
      state.removed_homes.push(home);
    }),
    tempAuthPath: (home) => `${home}/auth.json`,
    readTempAuth: vi.fn(async (/** @type {string} */ home) => {
      const bytes = state.auth.get(home);
      if (!bytes) {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return bytes;
    }),
    replaceActiveAuth: vi.fn(async (/** @type {Buffer} */ bytes) => {
      state.replaced.push(bytes);
    }),
    writePidRecord: vi.fn(
      async (
        /** @type {string} */ id,
        /** @type {number} */ owner,
        /** @type {number} */ pid
      ) => {
        state.pid_records.set(id, { owner, pid });
      }
    ),
    removePidRecord: vi.fn(async (/** @type {string} */ id) => {
      state.pid_records.delete(id);
    }),
    readPidRecords: vi.fn(async () =>
      [...state.pid_records].map(([login_id, record]) => ({
        login_id,
        ...record
      }))
    ),
    listTempHomes: vi.fn(async () =>
      [...state.homes].map((home) => {
        const match = path.basename(home).match(/^home-(\d+)-/);
        return { home, owner: match ? Number(match[1]) : null };
      })
    )
  };
  return { files, state };
}

/**
 * @param {number} pid
 * @returns {FakeChild}
 */
function fakeChild(pid) {
  const child = /** @type {FakeChild} */ (new EventEmitter());
  child.pid = pid;
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  return child;
}

/**
 * @param {FakeChild} child
 * @param {number|null} code
 * @param {NodeJS.Signals|null} [signal]
 */
function endChild(child, code, signal = null) {
  child.emit('exit', code, signal);
  child.emit('close', code, signal);
}

/**
 * @param {{ model?: ReturnType<typeof codexAuthModel>, resolveBin?: (name: string) => string|null }} [options]
 */
function codexHarness(options = {}) {
  const model =
    options.model ||
    codexAuthModel({
      accounts: [
        [KEY_A, 'a@example.com'],
        [KEY_B, 'b@example.com']
      ],
      active_key: KEY_A
    });
  const { files, state } = fakeFiles();
  /** @type {FakeChild[]} */
  const children = [];
  // Process groups by pgid: a child's group lives until the child exits,
  // and a straggler keeps its group alive after the leader is gone.
  /** @type {Set<number>} */
  const live_groups = new Set();
  /** @type {Set<number>} */
  const stragglers = new Set();
  /** @type {Array<[string, boolean]>} */
  const lock_seen = [];
  const spawnLogin = vi.fn(() => {
    const child = fakeChild(4000 + children.length);
    children.push(child);
    live_groups.add(child.pid);
    child.on('exit', () => live_groups.delete(child.pid));
    return child;
  });
  const runCommand = vi.fn(
    async (/** @type {string} */ _bin, /** @type {string[]} */ args) => {
      lock_seen.push([`run:${args[0]}`, isSwitchInFlight('codex')]);
      if (args[0] === 'import') {
        return model.import(state.auth.get(path.dirname(args[1])));
      }
      return commandResult(0);
    }
  );
  vi.mocked(files.replaceActiveAuth).mockImplementation(async (bytes) => {
    lock_seen.push(['replace', isSwitchInFlight('codex')]);
    state.replaced.push(bytes);
    model.auth_json = bytes;
  });
  const listCodex = vi.fn(async () => {
    lock_seen.push(['list', isSwitchInFlight('codex')]);
    return model.list();
  });
  const listClaude = vi.fn(async () => ({
    ok: /** @type {const} */ (true),
    accounts: [],
    active_key: null
  }));
  const invalidateCodex = vi.fn();
  const invalidateClaude = vi.fn();
  const killGroup = vi.fn();
  const log = vi.fn();
  let id = 0;
  const manager = createAccountLoginManager({
    resolveBin:
      options.resolveBin || ((/** @type {string} */ name) => `/fake/${name}`),
    resolveCswap: () => '/fake/cswap',
    spawnLogin,
    runCommand,
    runTmux: async () => commandResult(1),
    killGroup,
    groupAlive: (pgid) => live_groups.has(pgid) || stragglers.has(pgid),
    processAlive: () => false,
    files,
    listAccounts: { codex: listCodex, claude: listClaude },
    invalidateUsageCache: { codex: invalidateCodex, claude: invalidateClaude },
    randomId: () => {
      id += 1;
      return `login-${id}`;
    },
    owner_pid: 777,
    env: { PATH: '/usr/bin:/bin' },
    log
  });
  return {
    manager,
    model,
    files,
    state,
    children,
    spawnLogin,
    runCommand,
    listCodex,
    invalidateCodex,
    killGroup,
    stragglers,
    log,
    lock_seen
  };
}

/**
 * Start a Codex login and bring it to `awaiting_user`.
 *
 * @param {ReturnType<typeof codexHarness>} h
 * @param {Record<string, unknown>} input
 */
async function startCodexToCode(h, input) {
  const started = await h.manager.start({ provider: 'codex', ...input });
  await drain();
  const child = h.children[h.children.length - 1];
  child.stdout.emit('data', DEVICE_OUTPUT);
  if (!started.ok) {
    throw new Error(`start failed: ${started.error}`);
  }
  return { login_id: started.login_id, child };
}

/**
 * Finish a Codex child with exit 0 after it wrote `auth.json`.
 *
 * @param {ReturnType<typeof codexHarness>} h
 * @param {FakeChild} child
 * @param {Buffer} auth
 */
async function completeCodexLogin(h, child, auth) {
  const home = [...h.state.homes][h.state.homes.size - 1];
  h.state.auth.set(home, auth);
  endChild(child, 0);
  await drain();
}

beforeEach(() => {
  vi.useFakeTimers();
  __resetSwitchStateForTest();
});

afterEach(() => {
  vi.useRealTimers();
  __resetSwitchStateForTest();
});

describe('codex output parsing', () => {
  test('extracts the link and code from ANSI-colored output', () => {
    const found = deviceCodeOf(DEVICE_OUTPUT);

    expect(found).toEqual({ url: DEVICE_URL, user_code: DEVICE_CODE });
  });

  test('waits for the line that ends a code split across chunks', () => {
    const cut = DEVICE_OUTPUT.indexOf(DEVICE_CODE) + 6;

    const found = deviceCodeOf(DEVICE_OUTPUT.slice(0, cut));

    expect(found).toBeNull();
  });

  test('strips ANSI and cuts the last output line to 200 characters', () => {
    const output = `first\n\u001b[31m${'x'.repeat(300)}\u001b[0m\n\n`;

    const line = lastOutputLine(output);

    expect(line).toBe('x'.repeat(200));
  });

  test('derives the codex-auth account key from the id_token payload', () => {
    const identity = codexIdentityOf(authFor(KEY_A, 'a@example.com'));

    expect(identity).toEqual({ key: KEY_A, email: 'a@example.com' });
  });

  test('falls back to user_id and tokens.account_id for the key', () => {
    /** @param {unknown} value */
    const b64 = (value) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const bytes = Buffer.from(
      JSON.stringify({
        tokens: {
          id_token: `${b64({})}.${b64({
            email: 'f@example.com',
            'https://api.openai.com/auth': { user_id: 'user-F' }
          })}.sig`,
          account_id: 'ws-F'
        }
      })
    );

    const identity = codexIdentityOf(bytes);

    expect(identity).toEqual({ key: 'user-F::ws-F', email: 'f@example.com' });
  });
});

describe('codex login flow', () => {
  test('reaches awaiting_user with the link and code', async () => {
    const h = codexHarness();

    const { login_id } = await startCodexToCode(h, { mode: 'add' });

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'awaiting_user',
      provider: 'codex',
      mode: 'add',
      url: DEVICE_URL,
      user_code: DEVICE_CODE,
      needs_code: false
    });
  });

  test('spawns codex login in its own process group with a temp CODEX_HOME', async () => {
    const h = codexHarness();

    await startCodexToCode(h, { mode: 'add' });

    expect(h.spawnLogin).toHaveBeenCalledWith(
      '/fake/codex',
      ['login', '--device-auth'],
      expect.objectContaining({
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: expect.objectContaining({
          CODEX_HOME: '/state/account-login/codex-tmp/home-777-1'
        })
      })
    );
    expect(h.state.pid_records.get('login-1')).toEqual({
      owner: 777,
      pid: 4000
    });
  });

  test('adds a new account and reports added', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });

    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'done',
      result: {
        outcome: 'added',
        key: KEY_C,
        email: 'c@example.com',
        number: 3
      },
      url: null,
      user_code: null
    });
  });

  test('reports updated for an account the list already holds', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });

    await completeCodexLogin(h, child, authFor(KEY_B, 'b@example.com'));

    expect(h.manager.status(login_id)?.result?.outcome).toBe('updated');
  });

  test('deletes the temp CODEX_HOME and pid record after success', async () => {
    const h = codexHarness();
    const { child } = await startCodexToCode(h, { mode: 'add' });

    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));

    expect(h.state.removed_homes).toEqual([
      '/state/account-login/codex-tmp/home-777-1'
    ]);
    expect(h.state.homes.size).toBe(0);
    expect(h.state.pid_records.size).toBe(0);
  });

  test('imports the temp auth.json with codex-auth', async () => {
    const h = codexHarness();
    const { child } = await startCodexToCode(h, { mode: 'add' });

    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));

    expect(h.runCommand).toHaveBeenCalledWith(
      '/fake/codex-auth',
      ['import', '/state/account-login/codex-tmp/home-777-1/auth.json'],
      expect.anything()
    );
  });

  test('drops the codex usage cache on done', async () => {
    const h = codexHarness();
    const { child } = await startCodexToCode(h, { mode: 'add' });

    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));

    expect(h.invalidateCodex).toHaveBeenCalledOnce();
  });

  test('pins the relogin row key and rejects another identity without importing', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, {
      mode: 'relogin',
      number: 2
    });

    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'identity_mismatch',
      logged_in_email: 'c@example.com'
    });
    expect(h.runCommand).not.toHaveBeenCalled();
    expect(h.invalidateCodex).not.toHaveBeenCalled();
    expect(h.state.homes.size).toBe(0);
  });

  test('replaces the global auth.json when the relogin target is active', async () => {
    const h = codexHarness();
    const fresh = authFor(KEY_A, 'a@example.com');
    const { login_id, child } = await startCodexToCode(h, {
      mode: 'relogin',
      number: 1
    });

    await completeCodexLogin(h, child, fresh);

    expect(h.manager.status(login_id)?.state).toBe('done');
    expect(h.files.replaceActiveAuth).toHaveBeenCalledWith(fresh);
  });

  test('leaves the global auth.json alone for an inactive account', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, {
      mode: 'relogin',
      number: 2
    });

    await completeCodexLogin(h, child, authFor(KEY_B, 'b@example.com'));

    expect(h.manager.status(login_id)?.state).toBe('done');
    expect(h.files.replaceActiveAuth).not.toHaveBeenCalled();
  });

  test('keeps a fresh active login through a later switch away', async () => {
    const h = codexHarness();
    const fresh = authFor(KEY_A, 'a@example.com');
    const { child } = await startCodexToCode(h, {
      mode: 'relogin',
      number: 1
    });
    await completeCodexLogin(h, child, fresh);

    h.model.switchTo(KEY_B);

    expect(h.model.accounts.get(KEY_A)?.bytes).toEqual(fresh);
  });

  test('answers 404 account_not_found for an unknown relogin number', async () => {
    const h = codexHarness();

    const started = await h.manager.start({
      provider: 'codex',
      mode: 'relogin',
      number: 9
    });

    expect(started).toEqual({ ok: false, error: 'account_not_found' });
    expect(h.spawnLogin).not.toHaveBeenCalled();
  });

  test('fails login_failed with the last output line on a non-zero exit', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });

    child.stderr.emit(
      'data',
      '\u001b[31mError: device code login is disabled for this workspace\u001b[0m\n'
    );
    endChild(child, 1);
    await drain();

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'login_failed',
      message: 'Error: device code login is disabled for this workspace'
    });
    expect(h.state.homes.size).toBe(0);
  });

  test('fails device_auth_unavailable when no code shows in ten seconds', async () => {
    const h = codexHarness();
    const started = await h.manager.start({ provider: 'codex', mode: 'add' });
    await drain();
    const child = h.children[0];
    h.killGroup.mockImplementation(() => endChild(child, null, 'SIGTERM'));
    const login_id = started.ok ? started.login_id : '';

    await vi.advanceTimersByTimeAsync(10_000);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'device_auth_unavailable'
    });
    expect(h.state.homes.size).toBe(0);
  });

  test('fails not_found when codex is not installed', async () => {
    const h = codexHarness({ resolveBin: () => null });

    const started = await h.manager.start({ provider: 'codex', mode: 'add' });
    await drain();

    expect(h.manager.status(started.ok ? started.login_id : '')).toMatchObject({
      state: 'failed',
      error: 'not_found'
    });
  });

  test('fails import_failed with the codex-auth summary when import refuses', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    h.runCommand.mockResolvedValueOnce(
      commandResult(
        1,
        'Import Summary: 0 imported, 1 skipped\n',
        '  skipped   auth.json: MissingEmail\n'
      )
    );

    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'import_failed',
      message: 'skipped   auth.json: MissingEmail'
    });
  });

  test('fails cleanup_incomplete when the temp home outlives a successful login', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    vi.mocked(h.files.removeTempHome).mockRejectedValueOnce(new Error('busy'));

    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'cleanup_incomplete'
    });
  });

  test('fails cleanup_incomplete when the temp home outlives a failed login', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    vi.mocked(h.files.removeTempHome).mockRejectedValueOnce(new Error('busy'));

    endChild(child, 1);
    await drain();

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'cleanup_incomplete'
    });
  });

  test('fails cleanup_incomplete when the temp home outlives a spawn that threw', async () => {
    const h = codexHarness();
    h.spawnLogin.mockImplementationOnce(() => {
      throw Object.assign(new Error('spawn'), { code: 'ENOENT' });
    });
    vi.mocked(h.files.removeTempHome).mockRejectedValueOnce(new Error('busy'));

    const started = await h.manager.start({ provider: 'codex', mode: 'add' });
    await drain();

    expect(h.manager.status(started.ok ? started.login_id : '')).toMatchObject({
      state: 'failed',
      error: 'cleanup_incomplete'
    });
  });

  test('fails cleanup_incomplete when the temp home outlives a spawn error', async () => {
    const h = codexHarness();
    const child = fakeChild(4000);
    /** @type {any} */ (child).pid = undefined;
    h.spawnLogin.mockImplementationOnce(() => child);
    vi.mocked(h.files.removeTempHome).mockRejectedValueOnce(new Error('busy'));
    const started = await h.manager.start({ provider: 'codex', mode: 'add' });
    await drain();

    child.emit('error', Object.assign(new Error('spawn'), { code: 'ENOENT' }));
    await drain();

    expect(h.manager.status(started.ok ? started.login_id : '')).toMatchObject({
      state: 'failed',
      error: 'cleanup_incomplete'
    });
  });
});

describe('codex switch lock', () => {
  test('leaves the switch lock free while waiting for the user', async () => {
    const h = codexHarness();

    await startCodexToCode(h, { mode: 'add' });

    expect(isSwitchInFlight('codex')).toBe(false);
  });

  test('holds the switch lock only for the list reads, import and replacement', async () => {
    const h = codexHarness();
    const { child } = await startCodexToCode(h, {
      mode: 'relogin',
      number: 1
    });
    h.lock_seen.length = 0;

    await completeCodexLogin(h, child, authFor(KEY_A, 'a@example.com'));

    expect(h.lock_seen).toEqual([
      ['list', true],
      ['run:import', true],
      ['replace', true],
      ['list', true]
    ]);
    expect(isSwitchInFlight('codex')).toBe(false);
  });

  test('fails switch_in_flight without importing when the lock stays busy', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    acquireSwitchLock('codex');

    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));
    await vi.advanceTimersByTimeAsync(31_000);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'switch_in_flight'
    });
    expect(h.runCommand).not.toHaveBeenCalled();
    releaseSwitchLock('codex');
  });

  test('imports once a briefly held lock frees up', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    acquireSwitchLock('codex');
    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));

    releaseSwitchLock('codex');
    await vi.advanceTimersByTimeAsync(600);

    expect(h.manager.status(login_id)?.state).toBe('done');
  });
});

describe('codex stop procedure', () => {
  test('cancels with SIGTERM to the process group and deletes the temp home', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    h.killGroup.mockImplementation(() => endChild(child, null, 'SIGTERM'));

    const cancelled = await h.manager.cancel(login_id);

    expect(cancelled).toEqual({ ok: true, state: 'cancelled', error: null });
    expect(h.killGroup.mock.calls).toEqual([[4000, 'SIGTERM']]);
    expect(h.state.homes.size).toBe(0);
    expect(h.state.pid_records.size).toBe(0);
  });

  test('expires after fifteen minutes with SIGTERM then SIGKILL', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    h.killGroup.mockImplementation((_pid, signal) => {
      if (signal === 'SIGKILL') {
        endChild(child, null, 'SIGKILL');
      }
    });

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(h.killGroup.mock.calls).toEqual([
      [4000, 'SIGTERM'],
      [4000, 'SIGKILL']
    ]);
    expect(h.manager.status(login_id)?.state).toBe('expired');
    expect(h.state.homes.size).toBe(0);
  });

  test('reports cleanup_incomplete when the group outlives SIGKILL', async () => {
    const h = codexHarness();
    const { login_id } = await startCodexToCode(h, { mode: 'add' });

    const pending = h.manager.cancel(login_id);
    await vi.advanceTimersByTimeAsync(6_500);
    const cancelled = await pending;

    expect(cancelled).toEqual({
      ok: true,
      state: 'failed',
      error: 'cleanup_incomplete'
    });
    expect(h.state.pid_records.has(login_id)).toBe(true);
  });

  test('SIGKILLs the group when only its leader exits on SIGTERM', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    h.stragglers.add(4000);
    h.killGroup.mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM') {
        endChild(child, null, 'SIGTERM');
      } else {
        h.stragglers.delete(4000);
      }
    });

    const pending = h.manager.cancel(login_id);
    await vi.advanceTimersByTimeAsync(5_000);
    const cancelled = await pending;

    expect(h.killGroup.mock.calls).toEqual([
      [4000, 'SIGTERM'],
      [4000, 'SIGKILL']
    ]);
    expect(cancelled).toEqual({ ok: true, state: 'cancelled', error: null });
  });

  test('keeps the pid record while a descendant outlives SIGKILL after its leader exited', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    h.stragglers.add(4000);
    h.killGroup.mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM') {
        endChild(child, null, 'SIGTERM');
      }
    });

    const pending = h.manager.cancel(login_id);
    await vi.advanceTimersByTimeAsync(6_500);
    const cancelled = await pending;

    expect(cancelled).toEqual({
      ok: true,
      state: 'failed',
      error: 'cleanup_incomplete'
    });
    expect(h.state.pid_records.has(login_id)).toBe(true);
  });

  test('ends a descendant that a login exiting on its own left behind', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    h.stragglers.add(4000);
    h.killGroup.mockImplementation(() => h.stragglers.delete(4000));

    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));

    expect(h.killGroup.mock.calls).toEqual([[4000, 'SIGTERM']]);
    expect(h.manager.status(login_id)?.state).toBe('done');
  });

  test('ignores the child close that a stop caused', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    h.killGroup.mockImplementation(() => endChild(child, 0));

    await h.manager.cancel(login_id);
    await drain();

    expect(h.manager.status(login_id)?.state).toBe('cancelled');
    expect(h.runCommand).not.toHaveBeenCalled();
  });

  test('drops an ended session from memory after five minutes', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    h.killGroup.mockImplementation(() => endChild(child, null, 'SIGTERM'));
    await h.manager.cancel(login_id);

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(h.manager.status(login_id)).toBeNull();
  });
});

describe('one login per provider', () => {
  test('refuses a second start of the same provider with the running id', async () => {
    const h = codexHarness();
    const first = await h.manager.start({ provider: 'codex', mode: 'add' });

    const second = await h.manager.start({ provider: 'codex', mode: 'add' });

    expect(second).toEqual({
      ok: false,
      error: 'login_in_flight',
      login_id: first.ok ? first.login_id : ''
    });
  });

  test('refuses a concurrent start while the first still reads the list', async () => {
    const h = codexHarness();

    const [first, second] = await Promise.all([
      h.manager.start({ provider: 'codex', mode: 'relogin', number: 1 }),
      h.manager.start({ provider: 'codex', mode: 'relogin', number: 2 })
    ]);

    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, error: 'login_in_flight' });
  });

  test('accepts a new start once the previous login ended', async () => {
    const h = codexHarness();
    const { login_id, child } = await startCodexToCode(h, { mode: 'add' });
    h.killGroup.mockImplementation(() => endChild(child, null, 'SIGTERM'));
    await h.manager.cancel(login_id);

    const next = await h.manager.start({ provider: 'codex', mode: 'add' });

    expect(next.ok).toBe(true);
  });
});

describe('login logging', () => {
  test('never hands a code, link, token or output to the log', async () => {
    const h = codexHarness();
    const { child } = await startCodexToCode(h, { mode: 'add' });
    await completeCodexLogin(h, child, authFor(KEY_C, 'c@example.com'));
    const claude = claudeHarness();
    const login_id = await startClaudeToUrl(claude);
    await claude.manager.submitCode(login_id, CLAUDE_CODE);

    const logged = JSON.stringify([
      ...h.log.mock.calls,
      ...claude.log.mock.calls
    ]);

    expect(logged).not.toContain(DEVICE_CODE);
    expect(logged).not.toContain(DEVICE_URL);
    expect(logged).not.toContain('secret-token');
    expect(logged).not.toContain('Welcome to Codex');
    expect(logged).not.toContain(CLAUDE_CODE);
    expect(logged).not.toContain('claude.ai/oauth');
  });
});

/**
 * A scripted tmux: one server, windows by id, a pane screen the test sets.
 *
 * @param {{ session?: boolean }} [options]
 */
function fakeTmux(options = {}) {
  /** @type {string[][]} */
  const calls = [];
  const state = {
    session: options.session ?? false,
    /** @type {Map<string, string>} */
    windows: new Map(),
    next: 1,
    screen: '',
    dead: false,
    exit_status: 0,
    stubborn: false
  };
  /**
   * @param {string[]} args
   * @returns {Promise<CommandResult>}
   */
  async function runTmux(args) {
    calls.push(args);
    const command = args[0];
    if (command === 'has-session') {
      return state.session
        ? commandResult(0)
        : commandResult(1, '', "can't find session: bdui-login-777");
    }
    if (command === 'new-session' || command === 'new-window') {
      state.session = true;
      const id = state.next;
      state.next += 1;
      state.windows.set(`@${id}`, `%${id}`);
      return commandResult(0, `@${id} %${id}\n`);
    }
    if (command === 'list-panes') {
      return commandResult(
        0,
        [...state.windows.values()]
          .map((pane) => `${pane} ${state.dead ? 1 : 0}`)
          .join('\n')
      );
    }
    if (command === 'capture-pane') {
      return commandResult(0, state.screen);
    }
    if (command === 'respawn-pane') {
      state.screen = '';
      state.dead = false;
      return commandResult(0);
    }
    if (command === 'display-message') {
      return commandResult(0, `${state.exit_status}\n`);
    }
    if (command === 'kill-window') {
      if (!state.stubborn) {
        state.windows.delete(args[2]);
      }
      return commandResult(0);
    }
    if (command === 'list-windows') {
      if (state.windows.size === 0) {
        return commandResult(
          1,
          '',
          'no server running on /tmp/tmux-501/default'
        );
      }
      return commandResult(0, `${[...state.windows.keys()].join('\n')}\n`);
    }
    return commandResult(0);
  }
  return { runTmux: vi.fn(runTmux), calls, state };
}

/**
 * @param {{ session?: boolean, resolveCswap?: () => string|null }} [options]
 */
function claudeHarness(options = {}) {
  const tmux = fakeTmux({ session: options.session });
  /** @type {Array<[string, boolean]>} */
  const lock_seen = [];
  const listClaude = vi.fn(async () => {
    lock_seen.push(['list', isSwitchInFlight('claude')]);
    return {
      ok: /** @type {const} */ (true),
      accounts: [
        {
          key: 'one@example.com',
          number: 1,
          email: 'one@example.com',
          active: true
        },
        {
          key: 'two@example.com',
          number: 2,
          email: 'two@example.com',
          active: false
        }
      ],
      active_key: 'one@example.com'
    };
  });
  const invalidateClaude = vi.fn(() => {
    lock_seen.push(['invalidate', isSwitchInFlight('claude')]);
  });
  const log = vi.fn();
  const onLoginDone = vi.fn();
  const { files } = fakeFiles();
  const manager = createAccountLoginManager({
    resolveBin: (/** @type {string} */ name) => `/fake/${name}`,
    resolveCswap: options.resolveCswap || (() => '/Users/me/.local/bin/cswap'),
    spawnLogin: vi.fn(),
    runCommand: vi.fn(async () => commandResult(0)),
    runTmux: tmux.runTmux,
    killGroup: vi.fn(),
    groupAlive: () => false,
    processAlive: () => false,
    files,
    listAccounts: {
      claude: listClaude,
      codex: vi.fn(async () => ({
        ok: /** @type {const} */ (false),
        error: 'x'
      }))
    },
    invalidateUsageCache: { claude: invalidateClaude, codex: vi.fn() },
    onLoginDone,
    randomId: () => 'abcdef12-3456-7890-abcd-ef1234567890',
    owner_pid: 777,
    env: { PATH: '/usr/bin:/bin' },
    log
  });
  return {
    manager,
    tmux,
    listClaude,
    invalidateClaude,
    log,
    lock_seen,
    onLoginDone
  };
}

/**
 * Start a Claude relogin and bring it to `awaiting_user`.
 *
 * @param {ReturnType<typeof claudeHarness>} h
 * @param {Record<string, unknown>} [input]
 * @returns {Promise<string>}
 */
async function startClaudeToUrl(h, input = { mode: 'relogin', number: 2 }) {
  const started = await h.manager.start({ provider: 'claude', ...input });
  if (!started.ok) {
    throw new Error(`start failed: ${started.error}`);
  }
  await drain();
  h.tmux.state.screen = CLAUDE_SCREEN;
  await vi.advanceTimersByTimeAsync(1_000);
  return started.login_id;
}

/**
 * Let the pane exit with `screen` as its whole scrollback, then poll once.
 *
 * @param {ReturnType<typeof claudeHarness>} h
 * @param {string} tail
 */
async function endClaudePane(h, tail) {
  h.tmux.state.screen = `${CLAUDE_SCREEN}\n${CLAUDE_CODE}\n${tail}\n\nPane is dead (status 0, Tue Nov 10 20:15:16 2026)\n`;
  h.tmux.state.dead = true;
  await vi.advanceTimersByTimeAsync(1_000);
  await drain();
}

describe('claude login window', () => {
  test('sets remain-on-exit before cswap login runs', async () => {
    const h = claudeHarness();

    await h.manager.start({ provider: 'claude', mode: 'add' });
    await drain();

    const names = h.tmux.calls.map((args) => args[0]);
    expect(names.slice(0, 5)).toEqual([
      'has-session',
      'new-session',
      'resize-window',
      'set-option',
      'respawn-pane'
    ]);
    expect(h.tmux.calls[1]).toEqual(
      expect.arrayContaining(['-d', '-s', 'bdui-login-777', '/bin/sleep'])
    );
    expect(h.tmux.calls[3]).toEqual([
      'set-option',
      '-w',
      '-t',
      '@1',
      'remain-on-exit',
      'on'
    ]);
  });

  test('names the window in ASCII and opens it detached in the existing session', async () => {
    const h = claudeHarness({ session: true });

    await h.manager.start({ provider: 'claude', mode: 'add' });
    await drain();

    expect(h.tmux.calls[1]).toEqual([
      'new-window',
      '-d',
      '-t',
      '=bdui-login-777:',
      '-n',
      'login-claude-abcdef12',
      '-P',
      '-F',
      '#{window_id} #{pane_id}',
      '/bin/sleep',
      '60'
    ]);
  });

  test('respawns the pane with the absolute cswap login command and a UTF-8 LANG', async () => {
    const h = claudeHarness();

    await h.manager.start({ provider: 'claude', mode: 'relogin', number: 2 });
    await drain();

    expect(h.tmux.calls[4]).toEqual([
      'respawn-pane',
      '-k',
      '-t',
      '%1',
      '/usr/bin/env',
      '-u',
      'CLAUDE_CONFIG_DIR',
      '-u',
      'CLAUDE_SECURESTORAGE_CONFIG_DIR',
      'LANG=en_US.UTF-8',
      'PATH=/usr/bin:/bin',
      '/Users/me/.local/bin/cswap',
      'login',
      '2',
      '--json'
    ]);
  });

  test('mirrors a server cswap profile variable instead of unsetting it', () => {
    const argv = claudeLoginArgv(
      '/bin/cswap',
      { mode: 'add', number: null },
      { CLAUDE_CONFIG_DIR: '/cfg' }
    );

    expect(argv).toEqual([
      '/usr/bin/env',
      '-u',
      'CLAUDE_SECURESTORAGE_CONFIG_DIR',
      'LANG=en_US.UTF-8',
      'CLAUDE_CONFIG_DIR=/cfg',
      '/bin/cswap',
      'login',
      '--new',
      '--json'
    ]);
  });

  test('fails not_found when cswap is not installed', async () => {
    const h = claudeHarness({ resolveCswap: () => null });

    const started = await h.manager.start({ provider: 'claude', mode: 'add' });
    await drain();

    expect(h.manager.status(started.ok ? started.login_id : '')).toMatchObject({
      state: 'failed',
      error: 'not_found'
    });
  });
});

describe('claude login URL and code', () => {
  test('reads the login URL from the joined scrollback and asks for the code', async () => {
    const h = claudeHarness();

    const login_id = await startClaudeToUrl(h);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'awaiting_user',
      url: CLAUDE_URL,
      needs_code: true,
      user_code: null
    });
    expect(h.tmux.calls).toContainEqual([
      'capture-pane',
      '-p',
      '-J',
      '-S',
      '-',
      '-t',
      '%1'
    ]);
  });

  test('rejoins a URL a TUI hard-wrapped over several lines', () => {
    const wrapped = `Sign in:\n${CLAUDE_URL.slice(0, 90)}\n${CLAUDE_URL.slice(90, 180)}\n${CLAUDE_URL.slice(180)}\n\nPaste code here if prompted >`;

    const url = loginUrlOf(wrapped);

    expect(url).toBe(CLAUDE_URL);
  });

  test('fails login_url_missing when no URL shows in ten seconds', async () => {
    const h = claudeHarness();
    const started = await h.manager.start({ provider: 'claude', mode: 'add' });

    await vi.advanceTimersByTimeAsync(10_000);
    await drain();

    expect(h.manager.status(started.ok ? started.login_id : '')).toMatchObject({
      state: 'failed',
      error: 'login_url_missing'
    });
    expect(h.tmux.calls.map((args) => args[0])).toContain('kill-window');
  });

  test('types the code with send-keys -l and then Enter', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);

    const sent = await h.manager.submitCode(login_id, ` ${CLAUDE_CODE}\n`);

    expect(sent).toEqual({ ok: true, state: 'verifying' });
    expect(h.tmux.calls.slice(-2)).toEqual([
      ['send-keys', '-t', '%1', '-l', '--', CLAUDE_CODE],
      ['send-keys', '-t', '%1', 'Enter']
    ]);
  });

  test('accepts the code only once', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);
    await h.manager.submitCode(login_id, CLAUDE_CODE);

    const second = await h.manager.submitCode(login_id, CLAUDE_CODE);

    expect(second).toEqual({ ok: false, error: 'code_already_sent' });
  });

  test('refuses a code before the login waits for one', async () => {
    const h = claudeHarness();
    const started = await h.manager.start({ provider: 'claude', mode: 'add' });
    await drain();

    const sent = await h.manager.submitCode(
      started.ok ? started.login_id : '',
      CLAUDE_CODE
    );

    expect(sent).toEqual({ ok: false, error: 'not_awaiting_code' });
  });

  test('refuses a code holding whitespace inside it', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);

    const sent = await h.manager.submitCode(login_id, 'abc\ndef');

    expect(sent).toEqual({ ok: false, error: 'invalid_code' });
  });

  test('refuses a code for a codex login', async () => {
    const h = codexHarness();
    const { login_id } = await startCodexToCode(h, { mode: 'add' });

    const sent = await h.manager.submitCode(login_id, 'ABCD');

    expect(sent).toEqual({ ok: false, error: 'code_not_supported' });
  });
});

describe('claude login result', () => {
  test('checks pane_dead, then captures the result, then closes the window', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);
    await h.manager.submitCode(login_id, CLAUDE_CODE);
    const before = h.tmux.calls.length;

    await endClaudePane(h, CSWAP_LOGIN_UPDATED);

    const names = h.tmux.calls.slice(before).map((args) => args[0]);
    expect(names.slice(0, 3)).toEqual([
      'list-panes',
      'capture-pane',
      'kill-window'
    ]);
    expect(h.tmux.state.windows.size).toBe(0);
  });

  test('finishes done with the slot the cswap result names', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);
    await h.manager.submitCode(login_id, CLAUDE_CODE);

    await endClaudePane(h, CSWAP_LOGIN_UPDATED);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'done',
      result: {
        outcome: 'updated',
        key: 'two@example.com',
        email: 'two@example.com',
        number: 2
      },
      url: null
    });
    expect(h.onLoginDone).toHaveBeenCalledExactlyOnceWith(
      'claude',
      'two@example.com'
    );
  });

  test.each(['session', 'both'])(
    'completes a Claude relogin with steps %s only after its own-login marker',
    async (steps) => {
      const h = claudeHarness();
      const login_id = await startClaudeToUrl(h, {
        mode: 'relogin',
        number: 2,
        steps
      });
      if (steps === 'both') {
        await h.manager.submitCode(login_id, CLAUDE_CODE);
        await endClaudePane(h, CSWAP_LOGIN_UPDATED);
      }
      const commands = h.tmux.calls.filter(
        (args) => args[0] === 'respawn-pane'
      );
      const first = commands[0].slice(
        commands[0].findIndex((arg) => arg.endsWith('/cswap')) + 1
      );
      expect(first).toEqual(
        steps === 'both' ? ['login', '2', '--json'] : ['session', 'login', '2']
      );
      if (steps === 'both') {
        expect(commands[1].slice(0, 4)).toEqual(commands[0].slice(0, 4));
        expect(commands[1].slice(-3)).toEqual(['session', 'login', '2']);
        expect(h.onLoginDone).not.toHaveBeenCalled();
      }
      const listed = await h.listClaude();
      h.listClaude.mockResolvedValueOnce({
        ...listed,
        accounts: listed.accounts.map((row) => ({
          ...row,
          sessionLoginOwn: row.number === 2
        }))
      });

      await endClaudePane(h, '');

      expect(h.manager.status(login_id)).toMatchObject({
        state: 'done',
        phase: 'session',
        result: { outcome: 'updated', number: 2 }
      });
      expect(h.onLoginDone).toHaveBeenCalledExactlyOnceWith(
        'claude',
        'two@example.com'
      );
    }
  );

  test('keeps the added slot while starting session login in the same window', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h, { mode: 'add' });
    await h.manager.submitCode(login_id, CLAUDE_CODE);

    await endClaudePane(h, CSWAP_LOGIN_ADDED);

    expect(h.manager.status(login_id)?.result).toEqual({
      outcome: 'added',
      key: 'new@example.com',
      email: 'new@example.com',
      number: 5
    });
    expect(h.manager.status(login_id)).toMatchObject({
      phase: 'session',
      state: 'starting',
      needs_code: false
    });
    expect(h.tmux.state.windows.size).toBe(1);
    expect(
      h.tmux.calls.filter((args) => args[0] === 'respawn-pane')[1]
    ).toEqual(expect.arrayContaining(['%1', 'session', 'login', '5']));
  });

  test('drops the claude usage cache and re-reads the list under the switch lock', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);
    await h.manager.submitCode(login_id, CLAUDE_CODE);
    h.lock_seen.length = 0;

    await endClaudePane(h, CSWAP_LOGIN_UPDATED);

    expect(h.lock_seen).toEqual([
      ['invalidate', true],
      ['list', true]
    ]);
    expect(isSwitchInFlight('claude')).toBe(false);
  });

  test('leaves the claude switch lock free while waiting for the code', async () => {
    const h = claudeHarness();

    await startClaudeToUrl(h);

    expect(isSwitchInFlight('claude')).toBe(false);
  });

  test('fails with the cswap error code and message on identity_mismatch', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);
    await h.manager.submitCode(login_id, CLAUDE_CODE);

    await endClaudePane(h, CSWAP_LOGIN_MISMATCH);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'identity_mismatch',
      message:
        'The login is other@example.com [personal], not Account-2 (two@example.com [personal]); nothing was saved.'
    });
    expect(h.invalidateClaude).not.toHaveBeenCalled();
  });

  test('fails login_incomplete on a cancelled cswap login', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);

    await endClaudePane(h, CSWAP_LOGIN_CANCELLED);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'login_incomplete',
      message: 'Cancelled.'
    });
  });

  test('skips the provider probe when Claude relogin fails', async () => {
    const h = claudeHarness();
    await startClaudeToUrl(h);

    await endClaudePane(h, CSWAP_LOGIN_CANCELLED);

    expect(h.onLoginDone).not.toHaveBeenCalled();
  });

  test('skips the provider probe when someone cancels Claude relogin', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);

    await h.manager.cancel(login_id);

    expect(h.onLoginDone).not.toHaveBeenCalled();
  });

  test('fails login_incomplete when the pane left no JSON line', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);

    await endClaudePane(h, 'Traceback (most recent call last):');

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'login_incomplete'
    });
  });

  test('reads the last JSON object line of a capture', () => {
    const parsed = lastJsonObjectOf(
      `{"ok": false}\n${CSWAP_LOGIN_UPDATED}\n\nPane is dead (status 0)\n`
    );

    expect(parsed).toMatchObject({ ok: true, outcome: 'updated', number: 2 });
  });
});

/**
 * Reach the second authentication without granting it an own-login marker.
 *
 * @param {ReturnType<typeof claudeHarness>} h
 */
async function startClaudeSessionToUrl(h) {
  const login_id = await startClaudeToUrl(h, { mode: 'add' });
  await h.manager.submitCode(login_id, CLAUDE_CODE);
  await endClaudePane(h, CSWAP_LOGIN_ADDED);
  h.tmux.state.screen = CLAUDE_SCREEN.replace(
    CLAUDE_URL,
    `${CLAUDE_URL}-second`
  );
  await vi.advanceTimersByTimeAsync(1_000);
  return login_id;
}

describe('claude added account session login', () => {
  test('accepts a second code and verifies exit zero and the fresh own-login marker', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeSessionToUrl(h);
    h.listClaude.mockImplementation(async () => {
      h.lock_seen.push(['list', isSwitchInFlight('claude')]);
      return {
        ok: true,
        accounts: [
          Object.assign(
            {
              key: 'new@example.com',
              email: 'new@example.com',
              number: 5,
              active: false
            },
            { sessionLoginOwn: true }
          )
        ],
        active_key: 'one@example.com'
      };
    });
    h.lock_seen.length = 0;

    const submitted = await h.manager.submitCode(login_id, 'second-code');
    await endClaudePane(h, 'Session login complete');

    expect(submitted).toMatchObject({ ok: true, state: 'verifying' });
    expect(h.manager.status(login_id)).toMatchObject({
      phase: 'session',
      state: 'done',
      result: { outcome: 'added', number: 5 }
    });
    expect(h.lock_seen).toEqual([
      ['invalidate', true],
      ['list', true]
    ]);
    expect(h.tmux.state.windows.size).toBe(0);
  });

  test('shows the second URL with the switch lock free', async () => {
    const h = claudeHarness();

    const login_id = await startClaudeSessionToUrl(h);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'awaiting_user',
      url: `${CLAUDE_URL}-second`,
      needs_code: true
    });
    expect(isSwitchInFlight('claude')).toBe(false);
  });

  test('preserves the added account when the second process fails', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeSessionToUrl(h);
    h.tmux.state.exit_status = 1;

    await endClaudePane(h, 'Authentication failed');

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      result: { outcome: 'added', number: 5 },
      message: '세션 로그인 미완료 — cswap session login 5'
    });
  });

  test('rejects exit zero without the added slot own-login marker', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeSessionToUrl(h);
    h.listClaude.mockResolvedValue({
      ok: true,
      accounts: [
        Object.assign(
          {
            key: 'new@example.com',
            email: 'new@example.com',
            number: 5,
            active: false
          },
          { sessionLoginOwn: false }
        )
      ],
      active_key: 'one@example.com'
    });

    await endClaudePane(h, 'Session login complete');

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      result: { outcome: 'added', number: 5 },
      message: '세션 로그인 미완료 — cswap session login 5'
    });
  });

  test('preserves the added account when session login is cancelled', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeSessionToUrl(h);

    const cancelled = await h.manager.cancel(login_id);

    expect(cancelled).toMatchObject({
      state: 'cancelled',
      phase: 'session',
      result: { outcome: 'added', number: 5 },
      message: '세션 로그인 미완료 — cswap session login 5'
    });
    expect(h.tmux.state.windows.size).toBe(0);
  });

  test('preserves the added account when session login expires', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeSessionToUrl(h);

    await vi.advanceTimersByTimeAsync(15 * 60_000);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'expired',
      result: { outcome: 'added', number: 5 },
      message: '세션 로그인 미완료 — cswap session login 5'
    });
  });
});

describe('claude stop procedure', () => {
  test('cancels by closing the window', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);

    const cancelled = await h.manager.cancel(login_id);

    expect(cancelled).toEqual({ ok: true, state: 'cancelled', error: null });
    expect(h.tmux.calls).toContainEqual(['kill-window', '-t', '@1']);
  });

  test('cancels a login that already received its code', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);
    await h.manager.submitCode(login_id, CLAUDE_CODE);

    const cancelled = await h.manager.cancel(login_id);

    expect(cancelled).toMatchObject({ ok: true, state: 'cancelled' });
  });

  test('reports cleanup_incomplete when the window outlives five seconds', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);
    h.tmux.state.stubborn = true;

    const pending = h.manager.cancel(login_id);
    await vi.advanceTimersByTimeAsync(5_500);
    const cancelled = await pending;

    expect(cancelled).toEqual({
      ok: true,
      state: 'failed',
      error: 'cleanup_incomplete'
    });
  });

  test('expires a claude login after fifteen minutes', async () => {
    const h = claudeHarness();
    const login_id = await startClaudeToUrl(h);

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await drain();

    expect(h.manager.status(login_id)?.state).toBe('expired');
    expect(h.tmux.state.windows.size).toBe(0);
  });
});

/**
 * Leftovers of three owners: 111 is a dead server, 222 a live one, 777 this
 * process; plus records and names whose owner cannot be read.
 *
 * @param {{ sessions?: CommandResult, checkpoint_owner?: string }} [options]
 */
function sweepHarness(options = {}) {
  const { files, state } = fakeFiles();
  state.pid_records.set('dead-codex', { owner: 111, pid: 501 });
  state.pid_records.set('live-owner', { owner: 222, pid: 502 });
  state.pid_records.set('dead-recycled', { owner: 111, pid: 503 });
  state.pid_records.set('own', { owner: 777, pid: 504 });
  state.pid_records.set('unreadable', { owner: null, pid: 505 });
  state.homes.add('/state/account-login/codex-tmp/home-111-a');
  state.homes.add('/state/account-login/codex-tmp/home-222-b');
  state.homes.add('/state/account-login/codex-tmp/home-777-c');
  state.homes.add('/state/account-login/codex-tmp/home-garbage');
  const alive = new Set([222, 501, 502, 503, 504, 505]);
  // Process groups by pgid, apart from the leader so a group can outlive it.
  const groups = new Set([501, 502, 503, 504, 505]);
  const killGroup = vi.fn(
    /** @type {(pid: number, signal: NodeJS.Signals) => void} */ (
      (pid) => {
        alive.delete(pid);
        groups.delete(pid);
      }
    )
  );
  // `ps -o command= -p <pid>`: a gone pid exits 1 with no line.
  const runCommand = vi.fn(
    async (/** @type {string} */ _bin, /** @type {string[]} */ args) =>
      alive.has(Number(args[3]))
        ? commandResult(
            0,
            args[3] === '503'
              ? '/usr/bin/vim notes.txt\n'
              : '/Users/me/.local/share/codex/bin/codex login --device-auth\n'
          )
        : commandResult(1)
  );
  const runTmux = vi.fn(async (/** @type {string[]} */ args) =>
    args[0] === 'list-sessions'
      ? options.sessions ||
        commandResult(
          0,
          'work\nbdui-login-111\nbdui-login-222\nbdui-login-777\nbdui-login\nbdui-login-x\n'
        )
      : commandResult(0)
  );
  const checkpoint = options.checkpoint_owner
    ? {
        owner: options.checkpoint_owner,
        slot: 'main',
        account: 'main@gmail.test',
        created_at: '2026-12-05T00:00:00Z'
      }
    : null;
  const agy = {
    begin: vi.fn(beginAgyCredentialChange),
    end: vi.fn(endAgyCredentialChange),
    busy: vi.fn(async () => false),
    settle: vi.fn(async () => {}),
    capabilities: vi.fn(async () => ({
      save: false,
      switch: false,
      remove: false,
      restore: false
    })),
    slots: vi.fn(async () => null),
    list: vi.fn(async () =>
      parseAgyAuthList(JSON.stringify({ ok: true, slots: [], checkpoint }))
    ),
    restore: vi.fn(async () =>
      commandResult(
        0,
        '{"ok":true,"restored":{"slot":"main","account":"main@gmail.test"}}'
      )
    ),
    invalidate: vi.fn(),
    reread: vi.fn(async () => {})
  };
  const sleep = vi.fn(async () => {});
  const log = vi.fn();
  const manager = createAccountLoginManager({
    files,
    runCommand,
    killGroup,
    groupAlive: (pgid) => groups.has(pgid),
    processAlive: (pid) => alive.has(pid),
    runTmux,
    agy,
    sleep,
    log,
    owner_pid: 777
  });
  return {
    manager,
    state,
    files,
    alive,
    groups,
    killGroup,
    runCommand,
    runTmux,
    agy,
    sleep,
    log
  };
}

/**
 * @param {ReturnType<typeof sweepHarness>} h
 */
function killedSessions(h) {
  return h.runTmux.mock.calls
    .map(([args]) => args)
    .filter((args) => args[0] === 'kill-session');
}

describe('startup cleanup', () => {
  afterEach(() => {
    endAgyCredentialChange();
  });

  test('closes the login tmux sessions of dead owners and the legacy name only', async () => {
    const h = sweepHarness();

    await h.manager.cleanupStale();

    expect(killedSessions(h)).toEqual([
      ['kill-session', '-t', '=bdui-login-111'],
      ['kill-session', '-t', '=bdui-login']
    ]);
  });

  test('closes nothing when no tmux server runs', async () => {
    const h = sweepHarness({
      sessions: commandResult(
        1,
        '',
        'no server running on /tmp/tmux-501/default'
      )
    });

    await h.manager.cleanupStale();

    expect(killedSessions(h)).toEqual([]);
  });

  test("stops a dead owner's recorded codex login group", async () => {
    const h = sweepHarness();

    const summary = await h.manager.cleanupStale();

    expect(h.killGroup.mock.calls).toEqual([[501, 'SIGTERM']]);
    expect(summary.stopped_groups).toBe(1);
  });

  test('SIGKILLs a leftover group whose leader alone exits on SIGTERM', async () => {
    const h = sweepHarness();
    h.killGroup.mockImplementation((pid, signal) => {
      h.alive.delete(pid);
      if (signal === 'SIGKILL') {
        h.groups.delete(pid);
      }
    });

    const pending = h.manager.cleanupStale();
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(h.killGroup.mock.calls).toEqual([
      [501, 'SIGTERM'],
      [501, 'SIGKILL']
    ]);
    expect(h.state.pid_records.has('dead-codex')).toBe(false);
  });

  test('keeps the record of a leftover group that outlives SIGKILL', async () => {
    const h = sweepHarness();
    h.killGroup.mockImplementation(() => {});

    const pending = h.manager.cleanupStale();
    await vi.advanceTimersByTimeAsync(6_500);
    const summary = await pending;

    expect(h.state.pid_records.has('dead-codex')).toBe(true);
    expect(summary.stopped_groups).toBe(0);
  });

  test('keeps the record of a group whose leader is gone without signalling it', async () => {
    const h = sweepHarness();
    h.alive.delete(501);

    await h.manager.cleanupStale();

    expect(h.killGroup).not.toHaveBeenCalled();
    expect(h.state.pid_records.has('dead-codex')).toBe(true);
  });

  test("checks the command line only of dead owners' records", async () => {
    const h = sweepHarness();

    await h.manager.cleanupStale();

    expect(h.runCommand.mock.calls.map(([, args]) => args[3])).toEqual([
      '501',
      '503'
    ]);
  });

  test('keeps the records of a live owner, this process and an unreadable owner', async () => {
    const h = sweepHarness();

    const summary = await h.manager.cleanupStale();

    expect([...h.state.pid_records.keys()]).toEqual([
      'live-owner',
      'own',
      'unreadable'
    ]);
    expect(summary.removed_records).toBe(2);
  });

  test('removes only the temp homes of dead owners', async () => {
    const h = sweepHarness();

    const summary = await h.manager.cleanupStale();

    expect(h.state.removed_homes).toEqual([
      '/state/account-login/codex-tmp/home-111-a'
    ]);
    expect(summary.removed_homes).toBe(1);
  });

  test('restores the checkpoint of a dead server with its full owner marker', async () => {
    const h = sweepHarness({ checkpoint_owner: 'bdui:111:login-1' });

    const summary = await h.manager.cleanupStale();

    expect(h.agy.restore.mock.calls).toEqual([['bdui:111:login-1']]);
    expect(summary.restored_agy).toBe(1);
  });

  test.each([
    ['a live server', 'bdui:222:login-1'],
    ['this process', 'bdui:777:login-1'],
    ['another tool', 'manual:111:login-1'],
    ['a non-decimal pid', 'bdui:0x6f:login-1'],
    ['no record', undefined]
  ])('skips agy restore for %s', async (_label, checkpoint_owner) => {
    const h = sweepHarness({ checkpoint_owner });

    await h.manager.cleanupStale();

    expect(h.agy.list).toHaveBeenCalledOnce();
    expect(h.agy.restore).not.toHaveBeenCalled();
    expect(h.agy.invalidate).not.toHaveBeenCalled();
  });

  test('holds the agy flag before the first tmux await', async () => {
    const h = sweepHarness();
    let active_at_list = false;
    h.runTmux.mockImplementationOnce(async () => {
      active_at_list = agyCredentialChangeActive();
      return commandResult(1);
    });

    const pending = h.manager.cleanupStale();
    const active_at_return = agyCredentialChangeActive();
    await pending;

    expect([
      active_at_list,
      active_at_return,
      agyCredentialChangeActive()
    ]).toEqual([true, true, false]);
  });

  test('leaves a credential change held by another caller alone', async () => {
    const h = sweepHarness({ checkpoint_owner: 'bdui:111:login-1' });
    beginAgyCredentialChange();

    await h.manager.cleanupStale();

    expect(h.agy.begin).toHaveReturnedWith(false);
    expect(h.agy.settle).not.toHaveBeenCalled();
    expect(h.agy.list).not.toHaveBeenCalled();
    expect(h.agy.restore).not.toHaveBeenCalled();
    expect(h.agy.end).not.toHaveBeenCalled();
    expect(agyCredentialChangeActive()).toBe(true);
  });

  test('closes stale tmux sessions and waits for agy reads before restoring', async () => {
    const h = sweepHarness({ checkpoint_owner: 'bdui:111:login-1' });
    let release = () => {};
    const settled = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    h.agy.settle.mockImplementationOnce(async () => {
      await settled;
    });

    const pending = h.manager.cleanupStale();
    await drain();
    const sessions_before_settled = killedSessions(h);
    const settle_before_release = h.agy.settle.mock.calls.length;
    const list_before_release = h.agy.list.mock.calls.length;
    release();
    await pending;

    expect(sessions_before_settled).toContainEqual([
      'kill-session',
      '-t',
      '=bdui-login-111'
    ]);
    expect(settle_before_release).toBe(1);
    expect(list_before_release).toBe(0);
    expect(h.agy.list).toHaveBeenCalledBefore(h.agy.restore);
  });

  test('releases the agy flag before invalidating caches after a restore', async () => {
    const h = sweepHarness({ checkpoint_owner: 'bdui:111:login-1' });
    /** @type {boolean[]} */
    const active_at_invalidate = [];
    h.agy.invalidate.mockImplementation(() => {
      active_at_invalidate.push(agyCredentialChangeActive());
    });

    await h.manager.cleanupStale();

    expect(h.agy.restore).toHaveBeenCalledBefore(h.agy.end);
    expect(h.agy.end).toHaveBeenCalledBefore(h.agy.invalidate);
    expect(active_at_invalidate).toEqual([false]);
  });

  test('leaves recovery pending after exhausting busy retries', async () => {
    const h = sweepHarness({ checkpoint_owner: 'bdui:111:login-1' });
    h.agy.restore.mockResolvedValue(
      commandResult(75, '{"ok":false,"error":"busy"}')
    );

    const summary = await h.manager.cleanupStale();

    expect(h.agy.restore).toHaveBeenCalledTimes(LOCK_RETRY_LIMIT + 1);
    expect(h.sleep.mock.calls).toEqual(
      Array.from({ length: LOCK_RETRY_LIMIT }, () => [LOCK_RETRY_MS])
    );
    expect(summary.restored_agy).toBe(0);
    expect(h.agy.end).toHaveBeenCalledOnce();
    expect(h.agy.invalidate).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledOnce();
  });

  test('continues stale file cleanup when agy restore throws', async () => {
    const h = sweepHarness({ checkpoint_owner: 'bdui:111:login-1' });
    h.agy.restore.mockRejectedValue(new Error('fake restore failure'));

    const summary = await h.manager.cleanupStale();

    expect(h.agy.restore).toHaveBeenCalledOnce();
    expect(summary).toMatchObject({
      removed_records: 2,
      removed_homes: 1,
      restored_agy: 0
    });
    expect(h.agy.end).toHaveBeenCalledOnce();
    expect(h.agy.invalidate).not.toHaveBeenCalled();
  });

  test('keeps the caches when the checkpoint has already been restored', async () => {
    const h = sweepHarness({ checkpoint_owner: 'bdui:111:login-1' });
    h.agy.restore.mockResolvedValue(
      commandResult(0, '{"ok":true,"restored":null}')
    );

    const summary = await h.manager.cleanupStale();

    expect(h.agy.restore).toHaveBeenCalledOnce();
    expect(summary.restored_agy).toBe(0);
    expect(h.agy.invalidate).not.toHaveBeenCalled();
  });

  test('skips recovery quietly when the agy list cannot be read', async () => {
    const h = sweepHarness();
    h.agy.list.mockRejectedValue(new Error('fake list failure'));

    const summary = await h.manager.cleanupStale();

    expect(h.agy.list).toHaveBeenCalledOnce();
    expect(h.agy.restore).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
    expect(summary.restored_agy).toBe(0);
  });

  test('makes a start wait for the sweep', async () => {
    const h = codexHarness();
    /** @type {(value: Array<{ home: string, owner: number|null }>) => void} */
    let release = () => {};
    vi.mocked(h.files.listTempHomes).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    void h.manager.cleanupStale();

    const pending = h.manager.start({ provider: 'codex', mode: 'add' });
    await drain();
    const spawned_before = h.spawnLogin.mock.calls.length;
    release([]);
    await pending;
    await drain();

    expect(spawned_before).toBe(0);
    expect(h.spawnLogin).toHaveBeenCalledOnce();
  });
});

/**
 * @returns {any}
 */
function fakeResponse() {
  const res = {
    statusCode: 0,
    /** @type {unknown} */
    body: undefined,
    /** @type {Record<string, string>} */
    headers: {},
    /**
     * @param {string} name
     * @param {string} value
     */
    set(name, value) {
      res.headers[name] = value;
      return res;
    },
    /**
     * @param {number} code
     */
    status(code) {
      res.statusCode = code;
      return res;
    },
    /**
     * @param {unknown} payload
     */
    json(payload) {
      res.body = payload;
      return res;
    }
  };
  return res;
}

describe('login routes', () => {
  test('answers 200 with the login id on start', async () => {
    const h = codexHarness();
    const handlers = createAccountLoginHandlers(() => h.manager);
    const res = fakeResponse();

    await handlers.start(
      /** @type {any} */ ({ body: { provider: 'codex', mode: 'add' } }),
      res,
      () => {}
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true, login_id: 'login-1' });
  });

  test('answers 409 login_in_flight with the running id', async () => {
    const h = codexHarness();
    const handlers = createAccountLoginHandlers(() => h.manager);
    const body = { provider: 'codex', mode: 'add' };
    await handlers.start(
      /** @type {any} */ ({ body }),
      fakeResponse(),
      () => {}
    );
    const res = fakeResponse();

    await handlers.start(/** @type {any} */ ({ body }), res, () => {});

    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({
      ok: false,
      error: 'login_in_flight',
      login_id: 'login-1'
    });
  });

  test.each([
    [{ provider: 'gemini', mode: 'add' }, 'invalid_provider'],
    [{ provider: 'codex', mode: 'switch' }, 'invalid_mode'],
    [{ provider: 'codex', mode: 'relogin' }, 'invalid_number']
  ])('answers 400 for %o', async (body, error) => {
    const h = codexHarness();
    const handlers = createAccountLoginHandlers(() => h.manager);
    const res = fakeResponse();

    await handlers.start(/** @type {any} */ ({ body }), res, () => {});

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ ok: false, error });
  });

  test('answers the status snapshot of a running login', async () => {
    const h = codexHarness();
    const handlers = createAccountLoginHandlers(() => h.manager);
    const { login_id } = await startCodexToCode(h, { mode: 'add' });
    const res = fakeResponse();

    handlers.status(
      /** @type {any} */ ({ params: { id: login_id } }),
      res,
      () => {}
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      login_id,
      provider: 'codex',
      mode: 'add',
      phase: 'account',
      number: null,
      state: 'awaiting_user',
      url: DEVICE_URL,
      user_code: DEVICE_CODE,
      needs_code: false,
      result: null,
      error: null,
      message: null,
      logged_in_email: null
    });
    expect(res.headers['Cache-Control']).toBe('no-store');
  });

  test('answers 404 for an unknown login id', async () => {
    const h = codexHarness();
    const handlers = createAccountLoginHandlers(() => h.manager);
    const res = fakeResponse();

    handlers.status(
      /** @type {any} */ ({ params: { id: 'nope' } }),
      res,
      () => {}
    );

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ ok: false, error: 'login_not_found' });
  });

  test('answers 409 code_already_sent to a second code', async () => {
    const h = claudeHarness();
    const handlers = createAccountLoginHandlers(() => h.manager);
    const login_id = await startClaudeToUrl(h);
    const request = /** @type {any} */ ({
      params: { id: login_id },
      body: { code: CLAUDE_CODE }
    });
    await handlers.code(request, fakeResponse(), () => {});
    const res = fakeResponse();

    await handlers.code(request, res, () => {});

    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'code_already_sent' });
  });

  test('answers 200 with the end state on cancel', async () => {
    const h = claudeHarness();
    const handlers = createAccountLoginHandlers(() => h.manager);
    const login_id = await startClaudeToUrl(h);
    const res = fakeResponse();

    await handlers.cancel(
      /** @type {any} */ ({ params: { id: login_id }, body: {} }),
      res,
      () => {}
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true, state: 'cancelled', error: null });
  });
});

describe('login files', () => {
  /** @type {string} */
  let root;

  beforeEach(() => {
    vi.useRealTimers();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-login-files-'));
  });

  afterEach(() => {
    removeTempDir(root);
  });

  test('creates a 0700 temp home that stores the login in auth.json', async () => {
    const files = createLoginFiles({ state_dir: path.join(root, 'login') });

    const home = await files.createTempHome(4242);

    expect(path.dirname(home)).toBe(path.join(root, 'login', 'codex-tmp'));
    expect(path.basename(home)).toMatch(/^home-4242-/);
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\n'
    );
  });

  test('replaces auth.json through a 0600 temp file renamed in the same folder', async () => {
    const codex_home = path.join(root, 'codex');
    fs.mkdirSync(codex_home);
    fs.writeFileSync(path.join(codex_home, 'auth.json'), 'old');
    /** @type {string[][]} */
    const steps = [];
    const spied = {
      ...fs.promises,
      /** @type {typeof fs.promises.writeFile} */
      writeFile: (file, data, options) => {
        steps.push(['write', String(file)]);
        return fs.promises.writeFile(file, data, options);
      },
      /** @type {typeof fs.promises.rename} */
      rename: (from, to) => {
        steps.push(['rename', String(from), String(to)]);
        return fs.promises.rename(from, to);
      }
    };
    const files = createLoginFiles({
      state_dir: path.join(root, 'login'),
      codex_home,
      fs: spied
    });

    await files.replaceActiveAuth(Buffer.from('fresh'));

    const temp = steps[0][1];
    expect(path.dirname(temp)).toBe(codex_home);
    expect(steps).toEqual([
      ['write', temp],
      ['rename', temp, path.join(codex_home, 'auth.json')]
    ]);
    expect(fs.readFileSync(path.join(codex_home, 'auth.json'), 'utf8')).toBe(
      'fresh'
    );
    expect(fs.statSync(path.join(codex_home, 'auth.json')).mode & 0o777).toBe(
      0o600
    );
    expect(fs.readdirSync(codex_home)).toEqual(['auth.json']);
  });

  test('lists temp homes with the owner pid their names carry', async () => {
    const state_dir = path.join(root, 'account-login');
    const files = createLoginFiles({ state_dir });
    const home = await files.createTempHome(4242);
    fs.mkdirSync(path.join(state_dir, 'codex-tmp', 'stray'));

    const listed = await files.listTempHomes();

    expect(listed).toEqual(
      expect.arrayContaining([
        { home, owner: 4242 },
        { home: path.join(state_dir, 'codex-tmp', 'stray'), owner: null }
      ])
    );
    expect(listed).toHaveLength(2);
  });

  test('refuses to remove a folder outside the temp-home folder', async () => {
    const files = createLoginFiles({ state_dir: path.join(root, 'login') });

    await expect(files.removeTempHome(root)).rejects.toThrow(
      'not a login temp home'
    );
  });

  test('round-trips pid records', async () => {
    const files = createLoginFiles({ state_dir: path.join(root, 'login') });
    await files.writePidRecord('login-a', 4242, 4321);

    const records = await files.readPidRecords();
    await files.removePidRecord('login-a');

    expect(records).toEqual([{ login_id: 'login-a', owner: 4242, pid: 4321 }]);
    expect(await files.readPidRecords()).toEqual([]);
  });
});

const AGY_URL =
  'https://accounts.google.test/o/oauth2/auth?client_id=fake&state=s1';
const AGY_CODE = '4/0AgyCODE-xyz_789';
// The agy screens rebuilt on the line structure of the launcher's login,
// trust and signed-in screens; the account and the link are invented.
const AGY_LOGIN_SCREEN = [
  'Antigravity CLI',
  'You are currently not signed in.',
  'Open this URL in your browser to sign in:',
  AGY_URL,
  'Enter the authorization code: '
].join('\n');
const AGY_TRUST_SCREEN = [
  'Accessing workspace:',
  '/Users/me/agy-login',
  'Do you trust the contents of this project?',
  '> Yes, I trust this folder',
  '  No, exit',
  '↑/↓ Navigate · enter Confirm'
].join('\n');
// The login method menu agy 1.5.14 shows before its sign-in link.
const AGY_METHOD_MENU_LINES = [
  'Select login method:',
  '> 1. Google OAuth',
  '  2. Use a Google Cloud project',
  '↑/↓ Navigate · enter Select'
];
const AGY_METHOD_SCREEN = [
  'Welcome to the Antigravity CLI. You are currently not signed in.',
  ...AGY_METHOD_MENU_LINES
].join('\n');
const AGY_METHOD_SECOND_SCREEN = [
  'Welcome to the Antigravity CLI. You are currently not signed in.',
  'Select login method:',
  '  1. Google OAuth',
  '> 2. Use a Google Cloud project',
  '↑/↓ Navigate · enter Select'
].join('\n');
const AGY_HEADER_SCREEN = [
  '     ▀▀▀▀▀▀       new@gmail.test (Google AI Pro)',
  '',
  '> '
].join('\n');
// The idle screen of an agy that is already signed in, on the header shape
// of the dotfiles fixture `agy-1.5.14-idle-fresh-auto.ansi`.
const AGY_SIGNED_IN_SCREEN = [
  '                    Antigravity CLI 1.5.14',
  '     ▀▀▀▀▀▀       agyuser@gmail.test (Google AI Pro)',
  '                  Gemini 4 Neon (High)',
  '',
  '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'
].join('\n');
const AGY_LOGOUT_KEYS = ['send-keys', '-t', '%1', '-l', '--', '/logout'];

/**
 * @param {{ busy?: boolean, held?: boolean, isolated?: boolean, capabilities?: { save: boolean, switch: boolean, remove: boolean }, slots?: Array<{ name: string, account: string|null }>|null }} [options]
 */
function agyHarness(options = {}) {
  const tmux = fakeTmux();
  /** @type {string[]} */
  const order = [];
  let active = options.held === true;
  const agy = {
    isolation: async () => options.isolated === true,
    begin: vi.fn(() => {
      if (active) {
        return false;
      }
      active = true;
      return true;
    }),
    end: vi.fn(() => {
      active = false;
      order.push('end');
    }),
    busy: vi.fn(async () => options.busy === true),
    settle: vi.fn(async () => {}),
    capabilities: vi.fn(async () => ({
      restore: false,
      ...(options.capabilities || { save: true, switch: true, remove: true })
    })),
    slots: vi.fn(async () =>
      options.slots === undefined ? [] : options.slots
    ),
    list: vi.fn(
      /** @type {() => Promise<import('./agy-usage.js').AgyAuthListWithCheckpoint>} */ (
        async () => ({
          ok: true,
          active: 'main',
          slots: [
            {
              name: 'main',
              account: 'agyuser@gmail.test',
              active: true,
              saved_at: null,
              usage: null,
              usage_at: null
            }
          ],
          checkpoint: null,
          capabilities: {
            save: true,
            switch: true,
            remove: true,
            restore: false
          }
        })
      )
    ),
    restore: vi.fn(async () => commandResult(127)),
    invalidate: vi.fn(() => {
      order.push('invalidate');
    }),
    reread: vi.fn(async () => {
      order.push('reread');
    })
  };
  const runCommand = vi.fn(
    async (/** @type {string} */ bin, /** @type {string[]} */ args) => {
      order.push(`run ${args[0]}`);
      return commandResult(0, `{"ok": true, "slot": "${args[1]}"}\n`);
    }
  );
  const runTmux = vi.fn(async (/** @type {string[]} */ args) => {
    if (args[0] === 'kill-window') {
      order.push('kill');
    }
    return tmux.runTmux(args);
  });
  const log = vi.fn();
  const { files } = fakeFiles();
  const manager = createAccountLoginManager({
    resolveBin: (/** @type {string} */ name) => `/fake/${name}`,
    resolveCswap: () => '/fake/cswap',
    spawnLogin: vi.fn(),
    runCommand,
    runTmux,
    killGroup: vi.fn(),
    groupAlive: () => false,
    processAlive: () => false,
    files,
    agy,
    randomId: () => 'abcdef12-3456-7890-abcd-ef1234567890',
    owner_pid: 777,
    env: { PATH: '/usr/bin:/bin' },
    log
  });
  return {
    manager,
    tmux,
    agy,
    runCommand,
    log,
    order,
    isActive: () => active
  };
}

/**
 * Start an agy login and bring it to `awaiting_user`.
 *
 * @param {ReturnType<typeof agyHarness>} h
 * @param {Record<string, unknown>} [input]
 * @returns {Promise<string>}
 */
async function startAgyToUrl(h, input = { mode: 'add' }) {
  const started = await h.manager.start({ provider: 'agy', ...input });
  if (!started.ok) {
    throw new Error(`start failed: ${started.error}`);
  }
  await drain();
  h.tmux.state.screen = AGY_LOGIN_SCREEN;
  await vi.advanceTimersByTimeAsync(1_000);
  return started.login_id;
}

/**
 * Send the code, let the header line show, and poll until the login ends.
 *
 * @param {ReturnType<typeof agyHarness>} h
 * @param {string} login_id
 * @param {string} [screen]
 */
async function completeAgyLogin(h, login_id, screen = AGY_HEADER_SCREEN) {
  await h.manager.submitCode(login_id, AGY_CODE);
  h.tmux.state.screen = screen;
  await vi.advanceTimersByTimeAsync(1_000);
  await drain();
}

function inactiveAgyHarness() {
  const h = agyHarness();
  const owner = 'bdui:777:abcdef12-3456-7890-abcd-ef1234567890';
  const active = { slot: 'main', account: 'main@gmail.test' };
  const checkpoint = { ...active, owner, created_at: '2026-12-05T00:00:00Z' };
  h.agy.list.mockResolvedValue({
    ok: true,
    active: 'main',
    checkpoint: null,
    capabilities: { save: true, switch: true, remove: true, restore: true },
    slots: [
      {
        name: 'main',
        account: active.account,
        active: true,
        saved_at: null,
        usage: null,
        usage_at: null
      },
      {
        name: 'standby',
        account: 'new@gmail.test',
        active: false,
        saved_at: null,
        usage: null,
        usage_at: null
      }
    ]
  });
  h.runCommand.mockImplementation(async (_bin, args) => {
    h.order.push(`run ${args[0]}`);
    if (args[0] === 'checkpoint') {
      return commandResult(0, JSON.stringify({ ok: true, checkpoint }));
    }
    return commandResult(0, JSON.stringify({ ok: true, slot: args[1] }));
  });
  h.agy.restore.mockImplementation(async () => {
    h.order.push('restore');
    return commandResult(0, JSON.stringify({ ok: true, restored: active }));
  });
  return { ...h, owner, input: { mode: 'relogin', number: 2 } };
}

describe('agy inactive account relogin', () => {
  test('saves the selected slot and restores the active account before reporting success', async () => {
    const h = inactiveAgyHarness();
    const login_id = await startAgyToUrl(h, h.input);

    await completeAgyLogin(h, login_id);

    expect(h.runCommand.mock.calls.map(([, args]) => args)).toEqual([
      ['checkpoint', '--owner', h.owner, '--json'],
      ['save', 'standby', '--account', 'new@gmail.test', '--json']
    ]);
    expect(h.agy.restore).toHaveBeenCalledExactlyOnceWith(h.owner);
    expect(h.order).toEqual([
      'run checkpoint',
      'kill',
      'run save',
      'restore',
      'end',
      'invalidate',
      'reread'
    ]);
    expect(h.manager.status(login_id)).toMatchObject({ state: 'done' });
  });

  test('refuses to open the window when the active account has no saved slot', async () => {
    const h = inactiveAgyHarness();
    h.runCommand.mockResolvedValueOnce(
      commandResult(1, '{"ok":false,"error":"active_unsaved"}')
    );

    const started = await h.manager.start({ provider: 'agy', ...h.input });

    expect(started).toMatchObject({ ok: false, error: 'active_unsaved' });
    expect(h.tmux.calls).toEqual([]);
    expect(h.isActive()).toBe(false);
  });

  test('restores the original credentials after a different account signs in', async () => {
    const h = inactiveAgyHarness();
    const login_id = await startAgyToUrl(h, h.input);

    await completeAgyLogin(
      h,
      login_id,
      AGY_HEADER_SCREEN.replace('new@gmail.test', 'other@gmail.test')
    );

    expect(h.runCommand.mock.calls.map(([, args]) => args[0])).toEqual([
      'checkpoint'
    ]);
    expect(h.agy.restore).toHaveBeenCalledExactlyOnceWith(h.owner);
    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'identity_mismatch'
    });
  });

  test.each(['cancelled', 'expired', 'failed'])(
    'restores the original credentials when the login ends as %s',
    async (state) => {
      const h = inactiveAgyHarness();
      const login_id = await startAgyToUrl(h, h.input);

      if (state === 'cancelled') {
        await h.manager.cancel(login_id);
      } else if (state === 'expired') {
        await vi.advanceTimersByTimeAsync(LOGIN_TIMEOUT_MS);
      } else {
        h.tmux.state.dead = true;
        await vi.advanceTimersByTimeAsync(POLL_MS);
      }

      expect(h.agy.restore).toHaveBeenCalledExactlyOnceWith(h.owner);
      expect(h.manager.status(login_id)).toMatchObject({ state });
    }
  );

  test('reports the recovery command when restore fails', async () => {
    const h = inactiveAgyHarness();
    const login_id = await startAgyToUrl(h, h.input);
    h.agy.restore.mockResolvedValueOnce(
      commandResult(
        1,
        '{"ok":false,"error":"checkpoint_restore_failed","stage":"swap"}'
      )
    );

    await completeAgyLogin(h, login_id);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'restore_failed',
      message: expect.stringContaining(`agy-auth restore --owner ${h.owner}`)
    });
    expect(h.isActive()).toBe(false);
  });
});

describe('agy login window', () => {
  /** @type {import('./agy-usage.js').AgyAuthListWithCheckpoint} */
  const empty_list = {
    ok: true,
    active: null,
    slots: [],
    checkpoint: null,
    capabilities: { save: true, switch: true, remove: true, restore: false }
  };

  test('opens the stored active slot through its isolated login', async () => {
    const h = agyHarness({ isolated: true });
    const listed = await h.agy.list();
    if (!listed.ok) {
      throw new Error('Expected the harness to return a slot');
    }
    h.agy.list.mockResolvedValue({
      ...listed,
      active: 'active',
      slots: [{ ...listed.slots[0], name: 'active' }]
    });

    await h.manager.start({
      provider: 'agy',
      mode: 'relogin',
      number: 1,
      key: 'active',
      active: true
    });
    await drain();

    expect(h.agy.begin).not.toHaveBeenCalled();
    expect(
      h.tmux.calls.find((args) => args[0] === 'respawn-pane')?.slice(-6)
    ).toEqual([
      '/fake/agy-auth',
      'login',
      'active',
      '--account',
      'agyuser@gmail.test',
      '--json'
    ]);
  });

  test('reserves a machine login for the synthetic active row under isolation', async () => {
    const h = agyHarness({ isolated: true });
    h.agy.list.mockResolvedValue(empty_list);

    const started = await h.manager.start({
      provider: 'agy',
      mode: 'relogin',
      number: 1,
      key: 'active',
      active: true
    });

    expect(started.ok).toBe(true);
    expect(h.agy.begin).toHaveBeenCalledOnce();
  });

  test('refuses an active row under isolation when the slot list is unavailable', async () => {
    const h = agyHarness({ isolated: true });
    h.agy.list.mockRejectedValue(new Error('list unavailable'));

    const started = await h.manager.start({
      provider: 'agy',
      mode: 'relogin',
      number: 1,
      key: 'active',
      active: true
    });

    expect(started).toEqual({ ok: false, error: 'account_list_unavailable' });
    expect(h.agy.begin).not.toHaveBeenCalled();
    expect(h.tmux.calls).toEqual([]);
  });

  test('refuses the synthetic active row under isolation when the key is omitted', async () => {
    const h = agyHarness({ isolated: true });
    h.agy.list.mockResolvedValue(empty_list);

    const started = await h.manager.start({
      provider: 'agy',
      mode: 'relogin',
      number: 1,
      active: true
    });

    expect(started).toEqual({ ok: false, error: 'account_not_found' });
    expect(h.agy.begin).not.toHaveBeenCalled();
  });

  test('releases the machine reservation if rereading the synthetic row fails', async () => {
    const h = agyHarness({ isolated: true });
    h.agy.list
      .mockResolvedValueOnce(empty_list)
      .mockResolvedValue({ ok: false });

    const started = await h.manager.start({
      provider: 'agy',
      mode: 'relogin',
      number: 1,
      key: 'active',
      active: true
    });

    expect(started).toEqual({ ok: false, error: 'account_list_unavailable' });
    expect(h.agy.begin).toHaveBeenCalledOnce();
    expect(h.agy.end).toHaveBeenCalledOnce();
    expect(h.tmux.calls).toEqual([]);
  });

  test('releases the machine reservation if a slot replaces the synthetic row', async () => {
    const h = agyHarness({ isolated: true });
    const listed = await h.agy.list();
    if (!listed.ok) {
      throw new Error('Expected the harness to return a slot');
    }
    h.agy.list.mockResolvedValueOnce(empty_list).mockResolvedValue({
      ...listed,
      active: 'active',
      slots: [{ ...listed.slots[0], name: 'active' }]
    });

    const started = await h.manager.start({
      provider: 'agy',
      mode: 'relogin',
      number: 1,
      key: 'active',
      active: true
    });

    expect(started).toEqual({ ok: false, error: 'account_not_found' });
    expect(h.agy.begin).toHaveBeenCalledOnce();
    expect(h.agy.end).toHaveBeenCalledOnce();
  });

  test('opens an isolated relogin during a machine agy run', async () => {
    const h = agyHarness({ isolated: true, busy: true });

    await h.manager.start({
      provider: 'agy',
      mode: 'relogin',
      number: 1,
      key: 'main'
    });
    await drain();

    expect(
      h.tmux.calls.find((args) => args[0] === 'respawn-pane')?.slice(-6)
    ).toEqual([
      '/fake/agy-auth',
      'login',
      'main',
      '--account',
      'agyuser@gmail.test',
      '--json'
    ]);
  });

  test('names the first isolated slot from the submitted email', async () => {
    const h = agyHarness({ isolated: true, slots: [] });

    await h.manager.start({
      provider: 'agy',
      mode: 'add',
      email: 'Spare@example.test'
    });
    await drain();

    expect(
      h.tmux.calls.find((args) => args[0] === 'respawn-pane')?.slice(-6)
    ).toEqual([
      '/fake/agy-auth',
      'login',
      'spare',
      '--account',
      'spare@example.test',
      '--json'
    ]);
  });

  test('starts the active agy relogin when the slot list is unavailable', async () => {
    const h = agyHarness();
    h.agy.list.mockResolvedValue({ ok: false });

    const started = await h.manager.start({
      provider: 'agy',
      mode: 'relogin',
      number: 1,
      key: 'active',
      active: true
    });

    expect(started.ok).toBe(true);
  });

  test('refuses a saved agy slot named active when the slot list is unavailable', async () => {
    const h = agyHarness();
    h.agy.list.mockResolvedValue({ ok: false });

    const started = await h.manager.start({
      provider: 'agy',
      mode: 'relogin',
      number: 1,
      key: 'active'
    });

    expect(started).toEqual({ ok: false, error: 'account_list_unavailable' });
  });

  test('runs the launcher under agy-auth exec-locked in the login window', async () => {
    const h = agyHarness();

    await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();

    const respawn = h.tmux.calls.find((args) => args[0] === 'respawn-pane');
    expect(respawn).toEqual([
      'respawn-pane',
      '-k',
      '-t',
      '%1',
      '/usr/bin/env',
      'LANG=en_US.UTF-8',
      'PATH=/usr/bin:/bin',
      '/fake/agy-auth',
      'exec-locked',
      '--'
    ]);
    expect(h.tmux.calls).toContainEqual(
      expect.arrayContaining(['-n', 'login-agy-abcdef12'])
    );
  });

  test('answers busy without opening a window while an agy run or conversation is live', async () => {
    const h = agyHarness({ busy: true });

    const started = await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();

    expect(started).toEqual({ ok: false, error: 'busy' });
    expect(h.tmux.calls).toEqual([]);
    expect(h.isActive()).toBe(false);
  });

  test('answers busy without opening a window while another credential change runs', async () => {
    const h = agyHarness({ held: true });

    const started = await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();

    expect(started).toEqual({ ok: false, error: 'busy' });
    expect(h.tmux.calls).toEqual([]);
  });

  test('fails busy and closes the window when agy-auth cannot take its lock', async () => {
    const h = agyHarness();
    const started = await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();

    h.tmux.state.screen =
      'agy-auth: busy: another agy credential change holds the lock\n\nPane is dead (status 75, Sat Nov 28 03:00:00 2026)\n';
    h.tmux.state.exit_status = 75;
    h.tmux.state.dead = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await drain();

    expect(h.manager.status(started.ok ? started.login_id : '')).toMatchObject({
      state: 'failed',
      error: 'busy',
      url: null
    });
    expect(h.tmux.state.windows.size).toBe(0);
    expect(h.isActive()).toBe(false);
  });

  test('accepts the workspace trust screen with Enter', async () => {
    const h = agyHarness();
    await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();

    h.tmux.state.screen = AGY_TRUST_SCREEN;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(h.tmux.calls).toContainEqual(['send-keys', '-t', '%1', 'Enter']);
  });

  test('selects Google OAuth on the login method menu with Enter', async () => {
    const h = agyHarness();
    await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();

    h.tmux.state.screen = AGY_METHOD_SCREEN;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(h.tmux.calls).toContainEqual(['send-keys', '-t', '%1', 'Enter']);
  });

  test('moves the login method cursor up to Google OAuth before Enter', async () => {
    const h = agyHarness();
    await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();

    h.tmux.state.screen = AGY_METHOD_SECOND_SCREEN;
    await vi.advanceTimersByTimeAsync(1_000);

    const keys = h.tmux.calls.filter((args) => args[0] === 'send-keys');
    expect(keys).toEqual([['send-keys', '-t', '%1', 'Up']]);
  });

  test('sends one Enter while the login method menu stays on screen', async () => {
    const h = agyHarness();
    await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();

    h.tmux.state.screen = AGY_METHOD_SCREEN;
    await vi.advanceTimersByTimeAsync(AGY_URL_DEADLINE_MS);

    const keys = h.tmux.calls.filter((args) => args[0] === 'send-keys');
    expect(keys).toEqual([['send-keys', '-t', '%1', 'Enter']]);
  });

  test('sends no key to a login method menu without a readable cursor line', async () => {
    const h = agyHarness();
    await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();

    h.tmux.state.screen = AGY_METHOD_SCREEN.replace('> 1.', '❯ 1.');
    await vi.advanceTimersByTimeAsync(3_000);

    const keys = h.tmux.calls.filter((args) => args[0] === 'send-keys');
    expect(keys).toEqual([]);
  });

  test('captures only the visible screen of the login pane', async () => {
    const h = agyHarness();

    await startAgyToUrl(h);

    const captures = h.tmux.calls.filter((args) => args[0] === 'capture-pane');
    expect(captures[0]).toEqual(['capture-pane', '-p', '-J', '-t', '%1']);
  });
});

describe('agy login over a signed-in account', () => {
  /**
   * Start an agy login whose window comes up already signed in, and poll it
   * a few times.
   *
   * @param {ReturnType<typeof agyHarness>} h
   * @param {Record<string, unknown>} input
   * @returns {Promise<string>}
   */
  async function startSignedIn(h, input) {
    const started = await h.manager.start({ provider: 'agy', ...input });
    if (!started.ok) {
      throw new Error(`start failed: ${started.error}`);
    }
    await drain();
    h.tmux.state.screen = AGY_SIGNED_IN_SCREEN;
    await vi.advanceTimersByTimeAsync(3_000);
    return started.login_id;
  }

  test.each([
    'active_unsaved',
    'account_list_unavailable',
    'restore_pending',
    'active_account_mismatch'
  ])('protects the signed-in account on %s', async (reason) => {
    const h = agyHarness();
    const list = await h.agy.list();
    if (!list.ok) {
      throw new Error('fixture');
    }
    if (reason === 'active_unsaved') {
      list.slots = [];
      list.active = null;
    }
    if (reason === 'active_account_mismatch') {
      list.slots[0].account = 'other@example.test';
    }
    if (reason === 'restore_pending') {
      list.checkpoint = {
        account: 'other@example.test',
        slot: 'other',
        owner: 'test',
        created_at: 'now'
      };
    }
    h.agy.list.mockResolvedValue(
      reason === 'account_list_unavailable' ? { ok: false } : list
    );

    const id = await startSignedIn(h, { mode: 'add' });

    expect(h.tmux.calls).not.toContainEqual(AGY_LOGOUT_KEYS);
    expect(h.manager.status(id)).toMatchObject({
      state: 'failed',
      error: reason
    });
  });

  test('logs the signed-in account out once for an add', async () => {
    const h = agyHarness();

    await startSignedIn(h, { mode: 'add' });

    const logouts = h.tmux.calls.filter(
      (args) => JSON.stringify(args) === JSON.stringify(AGY_LOGOUT_KEYS)
    );
    expect(logouts).toHaveLength(1);
  });

  test('presses Enter right after typing the logout command', async () => {
    const h = agyHarness();

    await startSignedIn(h, { mode: 'add' });

    const index = h.tmux.calls.findIndex(
      (args) => JSON.stringify(args) === JSON.stringify(AGY_LOGOUT_KEYS)
    );
    expect(h.tmux.calls[index + 1]).toEqual(['send-keys', '-t', '%1', 'Enter']);
  });

  test('shows the sign-in link after logging out for an add', async () => {
    const h = agyHarness();
    const login_id = await startSignedIn(h, { mode: 'add' });

    h.tmux.state.screen = AGY_LOGIN_SCREEN;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'awaiting_user',
      url: AGY_URL,
      needs_code: true
    });
  });

  test('shows the sign-in link after logging out for a re-login', async () => {
    const h = agyHarness();
    const login_id = await startSignedIn(h, { mode: 'relogin', number: 1 });

    h.tmux.state.screen = AGY_LOGIN_SCREEN;
    await vi.advanceTimersByTimeAsync(1_000);

    const logouts = h.tmux.calls.filter(
      (args) => JSON.stringify(args) === JSON.stringify(AGY_LOGOUT_KEYS)
    );
    expect(logouts).toHaveLength(1);
    expect(h.manager.status(login_id)).toMatchObject({
      state: 'awaiting_user',
      url: AGY_URL
    });
  });

  test('selects Google OAuth on a login method menu shown under the old header', async () => {
    const h = agyHarness();
    await startSignedIn(h, { mode: 'relogin', number: 1 });
    const after_logout = h.tmux.calls.length;

    h.tmux.state.screen = [
      AGY_SIGNED_IN_SCREEN,
      '> /logout',
      ...AGY_METHOD_MENU_LINES
    ].join('\n');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(h.tmux.calls.slice(after_logout)).toContainEqual([
      'send-keys',
      '-t',
      '%1',
      'Enter'
    ]);
  });

  test('waits for the link a full deadline counted from the logout', async () => {
    const h = agyHarness();
    const started = await h.manager.start({ provider: 'agy', mode: 'add' });
    await drain();
    h.tmux.state.screen = AGY_TRUST_SCREEN;
    await vi.advanceTimersByTimeAsync(20_000);
    h.tmux.state.screen = AGY_SIGNED_IN_SCREEN;
    await vi.advanceTimersByTimeAsync(1_000);

    await vi.advanceTimersByTimeAsync(25_000);

    expect(h.manager.status(started.ok ? started.login_id : '')).toMatchObject({
      state: 'starting',
      error: null
    });
  });

  test('fails login_url_missing when no link follows the logout in time', async () => {
    const h = agyHarness();
    const login_id = await startSignedIn(h, { mode: 'add' });

    await vi.advanceTimersByTimeAsync(31_000);
    await drain();

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'login_url_missing'
    });
  });
});

describe('agy login URL and code', () => {
  test('shows the OAuth URL and asks for the code', async () => {
    const h = agyHarness();

    const login_id = await startAgyToUrl(h);

    expect(h.manager.status(login_id)).toMatchObject({
      provider: 'agy',
      state: 'awaiting_user',
      url: AGY_URL,
      needs_code: true
    });
  });

  test('relays the code into the login window', async () => {
    const h = agyHarness();
    const login_id = await startAgyToUrl(h);

    const sent = await h.manager.submitCode(login_id, AGY_CODE);

    expect(sent).toEqual({ ok: true, state: 'verifying' });
    expect(h.tmux.calls.slice(-2)).toEqual([
      ['send-keys', '-t', '%1', '-l', '--', AGY_CODE],
      ['send-keys', '-t', '%1', 'Enter']
    ]);
  });

  test('refuses the code when the visible screen no longer asks for it', async () => {
    const h = agyHarness();
    const login_id = await startAgyToUrl(h);
    h.tmux.state.screen = AGY_SIGNED_IN_SCREEN;

    const sent = await h.manager.submitCode(login_id, AGY_CODE);

    expect(sent).toEqual({ ok: false, error: 'not_awaiting_code' });
    expect(h.tmux.calls).not.toContainEqual([
      'send-keys',
      '-t',
      '%1',
      '-l',
      '--',
      AGY_CODE
    ]);
    expect(h.manager.status(login_id)).toMatchObject({
      state: 'awaiting_user',
      needs_code: true
    });
  });

  test('never hands the code or the link to the log', async () => {
    const h = agyHarness();
    const login_id = await startAgyToUrl(h);

    await completeAgyLogin(h, login_id);

    const logged = JSON.stringify(h.log.mock.calls);
    expect(logged).not.toContain(AGY_CODE);
    expect(logged).not.toContain('accounts.google.test');
    expect(logged).not.toContain('new@gmail.test');
  });

  test('refuses an add while agy-auth cannot save', async () => {
    const h = agyHarness({
      capabilities: { save: false, switch: false, remove: false }
    });

    const started = await h.manager.start({ provider: 'agy', mode: 'add' });

    expect(started).toEqual({ ok: false, error: 'not_supported' });
    expect(h.tmux.calls).toEqual([]);
  });
});

describe('agy login result', () => {
  test('keeps an isolated agy login alive past the header deadline after /exit', async () => {
    const h = agyHarness({ isolated: true });
    const login_id = await startAgyToUrl(h, {
      mode: 'relogin',
      number: 1,
      key: 'main'
    });

    await completeAgyLogin(h, login_id, AGY_SIGNED_IN_SCREEN);

    expect(h.tmux.calls).toContainEqual([
      'send-keys',
      '-t',
      '%1',
      '-l',
      '--',
      '/exit'
    ]);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(h.manager.status(login_id)).toMatchObject({ state: 'verifying' });

    h.agy.list.mockResolvedValueOnce(
      parseAgyAuthList(
        JSON.stringify({
          ok: true,
          slots: [
            { name: 'main', account: 'agyuser@gmail.test', isolated: true }
          ]
        })
      )
    );
    h.tmux.state.dead = true;
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(h.manager.status(login_id)).toMatchObject({ state: 'done' });
  });

  test('ends the window agy, saves the slot, then invalidates and re-reads usage', async () => {
    const h = agyHarness();
    const login_id = await startAgyToUrl(h);

    await completeAgyLogin(h, login_id);

    expect(h.order).toEqual([
      'kill',
      'run save',
      'end',
      'invalidate',
      'reread'
    ]);
    expect(h.runCommand).toHaveBeenCalledWith(
      '/fake/agy-auth',
      ['save', 'new', '--account', 'new@gmail.test', '--json'],
      expect.anything()
    );
    expect(h.manager.status(login_id)).toMatchObject({
      state: 'done',
      result: {
        outcome: 'added',
        key: 'new@gmail.test',
        email: 'new@gmail.test'
      }
    });
  });

  test('saves under a numbered name when another account owns the local-part slot', async () => {
    const h = agyHarness({
      slots: [{ name: 'new', account: 'new@other.test' }]
    });
    const login_id = await startAgyToUrl(h);

    await completeAgyLogin(h, login_id);

    expect(h.runCommand).toHaveBeenCalledWith(
      '/fake/agy-auth',
      ['save', 'new-2', '--account', 'new@gmail.test', '--json'],
      expect.anything()
    );
  });

  test('saves into the slot the signed-in account already has', async () => {
    const h = agyHarness({
      slots: [{ name: 'mine', account: 'new@gmail.test' }]
    });
    const login_id = await startAgyToUrl(h);

    await completeAgyLogin(h, login_id);

    expect(h.runCommand).toHaveBeenCalledWith(
      '/fake/agy-auth',
      ['save', 'mine', '--account', 'new@gmail.test', '--json'],
      expect.anything()
    );
  });

  test('matches the existing slot by email regardless of letter case', async () => {
    const h = agyHarness({
      slots: [{ name: 'mine', account: 'New@Gmail.test' }]
    });
    const login_id = await startAgyToUrl(h);

    await completeAgyLogin(h, login_id);

    expect(h.runCommand).toHaveBeenCalledWith(
      '/fake/agy-auth',
      ['save', 'mine', '--account', 'new@gmail.test', '--json'],
      expect.anything()
    );
  });

  test('fails save_failed without saving when the slot list cannot be read', async () => {
    const h = agyHarness({ slots: null });
    const login_id = await startAgyToUrl(h);

    await completeAgyLogin(h, login_id);

    expect(h.runCommand).not.toHaveBeenCalled();
    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'save_failed'
    });
  });

  test('saves nothing for a re-login', async () => {
    const h = agyHarness();
    const login_id = await startAgyToUrl(h, { mode: 'relogin', number: 1 });

    await completeAgyLogin(h, login_id);

    expect(h.runCommand).not.toHaveBeenCalled();
    expect(h.agy.invalidate).toHaveBeenCalledOnce();
    expect(h.manager.status(login_id)).toMatchObject({
      state: 'done',
      result: { outcome: 'updated', email: 'new@gmail.test' }
    });
  });

  test('fails without saving when no account line shows in time', async () => {
    const h = agyHarness();
    const login_id = await startAgyToUrl(h);
    await h.manager.submitCode(login_id, AGY_CODE);

    await vi.advanceTimersByTimeAsync(60_000);
    await drain();

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'login_incomplete'
    });
    expect(h.runCommand).not.toHaveBeenCalled();
    expect(h.agy.invalidate).not.toHaveBeenCalled();
    expect(h.tmux.state.windows.size).toBe(0);
    expect(h.isActive()).toBe(false);
  });

  test('keeps verifying while an account line shows beside the login screen', async () => {
    const h = agyHarness();
    const login_id = await startAgyToUrl(h);
    await h.manager.submitCode(login_id, AGY_CODE);

    h.tmux.state.screen = `${AGY_SIGNED_IN_SCREEN}\n${AGY_LOGIN_SCREEN}`;
    await vi.advanceTimersByTimeAsync(3_000);
    await drain();

    expect(h.manager.status(login_id)).toMatchObject({ state: 'verifying' });
    expect(h.runCommand).not.toHaveBeenCalled();
    expect(h.agy.invalidate).not.toHaveBeenCalled();
  });

  test('fails a dead pane that still shows the login screen beside an account line', async () => {
    const h = agyHarness();
    const login_id = await startAgyToUrl(h);
    await h.manager.submitCode(login_id, AGY_CODE);

    h.tmux.state.screen = `${AGY_SIGNED_IN_SCREEN}\n${AGY_LOGIN_SCREEN}\n\nPane is dead (status 1, Sat Nov 28 03:00:00 2026)\n`;
    h.tmux.state.exit_status = 1;
    h.tmux.state.dead = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await drain();

    expect(h.manager.status(login_id)).toMatchObject({
      state: 'failed',
      error: 'login_incomplete'
    });
    expect(h.runCommand).not.toHaveBeenCalled();
  });

  test('ends the credential change when the login is cancelled', async () => {
    const h = agyHarness();
    const login_id = await startAgyToUrl(h);

    await h.manager.cancel(login_id);

    expect(h.isActive()).toBe(false);
    expect(h.agy.invalidate).not.toHaveBeenCalled();
  });
});

describe('agy login routes', () => {
  test('answers 409 busy while an agy run is live', async () => {
    const h = agyHarness({ busy: true });
    const handlers = createAccountLoginHandlers(() => h.manager);
    const res = fakeResponse();

    await handlers.start(
      /** @type {any} */ ({ body: { provider: 'agy', mode: 'add' } }),
      res,
      () => {}
    );

    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'busy' });
  });
});
