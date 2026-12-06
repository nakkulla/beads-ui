---
id: 'UI-sk2kj-3'
title: 'PR 충돌 해소의 원본 설정 재개와 새 세션 대체'
date: '2026-12-06'
summary: 'PR 충돌은 원본 실행 설정으로 재개하고 재개 불가 시 현재 서버 기본값으로 새 세션을 자동 시작한다.'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-05-server-session-defaults-design.md'
bead: 'UI-sk2kj'
supersedes: ['UI-gkv3x']
---

# PR 충돌 해소의 원본 설정 재개와 새 세션 대체

## Context

`ADR UI-gkv3x`가 승계한 UI-jbl1 조항은 모든 대화 기동에 현재 대화 설정의 모델·effort를 붙였고, PR 충돌 해소에는
충돌 전용 모델·effort 키(`conflict_claude_model`·`conflict_claude_effort`·`conflict_codex_model`·
`conflict_codex_effort`)가 따로 있었다. 그래서 원본 세션을 재개하는 충돌 해소가 원본과 다른 모델로 이어졌고, 외부
세션이 올린 PR은 원본을 복제해 열 수 있었으며, 원본이 없을 때는 사람이 열어야 했다. 사용자는 2026-12-05에 충돌
해소가 원본의 실행 설정을 따르고, 원본을 쓸 수 없으면 묻지 않고 새 세션을 시작하도록 정했다(스펙
`docs/superpowers/specs/2026-12-05-server-session-defaults-design.md`).

검토한 대안:

- 충돌 전용 키를 유지한다 — 새 대화 기본값과 값이 두 벌이고 재개하는 원본에 다른 모델을 덮어쓴다.
- 재개에도 현재 기본값을 붙인다(현행) — 원본이 돌던 모델·강도와 달라져 같은 세션의 문맥 비용과 동작이 바뀐다.
- 재개할 수 없으면 사람을 기다린다 — 충돌은 내용 결정이 아닌데 머지 큐가 멈춘다.

이 결정은 `ADR UI-gkv3x`를 다시 쓴다. 승계 조항 전체는 같은 변경의 `ADR UI-sk2kj`에 있고, 이 ADR은 그 가운데 대화
실행 설정 조항(UI-jbl1: 모델·effort는 모든 대화 기동에 현재 설정의 플래그로 붙인다)의 예외와 충돌 전용 키 폐지만
기록한다. 소비자는 `server/worker/scheduler.js`의 충돌 해소 기동, `server/conversation-settings.js`, 설정 창
`conversation-section.js`다.

## Decision

**PR 충돌은 원본 실행 설정으로 재개하고 재개 불가 시 현재 서버 기본값으로 새 세션을 자동 시작한다.**

- Worker가 만든 PR과 외부 세션이 만든 PR 모두 저장소·Bead·PR에 대응하는 원본 세션을 먼저 확인한다. 재개할 수 있으면
  같은 세션 ID에서 기록된 실행 도구·모델·강도·속도로 잇고 현재 기본값을 덮어쓰지 않는다. 기록되지 않은 값은 원본
  도구의 재개 동작에 맡긴다.
- 원본을 열기 전에 호스트와 소유 프로세스의 종료를 확인한다. 사용 중이거나 생존을 검증할 수 없는 원본은 재개 불가로
  본다(fail-closed). 외부 원본은 복제하지 않는다.
- 원본이 없거나 재개할 수 없거나 재개를 CLI가 거절하면 사용자 확인 없이 현재 서버의 Worker 새 대화 기본값으로 새
  세션 하나를 시작한다. 새 대화 도구가 "따름"이면 원본의 지원 도구, 없으면 그 PR에 대해 기존 Worker 배치가 정한
  도구다. 실행 기록에 새 대화를 연 이유와 실제 설정을 남긴다.
- 사람이 누른 충돌 해소와 자동 충돌 해소는 같은 재개 권한과 같은 대체 경로를 쓴다. 같은 충돌에 실행 두 개를 붙이지
  않는다 — 시작 여부가 불명확하면 실행 기록과 살아 있는 세션을 먼저 대조한다. 새 실행도 실패하면 기존 Worker 실패
  처리로 간다.
- 새 대화 기본값에는 agy 추론 강도(`ADR UI-sk2kj-2`)와 Codex 속도가 더해지고, 충돌 전용 모델·effort 키는 응답·편집·
  실행 선택에서 없앤다. 구 설정 파일은 남은 키를 읽고 다음 정상 저장에서 폐기 키만 걷으며, 오래 열린 창이 폐기 키를
  보내면 요청 전체를 거절한다.
- 규칙의 소유자: 재개 자격과 대체 실행은 `server/worker/scheduler.js`, 병합 큐의 해소 기록 연결은
  `server/worker/pr-actions.js`와 `queue-store.js`, 새 대화 값의 저장·검사는 `server/conversation-settings.js`, 편집
  화면은 `app/views/settings-dialog/conversation-section.js`다.

## Consequences

- 되돌리려면 스케줄러의 충돌 해소 재개·대체 경로와 attempt 연결, 대화 설정의 필드 집합과 폐기 키 거절, 설정 화면의
  묶음, 러너의 시작 인자(`runner/agy.js`·`runner/codex.js`)가 함께 바뀌어야 한다.
- 설정 창에서 충돌 해소 모델을 따로 고를 수 없다. 재개는 원본 값, 대체는 새 대화 기본값이다.
- 생존을 검증할 수 없는 원본은 살아 있어도 새 세션으로 대체되어 원본의 문맥을 잃는다. 한 세션 ID에 프로세스 둘을
  붙이지 않기 위한 선택이다.
- 충돌 해소 세션이 사람 확인 없이 열리므로, 실패는 기존 Worker 실패 처리와 알림으로만 드러난다.
