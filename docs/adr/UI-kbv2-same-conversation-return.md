---
id: 'UI-kbv2'
title: '같은 대화로 돌아가는 클릭과 자동 실행 전환을 나눈다'
date: '2026-12-25'
summary: '같은 대화로 돌아가는 클릭은 창만 선택하거나 복원하며 Worker 인계와 자동 실행 전환은 사용자가 따로 선택한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-22-code-session-continue-design.md'
bead: 'UI-kbv2'
supersedes: ['UI-qihr']
---

# 같은 대화로 돌아가는 클릭과 자동 실행 전환을 나눈다

## Context

직접 세션 카드에는 원래 대화로 돌아가는 버튼이 없었고, Worker 카드에는 대화로 돌아가는 버튼과 Worker에 넘기는 버튼이 나란히 있었다. 사용자는 돌아가기 전에 누가 다음 작업을 맡을지부터 골라야 했다. 닫힌 세션 레인의 `↻ 이어하기`는 창을 다시 열면서 작업도 다시 시작했다. 사용자는 두 카드의 이어하기를 하나로 합치고 자동 실행 전환을 별도 메뉴로 나누는 안을 골랐다(2026-12-22).

버린 대안은 복원과 함께 자동으로 Worker에 맡기는 것이다. 한 번 덜 눌러도 되지만, 질문만 확인하려던 때에도 작업 방식이나 폴더가 바뀔 수 있다. 복원한 직접 세션과 Worker 창은 같은 그룹에 보이므로, 실행 권한이 왜 다른지는 화면만 보고 알기 어렵다.

- 전제: ADR UI-nla4 — 로컬 Worker의 원래 창과 담당, 정지와 재개 자격을 지킨다.
- 전제: ADR UI-sw8k4 — 복원한 문의에서 기존 결과 판독 형식을 유지한다.
- 전제: ADR dotfiles/dotfiles-2phhc-10 — 창 선택·복원·입력은 공용 세션 허브가 맡는다.

## Decision

사람이 같은 대화로 돌아가려는 클릭은 직접 세션과 Worker 실행 모두에서 창 선택과 대화 복원만 허용한다. 이 클릭은 이슈의 상태와 담당, 작업 폴더, 대기열, 일시정지, 질문의 답을 바꾸지 않는다. 원래 창과 실행이 모두 끝났다는 근거가 있을 때만 같은 대화를 한 번 다시 열고, 근거가 없으면 새 창을 열지 않는다.

닫힌 직접 세션의 Worker 인계와 결과 없이 닫힌 세션 레인(`session_exited`)의 자동 실행 전환은 사용자가 따로 고를 때만 처리한다. 기존 자격, 양쪽 종료 근거, 작업 폴더, 재시도 한도와 `worker-ineligible` 제한은 그대로 확인한다.

UI-qihr에서 승계하는 조항은 다음과 같다.

- 닫힌 세션의 작업은 사람의 클릭으로만 Worker에 넘긴다. 서버는 클릭 때 세션이 닫혔다는 양쪽 근거와 작업 소유권을 확인한 뒤 인계 기록을 남기고 작업 폴더와 Bead를 대기열에 넘긴다. 확인할 수 없으면 점유를 풀지 않는다.
- 중단된 인계를 다시 누르면 자격을 다시 확인하고 끝난 단계는 건너뛴다.
- 직접 세션의 마무리는 유지한다. 마무리가 대신하는 답은 해당 이슈의 완료 확인뿐이다.
- `session_exited`의 최초 전환은 자동으로 일어나지 않는다. 자동 실행 전환은 그 실행과 뒤따르는 재시도에만 적용한다.
- [기존 승계 조항](history/UI-mpuol-session-pr-intent-and-verify-repair.md#decision) 중 직접 세션의 조작과 인계에 필요한 쓰기, `session_exited`의 재개 선택지만 변경한다. [직접 반영 뒤 배포 대기와 나머지 승계 조항](UI-45ce-2-quickfix-deploy-wait.md)은 유지한다.

두 탭의 버튼 판정은 `app/views/worker/tile-resolve.js`, 요청은 `server/ws/worker-handlers.js`, 인계 기록과 소비는 `server/worker/queue-store.js`, 폴더 확인과 재개는 `server/worker/worktree.js`와 `server/worker/scheduler.js`가 맡는다. 직접 세션의 창 선택·복원·마감 입력은 dotfiles의 `docs/contracts/session-hub-v1.md`를 따른다.

## Consequences

사용자는 실행 방식을 고르지 않고 원래 대화로 돌아갈 수 있다. 작업을 다시 맡기려면 한 번 더 골라야 한다.

되돌리려면 두 화면의 버튼, 서버의 요청 판정, 허브의 창 복원과 대기열 인계를 함께 바꿔야 한다.
