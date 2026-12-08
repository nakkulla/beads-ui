---
scope:
  - server/worker/resolve-session.js
  - server/worker/completion-intent.js
  - server/worker/scheduler.js
  - server/worker/queue-store.js
  - server/worker/interactive-progress.js
  - server/worker/pr-actions.js
  - server/worker/merge-queue.js
  - server/worker/attach.js
---

# 검증 보류 대화의 간헐 실패 자동 진행 줄을 받아 같은 커밋을 한 번 재검증한다 (UI-4kte)

## 1. 목표

머지 전 검증이 PR과 무관한 간헐 실패로 보류됐을 때, 보류 대화가 내는 `자동 진행` 줄을 Worker가 검사해 받고 같은
커밋을 머지 큐에 한 번 다시 올린다. 규칙의 정본은 dotfiles 형제 스펙
`docs/superpowers/specs/2026-12-08-pre-merge-verify-flaky-reverify-design.md`(dotfiles-b15v)이고, 이 스펙은 Worker가
하는 세 가지를 정한다.

- 보류 대화를 열 때 조건이 서면 진입 `상황`에 재검증 표지와 대조 기록을 싣는다.
- 그 대화의 `자동 진행` 줄을 검사해 받고, 같은 head를 한 번 다시 검증한다.
- 그 재검증 뒤 같은 head가 다시 보류되면 알림과 대화를 한 번 더 연다.

비목표:

- 간헐 실패 판정 기준과 수정 Bead 절차 — dotfiles-b15v
- 간헐 실패의 원인 수정 — UI-sf9g
- 무인 수리(`verify_repair`), `pre_merge_wait`, 수동 `[머지]`의 동작
- 카드·모니터 화면의 새 요소 (기존 이력 줄과 알림만 쓴다)
- 다른 저장소 PR 전달 행

## 2. 검증된 전제

beads-ui `f85418de3a2b2c198c1ec4f92a98456022ce673a` 기준.

- `자동 진행` 판정은 검증 보류 대화를 거절하고, 받을 수 있는 대상 종류에 검증 보류가 없다 —
  server/worker/scheduler.js:14380-14382, server/worker/resolve-session.js:449-453
- 검증 보류 대화에는 `opened_failure`가 기록되지 않는다 — server/worker/resolve-session.js:564-571, :2016-2031
- 보류 대화는 열 때 보류된 PR과 head를 `verify_hold`로 기록한다 — server/worker/resolve-session.js:807-823
- 기존 대기 표지의 판정은 자동 머지 켜짐, 보류 단계, 원인 `verify_failure`, head 불변, 대기 미사용, 같은 저장소의
  재시도까지 실패한 `script_failed`를 본다 — server/worker/completion-intent.js:533-543, :557-587
- 진입 `상황`의 표지 줄은 한 배열에서 이어 붙인다 — server/worker/resolve-session.js:1082-1090
- 검증 보류의 인계는 머지 큐 재등록 하나다 — server/worker/scheduler.js:1742-1750, :14645-14652
- 재등록된 검증은 수동 권한 기록(`source: 'manual'`, 요청 head, 누른 시각)을 읽어 새 실행으로 돈다 —
  server/worker/pr-actions.js:1806-1831
- 새 실행에는 같은 후보 재시도가 다시 적용된다 — server/worker/repo-operation-coordinator.js:1164-1180
- 같은 head가 다시 보류되면 알림·댓글·대화 없이 돌아가고, 무인 수리도 다시 뜨지 않는다 —
  server/worker/completion-intent.js:3101, :3135, :3296-3299
- 대기에서 보류로 돌아온 경우의 "한 번 더"는 보류 기록 쓰기와 알림 함수가 맡는다 — server/worker/queue-store.js:16722-16742,
  server/worker/completion-intent.js:3131-3134, :3185-3218
- `자동 진행` 한도 기록은 실패 지문을 키로 하고, 줄 수용과 한도 쓰기는 한 번의 저장으로 한다 —
  server/worker/queue-store.js:735-740, :9771-9803
- 줄 처리, 거절 이력, 알림 — server/worker/scheduler.js:19619-19717, :14665-14675
- 줄 정규식은 `되돌리기:` 앞 글을 자유 글로 읽는다 — server/worker/interactive-progress.js:47-53
- 검증 작업 기록의 필드(종류, 대상 Bead, head, 상태, 실패 코드, 재시도 결과, 로그 경로) —
  server/worker/queue-store.js:1052-1130
- 실패한 작업 기록은 보관소로 옮겨지지 않는다. 30일이 지난 성공 기록 가운데 보존 조건(최신 기록, 다른 행이 참조하는
  기록, 복구 중인 기록 등)에 들지 않는 것만 옮겨진다. 로그 파일은 지워지지 않는다 —
  server/worker/repo-operation-archive.js:36-43, :100-117, `grep -rn 'repo-operation-logs' server`에 삭제 코드 없음
- 같은 head의 수동 권한 기록은 영수증 결함을 면제하고, 자동 머지가 꺼져도 수동 항목은 처리된다 —
  server/worker/pr-actions.js:1185-1197, :1245-1259, server/worker/merge-queue.js:1853-1857
- 인계 출구는 Bead ID만 넘기고, 재등록은 그때 새로 조회한 head로 쓴다 — server/worker/attach.js:1561-1565, :4383-4398
- 게이트는 최신 base에서 검증 선언을 다시 읽고, 선언이 없거나 꺼져 있으면 검증을 돌리지 않고 돌아간다 —
  server/worker/pr-actions.js:1623-1625, :1655-1666
- 같은 head의 재보류는 새 실패의 `operation_id`로 보류 기록을 덮어쓴다 — server/worker/completion-intent.js:3103-3116,
  server/worker/queue-store.js:16714-16719
- 다른 rig의 Bead도 읽을 수 있다 — server/worker/scheduler.js:14931-14953
- 진입 블록의 사본과 다이제스트 고정 — server/worker/direction-inquiry.js:166-182,
  server/worker/direction-inquiry.test.js:479-484
- `generated/contracts/`에는 이 스펙이 다루는 키가 없다 —
  `grep -rl -e automatic_proceed -e failure_classes -e needs_human_reentry -e pre_merge_hold generated/contracts` 결과 없음
- 근거 사고의 과거 기록 세 건은 모두 `queue.json`의 `repo_operations`에 남아 있다. 두 건은 다른 Bead의 `script_failed`
  실패, 한 건은 재시도로 통과한 실행이다 — `~/.local/state/bdui/beads-ui-c81f88687c6d/queue.json` 대조(2026-12-08)

## 3. 설계

함수와 필드 이름은 예시다. 동작과 형제 스펙이 고정한 문자열만 구속한다.

### 3.1 재검증 표지와 대조 기록

보류 대화의 실패 문맥을 만들 때 아래가 모두 서면 표지를 싣는다.

- 자동 머지가 켜져 있다.
- 행이 보류 단계이고 원인이 `verify_failure`다.
- 보류된 head가 지금 head와 같다.
- 보류를 만든 검증 기록이 같은 저장소의, 재시도까지 실패한 `script_failed`다.
- 이 (PR, head)의 자동 재검증을 아직 쓰지 않았다(3.3).
- 대조 기록이 하나 이상 있다.

앞의 넷은 기존 대기 표지의 판정과 같은 조건이라 한 곳에서 판정해 함께 쓴다. 기존 대기 표지의 "대기 미사용" 조건은
이 표지에 적용하지 않는다.

대조 기록은 `queue.repo_operations`에서 고른다.

- 종류가 `verify`이고 같은 저장소다.
- 대상 Bead에 이 Bead가 없고, 검증한 head에 보류된 head가 없다.
- `script_failed`로 끝났거나, 첫 실패가 `script_failed`이고 재시도로 통과했다.
- 로그 파일이 있다.

- 결정: 끝난 시각이 최근인 것부터 10건까지 싣는다 (대안: 전부; 이유: 진입 `상황`이 길어지고, 세션은 그 가운데 하나만
  인용하면 된다).
- 결정: 보관소 파일은 읽지 않는다 (대안: 30일 지난 통과 기록의 첫 실패까지 찾음; 이유: 실패로 끝난 기록은 보관소로
  가지 않아 큐에 남고, 보관소를 읽으면 대화를 여는 경로에 파일 읽기가 하나 더 생긴다).

`상황`에는 형제 스펙의 문자열 그대로 싣는다: 표지 `재검증 가능: same_head_reverify`, 기록마다
`대조 기록: <operation id> <로그 경로>`. 대화 기록에는 열 때의 PR, 보류된 head, 보류를 만든 검증 기록의 operation id와 검증 선언(스크립트 경로와 내용
식별값), 실은 대조 기록 operation id 목록을 남긴다. 수용 검사와 재검증 실행은 이 기록만 본다.

### 3.2 줄 수용

검증 보류 대화의 `자동 진행` 줄은 아래가 모두 설 때만 받는다.

1. 대화가 3.1의 기록을 갖고 열렸다. 없으면 지금처럼 `verify_hold` 사유로 거절한다.
2. 줄의 고른 것이 형제 스펙의 형식이다:
   `실패 단계 재실행 — 간헐 실패 · 대조 기록 <operation id> · 수정 Bead <ID|없음>`
3. 행이 여전히 보류 단계이고 PR, 보류된 head, 보류의 operation id가 열 때 기록과 같다. 같은 head에서 보류가 다른
   실패로 바뀌었으면 받지 않는다.
4. 인용한 operation id가 열 때 실은 목록에 있다.
5. 수정 Bead가 `없음`이 아니면 그 Bead가 읽힌다(다른 rig 포함). 상태는 가리지 않는다.
6. 이 (PR, head)의 자동 재검증을 쓰지 않았다.

- 받는 저장은 대화의 인계 예약과 3.3의 한도 기록을 한 번에 쓴다. 기존 `자동 진행`의 예약과 같은 방식이다.
- 거절은 기존 길을 쓴다: 이력 줄 `자동 진행 거절 · <사유>`와 확인 알림. 그 턴은 사용자 답을 기다리는 턴이 된다.
- 결정: 수정 Bead의 대기열 배치 여부는 검사하지 않는다 (대안: 대기 중이거나 실행 중이어야 받음; 이유: 형제 스펙이
  생성·배치 실패에도 재검증을 진행하게 정했다).

### 3.3 한도

- 결정: 한도는 (PR, 보류된 head)당 한 번이고 그 행의 완료 의도에 기록한다 (대안: 기존 지문 키 기록에 합침; 이유:
  간헐 실패는 실행마다 로그가 달라 지문이 같지 않고, 보류 대화의 다른 한 번 기록들이 이미 완료 의도에 있다).
- 기록은 PR, head, 쓴 시각, 줄 전문을 담는다. 새 head는 새 정체다. 옛 `queue.json`에 이 기록이 없으면 빈 목록으로
  읽는다.

### 3.4 재검증 실행

- 받은 줄은 인계 자리에서 재등록을 한 번 실행한다. 대화의 인계 출처는 기존 값 `auto_proceed`다.
- 결정: 자동 재검증의 머지 큐 권한은 새 출처 값(예: `auto_reverify`)으로 쓰고, 열 때 기록한 PR·head·검증 선언을 함께
  싣는다 (대안: 수동 재등록과 같은 `manual` 모양; 이유: `manual`은 영수증 결함 면제와 자동 머지 꺼짐 무시까지 준다.
  자동 재검증의 권한은 검증 한 번 재실행뿐이다 — 형제 스펙 §4.6).
  - 검증 재실행 판정(지금의 수동 재검증 판정)은 이 출처도 한 번의 재실행 요청으로 읽는다.
  - 영수증 결함 면제 판정은 이 출처를 사람 권한으로 보지 않는다.
  - 자동 머지가 꺼져 있으면 이 출처의 항목은 처리하지 않고 보류로 돌아간다.
- 결정: 재등록은 출구 안에서 조회한 PR·head가 열 때 기록과 같을 때만 쓴다 (대안: 출구 직전에 한 번 확인; 이유: 출구가
  조회를 다시 해 그 사이 바뀐 head로 등록할 수 있다). 다르면 쓰지 않고 인계를 거절로 끝낸다. 새 head는 기존 재게이트가
  맡는다.
- 결정: 게이트는 이 출처의 항목에서 최신 base의 검증 선언이 열 때 기록과 같을 때만 검증을 돌리고, 그 검증의 성공 기록이
  있을 때만 머지로 간다 (대안: 사람 클릭처럼 최신 선언으로 진행; 이유: 선언이 바뀌거나 사라지면 지금 게이트는 검증 없이
  돌아갈 수 있다). 선언이 다르거나 없거나 검증이 돌지 않으면 항목을 지우고 보류로 돌아간다(이력 줄
  `자동 재검증 취소 · <사유>`).
- 이력 줄 `대화 결과 · <줄>`과 알림 `↪ 자동 진행`은 기존 것을 쓴다.
- 재시작으로 출구 실행 여부를 알 수 없으면 기존 한 번 규칙대로 다시 실행하지 않는다.

### 3.5 재보류 뒤의 한 번

- 결정: 한도 기록과 자동 재검증의 결과를 따로 둔다. 결과는 재등록이 쓰인 뒤 그 항목이 끝난 방식(검증 실패로 재보류,
  3.4의 대조로 취소, 통과해 머지)이다 (대안: 한도 기록만 보고 판정; 이유: 한도가 쓰였어도 재등록이 거절되었거나 실행
  여부가 미상이면 그 뒤 사람의 `[머지]`가 낸 재보류를 자동 재검증의 실패로 잘못 셀 수 있다).
- 자동 재검증 항목이 재보류나 취소로 끝나면 알림, 댓글, 이력 줄, 대화 기동을 한 번 더 낸다. 대기에서 보류로 돌아온
  경우와 같은 함수 길을 쓰되 횟수는 따로 센다. 한도만 쓰이고 재등록이 없었던 경우와 사람의 `[머지]`가 돌린 검증의
  재보류는 지금처럼 조용하다.
- 앞선 대화 창이 살아 있으면 기존 규칙대로 미뤘다가 연다.
- 그 대화의 `상황`에는 `자동 진행: 소진 — 같은 실패 재발`을 싣고 재검증 표지는 싣지 않는다. 대기 표지는 자기 조건
  그대로다.
- 재검증이 `pre_merge_wait`로 들면 그 대기의 규칙이 그대로 맡는다.

### 3.6 세션이 올린 PR 행

완료 의도를 같이 쓰므로 Worker가 돌린 행과 같게 동작한다. 따로 다루지 않는다.

## 4. 오류 처리

- 표지를 실었지만 대화가 줄을 쓰지 않으면 아무 일도 일어나지 않는다. 한도도 쓰이지 않는다.
- 로그 파일이 사라진 기록은 대조 기록에서 뺀다. 남는 것이 없으면 표지를 싣지 않는다.
- 수정 Bead 읽기가 실패하면 줄을 거절한다. 세션은 형제 스펙대로 다시 쓰지 않고 묻는다.
- dotfiles 형제가 착지하기 전에는 세션이 표지를 모르므로 줄이 오지 않는다.

## 5. 수락 기준과 검증

1. 조건이 모두 선 보류에서 `상황`이 표지와 대조 기록 줄을 싣는다. 같은 입력에서 조건 하나만 바꾸면(자동 머지 꺼짐,
   head 이동, 재시도 미소비, 한도 사용, 대조 기록 없음) 싣지 않는다. 각 사례는 바꾸기 전 입력의 표지 생성을 먼저 확인한다
   — `server/worker/resolve-session.test.js`의 새 시험. 지금은 표지가 없어 바꾸기 전 단언에서 실패한다.
2. 대조 기록이 이 Bead의 실행과 보류된 head의 실행을 빼고, 재시도로 통과한 실행의 첫 실패를 넣고, 10건으로 자른다 —
   같은 파일의 새 시험. 지금은 고르는 코드가 없어 실패한다.
3. 3.2의 여섯 조건이 서면 줄을 받고 한도를 쓰며 머지 큐에 다시 올린다. 같은 입력에서 조건 하나만 어긴 줄은 거절하고,
   거절 사유가 그 조건의 것이다(인용 ID가 목록에 없음, 수정 Bead 읽기 실패, 같은 head의 보류 operation id 교체 등) —
   `server/worker/scheduler.test.js`의 새 시험. 지금은 모두 `verify_hold` 사유로 거절해 실패한다.
4. 자동 재검증 항목은 영수증 결함을 면제하지 않고, 자동 머지가 꺼지면 처리되지 않으며, 출구에서 조회한 head가 다르거나
   검증 선언이 바뀌거나 사라지면 머지하지 않고 `자동 재검증 취소` 이력 줄과 함께 보류로 돌아간다 —
   `server/worker/pr-actions.test.js`·`server/worker/merge-queue.test.js`·`server/worker/scheduler.test.js`의 새 시험.
   지금은 그 출처가 없어 실패한다.
5. 표지 없이 열린 검증 보류 대화의 줄은 지금처럼 거절한다 — `refuses the line on a %s conversation`의 검증 보류
   사례(보존 확인).
6. 자동 재검증 항목이 재보류나 취소로 끝나면 알림·댓글·이력 줄·대화가 한 번 나가고, 그 대화의 `상황`이 소진 표지를
   싣는다. 세 번째 보류, 한도만 쓰이고 재등록이 거절된 뒤 사람의 `[머지]`가 낸 재보류에는 아무것도 나가지 않는다 — `server/worker/completion-intent.test.js`의 새 시험. 지금은 같은 head의
   재보류가 조용히 끝나 실패한다.
7. 한도를 쓰지 않은 같은 head의 재보류는 지금처럼 조용하다 — `opens nothing when the same head is held again`(보존 확인).
8. 한도와 결과 기록이 저장·재시작 뒤에도 남고, 기록이 없는 옛 파일을 빈 목록으로 읽는다 — `server/worker/queue-store.test.js`의
   새 시험. 지금은 필드가 없어 실패한다.
9. 진입 블록 다이제스트가 그대로다 — `pins the dotfiles entry block digest`(보존 확인).
10. `npm run tsc`, `npm run lint`, `npx vitest run --reporter=dot`가 통과한다.

Test scope — 표지와 대조 기록 선택, 줄 수용과 한도, 자동 재검증 권한과 실행 시점 대조, 재보류 뒤의 한 번, 저장 정규화.

## 6. 착지 뒤 확인

1. Worker가 머지를 관측하고 저장소 `[deploy]`로 공유 서버를 다시 띄운다 — 확인: tailnet 주소의 `/healthz`가 머지
   커밋을 답한다.
2. 다음에 간헐 실패 보류가 생기면 그 행의 이력에 `대화 결과 · 자동 진행 …` 줄이 남는지 본다 — 주인: 사람. 그 전에는
   시험이 동작의 증거다.

중단되면 1부터 다시 본다.

## 7. 경계·후속

| 종류 | 저장소/rig | admission 클래스 | 분할 근거 | 선행(blocked_by) | Bead ID |
| --- | --- | --- | --- | --- | --- |
| 형제 | dotfiles | user_request | 다른 저장소의 규칙 정본: 대화 절차, 계약 값, 검사기 | 없음 | dotfiles-b15v |

## 8. 결정 (ADR 후보)

- 전제: ADR UI-jlov — dotfiles 계약을 런타임에 읽지 않고 필요한 값만 코드에 둔다. 표지와 줄 형식 문자열을 코드
  상수로 둔다.
- 전제: ADR UI-sw8k4 — 대화 결과의 판정 형식. `자동 진행` 줄은 지금처럼 첫 줄 말머리로 읽는다.
- 전제: ADR dotfiles/dotfiles-2phhc-16 — 승인된 스펙이 정의한 재실행만 사람 없이 한다.
- 간헐 실패 재검증의 근거와 권한 — 소비자와 이유가 dotfiles 형제 스펙의 ADR 후보에 있고 이 저장소는 그 결정을
  집행한다 → ADR 아님
- 한도를 완료 의도에 (PR, head)로 기록 — 한도와 저장 자리는 기본 제외다 → ADR 아님
- 대조 기록 10건 — 개수는 기본 제외다 → ADR 아님
