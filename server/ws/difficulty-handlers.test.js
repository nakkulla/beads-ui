import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  assembleMonitorPipeline,
  assembleWorkerQueue,
  splitMonitorPipeline,
  splitWorkerQueue
} from '../../app/data/keyed-patch.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { normalizeIssueList } from '../list-adapters.js';
import { sharedVisibleWorkspacesStore } from '../visible-workspaces-store.js';
import { installation } from '../worker/difficulty.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';
import {
  difficultyProjection,
  handleDifficulty
} from './difficulty-handlers.js';
import { buildMonitorPipeline } from './monitor-handlers.js';

const REVISION = 'b'.repeat(40);
const shared = { version: 1, owner: 'design', origin: 'A-1', task: 'execute' };
const proposal = {
  id: 'a'.repeat(32),
  source: 'jev',
  model: 'test-model',
  at: '2026-12-15T00:00:00Z',
  revision: REVISION,
  rubric_version: 1,
  status: 'rated',
  scores: {
    requirements: 0,
    diagnosis: 0,
    impact: 1,
    state: 0,
    verification: 0,
    failure: 0
  },
  floors: [],
  total: 1,
  reason: 'Covered by tests',
  grade: 'simple'
};
const pending = {
  ...proposal,
  status: 'pending',
  grade: null,
  total: null,
  scores: { ...proposal.scores, impact: null }
};
let root_dir = '';
/** @type {any} */
let issue;
const sendToProvider = vi.fn();
const resolveMember = vi.fn();
const write = vi.fn();
const readSettings = vi.fn();
const readSnapshot = vi.fn();
const showIssue = vi.fn();
const listWorkspaces = vi.fn();
vi.mock('node:child_process', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  execFile: (
    /** @type {string} */ command,
    /** @type {string[]} */ args,
    /** @type {any} */ opts,
    /** @type {any} */ callback
  ) => {
    if (command !== 'python3' || args[1] !== 'jev') {
      throw Error('unexpected command');
    }
    return {
      stdin: {
        on() {},
        end(/** @type {string} */ data) {
          callback(null, JSON.stringify(sendToProvider(JSON.parse(data))));
        }
      }
    };
  }
}));
vi.mock('../workspace-snapshot-runtime.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  requestWorkspaceSnapshot: (/** @type {string} */ root) => readSnapshot(root),
  signalWorkspaceSnapshotMutation: () => {}
}));
vi.mock('../registry-watcher.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  getAvailableWorkspaces: (/** @type {any} */ options) =>
    listWorkspaces(options)
}));
vi.mock('../worker/shared-spec.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  resolveSharedSpec: () => resolveMember()
}));
vi.mock('../bd-effect-gate.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  requireBdJsonCapabilityForWorkspace: async () => ({ ok: true })
}));
vi.mock('./refresh.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  scheduleListRefresh: () => {}
}));
vi.mock('./context.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  kvGetJsonAtRoot: (/** @type {string} */ root) => readSettings(root),
  runBdJsonProjectedInWorkspace: async (
    /** @type {any} */ ws,
    /** @type {string} */ kind,
    /** @type {string[]} */ args
  ) => ({
    ok: true,
    data: {
      ...structuredClone(showIssue(args[1])),
      dependencies: [],
      dependents: [],
      updated_at: '2026-12-15T09:00:00+09:00'
    }
  }),
  runBdInWorkspace: async (
    /** @type {any} */ ws,
    /** @type {string[]} */ args
  ) => {
    write(args);
    for (const [index, arg] of args.entries()) {
      if (arg === '--set-metadata-json') {
        const pair = args[index + 1];
        const sep = pair.indexOf('=');
        issue.metadata[pair.slice(0, sep)] = JSON.parse(pair.slice(sep + 1));
      } else if (arg === '--unset-metadata') {
        delete issue.metadata[args[index + 1]];
      }
    }
    return { code: 0 };
  }
}));
beforeEach(() => {
  root_dir = mkdtempSync(join(tmpdir(), 'difficulty-ws-'));
  vi.stubEnv('XDG_STATE_HOME', root_dir);
  __resetWorkerRuntimeForTest();
  issue = {
    id: 'B-1',
    title: 'Add a list',
    issue_type: 'task',
    priority: 1,
    status: 'open',
    updated_at: '2026-12-15T00:00:00Z',
    metadata: { route: 'spec_backed', shared_spec: shared }
  };
  resolveMember.mockReset().mockResolvedValue({ revision: REVISION });
  readSettings
    .mockReset()
    .mockResolvedValue({ ok: true, value: { schema: 1 } });
  readSnapshot.mockReset().mockImplementation(async () => ({
    ok: true,
    snapshot: { all: normalizeIssueList([structuredClone(issue)]) }
  }));
  listWorkspaces
    .mockReset()
    .mockReturnValue([{ path: root_dir }, { path: join(root_dir, 'other') }]);
  showIssue.mockReset().mockImplementation(() => issue);
  sendToProvider
    .mockReset()
    .mockReturnValue({ status: 'rated', record: proposal });
  write.mockReset();
});
afterEach(() => {
  sharedVisibleWorkspacesStore().__clearCacheForTest();
  __resetWorkerRuntimeForTest();
  vi.unstubAllEnvs();
  removeTempDir(root_dir);
});
/** @param {any} payload */
async function response(payload) {
  /** @type {any} */
  let reply;
  const ws = /** @type {any} */ ({
    OPEN: 1,
    readyState: 1,
    send(/** @type {string} */ body) {
      reply = JSON.parse(body);
    }
  });
  await handleDifficulty(ws, {
    id: 'job',
    type: payload.action ? 'difficulty-action' : 'difficulty-preview',
    payload: 'stage' in payload ? payload : { root_dir, ...payload }
  });
  return reply;
}
/** @param {any} payload */
async function request(payload = {}) {
  const reply = await response(payload);
  expect(reply.ok).toBe(true);
  return reply.payload;
}
/** @param {any} row
 * @param {string} [request_id] */
function submit(row, request_id = 'bulk') {
  return request({
    action: 'submit',
    bulk: 'worker',
    id: row.id,
    version: row.version,
    request_id,
    confirmed: true,
    fields: { summary: 'client override' }
  });
}

test('keeps verified classifications alongside the title and requested work', async () => {
  issue.description =
    '## 목표\n빈 목록 안내 추가\n## 검증\n단위 검사\n## 위험\n정렬 오류';
  issue.metadata.issue_difficulty = {
    schema_version: 1,
    current: {
      ...proposal,
      classification: {
        work: ['visual_acceptance'],
        verification: 'judgment',
        risks: ['authorization'],
        deliverable: 'change'
      }
    },
    history: []
  };

  const [first, again] = await Promise.all([
    request({ id: issue.id }),
    request({ id: issue.id })
  ]);

  const fields = first.groups[0].rows[0].fields;
  expect(fields).toMatchObject({
    summary: expect.stringContaining('visual_acceptance'),
    verification: expect.stringContaining('judgment'),
    risks: expect.stringContaining('authorization')
  });
  expect(fields.summary).toContain(issue.title);
  expect(fields.summary).toContain('빈 목록 안내 추가');
  expect(fields.summary).toContain('change');
  expect(fields.verification).toBe('judgment');
  expect(fields.risks).toBe('authorization');
  expect(again.groups[0].rows[0].fields).toEqual(fields);
  expect(sendToProvider).not.toHaveBeenCalled();
});

test('uses identical free text evidence in bulk, individual and confirmed submissions', async () => {
  issue.title = '탭 이동 수정';
  issue.description =
    '키보드로 탭을 전환한다.\napply(value)와 https://example.org/guide 참고';

  const row = (await request()).groups[0].rows[0];
  const detail = (await request({ id: issue.id })).groups[0].rows[0];
  await submit(row);

  expect(row.fields.summary).toContain(issue.title);
  expect(row.fields.summary).toContain('키보드로 탭을 전환한다.');
  expect(row.fields.summary).toContain(
    'apply(value)와 https://example.org/guide'
  );
  expect(row.fields).toMatchObject({
    verification: '검증 조건 미상',
    risks: '위험 미상'
  });
  expect(detail.fields).toEqual(row.fields);
  expect(sendToProvider).toHaveBeenCalledWith(
    expect.objectContaining({ fields: row.fields })
  );
});

test('prioritizes the requested change and keeps every field printable within its code point budget', async () => {
  issue.title = '제목🧭'.repeat(600);
  issue.description = [
    '## 배경',
    '배경'.repeat(800),
    '## 요청',
    '- 변경 내용\u0000\u200b수정' + '😀'.repeat(1200),
    '## 검증 조건',
    '단위 검사' + '🧪'.repeat(601),
    '위험: 권한 누락' + '손'.repeat(601)
  ].join('\n');

  const { fields } = (await request()).groups[0].rows[0];

  expect(fields.summary).toContain('제목🧭');
  expect(fields.summary).toContain('변경 내용');
  expect(fields.verification).toContain('단위 검사');
  expect(fields.risks).toContain('권한 누락');
  expect(
    Object.values(fields).map((value) => Array.from(String(value)).length)
  ).toEqual([1200, 600, 600]);
  if (!installation) {
    throw Error('missing difficulty projection');
  }
  expect(
    execFileSync(
      'python3',
      [
        '-B',
        '-c',
        [
          'import json,runpy,sys',
          'tool=runpy.run_path(sys.argv[1])',
          'fields=json.load(sys.stdin)',
          'for key,limit in tool["CONTRACT"]["request"]["fields"].items():',
          '    tool["safe_text"](fields[key],limit)',
          'print("ok")'
        ].join('\n'),
        installation.tool
      ],
      { input: JSON.stringify(fields), encoding: 'utf8' }
    ).trim()
  ).toBe('ok');
});

test('removes a bare credential reference while keeping the surrounding work sendable', async () => {
  issue.title = '자격 증명 참조 op://';
  issue.description = '입력 안내를 수정한다.';

  const row = (await request()).groups[0].rows[0];
  await submit(row);

  expect(row.fields.summary).toContain('자격 증명 참조');
  expect(row.fields.summary).toContain('입력 안내를 수정한다.');
  expect(row.fields.summary).not.toContain('op://');
  expect(sendToProvider).toHaveBeenCalledWith(
    expect.objectContaining({ fields: row.fields })
  );
});

test('removes credentials and identifying details before clipping while retaining independent work', async () => {
  issue.title = '로그인 수정 token="PRIVATE alpha"';
  issue.description = [
    '## 변경 내용',
    '로그인 경로 정리 https://user:PRIVATE@example.org/path',
    'https://example.com/file?signature=PRIVATE&extra=PRIVATE',
    'https://discord.com/api/webhooks/123/PRIVATEabcdefghijklmnopqrst',
    'PRIVATE@example.org 010-1234-5678 901230-1234567',
    '(/Users/PRIVATE/dev) ~/PRIVATE/dir /home/PRIVATE/source',
    'Authorization: Basic PRIVATE',
    'op://vault/PRIVATE/key',
    'ghp_PRIVATE',
    '-----BEGIN RSA PRIVATE KEY-----',
    'PRIVATE1',
    'PRIVATE2',
    '-----END RSA PRIVATE KEY-----',
    '안전한 설명 유지',
    '## 검증',
    '접근 확인 Bearer PRIVATE',
    '## 위험',
    '접근 오류',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'PRIVATE'.repeat(500)
  ].join('\n');

  const { fields } = (await request()).groups[0].rows[0];

  expect(fields.summary).toContain('로그인 수정');
  expect(fields.summary).toContain('로그인 경로 정리');
  expect(fields.summary).toContain('안전한 설명 유지');
  expect(fields.verification).toContain('접근 확인');
  expect(fields.risks).toContain('접근 오류');
  expect(JSON.stringify(fields)).not.toMatch(
    /PRIVATE|alpha|1234|5678|901230|\/Users\/|\/home\/|~\/|example\.org/u
  );
});

test.each([
  ['passphrase', '비밀번호: 긴 비밀 문장'],
  ['backticks', 'api_key=`PRIVATE 비밀 문장`'],
  ['password alias', '관리자 암호: PRIVATE'],
  ['fullwidth colon', '비밀번호：PRIVATE'],
  ['one-time password', 'OTP: 123456'],
  ['verification code', '인증번호: 123456'],
  [
    'secret block',
    '-----BEGIN SECRET-----\nPRIVATE\n비밀 문장\n-----END SECRET-----'
  ],
  ['multiline assignment', 'api_key: `PRIVATE\n비밀 문장`'],
  ['separate value line', 'api_key:\n`PRIVATE\n비밀 문장`'],
  ['credential URL', 'api_key=https://example.org?token=PRIVATE'],
  ['indented assignment', '비밀번호： |\n  PRIVATE\n  비밀 문장']
])(
  'removes %s from every field without dropping independent technical evidence',
  async (_, secret) => {
    issue.title = '로그인 수정 ' + secret;
    issue.description = [
      '## 요청',
      'OTP 입력 개선',
      secret,
      '비밀번호 재설정 링크 유지',
      '## 검증',
      '인증번호 확인',
      secret,
      '## 위험',
      '암호 갱신 실패',
      secret
    ].join('\n');

    const row = (await request()).groups[0].rows[0];
    await submit(row);

    expect(row.fields.summary).toContain('로그인 수정');
    expect(row.fields.summary).toContain('OTP 입력 개선');
    expect(row.fields.summary).toContain('비밀번호 재설정 링크 유지');
    expect(row.fields.verification).toBe('인증번호 확인');
    expect(row.fields.risks).toBe('암호 갱신 실패');
    expect(JSON.stringify([row.title, row.fields])).not.toMatch(
      /PRIVATE|123456|긴|비밀 문장/u
    );
    expect(sendToProvider).toHaveBeenCalledWith(
      expect.objectContaining({ fields: row.fields })
    );
  }
);

test('discards an unclosed block before clipping and preserves complete sentences outside quoted values', async () => {
  issue.title = '목록 복원';
  issue.description = [
    'api_key=`PRIVATE https://example.org?token=PRIVATE 비밀 문장` 다음 탭을 복원한다.',
    '검증: 세션 복귀 확인',
    '위험: 저장 실패',
    '-----BEGIN SECRET-----',
    'PRIVATE'.repeat(300)
  ].join('\n');

  const row = (await request()).groups[0].rows[0];

  expect(row.fields.summary).toContain('다음 탭을 복원한다.');
  expect(row.fields.verification).toBe('세션 복귀 확인');
  expect(row.fields.risks).toBe('저장 실패');
  expect(JSON.stringify(row.fields)).not.toMatch(
    /PRIVATE|비밀 문장|BEGIN SECRET/u
  );
});

test.each([
  ['', ''],
  [
    '[redacted]',
    '## 요청\n작업 미상 · 산출물 미상\n## 검증\n검증 조건 미상\n## 위험\n위험 미상'
  ],
  ['token=PRIVATE', '-----BEGIN PRIVATE KEY-----\nPRIVATE\nPRIVATE'],
  ['관리자 암호: PRIVATE', '-----BEGIN SECRET-----\nPRIVATE\nPRIVATE'],
  ['OTP: 123456', 'api_key=`PRIVATE\n비밀 문장'],
  ['  ', '## 목표\n- TBD\n## scope\n[가림]'],
  ['   ', '## 검증\n테스트 실행\n## 위험\n권한 오류']
])(
  'withholds rows without usable task evidence (%s, %s)',
  async (title, description) => {
    Object.assign(issue, { title, description });

    const row = (await request()).groups[0].rows[0];
    await submit(row);

    expect(row).toMatchObject({
      fields: null,
      exclusion: 'insufficient_evidence'
    });
    expect(sendToProvider).not.toHaveBeenCalled();
  }
);

test('uses body-only work and keeps a verified work classification when the title is private', async () => {
  issue.title = 'password=PRIVATE';
  issue.description = '## 요청\n체크박스 추가';

  const original = (await request()).groups[0].rows[0];
  issue.description = '';
  issue.metadata.issue_difficulty = {
    schema_version: 1,
    current: { ...pending, classification: { work: ['fixed_change'] } },
    history: []
  };
  const classified = (await request()).groups[0].rows[0];

  expect(original.fields.summary).toBe('체크박스 추가');
  expect(classified.fields.summary).toContain('fixed_change');
});

test.each([
  [{ protected: true }, 'protected_change'],
  [{ transmission_allowed: false }, 'transmission_denied']
])(
  'excludes a restricted row before calling the tool (%s)',
  async (flags, exclusion) => {
    Object.assign(issue.metadata, flags);

    const row = (await request()).groups[0].rows[0];
    await submit(row);

    expect(row).toMatchObject({ fields: null, exclusion });
    expect(sendToProvider).not.toHaveBeenCalled();
  }
);

test('keeps tool refusal separate from successful independent submissions', async () => {
  sendToProvider.mockReturnValueOnce({
    status: 'failed',
    reason: 'unsafe_or_invalid_text'
  });
  const first = (await request()).groups[0].rows[0];

  const rejection = await submit(first);
  issue.id = 'B-2';
  const next = await submit((await request()).groups[0].rows[0]);

  expect(rejection).toEqual({
    status: 'failed',
    reason: 'unsafe_or_invalid_text'
  });
  expect(next.status).toBe('rated');
});

test('skips hidden roots before monitor preview reads while keeping the current worker and policy scope', async () => {
  const other = join(root_dir, 'other');
  sharedVisibleWorkspacesStore().setVisibility(root_dir, false);

  const monitor = await request({ all: true });

  expect(readSettings.mock.calls).toEqual([[other]]);
  expect(readSnapshot.mock.calls).toEqual([[other]]);
  expect(monitor.groups).toMatchObject([{ root_dir: other }]);
  expect((await request()).groups).toMatchObject([{ root_dir }]);
  expect((await request({ all: true, policy: true })).groups).toMatchObject([
    { root_dir, policy: {} },
    { root_dir: other, policy: {} }
  ]);
  expect(sendToProvider).not.toHaveBeenCalled();
});
const ROOTS = { all: true, stage: 'roots' };
const GROUP = { all: true, stage: 'group' };

test('lists distinct visible monitor roots in registry order without reading issues or settings', async () => {
  const first = join(root_dir, 'z');
  const second = join(root_dir, 'a');
  listWorkspaces.mockReturnValue([
    { path: first },
    { path: root_dir },
    { path: second },
    { path: first + '/' }
  ]);
  sharedVisibleWorkspacesStore().setVisibility(root_dir, false);

  const preview = await request(ROOTS);

  expect(preview).toEqual({ roots: [first, second] });
  expect(readSettings).not.toHaveBeenCalled();
  expect(readSnapshot).not.toHaveBeenCalled();
  expect(resolveMember).not.toHaveBeenCalled();
  expect(sendToProvider).not.toHaveBeenCalled();
});

test('distinguishes an unreadable registry from a successful empty root list', async () => {
  listWorkspaces
    .mockImplementationOnce(({ strict }) => {
      if (strict) {
        throw Error('unavailable');
      }
      return [];
    })
    .mockReturnValue([]);

  const failure = await response(ROOTS);
  const empty = await request(ROOTS);

  expect(failure.ok).toBe(false);
  expect(empty).toEqual({ roots: [] });
});

test('rejects invalid monitor stages before any workspace read', async () => {
  const invalid = [
    { stage: 'roots' },
    { ...ROOTS, stage: 'other' },
    { ...ROOTS, id: issue.id },
    { ...ROOTS, root_dir },
    { ...GROUP, root_dir, all: false },
    { ...GROUP, root_dir, policy: false },
    GROUP,
    { ...GROUP, root_dir: 'relative' }
  ];

  const replies = await Promise.all(invalid.map(response));

  expect(replies.every((reply) => !reply.ok)).toBe(true);
  expect(readSettings).not.toHaveBeenCalled();
  expect(readSnapshot).not.toHaveBeenCalled();
});

test.each(['hide', 'unregister'])(
  'withholds rows when access changes during a group read (%s)',
  async (change) => {
    readSnapshot.mockImplementationOnce(async () => {
      if (change === 'hide') {
        sharedVisibleWorkspacesStore().setVisibility(root_dir, false);
      } else {
        listWorkspaces.mockReturnValue([]);
      }
      return { ok: true, snapshot: { all: [issue] } };
    });

    const first = await request({ ...GROUP, root_dir });
    const again = await request({ ...GROUP, root_dir });

    expect(first).toEqual({ groups: [{ root_dir, error: 'denied' }] });
    expect(again).toEqual(first);
    expect(readSettings.mock.calls).toEqual([[root_dir]]);
    expect(readSnapshot.mock.calls).toEqual([[root_dir]]);
    expect(sendToProvider).not.toHaveBeenCalled();
  }
);

test('refuses a stale snapshot for the requested group alone', async () => {
  readSnapshot.mockResolvedValue({
    ok: true,
    stale: true,
    snapshot: { all: [issue] }
  });

  const preview = await request({ ...GROUP, root_dir });

  expect(preview).toEqual({ groups: [{ root_dir, error: 'read_error' }] });
  expect(resolveMember).not.toHaveBeenCalled();
});

test('resolves pending revisions once while skipping final and manual ratings and keeping seven unsaved results eligible', async () => {
  const unrated = Array.from({ length: 7 }, (_, index) => ({
    ...issue,
    id: 'B-' + (index + 1),
    metadata: {},
    status: index ? 'open' : 'in_progress'
  }));
  const existing = [
    proposal,
    { ...proposal, revision: 'c'.repeat(40) },
    pending,
    { ...pending, revision: 'c'.repeat(40) }
  ];
  const manual = {
    schema_version: 1,
    id: proposal.id,
    at: proposal.at,
    revision: REVISION,
    source: 'manual',
    grade: 'expert'
  };
  const all = normalizeIssueList([
    ...unrated,
    unrated[0],
    ...existing.map((current, index) => ({
      ...issue,
      id: 'R-' + index,
      metadata: {
        ...issue.metadata,
        issue_difficulty: { schema_version: 1, current, history: [] }
      }
    })),
    {
      ...issue,
      id: 'M-1',
      metadata: {
        ...issue.metadata,
        difficulty_manual: manual,
        issue_difficulty: { schema_version: 1, current: pending, history: [] }
      }
    },
    { ...issue, id: 'C-1', status: 'closed' }
  ]);
  readSnapshot.mockResolvedValue({ ok: true, snapshot: { all } });
  showIssue.mockImplementation((id) => all.find((item) => item.id === id));
  sendToProvider.mockImplementation(({ revision }) => ({
    status: 'pending',
    record: { ...pending, revision }
  }));

  const preview = await request();

  expect(readSnapshot).toHaveBeenCalledTimes(1);
  expect(showIssue).not.toHaveBeenCalled();
  expect(resolveMember).toHaveBeenCalledTimes(2);
  const rows = preview.groups[0].rows;
  expect(rows).toMatchObject([
    ...unrated.map(({ id }) => ({
      id,
      difficulty: { status: 'unrated' },
      editable: true
    })),
    { id: 'R-2', difficulty: { status: 'pending' }, editable: true },
    { id: 'R-3', difficulty: { status: 'stale' }, fields: null }
  ]);
  const monitor = await request({ all: true });
  const { roots } = await request(ROOTS);
  resolveMember.mockClear();
  const staged = await Promise.all(
    roots.map((/** @type {string} */ root_dir) =>
      request({ ...GROUP, root_dir })
    )
  );

  expect(staged.flatMap(({ groups }) => groups)).toEqual(monitor.groups);
  expect(resolveMember).toHaveBeenCalledTimes(2 * roots.length);
  expect(sendToProvider).not.toHaveBeenCalled();
  for (const { id, version } of rows) {
    await submit({ id, version });
  }
  expect(sendToProvider.mock.calls.map(([body]) => body.issue_id)).toEqual([
    ...unrated.map(({ id }) => id),
    'R-2'
  ]);
  expect(write).not.toHaveBeenCalled();
});

test('rejects an ungraded reply from an older tool and only applies a new confirmed grade', async () => {
  issue.metadata.issue_difficulty = {
    schema_version: 1,
    current: pending,
    history: []
  };
  sendToProvider.mockReturnValueOnce({ status: 'pending', record: pending });
  const row = (await request()).groups[0].rows[0];

  const first = await submit(row, 'one');
  const duplicate = await submit(row, 'one');
  const restored = await request({
    ...row,
    action: 'lookup',
    request_id: 'one'
  });
  const rejected = await request({
    ...row,
    action: 'apply',
    request_id: 'one'
  });
  const second = await submit((await request()).groups[0].rows[0], 'two');

  expect(row.difficulty.status).toBe('pending');
  for (const result of [first, duplicate, restored]) {
    expect(result).toEqual({ status: 'failed', reason: 'missing_grade' });
  }
  expect(rejected.status).not.toBe('applied');
  expect(second).toMatchObject({ status: 'rated', record: proposal });
  expect(sendToProvider.mock.calls.map(([body]) => body.request_id)).toEqual([
    'one',
    'two'
  ]);
  expect(sendToProvider.mock.calls[0][0].fields).toEqual(
    sendToProvider.mock.calls[1][0].fields
  );
  expect(write).not.toHaveBeenCalled();
  const applied = await request({
    ...row,
    action: 'apply',
    request_id: 'two',
    bulk: 'worker'
  });
  expect(applied.status).toBe('applied');
  expect(issue.metadata.issue_difficulty).toEqual({
    schema_version: 1,
    current: proposal,
    history: [pending]
  });
  expect(write).toHaveBeenCalledTimes(1);
});

test.each([
  'summary',
  'revision',
  'settings',
  'protection',
  'status',
  'permission'
])('rechecks %s before confirmation takes effect', async (field) => {
  const row = (await request()).groups[0].rows[0];
  if (field === 'summary') {
    issue.description = '달라진 본문';
  } else if (field === 'revision') {
    resolveMember.mockResolvedValue({ revision: 'c'.repeat(40) });
  } else if (field === 'settings') {
    getWorkerRuntime().queueStore.setDifficultyPolicy(root_dir, 0, {
      mode: 'effort'
    });
  } else if (field === 'protection') {
    issue.protected = true;
  } else if (field === 'status') {
    issue.status = 'closed';
  } else {
    listWorkspaces.mockReturnValue([]);
  }

  const result = await submit(row);

  expect(result.status).toBe(field === 'permission' ? 'denied' : 'changed');
  expect(sendToProvider).not.toHaveBeenCalled();
});
test('reports unreadable ratings without probing them or losing other visible workspaces', async () => {
  issue.metadata.issue_difficulty = { schema_version: 1, current: null };
  readSnapshot.mockResolvedValueOnce({ ok: false });

  const preview = await request({ all: true });

  expect(preview.groups).toMatchObject([
    { root_dir, error: 'read_error' },
    {
      rows: [
        {
          id: issue.id,
          difficulty: { status: 'read_error' },
          fields: null,
          editable: false
        }
      ]
    }
  ]);
  expect(resolveMember).not.toHaveBeenCalled();
  expect(sendToProvider).not.toHaveBeenCalled();
});
test('denies monitor submission when the workspace was hidden after preview', async () => {
  const first = (await request({ all: true })).groups[0].rows[0];
  sharedVisibleWorkspacesStore().setVisibility(root_dir, false);

  const result = await request({
    action: 'submit',
    bulk: 'monitor',
    confirmed: true,
    id: issue.id,
    request_id: 'hidden',
    version: first.version
  });

  expect(result.status).toBe('denied');
  expect(sendToProvider).not.toHaveBeenCalled();
});
test('rejects bulk rerating even with a matching individual preview version', async () => {
  issue.metadata.issue_difficulty = {
    schema_version: 1,
    current: proposal,
    history: []
  };
  const row = (await request({ id: issue.id })).groups[0].rows[0];

  const result = await request({
    action: 'submit',
    bulk: 'worker',
    confirmed: true,
    id: issue.id,
    request_id: 'bulk',
    version: row.version
  });

  expect(result.status).toBe('failed');
  expect(sendToProvider).not.toHaveBeenCalled();
});
test('lets a verified shared member preview, pin and replace a rating through projected list and show replies', async () => {
  const first = (await request()).groups[0].rows[0];
  expect(first.revision).toBe(REVISION);
  expect(first.fields.summary).toBe(issue.title);
  expect(first.fields.verification).toContain('미상');
  expect(sendToProvider).not.toHaveBeenCalled();
  const pin = await request({
    action: 'manual',
    grade: 'expert',
    id: issue.id,
    version: first.version,
    request_id: 'manual'
  });
  const second = (await request({ id: issue.id })).groups[0].rows[0];
  const target = {
    id: issue.id,
    request_id: 'rate',
    replace_manual: true,
    version: second.version
  };

  const result = await request({
    ...target,
    action: 'submit',
    confirmed: true
  });
  const applied = await request({ ...target, action: 'apply' });

  expect(pin.status).toBe('applied');
  expect(second.difficulty.rating_source).toBe('manual');
  expect(result.proposed.grade).toBe('simple');
  expect(applied.status).toBe('applied');
  expect(issue.metadata.issue_difficulty.current).toEqual(proposal);
  expect(issue.metadata.difficulty_manual).toBeUndefined();
  expect(write).toHaveBeenCalledTimes(2);
  expect(sendToProvider).toHaveBeenCalledTimes(1);
});
test('withholds unverified shared targets without losing independent preview rows', async () => {
  resolveMember.mockRejectedValue(Error('unverified'));

  const preview = await request();

  expect(preview.groups[0].rows[0]).toMatchObject({
    editable: false,
    fields: null
  });
  expect(sendToProvider).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});
test('preserves verified member assignment and execution records in worker and monitor wire formats without probes', () => {
  issue.metadata.issue_difficulty = {
    schema_version: 1,
    current: proposal,
    history: []
  };
  issue.shared_group = {
    shared_spec_version: 1,
    origin: 'A-1',
    owner: 'design',
    revision: REVISION,
    members: [
      {
        id: 'B-1',
        anchor: 'execute',
        revision: REVISION,
        status: 'open',
        reason: ''
      }
    ]
  };
  const base = getWorkerRuntime().queueStore.snapshot(root_dir);
  const projection = difficultyProjection(root_dir, base, [issue]);
  const queue = {
    ...base,
    ...projection,
    queue: [{ bead_id: issue.id }],
    attempts: {
      old: {
        attempt_id: 'old',
        bead_id: issue.id,
        status: 'completed',
        difficulty: { source: 'manual' }
      }
    }
  };
  const workspaces = buildMonitorPipeline({
    listWorkspaces: () => [{ path: root_dir }],
    listHidden: () => [],
    snapshotFor: () => queue,
    titleCache: () => null,
    runnableFor: () => [],
    sessionActiveFor: () => [],
    deferredFor: () => []
  });
  const worker = assembleWorkerQueue(splitWorkerQueue({ root_dir, queue }));
  const monitor = assembleMonitorPipeline(
    splitMonitorPipeline({ workspaces, workspaces_state: [] })
  );

  for (const row of [worker.queue, monitor.workspaces[0]]) {
    expect(JSON.parse(JSON.stringify(row))).toMatchObject({
      difficulty_supported: true,
      difficulty_assignments: {
        'B-1': { grade: 'simple', rating_source: 'jev' }
      },
      attempts: { old: { difficulty: { source: 'manual' } } }
    });
  }
  expect(resolveMember).not.toHaveBeenCalled();
});
