import { createHash } from 'node:crypto';
import fs from 'node:fs';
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
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { hubCommand, hubReply } from '../../test/session-hub.js';
import { adviseSize } from './advisory-check.js';
import {
  CONVERSATION_ENTRY_BLOCK,
  FOLLOWUP_SPEC_AUTHORING_ENTRY_BLOCK,
  SPEC_AUTHORING_ENTRY_BLOCK,
  createDirectionInquiry,
  fillConversationEntry,
  fillFollowupSpecAuthoringEntry,
  fillSpecAuthoringEntry,
  parkSentence,
  recoverySentence,
  shellQuote,
  stopConversationReason
} from './direction-inquiry.js';
import {
  createTmuxLauncher,
  recoverConversationOpening
} from './tmux-launcher.js';
import { digest } from './verification-queue.js';
import { loadWorkRecoveryPolicy } from './work-recovery-policy.js';

/**
 * Digest of the fenced `text` block in dotfiles
 * `src/shared/skills/flow/workflow/references/worker-conversation-entry.md`
 * at dotfiles `2d71ef11`, without a trailing newline.
 * The two repositories are deliberately NOT compared at runtime: the
 * Worker `[verify]` checkout has no dotfiles path, so a cross-repo read would
 * be a test that never runs.
 */
const ENTRY_BLOCK_DIGEST =
  'dbaf1598a3fcb63058dbe9f93ca99b56135ae96a2e234b1615f4fd06615f4638';

const BEAD = 'UI-7uid';
const AWAITING = 'spec_review_stale:revise';
const WORKTREE = `/repo/.worktrees/${BEAD}`;

let codex_home = '';
beforeEach(() => {
  codex_home = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-inquiry-codex-'));
  vi.stubEnv('CODEX_HOME', codex_home);
  vi.stubEnv('XDG_STATE_HOME', codex_home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDir(codex_home);
});

/**
 * Script hub observations independently from tmux focus and startup inspection.
 *
 * @param {{
 *   panes?: string[][],
 *   panes_after?: string[][],
 *   panes_seq?: string[][][],
 *   list_code?: number,
 *   open_error?: string,
 *   throw_on?: string
 * }} [script]
 */
function makeHub(script = {}) {
  /** @type {string[][]} */
  const calls = [];
  let listed = 0;
  function readRows() {
    listed += 1;
    const sequence = script.panes_seq;
    return sequence
      ? (sequence[Math.min(listed, sequence.length) - 1] ?? [])
      : listed === 1
        ? (script.panes ?? [])
        : (script.panes_after ?? []);
  }
  /** @param {string[]} args */
  const runSessionHub = async (args) => {
    calls.push(args);
    if (args[0] === script.throw_on) {
      throw new Error('session-hub unavailable');
    }
    if (script.list_code) {
      return hubReply({ code: 'tmux_unavailable' }, 3);
    }
    const key = args[args.indexOf('--marker-value') + 1];
    if (args[0] === 'windows') {
      return hubReply({
        windows: readRows().map(([session, pane, marker_key, dead]) => ({
          marker: '@bdui_inquiry_bead',
          value: marker_key,
          markers: marker_key ? { '@bdui_inquiry_bead': marker_key } : {},
          pane,
          window: BEAD,
          tmux_session: session,
          dead: dead === '1',
          mux: 'tmux'
        }))
      });
    }
    if (args[0] === 'focus') {
      return hubReply({
        focused: true,
        pane: args[args.indexOf('--pane') + 1]
      });
    }
    if (args[0] === 'find') {
      const row = readRows().find((row) => row[2] === key && row[3] === '0');
      return hubReply(
        row
          ? { found: true, tmux_session: row[0], pane: row[1], window: BEAD }
          : { found: false }
      );
    }
    if (args[0] === 'alive') {
      const pane = args[args.indexOf('--pane') + 1];
      const row = readRows().find(
        (row) => row[1] === pane && row[2] === key && row[3] === '0'
      );
      return hubReply({ alive: row ? 'alive' : 'dead' });
    }
    if (script.open_error) {
      return hubReply({ code: script.open_error }, 2);
    }
    return hubReply({
      status: 'launched',
      pane: '%9',
      window: args[args.indexOf('--window-name') + 1],
      tmux_session: args[args.indexOf('--session') + 1]
    });
  };
  return {
    calls,
    runSessionHub,
    names: () => calls.map((c) => c[0]),
    wrapper: () => hubCommand(calls)
  };
}

/** A hub script whose launch confirms the new pane. */
function launchingHub() {
  return makeHub({ panes_after: [['bdui-inquiry', '%9', BEAD, '0']] });
}

const NOTES = [
  '2026-08-28 재리뷰 시작.',
  'park: impl_review_conflict:design — 대상: ADR 12 — finding: major',
  `park: ${AWAITING} — 방향 충돌 · ADR 0012`,
  'rereview: direction_conflict — ADR 0012와 정면 충돌'
].join('\n');

/**
 * Fake transcript filesystem for session selection.
 *
 * @param {string[]} session_ids
 * @param {string[]} [codex_ids]
 * @param {string[]} [agy_ids]
 */
function sessionFs(session_ids, codex_ids = [], agy_ids = []) {
  return {
    /** @param {string} file_path */
    readdirSync(file_path) {
      if (file_path === '/home/.claude/projects') {
        return ['project'];
      }
      if (
        codex_ids.length > 0 &&
        file_path.startsWith('/home/.codex/sessions')
      ) {
        return codex_ids.map(
          (session_id) => `rollout-2026-09-08T00-00-00-${session_id}.jsonl`
        );
      }
      throw new Error('ENOENT');
    },
    /** @param {string} file_path */
    statSync(file_path) {
      if (
        session_ids
          .concat(codex_ids)
          .some((session_id) => file_path.endsWith(`${session_id}.jsonl`)) ||
        agy_ids.some((session_id) =>
          file_path.endsWith(
            `/brain/${session_id}/.system_generated/logs/transcript_full.jsonl`
          )
        )
      ) {
        return { mtimeMs: 1 };
      }
      throw new Error('ENOENT');
    }
  };
}

/** Session lookup options that find both providers' test transcripts. */
const SESSION_OPTIONS = {
  home_dir: '/home',
  hostname: 'host',
  fs: sessionFs(['claude-sid'], ['codex-sid'], ['agy-sid'])
};

/**
 * @param {Record<string, any>} [over]
 * @returns {Record<string, any>}
 */
function issue(over = {}) {
  return {
    id: BEAD,
    title: '방향 질의 트리거',
    notes: NOTES,
    metadata: { awaiting_user: AWAITING },
    ...over
  };
}

/**
 * @param {Record<string, any>} [over]
 */
function attempt(over = {}) {
  return {
    attempt_id: 'a1',
    repo: '/repo',
    runner: 'codex',
    session_id: 'codex-sid',
    ...over
  };
}

/** A ready agy model list that holds the default model. */
const AGY_MODELS = {
  checkCredentials: () => false,
  ready: () => true,
  names: () => ['gemini-4-neon-high']
};

/** Conversation settings that keep every launch's provider (`inherit`). */
const INHERIT_SETTINGS = {
  auto_launch: true,
  fresh_runtime: 'inherit',
  claude_model: null,
  claude_effort: null,
  codex_model: null,
  codex_effort: null
};

/**
 * Build a launcher with fake tmux/bd runners and an enabled config.
 *
 * @param {{
 *   tmux?: ReturnType<typeof makeHub>,
 *   resolveSessionAccounts?: () => Promise<import('./session-launch-accounts.js').SessionAccounts>,
 *   enabled?: boolean,
 *   readIssue?: any,
 *   statFile?: any,
 *   resolveClaude?: any,
 *   resolveRunner?: any,
 *   currentRunner?: import('./direction-inquiry.js').DirectionInquiryDeps['currentRunner'],
 *   readAttempt?: any,
 *   sessionEnded?: import('./direction-inquiry.js').DirectionInquiryDeps['sessionEnded'],
 *   store?: import('./direction-inquiry.js').DirectionInquiryDeps['store'],
 *   sessionRefOptions?: any,
 *   resultRecordEnabled?: boolean,
 *   observeProcess?: any,
 *   existsSync?: (file_path: string) => boolean,
 *   now?: () => number,
 *   handoffPending?: (workspace: string, bead_id: string) => boolean,
 *   attemptSpent?: (workspace: string, attempt_id: string) => boolean,
 *   autoLaunchEnabled?: (config_enabled: boolean) => boolean,
 *   conversationSettings?: () => any,
 *   launchFlags?: (runner: string) => string[]
 * }} [over]
 */
function makeInquiry(over = {}) {
  const tmux = over.tmux || makeHub();
  const resolveClaude =
    over.resolveClaude || (() => '/opt/homebrew/bin/claude');
  const conversationConfirm = vi.fn(async () => true);
  const inquiry = createDirectionInquiry({
    ...{ resolveSessionAccounts: over.resolveSessionAccounts },
    getConfig: () => ({
      worker_result_record: over.resultRecordEnabled,
      worker_direction_inquiry: {
        enabled: over.enabled !== false,
        tmux_session: 'bdui-inquiry'
      }
    }),
    bd: { readIssue: over.readIssue || (async () => issue()) },
    notifier: { conversationConfirm },
    runSessionHub: tmux.runSessionHub,
    resolveClaude,
    resolveRunner:
      over.resolveRunner ||
      ((/** @type {string} */ runner) =>
        runner === 'claude'
          ? resolveClaude()
          : runner === 'codex'
            ? '/opt/homebrew/bin/codex'
            : null),
    statFile: over.statFile || (() => ({ mtimeMs: 1000 })),
    now: over.now || (() => 2000),
    store: over.store,
    currentRunner: over.currentRunner,
    readAttempt: over.readAttempt || (async () => attempt()),
    sessionEnded: over.sessionEnded,
    sessionRefOptions: over.sessionRefOptions || SESSION_OPTIONS,
    observeProcess: over.observeProcess,
    existsSync: over.existsSync || (() => true),
    handoffPending: over.handoffPending,
    attemptSpent: over.attemptSpent,
    // The shared switch and the launch settings default to config.toml and
    // "원래 세션 따름" here, so each test states the setting it is about.
    autoLaunchEnabled:
      over.autoLaunchEnabled || ((/** @type {boolean} */ value) => value),
    conversationSettings: over.conversationSettings || (() => INHERIT_SETTINGS),
    launchFlags: over.launchFlags || (() => []),
    agyModels: AGY_MODELS,
    log: () => {}
  });
  return { inquiry, tmux, conversationConfirm };
}

/**
 * @param {Record<string, any>} [over]
 * @returns {any}
 */
function parkedInput(over = {}) {
  return {
    workspace: '/ws',
    bead_id: BEAD,
    attempt_id: 'a1',
    repo: '/repo',
    target_base: 'main',
    awaiting_user: AWAITING,
    ...over
  };
}

/**
 * @param {Record<string, any>} [over]
 * @returns {any}
 */
function recoveryInput(over = {}) {
  return parkedInput({
    awaiting_user: null,
    recovery: { reason: 'authority' },
    ...over
  });
}

describe('direction-inquiry entry block', () => {
  test.for([
    {
      runtime: /** @type {const} */ ('codex'),
      reference:
        '.codex/skills/workflow/references/worker-conversation-entry.md'
    },
    {
      runtime: /** @type {const} */ ('claude'),
      reference:
        '.claude/skills/workflow/references/spec-authoring-conversation.md'
    },
    {
      runtime: /** @type {const} */ ('codex'),
      reference:
        '.codex/skills/workflow/references/spec-authoring-conversation.md'
    },
    {
      runtime: /** @type {const} */ ('agy'),
      reference:
        '.gemini/config/skills/workflow/references/spec-authoring-conversation.md'
    }
  ])(
    'fills the installed procedure path $reference',
    ({ runtime, reference }, { onTestFinished }) => {
      const home_dir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'entry-reference-')
      );
      onTestFinished(() => removeTempDir(home_dir));
      const installed = path.join(home_dir, reference);
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.writeFileSync(installed, '');

      const block = reference.endsWith('/worker-conversation-entry.md')
        ? fillConversationEntry(
            {
              runtime,
              reason: '멈춤 paused',
              situation: null,
              worktree: null,
              checkout: null
            },
            home_dir
          )
        : fillSpecAuthoringEntry({ runtime, bead_id: 'UI-x1' }, home_dir);

      expect(block).toContain(installed);
      expect(block).not.toContain('<이 파일의 설치 경로>');
    }
  );

  test('fills the workflow reference name when no runtime has installed it', ({
    onTestFinished
  }) => {
    const home_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-reference-'));
    onTestFinished(() => removeTempDir(home_dir));

    const block = fillFollowupSpecAuthoringEntry(
      { runtime: 'agy', bead_id: 'UI-x1', sources: [] },
      home_dir
    );

    expect(block).toContain(
      'workflow 스킬의 `references/spec-authoring-conversation.md`'
    );
    expect(block).not.toContain('<이 파일의 설치 경로>');
  });

  test.each([
    {
      name: 'Worker conversation',
      block: CONVERSATION_ENTRY_BLOCK,
      limit: 2500
    },
    { name: 'prerequisite', block: SPEC_AUTHORING_ENTRY_BLOCK, limit: 1000 },
    {
      name: 'follow-up',
      block: FOLLOWUP_SPEC_AUTHORING_ENTRY_BLOCK,
      limit: 800
    }
  ])(
    'advises when the $name block outgrows its byte limit',
    ({ name, block, limit }) => {
      adviseSize(
        `direction-inquiry ${name} block bytes`,
        Buffer.byteLength(block),
        limit
      );
    }
  );

  test('pins the exact dotfiles spec authoring block without a trailing newline', () => {
    const digest = createHash('sha256')
      .update(SPEC_AUTHORING_ENTRY_BLOCK)
      .digest('hex');

    expect(digest).toBe(
      '118d81ecec95431762197464aad84d964954a4ec60fc550c3cc6ad050a178fc5'
    );
    expect(SPEC_AUTHORING_ENTRY_BLOCK.endsWith('\n')).toBe(false);
  });

  test('fills absent spec authoring input slots without rescanning values', () => {
    const block = fillSpecAuthoringEntry({
      runtime: 'claude',
      bead_id: '<원 Bead ID 목록>'
    });

    expect(block).toContain('- 대상 Bead: <원 Bead ID 목록>');
    expect(block).toContain('- 막힌 원 Bead: (없음)');
    expect(block).toContain('- 선행 조건: (없음)');
    expect(block).toContain('- 원 attempt: (없음)');
    expect(block).toContain('- 보존 워크트리: (없음)');
    expect(block).toContain('- 열린 경로: 클릭');
  });

  test('fills the opened path slot as automatic only for an automatic launch', () => {
    const automatic = fillSpecAuthoringEntry({
      runtime: 'claude',
      bead_id: 'UI-x1',
      automatic: true
    });
    const clicked = fillSpecAuthoringEntry({
      runtime: 'claude',
      bead_id: 'UI-x1',
      automatic: false
    });

    expect(automatic).toContain('- 열린 경로: 자동');
    expect(clicked).toContain('- 열린 경로: 클릭');
    expect(automatic).not.toContain('<자동 | 클릭>');
  });

  test('pins the dotfiles entry block digest', () => {
    const digest = createHash('sha256')
      .update(CONVERSATION_ENTRY_BLOCK)
      .digest('hex');

    expect(digest).toBe(ENTRY_BLOCK_DIGEST);
  });

  test('carries no trailing newline', () => {
    expect(CONVERSATION_ENTRY_BLOCK.endsWith('\n')).toBe(false);
  });

  test('carries no ADR section approval clause', () => {
    const block = CONVERSATION_ENTRY_BLOCK;

    expect(block).not.toContain('adr_approval');
  });

  test('fills the conversation reason in the opening and the reason line', () => {
    const block = fillConversationEntry({
      runtime: 'codex',
      reason: '멈춤 recovery:authority',
      situation: '범위 밖',
      worktree: WORKTREE,
      checkout: '/repo'
    });

    expect(block.split('\n')[0]).toContain(
      'Worker 작업이 멈춤 recovery:authority에 이르러'
    );
    expect(block).toContain('- 대화 사유: 멈춤 recovery:authority\n');
    expect(block).not.toContain('<대화 사유>');
  });

  test('fills the situation and the two paths positionally', () => {
    const block = fillConversationEntry({
      runtime: 'codex',
      reason: '멈춤 awaiting_user=x',
      situation: '세션 문장',
      worktree: WORKTREE,
      checkout: '/repo'
    });

    expect(block).toContain('- 상황: 세션 문장\n');
    expect(block).toContain(`- 구현 워크트리: ${WORKTREE}\n`);
    expect(block).toContain('- target_base 체크아웃: /repo\n');
  });

  test('prefixes a stop label with the 멈춤 kind word', () => {
    const reason = stopConversationReason('awaiting_user=x');

    expect(reason).toBe('멈춤 awaiting_user=x');
  });

  test('leaves the session-owned slots untouched', () => {
    const block = fillConversationEntry({
      runtime: 'codex',
      reason: 's',
      situation: 'x',
      worktree: '/w',
      checkout: '/c'
    });

    expect(block).toContain('워커가 이어감 · <결정 한 줄>');
    expect(block).toContain('이 대화에서 마무리 · <한 줄>');
    expect(block).toContain('나중에 · <한 줄>');
  });

  test('prints absent values explicitly', () => {
    const block = fillConversationEntry({
      runtime: 'codex',
      reason: 's',
      situation: null,
      worktree: null,
      checkout: null
    });

    expect(block).toContain('- 상황: (없음)\n');
    expect(block).toContain('- 구현 워크트리: (없음)\n');
  });

  test('never rescans a value that quotes a slot', () => {
    const block = fillConversationEntry({
      runtime: 'codex',
      reason: 's',
      situation: '- target_base 체크아웃: <path>',
      worktree: '/w',
      checkout: '/c'
    });

    expect(block).toContain('- 상황: - target_base 체크아웃: <path>\n');
    expect(block).toContain('\n- target_base 체크아웃: /c\n');
  });
});

describe('direction-inquiry sentences', () => {
  test('reads the last park line naming the park value', () => {
    const sentence = parkSentence(NOTES, AWAITING);

    expect(sentence).toBe(`park: ${AWAITING} — 방향 충돌 · ADR 0012`);
  });

  test('falls back to the last park line', () => {
    const sentence = parkSentence(NOTES, 'unknown_value');

    expect(sentence).toBe(`park: ${AWAITING} — 방향 충돌 · ADR 0012`);
  });

  test('returns null when notes carry no park line', () => {
    const sentence = parkSentence('메모만 있다', AWAITING);

    expect(sentence).toBeNull();
  });

  test('strips the blocker prefix off the first summary line', () => {
    const sentence = recoverySentence('blocker: 승인 필요\n무시');

    expect(sentence).toBe('승인 필요');
  });
});

describe('direction-inquiry same-session launch', () => {
  test('decision_once opens one conversation and sends one action request across a restart', async () => {
    const policy = loadWorkRecoveryPolicy();
    const request_id = digest(['worker', 'a1']);
    const pin = {
      version: 1,
      attempt_id: 'a1',
      request_id,
      runner: 'codex',
      lane: 'headless',
      digest: policy.digest,
      source_commit: policy.source_commit,
      outcome: {
        action: 'ask',
        attempt_id: 'a1',
        request_id,
        question_id: 'a'.repeat(64)
      }
    };
    const tmux = launchingHub();
    const opts = {
      tmux,
      sessionRefOptions: { ...SESSION_OPTIONS, home_dir: codex_home },
      readAttempt: async () =>
        attempt({ status: 'parked', worker_decision: pin })
    };
    const first = makeInquiry(opts);
    const restored = makeInquiry(opts);

    await first.inquiry.onParkedAttempt(parkedInput());
    await restored.inquiry.onParkedAttempt(parkedInput());

    expect(tmux.names().filter((name) => name === 'open')).toHaveLength(1);
    expect(first.conversationConfirm).toHaveBeenCalledTimes(1);
    expect(restored.conversationConfirm).not.toHaveBeenCalled();
  });

  test.each(['no_progress', 'authority', 'credential'])(
    'technical_wait keeps %s quiet without a reserved conflict',
    async (reason) => {
      const tmux = launchingHub();
      const { inquiry, conversationConfirm } = makeInquiry({
        tmux,
        readAttempt: async () => attempt({ worker_decision: { version: 1 } })
      });

      await inquiry.onParkedAttempt(recoveryInput({ recovery: { reason } }));

      expect(tmux.names()).not.toContain('open');
      expect(conversationConfirm).not.toHaveBeenCalled();
    }
  );

  test('resumes the Codex attempt session without a fork', async () => {
    const tmux = launchingHub();
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux,
      store: { recordInteractiveSession }
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(tmux.wrapper()).toContain(
      "exec '/opt/homebrew/bin/codex' 'resume' 'codex-sid' '이 세션은"
    );
    expect(tmux.wrapper()).not.toContain("'fork'");
    expect(outcome).toMatchObject({
      session: 'launched',
      mode: 'resume',
      source: 'attempt',
      session_id: 'codex-sid',
      command: "codex resume 'codex-sid'"
    });
  });

  test('records the multiplexer the hub opened the window on', async () => {
    const tmux = launchingHub();
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux: {
        ...tmux,
        runSessionHub: async (/** @type {string[]} */ args) => {
          const reply = await tmux.runSessionHub(args);
          if (args[0] !== 'open') {
            return reply;
          }
          const value = JSON.parse(reply.stdout);
          return {
            ...reply,
            stdout: JSON.stringify({ ...value, mux: 'herdr' })
          };
        }
      },
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(recordInteractiveSession).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ pane_id: '%9', mux: 'herdr' })
    );
  });

  test('resumes the Claude attempt session without a new session id', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: async () =>
        attempt({ runner: 'claude', session_id: 'claude-sid' })
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(tmux.wrapper()).toContain(
      "exec '/opt/homebrew/bin/claude' '--allow-dangerously-skip-permissions' '--permission-mode' 'bypassPermissions' '--no-chrome' '--resume' 'claude-sid' '이 세션은"
    );
    expect(tmux.wrapper()).not.toContain('--fork-session');
    expect(tmux.wrapper()).not.toContain('--session-id');
    expect(outcome?.command).toBe("claude --resume 'claude-sid'");
  });

  test('reopens the agy attempt conversation by its id', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: async () =>
        attempt({ runner: 'agy', session_id: 'agy-sid' }),
      resolveRunner: (/** @type {string} */ runner) =>
        runner === 'agy' ? '/home/.local/bin/agy' : null
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(tmux.wrapper()).toContain(
      "'--conversation' 'agy-sid' '-i' '이 세션은"
    );
    expect(outcome).toMatchObject({
      mode: 'resume',
      source: 'attempt',
      runner: 'agy',
      command: "agy --conversation 'agy-sid'"
    });
  });

  test('opens the conversation in the attempt worktree', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({ tmux });

    await inquiry.onParkedAttempt(recoveryInput());

    const args = tmux.calls.find((call) => call[0] === 'open') || [];
    expect(args[args.indexOf('--cwd') + 1]).toBe(WORKTREE);
  });

  test('sends only the filled entry block as the first input', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({ tmux });

    await inquiry.onParkedAttempt(recoveryInput());

    const expected = fillConversationEntry({
      runtime: 'codex',
      reason: '멈춤 recovery:authority',
      situation: null,
      worktree: WORKTREE,
      checkout: '/repo'
    });
    expect(tmux.wrapper().endsWith(shellQuote(expected))).toBe(true);
    expect(tmux.wrapper()).not.toContain('정산되면');
  });

  test('records a resume conversation with its stop label', async () => {
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux: launchingHub(),
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(parkedInput());

    expect(recordInteractiveSession).toHaveBeenCalledExactlyOnceWith(
      '/ws',
      expect.objectContaining({
        bead_id: BEAD,
        kind: 'inquiry',
        provider: 'codex',
        session_id: 'codex-sid',
        session_id_source: 'launch',
        mode: 'resume',
        source: 'attempt',
        forked_from: null,
        fallback_reason: null,
        attempt_id: 'a1',
        cwd: WORKTREE,
        launched_at: 2000,
        state: 'live',
        conversation: {
          result_record_version: null,
          result_record_row: BEAD,
          stop: `멈춤 awaiting_user=${AWAITING}`,
          wait_id: null,
          processed_message_at: null,
          message_excerpt: null,
          result: null,
          handoff: null,
          takeover_notified_at: null
        }
      })
    );
  });

  test('fills the park sentence from the notes', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({ tmux });

    await inquiry.onParkedAttempt(parkedInput());

    expect(tmux.wrapper()).toContain(
      `- 상황: park: ${AWAITING} — 방향 충돌 · ADR 0012`
    );
  });

  test('fills the recovery sentence from the attempt summary', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: async () =>
        attempt({ cause_detail: { summary: 'blocker: 범위 밖 파일\n둘째' } })
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(tmux.wrapper()).toContain('- 상황: 범위 밖 파일');
  });

  test('includes exhausted self-repair in the no-progress entry situation', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({ tmux });

    await inquiry.onParkedAttempt(
      recoveryInput({
        recovery: {
          reason: 'no_progress',
          self_repair_exhausted: '같은 실패 재발'
        }
      })
    );

    expect(tmux.wrapper()).toContain('자가 수리: 소진 — 같은 실패 재발');
  });

  test('includes the recorded opening id on one line in the no-progress prompt', async () => {
    const tmux = launchingHub();
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux,
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(
      recoveryInput({ recovery: { reason: 'no_progress' } })
    );

    expect(tmux.wrapper().match(/^개설 표식: .+$/gm)).toEqual([
      `개설 표식: ${recordInteractiveSession.mock.calls[0]?.[1].opening_id}`
    ]);
  });

  test('labels a legacy recovery stop as an old record', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({ tmux });

    await inquiry.onParkedAttempt(
      recoveryInput({ recovery: { reason: 'verification' } })
    );

    expect(tmux.wrapper()).toContain(
      '- 대화 사유: 멈춤 recovery:verification (옛 기록)'
    );
  });
});

describe('direction-inquiry fresh fallback', () => {
  test.each([
    [
      'attempt_transcript_missing',
      attempt({ session_id: 'gone-sid' }),
      'codex'
    ],
    ['attempt_session_missing', attempt({ session_id: null }), 'codex'],
    ['runner_unknown', attempt({ runner: 'gemini' }), 'claude']
  ])(
    'opens a fresh same-provider session for %s',
    async (reason, record, provider) => {
      const recordInteractiveSession = vi.fn();
      const { inquiry } = makeInquiry({
        tmux: launchingHub(),
        readAttempt: async () => record,
        store: { recordInteractiveSession }
      });

      await inquiry.onParkedAttempt(recoveryInput());

      expect(recordInteractiveSession.mock.calls[0]?.[1]).toMatchObject({
        provider,
        mode: 'fresh',
        source: 'fresh',
        fallback_reason: reason
      });
    }
  );

  test('opens a fresh session in the checkout when the worktree is gone', async () => {
    const tmux = launchingHub();
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux,
      existsSync: () => false,
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(recordInteractiveSession.mock.calls[0]?.[1]).toMatchObject({
      mode: 'fresh',
      fallback_reason: 'worktree_missing',
      cwd: '/repo'
    });
  });

  test('passes only the block to a fresh Codex session', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: async () => attempt({ session_id: null })
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(tmux.wrapper()).toContain(
      "exec '/opt/homebrew/bin/codex' '이 세션은"
    );
  });

  test('gives a fresh Claude session its own id', async () => {
    const tmux = launchingHub();
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: async () => attempt({ runner: 'claude', session_id: null }),
      store: { recordInteractiveSession }
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    const record = recordInteractiveSession.mock.calls[0]?.[1];
    expect(record.session_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(tmux.wrapper()).toContain(
      `'--session-id' '${record.session_id}' '이 세션은`
    );
    expect(outcome?.command).toBe(`claude --session-id '${record.session_id}'`);
  });

  test('opens a fresh fallback on the configured runtime', async () => {
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux: launchingHub(),
      readAttempt: async () => attempt({ session_id: null }),
      conversationSettings: () => ({
        ...INHERIT_SETTINGS,
        fresh_runtime: 'claude'
      }),
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(recordInteractiveSession.mock.calls[0]?.[1]).toMatchObject({
      provider: 'claude',
      mode: 'fresh'
    });
  });

  test('opens a fresh agy conversation with the entry as its first input', async () => {
    const recordInteractiveSession = vi.fn();
    const { inquiry, tmux } = makeInquiry({
      tmux: launchingHub(),
      readAttempt: async () => attempt({ session_id: null }),
      resolveRunner: (/** @type {string} */ runner) =>
        runner === 'agy' ? '/home/.local/bin/agy' : null,
      conversationSettings: () => ({
        ...INHERIT_SETTINGS,
        fresh_runtime: 'agy'
      }),
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(tmux.wrapper()).toContain(
      "exec '/home/.local/bin/agy' '--model' 'gemini-4-neon-high' '--dangerously-skip-permissions' '-i' '이 세션은"
    );
    expect(recordInteractiveSession.mock.calls[0]?.[1]).toMatchObject({
      provider: 'agy',
      session_id: null,
      session_id_source: null,
      mode: 'fresh'
    });
  });

  test('keeps the attempt runtime for its own session over the setting', async () => {
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux: launchingHub(),
      conversationSettings: () => ({
        ...INHERIT_SETTINGS,
        fresh_runtime: 'claude'
      }),
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(recordInteractiveSession.mock.calls[0]?.[1]).toMatchObject({
      provider: 'codex',
      mode: 'resume'
    });
  });

  test('refuses with unknown_runner when the settings name no registered runner', async () => {
    const recordInteractiveSession = vi.fn();
    const { inquiry, tmux } = makeInquiry({
      tmux: launchingHub(),
      readAttempt: async () => attempt({ runner: null }),
      currentRunner: () => null,
      store: { recordInteractiveSession }
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(outcome?.reason).toBe('unknown_runner');
    expect(tmux.names()).not.toContain('open');
    expect(recordInteractiveSession).not.toHaveBeenCalled();
  });

  test('uses the current runner when the attempt names none', async () => {
    const currentRunner = vi.fn(() => /** @type {const} */ ('codex'));
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux: launchingHub(),
      readAttempt: async () => attempt({ runner: null }),
      currentRunner,
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(recordInteractiveSession.mock.calls[0]?.[1].provider).toBe('codex');
  });

  test('inherits an agy current runner for a fresh fallback', async () => {
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux: launchingHub(),
      readAttempt: async () => attempt({ runner: null }),
      resolveRunner: (/** @type {string} */ runner) =>
        runner === 'agy' ? '/home/.local/bin/agy' : null,
      currentRunner: () => 'agy',
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(recordInteractiveSession.mock.calls[0]?.[1]).toMatchObject({
      provider: 'agy',
      mode: 'fresh'
    });
  });
});

describe('direction-inquiry runner liveness', () => {
  const identity = { pid: 42, pgid: 42, started_at: 5000 };

  test('keeps a spent diagnostic attempt out of a fresh inquiry window', async () => {
    const { inquiry, tmux } = makeInquiry({
      readAttempt: async () =>
        attempt({
          session_id: null,
          cause_detail: { tool_failure: { record: 2 } }
        }),
      attemptSpent: () => true
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(outcome).toMatchObject({ reason: 'attempt_unavailable' });
    expect(tmux.names()).not.toContain('open');
  });

  test('refuses while the attempt runner is still alive', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: async () => attempt({ process_identity: identity }),
      observeProcess: () => ({
        ok: true,
        identity: { pid: 42, process_started_at: 5500 }
      })
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'runner_alive'
    });
    expect(tmux.names()).not.toContain('open');
  });

  test('refuses when the runner cannot be observed', async () => {
    const { inquiry, tmux } = makeInquiry({
      readAttempt: async () => attempt({ process_identity: identity }),
      observeProcess: () => ({ ok: false, reason: 'inspect_failed' })
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(outcome?.reason).toBe('runner_liveness_unknown');
    expect(tmux.calls).toHaveLength(0);
  });

  test('launches once the runner process is gone', async () => {
    const { inquiry } = makeInquiry({
      tmux: launchingHub(),
      readAttempt: async () => attempt({ process_identity: identity }),
      observeProcess: () => ({ ok: false, reason: 'process_gone' })
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(outcome?.session).toBe('launched');
  });

  test('launches when the pid was recycled by another process', async () => {
    const { inquiry } = makeInquiry({
      tmux: launchingHub(),
      readAttempt: async () => attempt({ process_identity: identity }),
      observeProcess: () => ({
        ok: true,
        identity: { pid: 42, process_started_at: 60_000 }
      })
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(outcome?.session).toBe('launched');
  });
});

describe('direction-inquiry handoff reservation', () => {
  test('refuses a click while the bead holds a handoff reservation', async () => {
    const tmux = makeHub({
      panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]]
    });
    const recordInteractiveSession = vi.fn();
    const handoffPending = vi.fn(() => true);
    const { inquiry } = makeInquiry({
      tmux,
      handoffPending,
      store: { recordInteractiveSession }
    });

    const outcome = await inquiry.launchForClick(parkedInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'handoff_pending'
    });
    expect(handoffPending).toHaveBeenCalledWith('/ws', BEAD);
    expect(tmux.names()).not.toContain('open');
    expect(recordInteractiveSession).not.toHaveBeenCalled();
  });

  test('refuses an automatic launch while the bead holds a handoff reservation', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({ tmux, handoffPending: () => true });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'handoff_pending'
    });
    expect(tmux.names()).not.toContain('open');
  });

  test('launches once no handoff reservation is pending', async () => {
    const { inquiry } = makeInquiry({
      tmux: launchingHub(),
      handoffPending: () => false
    });

    const outcome = await inquiry.onParkedAttempt(recoveryInput());

    expect(outcome?.session).toBe('launched');
  });
});

describe('direction-inquiry confirm notification', () => {
  test('announces a launched automatic conversation', async () => {
    const { inquiry, conversationConfirm } = makeInquiry({
      tmux: launchingHub(),
      readAttempt: async () =>
        attempt({ cause_detail: { summary: 'blocker: 범위 밖' } })
    });

    await inquiry.onParkedAttempt(recoveryInput());

    expect(conversationConfirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bead_id: BEAD,
        title: '방향 질의 트리거',
        stop: 'recovery:authority',
        sentence: '범위 밖',
        session: 'launched',
        tmux_session: 'bdui-inquiry',
        tmux_window: BEAD,
        repo: '/repo'
      })
    );
  });

  test('announces a disabled launch with its reason', async () => {
    const { inquiry, tmux, conversationConfirm } = makeInquiry({
      enabled: false
    });

    await inquiry.onParkedAttempt(parkedInput());

    expect(tmux.calls).toHaveLength(0);
    expect(conversationConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ session: 'not_launched', reason: 'disabled' })
    );
  });

  test('자동 기동이 꺼진 도구 실패는 알림을 남기고 수동 클릭으로 연다', async () => {
    const input = recoveryInput({ recovery: { reason: 'prerequisite' } });
    const { inquiry, tmux, conversationConfirm } = makeInquiry({
      tmux: makeHub({
        panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]]
      }),
      autoLaunchEnabled: () => false,
      readAttempt: async () =>
        attempt({
          cause_detail: { tool_failure: { attempt_id: 'a1', record: 1 } }
        })
    });

    await inquiry.onParkedAttempt(input);

    expect(tmux.names()).not.toContain('open');
    expect(conversationConfirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        session: 'not_launched',
        reason: 'disabled',
        bead_id: BEAD
      })
    );
    expect(await inquiry.launchForClick(input)).toMatchObject({
      session: 'launched'
    });
    expect(tmux.names().filter((name) => name === 'open')).toHaveLength(1);
  });

  test('reads the stored shared switch over a disabled config', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({
      tmux,
      enabled: false,
      autoLaunchEnabled: () => true
    });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome?.session).toBe('launched');
  });

  test('stays closed when the stored shared switch is off', async () => {
    const { inquiry, tmux } = makeInquiry({
      autoLaunchEnabled: () => false
    });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome?.reason).toBe('disabled');
    expect(tmux.calls).toHaveLength(0);
  });

  test('stays silent when the caller already spent the notification', async () => {
    const { inquiry, conversationConfirm } = makeInquiry({
      tmux: launchingHub()
    });

    await inquiry.onParkedAttempt(parkedInput({ confirm: false }));

    expect(conversationConfirm).not.toHaveBeenCalled();
  });

  test('sends nothing for a click', async () => {
    const { inquiry, conversationConfirm } = makeInquiry({
      tmux: makeHub({
        panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]]
      })
    });

    await inquiry.launchForClick(parkedInput());

    expect(conversationConfirm).not.toHaveBeenCalled();
  });
});

describe('direction-inquiry click', () => {
  test('resumes Claude on the active login despite an account setting', async () => {
    const resolveSessionAccounts = vi.fn(async () => ({
      claude_account: 'repo@example.com',
      cswap_path: '/bin/cswap',
      env: { CLAUDE_CONFIG_DIR: '/state/account-home' }
    }));
    const { inquiry, tmux } = makeInquiry({
      resolveSessionAccounts,
      readAttempt: async () =>
        attempt({ runner: 'claude', session_id: 'claude-sid' })
    });

    await inquiry.launchForClick(parkedInput());

    expect(tmux.wrapper()).toContain("exec '/opt/homebrew/bin/claude'");
    expect(tmux.calls.find((call) => call[0] === 'open')).not.toContain(
      'CLAUDE_CONFIG_DIR=/state/account-home'
    );
  });

  test('resumes Codex without the configured account HOME', async () => {
    const account_home = path.join(codex_home, 'repo-account');
    const { inquiry, tmux } = makeInquiry({
      resolveSessionAccounts: async () => ({
        env: { CODEX_HOME: account_home }
      })
    });

    await inquiry.launchForClick(parkedInput());

    expect(tmux.calls.find((call) => call[0] === 'open')).not.toContain(
      `CODEX_HOME=${account_home}`
    );
  });

  test('launches from a click while automatic launch is disabled', async () => {
    const tmux = makeHub({
      panes_seq: [
        [['bdui-inquiry', '%1', '', '0']],
        [['bdui-inquiry', '%1', '', '0']],
        [['bdui-inquiry', '%9', BEAD, '0']]
      ]
    });
    const { inquiry } = makeInquiry({ tmux, enabled: false });

    const outcome = await inquiry.launchForClick(parkedInput());

    expect(outcome.session).toBe('launched');
  });

  test('opens a credential recovery under its own reason', async () => {
    const tmux = makeHub({
      panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]]
    });
    const { inquiry } = makeInquiry({ tmux });

    await inquiry.launchForClick(
      recoveryInput({ recovery: { reason: 'credential' } })
    );

    expect(tmux.wrapper()).toContain('- 대화 사유: 멈춤 recovery:credential\n');
  });

  test('opens a clicked non-target recovery under its own reason', async () => {
    const tmux = makeHub({
      panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]]
    });
    const { inquiry } = makeInquiry({ tmux });

    await inquiry.launchForClick(
      recoveryInput({ recovery: { reason: 'provider' } })
    );

    expect(tmux.wrapper()).toContain('- 대화 사유: 멈춤 recovery:provider\n');
  });

  test('points a click at the live conversation pane it observed', async () => {
    const tmux = makeHub({ panes: [['bdui-inquiry', '%1', BEAD, '0']] });
    const readIssue = vi.fn(async () => issue());
    const { inquiry } = makeInquiry({ tmux, readIssue });

    const outcome = await inquiry.launchForClick(parkedInput());

    expect(outcome).toMatchObject({
      session: 'already_running',
      tmux_session: 'bdui-inquiry',
      tmux_window: BEAD
    });
    expect(readIssue).not.toHaveBeenCalled();
  });

  test('opens a clicked conversation in the inquiry session as its current window', async () => {
    const tmux = makeHub({
      panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]]
    });
    const { inquiry } = makeInquiry({ tmux });

    const outcome = await inquiry.launchForClick(parkedInput());

    const args = tmux.calls.find((call) => call[0] === 'open') || [];
    expect(args[args.indexOf('--session') + 1]).toBe('bdui-inquiry');
    expect(args).not.toContain('--attached');
    expect(tmux.calls).toContainEqual(['focus', '--pane', '%9']);
    expect(outcome).toMatchObject({
      session: 'launched',
      tmux_session: 'bdui-inquiry',
      tmux_window: BEAD
    });
  });

  test('keeps the automatic conversation in the inquiry session background', async () => {
    const tmux = makeHub({
      panes: [['bdui-inquiry', '%1', '', '0']],
      panes_after: [['bdui-inquiry', '%9', BEAD, '0']]
    });
    const { inquiry } = makeInquiry({ tmux });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    const args = tmux.calls.find((call) => call[0] === 'open') || [];
    expect(args[args.indexOf('--session') + 1]).toBe('bdui-inquiry');
    expect(args).not.toContain('--focus');
    expect(tmux.names()).not.toContain('list-sessions');
    expect(outcome).toMatchObject({
      placement: 'inquiry',
      tmux_session: 'bdui-inquiry'
    });
  });

  test('makes the live conversation window current on a click', async () => {
    const tmux = makeHub({ panes: [['dev', '%1', BEAD, '0']] });
    const { inquiry } = makeInquiry({ tmux });

    const outcome = await inquiry.launchForClick(parkedInput());

    expect(tmux.calls).toContainEqual(['focus', '--pane', '%1']);
    expect(outcome).toMatchObject({
      session: 'already_running',
      placement: 'user',
      tmux_session: 'dev'
    });
  });

  test('refuses a click when the pane marker cannot be read', async () => {
    const tmux = makeHub({ list_code: 1 });
    const { inquiry } = makeInquiry({ tmux });

    const outcome = await inquiry.launchForClick(parkedInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'mux_unavailable'
    });
  });

  test('refuses a click while a launch holds the bead with no pane yet', async () => {
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    const tmux = makeHub({
      panes_seq: [
        [['bdui-inquiry', '%1', '', '0']],
        [['bdui-inquiry', '%1', '', '0']],
        [['bdui-inquiry', '%9', BEAD, '0']]
      ]
    });
    const { inquiry } = makeInquiry({
      tmux,
      readIssue: async () => {
        await gate;
        return issue();
      }
    });

    const automatic = inquiry.onParkedAttempt(parkedInput());
    const outcome = await inquiry.launchForClick(parkedInput());
    release();
    await automatic;

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'inquiry_in_flight'
    });
  });

  test('refuses an input that is neither a park nor a recovery', async () => {
    const { inquiry } = makeInquiry();

    const outcome = await inquiry.launchForClick(
      parkedInput({ awaiting_user: null })
    );

    expect(outcome.reason).toBe('invalid_park');
  });
});

describe('direction-inquiry session-hub lifecycle', () => {
  test('finds, opens and confirms the marked window through the hub', async () => {
    const tmux = makeHub({
      panes: [['dev', '%1', '', '0']],
      panes_after: [
        ['dev', '%1', '', '0'],
        ['bdui-inquiry', '%9', BEAD, '0']
      ]
    });
    const { inquiry } = makeInquiry({ tmux });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(tmux.names()).toEqual(['find', 'open', 'alive']);
    expect(outcome?.session).toBe('launched');
  });

  test('uses the same hub path when the inquiry session already exists', async () => {
    const tmux = makeHub({
      panes: [['bdui-inquiry', '%1', 'UI-other', '0']],
      panes_after: [['bdui-inquiry', '%9', BEAD, '0']]
    });
    const { inquiry } = makeInquiry({ tmux });

    await inquiry.onParkedAttempt(parkedInput());

    expect(tmux.names()).toEqual(['find', 'open', 'alive']);
  });

  test('reports the hub start failure', async () => {
    const tmux = makeHub({
      panes: [['dev', '%1', '', '0']],
      panes_after: [['dev', '%1', '', '0']],
      open_error: 'start_failed'
    });
    const { inquiry } = makeInquiry({ tmux });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome?.reason).toBe('launch_failed:exited');
  });

  test('reports launch_failed:exited when the new pane is already gone', async () => {
    const tmux = makeHub({
      panes: [['bdui-inquiry', '%1', '', '0']],
      panes_after: [['bdui-inquiry', '%1', '', '0']]
    });
    const { inquiry } = makeInquiry({ tmux });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'launch_failed:exited'
    });
  });

  test('skips recording a refused launch', async () => {
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      store: { recordInteractiveSession },
      resolveRunner: () => null
    });

    await inquiry.onParkedAttempt(parkedInput());

    expect(recordInteractiveSession).not.toHaveBeenCalled();
  });

  test('keeps the launched outcome when the store rejects a record', async () => {
    const { inquiry } = makeInquiry({
      tmux: launchingHub(),
      store: {
        recordInteractiveSession: () => {
          throw new Error('unavailable');
        }
      }
    });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome?.session).toBe('launched');
  });
});

describe('direction-inquiry liveness', () => {
  test('does not relaunch while a live pane carries the same bead', async () => {
    const tmux = makeHub({ panes: [['bdui-inquiry', '%1', BEAD, '0']] });
    const { inquiry, conversationConfirm } = makeInquiry({ tmux });

    await inquiry.onParkedAttempt(parkedInput());

    expect(tmux.names()).toEqual(['find']);
    expect(conversationConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ session: 'already_running' })
    );
  });

  test('treats a dead pane as no live session and launches', async () => {
    const tmux = makeHub({
      panes: [['bdui-inquiry', '%1', BEAD, '1']],
      panes_after: [['bdui-inquiry', '%9', BEAD, '0']]
    });
    const { inquiry } = makeInquiry({ tmux });

    await inquiry.onParkedAttempt(parkedInput());

    expect(tmux.names()).toContain('open');
  });

  test('refuses to launch when tmux cannot be reached', async () => {
    const tmux = makeHub({ list_code: 1 });
    const { inquiry } = makeInquiry({ tmux });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(tmux.names()).toEqual(['find']);
    expect(outcome?.reason).toBe('mux_unavailable');
  });

  test('refuses to launch when the hub runner throws', async () => {
    const tmux = makeHub({ throw_on: 'find' });
    const { inquiry } = makeInquiry({ tmux });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome?.reason).toBe('launch_failed:session_hub_unavailable');
  });
});

describe('direction-inquiry refusals', () => {
  test('refuses attempt_unavailable without touching tmux', async () => {
    const { inquiry, tmux } = makeInquiry({ readAttempt: async () => null });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(tmux.calls).toHaveLength(0);
    expect(outcome?.reason).toBe('attempt_unavailable');
  });

  test('refuses bd_unavailable without touching tmux', async () => {
    const { inquiry, tmux } = makeInquiry({
      readIssue: async () => {
        throw new Error('bd down');
      }
    });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(tmux.calls).toHaveLength(0);
    expect(outcome?.reason).toBe('bd_unavailable');
  });

  test('refuses launch_failed:codex_not_found when codex is off PATH', async () => {
    const tmux = makeHub({ panes: [['bdui-inquiry', '%1', '', '0']] });
    const { inquiry } = makeInquiry({ tmux, resolveRunner: () => null });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome?.reason).toBe('launch_failed:codex_not_found');
  });
});

describe('direction-inquiry bridge observation', () => {
  test('reports the bridge active on a fresh heartbeat', async () => {
    const tmux = makeHub({ panes: [['bdui-inquiry', '%1', BEAD, '0']] });
    const { inquiry } = makeInquiry({
      tmux,
      statFile: () => ({ mtimeMs: 90_000 }),
      now: () => 100_000
    });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome?.bridge_active).toBe(true);
  });

  test('reports the bridge inactive when the heartbeat cannot be read', async () => {
    const tmux = makeHub({ panes: [['bdui-inquiry', '%1', BEAD, '0']] });
    const { inquiry } = makeInquiry({
      tmux,
      statFile: () => {
        throw new Error('ENOENT');
      }
    });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome?.bridge_active).toBe(false);
  });
});

describe('direction-inquiry concurrency', () => {
  test('serializes concurrent calls for the same bead to one launch', async () => {
    const tmux = makeHub({
      panes: [['bdui-inquiry', '%1', '', '0']],
      panes_after: [['bdui-inquiry', '%9', BEAD, '0']]
    });
    const { inquiry, conversationConfirm } = makeInquiry({ tmux });

    await Promise.all([
      inquiry.onParkedAttempt(parkedInput()),
      inquiry.onParkedAttempt(parkedInput())
    ]);

    expect(tmux.names().filter((n) => n === 'open')).toHaveLength(1);
    expect(conversationConfirm).toHaveBeenCalledTimes(1);
  });
});

describe('direction-inquiry no-throw contract', () => {
  test('resolves when the config read throws', async () => {
    const inquiry = createDirectionInquiry({
      getConfig: () => {
        throw new Error('config exploded');
      },
      bd: { readIssue: async () => issue() },
      notifier: { conversationConfirm: async () => {} },
      readAttempt: async () => attempt(),
      resolveClaude: () => '/bin/claude',
      statFile: () => ({ mtimeMs: 0 }),
      now: () => 0,
      log: () => {}
    });

    const outcome = await inquiry.onParkedAttempt(parkedInput());

    expect(outcome?.reason).toBe('disabled');
  });

  test('resolves when the notifier throws', async () => {
    const inquiry = createDirectionInquiry({
      getConfig: () => ({ worker_direction_inquiry: { enabled: false } }),
      bd: { readIssue: async () => issue() },
      notifier: {
        conversationConfirm: async () => {
          throw new Error('notify exploded');
        }
      },
      readAttempt: async () => attempt(),
      resolveClaude: () => '/bin/claude',
      statFile: () => ({ mtimeMs: 0 }),
      now: () => 0,
      log: () => {}
    });

    await expect(inquiry.onParkedAttempt(parkedInput())).resolves.toMatchObject(
      { reason: 'disabled' }
    );
  });

  test('resolves on a malformed input', async () => {
    const { inquiry } = makeInquiry();

    await expect(
      inquiry.onParkedAttempt(/** @type {any} */ (null))
    ).resolves.toBeUndefined();
    await expect(
      inquiry.onParkedAttempt(/** @type {any} */ ({}))
    ).resolves.toBeUndefined();
  });
});

describe('direction-inquiry probeTmux', () => {
  test('logs that conversation windows are reachable when enabled', async () => {
    const tmux = makeHub({ panes: [['dev', '%1', '', '0']] });
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    const inquiry = createDirectionInquiry({
      getConfig: () => ({ worker_direction_inquiry: { enabled: true } }),
      bd: { readIssue: async () => issue() },
      notifier: {},
      runSessionHub: tmux.runSessionHub,
      resolveClaude: () => '/bin/claude',
      statFile: () => ({ mtimeMs: 0 }),
      now: () => 0,
      log: () => {}
    });

    await inquiry.probeTmux();

    expect(tmux.calls).toEqual([['windows']]);
    expect(printed).toHaveBeenCalledWith(
      'direction_inquiry: conversation windows reachable'
    );
    printed.mockRestore();
  });

  test('warns when the hub cannot list conversation windows', async () => {
    const tmux = makeHub({ list_code: 3 });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const inquiry = createDirectionInquiry({
      getConfig: () => ({ worker_direction_inquiry: { enabled: true } }),
      bd: { readIssue: async () => issue() },
      notifier: {},
      runSessionHub: tmux.runSessionHub,
      resolveClaude: () => '/bin/claude',
      statFile: () => ({ mtimeMs: 0 }),
      now: () => 0,
      log: () => {}
    });

    await inquiry.probeTmux();

    expect(warned).toHaveBeenCalledWith(
      'direction_inquiry: conversation windows unreachable: mux_unavailable'
    );
    warned.mockRestore();
  });

  test('touches nothing when the feature is off', async () => {
    const tmux = makeHub();
    const inquiry = createDirectionInquiry({
      getConfig: () => ({ worker_direction_inquiry: { enabled: false } }),
      bd: { readIssue: async () => issue() },
      notifier: {},
      runSessionHub: tmux.runSessionHub,
      resolveClaude: () => '/bin/claude',
      statFile: () => ({ mtimeMs: 0 }),
      now: () => 0,
      log: () => {}
    });

    await inquiry.probeTmux();

    expect(tmux.calls).toHaveLength(0);
  });
});

describe('direction-inquiry shell quoting', () => {
  test('wraps a plain value in single quotes', () => {
    expect(shellQuote('UI-7uid')).toBe("'UI-7uid'");
  });

  test('escapes an embedded single quote by closing and reopening', () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});

describe('direction-inquiry paused conversation (UI-6kj0)', () => {
  /**
   * @param {Record<string, any>} [over]
   * @returns {any}
   */
  function pausedInput(over = {}) {
    return parkedInput({ awaiting_user: null, paused: true, ...over });
  }

  /** A hub whose click launch confirms the new pane on the third read. */
  const clickHub = () =>
    makeHub({ panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]] });

  /** A paused attempt as the queue store holds it. */
  const pausedAttempt = async () =>
    attempt({ bead_id: BEAD, status: 'paused', cause: null });

  test('fills the paused stop and situation into the first input', async () => {
    const tmux = clickHub();
    const { inquiry } = makeInquiry({ tmux, readAttempt: pausedAttempt });

    await inquiry.launchForClick(pausedInput());

    const expected = fillConversationEntry({
      runtime: 'codex',
      reason: '멈춤 paused',
      situation:
        '사용자가 Worker 실행을 일시정지했다 — 세션이 묻던 질문은 없다',
      worktree: WORKTREE,
      checkout: '/repo'
    });
    expect(tmux.wrapper().endsWith(shellQuote(expected))).toBe(true);
  });

  test('records the paused conversation as an inquiry with its stop label', async () => {
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux: clickHub(),
      readAttempt: pausedAttempt,
      store: { recordInteractiveSession }
    });

    await inquiry.launchForClick(pausedInput());

    expect(recordInteractiveSession).toHaveBeenCalledExactlyOnceWith(
      '/ws',
      expect.objectContaining({
        bead_id: BEAD,
        kind: 'inquiry',
        mode: 'resume',
        session_id: 'codex-sid',
        attempt_id: 'a1',
        conversation: expect.objectContaining({ stop: '멈춤 paused' })
      })
    );
  });

  test('opens the paused conversation with the click placement', async () => {
    const tmux = clickHub();
    const { inquiry } = makeInquiry({ tmux, readAttempt: pausedAttempt });

    const outcome = await inquiry.launchForClick(pausedInput());

    expect(tmux.calls).toContainEqual(['focus', '--pane', '%9']);
    expect(outcome).toMatchObject({
      session: 'launched',
      tmux_session: 'bdui-inquiry'
    });
  });

  test('closes an unrecorded paused window and refuses the click', async () => {
    const tmux = clickHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: pausedAttempt,
      store: { recordInteractiveSession: () => ({ ok: false }) }
    });

    const outcome = await inquiry.launchForClick(pausedInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'record_failed'
    });
    expect(tmux.calls).toContainEqual([
      'close',
      '--marker-option',
      '@bdui_inquiry_bead',
      '--marker-value',
      BEAD,
      '--wait',
      '0'
    ]);
  });

  test('ignores the paused flag on the automatic path', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({ tmux, readAttempt: pausedAttempt });

    const outcome = await inquiry.onParkedAttempt(pausedInput());

    expect(outcome).toBeUndefined();
    expect(tmux.names()).not.toContain('open');
  });

  test('refuses a paused click once a resume spent the pause', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: pausedAttempt,
      attemptSpent: () => true
    });

    const outcome = await inquiry.launchForClick(pausedInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'not_paused'
    });
    expect(tmux.names()).not.toContain('open');
  });

  test('refuses a paused click on an attempt that is no longer paused', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: async () => attempt({ bead_id: BEAD, status: 'running' })
    });

    const outcome = await inquiry.launchForClick(pausedInput());

    expect(outcome.reason).toBe('not_paused');
  });

  test('refuses a click while a resume holds the reservation', async () => {
    const tmux = launchingHub();
    const { inquiry } = makeInquiry({ tmux, readAttempt: pausedAttempt });
    inquiry.reserve(BEAD);

    const outcome = await inquiry.launchForClick(pausedInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'inquiry_in_flight'
    });
  });

  test('refuses a second reservation of the same bead', () => {
    const { inquiry } = makeInquiry();
    inquiry.reserve(BEAD);

    const second = inquiry.reserve(BEAD);

    expect(second).toBe(false);
    expect(inquiry.isInFlight(BEAD)).toBe(true);
  });

  const stoppedAttempt = async () =>
    attempt({
      bead_id: BEAD,
      status: 'waiting',
      cause_detail: { recovery: { reason: 'authority' } }
    });

  test.each(['click', 'automatic'])(
    'refuses the %s conversation of a stop the Worker already continued',
    async (path) => {
      const tmux = clickHub();
      const { inquiry } = makeInquiry({
        tmux,
        readAttempt: stoppedAttempt,
        attemptSpent: () => true
      });

      const outcome =
        path === 'click'
          ? await inquiry.launchForClick(recoveryInput())
          : await inquiry.onParkedAttempt(recoveryInput());

      expect(outcome).toMatchObject({
        session: 'not_launched',
        reason: 'already_resumed'
      });
      expect(tmux.names()).not.toContain('open');
    }
  );

  test('refuses the conversation of a stop whose Worker resume is reserved', async () => {
    const tmux = clickHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: async () => ({
        ...(await stoppedAttempt()),
        resume_reserved: { stop_id: 'a1', at: 1 }
      })
    });

    const outcome = await inquiry.launchForClick(recoveryInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'resume_reserved'
    });
    expect(tmux.names()).not.toContain('open');
  });

  test('refuses a reviewed click when the Worker continued the stop meanwhile', async () => {
    const tmux = clickHub();
    let spent = false;
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: stoppedAttempt,
      attemptSpent: () => spent
    });

    const outcome = await inquiry.launchForClick(
      recoveryInput(),
      /** @type {any} */ (
        async () => {
          spent = true;
          return null;
        }
      )
    );

    expect(outcome.reason).toBe('already_resumed');
    expect(tmux.names()).not.toContain('open');
  });

  test('closes an unrecorded conversation of a stop and refuses the click', async () => {
    const tmux = clickHub();
    const { inquiry } = makeInquiry({
      tmux,
      readAttempt: stoppedAttempt,
      store: { recordInteractiveSession: () => ({ ok: false }) }
    });

    const outcome = await inquiry.launchForClick(recoveryInput());

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'record_failed'
    });
  });

  test('frees the bead when the reservation is released', () => {
    const { inquiry } = makeInquiry();
    inquiry.reserve(BEAD);

    inquiry.release(BEAD);

    expect(inquiry.isInFlight(BEAD)).toBe(false);
  });
});

test('passes a fresh inquiry answer only to the opened window', async () => {
  const tmux = makeHub({
    panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]]
  });
  const { inquiry } = makeInquiry({ tmux, existsSync: () => false });
  const answer = JSON.stringify({ runtime: 'codex', plan: { model: 'self' } });
  const review = vi.fn().mockResolvedValue({ WORKFLOW_SESSION_REVIEW: answer });

  const result = await inquiry.launchForClick(recoveryInput(), review);

  expect(result.mode).toBe('fresh');
  expect(review).toHaveBeenCalledExactlyOnceWith('codex', 'fresh', null);
  expect(tmux.calls.find((args) => args[0] === 'open')).toContain(
    'WORKFLOW_SESSION_REVIEW=' + answer
  );
});

test('fills the negotiated result publisher command in the conversation entry', () => {
  const block = fillConversationEntry(
    {
      runtime: 'codex',
      reason: '멈춤 paused',
      situation: null,
      worktree: null,
      checkout: null,
      result_record_version: 1
    },
    '/test-home'
  );

  expect(block).not.toMatch(/^(워커가 이어감|이 대화에서 마무리|나중에) ·/m);
  expect(block.split('\n').slice(-3)[0]).toBe(
    'python3 "/test-home/.codex/skills/workflow/scripts/workflow-result.py" <handoff|takeover|hold> "<한 줄>"'
  );
});

test.each([true, false])(
  'pins inquiry format with capability available and setting %s',
  async (enabled) => {
    const home_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inquiry-result-'));
    onTestFinished(() => removeTempDir(home_dir));
    vi.stubEnv('XDG_STATE_HOME', home_dir);
    const scripts = path.join(
      home_dir,
      '.codex',
      'skills',
      'workflow',
      'scripts'
    );
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(
      path.join(scripts, 'workflow-result.py'),
      `print('{"result_record_versions":[1],"prerequisite_handoff":true,"prerequisite_check":true}')`
    );
    const tmux = launchingHub();
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux,
      store: { recordInteractiveSession },
      resultRecordEnabled: enabled,
      sessionRefOptions: { ...SESSION_OPTIONS, home_dir }
    });

    await inquiry.onParkedAttempt(recoveryInput());

    const env =
      tmux.calls
        .find((call) => call[0] === 'open')
        ?.filter((_arg, index, args) => args[index - 1] === '--env') ?? [];
    expect(env).toContain('BDUI_FORCE_CALLER=conversation');
    expect(env.includes('WORKFLOW_PREREQUISITE_HANDOFF=1')).toBe(enabled);
    expect(env.includes('WORKFLOW_PREREQUISITE_CHECK=1')).toBe(enabled);
    expect(env.filter((arg) => arg.startsWith('WORKFLOW_RESULT_'))).toEqual(
      enabled
        ? ['WORKFLOW_RESULT_RECORD_VERSION=1', `WORKFLOW_RESULT_ROW=${BEAD}`]
        : []
    );
    expect(recordInteractiveSession).toHaveBeenCalledWith(
      '/ws',
      expect.objectContaining({
        conversation: expect.objectContaining({
          ...(enabled
            ? { prerequisite_handoff: true, prerequisite_check: true }
            : {}),
          result_record_version: enabled ? 1 : null,
          result_record_row: BEAD
        })
      })
    );
  }
);

/** @param {string} program */
function inquiryPublisher(program) {
  const home_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inquiry-publisher-'));
  onTestFinished(() => removeTempDir(home_dir));
  vi.stubEnv('XDG_STATE_HOME', home_dir);
  const scripts = path.join(home_dir, '.codex/skills/workflow/scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, 'workflow-result.py'), program);
  return { ...SESSION_OPTIONS, home_dir };
}

test.each([
  ['a nonzero exit', 'raise SystemExit(2)'],
  ['an empty capability list', `print('{"result_record_versions":[]}')`],
  ['invalid JSON', `print('invalid JSON')`]
])(
  'opens in legacy format when the publisher returns %s',
  async (_reason, program) => {
    const tmux = launchingHub();
    const recordInteractiveSession = vi.fn();
    const { inquiry } = makeInquiry({
      tmux,
      sessionRefOptions: inquiryPublisher(program),
      store: { recordInteractiveSession }
    });

    await inquiry.onParkedAttempt(recoveryInput());

    const args = tmux.calls.find((call) => call[0] === 'open') ?? [];
    expect(args.some((arg) => arg.startsWith('WORKFLOW_RESULT_'))).toBe(false);
    expect(recordInteractiveSession).toHaveBeenCalledWith(
      '/ws',
      expect.objectContaining({
        conversation: expect.objectContaining({
          result_record_version: null,
          result_record_row: BEAD
        })
      })
    );
  }
);

test('recovers no version 1 reservation after reopening a timed-out inquiry in legacy format', async () => {
  const sessionRefOptions = inquiryPublisher(
    `print('{"result_record_versions":[1]}')`
  );
  const timed_out = makeInquiry({
    tmux: makeHub({ open_error: 'timed_out' }),
    sessionRefOptions
  });
  await timed_out.inquiry.onParkedAttempt(recoveryInput());
  expect(recoverConversationOpening('/ws', `${BEAD}:inquiry`)).toMatchObject({
    conversation: { result_record_version: 1 }
  });
  const tmux = launchingHub();
  const legacy = makeInquiry({
    tmux,
    sessionRefOptions,
    resultRecordEnabled: false
  });

  await legacy.inquiry.onParkedAttempt(recoveryInput());

  const args = tmux.calls.find((call) => call[0] === 'open') ?? [];
  expect(args.some((arg) => arg.startsWith('WORKFLOW_RESULT_'))).toBe(false);
  expect(recoverConversationOpening('/ws', `${BEAD}:inquiry`)).toBeNull();
});

test.each([
  ['dead', null, true],
  ['alive', null, false],
  ['unknown', null, false],
  ['unknown_session', 'dead', true],
  ['unknown_session', 'alive', false],
  ['unknown_session', 'unknown', false],
  ['unavailable', null, false]
])(
  'hold-reentry checks manual restore with inspect=%s alive=%s',
  async (inspect, alive, allowed) => {
    const runSessionHub = vi.fn(async (/** @type {string[]} */ args) => {
      if (args[0] === 'inspect') {
        return ['unknown_session', 'unavailable'].includes(String(inspect))
          ? hubReply({ code: inspect }, 2)
          : hubReply({ session_id: 'codex-sid', alive: inspect });
      }
      return hubReply({ alive });
    });
    const launcher = createTmuxLauncher({ runSessionHub });
    const tmux = makeHub({
      panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]]
    });
    const { inquiry } = makeInquiry({
      tmux,
      sessionEnded: launcher.sessionEnded
    });

    const result = await inquiry.launchForClick(recoveryInput());

    expect(result.launched).toBe(allowed);
    expect(runSessionHub.mock.calls).toEqual([
      [['inspect', 'codex-sid']],
      ...(alive ? [[['alive', '--session-id', 'codex-sid']]] : [])
    ]);
    expect(tmux.names().filter((name) => name === 'open')).toHaveLength(
      allowed ? 1 : 0
    );
  }
);

test('hold-reentry reserves a manual Codex reopen even with legacy results', async () => {
  const tmux = makeHub({
    panes_seq: [[], [], [['bdui-inquiry', '%9', BEAD, '0']]]
  });
  const recordInteractiveSession = vi.fn();
  const { inquiry } = makeInquiry({
    tmux,
    resultRecordEnabled: false,
    store: { recordInteractiveSession },
    readAttempt: async () =>
      attempt({
        cause_detail: { conversation: { ended_by: 'hold', launched_at: 1100 } }
      })
  });

  const opened = await inquiry.launchForClick(recoveryInput());

  expect(opened).toMatchObject({
    session: 'launched',
    session_id: 'codex-sid'
  });
  const record = recordInteractiveSession.mock.calls[0][1];
  expect(record.conversation.reentry).toMatchObject({
    round: 1,
    opening_id: record.opening_id
  });
  expect(tmux.wrapper()).toContain('개설 표식: ' + record.opening_id);
  expect(record.exit_requested_at).toBeNull();
});

test('hold-reentry keeps an unconfirmed reopen reserved across another click', async () => {
  const tmux = makeHub({ open_error: 'timed_out' });
  const { inquiry } = makeInquiry({ tmux, resultRecordEnabled: false });

  await inquiry.launchForClick(recoveryInput());
  await inquiry.launchForClick(recoveryInput());

  expect(tmux.names().filter((name) => name === 'open')).toHaveLength(1);
  expect(recoverConversationOpening('/ws', `${BEAD}:inquiry`)).toMatchObject({
    attempt_id: 'a1',
    conversation: { reentry: { round: 1 } }
  });
});

test('directs tool failure diagnosis below the publisher output', async () => {
  const tmux = launchingHub();
  const { inquiry } = makeInquiry({
    tmux,
    sessionRefOptions: inquiryPublisher(
      `print('{"result_record_versions":[1]}')`
    ),
    readAttempt: async () =>
      attempt({ cause_detail: { tool_failure: { record: 2 } } })
  });

  await inquiry.onParkedAttempt(recoveryInput());

  expect(tmux.wrapper()).toContain('hold 발행기 출력 아래');
  expect(tmux.wrapper()).not.toContain('기존 나중에 결과 줄 아래');
});
