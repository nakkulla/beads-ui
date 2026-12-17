import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { accountHash } from '../codex-active-limit.js';
import { providerTargetScope } from './provider-holds.js';
import { SESSION_LANE_PANE_MARKER } from './tmux-launcher.js';

/**
 * @param {string} command
 * @param {string[]} args
 */
async function readJson(command, args) {
  try {
    const { stdout } = await promisify(execFile)(command, args, {
      timeout: 10000
    });
    return JSON.parse(stdout);
  } catch (error) {
    const failure = /** @type {any} */ (error);
    if (!failure.killed && failure.stdout) {
      const result = JSON.parse(failure.stdout);
      if (result.ok === false) {
        return result;
      }
    }
    throw error;
  }
}

export const codexLimitIO = {
  /** @param {string[]} args */
  hub: (args) => readJson(path.join(os.homedir(), 'bin', 'session-hub'), args),
  /**
   * @param {number} pid
   * @param {string} sid
   * @param {number} start
   * @param {number} end
   */
  report: (pid, sid, start, end) =>
    readJson(path.join(os.homedir(), '.local', 'bin', 'codex-live-login'), [
      'rate-limits',
      String(pid),
      sid,
      String(start),
      String(end)
    ])
};

/**
 * @param {object} input
 * @param {typeof codexLimitIO} [input.io]
 * @param {string} input.session_id
 * @param {string} input.pane
 * @param {string} input.bead
 * @param {string} input.file
 * @param {NonNullable<ReturnType<typeof import('./automatic-hub-turn.js').readCodexLimit>>} input.turn
 * @param {()=>Promise<boolean>} input.current
 * @param {()=>import('./queue-store.js').ProviderLimitPolicy} input.policy
 * @param {()=>import('./queue-store.js').Queue['provider_hold']} input.holds
 * @param {string} input.workspace
 * @param {string} input.attempt_id
 * @param {import('../codex-active-limit.js').RecoverLimit} [input.recover]
 * @param {(reason:string)=>void} [input.report]
 */
export async function resumeCodexLimit(input) {
  const { io = codexLimitIO, session_id, pane, bead, file, turn } = input;
  const args = [
    'codex-limit',
    '--session-id',
    session_id,
    '--pane',
    pane,
    '--marker-option',
    SESSION_LANE_PANE_MARKER,
    '--marker-value',
    bead,
    '--turn-id',
    turn.id,
    '--transcript-path',
    file
  ];
  if (input.policy().mode !== 'switch') {
    return '한도 대기 모드';
  }
  if (!input.recover) {
    return '공용 계정 전환 서비스 확인 불가';
  }
  let reason = '실패 요청과 창 소유권 확인 불가';
  try {
    if (!(await input.current())) {
      return '진행 작업·권한 대기 또는 창 소유권 확인 필요';
    }
    const inspect = () => io.hub([...args, '--inspect']);
    const proof = await inspect();
    if (
      !proof.ok ||
      proof.session_id !== session_id ||
      proof.pane !== pane ||
      proof.turn_id !== turn.id ||
      proof.cursor !== turn.size ||
      !Number.isSafeInteger(proof.owner_pid) ||
      proof.owner_pid < 2 ||
      !/^[a-f0-9]{64}$/.test(proof.binding)
    ) {
      return reason;
    }
    reason = '실패 계정 확인 불가';
    const report = () =>
      io.report(
        proof.owner_pid,
        session_id,
        turn.start / 1000,
        turn.end / 1000
      );
    let original = await report();
    if (original.session_id === session_id && !original.turn_account_id) {
      await delay(550);
      original = await report();
    }
    if (original.session_id !== session_id || !original.turn_account_id) {
      return reason;
    }
    if (
      original.application !== 'applied' ||
      !/^[a-f0-9]{64}$/.test(original.account_id) ||
      !/^[a-f0-9]{64}$/.test(original.turn_account_id)
    ) {
      return '활성 로그인과 창 적용 계정 확인 불가';
    }
    const ready = async () => {
      const checked = await inspect();
      return (
        checked.ok &&
        checked.binding === proof.binding &&
        checked.owner_pid === proof.owner_pid &&
        (await input.current())
      );
    };
    reason = '계정 전환 결과 불명';
    const outcome = await input.recover(
      {
        request_id: turn.digest,
        failed_account_id: original.turn_account_id,
        limit_kind: turn.limit_kind,
        ...(turn.resets_at === null
          ? {}
          : { resets_at: Math.ceil(turn.resets_at / 1000) })
      },
      {
        workspace: input.workspace,
        attempt_id: input.attempt_id,
        session_id,
        pane,
        ready,
        policy: input.policy,
        applied_account_id: original.account_id
      }
    );
    if (!('target_account_id' in outcome)) {
      if (outcome.reason === 'list_unavailable') {
        return { pending: '계정 목록 조회 실패' };
      }
      return outcome.status === 'unknown'
        ? reason
        : '공용 전환 보류 · 가용 계정 또는 전환 조건 확인 필요 (' +
            outcome.reason +
            ')';
    }
    const target = outcome.target_account_id;
    reason = '대상 계정 적용 확인 불가';
    for (let i = 0; i < 6; i++) {
      const applied = await report();
      if (
        applied.session_id === session_id &&
        applied.application === 'applied' &&
        applied.account_id === target
      ) {
        const checked = await ready();
        const policy = input.policy();
        const held = input.holds().codex?.targets ?? [];
        if (
          !checked ||
          policy.mode !== 'switch' ||
          !policy.accounts.some((key) => accountHash(key) === target) ||
          held.some(
            (row) =>
              providerTargetScope(row) !== 'account' ||
              (row.account && accountHash(row.account) === target)
          )
        ) {
          return '실패 요청 또는 전환 조건 변경';
        }
        input.report?.('login_applied');
        reason = '재개 결과 불명';
        const result = await io.hub([
          ...args,
          '--resume',
          proof.binding,
          '--account-id',
          target
        ]);
        if (
          result.ok &&
          result.delivered === true &&
          result.outcome === 'delivered'
        ) {
          input.report?.('resumed');
          return '';
        }
        if (result.outcome === 'refused') {
          return result.paste_attempted
            ? '제출 중단 · 입력란에 초안이 남았을 수 있음'
            : result.code === 'modal_blocked'
              ? '증액·권한 창 또는 입력 대기 상태 확인 필요'
              : '창 또는 실패 요청 변경으로 재개 거부';
        }
        return reason;
      }
      if (applied.account_id !== original.account_id) {
        break;
      }
      await delay(500);
    }
    return reason;
  } catch {
    return reason;
  }
}
