# 결정 기록 (ADR)

진행 중인 작업은 `bd list --json`. 이 파일은 `adr-index.py`가 생성한다 — 직접 고치지 말 것.

## 현재 유효한 결정
| # | 제목 | 날짜 | 요약 |
| --- | --- | --- | --- |
| UI-94zb | [재시도 대기 중인 시도에 뒤늦은 반영을 귀속하는 근거](UI-94zb-late-delivery-adoption.md) | 2027-01-03 | 재시도 전에 원래 시도의 뒤늦은 반영을 확인하고 푸시 기록이 없으면 실행·리뷰·변경 이력과 실제 원격 포함이 모두 맞을 때만 남은 정산을 잇는다 |
| UI-gocc | [Worker가 직접 세션의 선행 대기를 추적하고 실행은 넘겨받지 않는다](UI-gocc-direct-session-prerequisite-wait.md) | 2027-01-02 | Worker가 직접 세션의 선행 대기를 추적하고 한 대화의 인수만 확인하며 직접 작업을 Worker 실행으로 전환하지 않는다 |
| UI-0cd2 | [종료된 시도의 대화에 들어간 글의 점유와 정산](UI-0cd2-ended-conversation-input.md) | 2027-01-02 | 종료 기록이 있는 대화에 들어간 사람의 글을 보호하고 같은 이슈의 중복 실행을 막으며 확인된 결과만 반영한다 |
| UI-xuyl | [Worker 창 유지와 Claude 사용량 한도 전환](UI-xuyl-worker-session-limit-switch.md) | 2027-01-01 | Worker는 대기와 일시정지 중 창을 유지하고 완료·내리기·실행을 이을 수 없는 경우에만 닫되, 사용량 한도로 멈추면 사람이 이어받은 창도 닫고 허용 계정의 새 창에서 같은 세션을 잇는다 |
| UI-yvny | [병합을 사용자가 결정하는 작업의 표시와 Worker의 보관](UI-yvny-merge-decision-contract-key.md) | 2026-12-25 | 병합을 사용자가 결정하는 작업은 초안 PR이 아니라 이슈의 계약 키로 표시하고 Worker는 그 PR을 보관한 채 사람의 병합이나 보관 해제를 기다린다 |
| UI-rj2g | [자동 재배치의 자격 실패 항목 제외](UI-rj2g-replan-excludes-failed-members.md) | 2026-12-25 | 자동 재배치는 자격이 안 되는 항목을 체크 해제처럼 빼고 서버가 다시 계산한 배치안을 다시 묻지 않고 반영한다 |
| UI-n22x | [Discord 조치 대기 버튼을 이슈 화면 클릭과 같은 사람 조치로 받는다](UI-n22x-discord-halt-actions-as-clicks.md) | 2026-12-25 | 허브가 사용자와 첫 답을 확인한 Discord 조치 대기 버튼은 이슈 화면 클릭과 같은 사람 조치로 받되 재시도와 세션 열기만 허용하고, 강제 요청 주소의 클릭 제한은 그대로 둔다 |
| UI-kbv2 | [같은 대화로 돌아가는 클릭과 자동 실행 전환을 나눈다](UI-kbv2-same-conversation-return.md) | 2026-12-25 | 같은 대화로 돌아가는 클릭은 창만 선택하거나 복원하며 Worker 인계와 자동 실행 전환은 사용자가 따로 선택한다 |
| UI-npf7 | [멈춘 Worker 작업의 사람 재개와 재개 창의 허락](UI-npf7-authority-stop-resume-grant.md) | 2026-12-24 | 멈춘 Worker 작업에서 사람의 재개는 원래 승인 범위 안에서 잇고 권한 대기의 재개 창에 적은 글은 그 멈춤 한 번의 허락으로 인정하며, 승인 키와 가드와 필수 검사는 대신하지 못한다 |
| UI-lwxx-3 | [사람이 요청한 배포는 앞선 실행의 종료가 불명이어도 실행한다](UI-lwxx-3-forced-deploy-past-unknown-run.md) | 2026-12-24 | 사람이 요청한 배포는 앞선 실행의 종료가 불명이어도 잠금이 잡히면 실행하고 사람이 지정한 실행 하나는 끝내고 진행할 수 있으며, 자동 후속 실행의 보류 조건과 포함 근거 연결 규칙은 유지한다 |
| UI-lwxx-2 | [강제로 확정한 검증·배포 결과는 그 작업의 정리로만 이어진다](UI-lwxx-2-forced-operation-results.md) | 2026-12-24 | 사람이 강제로 확정하거나 건너뛴 검증·배포·일회성 작업은 결과 불명이어도 forced 표시와 사유를 남기고 그 작업의 정리와 닫기로 이어지며, 다른 작업과 공유 인수의 성공 근거는 되지 않는다 |
| UI-lwxx | [사람이 요청한 강제 조작은 거절 대신 막는 조건을 치우고 처리한다](UI-lwxx-human-force-operations.md) | 2026-12-24 | 사람의 클릭이나 사용자가 요청한 대화의 세션이 보낸 강제 조작은 내부 보류·머지 전 검증·기록 대조를 넘어 처리하고 거절 대신 막는 조건을 먼저 정리하며, 병합 권한은 고른 PR과 커밋에만 붙고 자동·일괄 경로와 GitHub의 거절, 일반 병합 절차는 그대로 둔다 |
| UI-7y4p | [모니터 일괄 배치의 접수 기록과 복구](UI-7y4p-monitor-batch-placement.md) | 2026-12-22 | 모니터에서 접수한 선택은 서버가 보존하고 큐 반영과 결과를 함께 기록해 같은 요청을 한 번만 마친다 |
| UI-s1dc | [검증을 인계한 Worker의 구현 자리와 작업 소유권](UI-s1dc-verification-handoff.md) | 2026-12-21 | 검증을 인계한 Worker는 구현 자리만 반환하고 같은 시도의 작업 소유권과 복귀 지점을 유지한다 |
| UI-bl4f | [서버 공용 총괄 등급표의 저장과 판정](UI-bl4f-controller-grade-table.md) | 2026-12-19 | 서버 전체의 총괄 등급표를 beads-ui가 저장하고 dotfiles 선택기가 자동 판정에 적용한다 |
| UI-cx7h | [총괄 배정의 준비와 실행 기록](UI-cx7h-controller-assignment.md) | 2026-12-18 | 프리셋과 개별 설정의 auto로 총괄 배정을 준비하고 이슈 카드와 실제 실행이 같은 판정 기록을 사용한다 |
| UI-xa8m-2 | [대기열 조작별 변경 대조와 취소 보호](UI-xa8m-2-queue-action-conflicts.md) | 2026-12-17 | 대기열 조작은 선택한 대상과 실행 조건의 변경만 충돌로 판단하고 늦은 요청이 취소를 되돌리지 못하게 한다 |
| UI-xa8m | [추천을 쓸 수 없을 때의 대기열 등록](UI-xa8m-placement-fallback.md) | 2026-12-17 | 승인된 새 작업은 추천 실패에도 기본 자리에 넣고 선택 밖의 기존 작업을 이동하지 않는다 |
| UI-p683 | [병합 전에 바뀐 공유 스펙을 워커가 다시 검토한다](UI-p683-shared-spec-resume.md) | 2026-12-17 | 워커는 공유 원본 변경을 자체 리뷰로 넘기고 최신판 검증 후 기존 완료 의도를 이어간다 |
| UI-lbg7 | [선행이 있는 구현 인계를 실행 전에 대기로 정산](UI-lbg7-prerequisite-handoff-wait.md) | 2026-12-17 | 워커는 확인된 선행이 있는 구현 인계를 실행 전에 대기로 전환하고 기존 결정을 보존해 준비된 뒤 한 번 이어간다. |
| UI-gg7j | [CPU가 계속 바쁠 때 새 구현 세션 자동 시작 지연](UI-gg7j-cpu-busy-start-wait.md) | 2026-12-17 | 기기 CPU가 계속 바쁘면 새 구현 세션의 자동 시작만 상한 있는 시간 동안 미루고 자동 진행은 끄지 않는다 |
| UI-cfsz | [사용자가 지정한 레인 변경의 원자 적용](UI-cfsz-explicit-lane-relocation.md) | 2026-12-17 | 사용자가 지정한 레인 변경은 현재 실행을 유지하고 점유와 대기 순서를 함께 바꾼다 |
| UI-45ce-2 | [직접 반영 뒤 배포 대기와 정리 재개](UI-45ce-2-quickfix-deploy-wait.md) | 2026-12-17 | 직접 반영 뒤 배포 대기를 저장하고 실제 시작부터 실행 시간을 세며 성공 확인 뒤 자동으로 정리를 잇는다 |
| UI-45ce | [저장소별 검증·배포 대화와 개설별 실행 권한](UI-45ce-repo-shared-resolution-sessions.md) | 2026-12-17 | 검증·배포 해소 대화는 저장소와 종류별로 공유하고 각 개설의 결과와 실행 권한은 해당 실패 한 건에만 적용한다 |
| UI-ww0z | [PR 수리 목적과 판정 근거를 최초 요청에 귀속한다](UI-ww0z-pr-repair-continuity.md) | 2026-12-16 | PR 수리의 목적과 판정 근거는 최초 요청에 두고 실행 교체와 대기 복원 뒤에도 유지한다. |
| UI-qrte | [이슈 난이도와 실행별 설정의 수명 분리](UI-qrte-difficulty-assignment.md) | 2026-12-15 | 난이도와 실행 설정을 분리하고 이슈 직접 지정과 저장소 정책을 반영한 추천값은 실행마다 확정한다. |
| UI-jwac | [실행 전 보류된 배포의 생략과 직접 반영 정리 권한](UI-jwac-deploy-queue-exclusion.md) | 2026-12-15 | 실행 전 보류된 단일 배포의 명시적 생략은 해당 직접 반영 시도의 정리만 허용하며 배포 성공 증거로 쓰지 않는다 |
| UI-e82d5f8e3668 | [같은 서버에서 기존 화면과 조회 전용 화면을 비교한다](UI-e82d5f8e3668-read-only-preview.md) | 2026-12-15 | 기존 화면을 기본으로 유지하고 새 화면은 같은 서버의 별도 주소에서 조회로 시작하며 화면 복귀가 실행과 저장 상태를 바꾸지 않는다 |
| UI-wi8a | [검증과 배포의 진행 신호와 성공 판정을 분리한다](UI-wi8a-repo-operation-progress.md) | 2026-12-14 | 검증과 배포의 시간 연장은 각 작업의 기준 커밋이 정한 스크립트가 전용 통로로 알린 진전만 인정하며 성공은 종료 결과와 대상 확인으로 판정한다 |
| UI-jkxc | [저장소별 작업 배치 전략과 공통 추천](UI-jkxc-placement-strategy.md) | 2026-12-14 | beads-ui가 작업 관계를 저장소 전략에 따라 해석하고 화면과 대화가 그 추천을 공유한다 |
| UI-1800 | [자동 구현 후보를 세 등급으로 나눠 서버 전역에서 관리한다](UI-1800-delegation-tier-settings.md) | 2026-12-14 | 자동 구현 설정은 beads-ui 서버가 전역으로 소유하고 공통 등급별 후보와 기존 설정을 함께 제공하며 dotfiles는 조회 API로 읽는다 |
| UI-qjiq | [비교 탭의 과거 리뷰어 출처와 dotfiles 계약 소비](UI-qjiq-compare-historical-reviewer.md) | 2026-12-13 | dotfiles 계약 키 부재 시 표시를 생략한다. 비교 탭의 과거 리뷰어 이름은 검증된 읽기 전용 증거와 출처를 표시할 수 있으며 계약 키·품질 통계는 기존 규칙으로 읽는다. |
| UI-wksu | [agy 실행별 계정 지정과 머신 로그인 대체 금지](UI-wksu-agy-per-run-account-pin.md) | 2026-12-10 | agy 실행은 저장소가 정한 계정을 실행별로 받아 계정별 홈에서 돌고, 계정 지정에 실패하면 머신 로그인으로 대신 실행하지 않는다 |
| UI-wgnb | [리뷰 영수증 보류 행의 큐 등록과 자동 self 리뷰](UI-wgnb-review-hold-auto-self-review.md) | 2026-12-09 | 자동 머지 저장소의 리뷰 영수증 보류 행은 큐에 등록된 채 양보하며 head당 1회 자동 self 리뷰를 받고, 사람이 취소한 head는 자동 등록에서 빠진다 |
| UI-xy9xl | [작업 레인 배지와 대화 알림의 사이드바 어휘 통일](UI-xy9xl-worker-lane-sidebar-words.md) | 2026-12-08 | 작업 레인 배지와 대화 알림은 사이드바 이름표와 결과 종류의 기본 표시 이름과 같은 말을 쓴다. |
| UI-sw8k4 | [Worker 대화 결과의 형식 고정과 둘째 줄 기록 판정](UI-sw8k4-conversation-result-record-format.md) | 2026-12-08 | Worker 대화 결과는 열 때 정한 형식에 따라 새 형식 대화는 둘째 줄 기록으로만, 옛 형식 대화는 말머리로 판정한다. |
| UI-db973 | [충돌 후보의 레인 배치와 슬롯 선택](UI-db973-placement-conflict-selection.md) | 2026-12-08 | Worker와 모니터는 충돌 후보를 레인에 두고 카드에 경고하며 슬롯의 체크로 적용 여부를 정한다. |
| UI-z23a3 | [유지보수 탭의 개인망 클릭 결정 경계](UI-z23a3-maintenance-tab-tailnet-decision.md) | 2026-12-06 | 유지보수 탭은 개인망에서 항목과 판본을 확인한 클릭을 사용자 결정으로 받고, 결정의 기록과 고침 생성은 dotfiles가 소유한다 |
| UI-sk2kj-3 | [PR 충돌 해소의 원본 설정 재개와 새 세션 대체](UI-sk2kj-3-conflict-resume-original-settings.md) | 2026-12-06 | PR 충돌은 원본 실행 설정으로 재개하고 재개 불가 시 현재 서버 기본값으로 새 세션을 자동 시작한다. |
| UI-sk2kj-2 | [agy 대화 세션의 추론 강도는 모델 ID와 별도다](UI-sk2kj-2-agy-session-effort.md) | 2026-12-06 | agy 대화 세션은 CLI 모델 ID와 별도의 추론 강도를 실행에 전달한다. |
| UI-8wpal | [후속 작업의 배치 요청 보존](UI-8wpal-followup-placement-recovery.md) | 2026-12-06 | Worker는 같은 저장소의 후속에 대해 제출된 배치 요청을 영속 큐에서 한 번만 마치며 사용자 보류와 취소를 우선한다. |
| UI-lruxt | [agy 비활성 재로그인의 복귀 기록과 시작 정리 복귀](UI-lruxt-agy-relogin-checkpoint-restore.md) | 2026-12-05 | agy 비활성 계정 재로그인의 원래 활성 자리는 agy-auth의 디스크 복귀 기록(소유자 표지 포함)에 남고, 복귀는 다른 계정의 지금 로그인을 어디에도 저장하지 않고 버린 채 그 자리로 되돌린다; 로그인 도중 서버가 죽어 남은 기록은 다음 beads-ui 서버 시작 정리가 소유 서버가 죽은 것만 골라 되돌리며, 일반 switch의 저장 안 된 로그인 보호는 그대로다 |
| UI-u6ud-9 | [사용량 집계](UI-u6ud-9-usage-aggregation.md) | 2026-09-23 | 사용량은 검증된 직접 사용량만 부모·자식 중복 없이 합산하고 입증되지 않은 값은 추정 가산하지 않으며 미관측 범위는 부분 집계로 표시한다; 직접 세션 카드는 현재 참조 대화 전체를 보이되 Bead별 배분·워크스페이스 합계 가산을 하지 않는다 |
| UI-u6ud | [데이터 계층과 스냅샷 투영](UI-u6ud-data-layer-snapshot-projection.md) | 2026-09-23 | 데이터 계층은 bd CLI shell-out(스냅샷 세대당 기본 2회 read, legacy 3회)이고 DB 직결·daemon·batch RPC는 없다; issue-detail을 포함한 모든 목록은 같은 워크스페이스 스냅샷 세대에서 투영하고 상세 전용 bd read는 없다; 워크스페이스·후보 투영은 비동기 준비 컨텍스트만 읽고 동기 자식 프로세스는 title-cache 외에 띄우지 않는다; 구독별 store는 전체 issue push를 받아 내용 변경만 통지하고 registry가 구독 출처를 전달한다 |

## 이력
| # | 제목 | 상태 | 대체 |
| --- | --- | --- | --- |
| 0001 | [Push‑Only Lists (v2)](history/0001-push-only-lists.md) | superseded | [0002](history/0002-per-subscription-stores-and-full-issue-push.md) |
| 0002 | [Per‑Subscription Stores and Full‑Issue Push (Breaking)](history/0002-per-subscription-stores-and-full-issue-push.md) | superseded | [0044](history/0044-subscription-store-notifies-content-change-with-source.md) |
| 0003 | [머지 자격 판정에서 GitHub checks·Actions를 입력에서 제거](history/0003-no-ci-merge-eligibility.md) | superseded | [UI-u6ud-3](history/UI-u6ud-3-worker-merge-queue.md) |
| 0004 | [impl_review 신선도를 exact-head 대신 ancestry로 판정](history/0004-impl-review-ancestry-freshness.md) | superseded | [0031](history/0031-impl-review-ancestry-and-hold-exit.md) |
| 0005 | [자동 AI 수리 레인 폐기와 needs_human 종단](history/0005-no-auto-repair-lane.md) | superseded | [0022](history/0022-needs-human-auto-notify-click-driven-reentry.md) |
| 0006 | [세션은 PR 배달까지, 머지는 Worker 단일 큐가 소유](history/0006-worker-owned-merge-queue.md) | superseded | [UI-u6ud-3](history/UI-u6ud-3-worker-merge-queue.md) |
| 0007 | [머지 금지 강제를 git 수준 예방과 사후 ref 불변식으로 이전](history/0007-git-level-merge-guard-enforcement.md) | superseded | [UI-a5l2](history/UI-a5l2-guard-pre-tool-deny-no-kill-no-queue-hold.md) |
| 0008 | [데이터 계층은 bd CLI shell-out으로 고정](history/0008-bd-cli-shell-out-data-layer.md) | superseded | [UI-u6ud](UI-u6ud-data-layer-snapshot-projection.md) |
| 0009 | [병렬성 분석 기능 전면 제거와 수동 배포 실행](history/0009-parallelism-analysis-removal.md) | superseded | [UI-u6ud-5](history/UI-u6ud-5-deploy-and-build.md) |
| 0010 | [배포 실행은 Worker generic execution, 저장소 지식은 repo-ops 스크립트](history/0010-repo-operation-execution-ownership-split.md) | superseded | [UI-u6ud-5](history/UI-u6ud-5-deploy-and-build.md) |
| 0011 | [auto_merge와 auto_advance는 별개의 스위치](history/0011-auto-merge-and-auto-advance-independent-toggles.md) | superseded | [UI-u6ud-3](history/UI-u6ud-3-worker-merge-queue.md) |
| 0012 | [워크플로 계약은 코드 내 field registry로 복제해 소비한다](history/0012-workflow-contract-consumed-via-code-field-registry.md) | superseded | [UI-u6ud-2](history/UI-u6ud-2-dotfiles-contract-consumption.md) |
| 0013 | [세션 기본값의 source of truth를 dotfiles kv로 이관](history/0013-session-defaults-owned-by-dotfiles-kv.md) | superseded | [UI-wecw](history/UI-wecw-worker-url-stored-vs-effective-split-common-via-dotfiles-cli.md) |
| 0014 | [레인과 카드는 단일 buildLanes 계약과 공유 슬롯 표로 조립한다](history/0014-single-build-lanes-contract-and-shared-slot-table.md) | superseded | [UI-u6ud-8](history/UI-u6ud-8-candidate-lanes-and-cards.md) |
| 0015 | [30분은 queue-yield deadline이고 충돌 해소 fence는 슬롯 기반이다](history/0015-queue-yield-deadline-and-slot-based-conflict-fence.md) | superseded | [UI-u6ud-3](history/UI-u6ud-3-worker-merge-queue.md) |
| 0016 | [큐 정지 권한은 systemic 실패 계층만 갖는다](history/0016-queue-hold-only-on-systemic-failure.md) | superseded | [0048](history/0048-resume-click-releases-systemic-hold.md) |
| 0017 | [awaiting_user를 남기고 정상 종료한 세션 결말은 parked이며 자동 재디스패치하지 않는다](history/0017-parked-session-outcome-no-auto-redispatch.md) | superseded | [0036](history/0036-parked-exit-is-inquiry-session-only.md) |
| 0018 | [quick_fix 착지 재개는 정산 커서가 아니라 실패 사유로 판정한다](history/0018-quickfix-landing-resume-judged-by-failure-reason.md) | superseded | [0042](history/0042-quickfix-resume-by-reason-settlement-button-is-cleanup-retry.md) |
| 0019 | [리뷰 영수증 보류는 큐가 head당 1회 리뷰 lineage를 자동 dispatch해 해소를 시도한다](history/0019-auto-review-dispatch-once-per-head.md) | superseded | [UI-u6ud-4](history/UI-u6ud-4-merge-gate-holds.md) |
| 0020 | [blocks 의존은 구현 실행 진입만 막고 spec·plan 작성은 blocked Bead에서도 진행한다](history/0020-blocks-edge-gates-implementation-entry-only.md) | superseded | 강등 — docs/superpowers/specs/2026-08-28-blocked-bead-spec-authoring-allowed-design.md |
| 0021 | [review_session의 생존·슬롯·정산 시작은 scheduler reconcile이, 결과 판정은 큐가 소유한다](history/0021-review-session-lifecycle-owned-by-scheduler-reconcile.md) | superseded | [UI-u6ud-6](history/UI-u6ud-6-worker-history-and-liveness.md) |
| 0022 | [needs_human은 자동 알림으로 관측되고 재진입은 두 클릭뿐이다](history/0022-needs-human-auto-notify-click-driven-reentry.md) | superseded | [0024](history/0024-discard-failure-exits-and-terminal-abandoned.md) |
| 0023 | [waiting 복귀 트리거는 cadence가 아니라 이벤트 구독이다](history/0023-waiting-return-event-subscription-not-cadence.md) | superseded | [0034](history/0034-return-rescan-candidates-include-prerequisite-unmet-admission.md) |
| 0024 | [폐기 실패의 출구는 셋이고 [폐기 포기]는 아카이브 단계 전용 terminal abandoned다](history/0024-discard-failure-exits-and-terminal-abandoned.md) | superseded | [UI-3vvi-2](history/UI-3vvi-2-post-merge-defect-workflow-repair-handoff.md) |
| 0025 | [issue-detail은 워크스페이스 스냅샷 세대에서 투영한다](history/0025-issue-detail-projected-from-workspace-snapshot.md) | superseded | [UI-u6ud](UI-u6ud-data-layer-snapshot-projection.md) |
| 0026 | [워크스페이스 투영 경로는 동기 자식 프로세스를 띄우지 않는다](history/0026-projection-path-spawns-no-sync-child-process.md) | superseded | [0043](history/0043-candidate-projection-reads-async-probe-context-only.md) |
| 0027 | [Worker 이력의 SoT는 bead별 events.jsonl 타임라인이고 queue.json은 상태 전용이다](history/0027-bead-timeline-history-sot.md) | superseded | [UI-u6ud-6](history/UI-u6ud-6-worker-history-and-liveness.md) |
| 0028 | [waiting은 선행 미충족 결말의 터미널 계층이고 복귀 fence는 bd ready 부재뿐이다](history/0028-waiting-terminal-outcome-auto-return.md) | superseded | [UI-lmqu](history/UI-lmqu-waiting-by-cause-preserved-candidate.md) |
| 0029 | [살아 있는 queue.attempts는 bead 이력의 최신 접미라는 불변식으로 이관을 판정한다](history/0029-queue-attempts-suffix-invariant.md) | superseded | [UI-u6ud-6](history/UI-u6ud-6-worker-history-and-liveness.md) |
| 0030 | [post-merge 잡은 RepoOperation kind job 봉투로 실행하고 원장은 queue.json 맵이다](history/0030-post-merge-job-repo-operation-envelope.md) | superseded | [UI-j9j5](history/UI-j9j5-post-merge-job-repair-succession.md) |
| 0031 | [impl_review 신선도는 ancestry로 판정하고 영수증 보류의 출구는 head당 1회 리뷰 lineage와 [리뷰 후 머지]다](history/0031-impl-review-ancestry-and-hold-exit.md) | superseded | [UI-u6ud-4](history/UI-u6ud-4-merge-gate-holds.md) |
| 0032 | [실행 프리셋은 레인 무관 프로파일이고 워크스페이스가 일반·quick_fix 두 레인에 각각 적용한다](history/0032-execution-preset-is-lane-neutral-applied-per-lane.md) | superseded | [UI-s8qn](history/UI-s8qn-impl-runtime-auto-derives-no-provider-inherit-retired-lane-apply.md) |
| 0033 | [후보 레인은 admission 통과 집합이 아니라 관측 집합이다](history/0033-candidate-lane-is-observation-set-not-admission-set.md) | superseded | [UI-u6ud-8](history/UI-u6ud-8-candidate-lanes-and-cards.md) |
| 0034 | [복귀 재스캔 후보는 waiting attempt와 prerequisite_unmet admission 큐 항목이다](history/0034-return-rescan-candidates-include-prerequisite-unmet-admission.md) | superseded | [UI-z437](history/UI-z437-external-wait-is-consumer-bead-state-fork-resume.md) |
| 0035 | [연결 레인 확정은 blocks 의존만 만들고 큐 적재와 arm은 ▶ 진행이 한다](history/0035-lane-confirm-writes-deps-only-run-places-and-arms.md) | superseded | [0041](history/0041-connected-run-preserves-waiting-lanes.md) |
| 0036 | [파킹의 출구는 문의 세션뿐이고 해제 전이 재디스패치는 stale 두 값에만 걸린다](history/0036-parked-exit-is-inquiry-session-only.md) | superseded | [UI-u6ud-7](history/UI-u6ud-7-worker-wait-resume-residue.md) |
| 0037 | [완료 레인 행은 슬롯 5 줄에서 실행 사실을 말한다](history/0037-done-lane-row-states-execution-facts.md) | superseded | [UI-j10d](history/UI-j10d-done-row-worker-creation-provenance.md) |
| 0038 | [처분 대기 admission이 화면 대표를 정한다 — 대기 행이 held 타일·점유 ghost를 이긴다](history/0038-stale-disposition-admission-elects-the-waiting-row.md) | superseded | [UI-a5l2-2](history/UI-a5l2-2-four-wait-kinds-env-ladder-inquiry-exit-auto-residue.md) |
| 0039 | [ADR 탭 신호는 설치본 체커를 runtime spawn해 --json으로 소비한다](history/0039-adr-tab-spawns-installed-checkers-json.md) | superseded | [UI-u6ud-2](history/UI-u6ud-2-dotfiles-contract-consumption.md) |
| 0040 | [머지 게이트의 영수증 보류는 자동 해소 주체 유무로 나뉘고 위조 3종은 즉시 terminal needs_human이다](history/0040-receipt-hold-unresolvable-terminal-needs-human.md) | superseded | [UI-u6ud-4](history/UI-u6ud-4-merge-gate-holds.md) |
| 0041 | [연결 레인 확정은 의존만 쓰고 진행은 기존 병렬·직렬 위치를 보존하며 같은 진행 권한을 적용한다](history/0041-connected-run-preserves-waiting-lanes.md) | superseded | [UI-wc67](history/UI-wc67-retire-connected-lanes-use-repository-queues.md) |
| 0042 | [quick_fix 재개는 실패 사유로 session과 settlement를 가르고 착지 정산 재실행 버튼은 정리 재시도로 부른다](history/0042-quickfix-resume-by-reason-settlement-button-is-cleanup-retry.md) | superseded | [UI-lmqu-2](history/UI-lmqu-2-base-moved-session-resume.md) |
| 0043 | [워크스페이스와 후보 투영은 기존 비동기 준비 컨텍스트만 읽고 동기 자식 프로세스를 띄우지 않는다](history/0043-candidate-projection-reads-async-probe-context-only.md) | superseded | [UI-u6ud](UI-u6ud-data-layer-snapshot-projection.md) |
| 0044 | [구독별 store는 revision을 수신하되 내용 변경만 통지하고 registry는 구독 출처를 전달한다](history/0044-subscription-store-notifies-content-change-with-source.md) | superseded | [UI-u6ud](UI-u6ud-data-layer-snapshot-projection.md) |
| 0045 | [구현 세션의 지시 재시작은 durable pause 뒤 기록된 세션과 설정으로 재개하며 새 세션으로 대체하지 않는다](history/0045-instructions-restart-resumes-recorded-attempt-after-durable-pause.md) | superseded | [UI-6icf](history/UI-6icf-resume-controls-pause-resume-only-instructions-in-dialog-branch.md) |
| 0046 | [같은 작업의 세션 재개는 기록된 provider를 보존하고 provider 변경은 명시적 선택으로만 수행한다](history/0046-session-resume-preserves-recorded-provider.md) | superseded | [UI-u6ud-7](history/UI-u6ud-7-worker-wait-resume-residue.md) |
| 0047 | [Codex native child는 검증된 내부 관측으로 표시하고 부모와의 중복이 미확인된 사용량은 합계에 더하지 않는다](history/0047-codex-native-child-internal-observation-not-summed.md) | superseded | [UI-42l2](history/UI-42l2-codex-native-child-card-usage-not-summed.md) |
| 0048 | [Worker 체계적 정지의 해제는 사람의 승인 한 번이며 재개 버튼과 큐를 세운 attempt의 ↻ 이어하기가 같은 승인이다](history/0048-resume-click-releases-systemic-hold.md) | superseded | [0049](history/0049-queue-gate-lives-on-blocked-card-no-banner.md) |
| 0049 | [Worker 큐 정지·공급자 보류의 표시와 출구는 막힌 카드에 살고 상단 배너는 없다](history/0049-queue-gate-lives-on-blocked-card-no-banner.md) | superseded | [UI-o5ll](history/UI-o5ll-provider-hold-release-is-probe-only-no-cap-manual-probe-now.md) |
| 0050 | [Worker가 구현 attempt dispatch 시점에 in_progress를 선점하고 attempt 종료·재조정에서 되돌린다](history/0050-worker-dispatch-claims-in-progress.md) | superseded | [UI-u6ud-6](history/UI-u6ud-6-worker-history-and-liveness.md) |
| 0051 | [프런트엔드 번들은 tracked 생성물이 아니고 배포·verify·패키징이 빌드한다](history/0051-frontend-bundle-untracked-built-by-deploy-verify-prepack.md) | superseded | [UI-u6ud-5](history/UI-u6ud-5-deploy-and-build.md) |
| 0052 | [Worker 한도 자동 전환은 사용자가 러너별로 고른 허용 계정 집합 안에서만 attempt 단위로 일어나고 자동 재개 cap을 소비하지 않는다](history/0052-usage-limit-switch-within-user-allow-list-per-attempt.md) | superseded | [UI-inge](history/UI-inge-auto-switch-mode-account-limits-never-stall-automation.md) |
| UI-7yh2 | [실행 프리셋은 quick_fix 키를 함께 담는 25키 프로파일이고 적용 한 번이 일반·quick_fix 키를 교체하며 workflow_mode는 프리셋 밖이다 — auto·inherit·probe 부재·폴스루·비원자성·capability gating은 UI-s8qn을 승계한다](history/UI-7yh2-preset-carries-quick-fix-25-keys-single-apply-workflow-mode-outside.md) | superseded | [UI-00lf](history/UI-00lf-issue-preset-pins-orchestration-17-keys.md) |
| UI-o5ll | [공급자 보류의 해제는 프로브만이 판정한다 — outage 프로브에는 상한이 없고 사람의 ↻ 지금 프로브는 그 판정을 앞당길 뿐 target을 지우지 않는다](history/UI-o5ll-provider-hold-release-is-probe-only-no-cap-manual-probe-now.md) | superseded | [UI-a8rq](history/UI-a8rq-cleanup-failure-stays-on-bead-transient-auto-retry.md) |
| UI-s8qn | [impl_runtime은 auto\|claude\|codex이고 auto는 provider를 유도하지 않으며 inherit은 이관 없이 제거된다 — 레인 무관 프리셋·두 레인 적용은 0032를 승계한다](history/UI-s8qn-impl-runtime-auto-derives-no-provider-inherit-retired-lane-apply.md) | superseded | [UI-7yh2](history/UI-7yh2-preset-carries-quick-fix-25-keys-single-apply-workflow-mode-outside.md) |
| UI-42l2 | [Codex native child의 개별 사용량과 환산 비용은 카드에 표시하고 부모 합계에서는 제외한다](history/UI-42l2-codex-native-child-card-usage-not-summed.md) | superseded | [UI-mscc](history/UI-mscc-parent-child-direct-usage-total.md) |
| UI-42l2-2 | [직접 세션 카드는 현재 참조 대화 전체 사용량을 표시하고 워크스페이스 합계에는 가산하지 않는다](history/UI-42l2-2-direct-session-current-conversation-usage.md) | superseded | [UI-u6ud-9](UI-u6ud-9-usage-aggregation.md) |
| UI-00lf | [이슈별 프리셋 적용은 오케스트레이션 3키를 포함한 17키를 Bead에 교체 핀하고 quick_fix route는 오케스트레이션도 quick_fix 값을 우선 역매핑한다 — 25키 프리셋·단일 전역 적용·workflow_mode 제외·구현 키 역매핑은 UI-7yh2를 승계한다](history/UI-00lf-issue-preset-pins-orchestration-17-keys.md) | superseded | [UI-xq3h](history/UI-xq3h-applied-preset-identity-and-symmetric-deviation.md) |
| UI-a8rq | [머지 후 정리 실패는 큐를 세우지 않고 그 Bead에 머물며 관측형 실패는 코디네이터가 자동으로 다시 돌린다](history/UI-a8rq-cleanup-failure-stays-on-bead-transient-auto-retry.md) | superseded | [UI-1l3a](history/UI-1l3a-provider-gate-verdict-is-server-owned-and-recorded.md) |
| UI-j10d | [완료 행은 실행 사실과 워커 생성 출처를 함께 표시한다](history/UI-j10d-done-row-worker-creation-provenance.md) | superseded | 강등 — docs/superpowers/specs/2026-09-14-worker-created-issue-chip-design.md |
| UI-j9j5 | [수정 잡의 원자적 예약과 실제 성공으로 원래 실패를 완료한다](history/UI-j9j5-post-merge-job-repair-succession.md) | superseded | [UI-3vvi-2](history/UI-3vvi-2-post-merge-defect-workflow-repair-handoff.md) |
| UI-kq54 | [Worker 실행 레인은 매 launch에서 현재 route로만 유도하고 기록된 레인과 다른 재개는 거절한다](history/UI-kq54-route-changed-relaunch-refusal.md) | superseded | [UI-u6ud-7](history/UI-u6ud-7-worker-wait-resume-residue.md) |
| UI-lmqu | [대기 사유에 따라 선행 자동 복귀와 보존 후보 이어하기를 구분한다](history/UI-lmqu-waiting-by-cause-preserved-candidate.md) | superseded | [UI-cmx3](history/UI-cmx3-serial-lane-head-only-no-prerequisite-bypass.md) |
| UI-lmqu-2 | [기준 이동은 보존 세션 이어하기이고 기계 정산은 정리 재시도다](history/UI-lmqu-2-base-moved-session-resume.md) | superseded | [UI-a5l2-2](history/UI-a5l2-2-four-wait-kinds-env-ladder-inquiry-exit-auto-residue.md) |
| UI-mscc | [부모와 자식의 직접 사용량을 중복 없이 합산하고 불완전한 범위는 부분 집계로 표시한다](history/UI-mscc-parent-child-direct-usage-total.md) | superseded | [UI-u6ud-9](UI-u6ud-9-usage-aggregation.md) |
| UI-wc67 | [연결 레인을 폐기하고 저장소별 대기열에서 확인된 선행 대기만 건너뛴다](history/UI-wc67-retire-connected-lanes-use-repository-queues.md) | superseded | [UI-cmx3](history/UI-cmx3-serial-lane-head-only-no-prerequisite-bypass.md) |
| UI-3vvi | [Worker는 원시 실패를 보존하면서 정본 복구 분류와 동일 계보의 단일 예약으로 미완료 단계만 수정·대기·재개한다](history/UI-3vvi-preserve-raw-failure-recovery-wait-single-reservation.md) | superseded | [UI-a5l2-2](history/UI-a5l2-2-four-wait-kinds-env-ladder-inquiry-exit-auto-residue.md) |
| UI-3vvi-2 | [머지 후 결함은 일반 workflow 수정 Bead로 자동 인계하되 기존 원장·원자적 예약·원본 실패 보존과 검증된 수정 성공 후 최종 정리를 유지한다](history/UI-3vvi-2-post-merge-defect-workflow-repair-handoff.md) | superseded | [UI-a5l2-3](history/UI-a5l2-3-verify-cmd-red-is-hold-cleanup-failure-stays-quiet.md) |
| UI-6icf | [세션 재개 조작은 ⏸와 ▶ 재개 둘이며 지시는 재개 다이얼로그의 선택 갈래로 받는다 — durable pause·prior_attempt 서버 계약은 UI 진입점 없이 유지한다](history/UI-6icf-resume-controls-pause-resume-only-instructions-in-dialog-branch.md) | superseded | [UI-inge](history/UI-inge-auto-switch-mode-account-limits-never-stall-automation.md) |
| UI-8gem | [대기 카드의 상태는 슬롯 1 배지 하나가 말하고 큐 단위 사유는 게이트 칩으로만 선다](history/UI-8gem-one-wait-badge-queue-reasons-as-gate-chip.md) | superseded | [UI-3pu9](history/UI-3pu9-auto-advance-off-quiet-wait-cards.md) |
| UI-cmx3 | [직렬 레인은 선두만 실행 후보이고 선행 대기 우회 예외는 없다](history/UI-cmx3-serial-lane-head-only-no-prerequisite-bypass.md) | superseded | [UI-3pu9](history/UI-3pu9-auto-advance-off-quiet-wait-cards.md) |
| UI-cmx3-2 | [선행 대기 attempt가 있는 bead는 held 타일이 아니라 대기 행이 대표한다](history/UI-cmx3-2-prerequisite-waiting-attempt-represented-by-waiting-row.md) | superseded | [UI-3pu9](history/UI-3pu9-auto-advance-off-quiet-wait-cards.md) |
| UI-tqqp | [bd closed·deferred Bead는 모든 대기 레인에서 자동으로 물러나고 leaf paused attempt는 Bead 종료가 우선해 stopped로 종결된다](history/UI-tqqp-closed-deferred-beads-auto-retire-from-waiting-lanes.md) | superseded | [UI-u6ud-7](history/UI-u6ud-7-worker-wait-resume-residue.md) |
| UI-wecw | [Beads UI는 저장소 defaults와 공통 Worker 주소 적용값을 분리하며 공통 주소 조회·쓰기는 dotfiles 소유 CLI를 소비한다 — defaults 어휘·검증의 dotfiles 소유권과 fail-quiet 읽기·strict 쓰기는 0013을 승계한다](history/UI-wecw-worker-url-stored-vs-effective-split-common-via-dotfiles-cli.md) | superseded | [UI-u6ud-11](history/UI-u6ud-11-worker-url-and-defaults.md) |
| UI-1l3a | [공급자 게이트의 판정은 서버가 러너 무관 사다리로 내리고 기록으로 공개하며 상한 target은 재시작 시 한 번 프로브된다](history/UI-1l3a-provider-gate-verdict-is-server-owned-and-recorded.md) | superseded | [UI-inge](history/UI-inge-auto-switch-mode-account-limits-never-stall-automation.md) |
| UI-3pu9 | [자동 진행 꺼짐은 대기 카드·요약에 표시하지 않고 저장소 자동화 토글만 말한다](history/UI-3pu9-auto-advance-off-quiet-wait-cards.md) | superseded | [UI-z437](history/UI-z437-external-wait-is-consumer-bead-state-fork-resume.md) |
| UI-nu43 | [모니터 탭의 헤더 설정은 여러 저장소 일괄 적용 창이고 레포 카드 설정은 그 저장소만 편집한다](history/UI-nu43-monitor-header-settings-bulk-mode.md) | superseded | [UI-628r](history/UI-628r-bulk-settings-edit-surface-explicit-accounts.md) |
| UI-628r | [여러 저장소 설정은 프리셋을 시작점으로 한 실행 프로필 편집면이고 계정은 명시 선택이다](history/UI-628r-bulk-settings-edit-surface-explicit-accounts.md) | superseded | [UI-e1ta](history/UI-e1ta-monitor-settings-observe-current-values-unified-dialog.md) |
| UI-a5l2 | [Worker 가드: 실행 전 거부·pre-push 예방·사후 base 착지 감지](history/UI-a5l2-guard-pre-tool-deny-no-kill-no-queue-hold.md) | superseded | [UI-3v1h](history/UI-3v1h-provider-hold-server-global.md) |
| UI-a5l2-2 | [사람 결정이 필요한 곳에서만 멈춘다 — 대기 어휘 4종, 알 수 없는 실패는 같은 세션 재시도 사다리 뒤 실패 타일, 복구 대기의 출구는 문의 세션, 잔재는 자동 처분](history/UI-a5l2-2-four-wait-kinds-env-ladder-inquiry-exit-auto-residue.md) | superseded | [UI-u6ud-7](history/UI-u6ud-7-worker-wait-resume-residue.md) |
| UI-a5l2-3 | [머지 게이트의 verify_cmd red와 머지 후 정리 실패는 종단·알림 없이 그 Bead에 머문다](history/UI-a5l2-3-verify-cmd-red-is-hold-cleanup-failure-stays-quiet.md) | superseded | [UI-u6ud-4](history/UI-u6ud-4-merge-gate-holds.md) |
| UI-g0lk | [머지 전 검증 실패는 completion intent의 비종단 holding 보류다](history/UI-g0lk-pre-merge-verify-failure-is-visible-holding-phase.md) | superseded | [UI-a5l2-3](history/UI-a5l2-3-verify-cmd-red-is-hold-cleanup-failure-stays-quiet.md) |
| UI-inge | [자동 전환 모드에서는 계정 한도가 자동화를 세우지 않는다 — 실행 중 선제 전환·핀 덮기·usage_limit 상한 제거·credential 계정 보류](history/UI-inge-auto-switch-mode-account-limits-never-stall-automation.md) | superseded | [UI-a5l2](history/UI-a5l2-guard-pre-tool-deny-no-kill-no-queue-hold.md) |
| UI-mfm1 | [Worker와 Monitor의 후보 행은 같은 사실 키를 싣고 lane-model 한 경로가 자격을 접는다](history/UI-mfm1-candidate-facts-single-placement-path.md) | superseded | [UI-u6ud-8](history/UI-u6ud-8-candidate-lanes-and-cards.md) |
| UI-obl0 | [유닛 실행자가 엇갈린 attempt는 미기록이 아니라 혼합이다](history/UI-obl0-mixed-unit-impl-actor.md) | superseded | 강등 — docs/superpowers/specs/2026-09-21-mixed-unit-impl-actor-design.md |
| UI-p7s2 | [Board 탭은 퇴역하고 워커 탭이 저장소의 단일 이슈 면이 된다](history/UI-p7s2-board-retired-worker-single-issue-surface.md) | superseded | [UI-u6ud-8](history/UI-u6ud-8-candidate-lanes-and-cards.md) |
| UI-xq3h | [이슈에 적용한 프리셋의 정체성은 id 하나로 기록하고 어긋남은 읽을 때 대칭 비교로 계산한다 — 17키 교체·quick_fix 역매핑·오케스트레이션 검증·응답 형식은 UI-00lf를 승계한다](history/UI-xq3h-applied-preset-identity-and-symmetric-deviation.md) | superseded | [UI-uohc](history/UI-uohc-exec-preset-profiles-applies-to.md) |
| UI-z437 | [외부 작업 대기는 소비자 Bead의 external_wait 상태이고 완료는 보존 세션의 fork 재개다](history/UI-z437-external-wait-is-consumer-bead-state-fork-resume.md) | superseded | [UI-a5l2-2](history/UI-a5l2-2-four-wait-kinds-env-ladder-inquiry-exit-auto-residue.md) |
| UI-6pif | [beads-ui가 띄운 대화형 세션은 큐 레코드로 투영되고 생존·종료는 reconcile이 소유한다](history/UI-6pif-interactive-session-queue-record-reconcile-owned-exit.md) | superseded | [UI-u6ud-6](history/UI-u6ud-6-worker-history-and-liveness.md) |
| UI-e1ta | [모니터 탭의 설정은 저장소의 현재 값을 읽어 세우고 갈리거나 읽지 못한 행은 적용에서 빠지며 일괄 창은 세 탭과 프리셋 관리를 갖고 레포 카드 설정은 같은 다이얼로그로 열린다 — 모드 고정·순차 op·결과 형식·계정 명시 선택은 UI-628r을 승계한다](history/UI-e1ta-monitor-settings-observe-current-values-unified-dialog.md) | superseded | [UI-uohc-2](history/UI-uohc-2-settings-four-tabs-quick-fix-preset-bar.md) |
| UI-uohc | [실행 프리셋은 applies_to로 일반·quick fix 두 계열로 갈리고 계열이 저장소 적용의 키 집합과 이슈 route 일치를 정한다 — 25키 프로파일과 접두어 역매핑을 대체하되 런타임 유도·id 하나 정체성·대칭 비교는 UI-xq3h를 승계한다](history/UI-uohc-exec-preset-profiles-applies-to.md) | superseded | [UI-wg68](history/UI-wg68-judgement-chip-click-applies-bound-preset.md) |
| UI-uohc-2 | [설정 창은 워커·quick fix·세션·계정 네 탭이고 quick fix 탭이 자기 계열의 프리셋 바와 8행을 갖는다 — 세 탭과 25행 일괄 편집만 UI-e1ta에서 뒤집고 관측 네 상태·순차 op·레포 카드의 같은 다이얼로그는 승계한다](history/UI-uohc-2-settings-four-tabs-quick-fix-preset-bar.md) | superseded | [UI-wg68-2](history/UI-wg68-2-bulk-settings-fifth-tab-chip-bindings.md) |
| UI-us7l | [실행 중·PR 대기 행의 레인 출처는 구현 attempt의 serial_lane_id로 판정한다](history/UI-us7l-lane-origin-from-attempt-serial-lane-id.md) | superseded | 강등 — docs/superpowers/specs/2026-09-22-run-lane-origin-and-parallel-slot-usage-design.md |
| UI-wg68 | [판정 칩 복잡·frontend·backend의 클릭은 모니터 설정의 서버 전역 바인딩이 가리키는 general 프리셋을 그 이슈에 적용하고 재클릭은 첫 클릭 전 핀으로 되돌린다 — applied_exec_preset을 chip-preset-toggle도 쓴다는 점만 UI-uohc에서 뒤집고 계열·route 일치·id 하나 정체성·대칭 비교·dispatchPreset 분리는 승계한다](history/UI-wg68-judgement-chip-click-applies-bound-preset.md) | superseded | [UI-u6ud-10](history/UI-u6ud-10-exec-presets-and-chips.md) |
| UI-wg68-2 | [모니터 일괄 창은 워커·quick fix·세션·계정에 서버 전역 칩 바인딩을 편집하는 다섯 번째 탭 칩을 더하며 그 탭만 적용 대상 저장소와 무관하고 단일 창에는 없다 — 두 모드가 같은 네 탭이라는 점만 UI-uohc-2에서 뒤집고 나머지는 승계한다](history/UI-wg68-2-bulk-settings-fifth-tab-chip-bindings.md) | superseded | [UI-u6ud-10](history/UI-u6ud-10-exec-presets-and-chips.md) |
| UI-hgd2 | [선행 대기 attempt는 잔재 재개 후보다 — 복귀 dispatch의 잔재 처분 사다리가 보존 세션을 resume하고 대기 종결이 worktree HEAD를 기록한다](history/UI-hgd2-prerequisite-wait-attempt-is-residue-resume-candidate.md) | superseded | [UI-u6ud-7](history/UI-u6ud-7-worker-wait-resume-residue.md) |
| UI-l48z | [세션 소유 외부 대기는 실행 중 레인의 세션 타일이다](history/UI-l48z-session-external-wait-is-running-lane-session-tile.md) | superseded | [UI-ri8n](history/UI-ri8n-live-inquiry-session-decides-stall-verdict-and-resolve-exit.md) |
| UI-u6ud-10 | [실행 프리셋과 판정 칩](history/UI-u6ud-10-exec-presets-and-chips.md) | superseded | [UI-rd2m](history/UI-rd2m-exec-presets-and-chips-by-route.md) |
| UI-u6ud-11 | [Worker 주소와 저장소 defaults 소비](history/UI-u6ud-11-worker-url-and-defaults.md) | superseded | [UI-32oq-2](history/UI-32oq-2-settings-one-window-target-and-server-tabs.md) |
| UI-u6ud-2 | [dotfiles 계약 소비와 ADR 탭 체커 소비](history/UI-u6ud-2-dotfiles-contract-consumption.md) | superseded | UI-jlov |
| UI-u6ud-3 | [Worker 머지 큐와 머지 자격](history/UI-u6ud-3-worker-merge-queue.md) | superseded | [UI-6mpl](history/UI-6mpl-merge-queue-and-independent-toggles.md) |
| UI-u6ud-4 | [머지 게이트 보류](history/UI-u6ud-4-merge-gate-holds.md) | superseded | [UI-18a5-3](history/UI-18a5-3-merge-gate-holds-and-failure-exits.md) |
| UI-u6ud-5 | [배포 실행과 프런트엔드 빌드](history/UI-u6ud-5-deploy-and-build.md) | superseded | [UI-izba](history/UI-izba-jev-queue-placement-and-deploy-build.md) |
| UI-u6ud-6 | [Worker 이력 기록과 세션 생존 소유](history/UI-u6ud-6-worker-history-and-liveness.md) | superseded | [UI-nuwy-2](history/UI-nuwy-2-worker-history-liveness-and-conversation-source.md) |
| UI-u6ud-7 | [Worker 대기·재개·잔재 처분](history/UI-u6ud-7-worker-wait-resume-residue.md) | superseded | [UI-l48z](history/UI-l48z-session-external-wait-is-running-lane-session-tile.md) |
| UI-u6ud-8 | [후보 레인과 카드 조립](history/UI-u6ud-8-candidate-lanes-and-cards.md) | superseded | [UI-l48z](history/UI-l48z-session-external-wait-is-running-lane-session-tile.md) |
| UI-ooc0 | [모델 활성은 서버 전역 꺼 둔 모델 목록으로 선택지만 거른다](history/UI-ooc0-model-visibility-disabled-list.md) | superseded | [UI-gpac-2](history/UI-gpac-2-model-visibility-hides-new-codex-pinned.md) |
| UI-ri8n | [멈춤 판정과 [세션에서 해결]은 살아 있는 문의 세션이 정한다](history/UI-ri8n-live-inquiry-session-decides-stall-verdict-and-resolve-exit.md) | superseded | [UI-nuwy](history/UI-nuwy-same-worker-session-conversation-and-return.md) |
| UI-nuwy | [사람 대화는 같은 Worker 세션에서 하고 인계 뒤 Worker가 이어간다](history/UI-nuwy-same-worker-session-conversation-and-return.md) | superseded | [UI-q15q](history/UI-q15q-external-spawned-jobs-and-same-session-conversation.md) |
| UI-nuwy-2 | [Worker 이력 기록·세션 생존과 대화 세션 원천](history/UI-nuwy-2-worker-history-liveness-and-conversation-source.md) | superseded | [UI-18a5-2](history/UI-18a5-2-conversation-records-three-kinds.md) |
| UI-6mpl | [Worker 머지 큐·머지 자격과 독립 자동화 스위치](history/UI-6mpl-merge-queue-and-independent-toggles.md) | superseded | UI-ny0h |
| UI-18a5 | [대화형 세션 이어가기 짝과 인계·인수·보류](history/UI-18a5-session-worker-continue-pair.md) | superseded | [UI-qbgj](history/UI-qbgj-slurm-wait-capacity-and-local-takeover.md) |
| UI-18a5-2 | [대화형 레코드 원천과 정산 세 종류](history/UI-18a5-2-conversation-records-three-kinds.md) | superseded | [UI-jbl1](history/UI-jbl1-failure-conversation-auto-launch.md) |
| UI-18a5-3 | [머지 게이트 보류와 실패 행 출구](history/UI-18a5-3-merge-gate-holds-and-failure-exits.md) | superseded | [UI-jbl1](history/UI-jbl1-failure-conversation-auto-launch.md) |
| UI-ny0h-2 | [같은 Worker 세션 대화와 재시도 지연 설정](history/UI-ny0h-2-same-session-conversation-and-retry-delay-settings.md) | superseded | [UI-18a5](history/UI-18a5-session-worker-continue-pair.md) |
| UI-q15q | [외부 작업 하위 Slurm 잡 표시와 같은 Worker 세션 대화](history/UI-q15q-external-spawned-jobs-and-same-session-conversation.md) | superseded | [UI-ny0h-2](history/UI-ny0h-2-same-session-conversation-and-retry-delay-settings.md) |
| UI-qbgj | [대화형 세션 이어가기 짝과 외부 작업 바로 실행](history/UI-qbgj-slurm-wait-capacity-and-local-takeover.md) | superseded | [UI-jbl1](history/UI-jbl1-failure-conversation-auto-launch.md) |
| UI-3v1h | [공급자 보류의 서버 전역 원본과 Worker 가드](history/UI-3v1h-provider-hold-server-global.md) | superseded | [UI-np4t](history/UI-np4t-wait-mode-hold-follows-resolved-account.md) |
| UI-jbl1 | [실패 대화 자동 기동과 확인 필요 알림 통일](history/UI-jbl1-failure-conversation-auto-launch.md) | superseded | [UI-9w5l](history/UI-9w5l-action-required-resolvable-by-button.md) |
| UI-9w5l | [버튼으로 풀리는 조치 필요와 대기 사유 무알림](history/UI-9w5l-action-required-resolvable-by-button.md) | superseded | [UI-k467](history/UI-k467-foreign-pr-handoff-failure-row.md) |
| UI-btsr | [정리 재시도는 멈춘 저장소 작업을 새 실행으로 다시 돌린다](history/UI-btsr-cleanup-retry-reruns-repo-operation.md) | superseded | [UI-gske](history/UI-gske-session-inquiry-row-and-failure-auto-launch.md) |
| UI-c74x | [세션이 선언한 자격 증명 대기의 같은 세션 대화](history/UI-c74x-credential-wait-conversation.md) | superseded | [UI-btsr](history/UI-btsr-cleanup-retry-reruns-repo-operation.md) |
| UI-gpac | [Codex 모델 카탈로그의 원천은 Codex CLI 목록이다](history/UI-gpac-codex-catalog-from-cli-list.md) | superseded | UI-h0hwo |
| UI-gpac-2 | [모델 활성은 꺼 둔 목록으로 거르고 새 Codex 고정 이름은 숨긴다](history/UI-gpac-2-model-visibility-hides-new-codex-pinned.md) | superseded | [UI-32oq-2](history/UI-32oq-2-settings-one-window-target-and-server-tabs.md) |
| UI-k467 | [외부 PR 사람 처리 필요 실패 행과 알림 클래스](history/UI-k467-foreign-pr-handoff-failure-row.md) | superseded | [UI-c74x](history/UI-c74x-credential-wait-conversation.md) |
| UI-gske | [세션 소유 사람 필요 행과 실패 대화 자동 기동](history/UI-gske-session-inquiry-row-and-failure-auto-launch.md) | superseded | [UI-5chz](history/UI-5chz-conversation-answer-wait-thread-only.md) |
| UI-rd2m | [실행 프리셋과 route 계열별 판정 칩](history/UI-rd2m-exec-presets-and-chips-by-route.md) | superseded | [UI-32oq-2](history/UI-32oq-2-settings-one-window-target-and-server-tabs.md) |
| UI-1eag | [직접 push 착지의 머지 후 잡과 앞선 배포 HEAD 해석](history/UI-1eag-direct-push-post-merge-jobs-advanced-head.md) | superseded | [UI-lbm5](history/UI-lbm5-worker-queue-session-lane.md) |
| UI-5chz | [대화 세션 답 대기는 세션 스레드로만 알림](history/UI-5chz-conversation-answer-wait-thread-only.md) | superseded | [UI-1eag](history/UI-1eag-direct-push-post-merge-jobs-advanced-head.md) |
| UI-izba | [jev 쌍 판정 대기열 배치 추천과 배포·빌드](history/UI-izba-jev-queue-placement-and-deploy-build.md) | superseded | [UI-i7k9](history/UI-i7k9-placement-criteria-and-session-lane.md) |
| UI-lbm5 | [Worker 대기열 세션 레인](history/UI-lbm5-worker-queue-session-lane.md) | superseded | [UI-i7k9](history/UI-i7k9-placement-criteria-and-session-lane.md) |
| UI-i7k9 | [jev 배치 추천과 Worker 대기열 세션 레인](history/UI-i7k9-placement-criteria-and-session-lane.md) | superseded | [UI-mcth](history/UI-mcth-session-lane-hold-window-on-human-wait.md) |
| UI-lsr4 | [jev 배치 추천·직렬 레인 증설과 Worker 대기열 세션 레인](history/UI-lsr4-placement-file-overlap-and-lane-growth.md) | superseded | [UI-hf8v](history/UI-hf8v-monitor-full-placement-plan.md) |
| UI-mcth | [jev 배치 추천과 Worker 대기열 세션 레인](history/UI-mcth-session-lane-hold-window-on-human-wait.md) | superseded | [UI-lsr4](history/UI-lsr4-placement-file-overlap-and-lane-growth.md) |
| UI-np4t | [공급자 보류의 서버 전역 원본·기다림 모드 계정 추종과 Worker 가드](history/UI-np4t-wait-mode-hold-follows-resolved-account.md) | superseded | [UI-9y1k](history/UI-9y1k-codex-switch-order-and-credits.md) |
| UI-9y1k | [공급자 보류 전역 원본·Codex 전환 순서와 크레딧·Worker 가드](history/UI-9y1k-codex-switch-order-and-credits.md) | superseded | [UI-gggh](history/UI-gggh-codex-leaf-limit-cross-member.md) |
| UI-ftww | [공급자 보류 전역 원본·Codex 전환 순서·리프 한도·소진 복귀](history/UI-ftww-codex-exhausted-account-return.md) | superseded | [UI-tyc2](history/UI-tyc2-codex-active-account-return.md) |
| UI-gggh | [공급자 보류 전역 원본·Codex 전환 순서·리프 한도 교차 멤버](history/UI-gggh-codex-leaf-limit-cross-member.md) | superseded | [UI-ftww](history/UI-ftww-codex-exhausted-account-return.md) |
| UI-hf8v | [모니터 탭 전체 배치안과 모니터 가시 저장소 jev 판정](history/UI-hf8v-monitor-full-placement-plan.md) | superseded | [UI-ey6v](history/UI-ey6v-predecessor-parallel-placement.md) |
| UI-tyc2 | [공급자 보류 전역 원본·Codex 전환 순서·리프 한도·소진·활성 복귀](history/UI-tyc2-codex-active-account-return.md) | superseded | [UI-btp3](history/UI-btp3-active-account-return.md) |
| UI-blx2 | [부딪히는 상대를 같은 직렬 레인에 세우는 배치안](history/UI-blx2-placement-serialize-conflicting-partner.md) | superseded | [UI-ymcx](history/UI-ymcx-worker-deploy-target-commit.md) |
| UI-btp3 | [공급자 보류 전역 원본·전환 순서·리프 한도·소진·활성 복귀](history/UI-btp3-active-account-return.md) | superseded | [UI-giog](history/UI-giog-global-limit-policy-scope.md) |
| UI-ey6v | [선행 이슈 병렬 배치와 배치 추천](history/UI-ey6v-predecessor-parallel-placement.md) | superseded | [UI-blx2](history/UI-blx2-placement-serialize-conflicting-partner.md) |
| UI-ymcx | [머지된 커밋의 선언·스크립트로 도는 Worker 배포](history/UI-ymcx-worker-deploy-target-commit.md) | superseded | [UI-ksi6](history/UI-ksi6-deploy-condition-wait.md) |
| UI-ksi6 | [배포 종료 코드 75의 조건 대기와 자동 재확인](history/UI-ksi6-deploy-condition-wait.md) | superseded | [UI-5cmo](history/UI-5cmo-monitor-repo-group-placement-preview.md) |
| UI-5cmo | [모니터 레포 묶음 레인 안 전체 배치안 미리보기](history/UI-5cmo-monitor-repo-group-placement-preview.md) | superseded | [UI-57us](history/UI-57us-session-preferred-default-session-lane.md) |
| UI-giog | [한도 대응 전역 적용 범위·공급자 보류 전역 원본·활성 복귀](history/UI-giog-global-limit-policy-scope.md) | superseded | [UI-32oq](history/UI-32oq-limit-policy-repo-and-active-login-return.md) |
| UI-32oq | [한도 대응 저장소 정책·활성 계정 자동 전환과 default 복귀](history/UI-32oq-limit-policy-repo-and-active-login-return.md) | superseded | [UI-iopp](history/UI-iopp-limit-policy-user-order-candidates.md) |
| UI-32oq-2 | [설정 창 하나와 대상·서버 전체 탭 묶음](history/UI-32oq-2-settings-one-window-target-and-server-tabs.md) | superseded | [UI-3713](history/UI-3713-conversation-result-words-and-handback.md) |
| UI-57us | [session-preferred 기본 세션 레인과 Worker 전환 칩](history/UI-57us-session-preferred-default-session-lane.md) | superseded | [UI-32oq-2](history/UI-32oq-2-settings-one-window-target-and-server-tabs.md) |
| UI-xm29 | [화면 로그인·계정 추가는 격리 로그인](history/UI-xm29-isolated-account-login.md) | superseded | [UI-xj50](history/UI-xj50-claude-add-session-login.md) |
| UI-3713 | [설정 창 묶음과 대화 결과 줄·마무리 뒤 되돌리기](history/UI-3713-conversation-result-words-and-handback.md) | superseded | [UI-unf5](history/UI-unf5-placement-soft-order-jev-prefer.md) |
| UI-d9c1 | [한도 대응 저장소 정책·활성 계정 자동 전환과 한도 미만 후보](history/UI-d9c1-limit-policy-under-limit-candidates.md) | superseded | UI-faddi |
| UI-golv | [설정 창·대화 결과 줄과 배치안 순서·카드 포함 체크](history/UI-golv-placement-card-include-check.md) | superseded | [UI-hozk](history/UI-hozk-failure-self-repair-fix-wait.md) |
| UI-iopp | [한도 대응 저장소 정책·활성 계정 자동 전환과 사용자 순서 후보](history/UI-iopp-limit-policy-user-order-candidates.md) | superseded | [UI-d9c1](history/UI-d9c1-limit-policy-under-limit-candidates.md) |
| UI-unf5 | [설정 창·대화 결과 줄과 배치안 순서 자리의 jev 선호](history/UI-unf5-placement-soft-order-jev-prefer.md) | superseded | [UI-golv](history/UI-golv-placement-card-include-check.md) |
| UI-2mvi | [실행 프리셋 키 집합과 실행 하위 탭](history/UI-2mvi-execution-preset-keys-and-subtabs.md) | superseded | [UI-v4cc](history/UI-v4cc-provider-wait-timed-resume.md) |
| UI-7gv4 | [Worker 주소는 공통 설정 하나](history/UI-7gv4-worker-url-common-only.md) | superseded | [UI-2mvi](history/UI-2mvi-execution-preset-keys-and-subtabs.md) |
| UI-hozk | [대화 결과 줄 수정 대기와 실패 자가 수리 재실행](history/UI-hozk-failure-self-repair-fix-wait.md) | superseded | [UI-7gv4](history/UI-7gv4-worker-url-common-only.md) |
| UI-v4cc | [보류 없는 provider 대기의 예정 시각 자동 재개](history/UI-v4cc-provider-wait-timed-resume.md) | superseded | [UI-6xw7](history/UI-6xw7-compare-executed-legs-exec-profile.md) |
| UI-6xw7 | [비교 축은 실제 실행 레그, 설정은 exec_profile로](history/UI-6xw7-compare-executed-legs-exec-profile.md) | superseded | [UI-gmww](history/UI-gmww-lone-candidate-recommendable.md) |
| UI-xj50 | [Claude 계정 추가와 세션 전용 로그인](history/UI-xj50-claude-add-session-login.md) | superseded | UI-qlxsw |
| UI-gmww | [비교 상대 없는 후보도 추천 배치](history/UI-gmww-lone-candidate-recommendable.md) | superseded | [UI-1fss](history/UI-1fss-quickfix-landing-failure-conversation.md) |
| UI-1fss | [착지 배포 실패 자동 대화와 설정 세션 창](history/UI-1fss-quickfix-landing-failure-conversation.md) | superseded | [UI-6kj0](history/UI-6kj0-paused-tile-session-continue.md) |
| UI-6kj0 | [일시정지 타일의 세션 이어가기](history/UI-6kj0-paused-tile-session-continue.md) | superseded | [UI-lx9o](history/UI-lx9o-failed-tile-single-badge-detail.md) |
| UI-lx9o | [실패 타일의 상태 배지 하나와 상세 상자 하나](history/UI-lx9o-failed-tile-single-badge-detail.md) | superseded | [UI-lxxf](history/UI-lxxf-direct-session-finish-op.md) |
| UI-lxxf | [직접 세션 타일의 [마무리] 조작](history/UI-lxxf-direct-session-finish-op.md) | superseded | [UI-nqbx](history/UI-nqbx-verify-hold-fix-wait-joins-followup-wait.md) |
| UI-nqbx | [검증 보류 수정 대기의 후속 착지 대기 연결](history/UI-nqbx-verify-hold-fix-wait-joins-followup-wait.md) | superseded | [UI-wjrm](history/UI-wjrm-direct-session-finish-in-progress.md) |
| UI-wjrm | [직접 세션 마무리 전송 시각의 메모리 표시](history/UI-wjrm-direct-session-finish-in-progress.md) | superseded | [UI-8ufc](history/UI-8ufc-blocked-failure-row-observed-resume.md) |
| UI-8ufc | [막힌 실패 행의 관찰 재개](history/UI-8ufc-blocked-failure-row-observed-resume.md) | superseded | [UI-19sj](history/UI-19sj-conversation-automatic-proceed.md) |
| UI-19sj | [실패 대화 결과 줄 자동 진행](history/UI-19sj-conversation-automatic-proceed.md) | superseded | [UI-3xxa0](history/UI-3xxa0-conversation-window-session-hub.md) |
| UI-3xxa0 | [대화 세션 창 조작의 session hub 단일화](history/UI-3xxa0-conversation-window-session-hub.md) | superseded | [UI-6i6ws](history/UI-6i6ws-pre-merge-verify-click-rerun.md) |
| UI-6i6ws | [머지 전 검증 실패의 [검증 후 머지] 재실행](history/UI-6i6ws-pre-merge-verify-click-rerun.md) | superseded | [UI-mpuol](history/UI-mpuol-session-pr-intent-and-verify-repair.md) |
| UI-mpuol | [세션 PR 행 완료 의도와 머지 전 검증 무인 수리](history/UI-mpuol-session-pr-intent-and-verify-repair.md) | superseded | UI-d5brx |
