---
id: 'UI-xa8m-2'
title: '대기열 조작별 변경 대조와 취소 보호'
date: '2026-12-17'
summary: '대기열 조작은 선택한 대상과 실행 조건의 변경만 충돌로 판단하고 늦은 요청이 취소를 되돌리지 못하게 한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-17-queue-action-and-placement-fallback-design.md'
bead: 'UI-xa8m'
---

# 대기열 조작별 변경 대조와 취소 보호

## Context

한 PR의 상태가 그대로인데 다른 작업의 알림 때문에 머지 접수가 거절될 수 있었다. 반대로 화면의 판본만 최신 번호로 바꾸어 재전송하면, 취소 뒤 같은 ID로 새로 등록한 작업에 예전 클릭이 적용되거나 일괄 작업에 새 PR이 들어갈 수 있다.

## Decision

전체 판본은 화면 동기화와 변경 추적에 쓴다. 서버는 사용자가 선택한 대상, 실행과 권한, 조작에 필요한 설정의 변경 이력을 대조한다. 값이 되돌아와도 중간에 취소나 교체가 있었다면 이전 요청으로 변경할 수 없다. 이력이 부족하면 새 선택을 요구한다. 저장할 변화가 없으면 판본을 유지한다.

`server/worker/queue-actions.js`가 조작별 대조 항목을 정하고 `queue-store.js`가 저장 시점의 판정을 맡는다. `attach.js`와 `enqueueDirectMerge`는 GitHub 조회 전후에 같은 PR과 커밋을 확인한다. [개별 머지 권한](UI-ttvg-manual-direct-merge.md)은 일괄·자동 요청에 부여하지 않는다. `server/routes/worker-queue.js`와 `server/ws/worker-handlers.js`가 요청을 받고 `app/data/queue-actions.js`가 두 탭의 선택을 전달한다.

## Consequences

관계없는 갱신 중에도 요청을 처리할 수 있지만 서버가 변경 근거를 보유해야 한다. 취소 이력, 대기열 저장, 두 통신 경로와 화면의 충돌 처리를 함께 유지해야 한다. 결과를 알 수 없는 요청은 다시 보내기 전에 반영 여부부터 확인한다.
