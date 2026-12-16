---
id: 'UI-ww0z'
title: 'PR 수리 목적과 판정 근거를 최초 요청에 귀속한다'
date: '2026-12-16'
summary: 'PR 수리의 목적과 판정 근거는 최초 요청에 두고 실행 교체와 대기 복원 뒤에도 유지한다.'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-16-pr-repair-continuity-design.md'
bead: 'UI-ww0z'
---

# PR 수리 목적과 판정 근거를 최초 요청에 귀속한다

## Context

검증 수리 중 계정을 교체하면 새 실행에서 일반 구현의 종료 방식을 요구할 수 있다. 또 대기열 복원 시점의 PR 커밋을 출발점으로 삼으면 그전에 올린 수리 커밋이 사라진 것처럼 보인다. 실행마다 목적과 원본을 다시 정하는 방식은 저장할 정보가 적지만 이미 끝난 수리를 되풀이할 수 있다.

## Decision

`server/worker/queue-store.js`가 최초 요청의 PR과 실패한 검증 대상을 보존하고 후속 실행에 같은 예약을 넘긴다. `server/worker/scheduler.js`와 실행기는 재개에도 같은 전용 지시와 종료 판정을 사용한다. `server/worker/pr-resolution.js`와 `completion-intent.js`는 중단 이력과 현재 소유자를 구분하고 원본이 확인될 때만 후속 커밋을 기존 머지 대기열로 돌려보낸다. 검증과 병합 자격은 기존 검증 기록과 병합 직전 판정에 따른다.

## Consequences

계정과 실행 ID가 바뀌어도 이미 쓴 횟수와 이전 종료 근거가 남는다. 원본이 서로 어긋나면 자동 실행이 멈춘다. 이 결정을 바꾸려면 실행 지시와 종료 판정, 큐 저장과 복원, 병합 판단, Worker와 모니터가 공유하는 PR 행을 함께 바꿔야 한다.
