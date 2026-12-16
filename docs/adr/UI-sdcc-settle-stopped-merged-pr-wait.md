---
id: 'UI-sdcc'
title: '정리가 멈춘 머지된 PR 대기 행을 사람이 완료로 내리기'
date: '2026-12-17'
summary: '정리가 멈춘 머지된 PR 대기 행은 서버가 머지·base 포함을 다시 확인한 뒤 사람의 확인으로 완료로 내릴 수 있고, 이 조작은 검증·배포 성공 증거를 만들지 않는다'
status: 'accepted'
bead: 'UI-sdcc'
---

# 정리가 멈춘 머지된 PR 대기 행을 사람이 완료로 내리기

## Context

PR #511(UI-ww0z)·#509(UI-qrte)를 세션이 직접 머지·배포한 뒤 두 PR 대기 행이 "머지 후 정리"에서 내려가지 않았다. `cleanup_failed` 사유가 단계마다 바뀌며 [정리 재시도]가 거절되거나 다시 멈췄고, [검증 없이 정리]·[배포 없이 정리]는 멈춘 저장소 작업이 없어 나오지 않았으며, 행을 내리는 조작은 머지를 되돌리는 [폐기]뿐이었다. 결국 서버를 멈추고 `queue.json`을 손으로 고쳤다.

대안은 두 가지였다. 남은 정리 단계를 건너뛰며 계속 실행하는 방식은 멈춘 원인이 단계마다 달라 건너뛰기 조건을 계속 늘려야 한다. 행의 `merge_sha`만 믿고 내리는 방식은 미머지 작업이 완료로 보일 수 있다. 성공으로 기록하는 방식은 ADR UI-jwac의 "생략은 성공 증거가 아니다"와 어긋난다.

## Decision

정리가 멈춘(`cleanup_failed`) 머지된(`merge_sha`) PR 대기 행에 한해, 사람이 확인 창을 거쳐 [완료로 내리기](`worker-pr-wait-settle`)를 누르면 그 행의 Worker 기록만 끝내고 `done`으로 옮긴다. 서버는 요청 시점에 GitHub PR이 같은 머지 커밋으로 MERGED이고 그 커밋이 원격 base 끝의 조상인지 다시 확인하며, 그 Bead에 진행 중인 시도·저장소 작업·폐기·대화 창이 있으면 거절한다. 이 조작은 `shared_result`나 공유 스펙 인수 같은 검증·배포 성공 증거를 만들지 않고, Bead가 열려 있으면 닫고 타임라인에 `user_action` 한 줄만 남기며, 워크트리와 브랜치는 건드리지 않는다.

규칙의 정본: 거절 판정은 `server/worker/queue-store.js`의 `settleMergedRefusal`, 기록 정리는 같은 파일의 `settleMergedPrWait`, 머지·base 재확인과 Bead 닫기는 `server/worker/pr-actions.js`의 `settleMerged`, 버튼 재료는 `app/views/worker/pr-wait-row.js`의 `prWaitRowsOf`, 메시지 계약은 `app/protocol.md`.

## Consequences

되돌리려면 WS 메시지 종류(`app/protocol.js`·`protocol.md`), 서버 처리(`worker-handlers.js`·`connection.js`·`attach.js`), 저장소 연산과 머지 재확인, 두 탭의 버튼 배선과 조작 표면 스펙 슬롯 표를 함께 거둬야 한다.

이 조작으로 내린 행은 검증·배포가 성공했다는 증거가 없으므로, 공유 스펙의 인수나 배포 완료 판정에 이 행의 완료를 근거로 쓸 수 없다. 남은 워크트리와 브랜치는 사람이 따로 정리한다.
