---
id: 'UI-jkxc'
title: '저장소별 작업 배치 전략과 공통 추천'
date: '2026-12-14'
summary: 'beads-ui가 작업 관계를 저장소 전략에 따라 해석하고 화면과 대화가 그 추천을 공유한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-14-placement-strategy-design.md'
bead: 'UI-jkxc'
supersedes: ['UI-cgtk']
---

# 저장소별 작업 배치 전략과 공통 추천

## Context

같은 파일을 고치는 두 작업도 서로 다른 기능을 바꾸면 독립적으로 실행할 수 있다. 경로만 보고 묶으면 큰 폴더를 공유하는 작업들이 한 줄에 몰린다. 전략이나 화면마다 따로 물으면 호출 비용이 늘고 같은 작업에 대해 답이 달라질 수 있다.

## Decision

명시된 선행 관계를 먼저 지킨다. `server/placement/`가 나머지 작업 쌍의 필수 순서, 의미 충돌, 합칠 때만 생길 충돌, 독립 여부를 판정한다. 선호 순서는 동률을 풀 때만 쓴다. `app/utils/placement/`가 이 자료에 저장소 전략을 적용한다. 기본인 적극적 배치는 같은 파일도 독립적이거나 합칠 때만 충돌한다고 판단할 근거가 충분하면 병렬로 두고 겹치는 경로와 상대를 알린다. 보수적 배치는 같은 파일을 직렬로 둔다.

Worker와 모니터의 배치 적용에서만 저장소 전략을 바꾼다. 대화는 `server/worker/placement-recommend.js`가 같은 기준으로 만든 추천과 위험 목록을 읽는다. [UI-db973](UI-db973-placement-conflict-selection.md)의 고정·경고·슬롯 선택과 자동 추천의 권한 차이를 유지한다.

UI-cgtk가 승계한 UI-lsr4의 파일·폴더 겹침 기준과 UI-unf5의 같은 파일에 대한 선호 전용 해석을 대체한다. [직접 반영 뒤 배포 대기와 나머지 승계 조항](UI-jkxc-2-quickfix-deploy-wait.md)은 보존한다.

## Consequences

병렬 실행으로 대기 시간을 줄이는 대신 합칠 때 수정할 수 있다. 전략을 바꿔도 기존 자리를 자동으로 옮기지 않는다. 이 결정을 되돌리려면 두 화면과 서버의 추천·검산, dotfiles의 대화용 추천 소비 절차를 함께 바꿔야 한다.
