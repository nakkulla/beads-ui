---
id: UI-8wpal
title: 후속 작업의 배치 요청 보존
date: '2026-12-06'
summary: 'Worker는 같은 저장소의 후속에 대해 제출된 배치 요청을 영속 큐에서 한 번만 마치며 사용자 보류와 취소를 우선한다.'
status: accepted
spec: docs/superpowers/specs/2026-12-05-worker-followup-placement-recovery-design.md
bead: UI-8wpal
---

# 후속 작업의 배치 요청 보존

## Context

부모 세션이 응답을 받기 전에 멈추면 제출한 자리를 확인할 주체가 사라진다. 부모의 재개에만 맡기면 후속이 계속 기다리고, 같은 요청을 다시 적용하면 사용자가 제거한 후속이 되살아난다.

## Decision

Worker는 같은 저장소에서 출처와 본문 점검 기록을 확인한 후속의 실제 HTTP 요청을 저장한다. `queue-place.js`가 수락하고 `queue-store.js`가 자리와 요청 소비를 한 번에 기록한다. `scheduler.js`는 저장된 자리가 여전히 유효할 때 배치를 마친다. 자동 배치 자격은 dotfiles 계약을 따르고(ADR UI-jlov), 복구는 제출자가 고른 자리만 사용한다(ADR UI-sk2kj).

## Consequences

부모와 Worker가 동시에 재시도해도 하나의 요청 세대를 공유한다. 취소한 세대는 재시작 뒤에도 종료 상태이며, 새 자리를 정하려면 최신 큐를 보고 다시 제출한다. 두 탭은 카드 문법 §5.1에 따라 같은 처리 결과와 취소 조작을 표시한다.
