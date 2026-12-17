---
id: 'UI-p683'
title: '병합 전에 바뀐 공유 스펙을 워커가 다시 검토한다'
date: '2026-12-17'
summary: '워커는 공유 원본 변경을 자체 리뷰로 넘기고 최신판 검증 후 기존 완료 의도를 이어간다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-17-worker-limit-and-shared-spec-resume-design.md'
bead: 'UI-p683'
---

# 병합 전에 바뀐 공유 스펙을 워커가 다시 검토한다

## Context

공유 스펙이 바뀌면 대기열은 해당 PR의 차례를 다음 PR에 넘긴다. 기존 세션이 끝난 뒤에 원본이 바뀌면 검토 기록을 갱신할 주체가 없어, 외부에서 결과를 기다리는 동안 완료 요청이 계속 남는다.

## Decision

일반 병합 경로에서 `server/worker/merge-gate.js`가 원본 변경을 확인하면 `server/worker/merge-queue.js`가 다음 PR에 차례를 넘긴다. 이때 워커가 기존 스펙 자체 리뷰를 시작한다. `server/worker/scheduler.js`가 검토를 이어가고 `server/worker/completion-intent.js`가 결과를 원래 완료 요청에 연결한다. 최신판에 필요한 검증을 마치면 대기열에서 병합 자격을 다시 확인한다.

## Consequences

스펙 자체 리뷰는 같은 커밋의 구현 리뷰 기회를 소모하지 않는다. 취소한 요청은 되살리지 않으며, 사람이 직접 누른 [머지]의 권한과 일반 병합 조건은 ADR UI-ttvg를 따른다. 검토 시작 책임을 옮기려면 세션 재개, 완료 요청 복원, 병합 대기열의 재판정을 함께 바꿔야 한다.
