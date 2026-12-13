---
id: 'UI-db973'
title: '충돌 후보의 레인 배치와 슬롯 선택'
date: '2026-12-08'
summary: 'Worker와 모니터는 충돌 후보를 레인에 두고 카드에 경고하며 슬롯의 체크로 적용 여부를 정한다.'
status: 'accepted'
supersedes: ['UI-xy9xl-3']
spec: 'docs/superpowers/specs/2026-12-08-placement-keep-conflicts-design.md'
bead: 'UI-db973'
---

# 충돌 후보의 레인 배치와 슬롯 선택

## Context

직렬 레인이 비어 있는데도 점유 중인 상대와 부딪히는 두 후보가 체크된 채 배치안 밖으로 빠졌다. 두 후보를 포함하려는 사용자의 선택과 실제 적용 결과가 달랐다. 상대를 강제로 옮기면 기존 대기 순서나 사람이 고정한 자리까지 바뀐다.

## Decision

Worker와 모니터의 배치안은 충돌 후보를 가능한 직렬 자리에 놓고 피하지 못한 충돌 상대와 이유를 카드에 표시한다. 사용자가 고정한 자리 사이에 권장 순서가 어긋나도 경고와 함께 적용한다. 실제 선행 조건과 진입 자격은 적용 때 검사한다. 새 후보의 체크를 끄면 레인에 흐린 참고 카드가 남고, 그 슬롯에서 다시 포함할 수 있다.

배치 계산과 적용은 `app/utils/placement/`, 두 화면이 공유하는 카드와 선택 처리는 `app/views/worker/`, 서버의 전체 재배치 재검산은 `server/ws/worker-handlers.js`가 맡는다. 카드 선택이 없는 자동 추천은 기존 추천 기준을 따른다. 이 결정은 UI-xy9xl-3이 승계한 UI-gkv3x의 충돌 후보 제외와 UI-golv의 별도 후보 목록을 교체한다. 나머지 승계 조항은 [ADR UI-cgtk-2](UI-cgtk-2-auto-hub-result-line-settlement.md)에 기록한다.

## Consequences

한 카드에서 체크 여부, 적용할 자리, 충돌 상대를 확인할 수 있다. 다른 레인에 둔 작업은 동시에 실행될 수 있으므로 카드에는 그 결과를 표시한다. 제외 방식으로 되돌리려면 공통 계산기, 화면의 선택과 표시, 서버의 적용 판정을 함께 바꿔야 한다.
