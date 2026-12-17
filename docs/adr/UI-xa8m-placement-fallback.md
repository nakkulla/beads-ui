---
id: 'UI-xa8m'
title: '추천을 쓸 수 없을 때의 대기열 등록'
date: '2026-12-17'
summary: '승인된 새 작업은 추천 실패에도 기본 자리에 넣고 선택 밖의 기존 작업을 이동하지 않는다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-17-queue-action-and-placement-fallback-design.md'
bead: 'UI-xa8m'
supersedes: ['UI-teg1', 'UI-c45p']
---

# 추천을 쓸 수 없을 때의 대기열 등록

## Context

추천이 늦어져도 사용자가 등록을 승인한 사실은 그대로다. 계산을 기다렸다가 화면에서 자리를 다시 검증하는 방식은 다른 작업이 진행될 때마다 전송이 중단되고, 추천 자료가 없는 저장소를 전체 적용에서 빠뜨린다.

## Decision

Worker와 모니터는 저장소와 작업으로 대상을 식별한다. 개별 미리보기와 전체 미리보기 중 하나만 열며, 사용자가 적용해야 등록한다. 단건은 그 작업만 넣고 전체 적용은 선택 순서와 묶음의 승인 범위를 보존한다.

서버가 자격과 필수 선행, 지정한 위치를 먼저 확인한다. 저장 직전에 쓸 수 있는 추천을 적용하되, 추천이 없거나 선택 밖의 이동이나 레인 증설이 필요하면 지정 레인 끝, 지정이 없으면 병렬 끝에 넣는다. 이미 등록한 작업은 기존 위치나 실행을 돌려준다. 미리보기와 달라진 경우에도 실제 자리와 기본 배치 사유를 알린다.

두 탭의 선택과 결과는 `app/utils/placement/apply.js`와 `app/views/worker/placement.js`, 추천과 기본 위치는 `server/worker/queue-registration.js`, 등록과 검산은 `queue-place.js`와 `queue-place-bundle.js`가 맡는다. UI-teg1과 UI-c45p의 명시적 적용, 최신 위치 재계산과 안내를 승계한다. [추천 전략](UI-jkxc-placement-strategy.md), [명시적 레인 변경](UI-cfsz-explicit-lane-relocation.md)과 [직접 반영 뒤 배포 대기](UI-45ce-2-quickfix-deploy-wait.md)는 유지한다.

## Consequences

추천 자료가 없는 작업도 병렬로 시작할 수 있어 두 탭은 겹침 판단의 한계와 병렬 실행 가능성을 표시한다. 이 선택을 바꾸려면 두 탭의 선택과 안내, 서버의 검산과 저장, 대화 도구의 요청 형식을 함께 바꿔야 한다.
