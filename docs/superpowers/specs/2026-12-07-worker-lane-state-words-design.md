---
scope:
  - app/views/worker/lanes.js
  - app/views/worker/tile-resolve.js
  - app/views/worker/repo-ops-timeline.js
  - server/worker/wait-judgment.js
  - server/worker/notify.js
---

# 작업 레인의 세션 상태 문구 — 사이드바 이름표와 결과 줄의 새 말에 맞춘다

Bead UI-xy9xl · 2026-12-07 · 선행 UI-sw8k4

## 목표

작업 레인이 세션 창과 대화의 상태를 부르는 말을 herdr 사이드바 이름표, 결과 줄의 새 말과 같게 한다. 같은 창을 사이드바는 `확인 필요`, 화면은 `질문 대기`나 `답 대기`로 부르는 일을 없앤다. 화면이 구분하지 않는 상태(plan 승인)는 그대로 남는다. 화면 글자만 바꾸고, 서버가 저장하거나 비교하는 값은 그대로 둔다.

기준 어휘는 dotfiles 스펙 두 개가 정한다. 사이드바 이름표는 `docs/superpowers/specs/2026-12-07-pane-state-vocabulary-design.md`(dotfiles-2tnzb), 결과 줄의 말은 `docs/superpowers/specs/2026-12-07-result-record-and-result-words-design.md`(dotfiles-tgr4y)다.

사용자 결정(2026-12-07, Cortex 대화형 세션): beads-ui 화면 문구도 "같이 정합"한다. 결과 줄의 `이 대화에서 마무리`는 `직접 마무리`로 바꾼다.

비목표:
- 결과 줄 판독과 표식 전달, 진입 안내문 사본 — UI-sw8k4
- 사이드바 이름표 자체 — dotfiles-2tnzb
- 행 버튼 이름(`[워커로 이어가기]`, `[정리 재시도]` 등)과 타임라인 요약 글(`Worker로 넘김 · …`)
- 사용자가 Bead를 미루는 `보류` 상태, 공급자 보류, 머지 보류, PR 대기 레인의 문구

## 검증된 전제

기준 커밋 `ddc51971fc316b87c1c2302243da8966492bb0d1`.

- 세션 배지의 말은 한 함수가 창 상태와 대화 상태에서 고른다. 대화가 없으면 `작업 중`·`질문 대기`·`한도 대기`·`턴 종료`, 대화가 있으면 `대화 중`·`답 대기`·`대화에서 마무리 중`이다. 대화에서는 질문·한도·답을 읽은 유휴가 모두 `답 대기`다 — app/views/worker/lanes.js:1914
- 문의 행의 상태 말은 `답 대기`·`보류`·`닫힘`이다 — app/views/worker/repo-ops-timeline.js:291
- 대기 사유 글 하나가 `답 대기 — …`로 시작한다 — server/worker/wait-judgment.js:442
- 마무리 알림의 머리말은 `🙋 대화에서 마무리`이고, 되돌리기 도움말 세 곳이 `이 대화에서 마무리`를 글자로 쓴다 — server/worker/notify.js:111, app/views/worker/tile-resolve.js:342, app/views/worker/tile-resolve.js:434, app/views/worker/tile-resolve.js:437
- `확인 필요`는 이미 화면에서 "세션이 사용자 답변이나 원인 확인을 요청하고 멈춤"을 뜻하는 말로 쓰인다. 멈춘 실행, 사람이 필요한 PR 단계, 점유 표시, 알림 머리말이 모두 사람의 확인을 기다린다는 같은 뜻이다 — app/views/worker/wait-vocabulary.js:121
- `확인 필요`가 값으로 저장되는 곳은 `failure_class: '확인 필요'` 하나이고, 서버에 이 글자를 비교하는 코드는 없다 — `git grep -n "'확인 필요'" origin/main -- server ':!*.test.js'`, app/protocol.md:534
- 화면에 `구현완료`·`plan 승인`을 세션 배지로 쓰는 곳은 없다 — `git grep -c '구현완료' origin/main -- app server`가 0건이다
- 배지 글자를 고정한 시험이 있다 — `git grep -c '질문 대기\|한도 대기\|답 대기\|대화에서 마무리' origin/main -- '*.test.js'`

## 바꿀 말

| 자리 | 조건 | 지금 | 바꾼 뒤 |
|---|---|---|---|
| 세션 배지(대화 없음) | 창이 질문·권한 창을 띄움 | `질문 대기` | `확인 필요` |
| 세션 배지(대화 없음) | 사용량 한도 | `한도 대기` | `한도` |
| 세션 배지(대화 있음) | 질문, 또는 답을 읽은 유휴 | `답 대기` | `확인 필요` |
| 세션 배지(대화 있음) | 사용량 한도 | `답 대기` | `한도` |
| 세션 배지(대화 있음) | 결과가 직접 마무리 | `대화에서 마무리 중` | `직접 마무리 중` |
| 문의 행 상태 | 답을 기다림 | `답 대기` | `확인 필요` |
| 대기 사유 글 | 대화 답을 기다림 | `답 대기 — …` | `확인 필요 — …` |
| 마무리 알림 머리말 | 직접 마무리로 끝남 | `🙋 대화에서 마무리` | `🙋 직접 마무리` |
| 되돌리기 도움말 세 곳 | 직접 마무리한 행 | `이 대화에서 마무리한 …`, `이 대화에서 마무리 중 — …` | `직접 마무리한 …`, `직접 마무리 중 — …` |

그대로 두는 말:
- `작업 중`, `대화 중`, `턴 종료` — 사이드바는 이 상태에 이름표를 붙이지 않는다. 화면은 경과 시간을 함께 보여 주므로 말이 필요하다.
- 문의 행의 `보류`·`닫힘` — 결과 줄의 `보류`와 같은 말이다.
- 이미 `확인 필요`인 곳 전부.

결정: `확인 필요`의 여러 쓰임(멈춘 실행, 사람이 필요한 PR 단계, 점유 표시, 알림)은 나누지 않는다 — 모두 "사람의 확인을 기다린다"는 한 뜻이고, 사이드바의 `확인 필요`와 같다.

결정: `failure_class: '확인 필요'`는 저장값으로 보고 바꾸지 않는다 — 저장된 기록과 `app/protocol.md`가 그 글자를 쓰고, 화면에 보이는 뜻도 위와 같다.

결정: 대화가 있는 창의 한도 상태를 `답 대기`에서 `한도`로 가른다 — 사이드바가 그 창을 `한도`로 부르고, 사람이 할 일(기다리거나 계정을 바꾼다)이 답하기와 다르다.

## 수용 기준과 검증

시험은 `npx vitest run --reporter=dot <파일>`로 돌린다.

1. 세션 배지가 표의 조건마다 바꾼 뒤의 말을 낸다. 대화가 있는 창의 한도 상태는 `한도`다 — `app/views/worker/lanes.test.js`. 지금은 옛 말을 내 실패한다.
2. 문의 행 상태, 대기 사유 글, 마무리 알림 머리말, 되돌리기 도움말이 새 말이다 — `app/views/worker/repo-ops-timeline.test.js`, `server/worker/wait-judgment.test.js`, `server/worker/notify.test.js`, `app/views/worker/tile-resolve.test.js`. 지금은 옛 말이라 실패한다.
3. `app/`과 `server/`의 화면·알림 글에 `질문 대기`·`한도 대기`·`답 대기`·`대화에서 마무리`가 남지 않는다 — `git grep -n '질문 대기\|한도 대기\|답 대기\|대화에서 마무리' -- app server ':!*.test.js'`가 결과 줄 옛 말머리(`interactive-progress.js`)와 옛 형식 진입 안내문 사본(`direction-inquiry.js`, `session-resume.js`), 주석만 낸다.
4. 저장값과 판독은 그대로다. `turn_state`, `conversation.result.kind`, `failure_class`, 결과 줄 판독 사례가 바뀌지 않는다 — 기존 `scheduler.test.js`·`interactive-progress.test.js`·`queue-store.test.js`가 그대로 통과한다(보존 확인).
5. 글자를 고정한 다른 시험(`card-parity.test.js`, `running-grid.test.js` 등)을 새 말로 고쳐 전체 시험이 통과한다 — `npx vitest run --reporter=dot`.

## 경계·후속

- 관찰: plan 승인을 기다리는 창은 사이드바가 `plan 승인`, 화면이 `확인 필요`로 부른다 — 서버가 질문과 plan 승인을 한 값(`question`)으로 받아 화면이 가를 수 없다. 값을 나누는 일은 이 작업의 범위가 아니다.

- 관찰: 사이드바의 `구현완료`·`인계`·`완료`·`PR 대기` 이름표에 대응하는 세션 배지는 화면에 없다 — 화면은 그 상태를 행의 레인과 단계로 보여 준다. 새 배지를 만들지 않는다.
- 관찰: `[워커로 이어가기]` 버튼과 `Worker로 넘김` 타임라인 글은 결과 줄의 `인계`와 같은 일을 가리킨다 — 버튼은 동작 이름이고 타임라인 글은 저장된 요약이라 이번에 바꾸지 않는다.

## 결정 (ADR 후보)

- 전제: dotfiles ADR dotfiles-9036c — 결과 종류와 표시 이름을 나눈다. 화면의 `직접 마무리`는 결과 종류 takeover의 기본 표시 이름을 따른 고정 글자이고, 계정 설정을 읽지 않는다.
- 없음 — 화면 글자 대응표는 이 스펙과 코드의 한 함수에서 읽히고, 되돌리기는 글자 되돌리기로 끝난다.
