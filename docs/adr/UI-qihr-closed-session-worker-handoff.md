---
id: 'UI-qihr'
title: '닫힌 세션의 작업을 Worker에 넘기는 권한'
date: '2026-12-17'
summary: '닫힌 세션은 사람의 클릭으로만 Worker에 넘기고 클릭 때 생존을 재확인하며, 직접 세션 타일은 마무리와 워커 이어가기를, session_exited는 두 클릭 재개 경로를 갖는다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-17-closed-session-worker-handoff-button-design.md'
bead: 'UI-qihr'
supersedes: ['UI-teg1-2']
---

# 닫힌 세션의 작업을 Worker에 넘기는 권한

## Context

직접 세션이 작업을 잡은 채 닫히면 사용자는 세션을 다시 열어 점유 해제와 대기열 배치를 요청해야 했다. 창이 닫힐 때 자동으로 넘기면 이 절차는 사라지지만, 사람이 나중에 같은 창을 다시 열어 작업하려던 경우 두 실행이 같은 파일을 바꿀 수 있다.

## Decision

닫힌 세션의 작업은 사람이 `[워커로 이어가기]`를 눌러야 넘긴다. 직접 세션에서는 `[마무리]`도 유지한다. 서버는 클릭 때 세션이 닫혔다는 양쪽 근거와 작업 소유권을 확인한 뒤 인계 기록을 남기고, 작업 폴더와 Bead를 대기열에 넘긴다. 확인할 수 없으면 점유를 풀지 않는다. 중단된 인계를 다시 누르면 자격을 다시 확인하고 끝난 단계는 건너뛴다.

Worker 세션 창이 결과 없이 닫혀 `session_exited`가 되면 `↻ 이어하기`는 세션 창을 다시 열고, `[워커로 이어가기]`는 그 실행과 뒤따르는 재시도만 창 없이 이어간다. 최초 전환은 자동으로 일어나지 않는다. 기존 실행 설정과 재시도 한도, `worker-ineligible` 제한을 지킨다.

두 탭의 버튼 판정은 `app/views/worker/tile-resolve.js`, 요청은 `server/ws/worker-handlers.js`, 인계 기록과 소비는 `server/worker/queue-store.js`, 폴더 확인과 재개는 `server/worker/worktree.js`와 `server/worker/scheduler.js`가 맡는다. [기존 승계 조항](history/UI-mpuol-session-pr-intent-and-verify-repair.md#decision) 중 직접 세션의 조작과 인계에 필요한 쓰기, `session_exited`의 재개 선택지만 변경한다. [직접 반영 뒤 배포 대기와 나머지 승계 조항](UI-qihr-2-quickfix-deploy-wait.md)은 유지한다.

## Consequences

사람은 원래 대화로 돌아갈지 Worker에 넘길지 선택할 수 있다. 이 권한을 바꾸려면 두 탭의 버튼, 서버의 점유 확인과 Bead 쓰기, 저장된 인계의 복구, 첫 실행의 폴더 채택을 함께 바꿔야 한다.
