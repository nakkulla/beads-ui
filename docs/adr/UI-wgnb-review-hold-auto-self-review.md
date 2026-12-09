---
id: UI-wgnb
title: 리뷰 영수증 보류 행의 큐 등록과 자동 self 리뷰
date: '2026-12-09'
summary: '자동 머지 저장소의 리뷰 영수증 보류 행은 큐에 등록된 채 양보하며 head당 1회 자동 self 리뷰를 받고, 사람이 취소한 head는 자동 등록에서 빠진다'
status: accepted
spec: docs/superpowers/specs/2026-12-09-auto-self-review-on-receipt-hold-design.md
bead: UI-wgnb
---

# 리뷰 영수증 보류 행의 큐 등록과 자동 self 리뷰

## Context

구현 리뷰가 수정 요구를 낸 뒤 세션이 영수증 없이 끝나면 그 PR은 사람이 `[리뷰 후 머지]`를 누를 때까지 멈췄고, 직렬 레인의 뒤 작업을 모두 붙잡았다(dotfiles-l5gfa). 후보 판정만 넓힌 시도는 자동 등록된 행이 리뷰 없이 큐 선두에서 drain을 멈춰 되돌렸다. 표시만 하고 머지하는 안은 수정 요구를 받은 변경이 확인 없이 배포될 수 있어 사용자가 기각했다(2026-12-09). 원 세션을 재개해 다시 묻는 안은 그 세션이 이미 통과로 판정한 결함을 새 세션이 찾아낸 관측 때문에 택하지 않았다.

## Decision

자동 머지가 켜진 저장소에서 리뷰 영수증이 없거나 stale·invalid인 PR 대기 행은 완료 의도를 가진 채 큐에 자동 등록된다. 그 행은 리뷰를 기다리는 동안 뒤 행에 양보하고, head당 한 번 새 세션의 self 리뷰를 받는다. 사람이 취소한 head는 새 head가 관측되거나 사람이 다시 누를 때까지 자동 등록에서 빠진다. 머지 자격 판정은 바꾸지 않는다(ADR UI-ny0h). 리뷰 세션의 절차와 수리 상한은 dotfiles 계약이 정한다(ADR UI-jlov).

규칙의 주인은 `server/worker/merge-candidates.js`와 `auto-merge.js`(등록 집합), `merge-queue.js`와 `completion-intent.js`(같은 술어 `completionReviewWaitReason`으로 양보), `queue-store.js`(보류·claim·취소 기억), `review-session.js`(자동 트리거의 새 세션과 지시문)다.

## Consequences

영수증 없는 PR이 사람 없이 큐에 들어가고 외부 리뷰어 없이 self 리뷰로 머지될 수 있다. 되돌리려면 큐 항목의 보류·claim·제외 기록, driver와 조정기의 공통 술어, dotfiles 계약의 자동 dispatch 문구를 함께 바꿔야 한다. `receipt_unbacked`·`spec_id_missing` 대기는 리뷰로 풀리지 않으므로 계속 큐를 멈춘다. 자동 머지가 꺼진 저장소와 핀 있는 외부 PR 행은 자동 등록되지 않는다.
