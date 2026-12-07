---
id: 'UI-slzta'
title: 'agy 위임 리뷰 한도의 계정 귀속과 부모별 재개'
date: '2026-12-08'
summary: 'agy 위임 리뷰의 한도는 실패 계정에 귀속하고 다른 계정이 검증되면 해당 부모만 재개한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-05-delegated-agy-review-recovery-design.md'
bead: 'UI-slzta'
supersedes: ['UI-egxdn']
---

# agy 위임 리뷰 한도의 계정 귀속과 부모별 재개

## Context

Claude Worker가 구현을 마치고 agy에 맡긴 리뷰가 사용량 한도에 걸리면, 지금까지는 결과를 `unattributed_leaf`로만 표시해 부모 Claude 계정도, 실패한 agy 계정도 보류하지 않았다. 그래서 구현 커밋이 있는데도 리뷰가 멈춘 채 PR이 열리지 않았다(12월 4일 사례).

기각한 대안은 세 가지다. 종료 뒤 활성 슬롯을 읽어 귀속하면 그사이 계정을 바꾼 다른 작업에 보류가 걸린다. Worker가 당시 슬롯을 추정하면 실행 중 교체를 구별할 수 없다. 부모 Claude 계정을 보류하면 하위 실행의 한도 근거가 상위 계정 보류보다 우선한다는 승계 조항과 어긋난다. 그래서 결과를 만드는 dotfiles 실행 도구가 오류를 낸 호출의 슬롯 키(`account_key`, `agySlotKey`의 SHA-256)를 결과에 싣고, 보류를 소유한 beads-ui가 그 값만으로 귀속한다.

## Decision

agy 위임 리뷰의 `usage_limit` 결과는 원래 리뷰 호출(호출 ID·요청 모델)과 짝지은 뒤, 결과의 `account_key`가 현재 슬롯 목록에서 정확히 하나와 일치할 때만 그 슬롯·모델에 보류를 걸고 부모 시도를 그 보류에 연결한다. 귀속이나 대상 대조에 실패하면 미확인 대기로 남기고 일반 공급자 복구 타이머와 시간 경과로는 재개하지 않는다. 실패 계정이 직접 회복했거나 허용된 다른 계정이 같은 모델로 검증되면 해당 부모의 같은 리뷰만 한 번 예약하고, 실행 직전에 세션·검토 대상 지문·활성 슬롯·모델을 다시 대조한다. 실패 슬롯의 보류와 다른 작업의 대기는 유지한다. 결과 판독은 `server/worker/runner/provider-outage.js`(`agyReviewEvents`·`hubProviderLimit`), 보류·예약·소비는 `server/worker/scheduler.js`(`agyReviewHold`·`resumeAgyReviewReservations`)와 `server/worker/queue-store.js`, 계정 프로브는 `server/worker/agy-active-account.js`(`probeReview`)가 소유한다. 세부는 [설계](../superpowers/specs/2026-12-05-delegated-agy-review-recovery-design.md)를 따른다.

UI-egxdn의 결정 전체를 승계한다: 러너별 균형 모드를 켜면(기본 꺼짐, 전역 자동 전환이 허용된 러너에서만) 러너가 쉴 때 전역 로그인을, 새 실행 직전에는 그 실행의 격리 계정을 각각 주간 사용률이 더 낮은 허용 계정으로 고르고 기존 세션의 인증은 바꾸지 않는다. 여기에는 UI-egxdn이 UI-61u6i·UI-6lmib 고정 판본으로 승계한 UI-4ki7g의 직접 실행 보류·후보 순서·모델 확인·기본 계정 복귀 조항, UI-faddi의 교차 멤버 부분 해제 조항, 균형 모드의 후보 순서 예외가 포함된다([UI-egxdn 고정 판본](https://github.com/nakkulla/beads-ui/blob/688e6ca9b2389e6196b0f0a956f26418987aad8b/docs/adr/UI-egxdn-idle-account-balance.md#decision)). 다른 러너의 리뷰 한도에 묶인 부모를 개별 해제하는 조항은 agy 위임 리뷰까지 넓힌다.

## Consequences

- 되돌리기 어렵다: dotfiles 실행 도구의 `account_key` 결과 형식과 beads-ui의 판독·보류·예약 상태·프로브가 같은 슬롯 키 계산을 공유한다. 되돌리려면 두 저장소를 함께 바꾸고 저장된 위임 리뷰 복구 상태를 정리해야 한다.
- 맥락 없이는 놀랍다: 부모 Claude 계정은 계속 다른 작업을 받고, 보류는 부모가 아니라 실패한 agy 슬롯에 걸린다. 계정 근거가 없는 한도는 시간이 지나도 자동으로 재개하지 않는다.
- 트레이드오프: 잘못된 계정 보류와 중복 리뷰를 막는 대신, 근거가 빠진 대기는 사람이 확인하거나 근거를 다시 확보할 때까지 머문다. Worker의 사전 슬롯 확인과 실제 agy 호출 사이의 계정 교체 창은 dotfiles 실행 도구의 잠금 안 대조 없이는 닫히지 않는다.
