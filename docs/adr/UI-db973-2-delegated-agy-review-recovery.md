---
id: 'UI-db973-2'
title: 'agy 위임 리뷰 한도의 계정 귀속과 부모별 재개'
date: '2026-12-08'
summary: 'agy 위임 리뷰의 한도는 실패 계정에 귀속하고 다른 계정이 검증되면 해당 부모만 재개한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-08-placement-keep-conflicts-design.md'
bead: 'UI-db973'
---

# agy 위임 리뷰 한도의 계정 귀속과 부모별 재개

## Context

ADR UI-xy9xl이 작업 레인 배지와 대화 알림 제목의 어휘 조항을 바꾸면서 UI-sw8k4-3을 대체했다. UI-sw8k4-3 자체의 결정과 그 밖의 승계 조항은 바뀌지 않았으므로 이 ADR이 그대로 다시 적는다. 원래 맥락과 기각한 대안(종료 뒤 활성 슬롯 귀속, Worker의 슬롯 추정, 부모 계정 보류)은 [UI-sw8k4-3 고정 판본](https://github.com/nakkulla/beads-ui/blob/67c83636d0378b795ec4bde455651716da0326de/docs/adr/UI-sw8k4-3-delegated-agy-review-recovery.md#context)과 그것이 가리키는 UI-slzta 고정 판본에 있다.

## Decision

[UI-sw8k4-3 고정 판본](https://github.com/nakkulla/beads-ui/blob/67c83636d0378b795ec4bde455651716da0326de/docs/adr/UI-sw8k4-3-delegated-agy-review-recovery.md#decision)의 결정 전체를 승계한다: agy 위임 리뷰의 `usage_limit` 결과는 원래 리뷰 호출과 짝지은 뒤 결과의 `account_key`가 현재 슬롯 하나와 정확히 일치할 때만 그 슬롯·모델에 보류를 걸고 부모 시도를 연결하며, 실패 계정이 회복했거나 허용된 다른 계정이 같은 모델로 검증되면 해당 부모의 같은 리뷰만 한 번 예약한다. 귀속에 실패하면 미확인 대기로 남긴다. 여기에는 UI-sw8k4-3이 UI-slzta와 UI-egxdn 고정 판본으로 승계한 러너별 균형 모드와 그 승계 조항 전체, ADR UI-sw8k4의 결과 판정 범위 조정이 포함된다. 다만 그 승계 사슬에 든 작업 레인 배지와 대화 알림 제목의 어휘는 ADR UI-xy9xl이 정한다. 이 승계 조항 가운데 충돌 후보 제외와 별도 후보 표시는 ADR UI-db973의 레인 슬롯 규칙을 따른다. 결과 판독은 `server/worker/runner/provider-outage.js`, 보류·예약·소비는 `server/worker/scheduler.js`와 `server/worker/queue-store.js`, 계정 프로브는 `server/worker/agy-active-account.js`가 맡는다.

## Consequences

- 되돌리기 어렵다: dotfiles 실행 도구의 `account_key` 결과 형식과 beads-ui의 판독·보류·예약 상태·프로브가 같은 슬롯 키 계산을 공유한다.
- 맥락 없이는 놀랍다: 보류는 부모 Claude 계정이 아니라 실패한 agy 슬롯에 걸리고, 계정 근거가 없는 한도는 시간이 지나도 자동으로 재개하지 않는다.
- 트레이드오프: 잘못된 계정 보류와 중복 리뷰를 막는 대신, 근거가 빠진 대기는 사람이 확인하거나 근거를 다시 확보할 때까지 머문다.
