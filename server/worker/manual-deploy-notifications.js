import path from 'node:path';
import { failureSummaryWords } from '../../app/utils/failure-sentences.js';
import { discordId } from './discord-progress.js';
import { createRepoOperationLiveLog } from './repo-operation-live-log.js';

/** @import {MessageRef} from './discord-progress.js' */
/** @typedef {(text:string,edit?:MessageRef|null)=>Promise<MessageRef|null>} SendNotice */

/** @import {Queue, createQueueStore} from './queue-store.js' */
const EVENTS = /** @type {const} */ ([
  'accepted',
  'started',
  'waiting',
  'running',
  'retry',
  'unconfirmed',
  'result'
]);
const DELAY_MS = 5 * 60 * 1000;
const PREPARATION_FAILURES = new Map([
  ['target_unresolved', '대상 커밋 확인 불가'],
  ['deploy_not_declared', '배포 설정 없음'],
  ['remote_history_not_monotonic', '배포 작업 사본과 원격 이력 불일치'],
  ['deploy_lock_unavailable', '배포 잠금 사용 불가'],
  ['repo_ops_worktree_align_failed', '배포 작업 사본 준비 실패'],
  ['repo_operation_prerecord_failed', '실행 기록 저장 실패']
]);
/** @typedef {typeof EVENTS[number]} NoticeKind */
/** @typedef {{sent:NoticeKind[],message?:MessageRef}} Notices */

/**
 * Missing state belongs to requests predating notification delivery.
 *
 * @param {any} value
 * @returns {{notices?:Notices}}
 */
export function normalizeNotices(value) {
  if (!Array.isArray(value?.sent)) {
    return {};
  }
  const message = value.message;
  return {
    notices: {
      ...(discordId(message?.channel) && discordId(message?.id)
        ? { message: { channel: message.channel, id: message.id } }
        : {}),
      sent: EVENTS.filter((key) => value.sent.includes(key))
    }
  };
}

/**
 * @param {{workspace:string,repo:string,store:ReturnType<typeof createQueueStore>,now:()=>number,log:(...args:any[])=>void,operationWaits:(queue:Queue)=>Map<string,{position:number|null,reason:string}>,launching_conversations:Set<string>,notify?:{manualDeploy?:SendNotice,enabled?:()=>boolean,needsHuman:(input:import('./notify.js').NeedsHumanInput)=>Promise<void>}|null}} deps
 */
export function createManualDeployNotifications(deps) {
  const { store, workspace, repo, now } = deps;
  const send = deps.notify?.manualDeploy;
  const live = createRepoOperationLiveLog();
  /** @type {Map<string,string>} */
  const progress = new Map();
  /** @type {Map<string,Promise<void>>} */
  const pending = new Map();
  /** @type {Set<string>} */
  const queued = new Set();

  /** @param {string} id
   * @param {()=>Promise<void>} deliver */
  function enqueue(id, deliver) {
    const prior = pending.get(id);
    const task = (prior ? prior.then(deliver) : deliver())
      .catch(() => deps.log('manual deploy notification unavailable'))
      .finally(() => {
        if (pending.get(id) === task) {
          pending.delete(id);
        }
      });
    pending.set(id, task);
  }
  /** @param {{operation_id:string,conversation:import('./notify.js').NeedsHumanInput['conversation']}} [outcome] */
  return function refresh(outcome) {
    if (!send) {
      return;
    }
    try {
      const queue = store.snapshot(workspace);
      for (const request of queue.manual_deploy_requests) {
        const notices = request.notices;
        if (
          request.repo_id !== repo ||
          !notices ||
          notices.sent.includes('result')
        ) {
          continue;
        }
        const id = request.operation_id;
        const run = request.execution_id
          ? queue.repo_operations[request.execution_id]
          : null;
        if (
          request.execution_id &&
          (!run ||
            run.kind !== 'deploy' ||
            run.source !== 'manual' ||
            run.manual_request !== id ||
            run.repo_id !== repo)
        ) {
          continue;
        }
        const title = `${path.basename(repo)} · 수동 배포 #${request.order}`;
        const prefix = `🤖 ${title} · `;
        const enabled = deps.notify?.enabled?.() !== false;
        /** @param {NoticeKind} event
         * @param {string} text
         * @param {string} [failure_title] */
        const announce = (event, text, failure_title) => {
          const key = id + ':' + event;
          if (!notices.sent.includes(event) && !queued.has(key)) {
            if (!enabled) {
              store.claimManualDeployNotice(workspace, id, event);
              return;
            }
            queued.add(key);
            enqueue(id, async () => {
              // Only a delivery about to leave the process is ambiguous on restart.
              queued.delete(key);
              if (!store.claimManualDeployNotice(workspace, id, event)) {
                return;
              }
              if (failure_title) {
                // Preserve the failure conversation and the existing notice owner.
                await deps.notify?.needsHuman({
                  bead_id: 'manual',
                  incident: id,
                  failure_class: '수동 배포 실패',
                  repo,
                  title: failure_title,
                  reason: text,
                  next_action: '배포 기록 확인 후 [배포 실행]',
                  conversation:
                    outcome?.operation_id === request.execution_id
                      ? outcome.conversation
                      : null
                });
                return;
              }
              const target = await send(prefix + text);
              if (event === 'started' && target) {
                store.rememberManualDeployStart(workspace, id, target);
              }
            });
          }
        };
        if (!notices.sent.includes('accepted')) {
          const position = deps.operationWaits(queue).get(id)?.position;
          announce(
            'accepted',
            `접수 · ${position ? position + '번째' : '실행 대기'}`
          );
        }
        const started = run?.started_at;
        const cancelled =
          request.cancelled_at !== undefined || run?.state === 'cancelled';
        const failed = run?.state === 'failed' || !!request.failure;
        const waiting = (started ?? now()) - request.requested_at;
        if (
          waiting > DELAY_MS &&
          (started != null || (!failed && !cancelled && !run?.execution_hold))
        ) {
          announce(
            'waiting',
            `대기 지연 · 경과 ${Math.floor(waiting / 1000)}초`
          );
        }
        const sha = run?.target_sha?.slice(0, 8) ?? '커밋 미확인';
        if (started != null) {
          announce('started', `시작 · ${sha}`);
        }
        if (run?.retry?.consumed_key) {
          announce('retry', `재시도 · ${sha} · 2번째 시도`);
        }
        const running = run?.state === 'running' && !run.execution_hold;
        if (!running) {
          progress.delete(id);
        }
        if (cancelled) {
          announce('result', '취소');
          continue;
        }
        if (run?.execution_hold) {
          const reason = run.hold_reason?.startsWith('cancelled:')
            ? '취소 후 '
            : '';
          announce(
            'unconfirmed',
            `${reason}결과 미확인 · ${sha} · 서비스 상태와 배포 기록을 확인하세요`
          );
          continue;
        }
        const elapsed =
          started == null
            ? 0
            : Math.max(0, (run?.finished_at ?? now()) - started);
        const duration = Math.floor(elapsed / 1000) + '초';
        const edit = notices.message;
        let phase =
          started == null ? '배포 준비' : running ? '실행 중' : '배포 실행';
        if (
          enabled &&
          run?.log_path &&
          request.execution_id &&
          (failed ||
            (running &&
              (edit ||
                (!notices.sent.includes('running') && elapsed > DELAY_MS))))
        ) {
          try {
            const { step } = live.read(
              workspace,
              run.log_path,
              request.execution_id,
              run,
              queue.repo_operations,
              failed
            );
            if (step) {
              phase = `${step.index}/${step.total} ${step.name}`;
            }
          } catch {
            // A missing log still permits elapsed-time updates.
          }
        }
        if (elapsed > DELAY_MS && (running || run?.finished_at != null)) {
          announce('running', `실행 지연 · ${phase} · 경과 ${duration}`);
        }
        if (failed) {
          if (
            run?.failure_notice &&
            (run.failure_notice.consumed_at === null ||
              deps.launching_conversations.has(request.execution_id ?? ''))
          ) {
            continue;
          }
          const code = run?.failure?.code ?? request.failure ?? 'unknown_error';
          const reason =
            PREPARATION_FAILURES.get(code) ?? failureSummaryWords(code);
          const detail = `${phase} · 경과 ${duration}`;
          if (run?.failure_notice) {
            announce('result', reason, `${title} · ${detail}`);
          } else {
            announce(
              'result',
              `실패 · ${detail} · 사유 ${reason} · 다음 조치 · 배포 기록 확인 후 [배포 실행]`
            );
          }
        } else if (run?.state === 'succeeded') {
          announce('result', `성공 · 소요 ${duration}`);
        } else if (enabled && running && edit) {
          const key = phase + ':' + Math.floor(elapsed / 30000);
          if (progress.get(id) !== key) {
            progress.set(id, key);
            enqueue(id, async () => {
              if (progress.get(id) === key) {
                await send(
                  prefix + `${sha} · ${phase} · 경과 ${duration}`,
                  edit
                );
              }
            });
          }
        }
      }
    } catch {
      deps.log('manual deploy notification unavailable');
    }
  };
}
