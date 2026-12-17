---
id: 'UI-teg1'
title: '배치안 적용은 최신 큐로 다시 계산해 넣는다'
date: '2026-12-17'
summary: '배치안 적용은 최신 큐로 다시 계산한 자리로 넣고 보인 자리와 달라진 후보를 알린다'
status: 'accepted'
bead: 'UI-teg1'
supersedes: ['UI-c45p-2']
---

# 배치안 적용은 최신 큐로 다시 계산해 넣는다

## Context

Worker와 모니터의 `[적용]`·`[전체 적용]`·`[이 레포만 적용]`·`[선택한 레포 적용]`은 [UI-5cmo](history/UI-5cmo-monitor-repo-group-placement-preview.md)가 정하고 UI-c45p-2까지 승계된 조항에 따라 묶음마다 직전 응답 스냅샷으로 다시 계산해 보인 것과 같을 때만 보내고, 다르면 멈췄다. 저장 전략이 있으면 서버 충돌 뒤에도 재시도 없이 멈췄다. 2026-12-17 같은 저장소의 Worker 4건이 돌며 큐가 계속 바뀌자 적용이 매번 「자리가 바뀌었습니다」로 0건에서 멈췄고, 사용자는 그냥 넣도록 요구했다.

지금처럼 보인 자리를 보장하고 멈추는 대안은 Worker가 도는 동안 적용 자체를 막아 버려 졌다. Kubernetes client-go `RetryOnConflict`와 Google의 낙관적 동시성 지침도 충돌 때 최신 상태를 다시 읽어 의도를 다시 적용하고 횟수 한도 안에서 재시도한다.

## Decision

배치안 적용은 매 묶음을 최신 큐로 다시 계산한 자리로, 그 큐의 revision과 함께 보낸다. 서버 충돌이면 응답 큐로 다시 계산해 정해진 횟수 안에서 다시 보낸다. 보인 자리와 달라져 들어간 후보는 Worker 탭과 모니터가 같은 문구로 알린다. 계획이 막혔거나 후보에 자리가 없거나, 다른 화면이 저장 전략을 바꿨거나, 단건 추천이 다른 이슈를 옮겨야 하거나, 거절·오류·횟수 초과면 지금처럼 멈춘다. 전체 재배치는 이 규칙 밖이다. 규칙은 `app/utils/placement/apply.js`의 `sendPlacementBatch`·`sendPlacement`가, 문구는 `app/views/worker/placement.js`의 `placementRelocatedNotice`가 갖는다. 서버의 배치 지문 확인과 미리보기 검산은 바꾸지 않는다.

UI-c45p-2가 승계한 조항 중 이 적용 조항만 바꾼다. UI-c45p-2의 나머지 조항은 [UI-qihr-2](UI-qihr-2-quickfix-deploy-wait.md)가 잇고, 세션 인계는 [UI-qihr](UI-qihr-closed-session-worker-handoff.md)가 정한다.

## Consequences

사용자는 미리 본 자리와 다른 자리에 들어간 후보를 결과 줄로만 알게 된다. 되돌리려면 공용 `apply.js`와 Worker 탭·모니터 두 화면의 결과 줄을 함께 바꿔야 한다.
