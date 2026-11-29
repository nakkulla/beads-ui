---
scope:
  - generated/contracts/
  - server/worker/quick-fix-handoff.js
  - server/worker/direction-inquiry.js
  - server/workflow-enrich.js
  - app/views/worker/lanes.js
---

# quick_fix ADR 절 자동 승인: 계약 사본·진입 블록 재고정과 카드 표시

Bead: `UI-wzmef` · 날짜: 2026-11-29 · 형제: dotfiles 계약 스펙 `docs/superpowers/specs/2026-11-29-adr-section-auto-approval-design.md` (dotfiles 저장소, `dotfiles-vdzdz`)

## 1. 목표

dotfiles `dotfiles-vdzdz`는 quick_fix ADR 절 승인을 사람에게 따로 묻지 않고 `adr_approval=auto@<절 다이제스트>`로 기록하게 바꾼다. beads-ui는 그 값을 유효한 승인으로 읽고, 사람 승인과 구분해 카드에 보여 주며, Worker 세션 대화에 넣는 진입 블록을 새 바이트로 옮긴다.

사용자 요구(2026-11-29): 자동 승인한 것은 이슈에 표시하거나 알 수 있게 한다. 알림은 dotfiles 쪽 기록 도우미가 보내고, 이 Bead는 이슈 표시를 맡는다.

- 결정: 화면 배치의 서버 승인 쓰기는 바꾸지 않는다 — 사람이 화면에서 배치한 행동의 기록(`user@`)이고, 유효한 키를 다시 쓰지 않는 규칙이 `auto@`에도 그대로 적용된다.
- 결정: 승인 없는 quick_fix의 디스패치를 막는 단계는 더하지 않는다 — 무인 세션이 구현 진입 전에 스스로 자동 승인하고, 착지는 dotfiles 꼬리 검사가 막는다.

## 2. 검증된 전제

인용은 beads-ui `f373340046e90a44249dafb3386ef0d2f6df6217` 기준이다.

- 승인 값의 형식은 고정한 계약 사본의 `format_regex`로 판정하고 다이제스트는 마지막 `@` 뒤를 읽는다. 사본의 정규식은 `^user@[0-9a-f]{12}$`다 — `server/worker/quick-fix-handoff.js:783-789`, `generated/contracts/quick-fix-handoff.json:125`
- 사본은 dotfiles 커밋 `02913b517c58dd9747f565be785dcf50bfebb992`의 바이트로 고정돼 있다 — `generated/contracts/quick-fix-handoff.provenance.json`
- 카드 칩은 판정 상태 셋을 `ADR 승인됨`·`ADR 승인 필요`·`ADR 승인 낡음`으로 그린다 — `app/views/worker/lanes.js:1236-1244`
- 디스패치 안내문은 승인이 `approved`가 아닐 때만 `누락:` 블록을 붙인다 — `server/worker/scheduler.js:805-808`
- 화면 배치의 승인 쓰기는 판정이 `approved`가 아닐 때만 쓴다 — `server/worker/placement-adr-approval.js:193-233`
- 진입 블록 사본은 ADR 절 승인을 묻고 쓰는 문장을 싣고, 그 바이트는 시험이 다이제스트와 바이트 수로 고정한다 — `server/worker/direction-inquiry.js:151-163`, `server/worker/direction-inquiry.test.js:20-30`

## 3. 설계

- 계약 사본 재고정: `generated/contracts/quick-fix-handoff.json`과 provenance를 `dotfiles-vdzdz`가 착지한 dotfiles 커밋의 바이트로 옮긴다. 새 정규식이 두 접두를 받으므로 `auto@` 값은 현재 절 다이제스트와 같으면 `approved`, 다르면 `stale`로 읽힌다. 판정 코드의 분기는 늘지 않는다.
- 승인 출처: 승인 판정 결과에 값의 접두(`user`·`auto`)를 싣는다. 형식이 맞지 않는 값은 지금처럼 `missing`이다.
- 카드 표시: 상태가 `approved`이고 출처가 `auto`이면 칩을 `ADR 자동 승인`으로 그린다(예: 기존 승인 칩과 같은 색, 다른 문구). `stale`과 `missing`의 문구는 그대로다. 절 전문 팝업은 그대로다.
- 진입 블록 재고정: `CONVERSATION_ENTRY_BLOCK`을 dotfiles의 새 블록 바이트로 옮기고 시험의 다이제스트·바이트 수·출처 커밋을 함께 옮긴다. 블록에서 ADR 절 승인 예외, 일시정지 대화의 승인 답 턴 조항, 승인 답 턴 순서, 금지 목록의 ADR 예외가 빠진다.
- 대화 결과 줄 처리와 알림은 바꾸지 않는다. ADR 승인은 결과 줄에 실리지 않는다.

## 4. 오류 처리

- 이 Bead가 착지하기 전에는 `auto@` 값이 `missing`으로 읽혀 칩이 "ADR 승인 필요"로 보이고 안내문에 `누락:` 블록이 붙는다. dotfiles 스펙이 그 구간의 동작을 받아들였다.
- 사본의 정규식이 쓸 수 없는 값이면 지금처럼 ADR 판정을 내지 않는다.

## 5. 수락 기준

1. 현재 절 다이제스트와 같은 `auto@` 값을 가진 quick_fix는 판정이 `approved`·출처 `auto`이고, 카드 칩이 `ADR 자동 승인`이며, 디스패치 안내문에 `누락:` 블록이 없다.
2. 같은 조건의 `user@` 값은 지금처럼 `ADR 승인됨`이다. 다이제스트가 다른 `auto@`는 `ADR 승인 낡음`이다.
3. 유효한 `auto@`가 있는 Bead를 사람이 화면에서 배치해도 서버는 키를 다시 쓰지 않는다.
4. 진입 블록 사본의 다이제스트와 바이트 수가 dotfiles의 새 블록과 맞고, 블록에 `adr_approval`이 없다.

## 6. 시험

Test scope — 승인 판정, 카드 칩, 화면 배치 쓰기, 진입 블록 고정.

- `server/worker/quick-fix-handoff.test.js`: 수락 기준 1–2의 판정과 출처.
- `app/views/worker/lanes.test.js`: 수락 기준 1–2의 칩 문구.
- `server/worker/queue-place.test.js`: 수락 기준 3.
- `server/worker/direction-inquiry.test.js`, `server/worker/external-wait/session-resume.test.js`: 수락 기준 4.
- baseline_red: `auto@` 값의 `approved` 판정 시험은 옛 사본에서 실패한다.
- 이어서 `npm run tsc`, `npm run lint`, `npm test`

## 7. 경계·후속

후속 Bead 없음. 이 Bead의 선행은 `dotfiles-vdzdz`다.

## 8. 결정 (ADR 후보)

- 전제: ADR dotfiles/dotfiles-5dbrd — quick_fix ADR 절 승인 키의 형식과 화면 배치 예외를 따른다. dotfiles-vdzdz가 이 ADR을 교체하며 `auto@` 값을 더한다.
- 전제: ADR dotfiles/dotfiles-hkztn — Worker 세션 대화 진입 블록의 바이트 정본을 따른다. dotfiles-vdzdz가 이 ADR을 교체하며 절 승인 조항을 걷는다.
- 자동 승인 칩 문구 `ADR 자동 승인`과 판정 결과의 출처 필드 — 표시 형식(기본 제외 목록) → ADR 아님
