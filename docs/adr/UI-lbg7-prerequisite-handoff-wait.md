---
id: 'UI-lbg7'
title: '선행이 있는 구현 인계를 실행 전에 대기로 정산'
date: '2026-12-17'
summary: '워커는 확인된 선행이 있는 구현 인계를 실행 전에 대기로 전환하고 기존 결정을 보존해 준비된 뒤 한 번 이어간다.'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-15-worker-prerequisite-handoff-design.md'
bead: 'UI-lbg7'
---

# 선행이 있는 구현 인계를 실행 전에 대기로 정산

## Context

Worker가 연 구현 중단 대화에서 사용자가 선행을 지정하거나 세션이 지금 처리할 수 없는 선행을 확인해도, 기존 `handoff`는 곧바로 `resume()`을 불러 작업 창을 다시 열었다. 열린 세션은 선행을 연결하는 일만 하고 `대기 · blocks:<ID>`로 끝났다(`dotfiles-ei3pr` 사례). 등록만 하려고 실행 자원과 창을 한 번 더 쓴 셈이다.

검토한 대안은 둘이다. 창을 열어 둔 채 기다리면 실행 슬롯을 계속 점유하고, 복귀할 때 이중으로 시작할 위험이 남는다. 지금처럼 매번 다시 열면 선행 등록만을 위한 실행이 생긴다. 발행기·판독기·저장된 인계·복귀 판단이 dotfiles와 beads-ui 두 저장소에 걸쳐 있다. 재시작 뒤에도 같은 해석을 유지해야 하므로 코드 주석 한 곳만으로는 이유가 남지 않는다.

따른 전제: ADR UI-sw8k4(열린 대화의 기록 형식을 고정하고 표시 이름으로 결과를 추측하지 않는다), ADR dotfiles/dotfiles-9036c(결과 종류와 표시 이름을 구분한다), ADR dotfiles/dotfiles-1ude(선행 대기는 직렬 위치를 유지한다), ADR dotfiles/dotfiles-2phhc-14(승인 키는 원래 요구된 사용자 답 턴에 묶인다), ADR dotfiles/dotfiles-2phhc-16(세션의 자동 수리 권한을 확대하지 않는다). 짝이 되는 발행기 변경은 dotfiles-b4if1이다.

## Decision

선행 요청은 새 결과 종류가 아니라 기존 `handoff` 기록의 선택 객체 `prerequisite`로 받는다. 대화를 열 때 발행기와 설치된 가드가 모두 `prerequisite_handoff`를 지원하는 경우에만 지원을 켜서 그 대화에 고정한다. 규격의 정본은 dotfiles `docs/contracts/common-settings.json`의 `result_record.prerequisite`이고, beads-ui는 `generated/contracts/` 핀 사본만 읽는다.

선행이 실린 확인된 인계를 받으면 Worker는 `resume()`보다 먼저 요청을 저장한다. 이어서 대상별 실제 `blocks` 관계를 멱등으로 연결하고, 기존 선행 대기 증명을 통과할 때만 기존 구현 attempt를 `waiting / prerequisite_unmet`으로 정산한다. 선행이 모두 충족되면 기존 대기열 복귀 경로로 한 번만 시작하고, 진행 상황·남은 일·선행별 조건·결정 출처를 이어받은 실행에 넘긴다. `source`와 `decision_ref`는 승인이나 배치 권한을 만들지 않는다. 운영 규칙은 `server/worker/result-record.js`(판독)와 `server/worker/attempt-facts.js`(협상)가 소유한다. `server/worker/scheduler.js`의 `continueConversationHandoff`와 선행 대기·복귀 함수(정산·복귀), `server/worker/prerequisite-handoff.js`(관계 연결·완료 조건 재확인·이어받는 블록)도 운영 규칙을 소유한다.

## Consequences

이 결정을 되돌리려면 dotfiles의 발행기·가드·계약 예시를 함께 바꿔야 한다. beads-ui의 판독기·협상, 저장된 인계 예약과 대화 필드, 복귀 판단도 함께 바꿔야 한다. 이미 저장된 미정산 요청을 일반 인계로 오인하지 않도록 정산하거나 보류로 보존한 뒤 교체해야 한다.

인계를 받았는데도 창이 즉시 열리지 않을 수 있다. 그 이유는 attempt의 대기 사유와 정산 기록으로 남는다. 미지원 발행기나 기존 형식 대화에서는 확장 요청을 발행하지 않고 원래 인계로 처리한다. 일반 보류, 직접 마무리, 실패 단계 재시도, 외부 작업·사람 답 대기는 선행 대기로 바꾸지 않는다.
