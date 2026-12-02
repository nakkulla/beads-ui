---
scope:
  - app/utils/token-usage.js
  - app/views/detail-panel/session-history.js
  - app/views/detail-panel/index.js
  - app/views/worker/running-grid.js
  - app/views/worker/lane-model.js
  - app/views/monitor/usage.js
  - app/protocol.js
  - server/worker/usage-receipts.js
---

# agy 사용량을 별도 제공자로 집계한다

Bead: UI-4clyv

## 1. 배경

agy 런타임(UI-ufgo)이 들어온 뒤에도 토큰 집계 화면은 Claude와 Codex 두 제공자만 안다. 그 결과가 둘이다.

- agy가 총괄로 돈 실행은 Claude로 분류되어 캐시 읽기까지 더한 합계가 보인다. 실측에서 agy CLI가 보고한 26,638 토큰이 77,052로 보였다.
- agy에 위임한 실행(구현·리뷰 리프)의 사용량은 어디에서도 들어오지 않는다. 화면에는 전달자(sonnet)의 토큰만 보인다. 2026-12-02 실측에서 한 위임은 전달자 출력 9,840 토큰만 기록됐고 실제 agy 실행의 캐시 읽기는 37,736,484 토큰이었다.

서버는 이미 agy 영수증을 받을 수 있다. 영수증을 쓰는 쪽이 없고, 화면이 받은 값을 그리지 않을 뿐이다.

## 2. 검증된 전제

- 화면 집계의 제공자 타입은 `claude`와 `codex` 둘이고, 러너가 `codex`가 아니면 Claude로 분류한다 — app/utils/token-usage.js:36, app/utils/token-usage.js:705
- Claude 합계는 입력·출력·캐시 읽기·캐시 생성을 더하고, Codex 합계는 입력과 출력만 더한다 — app/utils/token-usage.js:263, app/utils/token-usage.js:418
- 위임 사용량 줄(`usage_legs`)의 투영은 제공자가 `codex`나 `claude`가 아니면 그 줄을 건너뛴다 — app/utils/token-usage.js:1235
- 제공자별 배지는 `claude`·`codex` 고정 순회로 만든다 — app/utils/token-usage.js:533
- 세션 이력의 위임 행은 Codex 구현, Codex 리뷰·자문, Claude 서브에이전트 셋으로 고정이고, 위임 사용량을 역할만 키로 모은다 — app/views/detail-panel/session-history.js:90, app/views/detail-panel/session-history.js:801
- 상세 패널은 위임 대화를 열 때 Claude가 아닌 제공자를 Codex로 적고, 세션 이력에 넘기는 attempt 자료를 직접 조립한다. 세션 이력의 사용량 상세는 러너를 Codex 아니면 Claude로 가른다 — app/views/detail-panel/index.js:929, app/views/detail-panel/index.js:819, app/views/detail-panel/session-history.js:1311
- Worker 탭과 모니터 탭은 같은 레인 조립 함수를 부른다 — app/views/worker/index.js:1922, app/views/monitor/index.js:2576
- agy 어댑터는 마지막 `result` 줄의 사용량을 읽어 `cache_read_tokens`를 캐시 읽기로, `thinking_tokens`를 추론 출력으로 옮기고 `total_tokens`는 버린다 — server/worker/runner/agy.js:60, server/worker/runner/agy.js:189
- agy CLI의 `total_tokens`는 입력 + 출력이다. 고정 입력의 마지막 줄은 입력 25,672, 출력 966, 총량 26,638이다 — `server/worker/__fixtures__/agy-stream-subagent.jsonl:31`
- 서버의 영수증 읽기는 스키마 `codex-usage-receipt-v1` 하나만 받고, 제공자로 `codex`와 `agy`를 받는다. 사용량은 정확히 다섯 필드(입력, 출력, 캐시 읽기, 캐시 생성, 추론 출력)여야 한다 — server/worker/usage-receipts.js:17, server/worker/usage-receipts.js:25, server/worker/usage-receipts.js:47
- 서버의 영수증 읽기는 최상위 키가 정확히 일치해야 받는다(스키마, `receipt_id`, `attempt_id`, `provider`, `role`, `thread_id`, `turn_id`, `model`, `usage`, `completed_at`, 선택 `effort`). `receipt_id`는 파일 이름과, `attempt_id`는 폴더의 attempt와 같아야 하고, `completed_at`은 UTC 초 단위 문자열이다. 파일 이름·권한·소유자·모양이 어긋난 파일은 경고와 함께 건너뛴다 — server/worker/usage-receipts.js:362, server/worker/usage-receipts.js:317, server/worker/usage-receipts.js:341, server/worker/usage-receipts.js:451
- 영수증 폴더는 attempt마다 서버가 만들고, 그 경로와 attempt ID를 러너 구분 없이 실행 환경 변수로 넘긴다. 폴더를 확보하지 못하면 경로 변수 없이 실행을 계속한다 — server/worker/scheduler.js:18539, server/worker/scheduler.js:18611
- 큐의 위임 사용량 타입은 이미 `agy`를 포함한다 — server/worker/queue-store.js:439
- 시험의 agy 영수증은 생산자가 없어 만든 합성 기록이라고 적혀 있다 — server/worker/usage-receipts.test.js:95
- agy 카탈로그 항목에는 단가가 없어 비용은 `단가 없음`으로 남는다 — server/worker/runner-catalog.js:118
- dotfiles의 영수증 작성기는 Codex 전용이고 agy 브리지는 영수증을 쓰지 않는다 — dotfiles src/shared/skills/tools/codex-runner-bridge/scripts/usage_receipt.py:89, `grep -rn "usage_receipt" src/shared/skills/tools/agy-runner-bridge`(dotfiles에서 실행, 0건)
- agy 브리지는 유효한 결과가 있을 때만 `result.json`을 남기고, 그 `usage`는 `model`, `input_tokens`, `output_tokens`, `thinking_tokens`, `cache_read_tokens`, `total_tokens`다. 오류 코드가 있는 결과(한도 포함)는 `usage`가 null이다. 결과에는 대화 ID(`conversation_id`)가 있고 턴 식별자 키는 없으며, `request.json`에는 attempt를 가리키는 값이 없다 — dotfiles src/shared/skills/tools/agy-runner-bridge/scripts/outer_lifecycle.py:498, dotfiles src/shared/skills/tools/agy-runner-bridge/scripts/runner.py:945, `~/.local/state/dotfiles/agy/agy-runner-outer/runs/`의 실행 폴더 키를 읽어 확인
- 사용량 집계 ADR은 검증된 직접 사용량만 합산하고 입증되지 않은 값은 추정 가산하지 않으며, 가격을 확정할 수 없으면 `단가 없음`으로 남긴다고 정한다 — docs/adr/UI-u6ud-9-usage-aggregation.md:24, docs/adr/UI-u6ud-9-usage-aggregation.md:28

## 3. 목표와 비목표

목표

- agy 총괄 실행과 agy 위임 실행이 화면에서 `agy` 제공자로 따로 집계되고 표시된다.
- agy 합계는 agy CLI가 보고한 총량과 같다.
- agy 위임 사용량이 들어올 길(영수증)의 모양을 정하고, 시험의 고정 입력을 실제 기록에서 만든다.

비목표

- 결정: beads-ui는 agy 브리지의 실행 폴더를 읽지 않는다 — 그 폴더는 dotfiles 내부 상태이고 실행과 attempt를 잇는 값이 없다(사용자 결정 2026-12-02).
- 결정: agy 단가를 넣지 않는다 — 단가 원천이 없고 ADR UI-u6ud-9가 `단가 없음`을 허용한다.
- 영수증 스키마와 서버의 영수증 읽기 규칙 변경, agy 잔량 화면(UI-qlxsw가 다뤘다), 이미 끝난 실행의 소급 집계.

## 4. 설계

### 4.1 제공자와 합계

화면 집계의 제공자에 `agy`를 더한다.

- 러너가 `agy`인 attempt와 그 사용량 구간은 `agy`로 분류한다. 그 밖의 분류는 그대로다.
- agy 합계는 입력 + 출력이다(사용자 결정 2026-12-02). 캐시 읽기와 추론 출력(thinking)은 합계에 넣지 않고 내역으로만 보인다. Codex와 같은 규칙이다.
- 총량만 있는 기록은 지금처럼 그 총량을 쓴다.
- 워크스페이스·모니터의 합계와 제공자별 소계는 `agy`를 Claude·Codex 옆의 세 번째 제공자로 싣는다. 값이 없는 제공자는 지금처럼 그리지 않는다.

### 4.2 표시

- 제공자별 배지와 툴팁은 순서 Claude, Codex, agy로 `agy`를 그린다. 라벨은 `agy`다. 툴팁 내역은 입력, 출력, 캐시 읽기, 추론 순서이고 캐시 생성 줄은 그리지 않는다(agy는 그 값을 보고하지 않는다).
- 배지는 기존 사용량 배지 부품을 그대로 쓴다. 새 칩 종류, 줄, 버튼은 없다.
- 세션 이력의 위임 행에 agy 구현과 agy 리뷰·자문을 더한다. 행의 모양은 Codex 행과 같다. 위임 사용량은 제공자와 역할을 함께 키로 모아, 한 attempt에 같은 역할의 Codex 줄과 agy 줄이 함께 있어도 각자 제 행과 소계에 한 번씩만 들어간다.
- 러너를 Claude 아니면 Codex로 가르던 표시 분기(세션 이력의 사용량 상세, 상세 패널이 위임 대화를 열 때의 제공자 표기)는 `agy`를 제 이름으로 다룬다.
- 상세 패널이 세션 이력에 넘기는 attempt 자료는 agy 제공자와 저장된 사용량 구간을 그대로 싣는다.
- 비용은 지금처럼 단가가 없으면 `단가 없음`이다.

Worker 탭과 모니터 탭은 같은 공유 집계 함수를 쓰므로 같은 Bead의 카드는 두 탭에서 같다.

### 4.3 위임 사용량의 길

agy 위임 사용량은 Codex와 같은 영수증 길로 들어온다(사용자 결정 2026-12-02). 생산자는 dotfiles의 agy 브리지이고, beads-ui 서버의 읽기 규칙은 바꾸지 않는다.

생산자가 맞춰야 하는 모양은 서버가 이미 받는 그대로다.

- 결정: 스키마 이름은 `codex-usage-receipt-v1`을 함께 쓰고 `provider`만 `agy`다 — 서버가 이미 그 조합을 받으며, 이름을 따로 두면 읽기 규칙과 정리 규칙이 둘이 된다.
- 폴더와 attempt는 실행 환경 변수로 받은 값이다. `attempt_id`는 그 attempt, `receipt_id`는 파일 이름(`<receipt_id>.json`)과 같고, 권한은 기존 규칙(폴더 0700, 파일 0600)이다.
- attempt 변수나 폴더 경로 변수가 없거나 폴더가 없으면 생산자는 영수증을 쓰지 않고 실행 결과는 그대로 둔다.
- `completed_at`은 실행이 끝난 시각의 UTC 초 단위 문자열(`YYYY-MM-DDTHH:MM:SSZ`)이다.
- `role`은 구현이면 `implementation`, 리뷰·자문이면 `review-consult`다.
- `thread_id`와 `turn_id`는 둘 다 결과의 대화 ID이고 빈 문자열일 수 없다. 결과에 턴 식별자 키가 없기 때문이다. 대화 ID가 없는 결과는 영수증을 쓰지 않는다.
- `model`은 실제로 돈 모델 id이고 빈 문자열일 수 없다. `effort`는 싣지 않는다(agy는 effort가 모델 id 안에 있다).
- 사용량은 정확히 다섯 필드다: `input_tokens`와 `output_tokens`는 그대로, `cache_read_input_tokens`는 결과의 `cache_read_tokens`, `reasoning_output_tokens`는 결과의 `thinking_tokens`, `cache_creation_input_tokens`는 0이다. `total_tokens`와 `model`은 사용량에 싣지 않는다.
- `usage`가 null인 결과(오류로 끝난 실행)와 `result.json`이 없는 실행은 영수증을 쓰지 않는다. 화면은 그 실행의 사용량을 미관측으로 둔다.

### 4.4 고정 입력

시험의 합성 agy 영수증을, 실제 `result.json`의 `usage` 한 건을 4.3의 대응으로 옮긴 기록으로 바꾼다. 원본 값과 옮긴 값을 함께 두어 대응이 시험에 드러나게 한다. 이 Bead의 기준 6은 이 고정 입력으로 닫는다. 생산자의 실제 출력이 이 모양과 맞는지의 대조는 dotfiles 쪽 작업의 수용 기준이다(경계·후속).

## 5. 오류 처리

- 모양이 맞지 않는 agy 영수증은 지금처럼 경고와 함께 버려지고 합계에 들어가지 않는다.
- 영수증이 없는 agy 위임은 사용량이 없는 것이 아니라 미관측이다. 0으로 그리지 않는다.
- 이 변경 이전에 저장된 agy 위임 줄이 큐에 있으면 다시 읽을 때 `agy`로 그려진다. 따로 옮기는 단계는 없다.

## 6. 수용 기준

1. 러너가 `agy`인 attempt의 사용량이 `agy` 배지로 그려지고, 고정 입력의 마지막 결과 줄로 만든 합계가 26,638이다(Claude 배지에는 더해지지 않는다).
2. agy 툴팁에 입력·출력·캐시 읽기·추론이 보이고 캐시 생성 줄은 없다.
3. `provider`가 `agy`인 위임 사용량 줄이 화면 투영에서 버려지지 않고, 세션 이력의 agy 위임 행과 제공자별 소계에 들어간다.
4. 워크스페이스·모니터 합계에 agy 소계가 실리고, agy 사용량이 없으면 agy 배지가 그려지지 않는다.
5. Claude와 Codex의 합계·배지·툴팁·비용이 이 변경 전과 같다.
6. 실제 `result.json` 한 건에서 옮긴 영수증이 서버의 영수증 읽기를 통과해 `agy` 위임 줄이 되고, 그 줄이 화면 집계의 agy 소계에 들어가며 소계가 원본의 `total_tokens`와 같다.
7. 단가 없는 agy 사용량의 비용은 `단가 없음`이고 0원으로 그려지지 않는다.
8. 같은 Bead의 Worker 탭 카드와 모니터 탭 카드가 agy 사용량을 같게 그린다(카드 동일성 시험).
9. 한 attempt에 같은 역할의 Codex 위임 줄과 agy 위임 줄이 함께 있으면 세션 이력에 두 행이 각각 한 번씩 그려지고 두 소계가 섞이지 않는다.
10. 상세 패널에서 agy 위임 대화를 열면 제공자가 agy로 표기되고, agy attempt의 저장된 사용량 구간이 세션 이력에 보인다.

## 7. 시험 범위

- token-usage: agy 분류, 합계 규칙(네 필드가 있을 때와 총량만 있을 때), 배지 순서와 생략, 툴팁 내역, 위임 줄 투영, 여러 제공자 합치기.
- usage-receipts: 호환성 확인이다(읽기 규칙은 바뀌지 않는다). 실제 기록에서 옮긴 agy 영수증의 통과, `total_tokens`나 agy 고유 필드 이름을 그대로 실은 영수증의 거절. 변경 전에 실패하는 단언은 token-usage 쪽에 둔다: 그 영수증에서 나온 줄이 agy 소계에 들어가고 소계가 원본 총량과 같다.
- session-history: agy 위임 행, 사용량 상세의 agy 라벨, 같은 역할의 Codex·agy 줄이 함께 있을 때 행과 소계.
- detail-panel(index): 위임 대화의 agy 표기, 세션 이력으로 넘어가는 사용량 구간.
- running-grid·lanes·monitor: agy 배지가 든 카드와 카드 동일성. 두 탭 모두에서 agy 배지가 실제로 그려진다는 단언을 둔다.

## 경계·후속

- 크로스 리포 unit: dotfiles — agy 브리지가 실행이 끝나면 4.3의 모양으로 영수증을 쓴다. 기존 Codex 영수증 작성 흐름에 agy 갈래를 더하는 닫힌 작업이라 quick_fix이고, Bead는 인계 때 dotfiles rig에 만든다. 그 작업의 수용 기준에 두 가지가 든다: 실제 실행의 영수증이 beads-ui 서버의 읽기 규칙을 통과하는 것, attempt 변수나 폴더가 없을 때 영수증을 건너뛰고 실행 결과를 보존하는 것. 이 Bead의 구현은 그 착지를 기다리지 않는다(화면과 고정 입력은 독립이다). 착지 전에는 agy 위임 사용량이 미관측으로 남는다.
- 관찰: agy 단가 — 단가 원천이 생기면 설정으로 넣을 수 있고 코드 변경이 필요 없다.
- 관찰: 이미 끝난 agy 위임 실행의 소급 집계 — 요청 없음.

## 결정 (ADR 후보)

- 전제: ADR UI-u6ud-9 — 검증된 직접 사용량만 합산하고 미관측은 0으로 만들지 않으며 단가가 없으면 `단가 없음`으로 남긴다는 조항을 그대로 따른다.
- 전제: ADR UI-jlov — dotfiles와 주고받는 표면은 beads-ui가 새로 정의하지 않고 이미 있는 영수증 모양을 그대로 쓴다.
- agy 합계는 입력 + 출력이고 캐시 읽기·추론은 내역으로만 보임 — 되돌리기 쉽다(집계 함수 한 곳의 규칙) → ADR 아님
- agy 영수증이 Codex 영수증 스키마 이름을 함께 씀 — 기존 수신 계약을 적용하는 것이라 새 스키마 결정이 없다 → ADR 아님
- 세션 이력에 agy 위임 행을 더함 — 되돌리기 쉽다(표시) → ADR 아님
