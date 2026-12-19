---
id: 'UI-bl4f'
title: '서버 공용 총괄 등급표의 저장과 판정'
date: '2026-12-19'
summary: '서버 전체의 총괄 등급표를 beads-ui가 저장하고 dotfiles 선택기가 자동 판정에 적용한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-19-controller-grade-settings-design.md'
bead: 'UI-bl4f'
---

# 서버 공용 총괄 등급표의 저장과 판정

## Context

한 서버의 모든 저장소에서 총괄 배정 기준을 함께 바꿀 수 있어야 한다. dotfiles의 기본표를 고치면 다른 기기에도 배포가 필요하다. 화면에서 등급별 모델을 고정하면 작업 위험과 도구 제약에 따른 보정이 사라지고, 사용자는 실제 배정 이유를 확인하기 어렵다.

## Decision

beads-ui는 일반과 빠른 수정이 함께 쓰는 등급표와 판본을 서버에 저장한다. `server/worker/controller-assignment.js`는 설치된 선택기가 `generated/contracts/controller-grade-table.json`과 호환될 때 총괄 요청에만 편집한 표를 보낸다. dotfiles 선택기가 자동 항목에 표와 예외 규칙을 적용한다. 카드와 상세는 실행에 쓰는 판정 기록에서 그 근거를 읽는다.

## Consequences

저장소와 이슈의 고정값, 위임 구현 후보, 이미 확정한 실행은 공용 표를 바꿔도 유지된다. 표를 저장하면 이전 판본의 예정값을 숨기고 시작 전에 최신 판본을 확인한다. 이 책임 분리를 바꾸려면 서버의 저장 형식과 실행 준비, 선택기 입력, 카드와 재개 기록을 함께 맞춰야 한다.
