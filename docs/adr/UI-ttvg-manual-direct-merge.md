---
id: 'UI-ttvg'
title: '사람이 카드에서 누른 [머지]만 내부 보류와 머지 전 검증을 넘어 병합한다'
date: '2026-12-17'
summary: '사람이 카드에서 누른 [머지]만 내부 보류와 머지 전 검증을 넘어 그 PR을 바로 병합하고 자동·일괄 경로와 나머지 병합 규칙은 유지한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-15-manual-merge-choices-design.md'
bead: 'UI-ttvg'
supersedes: ['UI-q8h7']
---

# 사람이 카드에서 누른 [머지]만 내부 보류와 머지 전 검증을 넘어 병합한다

## Context

공유 스펙 재검토, 리뷰 기록 누락, 취소된 머지 전 검증 같은 내부 보류 때문에 사용자가 지금 병합하려는 PR이 카드에 멈춰 있었다(hermes-ops-8xr #5, hermes-ops-3gf #7). 사람이 고를 수 있는 머지 버튼이 여러 개([리뷰 후 머지]·[검증 후 머지]·[검증 없이 머지])여서 어느 것이 무엇을 건너뛰는지 읽기 어려웠다. 사용자는 수동 병합에서는 검증을 기다리지 않고, 필요하면 검증·배포를 따로 실행하기로 했다. GitHub merge queue와 GitLab merge train도 사람의 우회를 별도 선택으로 두고 자동 경로는 그대로 둔다.

## Decision

Worker와 모니터의 PR 대기 카드에서 사람이 고르는 머지 버튼은 [머지] 하나다. [머지]는 새 메시지 `worker-merge-direct`로 그 PR의 그 커밋에만 바로 병합 권한을 준다. 그 권한은 리뷰·공유 스펙·실행 기록 보류, 머지 전 검증, `base_behind`, 열린 해결 대화의 차례 양보를 넘는다. 자동·일괄·레인 요청, 구형 `worker-merge-queue-add`, 과거 저장 기록은 이 권한을 얻지 못하고 아래 일반 경로를 따른다. 새 커밋, 취소·보관, GitHub의 충돌·최신 base 거절은 권한을 회수한다. 권한 부족·보호 규칙·닫힌 PR은 우회하지 않고 강제 푸시나 관리자 권한을 쓰지 않는다. 병합 뒤 `[verify]`·`[deploy]`·정리는 평소처럼 돈다.

책임: `server/ws/worker-handlers.js`가 요청을 받아 대상을 대조하고, `server/worker/queue-store.js`가 권한을 대기열 항목에 저장·회수하며, `server/worker/merge-queue.js`가 차례에서 내부 보류를 넘기고, `server/worker/pr-actions.js`가 호출 직전 대조·커밋 고정 병합·병합 뒤 첫 검증의 후속 실행을 맡는다.

그 밖의 병합 절차와 권한은 UI-q8h7을 그대로 승계한다.

- 공유 스펙을 쓰는 작업은 일반 경로에서 검증을 마친 뒤 병합 직전에도 검토 근거와 현재 승인판을 대조한다(`server/worker/merge-gate.js`). 무관하다는 근거가 없는 변경이나 조회 실패가 있으면 `server/worker/merge-queue.js`가 완료 의도와 사유를 보존하고 다음 PR에 차례를 넘긴다. 원본 판본과 승인·영향 판단 근거의 형식은 dotfiles `docs/contracts/workflow-state.yaml`이 정한다.
- 세션은 PR 제출까지 맡고, 작업 공간의 단일 순차 대기열만 병합을 호출한다. 검토를 마친 `quick_fix`의 기준 브랜치 직접 반영은 별도 절차다.
- 일반 경로는 최신 PR·기준 브랜치·대상 커밋의 일치, 충돌, 현재 검토와 실행 근거(`receipt_state`), `repo-ops/config.toml` `[verify]` 결과를 확인한다. GitHub checks·Actions·status rollup은 읽지 않고 `.github/workflows/`는 비워 둔다. 기준 브랜치와 PR을 합친 일회용 작업 폴더에서 검증한다. 성공 응답 뒤에도 `MERGED` 관측 전까지 차례를 유지한다.
- `auto_advance`와 `auto_merge`는 독립이다. 자동 머지는 한 번에 여러 저장소에 켤 수 없다.
- 충돌 해소 중 양보 시각은 `merge_resolution_wait_seconds`로 계산하고 재시작해도 유지한다. 해소·재충돌 횟수 상한과 실패한 커밋의 제외 기록을 유지한다. 자동 등록만 남은 실행 자리를 검사한다.

## Consequences

사람의 [머지]로 병합한 코드는 머지 전 검증 없이 기준 브랜치에 들어가고, 자동 배포가 설정된 저장소에서는 그대로 배포될 수 있다. 카드는 건너뛴 절차를 `생략`으로 표시하고 이 생략을 통과 기록으로 남기지 않는다(ADR UI-wi8a). 되돌리려면 두 탭, 요청 형식, 대기열 저장·복구, 최종 병합 판정을 함께 바꿔야 한다.
