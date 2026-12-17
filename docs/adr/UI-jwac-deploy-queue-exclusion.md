---
id: 'UI-jwac'
title: '실행 전 보류된 배포의 생략과 직접 반영 정리 권한'
status: accepted
date: 2026-12-15
summary: '실행 전 보류된 단일 배포의 명시적 생략은 해당 직접 반영 시도의 정리만 허용하며 배포 성공 증거로 쓰지 않는다'
spec: 'docs/superpowers/specs/2026-12-15-deploy-queue-exclusion-design.md'
bead: 'UI-jwac'
---

# 실행 전 보류된 배포의 생략과 직접 반영 정리 권한

## Context

배포 작업 폴더가 대상 커밋을 이미 포함하더라도 스크립트 종료를 확인할 수 없으면 실행 전에 보류한다. 이때 앞선 한 건이 뒤의 배포를 막는다. 일반 취소나 실패 확정만으로는 직접 반영을 마친 이슈를 닫을 권한이 생기지 않는다.

## Decision

`server/worker/deploy-exclusion.js`가 실행 전 보류와 대상 하나를 확인하고 사용자가 확인한 요청을 다시 검사한다. `server/worker/queue-store.js`는 취소와 해당 직접 반영 시도의 정리 근거를 함께 저장한다. `server/worker/quickfix-landing.js`만 일치하는 대기에서 이 근거로 후속 작업과 정리를 잇는다. [UI-45ce-2](UI-45ce-2-quickfix-deploy-wait.md)의 성공 후 재개와 [UI-wi8a](UI-wi8a-repo-operation-progress.md)의 성공 판정은 유지한다.

## Consequences

이슈가 닫힌 뒤에도 운영자가 어떤 배포를 생략했는지 확인할 수 있다. 설치 여부와 현재 서비스 버전에는 별도의 증거가 필요하다. 이 결정을 되돌릴 때는 두 탭의 확인 절차, 저장된 취소 기록, 실행 조정기, 직접 반영 정리와 재시작 처리를 함께 검토해야 한다.
