---
id: "UI-wi8a"
title: "검증과 배포의 진행 신호와 성공 판정을 분리한다"
status: accepted
date: 2026-12-14
summary: "검증과 배포의 시간 연장은 각 작업의 기준 커밋이 정한 스크립트가 전용 통로로 알린 진전만 인정하며 성공은 종료 결과와 대상 확인으로 판정한다"
spec: "docs/superpowers/specs/2026-12-14-verify-progress-watchdog-design.md"
bead: "UI-wi8a"
---

# 검증과 배포의 진행 신호와 성공 판정을 분리한다

## Context

dotfiles 머지 후보의 테스트가 98%까지 진행됐는데도 전체 기한이 지나 최종 결과를 잃었다.
배포도 설치와 서비스 확인을 차례로 수행하므로 전체 시간만으로는 어디에서 멈췄는지 알기 어렵다.
일반 로그를 기준으로 기한을 늘리면 모아 출력하는 테스트의 진전을 놓치고 반복되는 대기 메시지는 정지를 가린다.

## Decision

각 저장소가 `repo-ops/config.toml`에서 작업별로 진행 모드를 선택한다.
머지 전에는 이전 기준 커밋의 검증기가, 배포에는 대상 커밋의 배포기가 전용 통로로 진행을 알린다.
`server/worker/repo-operation-runner-watchdog.js`가 신호의 순서와 무진전 시간을 판정한다.
`server/worker/repo-operation-coordinator.js`는 종료 기록과 작업 대상을 확인해 성공을 결정한다.
진행 신호만으로 다음 작업이나 재시도를 허가하지 않는다.

## Consequences

검증과 배포가 오래 걸려도 단계가 전진하는 동안 계속할 수 있다.
스크립트가 완료를 알릴 수 없는 단일 단계는 무진전 한도에 걸릴 수 있다.
중단 뒤 종료나 배포 반영 여부가 불분명하면 후속 실행을 보류한다.
통로의 의미를 바꾸려면 Worker, dotfiles의 두 스크립트와 세션 배포 도구를 함께 조정해야 한다.
