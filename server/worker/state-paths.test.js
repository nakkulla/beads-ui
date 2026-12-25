import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi
} from 'vitest';
import {
  attemptPromptPath,
  attemptRecordPath,
  autoPoolFilePath,
  beadArchivePath,
  beadSessionLogPath,
  beadSessionStderrPath,
  beadStateDir,
  beadTimelinePath,
  beadsRootDir,
  codexAccountHomeDir,
  codexAttemptHomeDir,
  delegationMonitorDir,
  delegationMonitorRootDir,
  discardBackupDir,
  discardBackupRootDir,
  execPresetsFilePath,
  externalWaitFilePath,
  guardHookDir,
  modelVisibilityFilePath,
  recordMigrationMarkerPath,
  repoOperationArchivePath,
  retentionPolicyPath,
  sessionLogPath,
  stateHome,
  timingSettingsFilePath,
  usageReceiptInboxDir,
  workspaceSlug,
  workspaceStateDir
} from './state-paths.js';

const WS = '/tmp/example-workspace/project-a';

test('places external waits beside the workspace queue', () => {
  const file = externalWaitFilePath(WS);

  expect(file).toBe(path.join(workspaceStateDir(WS), 'external-wait.json'));
});

test('places repo-operation archives beside each workspace queue', () => {
  const file = repoOperationArchivePath(WS);

  expect(file).toBe(
    path.join(workspaceStateDir(WS), 'repo-operations-archive.jsonl')
  );
  expect(file).not.toBe(repoOperationArchivePath(`${WS}-other`));
});

/** @type {string | undefined} */
let saved_xdg;

beforeEach(() => {
  saved_xdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = '/state';
});

describe('stateHome', () => {
  test.each([undefined, '', '  '])(
    'avoids the real home under Vitest when XDG_STATE_HOME is %j',
    (value) => {
      if (value === undefined) {
        delete process.env.XDG_STATE_HOME;
      } else {
        process.env.XDG_STATE_HOME = value;
      }

      const result = stateHome();

      expect(result).toBe(path.join(os.tmpdir(), 'bdui-test-no-state'));
    }
  );

  test('uses XDG_STATE_HOME outside Vitest when it has a value', () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('VITEST', undefined);

    const result = stateHome();

    expect(result).toBe('/state');
  });
});

describe('usageReceiptInboxDir', () => {
  test('derives one deterministic private inbox per attempt', () => {
    expect(usageReceiptInboxDir(WS, 'UI-orfj-1')).toBe(
      path.join(workspaceStateDir(WS), 'usage-receipts', 'UI-orfj-1')
    );
  });
});

describe('delegationMonitorDir', () => {
  test('derives a separate sanitized monitor directory per attempt', () => {
    const root = delegationMonitorRootDir(WS);

    expect(root).toBe(path.join(workspaceStateDir(WS), 'delegation-monitors'));
    expect(delegationMonitorDir(WS, '../escape/UI-1')).toBe(
      path.join(root, '.._escape_UI-1')
    );
  });
});

describe('discardBackupDir', () => {
  test('keeps one sanitized archive outside the repository', () => {
    const root = discardBackupRootDir(WS);

    expect(root).toBe(path.join(workspaceStateDir(WS), 'discard-backups'));
    expect(discardBackupDir(WS, '../discard/UI-1')).toBe(
      path.join(root, '.._discard_UI-1')
    );
  });
});

afterEach(() => {
  if (saved_xdg === undefined) {
    delete process.env.XDG_STATE_HOME;
  } else {
    process.env.XDG_STATE_HOME = saved_xdg;
  }
});

describe('guardHookDir', () => {
  test('lives beside the queue file in the per-workspace state dir', () => {
    const dir = guardHookDir(WS, 'UI-8mvc-1');

    expect(dir).toBe(
      path.join('/state', 'bdui', workspaceSlug(WS), 'guard-hooks', 'UI-8mvc-1')
    );
    expect(path.dirname(path.dirname(dir))).toBe(workspaceStateDir(WS));
  });

  test('gives each attempt its own directory', () => {
    expect(guardHookDir(WS, 'UI-8mvc-1')).not.toBe(
      guardHookDir(WS, 'UI-8mvc-2')
    );
  });

  test('sanitizes an attempt id the same way the session log does', () => {
    const dir = guardHookDir(WS, '../escape/UI-1');

    expect(path.basename(dir)).toBe('.._escape_UI-1');
    expect(path.basename(sessionLogPath(WS, '../escape/UI-1'))).toBe(
      '.._escape_UI-1.jsonl'
    );
  });

  test('falls back to the XDG default outside Vitest when the env var is unset', () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('VITEST', undefined);
    delete process.env.XDG_STATE_HOME;

    expect(guardHookDir(WS, 'UI-1')).toBe(
      path.join(
        os.homedir(),
        '.local',
        'state',
        'bdui',
        workspaceSlug(WS),
        'guard-hooks',
        'UI-1'
      )
    );
  });
});

describe('execPresetsFilePath', () => {
  test('derives one server-global file under the bdui state root', () => {
    expect(execPresetsFilePath()).toBe(
      path.join('/state', 'bdui', 'exec-presets.json')
    );
  });
});

describe('modelVisibilityFilePath', () => {
  test('derives one server-global file under the bdui state root', () => {
    expect(modelVisibilityFilePath()).toBe(
      path.join('/state', 'bdui', 'model-visibility.json')
    );
  });
});

describe('autoPoolFilePath', () => {
  test('derives one server-global file under the bdui state root', () => {
    expect(autoPoolFilePath()).toBe(
      path.join('/state', 'bdui', 'auto-pool.json')
    );
  });
});

describe('timingSettingsFilePath', () => {
  test('derives one server-global file under the bdui state root', () => {
    expect(timingSettingsFilePath()).toBe(
      path.join('/state', 'bdui', 'timing-settings.json')
    );
  });
});

describe('codexAccountHomeDir', () => {
  test('encodes the account key as unpadded base64url', () => {
    const key = 'acct/+=';

    const result = codexAccountHomeDir(key);

    expect(result).toBe(
      path.join(
        '/state',
        'bdui',
        'codex-homes',
        Buffer.from(key).toString('base64url')
      )
    );
    expect(path.basename(result)).not.toMatch(/[+/=]/);
  });
});

describe('codexAttemptHomeDir', () => {
  test('keeps deterministic attempt homes beside the removable hook tree', () => {
    const dir = codexAttemptHomeDir(WS, 'UI-3z1e-1');

    expect(dir).toBe(
      path.join(workspaceStateDir(WS), 'codex-attempt-homes', 'UI-3z1e-1')
    );
    expect(dir.startsWith(`${guardHookDir(WS, 'UI-3z1e-1')}/`)).toBe(false);
    expect(codexAttemptHomeDir(WS, 'UI-3z1e-1')).toBe(dir);
  });

  test('isolates attempts and workspaces', () => {
    const dir = codexAttemptHomeDir(WS, 'UI-3z1e-1');

    expect(codexAttemptHomeDir(WS, 'UI-3z1e-2')).not.toBe(dir);
    expect(codexAttemptHomeDir(`${WS}-other`, 'UI-3z1e-1')).not.toBe(dir);
  });

  test.each([
    ['../escape/UI-1', '.._escape_UI-1'],
    ['..', 'attempt'],
    ['', 'attempt']
  ])('contains the sanitized attempt id %s', (attempt_id, expected) => {
    const dir = codexAttemptHomeDir(WS, attempt_id);

    expect(dir).toBe(
      path.join(workspaceStateDir(WS), 'codex-attempt-homes', expected)
    );
  });
});

describe('bead-scoped record paths', () => {
  test('places prompts under safe bead and attempt segments', () => {
    const file = attemptPromptPath(WS, '../bead', '../attempt');

    expect(file).toBe(
      path.join(beadStateDir(WS, '../bead'), 'prompts', '.._attempt.json')
    );
    expect(attemptPromptPath(WS, 'B1', 'a1')).toBe(
      path.join(beadStateDir(WS, 'B1'), 'prompts', 'a1.json')
    );
  });
  test('lays the bead record tree out under beads/<bead_id>', () => {
    const dir = beadStateDir(WS, 'UI-8wpb');

    expect(beadsRootDir(WS)).toBe(path.join(workspaceStateDir(WS), 'beads'));
    expect(dir).toBe(path.join(workspaceStateDir(WS), 'beads', 'UI-8wpb'));
  });

  test('places every per-bead record file at its spec location', () => {
    const dir = beadStateDir(WS, 'UI-8wpb');

    expect(beadTimelinePath(WS, 'UI-8wpb')).toBe(
      path.join(dir, 'events.jsonl')
    );
    expect(attemptRecordPath(WS, 'UI-8wpb', 'UI-8wpb-1')).toBe(
      path.join(dir, 'attempts', 'UI-8wpb-1.json')
    );
    expect(beadSessionLogPath(WS, 'UI-8wpb', 'UI-8wpb-1')).toBe(
      path.join(dir, 'sessions', 'UI-8wpb-1.jsonl')
    );
    expect(beadSessionStderrPath(WS, 'UI-8wpb', 'UI-8wpb-1')).toBe(
      path.join(dir, 'sessions', 'UI-8wpb-1.stderr.log')
    );
    expect(beadArchivePath(WS, 'UI-8wpb', 'UI-8wpb-1')).toBe(
      path.join(dir, 'archive', 'UI-8wpb-1.jsonl.gz')
    );
  });

  test('requires an explicit bead id at every bead-scoped call', () => {
    // @ts-expect-error - a bead is never derivable from an attempt id.
    beadTimelinePath(WS);
    // @ts-expect-error - the bead has to be named before the attempt.
    attemptRecordPath(WS, 'UI-8wpb-1');
    // @ts-expect-error - same for the session original.
    beadSessionLogPath(WS, 'UI-8wpb-1');
  });

  test('sanitizes a bead id the same way the attempt-scoped helpers do', () => {
    const dir = beadStateDir(WS, '../escape/UI-1');

    expect(path.basename(dir)).toBe('.._escape_UI-1');
    expect(path.dirname(dir)).toBe(beadsRootDir(WS));
  });

  test('keeps a dot-only bead id inside the beads root', () => {
    expect(beadStateDir(WS, '..')).toBe(path.join(beadsRootDir(WS), 'bead'));
  });

  test('keeps the legacy flat session path for the read-resolution order', () => {
    expect(sessionLogPath(WS, 'UI-8wpb-1')).toBe(
      path.join(workspaceStateDir(WS), 'sessions', 'UI-8wpb-1.jsonl')
    );
  });

  test('keeps the migration marker inside the tree it describes', () => {
    expect(recordMigrationMarkerPath(WS)).toBe(
      path.join(beadsRootDir(WS), '.migrated-v1')
    );
  });

  test('keeps the retention policy in its own workspace file', () => {
    expect(retentionPolicyPath(WS)).toBe(
      path.join(workspaceStateDir(WS), 'retention-policy.json')
    );
  });
});
