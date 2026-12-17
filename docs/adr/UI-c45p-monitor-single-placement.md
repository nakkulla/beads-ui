---
id: 'UI-c45p'
title: '모니터 후보 한 건의 추천 배치와 적용 범위'
date: '2026-12-15'
summary: '모니터에서도 저장소별 후보 한 건을 미리 보고 명시적으로 적용하며 다른 이슈를 옮기는 묶음은 개별 적용에서 제외한다'
status: 'accepted'
bead: 'UI-c45p'
supersedes: ['UI-jkxc-2']
---

# 모니터 후보 한 건의 추천 배치와 적용 범위

## Context

모니터에서 한 건의 자리를 확인하려면 해당 저장소의 Worker 탭으로 옮겨 가야 했다. 저장소가 다르면 같은 이슈 ID가 있을 수 있고, 추천대로 묶음을 보내면 사용자가 고르지 않은 작업까지 이동하거나 특정 레인에 묶일 수 있다.

## Decision

두 탭은 `app/views/worker/placement.js`의 추천과 근거 표시를 공유한다. 모니터의 `app/views/monitor/placement-panel.js`는 저장소 경로와 이슈 ID로 한 후보를 선택한다. 개별 미리보기와 전체 배치안 중 하나만 열고, `[적용]`을 눌렀을 때만 `app/utils/placement/apply.js`가 선택한 한 건을 보낸다. 재계산이나 충돌 재시도에서도 다른 작업을 옮기거나 묶어야 하면 전송을 멈추고 사유를 표시한다.

UI-jkxc-2가 승계한 [UI-5cmo](history/UI-5cmo-monitor-repo-group-placement-preview.md)의 카드별 추천을 Worker에만 두던 조항을 교체한다. [저장소별 추천 기준](UI-jkxc-placement-strategy.md)과 전체 배치안은 유지한다. [배포 대기와 나머지 승계 조항](UI-qihr-2-quickfix-deploy-wait.md)도 유지한다.

## Consequences

모니터에서는 선택한 한 건이 다른 작업의 자리까지 바꾸지 않는다. 묶음 전송을 허용하려면 권한 범위와 함께 두 탭의 카드 표시, 전송 검사, 카드 동일성 사양과 테스트를 바꿔야 한다.
