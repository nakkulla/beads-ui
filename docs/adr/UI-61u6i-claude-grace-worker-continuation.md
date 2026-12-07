---
id: 'UI-61u6i'
title: 'Claude 유예 경고 뒤 멈춘 자동 구현 창의 계정 전환 인계'
date: '2026-12-07'
summary: '자동 구현 창은 같은 턴의 Claude 유예 경고 뒤 공급자 대기와 유휴를 확인하면 작업 사본을 반납한 뒤 계정 전환으로 이어간다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-07-claude-grace-worker-continuation-design.md'
bead: 'UI-61u6i'
supersedes: ['UI-ts1p9', 'UI-6lmib']
---

# Claude 유예 경고 뒤 멈춘 자동 구현 창의 계정 전환 인계

## Context

dotfiles-3r8u1의 Claude 자동 구현 창은 같은 턴에 Claude 내부 유예 경고(`usageLimitNote` `wrap_up`)를 받은 뒤 최종 답변 첫 줄로 공급자 대기를 선언하고 멈췄다. 실제 거절 이벤트가 없었으므로 UI-ts1p9의 결과 근거로는 창을 닫을 수 없었고, 창은 결과 미확인 유휴로 남아 실행 자리와 작업 사본을 쥔 채 사람을 기다렸다. UI-6lmib는 실행 중 attempt를 실제 소진 때만 옮기도록 정했기 때문에 이 상태에서 다른 계정으로 이어갈 길도 없었다.

기각한 대안은 두 가지다. 거절 이벤트만 기다리면 사례처럼 세션이 이미 멈춘 창이 계속 남는다. 유예 경고만으로 닫으면 아직 남은 사용량으로 일하는 창을 끊는다(UI-6lmib가 지키려던 캐시를 잃는다). 그래서 경고와 자발적 대기 선언, 유휴 확인이 같은 턴에 함께 성립할 때만 세션이 이미 멈췄다고 본다.

## Decision

Claude 자동 구현 창은 현재 시도·세션의 같은 작업 턴에서 내부 유예 경고 뒤 최종 답변 첫 줄이 공급자 대기이고 도구·백그라운드·하위 작업이 모두 끝났을 때 조기 대기(`early_provider_wait`)로 판정한다. 인용, 이전 턴의 경고, 경고 해제, 새 활동, 대기 문구만으로는 판정하지 않는다. 하위 실행의 한도 근거가 같은 턴에 있으면 그 귀속이 우선이고 상위 Claude 계정을 보류하지 않는다. Worker는 종료 직전 시도·창 소유자·유휴 증거를 다시 확인하고, 창이 작업 사본을 반납한 것을 확인한 뒤 당시 계정에 리셋 미상 보류를 기록해 기존 계정 선택·재개 경로로 정확히 한 번 이어간다. 대체 계정이 없거나 전환이 꺼졌거나 계정이 불명이면 기존 보류·수동 처리 정책을 따른다.

Worker와 모니터 카드는 결과 미확인 유휴인 Claude 자동 시도에 같은 슬롯의 계정 인계 조작을 둔다. 사람의 인계는 경고 해제 뒤에도 할 수 있고 보류를 새로 기록하지 않는다. 한 원본 시도에서 활성 후속은 하나이며, 재시작 뒤에는 기록된 인계와 기존 후속을 조회해 이어간다. 판정은 `server/worker/claude-hub-turn.js`, 자격과 후보는 `server/worker/claude-hub-continuation.js`, 정지·인계·재개 순서는 `server/worker/scheduler.js`, 카드 조작 유무는 `tileResolveFields`(`app/views/worker/tile-resolve.js`)가 소유한다. 세부는 [설계](../superpowers/specs/2026-12-07-claude-grace-worker-continuation-design.md)를 따른다.

이 예외를 제외한 UI-ts1p9의 결정(결과를 확인한 뒤 창을 닫고 결과 미확인 유휴가 5분 이어지면 한 번 알림, 그 아래 승계한 UI-l7is8·UI-sk2kj 조항)은 [UI-ts1p9 고정 판본](https://github.com/nakkulla/beads-ui/blob/17afd266f8fcad0545f2e00033c8a1b649d5649a/docs/adr/UI-ts1p9-automatic-hub-result-evidence.md#decision)을 승계한다. UI-6lmib의 결정(기간별 전환 기준, 다음 계정 선택, 실행 중 attempt는 실제 소진 때만 전환, 그 아래 승계한 조항)은 [UI-6lmib 고정 판본](https://github.com/nakkulla/beads-ui/blob/17afd266f8fcad0545f2e00033c8a1b649d5649a/docs/adr/UI-6lmib-period-switch-thresholds-candidate-order.md#decision)을 승계하되, 세션이 위 조건으로 이미 멈춘 뒤의 전환과 계정 보류 증거에 이 예외를 더한다.

## Consequences

- 되돌리기 어렵다: 창 수명(조기 대기 정지), 계정 보류(`early_provider_wait` 사유와 리셋 미상), 두 탭 카드의 인계 자격, 재시작 복구가 같은 판정을 쓴다. 되돌리려면 이것들을 함께 되돌리고 이미 시작한 후속과 보존된 작업 사본의 소유권을 맞춰야 한다.
- 맥락 없이는 놀랍다: 실제 거절 이벤트가 없어도 Claude 계정이 보류되고 다른 계정의 후속이 열린다. 사람의 카드 인계는 경고가 해제된 뒤에도 가능하다.
- 트레이드오프: 세션이 아직 남은 사용량이 있는데 스스로 멈춘 경우에도 원 계정을 보류하므로 그 계정의 사용 기회를 잠시 잃는다. 대신 결과 미확인으로 실행 자리와 작업 사본이 묶인 채 사람을 기다리는 일을 없앤다.
