import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  acquireSwitchLock,
  createAccountSwitchRunner,
  performAccountSwitch,
  releaseSwitchLock
} from '../routes/account-switch.js';
import { invalidateCache, listAccountsFresh } from '../routes/codex-usage.js';
import {
  selectCodexSwitchCandidate,
  workspaceIdOf
} from './codex-switch-candidate.js';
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
  list: () => listAccountsFresh(),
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
    ]),
  /** @param {number} number */
  switchAccount: (number) =>
    performAccountSwitch({
      provider: 'codex',
      account_number: number,
      runSwitch: createAccountSwitchRunner({ provider: 'codex' }),
      invalidateUsageCache: invalidateCache
    })
};

/** Match the guardian's Python json.dumps((user, workspace)) encoding.
 *
 * @param {string} key
 */
function accountHash(key) {
  const parts = key.split('::');
  if (parts.length !== 2 || parts.some((part) => !part.trim())) {
    return null;
  }
  const encoded = parts
    .map((part) => JSON.stringify(part))
    .join(', ')
    .replace(
      /[\u007f-\uffff]/g,
      (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
    );
  return createHash('sha256')
    .update('[' + encoded + ']')
    .digest('hex');
}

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
 * @param {import('./codex-switch-candidate.js').CreditLedger} [input.credit]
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
  if (!acquireSwitchLock('codex')) {
    return '다른 계정 전환 진행 중';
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
    const listed = await io.list().catch(() => null);
    if (!listed?.ok) {
      return { pending: '계정 목록 조회 실패' };
    }
    const { accounts, active_key } = listed;
    const failed = accounts.filter(
      (row) => accountHash(row.key) === original.turn_account_id
    );
    if (failed.length !== 1) {
      return reason;
    }
    const from = failed[0].key;
    const active_row = accounts.find((row) => row.key === active_key);
    if (
      !active_key ||
      !accountHash(active_key) ||
      accounts.filter((row) => row.key === active_key).length !== 1 ||
      original.application !== 'applied' ||
      original.account_id !== accountHash(active_key)
    ) {
      return '활성 로그인과 창 적용 계정 확인 불가';
    }
    if (
      active_key !== from &&
      (active_row?.status !== 'ok' ||
        !active_row.windows.length ||
        active_row.windows.some((window) => !Number.isFinite(window.pct)))
    ) {
      return '활성 계정 가용성 확인 불가';
    }
    const choose = () => {
      const policy = input.policy();
      const targets = input.holds().codex?.targets ?? [];
      if (
        policy.mode !== 'switch' ||
        targets.some((target) => providerTargetScope(target) !== 'account')
      ) {
        return null;
      }
      const allowed = policy.accounts.filter(
        (key) => accountHash(key) && workspaceIdOf(key) !== workspaceIdOf(from)
      );
      const options = {
        accounts,
        allowed,
        current_account: from,
        held_accounts: targets
          .map((target) => target.account)
          .filter((key) => typeof key === 'string'),
        policy,
        credit: input.credit
      };
      const active = selectCodexSwitchCandidate({
        ...options,
        allowed: allowed.filter((key) => key === active_key)
      });
      return active.decision === 'switch'
        ? active
        : selectCodexSwitchCandidate(options);
    };
    const candidate = choose();
    if (!candidate || candidate.decision !== 'switch') {
      return '허용된 다른 워크스페이스에 가용 계정 없음';
    }
    const { key, number } = candidate;
    const target = accountHash(key);
    if (
      !target ||
      !number ||
      accounts.filter((row) => row.number === number).length !== 1
    ) {
      return '대상 계정 확인 불가';
    }
    const ready = async () => {
      if (!(await input.current())) {
        return false;
      }
      const checked = await inspect();
      const selected = choose();
      return (
        checked.ok &&
        checked.binding === proof.binding &&
        checked.owner_pid === proof.owner_pid &&
        selected?.decision === 'switch' &&
        selected.key === key
      );
    };
    if (key !== active_key) {
      if (!(await ready())) {
        return '실패 요청 또는 전환 조건 변경';
      }
      reason = '계정 전환 결과 불명';
      if (!(await io.switchAccount(number)).ok) {
        return reason;
      }
    }
    reason = '대상 계정 적용 확인 불가';
    for (let i = 0; i < 6; i++) {
      const applied = await report();
      if (
        applied.session_id === session_id &&
        applied.application === 'applied' &&
        applied.account_id === target
      ) {
        if (!(await ready())) {
          return '실패 요청 또는 전환 조건 변경';
        }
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
      if (key === active_key || applied.account_id !== original.account_id) {
        break;
      }
      await delay(500);
    }
    return reason;
  } catch {
    return reason;
  } finally {
    releaseSwitchLock('codex');
  }
}
