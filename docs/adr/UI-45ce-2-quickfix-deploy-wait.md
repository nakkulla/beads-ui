---
id: 'UI-45ce-2'
title: '직접 반영 뒤 배포 대기와 정리 재개'
date: '2026-12-17'
summary: '직접 반영 뒤 배포 대기를 저장하고 실제 시작부터 실행 시간을 세며 성공 확인 뒤 자동으로 정리를 잇는다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-13-quickfix-deploy-wait-design.md'
bead: 'UI-45ce'
---

# 직접 반영 뒤 배포 대기와 정리 재개

## Context

UI-45ce가 UI-qihr-2의 검증·배포 대화 조항을 바꾸면서 기존 배포 대기 결정과 나머지 승계 조항을 이곳에 보존한다.

같은 저장소에서는 앞선 검증이나 배포가 끝나야 다음 배포를 시작할 수 있다. 2026-12-13에는 접수 후 약 10분 만에 착지 실패를 표시했지만, 실제 배포는 접수 21분 뒤 시작해 6분 만에 성공했다. 구현 창이 닫힌 뒤에도 Worker가 맡은 정리가 남았다.

## Decision

직접 반영한 커밋의 배포가 아직 끝나지 않았으면 `server/worker/quickfix-landing.js`가 같은 시도에 대상과 배포 기록을 연결해 대기로 저장한다. `server/worker/repo-operation-coordinator.js`는 실제 실행의 시작 시각과 결과를 확인한다. `server/worker/scheduler.js`는 조건 대기 설정과 무관하게 재시작 뒤에도 결과를 확인하고, 대상이 포함된 배포가 성공하면 같은 시도의 후속 잡과 정리를 한 번만 잇는다. 관찰만으로 재실행 권한이 생기지 않는다.

[UI-83wd의 승계 조항](history/UI-mpuol-session-pr-intent-and-verify-repair.md#decision) 중 직접 반영 뒤 진행 중인 배포와 후속 잡을 똑같이 처리하던 조항만 바꾼다. 작업 쌍의 경로 겹침과 선호를 해석하는 기준은 [UI-jkxc](UI-jkxc-placement-strategy.md)가 정한다. 카드별 추천 범위와 최신 대기열에서 배치안을 적용하는 기준은 [UI-xa8m](UI-xa8m-placement-fallback.md)이 정한다. 직접 세션 인계와 `session_exited` 재개 선택지는 [UI-qihr](UI-qihr-closed-session-worker-handoff.md)가 정한다. 검증·배포 실패의 대화와 개설별 실행 권한은 [UI-45ce](UI-45ce-repo-shared-resolution-sessions.md)가 정한다. 후속 잡의 `repo_operation_pending` 처리와 그 밖의 승계 조항은 유지한다. 자동 구현 창의 종료 근거는 [UI-nla4](UI-nla4-worker-session-continuity.md)에 보존한다. 복구 대기를 사람의 재개로 잇는 기준과 재개 창에 적은 글의 효력은 [UI-npf7](UI-npf7-authority-stop-resume-grant.md)이 정한다.

## Consequences

배포가 끝날 때까지 호출을 열어 두면 저장할 상태는 줄지만 다른 작업의 정산이 늦어지고 서버 재시작 때 관찰이 끊긴다. 대기를 저장하면 실행 자리를 돌려주면서 정리를 이어 갈 수 있다. 이 선택을 되돌릴 때는 저장한 시도와 복구 절차, Worker와 모니터의 대기 표시를 함께 바꿔야 한다.
