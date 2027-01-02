/**
 * Running grid templates for the Worker console (spec §5.2, §5.6).
 *
 * Phase 10: the running grid renders REAL attempt tiles derived from the queue
 * snapshot's `attempts` (status='running'), pushed via `worker-queue-snapshot`.
 * Failed/orphaned attempts render as compact decision tiles. The transcript
 * viewer (tile click →
 * drawer) is Phase 11 — here the tile just surfaces attempt data.
 *
 * Grid: `repeat(auto-fill, minmax(215px,1fr))` with its own internal scroll
 * (`worker-final.html`); one column on mobile.
 */
import { html } from 'lit-html';
import { ifDefined } from 'lit-html/directives/if-defined.js';
import { formatContinuationLineage } from '../../utils/attempt-display.js';
import { copyToClipboard } from '../../utils/clipboard.js';
import {
  LANDING_STEP_LABELS,
  OPERATION_KIND_WORDS,
  RESUME_HINT,
  RETRY_DEFERRALS,
  RUNNER_MISMATCH_SENTENCE,
  UNKNOWN_FAILURE_TEXT,
  deliverySentence,
  endedResumeText,
  failureCodeWords,
  failureSegments,
  isRunnerMismatchFailure,
  mappedFailureCategory,
  reportedFailureSummary,
  resumeHoldText,
  scriptExitSentence,
  stopSentence
} from '../../utils/failure-sentences.js';
import { resumeKindOf } from '../../utils/quickfix-resume-kind.js';
import {
  formatClockLocal,
  formatRelativeTime
} from '../../utils/relative-time.js';
import { sessionRefLabel } from '../../utils/session-ref.js';
import { showToast } from '../../utils/toast.js';
import {
  formatUsageTotalWithCost,
  providerUsageBadges,
  usageTooltip
} from '../../utils/token-usage.js';
import { chipPopoverTemplate } from '../chip-popover.js';
import { execReceiptActor, formatExecReceipt } from '../exec-format.js';
import { timeSpan } from '../time-text.js';
import { activityLabel } from './activity-label.js';
import { exclusionButton, exclusionProgress } from './deploy-exclusion.js';
import { assignmentChip } from './difficulty.js';
import {
  failureCategory,
  failureCauseLine,
  failureNextAction,
  failureSentence,
  failureText,
  isConditionWait
} from './failure-labels.js';
import { forceButton } from './force-window.js';
import { autoResumeRefusalBadge, autoSwitchText } from './gate-labels.js';
import { humanWaitProgress } from './human-wait.js';
import {
  attributeChipsTemplate,
  attributePopoverOpen,
  cardConversationDiscordTemplate,
  cardExternalWaitLabels,
  creationSourceChipsTemplate,
  dependencyChipsTemplate,
  deployActionsTemplate,
  discardReceiptTemplate,
  execChipsTemplate,
  externalWaitCardParts,
  interactiveProgressLineTemplate,
  interactiveSessionBadgesTemplate,
  interactiveSessionClosingTemplate,
  laneOriginChipTemplate,
  legendLinkTemplate,
  planChipTemplate,
  prerequisiteChips,
  priorityBadgeTemplate,
  routeCardTone,
  routeChipTemplate,
  sessionLaneChipTemplate,
  sessionLaneDiscordTemplate,
  sessionLaneProgressTemplate,
  sharedResolutionProgress,
  specAuthoringActionsTemplate,
  specAuthoringProgressTemplate,
  timesMeta,
  waitDetailParts,
  waitReasonLines,
  waitStatusBadge
} from './lanes.js';
import { launchLabel, launchProgress } from './launch-feedback.js';
import { logPathTemplate } from './log-path.js';
import { mergeLiveProgressTemplate } from './merge-live-progress.js';
import { mergeCardStepTemplate } from './merge-steps.js';
import { otherActionsMenu } from './other-actions.js';
import { resourceProgress, resourceUsage } from './resource-usage.js';
import { reviewSelectionChip } from './review-selection.js';
import {
  SESSION_CONTINUE_DIRECT,
  SESSION_FINISH_OP,
  directBusy
} from './session-finish-action.js';
import {
  RESUME_LABEL,
  SESSION_OPEN_BLOCKED,
  failureResumeKind,
  hasDirectHub,
  liveConversationResolution,
  tileResolveFields
} from './tile-resolve.js';
import { representativeWaitReason } from './wait-vocabulary.js';

/**
 * @import { SessionRefView } from '../../../server/worker/session-ref.js'
 */

/**
 * @typedef {Object} RunningTile
 * @property {import('./launch-feedback.js').LaunchNotice} [launch]
 * @property {import('../../../types/worker-resources.js').CardResource} [resource]
 * @property {import('./human-wait.js').HumanWaitDisplay} [human_wait]
 * @property {import('./tile-resolve.js').SpecAuthoringAction[]} [spec_authoring_actions]
 * @property {string[]} [unplaced_prerequisites] - Prerequisites a person has
 * to queue (UI-ntsg §4); their `⛓` chips carry `📥`.
 * @property {import('./tile-resolve.js').SessionFinishAction} [finish_action] - The `[마무리]` decision (`sessionFinishFields`).
 * @property {{continue:string[],finish:string[]}|null} [direct_session]
 * @property {string} bead_id
 * @property {import('./lane-model.js').InteractiveSessionView[]} [interactive_sessions]
 * @property {import('./lane-model.js').LaneOrigin} [lane_origin]
 * @property {string} [root_dir] - Workspace owning this tile.
 * @property {string} attempt_id
 * @property {boolean} [filter_match] - 우선순위·타입·라벨 필터와의 일치
 * (UI-p7s2 §6). `false`인 타일만 `is-dimmed`로 흐려진다 — 타일을 숨기면 슬롯
 * 점유가 보이지 않는다.
 * @property {'session'} [exec] - 세션 레인 attempt의 타일 (UI-lbm5 §4.6):
 * 실행 중이면 슬롯 1 조작이 `⏸`/`▤ 세션` 대신 `[이어하기]`이고, 슬롯
 * 3이 대화 상태 줄이며, 슬롯 5b에 `세션` exec 칩이 선다.
 * @property {'session'} [kind] - 세션이 `in_progress`로 잡은 이슈의 타일
 * (UI-yrzu §6). attempt가 없으므로 운영 버튼·세션 드로어·위임 칩이 없고,
 * 경과는 bead의 `started_at`에서 온다. 생략(=Worker attempt 타일)이 기본이다.
 * @property {number} [priority] - Bead 우선순위 0..4 (배지 `P<n>`).
 * @property {string} [worker_created_from] - Immutable Worker creation source.
 * @property {string} [worker_created_from_root_dir] - Confirmed source owner.
 * @property {import('./lanes.js').MiniItem['workflow']} [workflow] - route 칩과
 * (세션 타일의) exec_receipt 칩 재료 (UI-yrzu §7.2). 없으면 칩이 생략된다.
 * @property {SessionRefView[]} [session_refs] - 이 이슈를 잡은 세션들 (UI-4xzk
 * §6.4), 과거 → 현재 순. 마지막 유효 항목(`current`)이 `▤ 세션`·칩·활동 줄의
 * 재료다. 비어 있으면 세션 타일은 UI-yrzu §6 그대로다.
 * @property {string} title
 * @property {string|null} runner
 * @property {string|null} model
 * @property {string|null} [effort]
 * @property {string|null} [speed]
 * @property {number|null} started_at
 * @property {string|null} [resumed_from] - Prior attempt this one resumes (§1).
 * @property {'session'|'fresh'|null} [continuation_mode]
 * @property {boolean} [paused] - Leaf paused attempt: shows ▶ instead of ⏸ and
 * has no live elapsed clock (worker-phase1 §1.1/§2.1).
 * @property {boolean} [failed] - Unhandled failed/orphaned attempt. Failed
 * tiles stay visible for resume/discard actions and have no live controls.
 * @property {boolean} [parked] - 사용자 결정을 기다리며 정상 종료한 attempt
 * (UI-5ym8 §3.1). 실패가 아니므로 큐는 계속 가고, 타일은 `cause_detail.summary`
 * 한 줄과 `재시도`·`폐기`만 싣는다.
 * @property {boolean} [retry_wait] - 환경성 실패의 backoff를 기다리는 attempt
 * (§3.3). 배지가 상태를 말하므로 본문은 비고, 액션 foot에는 `[지금 재시도]`와
 * `폐기`가 선다 (2026-10-01 stall-reconcile D9) — 재시도는 사다리가 스스로 하고,
 * `[지금 재시도]`는 그 Bead의 예약을 지금으로 당길 뿐이다.
 * @property {boolean} [waiting] - 선행 미충족으로 착수를 거부하고 정상 종료한
 * attempt (선행 대기 계층 §5.2). 실패도 파킹도 아니므로 `재시도`가 없다 — 선행이
 * 닫히면 보통 후보로 저절로 돌아온다.
 * @property {{ label: string, started_at: number|null, detail?: string }} [deploy_wait] - Landing badge and verified execution clock.
 * @property {import('./merge-live-progress.js').DirectDeployment} [deployment]
 * @property {import('./tile-resolve.js').DeployActions} [deploy_actions]
 * @property {import('../../../server/worker/deploy-exclusion.js').DeployCard} [deploy_card]
 * @property {boolean} [deploy_unknown]
 * @property {boolean} [landing_deploy_failure]
 * @property {boolean} [provider_hold] - 공급자 회복을 기다리는 paused leaf.
 * 사용자 일시정지와 달리 슬롯 1 판정 뱃지와 슬롯 6 복구 액션을 얻는다.
 * @property {import('../../protocol.js').ExternalWaitObservation} [external_wait] - Consumer wait record.
 * @property {import('../../protocol.js').WaitReason[]} [wait_reasons] - Server display judgments.
 * @property {WaitTile|null} [wait] - 선행 대기 타일의 재료. 실패 투영과 따로인
 * 이유는 §5.1에 있다: 실패 팝오버가 묻는 질문에 이 결말이 답할 것이 없다.
 * @property {FailureTile|null} [failure] - Failed-tile decision material. The
 * renderer reads failure detail only through this explicit projection. A parked
 * tile carries the SAME projection — the question it answers ("무엇이 이 시도를
 * 끝냈나") is the same one.
 * @property {RetryTile|null} [retry] - backoff 사실 (§6). `retry_wait` 타일의
 * 배지 재료이며, 없으면 배지가 그려지지 않는다 (fail-quiet).
 * @property {HoldTile|null} [hold] - 슬롯 1 판정과 상세 팝오버에만 쓰는 hold 재료.
 * 재료가 없으면 키 자체가 없다 (fail-quiet).
 * @property {'running'|'paused'|'failed'|'orphaned'|'parked'|'retry_wait'|'waiting'|'provider_hold'|'in_progress'|'open'} [status] - Raw
 * attempt status, used to distinguish failure from orphan interruption. A
 * session tile carries the Bead status (`in_progress` or `open`) instead.
 * @property {string} [status_label] - Recovery label shown alongside elapsed time
 * while running, or terminal status label shown instead of elapsed time.
 * @property {WindowState} [continuity]
 * @property {HumanResume} [human_resume] - 사람이 이 멈춤을 이을 수 있다는 서버의
 * 판정 (UI-npf7). 버튼의 유무는 `tileResolveFields`가 이것만 읽어 정한다.
 * @property {string} [resume_refused] - `closed` 멈춤에서 예약한 재개를 막고
 * 있거나 끝낸 이유.
 * @property {{state:string,url?:string}} [discord_delivery]
 * @property {boolean} [can_pause] - Running attempt whose session id is already
 * captured. Pausing before that would strand an unresumable attempt, so the ⏸
 * button renders disabled until it lands (§2.1).
 * @property {boolean} [can_resume] - A held attempt whose recorded session is
 * available for the shared resume action.
 * @property {number|string} [created_at] - Bead 생성 시각 (UI-d7pw §4.1).
 * @property {number|string} [updated_at] - Bead 수정 시각 (UI-d7pw §4.1).
 * @property {import('../../utils/exec-settings-chip.js').ExecChips|null} [exec_chips] -
 * 오케(이 attempt의 기록값) + 워커(현재 해석값) 실행 설정 칩 (§2.2); 둘 다
 * 없으면 null이고 meta 줄이 그만큼 짧아진다.
 * @property {import('../../utils/token-usage.js').UsageRecord|import('../../utils/token-usage.js').UsageProjection|null} [usage] - Live token usage
 * of this attempt (UI-raqh §1); absent/null renders nothing.
 * @property {boolean} [verify_repair] - Verification repair running in the PR resolution seat.
 * @property {string} [verify_failure] - Failure of the matching pre-merge verification.
 * @property {string} [continuation_label] - Display-only resume and account switch facts.
 * @property {boolean} [conflict_resolution] - Attempt dispatched to resolve a
 * PR conflict (worker-phase2 §6) rather than to do the bead's work; the tile
 * says so, because the two look identical otherwise (UI-dxgz §1).
 * @property {string|null} [base_exception] - `→ <target_base>` when this
 * attempt targets a base other than the workspace's declared one (UI-j6wa §3);
 * null on a match and on either side being unknown.
 * @property {import('./pr-wait-progress.js').PrWaitProgress} [landing] - Worker-owned
 * quick_fix landing progress projected by `prWaitProgress`; absent omits the
 * line (fail-quiet).
 * @property {any} [discard] - Shared durable discard UI projection.
 * @property {string} [resolve_label]
 * @property {string} [resolve_op]
 * @property {string} [resolve_attempt_id]
 * @property {import('./tile-resolve.js').OtherAction[]} [other_actions]
 * @property {boolean} [resolve_action] - Show the projected return or resolution action.
 * @property {import('./tile-resolve.js').PairAnchor} [pair_anchor] - Position relative to cleanup, external or discard actions.
 * @property {boolean} [user_paused] - 사람이 `⏸`로 멈춘 일시정지 행 (UI-6kj0
 * §3.1); lane-model이 공용 술어 `isUserPausedAttempt`로 싣는다.
 * @property {'dialog'|'handoff'|'disabled'} [pause_resume_mode] - 일시정지
 * 행의 `▶ 재개`가 무엇을 하는지 (UI-6kj0 §3.2): 재개 대화상자, 대화 인계,
 * 또는 비활성. `tileResolveFields`가 정하고, 없으면 지금 그대로 대화상자다.
 * 일시정지가 아닌 타일에서는 이 값이 있을 때만 `⏸` 앞에 `▶ 재개`가 선다 —
 * 창이 열린 채 멈춘 타일이다 (UI-npf7).
 * @property {string} [pause_resume_title] - 그 `▶ 재개`의 hover 문구.
 * @property {string|null} [pause_resume_attempt_id] - 대화 인계가 넘기는
 * attempt.
 * @property {boolean} [pair_held] - A decided conversation outcome holds the
 * pair (`tileResolveFields`).
 * @property {boolean} [resolve_enabled] - false면 이 타일의 클릭이 아직 서버
 * 응답을 기다리는 중이라 버튼이 잠긴다.
 * @property {string} [resolve_title] - hover 문구: 이 클릭이 무엇을 띄우는지.
 * 없으면 렌더러의 기본 문장이 대신 선다.
 * @property {boolean} [handoff_action] - Render `[Worker에 작업 재개 요청]`
 * @property {boolean} [handoff_enabled] - false while this tile's click waits.
 * @property {string} [handoff_title] - hover 문구.
 * @property {string|null} [handoff_attempt_id] - The stopped attempt the click
 * hands back.
 * @property {string} [handoff_op] - The server-projected recovery resume operation.
 * @property {'worker'} [handoff_exec]
 * @property {boolean} [handoff_account] - The shared account chooser opens for this handoff.
 * @property {string} [id] - 이 타일이 그리는 bead의 id. 판정 칩이 `data-bead-id`로
 * 싣는 값이라 `bead_id`와 같되, 두 탭이 같은 칩 렌더러를 쓰므로 레인 항목과 같은
 * 이름으로도 읽힌다 (UI-wg68 §5.3).
 * @property {string[]} [labels] - 이 bead의 라벨. `frontend`·`backend` 판정 칩의
 * 재료다 (UI-wg68 §5.4).
 * @property {string} [route] - 관측된 `metadata.route`. 칩 클릭이 quick fix
 * 이슈에서 거부되는지의 재료다 (UI-wg68 §5.2).
 * @property {Record<string, any>} [chip_metadata] - 칩 바인딩 상태 판정의 재료
 * (UI-wg68 §5.1).
 * @property {Record<string,any>} [difficulty]
 * @property {string} [complex_reason] -
 * 복잡 판정 (UI-7nhi §3), 레인 행·후보 카드와 같은 칩·같은 툴팁. 라벨 `complex`와
 * `complex_reason`이 함께 성립할 때의 신호 문자열이고 표시 전용이다.
 * @property {import('./activity-label.js').Activity|null} [last_activity] -
 * 이 attempt의 마지막 비-thinking 전사 한 줄 (UI-4tud §4.3). 타일이 직접 싣는다 —
 * 조립이 타일 밖 `Map`으로 같은 재료를 두 번 나르지 않는다.
 * @property {Array<{ label: string, state: 'live'|'done'|'failed'|'interrupted', last_activity?:import('./activity-label.js').Activity|null,last_event_at?:number|null, runtime?: string|null, agent_type?: string|null, show_forwarder?: boolean, model?: string|null, usage?: Record<string, number>|null, price_usd?: number|null, price_basis?: string, native?: boolean, usage_included?: boolean }>} [legs] -
 * 위임 leg. 끝난 것은 접혀 한 칩이 된다.
 * @property {{ chip_key: string, content: import('../chip-popover.js').ChipPopoverContent }|null} [chip_popover] -
 * 이 타일에서 열려 있는 판정 칩 사유 팝업 (UI-8x90 §4.5). 슬롯 5 줄이 싣는다.
 * @property {import('../../utils/plan-group.js').PlanGroup} [plan_group] - 이 타일의
 * 이슈가 속한 plan 묶음 (UI-ruwu §2). 슬롯 5a 칩의 재료이고 없으면 칩도 없다.
 * @property {import('./lanes.js').DependencyChips|null} [dependency_chips] -
 * 의존·겹침 칩 (슬롯 4). 재료가 없으면 줄이 통째로 빠진다 (fail-quiet).
 */

/**
 * The public state of a Worker window (`continuity`, app/protocol.md). `reason`
 * is what stands in the way right now; `wait` is what the window stopped on.
 *
 * @typedef {{ phase: string, slot: boolean, reason?: string, refusal?: string, question?: boolean, disposition?: string, wait?: string, stop_id?: string, original_wait?: string, fix_ids?: string[], fixed?: boolean, reserved?: boolean }} WindowState
 */

/**
 * The server's offer to continue one stop (`human_resume`, app/protocol.md).
 *
 * @typedef {{ stop_id: string, reason: string, window: 'open'|'closed', grant: boolean, pending?: 'slot_wait'|'delivery' }} HumanResume
 */

/**
 * 공급자 장애가 실패가 아니라는 판단과 복구 선택에 필요한 hold 표시 재료.
 *
 * @typedef {Object} HoldTile
 * @property {'outage'|'usage_limit'} kind
 * @property {string} detail
 * @property {string} [message]
 * @property {string} [summary]
 * @property {{ summary: string, account_key: string|null }} [relogin]
 * @property {{ model?: string, account?: string, account_alias?: string }} [target]
 * @property {'pending'|'disarmed'|`refused:${string}`} [auto_resume]
 * @property {'none'|'cap'|'unconfigured'|'disabled'} [auto_switch] - Why the
 * limit hold did not move to another account (UI-13o1 §3.4). Absent when it did
 * switch; `cap` is retired vocabulary that old queue files may still carry.
 * @property {number} [resets_at]
 * @property {number} [switch_ready_at]
 * @property {string} [switch_ready_account]
 * @property {number} [next_probe_at]
 * @property {number} [live_preempt_skipped_at] - When the last live preempt
 * pass found no switch candidate for this attempt (UI-inge §3.6).
 * @property {{ kind: 'transient'|'wait'|'closed'|'permanent', next_at: number|null, reason: string }} [auto_resume_refusal] -
 * The last automatic resume refusal (2026-10-01 stall-reconcile D5), projected
 * only while the runner has NO active hold — with one the probe decides and
 * the badge stays as it is. Absent on a record written before the field.
 * @property {string} [log_path]
 * @property {boolean} [open]
 */

/**
 * One attempt's backoff record (UI-5ym8 §6). `attempts` counts the tries the
 * lineage has spent INCLUDING this one, so `n/max` reads the way a person
 * counts. `next_at` is absent when the retry is already due.
 *
 * @typedef {Object} RetryTile
 * @property {string|null} cause
 * @property {number} attempts
 * @property {number} max
 * @property {number|null} next_at
 * @property {string} [deferred_reason]
 * @property {'check'|'adopted'} [delivery_state]
 * @property {string|null} [delivery_reason]
 */

/**
 * 선행 대기 attempt의 결정 재료 (선행 대기 계층 §5.1).
 *
 * `blockers`는 서버가 판정 시점에 증명한 미해결 `blocks` 엣지이며 세션 결과줄이
 * 아니다 (§4.2). `summary`는 세션의 마지막 문장이고, 없으면 본문 줄을 그리지
 * 않는다 (fail-quiet).
 *
 * @typedef {Object} WaitTile
 * @property {string|null} summary
 * @property {Array<{ id: string, rig: string|null, status: string }>} blockers
 * @property {number|null} since - 이 attempt가 대기로 마감된 시각.
 * @property {string} [cause]
 * @property {string|null} [resume_reason] - Why the preserved session cannot resume.
 * @property {{ classification: string, disposition: string, reason: string, no_progress: { count: number, key: string }|null, label: string|null, sentence: string|null }} [recovery]
 */

/**
 * @typedef {Object} FailureTile
 * @property {import('lit-html').TemplateResult|''} [history_content]
 * @property {boolean} [attempt_failure_resume_pending] - The Worker reserved a recorded-session continuation.
 * @property {boolean} [hub_stop_missing]
 * @property {string} [recovery_launches]
 * @property {string|null} cause
 * @property {{ reason?: string|null, command?: string|null, summary?: string|null, message?: string|null, resets_at?: number|null }|null} cause_detail
 * @property {string|null} [summary] - 세션의 마지막 오류/보고 한 줄 (UI-5ym8
 * §6), `cause_detail`에서 끌어올린 값. 타일 본문과 팝오버 첫 줄이 같은 것을
 * 읽는다. 옛 기록에는 없다 (fail-quiet).
 * @property {string} [bead_id] - 이 시도가 속한 bead. Worker 액션이 CAS 명령의
 * `bead_id`로 사용하므로 투영이 실어 나른다.
 * @property {RetryTile|null} [retry] - 이 실패 앞에 있었던 backoff 이력 (§6).
 * @property {number|null} finished_at
 * @property {string|null} runner
 * @property {string|null} model
 * @property {string|null} effort
 * @property {string|null} observed_effort
 * @property {string|null} speed
 * @property {string} attempt_id
 * @property {import('../../utils/token-usage.js').UsageRecord|import('../../utils/token-usage.js').UsageProjection|null} usage
 * @property {boolean} halted_auto_advance
 * @property {boolean} quickfix_lane
 * @property {{ cursor?: string|null, head_sha?: string|null, reason?: string|null, failed_step?: string }|null} quickfix_landing
 * @property {boolean} resume_eligible
 * @property {string|null} resume_reason
 * @property {string} [resume_refused_sentence] - Guidance from a refused resume.
 * @property {'prior_attempt'|null} [continuation_choice] - 이 자식이 시작된 재개
 * 의미 (UI-qce9 §5.3). `prior_attempt`이면 재개 실패 문장이 '새 세션으로 대체'를
 * 말하지 않는다 — 실제로 대체하지 않았기 때문이다.
 * @property {boolean} landed
 * @property {'merged'|'unmerged'} confirmation
 * @property {TimelineRow[]} [timeline] - 이 bead의 최근 이력, 최신순
 * (record-timeline-retention §9). `lane-model.js`가 스냅샷의 `bead_timelines`
 * 에서 실어 나른 것이며, 이력이 없는 bead는 키 자체가 없다 (fail-quiet).
 * @property {string} [log_path] - §4 해석 순서가 실제로 찾아낸 위치이므로
 * 아카이브(`.gz`)일 수도 있고, 기록된 값과 다를 수도 있다. 없으면 줄이 빠진다.
 * @property {boolean} [log_expired] - 보존 정책이 로그를 지웠다 (§4). 경로가
 * 없다는 것과 다른 대답이므로 자기 키를 갖는다.
 * @property {boolean} [log_unreadable] - 해석 사다리가 저장소 오류를 만났다
 * (§4). 삭제된 것이 아니므로 만료됨과 다른 문구를 쓴다.
 * @property {IncidentRow[]} [incidents] - 실패 상세 경위 (UI-lx9o §4.2):
 * 서버가 사건 단위로 묶고 고른 줄, 오래된 것이 위. 실패 사건 줄은 `failure`.
 * @property {FailureOperation} [operation] - 실패 사건의 저장소 작업 사실
 * (UI-lx9o §4.3). 기록이 없으면 키가 없다.
 * @property {{ summary: string, code?: string }} [recovery_line] - The last
 * `operation_recovery` line of the failure incident: the 세부 `복구 판정` row.
 * @property {boolean} [open] - Ephemeral view state for this attempt's detail.
 */

/**
 * The repo-operation facts of a failure incident (UI-lx9o §4.3).
 *
 * @typedef {Object} FailureOperation
 * @property {'deploy'|'verify'|'job'} kind
 * @property {number} [exit_code]
 * @property {string} [summary] - The script's own error summary.
 * @property {boolean} [retry_exhausted]
 * @property {boolean} [retry_same_error]
 */

/**
 * One incident line of a failed tile's 경위 (UI-lx9o §4.2).
 *
 * @typedef {TimelineRow & { failure?: boolean }} IncidentRow
 */

/**
 * One line of a bead's Worker history (record-timeline-retention §5), already
 * projected: the renderer never sees a raw event, only what it draws.
 *
 * @typedef {Object} TimelineRow
 * @property {string} event_id - lit-html의 반복 키.
 * @property {string} kind
 * @property {string} summary
 * @property {number|null} at
 */

/**
 * 세션이 남긴 한 줄의 표시 길이 (UI-5ym8 §6). 기록 쪽 규칙과 같은 200자다 —
 * 서버가 이미 자른 값이 대부분이지만, 옛 기록과 다른 경로로 들어온 값까지
 * 타일 높이를 좌우하게 두지 않는다.
 */
const SUMMARY_MAX = 200;

/**
 * @param {unknown} summary
 * @returns {string}
 */
function summaryText(summary) {
  if (typeof summary !== 'string' || summary.length === 0) {
    return '';
  }
  return summary.length > SUMMARY_MAX
    ? `${summary.slice(0, SUMMARY_MAX)}…`
    : summary;
}

/**
 * The 재시도 대기 badge: how many tries of how many, and when the next one is
 * due (UI-5ym8 §8). Each half is dropped on its own when the record does not
 * carry it, so an older or partial `retry` still says the one thing it knows.
 *
 * @param {RetryTile|null|undefined} retry
 * @returns {string}
 */
function retryWaitBadgeText(retry) {
  if (retry?.delivery_state) {
    return retry.delivery_state === 'check' ? '반영 확인 필요' : '반영 확인됨';
  }
  const count =
    retry && retry.attempts > 0 && retry.max > 0
      ? ` ${retry.attempts}/${retry.max}`
      : '';
  const next =
    retry && typeof retry.next_at === 'number'
      ? ` · ${new Date(retry.next_at).toLocaleTimeString('ko-KR', {
          hour: '2-digit',
          minute: '2-digit'
        })}`
      : '';
  return `↻ 재시도 대기${count}${next}`;
}

/**
 * The §9 history block: the bead's most recent timeline lines, newest first,
 * with the log path LAST.
 *
 * Two surfaces draw it — the failure popover and the parked tile — so it is
 * written once. The materials come entirely from the projection; this reads
 * nothing and fetches nothing (ADR 14).
 *
 * Every part is conditional on its own material, so a bead with events but no
 * log draws only the list, a bead whose log the retention policy deleted draws
 * only 만료됨, a bead whose log could not be read draws 읽기 실패 instead — a
 * fault is not a deletion — and a bead with neither draws NOTHING.
 *
 * @param {FailureTile|null|undefined} tile
 * @returns {import('lit-html').TemplateResult|''}
 */
function historyBlockTemplate(tile) {
  if (!tile) {
    return '';
  }
  const rows = Array.isArray(tile.timeline) ? tile.timeline : [];
  const log_path = typeof tile.log_path === 'string' ? tile.log_path : '';
  const expired = tile.log_expired === true;
  const unreadable = tile.log_unreadable === true;
  if (rows.length === 0 && log_path.length === 0 && !expired && !unreadable) {
    return '';
  }
  return html`${rows.length > 0
    ? html`<ol class="rtile__history" data-seam="tile-timeline">
        ${rows.map(
          (row) =>
            html`<li class="rtile__history-row">
              ${historyTimeText(row.at)
                ? html`<span class="rtile__history-at"
                    >${historyTimeText(row.at)}</span
                  >`
                : ''}<span class="rtile__history-summary">${row.summary}</span>
            </li>`
        )}
      </ol>`
    : ''}${logStateTemplate(tile)}`;
}

/**
 * The log line of a history block or a failed tile's 세부: the path, or why
 * there is none — 만료됨 (the retention policy deleted it) and 읽기 실패 (a fault,
 * not a deletion) are different answers. No material draws nothing.
 *
 * @param {FailureTile} tile
 * @returns {import('lit-html').TemplateResult|''}
 */
function logStateTemplate(tile) {
  const log_path = typeof tile.log_path === 'string' ? tile.log_path : '';
  if (tile.log_unreadable === true) {
    return html`<p
      class="rtile__history-log"
      data-seam="tile-log-path"
      title="로그 파일을 읽을 수 없습니다 — 삭제된 것이 아닙니다"
    >
      읽기 실패
    </p>`;
  }
  if (tile.log_expired === true) {
    return html`<p
      class="rtile__history-log"
      data-seam="tile-log-path"
      title="180일 보존 정책으로 삭제됨"
    >
      만료됨
    </p>`;
  }
  return log_path.length > 0
    ? html`<p class="rtile__history-log" data-seam="tile-log-path">
        ${logPathTemplate(log_path)}
      </p>`
    : '';
}

/**
 * `HH:MM` for one history line, or `''` when the event carries no time — an
 * event written before the field existed still says what happened.
 *
 * @param {number|null|undefined} at
 * @returns {string}
 */
function historyTimeText(at) {
  if (typeof at !== 'number' || !Number.isFinite(at)) {
    return '';
  }
  return new Date(at).toLocaleTimeString('ko-KR', {
    hour: '2-digit',
    minute: '2-digit'
  });
}

/**
 * The label of the manual resume button one failed row draws (UI-kyky §4.3).
 * `settlement` re-runs the same attempt's post-landing procedure with NO
 * session; `session` continues the session that failed. The popover, the
 * button, its `title` and its `aria-label` all read this one map, so the four
 * cannot drift into naming the same click two ways.
 *
 * @type {Readonly<Record<'settlement'|'session'|'restart', string>>}
 */
const RESUME_LABELS = Object.freeze({
  restart: '처음부터 시작',
  settlement: '정리 재시도',
  session: RESUME_LABEL
});

/**
 * The `다음` sentence of a failure popover (UI-kyky §4.2), or `''` when the
 * failure code maps to no guidance at all — an unknown code omits the row
 * rather than naming a button nobody verified is there (fail-quiet).
 *
 * The dictionary knows only the failure token. The three facts that finish the
 * sentence are read HERE, where they are true: which resume the row asks for,
 * whether that resume is currently offered, and whether this popover actually
 * draws a `▤ 세션` control — the popover draws it exactly when the failure
 * carries an `attempt_id`, so nothing else may be consulted.
 *
 * @param {FailureTile} failure
 * @param {boolean} [below] - Whether the resume control sits below the text,
 * as in the popover; a failed tile's detail opens under the header that holds
 * it, so there the sentence says no direction (UI-lx9o §4.2).
 * @returns {string}
 */
function failureNextText(failure, below = true) {
  if (failure.resume_refused_sentence) {
    return failure.resume_refused_sentence;
  }
  if (failureResumeKind(failure) === 'restart') {
    return failure.resume_eligible === false
      ? failure.resume_reason || ''
      : '[처음부터 시작]을 누르면 현재 설정으로 새 대화를 시작합니다.';
  }
  const guidance = failureNextAction(failure.cause);
  if (!guidance) {
    return '';
  }
  const resume_kind = resumeKindOf(failure.quickfix_landing);
  if (failure.resume_eligible !== false) {
    const where = below ? '아래 ' : '';
    return `${guidance} ${
      resume_kind === 'settlement'
        ? `${where}[정리 재시도]를 눌러 실패한 착지 후 절차를 다시 실행하세요.`
        : `원인을 확인한 뒤 ⋯ 다른 작업에서 [Worker에 작업 재개 요청]으로 같은 세션에서 작업을 계속하세요.`
    }`;
  }
  const refusal =
    typeof failure.resume_reason === 'string' &&
    failure.resume_reason.length > 0
      ? failure.resume_reason
      : '';
  if (failure.attempt_id) {
    return [guidance, refusal, '세션 기록을 열어 원인을 확인하세요.']
      .filter((part) => part.length > 0)
      .join(' ');
  }
  // 재개도 세션 열기도 없다: 존재하는 사유만 남기고 없는 버튼을 이름하지 않는다.
  return [guidance, refusal].filter((part) => part.length > 0).join(' ');
}

/**
 * Failure detail shown from the cause badge. Every row is conditional so an
 * older attempt record never produces placeholder facts.
 *
 * @param {FailureTile|null} failure
 * @param {number} now
 * @returns {import('lit-html').TemplateResult|''}
 */
function failurePopoverTemplate(failure, now) {
  if (!failure || failure.open !== true) {
    return '';
  }
  const base_cause_text = isRunnerMismatchFailure(failure)
    ? RUNNER_MISMATCH_SENTENCE
    : failureSentence(failure.cause) ||
      failureText(failure.cause, failure.cause_detail);
  // §5.3: 이 자식은 기록된 세션만 잇겠다는 선택으로 시작했으므로, 재개 실패에
  // '새 세션으로 대체'라는 기존 문장이 붙으면 안 된다 — 실제로 대체하지 않았다.
  // 사전 문구는 그 경우가 실제로 일어나는 기존 경로에 그대로 남는다.
  const kept_session_failure =
    failure.continuation_choice === 'prior_attempt' &&
    typeof failure.cause === 'string' &&
    (failure.cause.startsWith('resume_failed') ||
      failure.cause.startsWith('session_failed'));
  const cause_text = kept_session_failure
    ? failure.cause === 'resume_failed:transcript_missing'
      ? '이어갈 세션 기록이 없습니다. 새 세션을 자동으로 시작하지 않았습니다.'
      : `${base_cause_text} 새 세션을 자동으로 시작하지 않았습니다.`
    : base_cause_text;
  const retry_history = failure.recovery_launches;
  const detail = failure.cause_detail;
  const landing =
    failure.quickfix_lane && failure.quickfix_landing
      ? failure.quickfix_landing
      : null;
  const landing_text = landing
    ? [
        landing.cursor || null,
        typeof landing.head_sha === 'string'
          ? landing.head_sha.slice(0, 7)
          : null,
        landing.reason || null
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const finished_text =
    typeof failure.finished_at === 'number'
      ? `${new Date(failure.finished_at).toLocaleString('ko-KR')} · ${formatRelativeTime(
          failure.finished_at,
          now
        )}`
      : '';
  const execution_text = [
    failure.runner,
    failure.model,
    failure.observed_effort ?? failure.effort,
    failure.speed
  ]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .join(' · ');
  const cost = failure.usage?.total_cost_usd;
  const cost_text =
    typeof cost === 'number' && Number.isFinite(cost)
      ? `$${cost.toFixed(2)}`
      : '';
  // 최근 이력 5줄 + 로그 경로 (§9). 보고 바로 아래에 붙는다 — 그 한 줄이
  // 무엇이 끝냈는지를 말하면 이 블록은 어떻게 거기까지 왔는지를 말한다.
  const history = historyBlockTemplate(failure);
  // 원인 아래의 `다음` 행 (UI-kyky §4.2): 원인과 지금 가능한 조작을 함께 읽는다.
  const next_text = failureNextText(failure);
  const popover_resume_label = RESUME_LABELS[failureResumeKind(failure)];
  return html`<div
    class="rtile__failure-pop"
    role="dialog"
    aria-label="실패 상세"
  >
    <dl class="rtile__failure-kv">
      ${failure.summary
        ? html`<div>
            <dt>보고</dt>
            <dd>${failure.summary}</dd>
          </div>`
        : ''}
      ${history
        ? html`<div>
            <dt>이력</dt>
            <dd>${history}</dd>
          </div>`
        : ''}
      ${cause_text
        ? html`<div>
            <dt>원인</dt>
            <dd>${cause_text}</dd>
          </div>`
        : ''}
      ${next_text
        ? html`<div>
            <dt>다음</dt>
            <dd>${next_text}</dd>
          </div>`
        : ''}
      ${retry_history
        ? html`<div>
            <dt>재시도 이력</dt>
            <dd>${retry_history}</dd>
          </div>`
        : ''}
      ${failure.cause
        ? html`<div>
            <dt>실패 코드</dt>
            <dd><code>${failure.cause}</code></dd>
          </div>`
        : ''}
      ${detail?.reason
        ? html`<div>
            <dt>가드/원인</dt>
            <dd>${detail.reason}</dd>
          </div>`
        : ''}
      ${detail?.command
        ? html`<div>
            <dt>명령</dt>
            <dd><code>${detail.command}</code></dd>
          </div>`
        : ''}
      ${landing_text
        ? html`<div>
            <dt>착지 단계</dt>
            <dd>${landing_text}</dd>
          </div>`
        : ''}
      ${finished_text
        ? html`<div>
            <dt>실패 시각</dt>
            <dd>${finished_text}</dd>
          </div>`
        : ''}
      ${execution_text
        ? html`<div>
            <dt>실행</dt>
            <dd>${execution_text}</dd>
          </div>`
        : ''}
      ${failure.attempt_id
        ? html`<div>
            <dt>attempt id</dt>
            <dd>
              <code>${failure.attempt_id}</code>
              <button
                type="button"
                class="op-btn op-btn--icon op-btn--ghost rtile__attempt-copy"
                data-attempt-id=${failure.attempt_id}
                title="attempt id 복사"
                aria-label="attempt id 복사"
              >
                ⧉
              </button>
            </dd>
          </div>`
        : ''}
      ${cost_text
        ? html`<div>
            <dt>비용</dt>
            <dd>${cost_text}</dd>
          </div>`
        : ''}
      <div>
        <dt>재개</dt>
        <dd>
          ${failure.resume_eligible
            ? `${popover_resume_label} 가능`
            : failure.resume_reason || `${popover_resume_label} 불가`}
        </dd>
      </div>
    </dl>
    ${failure.attempt_id
      ? html`<button
          type="button"
          class="op-btn rtile__session"
          title="실패 세션 열기"
          aria-label="실패 세션 열기"
        >
          ▤ 세션
        </button>`
      : ''}
    ${failure.landed
      ? html`<p class="rtile__failure-landed">
          이미 base에 착지됨 — ${popover_resume_label}로 배포·정리를 재개
        </p>`
      : ''}
    ${failure.history_content ?? ''}
  </div>`;
}

/**
 * The words a kept-session failure adds (UI-qce9 §5.3): this child started
 * by choosing the recorded session alone, so a resume failure must not say it
 * fell back to a new session — it did not.
 *
 * @param {FailureTile} failure
 * @param {string} base - The sentence the dictionary gives the cause.
 * @returns {string}
 */
function keptSessionSentence(failure, base) {
  const kept_session_failure =
    failure.continuation_choice === 'prior_attempt' &&
    typeof failure.cause === 'string' &&
    (failure.cause.startsWith('resume_failed') ||
      failure.cause.startsWith('session_failed'));
  if (!kept_session_failure) {
    return base;
  }
  return failure.cause === 'resume_failed:transcript_missing'
    ? '이어갈 세션 기록이 없습니다. 새 세션을 자동으로 시작하지 않았습니다.'
    : `${base} 새 세션을 자동으로 시작하지 않았습니다.`;
}

/**
 * The `<단계>` of a failed tile's badge (UI-lx9o §4.1): the repo-operation kind
 * word of the failure incident, else the landing step the failure actually
 * stopped at (`quickfix_landing.failed_step`) — never the resume `cursor`,
 * which a head-bound pass leaves on a later step than the one that failed.
 * `''` without material, so the badge says the category alone (fail-quiet).
 *
 * @param {FailureTile} failure
 * @returns {string}
 */
function failureStageWord(failure) {
  const kind = failure.operation?.kind;
  if (typeof kind === 'string' && Object.hasOwn(OPERATION_KIND_WORDS, kind)) {
    return OPERATION_KIND_WORDS[kind];
  }
  const step = failure.quickfix_lane
    ? failure.quickfix_landing?.failed_step
    : null;
  return typeof step === 'string' && Object.hasOwn(LANDING_STEP_LABELS, step)
    ? LANDING_STEP_LABELS[step]
    : '';
}

/**
 * A failed tile's slot-3 cause line (UI-lx9o §4.1): what happened in one
 * sentence, then the script's own error summary, then the retry fact. The
 * sentence is the script exit when the failure incident ran one, else the
 * dictionary sentence of the cause — never a raw code. A summary holding only
 * a code, or a sentence the classifier made from a code, is treated as the
 * code and dropped ({@link reportedFailureSummary}). `''` when nothing is
 * known. An orphaned tile's badge says only `중단됨`, so here its cause's
 * category leads the sentence when the cause classifies as one.
 *
 * @param {FailureTile} failure
 * @param {string|undefined} [status] - The attempt status.
 * @returns {string}
 */
function failureCauseText(failure, status) {
  const operation = failure.operation || null;
  const classified =
    status === 'orphaned' ? mappedFailureCategory(failure.cause) : null;
  const cause_line = failure.hub_stop_missing
    ? '결과 줄이 없어 허브가 창을 닫았습니다.'
    : isRunnerMismatchFailure(failure)
      ? RUNNER_MISMATCH_SENTENCE
      : failureCauseLine(failure.cause, failure.cause_detail);
  const sentence =
    operation && typeof operation.exit_code === 'number'
      ? scriptExitSentence(operation.kind, operation.exit_code)
      : keptSessionSentence(
          failure,
          classified === null || cause_line.startsWith(classified)
            ? cause_line
            : cause_line === UNKNOWN_FAILURE_TEXT || cause_line === ''
              ? classified
              : `${classified} — ${cause_line}`
        );
  const reported = summaryText(
    reportedFailureSummary(operation?.summary, failure.cause) ||
      reportedFailureSummary(failure.summary, failure.cause)
  );
  const summary = reported && reported !== sentence ? reported : '';
  const retry = operation?.retry_same_error
    ? '자동 재시도 1회도 같은 오류'
    : operation?.retry_exhausted
      ? '자동 재시도 1회도 실패'
      : failure.recovery_launches || '';
  const head =
    sentence && summary
      ? `${sentence.endsWith('.') ? sentence : `${sentence}.`} ${summary}`
      : sentence || summary;
  return [head, retry].filter((part) => part.length > 0).join(' · ');
}

/**
 * A failed tile's one status badge text (UI-lx9o §4.1): `⛔ <범주>[ · <단계>]`.
 *
 * @param {FailureTile} failure
 * @param {string|undefined} status - The attempt status; `orphaned` always
 * reads `중단됨` — the attempt was cut off, and whatever the cause classifies
 * as is said by the slot-3 cause line, not by the badge.
 * @returns {string}
 */
function failureBadgeText(failure, status) {
  const category =
    status === 'orphaned' ? '중단됨' : failureCategory(failure.cause) || '실패';
  const stage = failureStageWord(failure);
  return `⛔ ${category}${stage ? ` · ${stage}` : ''}`;
}

/**
 * The slot-3 cause line element; nothing without material (fail-quiet).
 *
 * @param {FailureTile} failure
 * @param {string|undefined} status - The attempt status.
 */
function failureCauseTemplate(failure, status) {
  const text = failureCauseText(failure, status);
  return text ? html`<p class="rtile__cause">${text}</p>` : '';
}

/**
 * @typedef {Object} FailureDetailMaterial
 * @property {import('../../protocol.js').WaitReason[]} wait_reasons
 * @property {import('./lane-model.js').InteractiveSessionView[]|undefined} interactive_sessions
 * @property {Set<string>} on_card - The labels of the controls this card
 * draws right now; `다음` names no other control.
 */

/**
 * A control named in a sentence — `[이름]`, or a list of them joined by `, `
 * and ` 또는 ` — with the panel it sits in (`상세 패널의 `) and the particle or
 * `를 눌러` that ties it to the rest.
 *
 * @type {RegExp}
 */
const CONTROL_RUN =
  /(?:[가-힣]+ 패널의 |⋯ 다른 작업에서 )?\[[^\]]+\](?:(?:, | 또는 )\[[^\]]+\])*(?:[를을] 눌러|으로|로|[를을])?/g;

/**
 * One `다음` sentence of a failed tile's detail with only the controls the card
 * draws (UI-lx9o §4.2): a control the card does not draw is left out of a list,
 * and a run naming none of them is dropped with its particle, so the sentence
 * still says the condition that releases the failure. The shared sentence
 * itself is never changed; only this rendering of it is. `''` when nothing
 * but punctuation would remain.
 *
 * @param {string} line
 * @param {Set<string>} on_card
 * @returns {string}
 */
function withOnCardControls(line, on_card) {
  const text = line.replace(CONTROL_RUN, (run) => {
    const names = [...run.matchAll(/\[([^\]]+)\]/g)].map((match) =>
      match[1].trim()
    );
    const kept = names.filter((name) => on_card.has(name));
    if (kept.length === names.length) {
      return run;
    }
    if (kept.length === 0) {
      return '';
    }
    const panel = run.slice(0, run.indexOf('['));
    const tail = run.slice(run.lastIndexOf(']') + 1);
    const listed = kept.map((name) => `[${name}]`);
    return `${panel}${
      listed.length === 1
        ? listed[0]
        : `${listed.slice(0, -1).join(', ')} 또는 ${listed[listed.length - 1]}`
    }${tail}`;
  });
  const tidy = text
    .replace(/ {2,}/g, ' ')
    .replace(/ ([.,])/g, '$1')
    .replace(/(?:,| 또는)(?= [—·]|$)/g, '')
    .replace(/^[\s—·]+|[\s—·]+$/g, '')
    .trim();
  return /[가-힣A-Za-z0-9]/.test(tidy) ? tidy : '';
}

/**
 * The `다음` lines of a failed tile's detail (UI-lx9o §4.2): the live
 * conversation's guidance first whenever a conversation is live (during a
 * handoff or takeover too), else the 해결 sentence, then the failure's own
 * next step, the verdict reason, the release, the other reasons and the wait
 * clocks — what the wait popup carried, which a failed tile no longer draws.
 * The shared sentences stay as they are: only here a `검증 실패` that is not
 * this failure's category reads the category, and a control the card does not
 * draw is left out of the sentence ({@link withOnCardControls}) rather than
 * the sentence being dropped.
 *
 * @param {FailureTile} failure
 * @param {FailureDetailMaterial} material
 * @param {number} now
 * @returns {{ lines: string[], anchor: string }}
 */
function failureNextLines(failure, material, now) {
  const parts = waitDetailParts({
    held_kind: null,
    wait_reasons: material.wait_reasons,
    interactive_sessions: material.interactive_sessions,
    now
  });
  // The shared wait sentences call every repair a `검증 실패`; only a failed
  // verify operation is one, so the others read this failure's category.
  const category =
    failure.operation?.kind === 'verify'
      ? ''
      : failureCategory(failure.cause) || '';
  /** @param {string} line */
  const said = (line) =>
    category && category !== '검증 실패'
      ? line.replaceAll('검증 실패', category)
      : line;
  /**
   * @param {string[]} lines
   * @param {boolean} shared - Shared wait sentences, which alone get `said`.
   */
  const kept = (lines, shared) =>
    lines
      .filter((line) => typeof line === 'string' && line.length > 0)
      .map((line) =>
        withOnCardControls(shared ? said(line) : line, material.on_card)
      )
      .filter((line) => line.length > 0);
  const others = kept(parts ? parts.others : [], true);
  // A live conversation's guidance leads even when a handoff or takeover
  // keeps the wait sentences from naming it.
  const live = liveConversationResolution(material.interactive_sessions);
  const lines = [
    ...kept(
      [
        live ? `해결 — ${live}` : parts ? parts.resolution : '',
        parts ? parts.inquiry : ''
      ],
      true
    ),
    ...kept([failureNextText(failure, false)], false),
    ...kept(
      [parts ? parts.verdict_reason : '', parts ? parts.release : ''],
      true
    ),
    ...(others.length > 0 ? [`다른 사유 ${others.length}`, ...others] : []),
    ...(parts ? parts.clocks : [])
  ];
  return { lines: [...new Set(lines)], anchor: parts ? parts.anchor : '' };
}

/**
 * The raw codes of the `실패 코드` row: the cause, and the landing reason when
 * the cause does not already carry it as a segment.
 *
 * @param {FailureTile} failure
 * @returns {string[]}
 */
function failureRawCodes(failure) {
  const cause = typeof failure.cause === 'string' ? failure.cause : '';
  const reason =
    failure.quickfix_lane &&
    typeof failure.quickfix_landing?.reason === 'string'
      ? failure.quickfix_landing.reason
      : '';
  return [
    cause,
    reason && !failureSegments(cause).includes(reason) && reason !== cause
      ? reason
      : ''
  ].filter((code) => code.length > 0);
}

/**
 * The ONE detail box of a failed tile (UI-lx9o §4.2), opened by its status
 * badge: 경위 (incident lines, oldest first), 다음, and the collapsed 세부 that
 * alone holds raw codes. A `[deploy]` condition wait keeps
 * {@link failurePopoverTemplate}.
 *
 * @param {FailureTile|null} failure
 * @param {FailureDetailMaterial} material
 * @param {number} now
 * @returns {import('lit-html').TemplateResult|''}
 */
function failureDetailTemplate(failure, material, now) {
  if (!failure || failure.open !== true) {
    return '';
  }
  const incidents = Array.isArray(failure.incidents) ? failure.incidents : [];
  const next = failureNextLines(failure, material, now);
  const resume_label = RESUME_LABELS[failureResumeKind(failure)];
  const codes = failureRawCodes(failure);
  const recovery = failure.recovery_line || null;
  const landing =
    failure.quickfix_lane && failure.quickfix_landing
      ? failure.quickfix_landing
      : null;
  const landing_text = landing
    ? [
        typeof landing.cursor === 'string'
          ? Object.hasOwn(LANDING_STEP_LABELS, landing.cursor)
            ? LANDING_STEP_LABELS[landing.cursor]
            : landing.cursor
          : null,
        typeof landing.head_sha === 'string'
          ? landing.head_sha.slice(0, 7)
          : null
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const cost = failure.usage?.total_cost_usd;
  const execution_text = [
    failure.runner,
    failure.model,
    failure.observed_effort ?? failure.effort,
    failure.speed,
    typeof cost === 'number' && Number.isFinite(cost)
      ? `$${cost.toFixed(2)}`
      : null
  ]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .join(' · ');
  const log_line = logStateTemplate(failure);
  const detail = failure.cause_detail;
  const retry_history = failure.recovery_launches;
  return html`<div
    class="rtile__failure-pop"
    role="dialog"
    aria-label="실패 상세"
  >
    <dl class="rtile__failure-kv">
      ${incidents.length > 0
        ? html`<div>
            <dt>경위</dt>
            <dd>
              <ol class="rtile__history" data-seam="tile-incidents">
                ${incidents.map(
                  (row) =>
                    html`<li
                      class="rtile__history-row${row.failure === true
                        ? ' rtile__incident--failure'
                        : ''}"
                    >
                      ${historyTimeText(row.at)
                        ? html`<span class="rtile__history-at"
                            >${historyTimeText(row.at)}</span
                          >`
                        : ''}<span class="rtile__history-summary"
                        >${row.summary}</span
                      >
                    </li>`
                )}
              </ol>
            </dd>
          </div>`
        : ''}
      ${next.lines.length > 0
        ? html`<div>
            <dt>다음</dt>
            <dd>
              <ul class="rtile__failure-next">
                ${next.lines.map((line) => html`<li>${line}</li>`)}
              </ul>
            </dd>
          </div>`
        : ''}
    </dl>
    ${failure.landed
      ? html`<p class="rtile__failure-landed">
          이미 base에 착지됨 — ${resume_label}로 배포·정리를 재개
        </p>`
      : ''}
    <details class="rtile__failure-more">
      <summary>세부</summary>
      <dl class="rtile__failure-kv">
        ${codes.length > 0
          ? html`<div>
              <dt>실패 코드</dt>
              <dd>
                <div>${failureCodeWords(failure.cause)}</div>
                ${codes.map((code) => html`<div><code>${code}</code></div>`)}
              </dd>
            </div>`
          : ''}
        ${recovery
          ? html`<div>
              <dt>복구 판정</dt>
              <dd>
                <div>${recovery.summary}</div>
                ${recovery.code
                  ? html`<div><code>${recovery.code}</code></div>`
                  : ''}
              </dd>
            </div>`
          : ''}
        ${landing_text
          ? html`<div>
              <dt>착지 단계</dt>
              <dd>${landing_text}</dd>
            </div>`
          : ''}
        ${execution_text
          ? html`<div>
              <dt>실행</dt>
              <dd>${execution_text}</dd>
            </div>`
          : ''}
        ${failure.attempt_id
          ? html`<div>
              <dt>attempt id</dt>
              <dd>
                <code>${failure.attempt_id}</code>
                <button
                  type="button"
                  class="op-btn op-btn--icon op-btn--ghost rtile__attempt-copy"
                  data-attempt-id=${failure.attempt_id}
                  title="attempt id 복사"
                  aria-label="attempt id 복사"
                >
                  ⧉
                </button>
              </dd>
            </div>`
          : ''}
        ${log_line
          ? html`<div>
              <dt>로그</dt>
              <dd>${log_line}</dd>
            </div>`
          : ''}
        ${detail?.reason
          ? html`<div>
              <dt>가드/원인</dt>
              <dd>${detail.reason}</dd>
            </div>`
          : ''}
        ${detail?.command
          ? html`<div>
              <dt>명령</dt>
              <dd><code>${detail.command}</code></dd>
            </div>`
          : ''}
        ${retry_history
          ? html`<div>
              <dt>재시도 이력</dt>
              <dd>${retry_history}</dd>
            </div>`
          : ''}
      </dl>
      <div class="rtile__failure-tools">
        ${failure.attempt_id
          ? html`<button
              type="button"
              class="op-btn rtile__session"
              title="실패 세션 기록 열기"
              aria-label="세션 기록"
            >
              ▤ 세션 기록
            </button>`
          : ''}${legendLinkTemplate(next.anchor)}
      </div>
    </details>
    ${failure.history_content ?? ''}
  </div>`;
}

/**
 * @typedef {Object} MonitorTileOverlay
 * @property {string} [repo] - Owning workspace identity in the Monitor header;
 * clicking it goes to that repo's Worker tab (UI-eey2 §7, UI-us7l).
 * @property {string} [root_dir] - The badge's tooltip.
 * @property {import('./activity-label.js').Activity|null} [last_activity] -
 * The attempt's last non-thinking transcript line (§9.3).
 * @property {RunningTile['legs']} [legs] -
 * Delegation legs; only the unfinished ones are spelled out.
 * @property {import('./lanes.js').DependencyChips|null} [dependency_chips] -
 * 의존·겹침 칩 (§5.1). 실행중 타일도 `⛓ blocked` · `⧉ 겹침` · `scope 없음`을
 * 모두 받는다 (UI-anna §4·§5.3): 이미 출발한 레인에서 blocked는 "선행이 아직
 * 닫히지 않았다"를 말하고, 그것은 사용자가 보고 판단할 사실이다.
 */

/**
 * Monitor repo identity in slot 1 (UI-us7l).
 *
 * @param {MonitorTileOverlay|null} monitor
 * @returns {import('lit-html').TemplateResult|''}
 */
function monitorTileHead(monitor) {
  if (!monitor || !monitor.repo) {
    return '';
  }
  return html`<span
    class="worker-card__repo rtile__repo"
    title=${monitor.root_dir || ''}
    >${monitor.repo}</span
  >`;
}

/**
 * Claude 서브에이전트 중 Codex 세션을 띄우기만 하는 전달자의 `agent_type`
 * (dotfiles `codex-runner`). 실행 정보가 없는 전달자 행은 기존대로 숨긴다.
 * 서버는 실행 정보를 읽은 행을 대응하는 Codex 행이 생길 때까지 표시한다.
 */
const FORWARDER_AGENT_TYPES = new Set(['codex-runner']);

/**
 * Shared 진행 줄 of a running tile (UI-eey2 §7): 최근 활동 · 위임 칩.
 * 실행중 타일은 stepper를 그리지 않는다 — 활동 줄과 위임 칩이 이미 진행을
 * 말하고, stepper는 높이만 차지했다. 끝난 위임은 `위임 완료 n` 한 칩으로 접고
 * 목록은 툴팁으로 물러난다 ("기본은 접고 중요한 것만", 스펙 §2). 재료가 없는
 * 줄은 통째로 생략한다.
 *
 * 의존 칩은 슬롯 4라 이 함수가 싣지 않는다 (UI-251y §2). landing 진행도
 * 같은 슬롯 3이고 이 줄 뒤에 오므로, 의존 칩을 여기 붙이면 슬롯 4가
 * 슬롯 3보다 앞선다.
 *
 * 작업을 모를 때 세션 타일이 `session_ref`로 자기 transcript 파일을 알면 그
 * 파일의 마지막 이벤트 시각이 활동 줄을 대신한다 — bead 갱신 시각보다 "언제
 * 마지막으로 움직였나"에 가까운 사실이다. 그것이 없을 때만 `갱신 n 전`이다.
 *
 * @param {MonitorTileOverlay|null} monitor
 * @param {number} now
 * @param {boolean} paused
 * @param {{ updated_at: number|string|null, last_event_at?: number|null }|null} [session]
 * @returns {import('lit-html').TemplateResult|''}
 */
function monitorTileBody(monitor, now, paused, session = null) {
  if (!monitor) {
    return '';
  }
  const activity = monitor.last_activity || null;
  const activity_label = activityLabel(activity);
  const activity_text = [activity_label.label, activity_label.detail]
    .filter(Boolean)
    .join(' · ');
  const activity_at =
    activity && typeof activity.at === 'number' ? activity.at : null;
  const legs = (Array.isArray(monitor.legs) ? monitor.legs : []).filter(
    (leg) =>
      leg &&
      !(
        !leg.show_forwarder &&
        typeof leg.agent_type === 'string' &&
        FORWARDER_AGENT_TYPES.has(leg.agent_type)
      )
  );
  const live_legs = legs.filter((leg) => leg && leg.state === 'live');
  const done_legs = legs.filter((leg) => leg && leg.state === 'done');
  const failed_legs = legs.filter((leg) => leg && leg.state === 'failed');
  const interrupted_legs = legs.filter(
    (leg) => leg && leg.state === 'interrupted'
  );
  const session_event_age =
    session && typeof session.last_event_at === 'number'
      ? formatRelativeTime(session.last_event_at, now)
      : '';
  const session_update_age = session
    ? formatRelativeTime(session.updated_at, now)
    : '';
  // 나이 글자는 `[data-ts]`라 ticker가 렌더 없이 고친다 (UI-yu2o).
  const session_activity =
    session && session_event_age
      ? timeSpan(session.last_event_at, 'rel', now, {
          cls: 'rtile__activity-text',
          pre: '최근 활동 '
        })
      : session && session_update_age
        ? timeSpan(session.updated_at, 'rel', now, {
            cls: 'rtile__activity-text',
            pre: '갱신 '
          })
        : '';
  return html`${activity_text
    ? html`<div class="rtile__activity${paused ? ' is-paused' : ''}">
        <span class="rtile__activity-dot" aria-hidden="true"></span>
        <span
          class="rtile__activity-text rtile__activity-text--${activity_label.tone}"
          title=${activity_label.title}
          >${activity_text}</span
        >
        ${activity_at !== null
          ? timeSpan(activity_at, 'rel', now, { cls: 'rtile__activity-age' })
          : ''}
      </div>`
    : session_activity
      ? // 전사 한 줄이 아니라 파일 mtime·bead 갱신 시각이므로 점은 살아있음을
        // 주장하지 않는다 (§6) — 초록 점은 라이브 전사만 얻는다.
        html`<div class="rtile__activity rtile__activity--session">
          <span class="rtile__activity-dot" aria-hidden="true"></span>
          ${session_activity}
        </div>`
      : ''}${legs.length > 0
    ? html`<div class="rtile__legs">
        ${live_legs.slice(0, 2).map((leg) => liveLeg(leg, now))}
        ${live_legs.length > 2
          ? html`<details class="rtile__delegation-group rtile__more-legs">
              <summary class="rtile__leg">
                위임 중 ${live_legs.length - 2}개 더 보기
              </summary>
              ${live_legs.slice(2).map((leg) => liveLeg(leg, now))}
            </details>`
          : ''}
        ${delegationGroup('완료', 'done', done_legs)}${delegationGroup(
          '실패',
          'failed',
          failed_legs
        )}${delegationGroup('중단', 'interrupted', interrupted_legs)}
      </div>`
    : ''}`;
}

/** @param {NonNullable<RunningTile['legs']>[number]} leg
 * @param {number} now
 */
function liveLeg(leg, now) {
  const activity = activityLabel(leg.last_activity);
  const at = leg.last_activity?.at ?? leg.last_event_at;
  return html`<div class="rtile__leg rtile__leg--live">
    <span>위임 중 · ${leg.label}${legUsageText(leg)}</span> ${activity.title ||
    at
      ? html`<div class="rtile__activity">
          <span
            class="rtile__activity-text rtile__activity-text--${activity.tone}"
            title=${activity.title}
            >${activity.title || '최근 활동'}</span
          >
          ${timeSpan(at, 'rel', now, { cls: 'rtile__activity-age' })}
        </div>`
      : ''}
  </div>`;
}

/** @param {any} leg - One visible delegation. */
function legUsageText(leg) {
  const input_output_total =
    (leg?.native || leg?.runtime === 'codex' || leg?.runtime === 'agy') &&
    leg?.usage
      ? Number.isFinite(leg.usage.total_tokens)
        ? leg.usage.total_tokens
        : Number.isFinite(leg.usage.input_tokens) ||
            Number.isFinite(leg.usage.output_tokens)
          ? (Number.isFinite(leg.usage.input_tokens)
              ? leg.usage.input_tokens
              : 0) +
            (Number.isFinite(leg.usage.output_tokens)
              ? leg.usage.output_tokens
              : 0)
          : null
      : null;
  const tokens =
    input_output_total !== null
      ? `τ ${input_output_total.toLocaleString('en-US')}`
      : formatUsageTotalWithCost(leg?.usage);
  const price =
    typeof leg?.price_usd === 'number' && Number.isFinite(leg.price_usd)
      ? `$${leg.price_usd.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}${
          leg.price_basis === 'estimated' ? ' 추정' : ''
        }`
      : leg?.usage && leg?.price_basis === 'none'
        ? '단가 없음'
        : '';
  const facts = [tokens, price].filter(Boolean);
  return facts.length > 0 ? ` · ${facts.join(' · ')}` : '';
}

/**
 * @param {string} label - Korean terminal label.
 * @param {string} state - CSS state.
 * @param {any[]} legs - Delegations in the terminal group.
 */
function delegationGroup(label, state, legs) {
  if (legs.length === 0) {
    return '';
  }
  return html`<details class="rtile__delegation-group">
    <summary
      class=${`rtile__leg rtile__leg--${state}`}
      title=${`${label}된 위임: ${legs.map((leg) => leg.label).join(', ')}`}
    >
      위임 ${label} ${legs.length}
    </summary>
    <ul class="rtile__delegation-details">
      ${legs.map((leg) => html`<li>${leg.label}${legUsageText(leg)}</li>`)}
    </ul>
  </details>`;
}

/**
 * @param {{ exec?: string, attempt_id?: string|null, interactive_sessions?: import('./lane-model.js').InteractiveSessionView[] }} item
 */
function sessionLaneView(item) {
  if (item.exec !== 'session') {
    return undefined;
  }
  return (item.interactive_sessions || []).find(
    (entry) =>
      entry.kind === 'session_lane' &&
      entry.attempt_id === item.attempt_id &&
      (entry.provider === 'claude' || entry.provider === 'codex')
  );
}

/**
 * The interactive transcript belonging to this session-lane attempt.
 *
 * @param {Parameters<typeof sessionLaneView>[0]} item
 * @returns {SessionRefView|null}
 */
export function sessionLaneRef(item) {
  const view = sessionLaneView(item);
  if (!view || typeof view.session_id !== 'string' || !view.session_id) {
    return null;
  }
  return {
    provider: view.provider,
    session_id: view.session_id,
    current: true,
    locality: 'local',
    index: 0,
    host: '',
    last_event_at: null,
    resume_command: null
  };
}

/**
 * `▤ 세션` — 세션 타일의 transcript 열기 버튼 (UI-4xzk §6.4). Worker 타일과 같은
 * 클래스·같은 자리(경과 뒤, `세션` 배지 앞)다 — 같은 조작이 타일 종류마다 다른
 * 곳에 있으면 사용자가 버튼을 찾는 자리가 폭이 아니라 종류에 따라 달라진다.
 *
 * 다른 머신이거나 파일이 없으면 열 것이 없으므로 `disabled`다. 버튼을 지우지
 * 않는 것은, 세션이 있다는 사실 자체는 참이고 그 이유를 title이 말하기 때문이다.
 *
 * @param {SessionRefView|null} current
 * @param {boolean} [pending]
 * @returns {import('lit-html').TemplateResult|''}
 */
function sessionOpenButton(current, pending = false) {
  if (!current && !pending) {
    return '';
  }
  const blocked = current ? SESSION_OPEN_BLOCKED[current.locality] || '' : '';
  return html`<button
    type="button"
    class="op-btn rtile__session"
    ?disabled=${pending || blocked.length > 0}
    aria-disabled=${ifDefined(pending ? 'true' : undefined)}
    title=${ifDefined(pending ? undefined : blocked || '라이브 세션 열기')}
    aria-label=${pending ? '라이브 세션 확인 중' : '라이브 세션 열기'}
  >
    ${pending ? '▤ 세션 · 확인 중' : '▤ 세션'}
  </button>`;
}

/**
 * @param {RunningTile} tile
 */
function sessionLaneButton(tile) {
  const current = sessionLaneRef(tile);
  return sessionOpenButton(current, !current && Boolean(sessionLaneView(tile)));
}

/**
 * `마무리` — the slot-6 button of a direct session tile (UI-lxxf §3.2). The
 * decision, its text, and its title come from the tile's `finish_action`;
 * nothing here re-judges it. A `마무리 중` text carries the live elapsed time
 * since the remembered send (UI-wjrm).
 *
 * @param {RunningTile} tile
 * @param {number} now
 * @param {boolean} busy
 * @returns {import('lit-html').TemplateResult|''}
 */
function sessionFinishButton(tile, now, busy) {
  const action = tile.finish_action;
  if (!action) {
    return '';
  }
  return html`<button
    type="button"
    class="op-btn rtile__finish"
    ?data-legacy-finish=${!hasDirectHub(tile.direct_session)}
    ?disabled=${busy || !action.enabled}
    title=${action.title}
  >
    ${busy ? '확인 중' : action.label}${busy || action.sent_at === undefined
      ? ''
      : timeSpan(action.sent_at, 'clock', now, { pre: ' · ' })}
  </button>`;
}

/**
 * The body of a tile that is WAITING rather than running (UI-5ym8 §8, 선행 대기
 * 계층 §5.2).
 *
 * A `retry_wait` tile carries the action foot and nothing else, and not even
 * that when the projection withholds both buttons (2026-08-29 held-tile-discard
 * §5.1): its badge already says how many tries are left and
 * when the next one fires, so a summary line would only make the grid taller
 * while the queue works. The ladder retries by itself; the foot's
 * `[지금 재시도]` only pulls THIS bead's rung to now (2026-10-01
 * stall-reconcile D9), which the caller composes in front of `폐기`.
 *
 * A `parked` tile has exactly two things to say: the one line the session left
 * behind, and the two exits. The buttons sit in an action foot rather than in
 * the header, because the header's right end already carries 상태 (카드 문법
 * §5.1) and two more buttons there push it onto a second line at narrow widths.
 *
 * A waiting tile puts its dependency chips after the summary. Prerequisite
 * and provider holds place their route after dependencies and before actions.
 *
 * No `재시도`, because the blocker closing re-dispatches the bead by itself
 * (§3 D3) and a button that races that would spend a session on a bead that is
 * still blocked. No 이력 block either: this ending has no attempt history to
 * explain — the session never started.
 *
 * `parked` and `retry_wait` carry no 4a chip: no spec puts one on either, and
 * widening the change would alter tiles this design never judged.
 *
 * @param {'parked'|'retry_wait'|'waiting'|'provider_hold'} kind
 * @param {FailureTile|WaitTile|HoldTile|null} held - 대기 중인 attempt의 투영.
 * @param {import('lit-html').TemplateResult|''} discard_actions - 실패 타일이 쓰는
 * `.rtile__discard`와, 그 작업이 아카이브 단계에서 실패했을 때 뒤따르는
 * `.rtile__discard-abandon` 그대로. 같은 정리이므로 두 번째 조작을 만들지 않는다.
 * 폐기 버튼이 없으면 `''`이라 foot 자체가 재료 없는 줄이 된다.
 * @param {import('lit-html').TemplateResult|''} [detail_rows] - Dependency
 * and route rows in card order.
 * @param {import('lit-html').TemplateResult|''} [resolve_action] - 폐기 무리에
 * 붙지 않은 짝(`[이어하기]`, 확인 필요의 대화 인계). 짝은 어느 held
 * 타일에서나 슬롯 6 foot이다 (UI-18a5 §3.2).
 * @param {ReturnType<typeof otherActionsMenu>} [menu]
 * @param {boolean} [discard_failed] - `true`면 같은 실패를 다루는 폐기 짝
 * (`[이어하기]` · `[Worker에 작업 재개 요청]`)을 대화 인계 조작보다 먼저
 * 그린다.
 * @returns {import('lit-html').TemplateResult|''}
 */
function heldBodyTemplate(
  kind,
  held,
  discard_actions,
  detail_rows = '',
  resolve_action = '',
  menu = '',
  discard_failed = false
) {
  if (kind === 'provider_hold') {
    const hold = /** @type {HoldTile|null} */ (held);
    const relogin = hold?.relogin;
    const switch_reason =
      hold?.kind === 'usage_limit' && !hold.switch_ready_at
        ? autoSwitchText(hold.auto_switch)
        : '';
    const account_key = relogin?.account_key;
    const summary = relogin?.summary || switch_reason;
    return html`${summary
        ? html`<p class="rtile__held-summary">${summary}</p>`
        : ''}${detail_rows}
      <div class="rtile__foot">
        ${account_key
          ? html`<button
              type="button"
              class="op-btn rtile__relogin"
              @click=${(/** @type {MouseEvent} */ event) => {
                event.stopPropagation();
                event.currentTarget?.dispatchEvent(
                  new CustomEvent('claude-relogin-guide', {
                    bubbles: true,
                    detail: account_key
                  })
                );
              }}
            >
              재로그인
            </button>`
          : ''}
        ${resolve_action}${discard_actions}${menu}
      </div>`;
  }
  if (kind === 'retry_wait') {
    return html`${detail_rows}
    ${discard_actions || resolve_action || menu
      ? html`<div class="rtile__foot">
          ${resolve_action}${discard_actions}${menu}
        </div>`
      : ''}`;
  }
  const wait = kind === 'waiting' ? /** @type {WaitTile|null} */ (held) : null;
  const summary = wait?.recovery
    ? wait.recovery.sentence
    : summaryText(held?.summary);
  if (kind === 'waiting') {
    return html`${summary
      ? html`<p class="rtile__held-summary">${summary}</p>`
      : ''}${detail_rows}
    ${discard_actions || resolve_action || menu
      ? html`<div class="rtile__foot">
          ${resolve_action}${discard_actions}${menu}
        </div>`
      : ''}`;
  }
  // 파킹 타일도 같은 블록을 싣는다 (§9): 팝오버가 없는 타일이므로 이력이
  // 보일 자리가 본문뿐이다.
  const history = historyBlockTemplate(/** @type {FailureTile|null} */ (held));
  return html`${summary
    ? html`<p class="rtile__held-summary">${summary}</p>`
    : ''}${history}${detail_rows}
  ${discard_actions || resolve_action || menu
    ? html`<div class="rtile__foot">
        ${discard_failed
          ? html`${discard_actions}${resolve_action}`
          : html`${resolve_action}${discard_actions}`}${menu}
      </div>`
    : ''}`;
}

/**
 * Whether a conversation or a person holds this bead's session right now — an
 * interactive record not yet settled. Such a tile's operations belong to the
 * ADR UI-nuwy conversation-record table, so ✕ stays off it (2026-10-01
 * stall-reconcile D7); the server refuses the same case as
 * `interactive_session_active`.
 *
 * @param {RunningTile} tile
 * @returns {boolean}
 */
function conversationHolds(tile) {
  const views = tile.interactive_sessions;
  return (
    tile.continuity?.phase === 'conversation' ||
    (Array.isArray(views) &&
      views.some(
        (view) =>
          Boolean(view) &&
          view.settled_at === null &&
          // The hub exposes its own window through continuity on the tile.
          !(
            view.kind === 'session_lane' &&
            (tile.exec === 'session' || tile.continuity) &&
            view.attempt_id === tile.attempt_id
          )
      ))
  );
}

/**
 * The session hub's own reason for refusing to type a resume.
 *
 * @param {string} [reason]
 */
function resumeRefusalText(reason = '') {
  if (['target_changed', 'state_changed'].includes(reason)) {
    return '보내는 순간 창이 바뀜';
  }
  if (reason === 'user_typing') {
    return '작성 중인 입력이 있음';
  }
  return ['unreadable', 'unreadable_or_busy', 'timeout'].includes(reason)
    ? '창을 읽지 못함'
    : reason || '사유 미확인';
}

/**
 * What a Worker window waits for, in one line. A stop a person may continue
 * (UI-npf7) says why it stopped, and once a resume is reserved what that waits
 * for. A closed stop says why it stopped in the card's body, so only its
 * reservation is left for this line.
 *
 * @param {RunningTile} tile
 * @param {Record<string, string>} messages - Words of the passing reasons.
 * @returns {string}
 */
function windowWaitText(tile, messages) {
  const control = tile.continuity;
  const stop = tile.human_resume;
  const closed = stop ? stop.window === 'closed' : tile.waiting === true;
  const reason = control?.reason || '';
  if (stop && (stop.pending || (closed && tile.resume_refused))) {
    const held = (closed ? tile.resume_refused : reason) || '';
    if (!stop.pending) {
      return endedResumeText(held);
    }
    return stop.pending === 'slot_wait'
      ? '재개 예약됨 · 자리가 나면 이어짐'
      : [
          '재개 예약됨',
          stopSentence(held, false)
            ? ''
            : messages[held] || resumeHoldText(held) || '',
          '확인되면 이어짐'
        ]
          .filter(Boolean)
          .join(' · ');
  }
  if (closed && stopSentence(reason, false)) {
    return '';
  }
  if (control?.fix_ids?.length && (!reason || reason === 'prerequisite')) {
    return control.fixed
      ? `고치는 이슈가 모두 닫힘 · ${RESUME_HINT}`
      : `고치는 이슈(${control.fix_ids.join(', ')})가 ${control.fix_ids.length > 1 ? '모두 ' : ''}닫히면 이어짐`;
  }
  if (
    stop &&
    (!reason || reason === 'technical_wait' || reason === stop.reason)
  ) {
    return stopSentence(stop.reason, true) ?? '';
  }
  return reason
    ? messages[reason] || stopSentence(reason, false) || '조작 결과 확인 필요'
    : '';
}

/**
 * One running-session tile. A click opens the bead detail like every other lane
 * surface (UI-k59y §3) — the live transcript is the tile's own [▤ 세션] button,
 * so the tile is not the one place on this board where the default click means
 * something else. The drawer's tile keeps its `.rtile--sel` ring.
 *
 * `options.monitor` adds the monitor tab's extra lines (UI-eey2 §7) —
 * 레포 배지 · 활동 · 위임/의존 칩. Omitted — every Worker call —
 * renders exactly as before. Exported since UI-eey2 so the monitor renders the
 * SAME tile rather than a second one that drifts.
 *
 * @param {RunningTile} tile
 * @param {number} now
 * @param {string|null} [selected_attempt]
 * @param {{ monitor?: MonitorTileOverlay|null, chipPresets?: import('../../utils/chip-preset-binding.js').ChipPresetContext|null }} [options]
 * @returns {import('lit-html').TemplateResult}
 */
export function runningTile(tile, now, selected_attempt = null, options = {}) {
  // 세션이 잡은 이슈 (UI-yrzu §6): attempt가 없으므로 운영할 것도 열 로그도
  // 없다. 껍데기와 클릭 계약은 Worker 타일과 같다 — 같은 사실은 같은 모양.
  const session = tile.kind === 'session';
  const direct_session = session && !tile.attempt_id;
  const has_native_usage = Array.isArray(tile.legs)
    ? tile.legs.some((leg) => leg?.native === true && leg.usage)
    : false;
  const has_included_native_usage = Array.isArray(tile.legs)
    ? tile.legs.some(
        (leg) =>
          leg?.native === true && leg.usage && leg.usage_included === true
      )
    : false;
  // 계약 값의 마지막 유효 항목이 현재 세션이다 (UI-4xzk §3.1). 없으면 이 타일은
  // 자기 정체를 모르므로 UI-yrzu §6 그대로 그린다 (fail-quiet).
  const session_current =
    session && Array.isArray(tile.session_refs)
      ? tile.session_refs.find((view) => view && view.current === true) || null
      : null;
  const failed = tile.failed === true;
  const failure = failed ? tile.failure || null : null;
  const failure_resume_wait = failure?.attempt_failure_resume_pending === true;
  // A `[deploy]` condition wait (dotfiles-rnyd9) keeps the failure slot and
  // popover — its exits are the failure's — but is not drawn as a failure.
  const condition_wait = failure !== null && isConditionWait(failure.cause);
  // 실패 타일은 상태를 배지 하나, 원인을 문장 하나로 말한다 (UI-lx9o §4.1):
  // 대기 배지·대기 본문·경과 낱말은 같은 사실의 두 번째 표기라 그리지 않는다.
  const failure_tile =
    failure !== null && !condition_wait && !failure_resume_wait;
  // 파킹·backoff 대기는 실패가 아니다 (UI-5ym8 §2): 같은 투영을 읽지만 실패
  // 뱃지도 팝오버도 얻지 않고, 큐가 계속 간다는 사실이 색으로도 보여야 한다.
  const parked = tile.parked === true && !failed;
  const retry_wait = tile.retry_wait === true && !failed && !parked;
  // 선행 대기는 셋째 held 상태다 (선행 대기 계층 §5.2). 앞의 둘과 배타로 판정해
  // 하나의 배타 자리(상태 뱃지)를 두 상태가 동시에 차지하지 못하게 한다.
  const waiting = tile.waiting === true && !failed && !parked && !retry_wait;
  const deployment = tile.deployment;
  const provider_hold =
    tile.provider_hold === true &&
    !failed &&
    !parked &&
    !retry_wait &&
    !waiting;
  const park = parked ? tile.failure || null : null;
  const wait = waiting ? tile.wait || null : null;
  const hold = provider_hold ? tile.hold || null : null;
  // 일시정지 행의 답 대기 사유 (UI-6kj0 §3.2)는 `▶ 재개`의 인계 재료일 뿐이다:
  // 슬롯 1 판정 칩·본문·시각 줄을 얻지 않고, 대화 상태는 대화 칩과 슬롯 3 진행
  // 줄이 말한다.
  const wait_reasons = (tile.wait_reasons || []).filter(
    (reason) => !(tile.user_paused === true && reason.kind === 'awaiting_user')
  );
  const external = externalWaitCardParts(tile, now);
  // 외부 대기는 다섯째 held 상태다 (UI-l48z §4.1). 술어는 레코드가 아니라
  // 사유다 — 레코드 없는 `wait_record_missing` 사유도 그 출구를 가져야 한다.
  // Worker 소유 대기는 `waiting` attempt라 앞에서 먼저 잡힌다.
  const external_wait =
    !!external.badge &&
    !failed &&
    !parked &&
    !retry_wait &&
    !waiting &&
    !provider_hold;
  const held =
    parked || retry_wait || waiting || provider_hold || external_wait;
  // 외부 대기 조작은 held 타일에서 슬롯 6 foot이다 (UI-l48z §4.3); 다른 대기
  // 조작은 자리를 바꾸지 않는다.
  const external_foot = held ? external.actions : '';
  // 조작은 사유 전부에서 모으고 (§6.2), 배지·본문·시각은 카드당 하나다 (§6).
  const wait_lines = wait_reasons.map((reason) =>
    held && reason.kind === 'external_job'
      ? { actions: '' }
      : waitReasonLines(reason, { now })
  );
  const retry_detail =
    retry_wait && tile.retry?.delivery_reason
      ? deliverySentence(tile.retry.delivery_reason)
      : retry_wait &&
          tile.retry?.deferred_reason &&
          Object.hasOwn(RETRY_DEFERRALS, tile.retry.deferred_reason)
        ? RETRY_DEFERRALS[tile.retry.deferred_reason]
        : '';
  const wait_representative = representativeWaitReason(wait_reasons);
  const wait_body_lines = external.badge
    ? external
    : wait_representative
      ? waitReasonLines(
          /** @type {import('../../protocol.js').WaitReason} */ (
            wait_representative
          ),
          { now, interactive_sessions: tile.interactive_sessions }
        )
      : { badge: '', body: '', actions: '', times: '' };
  const paused = !!tile.paused;
  const control = tile.continuity;
  // 창은 남기고 실행 자리를 반납한 대기다 (UI-h75o). 모양만 대기 타일과 같다:
  // `held`로 올리면 대기 중에도 쓰는 일시정지·폐기·내리기가 머리줄에서 빠진다.
  const slot_released_wait =
    control?.phase === 'waiting' &&
    control.slot === false &&
    !failed &&
    !held &&
    !paused;
  // 대기 중인 타일에 시계를 돌리면 멈춰 있는 것이 일하는 것처럼 읽힌다.
  // held 타일의 경과/상태 라벨은 그리지 않는다 (§6.2) — 슬롯 1 배지가 이미 그
  // 종류와 판정을 말한다. 실패 타일도 같다 (UI-lx9o §4.1): `⛔ <범주>` 배지가
  // `실패`·`중단됨`을 이미 말한다.
  const clock_live =
    !failed &&
    !held &&
    !paused &&
    !slot_released_wait &&
    typeof tile.started_at === 'number';
  const elapsed =
    failed || held
      ? held || failure_tile || failure_resume_wait
        ? ''
        : tile.status_label || (tile.status === 'orphaned' ? '중단됨' : '실패')
      : paused
        ? '일시정지'
        : slot_released_wait
          ? '대기 중'
          : [tile.status_label, '—'].filter(Boolean).join(' · ');
  // 도는 시계는 `[data-ts]` 글자라 ticker가 렌더 없이 1초마다 고친다 (UI-yu2o).
  const elapsed_el = clock_live
    ? timeSpan(tile.started_at, 'clock', now, {
        cls: 'rtile__elapsed',
        ...(tile.status_label ? { pre: `${tile.status_label} · ` } : {})
      })
    : html`<span class="rtile__elapsed">${elapsed}</span>`;
  // 오케 칩이 종전 `formatAttemptTuple` 줄을 대신한다 (§4); 워커 칩만 있어도
  // meta 줄은 그려져야 하므로 표시 조건은 두 칩의 존재로 판정한다.
  const exec_chips =
    !session &&
    tile.exec_chips &&
    (tile.exec_chips.orchestration || tile.exec_chips.worker)
      ? tile.exec_chips
      : null;
  // A running session-lane tile opens its interactive transcript in slot 1
  // (UI-i40h). Slot 3 keeps its conversation state.
  const session_lane_running =
    !session && tile.exec === 'session' && !failed && !held && !paused;
  const stopping = control?.phase === 'pausing' || control?.phase === 'closing';
  const messages = /** @type {Record<string,string>} */ ({
    verification: '진행 중인 검사 결과 확인 중',
    prerequisite: '선행 작업 대기',
    provider: '하위 실행 한도 회복 대기',
    user_typing: '작성 중인 입력 유지',
    limit_input_unreadable:
      '사용량 한도로 멈춤 · 입력칸을 확인할 수 없어 창을 열어 두었습니다',
    owner_mismatch: '이슈 담당 확인 필요',
    slot_wait: '실행 자리 대기',
    observe_only: '원래 창 확인 필요',
    unconfirmed: '조작 결과 확인 중',
    awaiting_quiescence: '실행 중인 작업이 멈추기를 기다리는 중',
    awaiting_exit: '원래 창의 종료 확인 중',
    reconcile_request: '원래 조작의 처리 결과 확인 중',
    resume_refused: `재개 입력이 거절됨(${resumeRefusalText(control?.refusal)}) · ${tile.human_resume ? '▶ 재개로' : '⋯ 다른 작업의 [Worker에 작업 재개 요청]으로'} 다시 시도`,
    question_changed: '원래 질문과 답변이 일치하는지 확인 필요',
    question_open: '원래 창에서 질문을 닫으면 창을 정리합니다',
    leaf_limit_recovered: '한도 회복 · 원래 질문에서 답해 주세요',
    pr: 'PR 처리 대기',
    deployment: '배포 결과 확인 중'
  });
  const details = [
    control &&
    tile.interactive_sessions?.some(
      (entry) =>
        entry.kind === 'session_lane' &&
        entry.attempt_id === tile.attempt_id &&
        entry.conversation?.reentry === 'unconfirmed'
    )
      ? '원래 창 확인 필요'
      : control?.question || control?.disposition === 'awaiting_answer'
        ? '답 대기'
        : control?.disposition === 'takeover'
          ? '이 대화에서 마무리'
          : control?.phase === 'conversation'
            ? control.disposition === 'hold'
              ? '보류'
              : '사용자 확인 필요'
            : '',
    windowWaitText(tile, messages),
    tile.discord_delivery?.state === 'failed'
      ? 'Discord 미전달'
      : tile.discord_delivery?.state === 'unknown'
        ? 'Discord 전달 미확인'
        : ''
  ]
    .filter(Boolean)
    .join(' · ');
  const session_lane_chip = session ? '' : sessionLaneChipTemplate(tile);
  const limit_reason = sessionLaneView(tile)?.codex_limit_reason;
  const lineage = formatContinuationLineage(tile);
  const usage_options = {
    scope: { has_native_usage, has_included_native_usage },
    direct_session
  };
  const provider_badges = providerUsageBadges(tile.usage, usage_options);
  const usage_label = formatUsageTotalWithCost(tile.usage);
  // Same badge style the lane rows use — a resolution session is a different
  // KIND of run, not a louder one.
  const conflict_badge = tile.verify_repair
    ? held || failed
      ? null
      : paused
        ? '검증 복구 일시정지'
        : '검증 복구 중'
    : tile.conflict_resolution
      ? paused
        ? '충돌 해소 일시정지'
        : '충돌 해소'
      : null;
  // 이 세션이 선언 base가 아닌 곳을 향해 일하고 있다 (UI-j6wa §3). 툴바 칩이
  // 워크스페이스의 base를 상시 말하므로, 타일은 그와 다를 때만 입을 연다.
  const base_badge = tile.base_exception || null;
  const landing = tile.landing;
  const sel = tile.attempt_id && tile.attempt_id === selected_attempt;
  const monitor = options.monitor || null;
  const repo_chip = monitorTileHead(monitor);
  const lane_chip = session ? '' : laneOriginChipTemplate(tile.lane_origin);
  // plan 묶음 칩은 5a 좌표다 (UI-ruwu §2): 레인 출처 칩 다음, route 앞. 재료가
  // 없으면 빈 문자열이라 줄 판정에 영향이 없고, 팝업은 아래 meta 끝이 싣는다.
  const plan_chip = planChipTemplate(
    /** @type {any} */ (tile),
    tile.chip_popover?.chip_key === 'plan'
  );
  // 의존·겹침 칩은 슬롯 4다 (UI-251y §2): 활동·위임 줄과 landing 진행이
  // 모두 슬롯 3이므로 그 뒤에 선다.
  const monitor_relations = dependencyChipsTemplate(
    prerequisiteChips(monitor?.dependency_chips, tile)
  );
  const monitor_body = monitorTileBody(
    monitor,
    now,
    paused || slot_released_wait,
    session
      ? {
          updated_at: tile.updated_at ?? null,
          last_event_at:
            session_current && session_current.locality === 'local'
              ? session_current.last_event_at
              : null
        }
      : null
  );
  // 세션 타일의 meta 줄은 exec_receipt 칩 하나다 (§6): 계정·토큰은 attempt가
  // 있어야 아는 사실이고, 이 타일에는 attempt가 없다. 라벨은 SHA를 뺀
  // `<kind>:<actor[:effort]>`이고 전체 값은 툴팁이 싣는다.
  const session_receipt = session
    ? tile.workflow?.chips?.exec_receipt || null
    : null;
  // route 칩은 헤더가 아니라 meta 줄이 싣는다: 분류 사실은 슬롯 5고, 헤더에
  // 끼면 좁은 타일에서 조작 버튼이 통째로 다음 줄로 밀린다 (UI-251y §2).
  const route_chip =
    held &&
    !external_wait &&
    !(tile.workflow?.chips?.route || tile.workflow?.route)
      ? ''
      : routeChipTemplate(tile.workflow);
  const source_chips = creationSourceChipsTemplate(tile);
  const coordinates =
    lane_chip || plan_chip || route_chip || source_chips
      ? html`<div class="worker-chips worker-chips--coords">
          ${lane_chip}${plan_chip}${route_chip}${source_chips}
        </div>`
      : '';
  // Bead 속성 칩은 다른 레인과 같은 슬롯 1, `P n` 뒤다 (UI-refs §3.2) — 같은
  // 공유 템플릿이 같은 칩·같은 클릭을 낸다. 그 칩의 사유 팝업은 머리줄 아래에
  // 열리고, 나머지 판정 팝업(plan)은 지금처럼 meta 줄 끝이다. 팝업은 조작 묶음
  // 뒤 머리줄의 마지막 자식이다 (§3.6): 640px 이하에서 정적 블록이 되는 팝업이
  // 조작 묶음 앞에 서면 조작을 다음 줄로 민다.
  const attr_chips = attributeChipsTemplate(
    /** @type {any} */ ({ ...tile, id: tile.bead_id }),
    options.chipPresets || null
  );
  const attr_open = attributePopoverOpen(tile);
  const head_popover =
    tile.chip_popover && attr_open
      ? chipPopoverTemplate(tile.chip_popover.content)
      : '';
  const chip_popover =
    tile.chip_popover && !attr_open
      ? chipPopoverTemplate(tile.chip_popover.content)
      : '';
  const session_receipt_chip = session_receipt
    ? html`<span
        class="ui-chip ctl-chip ctl-chip--exec-receipt"
        title=${`exec_receipt ${formatExecReceipt(session_receipt)}`}
        >${`${session_receipt.kind}:${execReceiptActor(session_receipt)}`}</span
      >`
    : '';
  // 세션 정체 칩은 exec_receipt 앞이다 (UI-4xzk §6.4): 슬롯 5 안에서도 "누가"가
  // "무엇으로 실행했나"보다 앞선다. 이력이 둘 이상일 때만 개수를 덧붙인다 —
  // 하나뿐인 이력은 셀 것이 없다.
  // 클릭 = 전체 세션 ID 복사 (UI-l48z §4.4): 사람이 자기 세션에서 잇는 출구다.
  const session_ref_chip = session_current
    ? html`<button
        type="button"
        class="ui-chip ctl-chip ctl-chip--sref"
        title=${`${session_current.provider}:${session_current.session_id}@${session_current.host}${
          (tile.session_refs || []).length >= 2
            ? ` · 이력 ${(tile.session_refs || []).length}`
            : ''
        } · 클릭하면 세션 ID 복사`}
        @click=${async (/** @type {Event} */ event) => {
          event.stopPropagation();
          const copied = await copyToClipboard(session_current.session_id);
          showToast(
            copied ? '복사됨' : '복사 실패',
            copied ? 'success' : 'error',
            1200
          );
        }}
      >
        ${sessionRefLabel(session_current)}
      </button>`
    : '';
  const tile_meta =
    coordinates ||
    session_ref_chip ||
    session_receipt_chip ||
    session_lane_chip ||
    tile.difficulty?.source ||
    tile.workflow?.review_selections?.length ||
    exec_chips ||
    provider_badges.length > 0 ||
    usage_label
      ? html`<div class="rtile__meta">
          ${coordinates}${session_ref_chip ||
          session_receipt_chip ||
          session_lane_chip ||
          tile.difficulty?.source ||
          tile.workflow?.review_selections?.length ||
          exec_chips ||
          provider_badges.length > 0 ||
          usage_label
            ? html`<div class="worker-chips worker-chips--run">
                ${assignmentChip(tile)}${reviewSelectionChip(
                  tile.workflow?.review_selections
                )}${session_ref_chip}${session_receipt_chip}${session_lane_chip}${session
                  ? ''
                  : execChipsTemplate(exec_chips)}
                ${provider_badges.length > 0
                  ? provider_badges.map(
                      (badge) =>
                        html`<span class="worker-usage" title=${badge.tooltip}
                          >${badge.label}</span
                        >`
                    )
                  : usage_label
                    ? html`<span
                        class="worker-usage"
                        title=${usageTooltip(tile.usage, usage_options)}
                        >${usage_label}</span
                      >`
                    : ''}
              </div>`
            : ''}${chip_popover}
        </div>`
      : '';
  // 상태 뱃지는 슬롯 1이다 (UI-251y §3.1): 다른 카드가 이미 정체성 줄에서
  // 말하는 종류의 사실이라 타일만 제목 아래에 두면 같은 사실이 두 자리에서
  // 읽힌다. 둘 다 드물게만 서므로 헤더 폭에 상시 부담을 주지 않는다.
  const failure_badges =
    failure && !failure_resume_wait
      ? html`<button
            type="button"
            class="ui-chip rtile__failure-badge${condition_wait
              ? ' rtile__held-badge'
              : ''}"
            data-attempt-id=${failure.attempt_id}
            aria-expanded=${failure.open === true ? 'true' : 'false'}
            aria-label=${condition_wait ? '대기 상세' : '실패 상세'}
          >
            ${condition_wait
              ? `⏳ ${failureCategory(failure.cause) || '실패'}`
              : failureBadgeText(failure, tile.status)}
          </button>
          ${failure.halted_auto_advance
            ? html`<span class="rtile__auto-halted">자동 진행 꺼짐</span>`
            : ''}`
      : '';
  // 보류 기록이 사라진 공급자 보류 타일은 같은 배지 자리에서 자동 재개의 거절을
  // 말한다 (2026-10-01 stall-reconcile D5). 재료가 없으면 null이라 지금 그대로다.
  const refusal_badge = provider_hold ? autoResumeRefusalBadge(hold) : null;
  // 판정 칩 슬롯은 하나다 (카드 문법 §5.1): 실패 뱃지가 서는 그 자리에 파킹과
  // backoff·선행·공급자 대기가 선다. 다섯은 배타적이라 폭이 늘지 않는다.
  const wait_status_badge = failure_resume_wait
    ? waitStatusBadge({ held_kind: 'retry_wait', label: '자동 재개 대기', now })
    : failure_tile || deployment
      ? ''
      : tile.deploy_wait
        ? html`<span class="worker-mini__badge"
            >${tile.deploy_wait.label}</span
          >`
        : external.badge ||
          waitStatusBadge({
            held_kind: parked
              ? 'parked'
              : retry_wait
                ? 'retry_wait'
                : waiting
                  ? 'waiting'
                  : provider_hold
                    ? 'provider_hold'
                    : null,
            held: wait,
            hold,
            wait_reasons,
            interactive_sessions: tile.interactive_sessions,
            now,
            // 재시도 대기 라벨은 회차와 예약 시각까지 말한다 (§5.2 "기존 문구").
            ...(retry_wait
              ? {
                  label: retryWaitBadgeText(tile.retry).replace('↻ ', ''),
                  ...(tile.retry?.delivery_state
                    ? {
                        release:
                          retry_detail || '반영 후 남은 단계를 확인합니다.'
                      }
                    : {})
                }
              : {}),
            ...(refusal_badge
              ? {
                  text: refusal_badge.text,
                  verdict: refusal_badge.verdict,
                  release: refusal_badge.release
                }
              : {})
          });
  // 재시도 중인 거절은 슬롯 7에 다음 시도 시각을 둔다 (D5). 시각 줄은 카드당
  // 하나이고, 이 배지가 카드를 대표하므로 다른 사유의 시각보다 앞선다.
  const refusal_times =
    refusal_badge && refusal_badge.next_at !== null
      ? html`<div class="worker-mini__times wait-reason__times">
          다음 ${formatClockLocal(refusal_badge.next_at, now)}
        </div>`
      : '';
  const status_badges = html`${conflict_badge
    ? html`<span class="ui-chip worker-mini__badge">${conflict_badge}</span>`
    : ''}${base_badge
    ? html`<span
        class="worker-mini__badge"
        title="이 세션의 target base가 워크스페이스 선언 base와 다릅니다"
        >${base_badge}</span
      >`
    : ''}${failure_badges}${wait_status_badge}`;
  // 세션 타일의 수정 시각은 활동 줄이 "갱신 n 전"으로 이미 말한다 (§6) —
  // 같은 사실을 두 줄로 쓰지 않는다.
  const times_el = session ? '' : timesMeta(tile);
  // 실패 타일의 재개 버튼이 무엇을 하는지는 착지 실패 사유가 정한다 (UI-8h1x
  // §3.3a). 보이는 문구만 바꾸면 보조기술과 툴팁이 계속 "같은 세션"이라고 잘못
  // 안내하므로 셋을 함께 분기한다.
  const resume_kind = failureResumeKind(failure);
  const resume_label = RESUME_LABELS[resume_kind];
  const resume_title =
    resume_kind === 'settlement'
      ? '착지 후 정리 절차를 다시 실행 (세션을 열지 않습니다)'
      : resume_kind === 'restart'
        ? '작업 파일을 유지하고 현재 설정으로 새 대화 시작'
        : '같은 세션으로 이어서 진행';
  const checking = directBusy(
    tile.root_dir || '',
    tile.bead_id,
    SESSION_CONTINUE_DIRECT,
    session_current
  );
  const finishing = directBusy(
    tile.root_dir || '',
    tile.bead_id,
    SESSION_FINISH_OP,
    session_current
  );
  const resolve_label = checking ? '확인 중' : tile.resolve_label || '';
  const existing_actions = tile.deploy_actions
    ? deployActionsTemplate(tile.deploy_actions)
    : tile.resolve_action
      ? html`<button
          type="button"
          class="op-btn rtile__resolve"
          data-resolve-op=${tile.resolve_op || ''}
          data-resolve-attempt=${tile.resolve_attempt_id || ''}
          ?disabled=${checking || tile.resolve_enabled === false}
          title=${tile.resolve_title ||
          '별도 해결 세션을 엽니다 — Worker로 넘기면 Worker가 이 행을 잇습니다'}
          aria-label=${resolve_label}
        >
          ${resolve_label}
        </button>`
      : '';
  const exclude = exclusionButton(tile.deploy_card);
  const resolve_only = exclude
    ? html`${existing_actions}${exclude}`
    : existing_actions;
  const menu = otherActionsMenu(tile, 'rtile');
  const discard_button =
    tile.discard?.action && !(failed && failure?.landed === true)
      ? html`<button
          type="button"
          class="op-btn op-btn--danger rtile__discard"
          data-operation-id=${tile.discard.operation?.operation_id || ''}
          data-confirmation=${failure?.confirmation || 'unmerged'}
          ?disabled=${!tile.discard.enabled}
          title=${tile.discard.title}
          aria-label=${tile.discard.label}
        >
          ${tile.discard.label}
        </button>`
      : '';
  // 아카이브 단계에서 영구 실패한 폐기의 세 번째 출구 (discard-abandon §3.1).
  const abandon_button =
    tile.discard?.abandon?.action === true &&
    !(failed && failure?.landed === true)
      ? html`<button
          type="button"
          class="op-btn rtile__discard-abandon"
          data-operation-id=${tile.discard.operation?.operation_id || ''}
          data-operation-kind=${tile.discard.operation?.kind || ''}
          title=${tile.discard.abandon.title}
          aria-label=${tile.discard.abandon.label}
        >
          ${tile.discard.abandon.label}
        </button>`
      : '';
  const anchor = tile.pair_anchor ?? null;
  const session_at_discard = anchor === 'discard' && discard_button !== '';
  const session_at_external = anchor === 'external' && external_foot !== '';
  const resolve_button =
    session_at_discard || session_at_external ? '' : resolve_only;
  const discard_actions =
    discard_button || abandon_button
      ? html`${session_at_discard
          ? resolve_only
          : ''}${discard_button}${abandon_button}`
      : '';
  // A discard retry and its abandon action move together to slot 6.
  const discard_slot1 = anchor === 'discard' ? '' : discard_actions;
  const discard_paired =
    anchor === 'discard' && !session ? discard_actions : '';
  const pair_foot =
    resolve_button || discard_paired || menu
      ? html`<div class="rtile__foot">
          ${resolve_button}${discard_paired}${menu}
        </div>`
      : '';
  // 외부 작업 완료 타일의 짝: 세션 버튼이 fork 재개 바로 앞에 선다.
  const external_pair = session_at_external
    ? html`${resolve_only}${external_foot}`
    : external_foot;
  // 폐기가 진행 중인 attempt는 그 작업이 처분을 쥐고 있다 — 서버도 내리기를
  // `discard_in_progress`로 거부하므로 두 조작을 함께 세우지 않는다.
  const discard_running = Boolean(tile.discard && tile.discard.operation);
  // ✕ Worker에서 내리기 (2026-10-01 stall-reconcile D7): 구현 attempt 타일 중
  // 실행 중·일시정지·공급자 보류·재시도 대기·실패·외부 작업 타일에만 선다.
  // 확인 필요·세션 대기와 대화·사람 인수 중인 타일의 조작은 ADR UI-nuwy의 대화
  // 레코드 표가 정하고, PR 대기(충돌 해소 세션)와 세션 타일은 대상이 아니다.
  // 대기 타일 중 외부 작업만 남는 것은 배지 술어(`external.badge`)가 정한다.
  const withdraw_button =
    !session &&
    Boolean(tile.attempt_id) &&
    !parked &&
    !(waiting && !external.badge) &&
    tile.conflict_resolution !== true &&
    !discard_running &&
    !conversationHolds(tile)
      ? html`<button
          type="button"
          class="op-btn op-btn--icon op-btn--ghost rtile__withdraw"
          title="Worker에서 내리기 — 작업은 보존"
          aria-label="Worker에서 내리기 — 작업은 보존"
        >
          ✕
        </button>`
      : '';
  // [지금 재시도] (D9): 이 Bead의 재시도 예약만 지금으로 당긴다 — 큐 전체를
  // 움직이던 은퇴한 조작(UI-a5l2)과 다르다. 자리는 슬롯 6 foot의 `폐기` 앞이다.
  const retry_now_button =
    retry_wait && !discard_running && tile.retry?.delivery_state !== 'adopted'
      ? html`<button
          type="button"
          class="op-btn rtile__retry-now"
          aria-busy=${ifDefined(tile.launch?.busy ? 'true' : undefined)}
          title=${tile.retry?.delivery_state === 'check'
            ? '반영 결과만 다시 확인합니다'
            : '예약 시각을 기다리지 않고 지금 재시도 — 재시도 횟수는 그대로 쓴다'}
          aria-label="지금 재시도"
        >
          지금 재시도
        </button>`
      : '';
  // 작업 종류 분류 (UI-kyky §3.1). 실행 타일은 배경을 켜지 않는다 — '실행 중'
  // 자체가 §3.1이 우선한다고 정한 상태 표현이라 이 그리드의 어떤 타일도 중립이
  // 아니다. `data-route`는 칩과 같은 분류를 실어 두 표면이 어긋나지 않게 한다.
  const route_tone = routeCardTone(tile.workflow, false);
  const spec_authoring_launches = specAuthoringActionsTemplate(tile);
  return html`<div
    class="rtile${sel ? ' rtile--sel' : ''}${paused
      ? ' rtile--paused'
      : ''}${failed
      ? condition_wait || failure_resume_wait
        ? ' rtile--held rtile--compact'
        : ' rtile--failed rtile--compact'
      : ''}${held ? ' rtile--held rtile--compact' : ''}${slot_released_wait
      ? ' rtile--held'
      : ''}${parked ? ' rtile--parked' : ''}${retry_wait
      ? ' rtile--retry-wait'
      : ''}${waiting ? ' rtile--waiting' : ''}${session
      ? ' rtile--session'
      : ''}${provider_hold ? ' rtile--provider-hold' : ''}${external_wait
      ? ' rtile--external-wait'
      : ''}${tile.filter_match === false ? ' is-dimmed' : ''}"
    data-bead-id=${tile.bead_id}
    data-current-provider=${ifDefined(session_current?.provider)}
    data-current-session=${ifDefined(session_current?.session_id)}
    data-root-dir=${ifDefined(tile.root_dir)}
    data-attempt-id=${tile.attempt_id || ''}
    data-route=${ifDefined(route_tone.route)}
  >
    <div class="rtile__hd">
      <div class="rtile__hd-main">
        <span
          class="rtile__dot${session ? ' rtile__dot--session' : ''}"
          aria-hidden="true"
        ></span>
        ${repo_chip}
        <span class="rtile__id" title="클릭하면 ID 복사">${tile.bead_id}</span>
        ${priorityBadgeTemplate(tile.priority)}${lineage
          ? html`<span class="rtile__resumed" title=${lineage}>↻</span>`
          : ''}${session && !external_wait
          ? html`<span
              class="rtile__session-badge"
              title=${tile.status === 'open'
                ? 'Worker가 아닌 세션이 맡은 이슈 · 아직 in_progress 클레임 전'
                : 'Worker가 아닌 세션이 in_progress로 잡은 이슈'}
              >직접 세션</span
            >`
          : ''}${status_badges}${interactiveSessionBadgesTemplate(
          tile.interactive_sessions,
          { bead_id: tile.bead_id, now }
        )}${attr_chips}${launchLabel(tile.launch)}
      </div>
      <div class="rtile__hd-actions">
        ${stopping
          ? html`<span class="rtile__elapsed"
              >${control?.phase === 'closing' ? '종료 중' : '정지 중'}</span
            >`
          : ''}${interactiveSessionClosingTemplate(
          tile.interactive_sessions
        )}${cardConversationDiscordTemplate(tile, {
          pending: !failure_tile
        })}
        ${wait_lines.map((line) => line.actions)}${session
          ? html`${typeof tile.started_at === 'number' && !external_wait
              ? elapsed_el
              : ''}${sessionOpenButton(session_current)}`
          : !deployment && typeof tile.deploy_wait?.started_at === 'number'
            ? timeSpan(tile.deploy_wait.started_at, 'clock', now, {
                cls: 'rtile__elapsed'
              })
            : !deployment && !landing?.operation && (clock_live || elapsed)
              ? elapsed_el
              : ''}
        ${session || held
          ? ''
          : session_lane_running && !control
            ? html`${sessionLaneButton(tile)}${sessionLaneDiscordTemplate(
                tile.interactive_sessions
              )}${discard_slot1}`
            : failed
              ? html`${resume_kind === 'session'
                  ? ''
                  : html`<button
                      type="button"
                      class="op-btn rtile__resume"
                      data-resume-kind=${resume_kind}
                      ?disabled=${failure?.resume_eligible === false}
                      title=${failure?.resume_eligible === false
                        ? failure.resume_reason || `${resume_label} 불가`
                        : resume_title}
                      aria-label=${resume_label}
                    >
                      ↻ ${resume_label}
                    </button>`}
                ${discard_slot1}`
              : html`${session_lane_running
                  ? sessionLaneButton(tile)
                  : html`<button
                      type="button"
                      class="op-btn rtile__session"
                      title="라이브 세션 열기"
                      aria-label="라이브 세션 열기"
                    >
                      ▤ 세션
                    </button>`}
                ${paused || tile.pause_resume_mode
                  ? html`<button
                      type="button"
                      class="op-btn rtile__resume"
                      data-resume-mode=${tile.pause_resume_mode || 'dialog'}
                      data-handoff-attempt-id=${tile.pause_resume_attempt_id ||
                      ''}
                      ?disabled=${tile.pause_resume_mode === 'disabled'}
                      title=${tile.pause_resume_title ||
                      '같은 세션으로 이어서 재개 — 바로 재개하거나 지시를 입력할 수 있음'}
                      aria-label="재개"
                    >
                      ▶ 재개
                    </button>`
                  : ''}${paused
                  ? ''
                  : html`<button
                      type="button"
                      class="op-btn rtile__pause"
                      ?disabled=${stopping || tile.can_pause === false}
                      title=${stopping
                        ? '정지 결과 확인 중'
                        : tile.can_pause === false
                          ? '세션 ID 기록 전 — 일시정지 불가'
                          : '일시정지 (같은 세션으로 재개 가능)'}
                      aria-label="일시정지"
                    >
                      ⏸
                    </button>`}
                ${discard_slot1}`}${withdraw_button}${forceButton({
          kind: 'bead',
          bead_id: tile.bead_id
        })}
      </div>
      ${head_popover}
    </div>
    <div class="rtile__title">${tile.title}</div>
    ${details
      ? html`<div class="ui-notice">${details}</div>`
      : ''}${retry_detail
      ? html`<p class="rtile__held-summary">${retry_detail}</p>`
      : ''}${launchProgress(tile.launch)}${tile.continuation_label
      ? html`<div class="ui-notice">${tile.continuation_label}</div>`
      : ''}${tile.verify_failure
      ? html`<div class="ui-notice">
          이전 검증 실패 · ${tile.verify_failure}
        </div>`
      : ''}${resourceProgress(tile.resource)}${exclusionProgress(
      tile.deploy_card,
      tile.deploy_wait?.detail,
      tile.deploy_actions
    )}${tile.deploy_unknown
      ? '배포 대상을 확인할 수 없습니다. 목록을 다시 확인하세요.'
      : ''}${deployment
      ? mergeLiveProgressTemplate({ operation: deployment }, tile.root_dir)
      : ''}${humanWaitProgress(tile.human_wait)}${failure &&
    (failure_tile || failure_resume_wait)
      ? failureCauseTemplate(failure, tile.status)
      : wait_body_lines.body}${parked || waiting || paused
      ? interactiveProgressLineTemplate(tile.interactive_sessions, now)
      : ''}${sharedResolutionProgress(
      tile.interactive_sessions
    )}${specAuthoringProgressTemplate(tile, now)}${external_wait
      ? // 세션 소유 외부 대기 타일 (UI-l48z §4.1): 활동 줄 없이 4a·4b·5 재료와
        // 슬롯 6 조작만 싣는다.
        html`${monitor_relations}${tile_meta}${resourceUsage(
          tile.resource,
          tile.bead_id
        )}${external_foot || discard_actions || resolve_button || menu
          ? html`<div class="rtile__foot">
              ${resolve_button}${external_pair}${discard_actions}${menu}
            </div>`
          : ''}`
      : held
        ? heldBodyTemplate(
            parked
              ? 'parked'
              : retry_wait
                ? 'retry_wait'
                : waiting
                  ? 'waiting'
                  : 'provider_hold',
            parked
              ? wait_representative?.kind === 'awaiting_user' && park
                ? { ...park, summary: '' }
                : park
              : waiting
                ? wait_reasons.length > 0 && wait
                  ? { ...wait, summary: '', recovery: undefined }
                  : wait
                : hold,
            external_foot
              ? html`${external_pair}${discard_actions}`
              : retry_now_button
                ? html`${retry_now_button}${discard_actions}`
                : discard_actions,
            html`${monitor_relations}${coordinates
              ? html`<div class="rtile__meta">
                  ${coordinates}${chip_popover}
                </div>`
              : ''}${resourceUsage(tile.resource, tile.bead_id)}`,
            resolve_button,
            menu,
            parked && !!tile.discard?.error
          )
        : failed
          ? ''
          : html`${monitor_body}${session_lane_running
                ? limit_reason
                  ? html`<div
                      class="rtile__activity rtile__activity--session rtile__activity--session-lane"
                    >
                      ▤ Codex 한도 · ${limit_reason}
                    </div>`
                  : sessionLaneProgressTemplate(tile.interactive_sessions, now)
                : ''}
              ${landing
                ? html`<div class="rtile__landing">
                    ${landing.operation
                      ? mergeLiveProgressTemplate(landing, tile.root_dir)
                      : mergeCardStepTemplate(landing)}
                  </div>`
                : ''}
              ${monitor_relations}
              ${tile_meta}${resourceUsage(tile.resource, tile.bead_id)}
              ${discardReceiptTemplate(tile)}${session ? '' : pair_foot}
              ${times_el}
              <!-- 살아있음만 말하는 비의미적 액센트 (UI-58y2 데스크톱 §실행 타일).
         quick_fix landing의 실제 진행은 위의 별도 진행 줄이 소유한다.
         일시정지·대기 타일은 살아있지 않으므로 액센트도 없다. -->
              ${failed || paused || slot_released_wait
                ? ''
                : html`<div class="rtile__accent" aria-hidden="true"></div>`}`}
    ${failed && !held && lane_chip
      ? html`<div class="worker-chips worker-chips--coords">${lane_chip}</div>`
      : ''}${failed && !held && !external_wait ? pair_foot : ''}${session &&
    !external_wait &&
    (tile.finish_action || resolve_button || menu)
      ? html`<div class="rtile__foot">
          ${resolve_button}${sessionFinishButton(tile, now, finishing)}${menu}
        </div>`
      : ''}${spec_authoring_launches
      ? html`<div class="rtile__foot">${spec_authoring_launches}</div>`
      : ''}${refusal_times || wait_body_lines.times}${failure_tile
      ? failureDetailTemplate(
          failure,
          {
            wait_reasons,
            interactive_sessions: tile.interactive_sessions,
            on_card: new Set(
              [
                session || resume_kind === 'session' ? '' : resume_label,
                discard_button ? tile.discard?.label : '',
                abandon_button ? tile.discard?.abandon?.label : '',
                resolve_only ? resolve_label : '',
                ...(tile.other_actions || []).map((action) => action.label),
                ...wait_reasons.flatMap(cardExternalWaitLabels)
              ].filter((label) => typeof label === 'string' && label !== '')
            )
          },
          now
        )
      : failurePopoverTemplate(failure, now)}
  </div>`;
}

/**
 * The tile-overlay a Worker tile builds from its OWN fields (UI-4tud §4.3).
 * 종전에는 조립이 타일 밖 `Map`으로 같은 재료를 두 번 날랐다 — 그 두 번째
 * 경로가 없어지면서 판정만 여기로 옮겨 왔고 규칙은 그대로다.
 *
 * 세션 타일은 재료가 하나도 없어도 오버레이를 얻는다: 그래야 템플릿이 bead
 * 갱신 시각으로 물러선 활동 줄을 그린다 (UI-yrzu §6).
 *
 * @param {RunningTile} tile
 * @returns {MonitorTileOverlay|null}
 */
function tileOverlay(tile) {
  const last_activity =
    tile.last_activity && typeof tile.last_activity === 'object'
      ? tile.last_activity
      : null;
  const legs = Array.isArray(tile.legs) ? tile.legs : [];
  const chips = tile.dependency_chips || null;
  if (
    !last_activity &&
    legs.length === 0 &&
    !chips &&
    tile.kind !== 'session'
  ) {
    return null;
  }
  return {
    ...(last_activity ? { last_activity } : {}),
    ...(legs.length > 0 ? { legs } : {}),
    ...(chips ? { dependency_chips: chips } : {})
  };
}

/**
 * The status wording of one running lane item, one table for both tabs: an
 * orphaned failure reads `중단됨`, a parked session `확인 필요`, a wait
 * caused by a moved base `반영 대기`, and a landing stopped on a `[deploy]`
 * condition wait `대기` (dotfiles-rnyd9).
 *
 * @param {any} item - A lane-model running item.
 * @returns {string|undefined}
 */
function runningStatusLabel(item) {
  switch (item.run_state) {
    case 'failed':
      if (isConditionWait(item.failure?.cause)) {
        return '대기';
      }
      return item.status === 'orphaned' ? '중단됨' : '실패';
    case 'parked':
      return '확인 필요';
    case 'retry_wait':
      return '재시도 대기';
    case 'waiting':
      if (item.deploy_wait) {
        return item.deploy_wait.label;
      }
      if (item.wait?.recovery) {
        return item.wait.recovery.label || '';
      }
      return item.wait?.cause === 'base_moved' ? '반영 대기' : '선행 대기';
    case 'provider_hold':
      return '공급자 보류';
    default:
      return item.status_label;
  }
}

/**
 * Whether one running lane item gets a tile of its own — the one predicate the
 * Worker tab and the Monitor tab share (UI-f2sy §5). A running review session
 * is `non_occupying` and does not: its progress is the PR 대기 row's badge, and
 * a tile would stand the same bead in two lanes and aim the tile's operating
 * buttons, built for implementation attempts, at the review attempt (UI-hk74
 * §7, UI-d7fy §5.5). It is out of the lane's count and run total as well.
 *
 * @param {{ non_occupying?: boolean }} item
 * @returns {boolean}
 */
export function drawsRunningTile(item) {
  return item.non_occupying !== true;
}

/**
 * The tile input of one running lane item, built by the Worker tab and the
 * Monitor tab alike (ADR 0014): the whole item is spread so a field the lane
 * model learns reaches both tabs, and only the run-state flags, the shared
 * status wording and the view-local state are laid over it. The renderer
 * reads nothing else, so a hand-picked key list can no longer drift.
 *
 * @param {any} item - A lane-model running item.
 * @param {{ chip_popover?: RunningTile['chip_popover'], dependency_chips?: RunningTile['dependency_chips'], open_failure_detail?: string|null, card_history?: ReturnType<typeof import('./card-history.js').createCardHistory>, resolve_pending?: boolean, handoff_pending?: boolean }} [view]
 * @returns {RunningTile}
 */
export function runningTileInput(item, view = {}) {
  const expanded = view.open_failure_detail === item.attempt_id;
  const attempt = expanded ? view.card_history?.get() : null;
  return /** @type {any} */ ({
    ...item,
    bead_id: item.id,
    attempt_id: item.attempt_id || '',
    paused: item.run_state === 'paused',
    failed: item.run_state === 'failed',
    // 파킹·backoff 대기 (UI-5ym8 §8). 실패와 같은 자리(판정 칩)를 쓰되 실패는
    // 아니므로 별도 플래그다 — 하나로 합치면 큐가 멈췄다는 뜻이 딸려 온다.
    parked: item.run_state === 'parked',
    retry_wait: item.run_state === 'retry_wait',
    // 선행 대기와 공급자 보류도 같은 키로 싣는다 (선행 대기 계층 §5.4,
    // UI-jr8v §10): 빠지면 렌더러가 이 타일을 실행 중으로 그려 시계와 세션
    // 조작을 준다.
    waiting: item.run_state === 'waiting',
    wait: item.wait || null,
    provider_hold: item.run_state === 'provider_hold',
    hold: item.hold || null,
    status_label: runningStatusLabel(item),
    can_pause: item.can_pause !== false,
    dependency_chips: view.dependency_chips || undefined,
    chip_popover: view.chip_popover ?? null,
    failure: item.failure
      ? {
          ...item.failure,
          ...(attempt?.cause_detail
            ? { cause_detail: attempt.cause_detail }
            : {}),
          open: expanded,
          history_content: expanded ? view.card_history?.template() : undefined
        }
      : null,
    ...tileResolveFields(
      item,
      view.resolve_pending === true,
      view.handoff_pending === true
    )
  });
}

/**
 * Running grid. Renders one tile per running attempt; empty message otherwise.
 *
 * @param {RunningTile[]} tiles
 * @param {number} [now]
 * @param {string|null} [selected_attempt]
 * @returns {import('lit-html').TemplateResult}
 */
export function runningGridTemplate(
  tiles,
  now = Date.now(),
  selected_attempt = null
) {
  const list = Array.isArray(tiles) ? tiles : [];
  return html`<div class="worker-rungrid" id="worker-rungrid">
    ${list.length === 0
      ? html`<div class="worker-rungrid__empty">실행 세션 없음</div>`
      : list.map((t) =>
          runningTile(t, now, selected_attempt, { monitor: tileOverlay(t) })
        )}
  </div>`;
}
