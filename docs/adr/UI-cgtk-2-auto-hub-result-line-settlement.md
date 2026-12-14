---
id: 'UI-cgtk-2'
title: '자동 구현 창의 결과 줄 정산과 공급자 거절'
date: '2026-12-13'
summary: '자동 구현 창은 성공만 확인된 결과로 닫고, 그 밖의 정식 결과 줄과 살아 있는 창의 공급자 거절은 끝난 세션과 같은 정산으로 닫는다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-08-auto-hub-result-line-settlement-design.md'
bead: 'UI-83wd'
---

# 자동 구현 창의 결과 줄 정산과 공급자 거절

## Context

[UI-83wd의 기존 결정](https://github.com/nakkulla/beads-ui/blob/c3de390499bb66273207f9339391d0fce274519b/docs/adr/UI-83wd-auto-hub-result-line-settlement.md#decision)에서 자동 구현 창의 종료 근거를 그대로 이어받는다. 직접 반영 뒤 배포 대기는 [UI-jkxc-2](UI-jkxc-2-quickfix-deploy-wait.md)가 정한다.

2026-12-06 진행 안내 문구만으로 Codex 창이 닫혀 재시도 횟수가 깎인 뒤, 자동 구현 창은 확인된 결과 근거(PR, push, 차단 관계 등)가 있을 때만 닫는다는 결정(UI-ts1p9, 조기 대기는 UI-61u6i)이 ADR UI-xy9xl-2와 UI-db973-2의 승계 사슬로 이어졌다. 2026-12-08 두 사례가 그 반대쪽 비용을 보였다. dotfiles-upws2는 유예 경고 뒤 공급자 대기를 선언했지만 종료 훅이 턴을 한 번 이어 붙여 "같은 턴" 조건에서 빠졌고, UI-ypmqt는 살아 있는 창이 실제 주간 한도 거절을 받았는데 처리 경로가 없어 보류·표시·알림 없이 멈췄다.

문구를 전혀 믿지 않으면 세션이 멈춘 창이 사람을 기다리고, 문구를 전부 믿으면 진행 안내로 창이 닫힌다. 기각한 대안은 둘이다. 현행 유지(근거만으로 닫기)는 위 두 사례를 계속 사람에게 넘긴다. 성공 줄까지 받는 전면 완화는 근거 없는 성공 주장으로 작업을 끝난 것으로 처리할 수 있다.

대체하는 두 ADR의 원래 결정은 [UI-xy9xl-2 고정 판본](https://github.com/nakkulla/beads-ui/blob/02f1d761bed42b524034dba1aa9374a09b0af7f5/docs/adr/UI-xy9xl-2-worker-launch-account-handoff.md#decision)과 [UI-db973-2 고정 판본](https://github.com/nakkulla/beads-ui/blob/02f1d761bed42b524034dba1aa9374a09b0af7f5/docs/adr/UI-db973-2-delegated-agy-review-recovery.md#decision)에 있다.

## Decision

Claude·Codex·agy 자동 구현 창은 확인된 결과 근거가 있으면 지금처럼 그 결과로 닫는다. 근거 조회가 오류 없이 끝나 근거가 없다고 확인됐고, 턴이 완료돼 실행 중인 작업·대기 입력·작업 지시 뒤 사람 입력이 없으며, 마지막 답의 첫 줄이 성공을 제외한 정식 결과 줄이면, 그 줄로 창을 닫고 프로세스가 끝난 세션의 결과 줄과 같은 정산에 넘긴다. 살아 있는 창의 현재 턴이 실제 공급자 거절(Claude의 합성 `usage_limit_reached` 답, Codex 분류기가 읽은 거절, agy의 비성공 결과 기록)로 끝났고 그 뒤 사람 입력이 없으면 같은 재확인 뒤 종료 경로의 기존 판정에 넘긴다. `대기 · recovery:provider` 줄은 계정 한도 근거(이 시도의 거절, 해제되지 않은 유예 경고, 그 계정의 기존 사용량 보류)가 있을 때만 보류·계정 전환으로 보내고, 하위 실행의 한도는 상위 계정 근거가 아니다. `성공 ·` 줄과 정식 말머리가 아닌 답, 조회 오류로는 닫지 않는다.

ADR UI-xy9xl-2의 나머지 조항(시작 계정 기록, 로그인 거부 인계, 수동 계정 인계, 카드 조작, UI-cgtk가 바꾼 배포 대기를 제외한 공유 배포와 그 승계 사슬)과 ADR UI-db973-2의 결정(agy 위임 리뷰 한도의 계정 귀속과 부모별 재개, 그 승계 조항, 충돌 후보 제외와 별도 후보 표시는 ADR UI-db973의 레인 슬롯 규칙을 따름)은 바꾸지 않고 승계한다. 그 승계 사슬에 든 작업 레인 배지와 대화 알림 제목의 어휘는 ADR UI-xy9xl이 정한다. 결과 줄·거절 판독은 `server/worker/claude-hub-turn.js`, `server/worker/automatic-hub-turn.js`, `server/worker/runner/session.js`, `server/worker/runner/provider-outage.js`, 닫기와 정산 순서는 `server/worker/scheduler.js`가 맡는다.

## Consequences

- 되돌리기 어렵다: 창 수명, 계정 보류, 재시도 집계, Worker·모니터 카드가 같은 판정을 쓰고, 닫기 요청 기록(`stop.json`의 `result_line`·`provider_rejection`)이 재시작 뒤 정산을 잇는다. 되돌리려면 판독기, 닫기 재확인, 종료 정산, 재시작 복구를 함께 바꿔야 한다.
- 맥락 없이는 놀랍다: 실제 거절 이벤트 파일 없이 대화 기록의 합성 답만으로 계정이 보류되고, 사람이 보기 전에 창이 닫힌다.
- 트레이드오프: 틀려도 작업 사본과 대화가 남는 판정만 양식으로 받는다. 근거 조회가 계속 실패하거나 원격 상태를 확인할 수 없는 창, 사람이 이어받은 창, 근거 없는 성공 줄은 결과 미확인으로 남아 사람이 본다.
