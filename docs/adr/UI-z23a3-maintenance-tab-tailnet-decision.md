---
id: 'UI-z23a3'
title: '유지보수 탭의 개인망 클릭 결정 경계'
date: '2026-12-06'
summary: '유지보수 탭은 개인망에서 항목과 판본을 확인한 클릭을 사용자 결정으로 받고, 결정의 기록과 고침 생성은 dotfiles가 소유한다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-05-maintenance-self-improvement-design.md'
bead: 'UI-z23a3'
---

# 유지보수 탭의 개인망 클릭 결정 경계

## Context

2026-12-05 사용자는 dotfiles 재귀개선 보고의 승인 대기 항목을 세션을 열지 않고 공유 beads-ui 화면에서 승인·거절하기를 요청했다. 그때까지 대기 항목의 결정은 사용자가 대화 세션에서 답하는 방식뿐이었다. 공유 서버는 개인망(tailnet)을 신뢰하고 변경 요청에 JSON만 받는다.

- 전제: `ADR UI-jlov` — UI는 설치된 dotfiles 명령의 결과를 소비하고 계약 키를 정의하지 않는다.

대안과 기각 사유: 기기별 본인 확인(로그인·토큰) — 개인망 밖 노출이 없는 단일 사용자 서버에 인증 상태와 저장소를 새로 두게 되어, 사용자가 개인망 신뢰를 골랐다. 대기 항목 판정을 beads-ui가 직접 기록 — 대기 원문·고침 생성·쓰기 가드의 소유자가 둘로 갈라진다.

짝 결정은 dotfiles-95y0g(대기 원문·`--decide` 명령·고침 생성)이 소유한다.

## Decision

유지보수 탭(`#/maintenance`)은 개인망에서 같은 출처 화면이 보낸 JSON 요청 중, 사용자가 항목과 판본(`revision`)을 읽고 확정한 클릭 하나를 그 항목의 사용자 결정으로 받는다. 화면 진입·보고 갱신·선택만으로는 결정을 보내지 않는다. 서버는 고정 명령 `self-improvement-sync --decide <approve|decline> --item <source#number> --revision <digest> --json`을 인자 배열로 부르고, 결정의 기록·고침 생성·충돌 판정은 dotfiles가 한다. beads-ui는 확인된 결과만 메모리에 겹쳐 표시하고 개인 계정 식별이나 세션 안 사용자 응답 표시는 만들지 않는다.

규칙의 정본: `server/routes/maintenance.js`(출처·형식 검사, 명령 인자, 결과 겹침), `app/views/maintenance/index.js`(확인 단계와 잠금 조건).

## Consequences

되돌리려면 공유 서버의 결정 경로, dotfiles의 `--decide` 기록과 쓰기 가드, 탭의 확인 단계를 함께 바꿔야 한다. 개인망에 접근할 수 있는 프로그램은 같은 클릭 권한을 갖는다는 점을 받아들인다. 개인망 밖으로 서버를 공개하거나 다중 사용자를 받으려면 이 결정을 먼저 대체해야 한다.
