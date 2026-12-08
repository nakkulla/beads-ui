---
id: 'UI-xy9xl-2'
title: 'Claude Worker 시작 계정과 로그인 거부 인계'
date: '2026-12-08'
summary: '계정 거부로 멈춘 Worker는 원래 작업 사본을 반납한 뒤 허용된 계정의 새 세션으로 이어간다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-07-worker-lane-state-words-design.md'
bead: 'UI-xy9xl'
---

# Claude Worker 시작 계정과 로그인 거부 인계

## Context

ADR UI-xy9xl이 작업 레인 배지와 대화 알림 제목의 어휘 조항을 바꾸면서 UI-sw8k4-2를 대체했다. UI-sw8k4-2 자체의 결정과 그 밖의 승계 조항은 바뀌지 않았으므로 이 ADR이 그대로 다시 적는다. 원래 맥락과 기각한 대안은 [UI-sw8k4-2 고정 판본](https://github.com/nakkulla/beads-ui/blob/67c83636d0378b795ec4bde455651716da0326de/docs/adr/UI-sw8k4-2-worker-launch-account-handoff.md#context)과 그것이 가리키는 UI-9k9kg 고정 판본에 있다.

## Decision

[UI-sw8k4-2 고정 판본](https://github.com/nakkulla/beads-ui/blob/67c83636d0378b795ec4bde455651716da0326de/docs/adr/UI-sw8k4-2-worker-launch-account-handoff.md#decision)의 결정 전체를 승계한다: Claude Worker는 시작 계정을 기록해 같은 세션 재개에 쓰고, 현재 작업 턴의 구조화된 로그인 거부를 확인하면 중단과 원인을 기록·알린 뒤 작업 사본 반납을 확인하고 허용된 다른 계정의 새 세션 하나로 이어간다. 로그인 거부는 사용량 보류를 만들지 않는다. 여기에는 UI-sw8k4-2가 UI-9k9kg와 UI-61u6i 고정 판본으로 승계한 조기 대기, 수동 계정 인계, 결과 확인 후 창 종료, 카드 조작·공유 배포 조항과 ADR UI-sw8k4의 결과 판정 범위 조정이 포함된다. 다만 그 승계 사슬에 든 작업 레인 배지와 대화 알림 제목의 어휘는 ADR UI-xy9xl이 정한다. 원인 판독은 `server/worker/claude-hub-turn.js`, 중단·인계·재시작 복구는 `server/worker/scheduler.js`, 알림은 `server/worker/notify.js`가 맡는다.

## Consequences

자동 인계를 되돌리려면 오류 판독, 시도 기록, Discord 통지, 재시작 뒤 후속 예약과 작업 사본 소유 확인을 함께 바꿔야 한다. 새 세션은 이전 대화 전체를 이어받지 않으므로 작업 사본에서 현재 변경과 검증 상태를 확인하고 이어간다. 허용 계정이 없거나 작업 사본 반납을 확인할 수 없으면 기다린다.
