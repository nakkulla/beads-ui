---
scope:
  - server/worker/queue-placement-batch.js
  - server/worker/queue-placement-batch.test.js
  - server/worker/queue-registration.js
  - server/ws/worker-handlers.js
  - server/ws/worker-handlers.placement
  - app/utils/placement/apply.js
  - app/utils/placement/apply.test.js
  - app/utils/placement/batch.js
  - app/utils/placement/batch.test.js
  - app/views/worker/placement.js
  - app/protocol.md
---

# 재배치에서 자격이 안 되는 항목만 빼고 나머지를 배치한다

Bead: UI-rj2g

## 목표

재배치를 적용했을 때 선택한 작업 중 일부가 자격 확인을 통과하지 못해도 나머지
작업은 배치된다. 지금은 한 건의 거절이 그 저장소의 배치안 전체를 거부한다.
2026-12-25에 beads 저장소에서 `beads-zha` 한 건이 `plan_missing`으로 거절되자 같은
배치안의 나머지 4건도 함께 거부됐다.

사용자가 2026-12-25에 정한 세 가지를 따른다.

- 빠진 항목 때문에 나머지의 레인과 순서가 미리 본 배치안과 달라져도 다시 묻지
  않고 바로 반영한다. 결과에 빠진 항목과 사유, 나머지의 실제 자리를 보인다.
- 확정 거절뿐 아니라 재검사 뒤에도 조회에 실패했거나 시간을 넘긴 항목도 뺀다.
- 모니터의 일괄 재배치와 Worker 탭의 재배치에 같은 동작을 적용한다.

비목표:

- 추가 배치(`append`)에서 함께만 넣을 수 있는 묶음의 전부 또는 전무는 그대로
  둔다.
- Worker 탭 재배치에 재검사 횟수와 조회 기한을 새로 넣지 않는다.
- 사용자가 자리를 직접 지정한 구형 재배치 요청(`auto_position` 없음)은 지금처럼
  한 건의 실패로 전체를 거부한다.
- 자격 확인의 속도와 기한은 UI-ves5가 다뤘다.

## 검증된 전제

기준 커밋 `913f36905fca5b532fa3be15166bd2eb79a8c9ba`.

- 일괄 재배치는 체크를 해제하지 않은 모든 항목을 저장소당 한 단위로 만든다 — server/worker/queue-placement-batch-records.js:121
- 한 건이라도 자격 확인에 실패하면 단위의 모든 항목을 `rejected`로 확정한다 — server/worker/queue-placement-batch.js:386
- 확정 거절이 하나 나오면 남은 조회 실패를 다시 검사하지 않고 확인을 끝낸다 — server/worker/queue-placement-batch.js:360
- 자동 재배치에서 서버는 받은 선택으로 배치안을 스스로 계산해 반영하고, 기존 대기 항목이 화면이 보낸 배치안의 자리나 원래 자리가 아닌 곳으로 가면 거부한다 — server/ws/worker-handlers.js:8213, server/worker/queue-registration.js:335
- 자리가 바뀌는 대기 항목은 자격 확인 대상에 들어 있어야 한다 — server/ws/worker-handlers.js:8201
- 일괄 접수는 단위마다 시도 횟수를 저장하고 한도에 닿으면 `check_limit`으로 단위를 거부한다 — server/worker/queue-placement-batch.js:347, server/worker/queue-placement-batch-records.js:18
- 체크를 해제한 항목은 배치 대상에서 빠지며, 이미 대기 중이면 고정 자리를 함께 보내야 한다 — server/worker/queue-registration.js:300
- 자격 확인 대상은 새로 넣는 항목과 자리가 바뀌는 대기 항목이다 — server/worker/queue-registration.js:26
- Worker 탭 재배치는 일괄 접수가 아닌 `worker-queue-replan` 한 번의 요청이고, 한 건의 자격 실패로 `conflict: true`만 돌려준다 — app/utils/placement/apply.js:867, server/ws/worker-handlers.js:8028
- Worker 탭은 적용 결과의 `skipped`를 ‘N건 넣음 · ID 못 넣음: 사유’로 이미 보인다 — app/views/worker/placement.js:779, app/views/worker/placement.js:2043
- 모니터는 항목마다 상태, 실제 레인과 순번, 사유를 한 줄로 보인다 — app/utils/placement/batch.js:38
- 통신 규약과 2026-12-22 설계가 재배치 배치안 전체를 원자 단위로 정했다 — app/protocol.md:1272, docs/superpowers/specs/2026-12-22-monitor-batch-placement-recovery-design.md:76

## 1. 원칙: 빠진 항목은 체크를 해제한 것과 같다

서버는 자격이 안 되는 항목을 사용자가 미리보기에서 체크를 해제하고 적용한
것과 같게 다룬다.

- 새로 넣으려던 항목은 대기열에 넣지 않는다.
- 이미 대기 중이고 자리를 옮기려던 항목은 지금 자리에 고정한다.
- 남은 선택으로 서버가 배치안을 다시 계산하고, 그 배치안이 2절의 검산을 모두
  통과하면 한 번의 대기열 변경으로 반영한다.

움직일 수 있는 것은 처음 배치안이 옮기려던 대기 항목 중 자격 확인을 통과한
것과 남은 새 항목뿐이다. 처음 배치안에서 움직이지 않던 대기 항목과 사용자가
체크를 해제해 고정한 항목은 다시 계산할 때도 제자리에 고정한다. 그래서 다시
계산이 새로 자격을 확인할 항목을 만들지 않는다. 지정한 고정 자리, 레인 수 한도,
선행 관계와 대기 규칙은 그대로 지킨다. 빠진 항목이 남은 항목의 선행이면 남은
항목은 그 선행을 선택하지 않았을 때와 같은 규칙으로 등록되거나 기다린다.

빠진 항목이 없으면 지금과 똑같이 동작한다.

## 2. 빠지는 조건과 검산

자동 재배치(`mode: 'replan'`의 일괄 요청과 `auto_position: true`인
`worker-queue-replan`)에서 다음 항목이 빠진다.

- 자격 확인이 확정 거절한 항목
- 정해진 재검사를 마친 뒤에도 조회에 실패했거나 시간을 넘긴 항목
- 새로 넣으려던 항목 중 등록 거절 사유가 있거나 열린 이슈로 확인되지 않은 항목

다시 계산한 배치안은 지금의 검산을 그대로 거친다. 달라지는 것은 기준 하나다.
지금은 기존 대기 항목이 ‘화면이 보낸 배치안의 자리’나 ‘원래 자리’에만 있을 수
있다(`finalizeReplan`, server/worker/queue-registration.js:335). 항목이 빠지면
화면의 배치안은 더 이상 맞지 않으므로 ‘서버가 남은 선택으로 계산한 자리’가 그
기준을 대신한다. 나머지 검산은 유지한다.

- 줄인 선택의 형식과 고정 자리 검증
- 새 항목이 배치 가능한 후보이거나 열린 이슈로 확인됨
- 레인 구성이 지금 대기열과 같고 선행 순서에 순환이 없음
- 직렬 레인 자리 정산과 방금 읽은 선행 대기의 반영
- 고정한 항목이 고정 자리에 있음
- 자리가 바뀐 대기 항목은 모두 자격 확인을 통과한 항목임
  (server/ws/worker-handlers.js:8201)
- 저장할 때의 판본과 관련 변경 대조

자격 실패로 빠진 항목이 있고 자격 확인을 통과한 변경 대상이 하나도 남지 않으면
아무것도 바꾸지 않는다. 대기 항목을 옮기지 않고 전략도 따로 저장하지 않는다.

빠진 항목이 없는 요청은 이 조건에 들지 않는다. 처음부터 변경 대상이 없고 전략만
바꾸는 요청은 지금처럼 전략을 저장한다(server/worker/queue-placement-batch.js:519,
server/ws/worker-handlers.js:8135). 통과한 변경 대상이 남았는데 다시 계산한
자리가 지금 대기열과 같을 때도 지금의 ‘자리 변화 없음’ 처리를 그대로 따른다.

다음은 지금처럼 요청 전체를 거부한다: 선택이나 설정이 접수 뒤 바뀐 경우, 권한을
확인하지 못한 경우, 보류가 먼저 확정된 경우, 선행 관계를 읽지 못한 경우, 다시
계산한 배치안이 위 검산을 통과하지 못한 경우(고정을 지키는 배치안을 만들 수
없는 경우 포함), 저장에 실패한 경우.

## 3. 모니터 일괄 재배치

- 확정 거절이 있어도 조회에 실패한 다른 항목의 재검사는 기존 한도(최초 검사 외
  2회)까지 이어 간다. 한도 뒤에도 실패한 항목만 뺀다.
- 단위의 결과는 지금처럼 한 번에 확정한다. 빠진 항목은 `rejected`와 자기 사유를,
  나머지는 `placed`, `moved`, `unchanged`와 실제 자리를 갖는다. 선택에 들었지만
  자리가 그대로라 자격 확인 대상이 아니던 대기 항목은 다른 항목이 빠져도
  `unchanged`와 지금 자리를 갖는다. 대기열 변경과 결과 기록은 같은 저장으로
  남는다.
- 전략 변경은 지금처럼 첫 유효한 반영과 함께 한 번 저장한다.
- 재시작 뒤 복구는 기존 접수 기록과 저장된 시도 횟수로 이어 간다. 남은 시도로
  변경 대상을 다시 조회해 빠질 항목을 새로 정하며, 빠진 항목 목록을 따로
  저장하지 않는다. 남은 시도가 없으면 지금처럼 단위 전체를 `check_limit`으로
  거부한다. 조회 없이는 무엇을 뺄지 알 수 없기 때문이다. 이미 확정한 단위는
  다시 처리하지 않는다.

화면 구성은 바꾸지 않는다. 항목별 결과 줄과 ‘신규 등록 N · 등록 불가 M’ 합계가
이미 섞인 결과를 표현한다(app/views/monitor/placement-panel.js:885). 사유 문구만
5절대로 늘린다.

## 4. Worker 탭 재배치

- `auto_position: true`인 `worker-queue-replan`은 자격 확인에 실패한 항목을
  1절의 원칙으로 빼고 나머지를 반영한다. 조회는 지금처럼 항목당 한 번이며,
  실패하면 재검사 없이 뺀다.
- 응답에 `skipped: [{ id, reason }]`를 더한다. 빠진 항목이 없으면 이 키를 넣지
  않는다. 반영한 경우 `applied: true`와 실제 자리 `positions`를 함께 돌려준다.
- 빠진 항목이 있고 통과한 변경 대상이 없어 아무것도 바꾸지 않은 경우
  `{ applied: false, conflict: false, skipped, queue }`를 돌려준다. 화면은 ‘최신
  배치안을 확인하고 다시 적용하세요’ 대신 빠진 항목과 사유를 보인다.
- 화면은 `skipped`를 기존 안내 줄 ‘N건 넣음 · ID 못 넣음: 사유’로 보인다. 새
  부품이나 버튼을 더하지 않는다.

## 5. 사유 문구

두 탭은 같은 사유에 같은 문구를 쓴다. 모니터 결과 줄이 쓰는 사유 표를 Worker
탭의 `skipped` 안내도 쓴다. 다음 자격 거절 사유에 한글 문구를 더한다. 문구는
구현에서 다듬을 수 있고, 표에 없는 사유는 지금처럼 원문으로 보인다.

| 사유 | 예: 문구 |
| --- | --- |
| `plan_missing` | 계획 문서 없음 |
| `spec_missing` | 설계 문서 없음 |
| `missing_description` | 본문 없음 |
| `awaiting_user` | 사용자 답 대기 중 |
| `external_wait` | 외부 작업 대기 중 |
| `worker_ineligible` | Worker가 맡지 않는 작업 |
| `gh_unavailable` | GitHub 확인 실패 |
| `invalid_route` | 작업 경로 미정 |

## 6. 규약과 기존 설계 조항

- `app/protocol.md`의 ‘The whole rechecked layout is atomic’을 고친다. 자동
  재배치는 자격이 안 되는 항목을 빼고 서버가 다시 계산한 배치안을 원자적으로
  반영한다고 적고, `worker-queue-replan` 응답의 `skipped`와 통과 대상이 없을
  때의 응답을 적는다.
- 2026-12-22 설계 76행의 ‘배치안 한 개가 최소 변경 단위’ 조항은 이 설계가
  바꾼다. 반영이 한 번의 원자적 변경이라는 점은 유지하고, 그 단위가 화면이 보낸
  배치안이 아니라 서버가 다시 계산한 배치안일 수 있다는 점만 달라진다. 옛 문서는
  고치지 않는다.
- 화면과 서버는 같은 배포로 함께 바뀐다. 열어 둔 옛 화면은 `skipped`를 읽지
  못해 Worker 탭에서 빠진 항목을 안내하지 못하지만 대기열 상태는 구독으로 맞게
  보인다. 새로고침하면 풀린다.

## 검증

새 테스트는 모두 지금 구현에서 실패한다. 지금은 한 건의 실패가 전체를 거부하기
때문이다.

1. **모니터: 거절 항목만 빠지고 나머지가 들어간다.** 재배치 요청의 선택 A, B, C
   중 B가 `plan_missing`이다. 결과는 B가 `rejected`·`plan_missing`, A와 C가
   `placed`와 실제 자리이고, 대기열에 A와 C만 있다. 요청의 전략이 저장값과
   다르면 같은 반영으로 저장된다
   (`server/worker/queue-placement-batch.test.js`).
2. **체크 해제와 같은 결과.** 1번의 대기열이 같은 요청에서 B의 체크를 해제해
   보냈을 때의 대기열과 같다(같은 파일).
3. **조회 실패도 빠진다.** A의 조회가 재검사 한도까지 시간을 넘기고 B는
   통과한다. A는 `rejected`·`check_timeout`, B는 `placed`다(같은 파일, 가짜
   시계).
4. **거절이 있어도 재검사를 잇는다.** A가 확정 거절, B가 한 번 조회에 실패한 뒤
   통과한다. B가 `placed`이고 B의 조회가 두 번 일어난다(같은 파일).
5. **옮기려던 대기 항목은 제자리에 남는다.** 이미 대기 중인 W를 옮기는
   배치안에서 W의 자격 확인이 실패한다. W는 `rejected`이고 원래 레인과 순번에
   있으며 새 항목은 들어간다(같은 파일).
6. **통과 대상이 없으면 그대로다.** 새 항목 A와 자리가 그대로인 대기 항목 V를
   선택하고 저장값과 다른 전략을 보낸 요청에서 A가 실패한다. 대기열 판본과
   전략이 바뀌지 않고, A만 `rejected`이며 V는 `unchanged`와 지금 자리를 갖는다
   (같은 파일).
7. **Worker 탭 서버 응답.** `auto_position` 재배치에서 B가 거절되면 응답이
   `applied: true`, B를 담은 `skipped`, A와 C의 `positions`를 갖는다. 모두
   거절되면 `applied: false`, `conflict: false`, `skipped`다
   (`server/ws/worker-handlers.placement.test.js`).
8. **Worker 탭 화면 전달.** `sendReplan`이 응답의 `skipped`를 결과에 싣고, 통과
   대상이 없을 때 `stopped: null`과 `skipped`를 돌려준다
   (`app/utils/placement/apply.test.js`).
9. **사유 문구.** 모니터 결과 줄과 Worker 탭 안내가 `plan_missing`을 같은 한글
   문구로 보인다(`app/utils/placement/batch.test.js`).

10. **미리보기에서 움직이지 않던 대기 항목은 제자리다.** B를 뺀 뒤에도 처음
    배치안에서 자리가 같던 대기 항목 V의 레인과 순번이 그대로이고 V의 조회가
    일어나지 않는다(`server/worker/queue-placement-batch.test.js`).

보존 검사(지금도 통과하며 계속 통과해야 한다):

- `server/ws/worker-handlers.placement-batch.test.js` 전체 — 추가 배치의 묶음
  단위, 재시작 복구, 보류 처리, 시도 횟수.
- `server/worker/queue-placement-batch.test.js`의 기존 3건 — 조회 이어받기와
  항목별 사유.
- 구형 `worker-queue-replan`(자동 아님)의 전체 거부.
- 변경 대상 없이 전략만 바꾸는 자동 재배치가 모니터 일괄 경로와 Worker 탭
  경로에서 전략을 저장한다. 이 동작을 잡는 테스트가 없는 경로에는 구현 전에
  더해 지금 통과하는지 먼저 확인한다.
- 빠진 항목이 없는 자동 재배치의 기존 테스트 전체
  (`server/ws/worker-handlers.placement.test.js`,
  `server/ws/worker-handlers.placement-strategy.test.js`,
  `app/utils/placement/apply.test.js`).

자동 재배치에서 자격 실패로 전체 거부를 기대하는 기존 테스트는 위 파일들에서
찾지 못했다. 구현 중 그런 기대가 나오면 이 설계의 동작으로 고치고 완료 보고서에
적는다.

인계 전에 `npm run tsc`, `npm run lint`, 변경 파일 `npx prettier --write`, 전체
`npm test -- --reporter=dot`을 실행한다.

## 착지 뒤 확인

1. 저장소의 `[deploy]` 스크립트(Worker 또는 반영한 세션이 실행)가 번들을 만들고
   공유 서버를 다시 시작한다. `/healthz`의 실행 커밋이 반영 커밋과 같은지 본다.
2. 사람이 모니터에서 자격이 안 되는 항목이 섞인 재배치를 한 번 적용해 나머지가
   들어가고 빠진 항목의 사유가 보이는지 확인한다. 자동 테스트가 같은 동작을
   덮으므로 이 확인이 닫기를 막지는 않는다.

중단되면 1번의 `/healthz` 확인부터 다시 한다.

## 결정 (ADR 후보)

- 전제: ADR UI-7y4p — 접수한 선택을 서버가 보존하고 단위의 대기열 변경과 결과를 함께 한 번 확정한다. 이 설계도 단위를 한 번에 확정한다.
- 전제: ADR UI-xa8m — 미리보기와 달라진 경우에도 실제 자리를 알리고 선택 밖의 기존 작업을 이동하지 않는다. 미리보기에서 움직이지 않던 대기 항목과 사용자가 고정한 항목은 다시 계산해도 움직이지 않는다.
- 전제: ADR UI-db973 — 슬롯의 체크로 적용 여부를 정한다. 빠진 항목을 체크 해제와 같게 다룬다.
- 전제: ADR UI-jkxc — 다시 계산은 저장소 전략과 공통 추천 기준을 그대로 쓴다.
- 자동 재배치는 자격이 안 되는 항목을 체크 해제와 같게 빼고, 서버가 남은 선택으로 다시 계산한 배치안을 사용자에게 다시 묻지 않고 반영한다. 되돌리려면 일괄 처리, Worker 탭 재배치 처리, 통신 규약, 두 탭의 결과 안내를 함께 바꿔야 한다. 사용자가 미리 보지 않은 자리에 반영될 수 있다는 점은 맥락 없이는 뜻밖이다. 대안은 자리가 달라지면 새 배치안을 보이고 다시 확인받는 것이었고, 한 건의 실패로 매번 다시 눌러야 해서 사용자가 택하지 않았다. 이 근거는 서버 두 경로와 화면, 규약에 걸쳐 있어 한 곳의 주석으로 남길 수 없다. `summary`: "자동 재배치는 자격이 안 되는 항목을 체크 해제처럼 빼고 서버가 다시 계산한 배치안을 다시 묻지 않고 반영한다" → ADR
