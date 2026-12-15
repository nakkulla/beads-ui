---
id: 'UI-qrte'
title: '이슈 난이도와 실행별 설정의 수명 분리'
date: '2026-12-15'
summary: '난이도와 실행 설정을 분리하고 이슈 직접 지정과 저장소 정책을 반영한 추천값은 실행마다 확정한다.'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-15-issue-difficulty-assignment-design.md'
bead: 'UI-qrte'
---

# 이슈 난이도와 실행별 설정의 수명 분리

## Context

같은 난이도라도 저장소의 연결 설정과 사용자의 예외에 따라 실행할 모델이 달라진다. 판정할 때 추천 프리셋을 이슈에 직접 기록하면 이후 정책 변경을 반영할 수 없고 사용자가 고정한 값과도 구별하기 어렵다.

## Decision

이슈에는 난이도 판정과 수동 예외를 남긴다. server/worker/difficulty.js가 직접 지정과 저장소 정책을 함께 해석하고, 워커는 실행을 시작할 때 적용값과 출처를 확정한다. 구현과 리뷰에는 dotfiles의 issue-difficulty 계약으로 같은 실행의 추천값을 전달한다.

## Consequences

카드는 실행 전에는 예정값을, 실행 뒤에는 해당 기록을 보여 준다. 재판정과 정책 변경은 다음 실행부터 적용한다. 이 결정을 바꾸려면 설정 편집기와 카드, 워커의 재개 처리, 세션 선택기와 과거 실행 기록의 해석을 함께 바꿔야 한다.
