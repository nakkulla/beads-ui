---
id: 'UI-sw8k4'
title: 'Worker 대화 결과의 형식 고정과 둘째 줄 기록 판정'
date: '2026-12-08'
summary: 'Worker 대화 결과는 열 때 정한 형식에 따라 새 형식 대화는 둘째 줄 기록으로만, 옛 형식 대화는 말머리로 판정한다.'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-07-conversation-result-record-design.md'
bead: 'UI-sw8k4'
supersedes: ['UI-9k9kg', 'UI-slzta']
---

# Worker 대화 결과의 형식 고정과 둘째 줄 기록 판정

## Context

Worker가 연 문의·실패 해결·외부 대기 재개 대화의 결과(인계·직접 마무리·보류)는 지금까지 마지막 답의 첫 줄 말머리로 판정했다. 사용자가 표시 이름을 바꾸거나 두 결과 종류에 같은 이름을 쓰면 잘못 판정하고, dotfiles 계약(ADR dotfiles/dotfiles-9036c)은 대화 종료를 세션과 턴에 묶인 결과 종류로 판정하고 양쪽이 지원할 때만 대화별로 켜도록 정했다. 기록 줄이 없을 때 말머리로 대신 읽는 대안은 같은 오판을 남기고 계약이 금지해 기각했다. 판정 규칙은 스케줄러, 판독 모듈, 열기 경로에 걸쳐 있어 한 줄로 둘 주인이 없다.

현행 [UI-9k9kg 고정 판본](https://github.com/nakkulla/beads-ui/blob/7abe58b8dc0b44ab49c44b66f5628ffd19cd1dcc/docs/adr/UI-9k9kg-worker-launch-account-and-refusal-handoff.md)과 [UI-slzta 고정 판본](https://github.com/nakkulla/beads-ui/blob/7abe58b8dc0b44ab49c44b66f5628ffd19cd1dcc/docs/adr/UI-slzta-delegated-agy-review-recovery.md)은 UI-61u6i의 결과 확인 조항을 고정 판본으로 승계해 말머리 판독과 적용 범위가 겹친다. 그래서 두 ADR을 대체하고, 각자의 결정과 나머지 승계 조항은 바꾸지 않은 채 ADR UI-sw8k4-2·UI-sw8k4-3에 다시 적는다. 계약과 예시는 ADR UI-jlov에 따라 `generated/contracts/`의 고정 사본으로 들여온다.

## Decision

Worker는 대화를 열 때 설치된 발행기의 지원 버전을 조회해 형식을 정하고, 새 형식이면 기록 버전과 그 대화가 맡은 행을 세션에 넘기며 형식과 행을 대화 기록에 고정한다. 새 형식 대화의 결과는 최종 답 둘째 줄의 `@workflow-result` 기록으로만 판정하고 첫 줄 글자로 추정하지 않는다. 기록이 없거나 세션·턴·행이 맞지 않으면 보류로 남긴다. 표식 없이 연 대화와 이미 저장된 기록은 말머리로 계속 읽는다. 기록 줄은 어떤 표시면에도 보이지 않는다. 판독은 `server/worker/result-record.js`, 열기와 형식 고정·보류 기록은 `server/worker/scheduler.js`와 열기 경로 모듈, 기록 형식은 `generated/contracts/common-settings.json` 사본, 끄기 스위치는 `server/config.js`의 `worker.result_record`가 맡는다. 세부는 [설계](../superpowers/specs/2026-12-07-conversation-result-record-design.md)를 따른다.

## Consequences

- 되돌리기 어렵다: 열기 경로, 판독, 진입 안내문 사본, 저장된 대화 기록의 형식 값, dotfiles 발행기를 함께 맞춰야 한다.
- 맥락 없이는 놀랍다: 같은 `인계 ·` 첫 줄이 옛 형식 대화에서는 결과이고 새 형식 대화에서는 결과가 아니다.
- 트레이드오프: 표시 이름에 기대는 오판을 없애는 대신, 기록 줄을 빠뜨린 새 형식 대화는 자동으로 마무리되지 않고 보류로 남아 사람이 확인한다.
