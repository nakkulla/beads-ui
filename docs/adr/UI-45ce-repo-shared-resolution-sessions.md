---
id: 'UI-45ce'
title: '저장소별 검증·배포 대화와 개설별 실행 권한'
date: '2026-12-17'
summary: '검증·배포 해소 대화는 저장소와 종류별로 공유하고 각 개설의 결과와 실행 권한은 해당 실패 한 건에만 적용한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-17-repo-shared-resolution-sessions-design.md'
bead: 'UI-45ce'
supersedes: ['UI-qihr-2']
---

# 저장소별 검증·배포 대화와 개설별 실행 권한

## Context

같은 배포에 포함된 세 이슈가 함께 실패하면 이슈마다 창을 열어 같은 로그를 반복해서 조사하게 된다. 반대로 한 대화의 답을 관련 이슈 전부에 적용하면 사용자가 선택하지 않은 작업도 실행될 수 있다.

## Decision

실제 저장소마다 검증과 배포의 진단 대화를 한 개씩 둔다. 같은 실행의 통지는 모으고 새로운 실패는 대화의 대기 목록에 추가한다. 현재 질문의 대상은 개설할 때 고정한 실패 한 건이다. 대상을 바꾸려면 이전 프로세스의 종료를 확인한 뒤 같은 세션을 새 개설 표식과 대상 행으로 재개한다. 이전 답이나 배치 근거는 새 개설의 권한이 될 수 없다.

`server/worker/resolve-session.js`와 `queue-store.js`가 개설과 복구를, `result-record.js`와 `queue-place.js`가 결과와 수정 이슈 배치의 대조를 맡는다. 관련 이슈에는 확인한 Discord 스레드의 이력을 남긴다. 재실행과 정리에는 각 작업의 자격과 대상 포함 근거가 필요하다.

UI-qihr-2가 승계한 검증·배포 실패의 행별 기동, 원본 선택과 정산 단위만 바꾼다. [직접 반영 뒤 배포 대기와 나머지 승계 조항](UI-45ce-2-quickfix-deploy-wait.md), [닫힌 세션 인계](UI-qihr-closed-session-worker-handoff.md), PR별 충돌 해소와 무인 검증 수리는 유지한다.

## Consequences

여러 이슈에서 같은 스레드를 열어 진단을 이어 갈 수 있다. 대상을 바꿀 때 실행 창을 다시 여는 비용이 든다. 이 결정을 되돌리려면 대화 예약과 복구, 결과 판독, 배치 근거 검증, 이슈별 연결 이력을 함께 바꿔야 한다.
