---
id: 'UI-xy9xl'
title: '작업 레인 배지와 대화 알림의 사이드바 어휘 통일'
date: '2026-12-08'
summary: '작업 레인 배지와 대화 알림은 사이드바 이름표와 결과 종류의 기본 표시 이름과 같은 말을 쓴다.'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-07-worker-lane-state-words-design.md'
bead: 'UI-xy9xl'
supersedes: ['UI-sw8k4-2', 'UI-sw8k4-3']
---

# 작업 레인 배지와 대화 알림의 사이드바 어휘 통일

## Context

dotfiles 사이드바 이름표와 결과 줄은 같은 대화 세션 상태를 `확인 필요`·`한도`로 부르고, 대화 결과 종류는 기본 표시 이름(`인계`·`직접 마무리`·`보류`)으로 부른다(dotfiles ADR dotfiles-9036c). beads-ui 작업 레인은 같은 상태를 `질문 대기`·`한도 대기`·`답 대기`·`대화에서 마무리 중`으로, 대화 알림은 `↪ Worker가 이어감`·`🙋 대화에서 마무리`로 불렀다. 이 화면 어휘는 UI-sk2kj 고정 판본이 정했고 UI-ts1p9 → UI-61u6i를 거쳐 UI-9k9kg·UI-slzta(UI-egxdn 경유)로, 다시 ADR UI-sw8k4-2·UI-sw8k4-3으로 승계됐다.

화면만의 말을 유지하는 대안은 사용자가 같은 창을 사이드바와 화면에서 두 이름으로 읽게 해 밀렸다. 어휘 대응이 dotfiles 사이드바·결과 줄과 beads-ui 화면에 걸쳐 있어 한 줄로 둘 주인이 없다.

## Decision

작업 레인 세션 배지, 대화 대기 사유, 대화 알림 제목, 결과 도움말은 사이드바 이름표(`확인 필요`·`한도`)와 결과 종류의 기본 표시 이름(`인계`·`직접 마무리`)을 고정 글자로 쓴다. 계정 설정의 표시 이름은 읽지 않는다. 배지 우선순위는 시작 화면 대기 > 지금 한도 > 직접 마무리 > 그 밖이다. 대화가 사용량 한도에 걸린 대기 사유는 표시에서만 `한도`로 고르고, 판정 값과 버튼은 그대로 둔다. 저장된 값(`turn_state`, 결과 종류, `failure_class`)과 옛 결과 줄 말머리 판독은 바꾸지 않는다.

규칙은 `app/views/worker/lanes.js`의 `interactiveTurnWord`, `server/worker/wait-judgment.js`의 대기 사유, `server/worker/notify.js`의 `CONVERSATION_TITLE`, `app/views/worker/tile-resolve.js`의 도움말, `app/views/worker/repo-ops-timeline.js`의 문의 상태 말이 맡는다. 이 ADR은 UI-sw8k4-2·UI-sw8k4-3이 승계한 화면 어휘 조항만 뒤집고, 두 ADR의 나머지 결정은 [ADR UI-cgtk-2](UI-cgtk-2-auto-hub-result-line-settlement.md)가 승계한다.

## Consequences

- 되돌리려면 배지 함수, 대기 사유, 알림 제목, 도움말과 이 글자를 고정한 시험을 함께 바꿔야 한다.
- dotfiles가 사이드바 이름표나 결과 종류의 기본 표시 이름을 바꾸면 beads-ui의 고정 글자도 따라 바꿔야 한다.
- `답 대기`는 화면에서 사라지고, 질문과 한도는 사이드바와 같은 두 말로 갈린다. 옛 대화의 결과 줄 말머리(`워커가 이어감 ·`·`이 대화에서 마무리 ·`·`나중에 ·`)는 판독용으로만 남는다.
