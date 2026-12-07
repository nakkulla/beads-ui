---
id: 'UI-9k9kg'
title: 'Claude Worker 시작 계정과 로그인 거부 인계'
date: '2026-12-08'
summary: '계정 거부로 멈춘 Worker는 원래 작업 사본을 반납한 뒤 허용된 계정의 새 세션으로 이어간다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-08-worker-launch-account-design.md'
bead: 'UI-9k9kg'
supersedes: ['UI-61u6i']
---

# Claude Worker 시작 계정과 로그인 거부 인계

## Context

공용 로그인으로 열린 Claude Worker가 작업 중 계정 변경을 만났다. 현재 작업 턴의 Claude 기록에는 `isApiErrorMessage=true`와 `apiError=stored_login_refused`가 남았고, 작업이 멈췄다. 계정 전체를 보류하면 같은 계정의 정상 작업도 영향을 받는다. 사람이 재개할 때까지 기다리면 무인 작업이 멈춘다.

## Decision

Claude Worker는 시작 계정을 기록하고 같은 세션을 재개할 때 그 계정을 쓴다. 현재 Worker 작업 턴의 구조화된 로그인 거부를 확인하면 중단과 원인을 기록하고 Discord로 알린다. 해당 시도의 작업 사본 반납을 확인한 뒤 전환 정책이 허용한 다른 계정에서 새 세션을 하나만 열고, 같은 Bead와 브랜치, 작업 사본의 진행을 확인하고 이어가도록 한다. 로그인 거부는 사용량 보류를 만들지 않는다. 원인 판독은 `server/worker/claude-hub-turn.js`, 중단·인계·재시작 복구는 `server/worker/scheduler.js`, 알림은 `server/worker/notify.js`가 맡는다.

실제 소진과 유예 경고 뒤 조기 대기, 수동 계정 인계, 결과 확인 후 창 종료와 카드 조작·공유 배포 조항은 [UI-61u6i 고정 판본](https://github.com/nakkulla/beads-ui/blob/26a69c7e3e733b354ffb98450ae652072c270ee5/docs/adr/UI-61u6i-claude-grace-worker-continuation.md#decision)을 승계한다. 기존 한도 소진·유예 인계는 선택한 계정으로 원래 세션을 재개한다. 대화 창은 기존 로그인 정책을 따르고 PR 충돌 해결 세션은 기록된 계정이 없는 경우 도구의 재개 동작에 맡긴다.

## Consequences

자동 인계를 되돌리려면 오류 판독, 시도 기록, Discord 통지, 재시작 뒤 후속 예약과 작업 사본 소유 확인을 함께 바꿔야 한다. 새 세션은 이전 대화 전체를 이어받지 않으므로 작업 사본에서 현재 변경과 검증 상태를 확인하고 나머지 작업을 이어간다. 허용 계정이 없거나 작업 사본 반납을 확인할 수 없으면 기다린다.
