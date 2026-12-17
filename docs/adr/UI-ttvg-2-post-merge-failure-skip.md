---
id: 'UI-ttvg-2'
title: '병합 뒤 검증·배포의 실패나 사용자 취소 한 건만 생략한다'
date: '2026-12-17'
summary: 'PR 한 건의 생략은 병합 뒤 검증·배포의 실패나 사용자 취소 한 건에만 적용하고 머지 전 생략은 [머지]로 대신한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-15-manual-merge-choices-design.md'
bead: 'UI-ttvg'
supersedes: ['UI-o4id']
---

# 병합 뒤 검증·배포의 실패나 사용자 취소 한 건만 생략한다

## Context

UI-o4id는 실패 한 건 생략을 머지 전과 병합 뒤에 모두 두었다. 사람의 [머지]가 머지 전 검증을 건너뛰게 되면서 머지 전 생략은 필요 없어졌다(ADR UI-ttvg). 한편 사용자가 검증을 취소하면 그 실행은 실패가 아니라 취소로 남아 생략 대상이 되지 않았고, 카드가 재시도 버튼만 보이며 멈췄다(hermes-ops-3gf #7). 취소 뒤 재시도만 허용하는 대안은 사용자가 멈춘 검증을 다시 기다리게 하므로 버렸다. 결과 불명은 실제로 성공했을 수 있어 계속 제외한다.

## Decision

Worker와 모니터에서 사용자가 지정한 병합 뒤 검증·배포의 확정 실패, 또는 사용자가 취소한 실행(`state: 'cancelled'`, `cancellation_reason: 'user_request'`) 한 건에만 생략 권한을 준다. 취소된 배포는 기존 배포 확인이 끝나 결과가 확정된 뒤에만 생략할 수 있다. 중단·시간 초과·결과 불명(`verify_head_sha_unobserved`, `deployment_unconfirmed` 포함)은 생략하지 않는다. 머지 전 생략은 없고 [머지]가 대신한다.

판정은 `server/worker/pr-failure-skip.js` 한 곳이 실행·PR·이슈·단계·커밋을 대조해 내리고, 카드 표시(`app/views/worker/pr-wait-row.js`), 요청 승인(`server/ws/worker-handlers.js`), 생략 기록(`server/worker/queue-store.js`, 이슈별로 그 실행에 남긴다), 정리의 소비(`server/worker/pr-actions.js`)가 그 판정을 쓴다. 정리 전에 병합 반영을 확인하고, 검증을 생략한 뒤의 배포에는 기존 설정을 적용한다.

## Consequences

실패·취소와 로그는 남고 생략한 실행은 다른 작업의 성공 근거가 되지 않는다(ADR UI-wi8a). 대상이나 실행 결과가 불명확하면 이 조작으로 진행할 수 없다. 이 결정을 바꾸려면 양쪽 카드, 요청 승인, 저장, 정리와 재시작 복구에서 같은 판정을 함께 바꿔야 한다.
