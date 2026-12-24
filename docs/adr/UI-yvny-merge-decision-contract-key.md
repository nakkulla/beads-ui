---
id: 'UI-yvny'
title: '병합을 사용자가 결정하는 작업의 표시와 Worker의 보관'
date: '2026-12-25'
summary: '병합을 사용자가 결정하는 작업은 초안 PR이 아니라 이슈의 계약 키로 표시하고 Worker는 그 PR을 보관한 채 사람의 병합이나 보관 해제를 기다린다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-24-draft-pr-merge-decision-hold-design.md'
bead: 'UI-yvny'
---

# 병합을 사용자가 결정하는 작업의 표시와 Worker의 보관

## Context

2026-12-24 Cortex-4rbr의 PR nakkulla/Cortex#59는 사용자가 병합하지 않기로 하고 초안으로 둔 PR이었다. Worker는 초안 여부를 읽지 않아 병합을 시도했고, 거절된 뒤에도 같은 커밋의 재시도가 이어졌다. 그 사양은 초안 PR을 "병합을 멈추는 장치"로 썼는데, 초안은 GitHub에서 "아직 끝나지 않은 PR"을 뜻하는 표시라 "다 끝났지만 병합은 사용자가 정한다"와 구분되지 않는다.

대안은 초안 상태만 쓰는 것이었다. 두 뜻을 가르지 못하고, 병합할 때 초안을 푸는 단계가 하나 더 필요해 버렸다. GitHub 라벨은 저장소마다 만들어야 하고 이슈에서 보이지 않아 버렸다. 사람·기관 응답 대기에 쓰는 자동 보류는 PR을 올린 `resolved` 이슈에는 쓸 수 없다.

## Decision

병합을 사용자가 결정하는 작업은 이슈 metadata의 계약 키 `merge_decision`으로 표시하고, 선택 키 `merge_decision_reason`에 병합 전에 할 일을 한 줄로 적는다. 키의 정본은 dotfiles `docs/contracts/workflow-state.yaml`이고 beads-ui는 읽기만 한다(ADR UI-qjiq). 키가 없으면 아무것도 표시하지 않고, 키가 있으면 값이 무엇이든 결정이 남은 것으로 본다.

Worker는 표시가 있는 이슈의 PR을 관측을 기록하기 전에 보관하고, 자동 등록·일괄 병합·병합 직전 확인에서 `merge_decision_pending`으로 막는다. 이 보류를 넘는 것은 사람의 [머지] 하나이며 그 클릭이 곧 결정이다(ADR UI-lwxx). [보관 해제]는 "이 PR은 자동 병합에 맡긴다"는 결정으로 PR 주소와 함께 남는다. 초안 PR은 이와 별개로 GitHub의 거절로 다루어 어떤 경로도 넘지 못하고, 초안이 풀리면 스스로 돌아온다.

판정은 `server/worker/merge-gate.js`의 `mergeDecisionOf`와 `prHoldOf`, 보관과 해제 기록은 `server/worker/queue-store.js`의 `shelveForMergeDecision`·`merge_released`, 보관 시점은 `server/worker/pr-poller.js`, [보관 해제]의 주소 대조는 `server/ws/worker-handlers.js`, 메시지 계약은 `app/protocol.md`가 맡는다. 키를 쓰는 주체와 시점은 dotfiles의 사양 작성·PR 전달·병합 절차가 정한다.

## Consequences

병합을 멈추려고 초안 PR을 쓰지 않는다. 초안은 덜 끝난 PR에만 쓴다. beads-ui가 먼저 배포된 뒤에 dotfiles가 키를 쓰기 시작해야 한다. 순서가 바뀌면 세션이 초안 대신 키를 쓰는데 Worker가 아직 읽지 않아 PR이 자동 병합될 수 있다.

되돌리려면 dotfiles 계약과 사양·전달·병합 절차, beads-ui의 게이트·보관·화면을 함께 바꿔야 한다. 이전 판본의 서버는 출처를 모르는 보관을 사람의 보관으로 읽으므로 병합은 여전히 막힌다.
