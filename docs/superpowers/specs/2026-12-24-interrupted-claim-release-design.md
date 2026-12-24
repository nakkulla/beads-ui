---
scope:
  - server/worker/scheduler.js
  - server/worker/bd-metadata.js
  - server/worker/queue-store.js
  - server/worker/launch-feedback.js
  - app/views/worker/lane-model.js
  - app/views/worker/launch-feedback.js
---

# 시작 도중 끊긴 Worker 시도가 남긴 선점을 스스로 풀고 이슈를 다시 시작한다 (UI-rh8q)

## 목표

- 서버가 이슈를 시작하는 도중에 꺼져도, 다시 켜진 뒤 Worker가 자기 선점을 풀고 그 이슈를 한 번만 다시 시작한다.
- 서버가 꺼지지 않아도 같은 식으로 남는 선점을 함께 없앤다. 선점 직후 bd 확인 응답을 잃은 경우와 선점 풀기가 실패한 경우다.
- 사람이나 다른 담당이 맡은 `in_progress`는 풀지 않는다.
- 직렬 레인의 다음 이슈가 남은 선점 때문에 계속 막히지 않는다.

"선점"은 Worker가 실행 전에 이슈를 `in_progress`로 바꾸고 담당에 자기 시도 이름을 적는 일이다. "정리"는 그 선점을 풀었거나 풀 것이 없음을 bd에서 확인한 상태다.

사용자 결정(2026-12-24, Telegram):

1. 시도 기록이 정리된 뒤 남은 선점을 따로 찾는 검사는 두지 않는다. 원인만 고친다.
2. 다른 담당이 맡아 시작하지 못하는 이슈는 대기 줄의 같은 자리에 우리말 이유로 보인다. 새 버튼이나 알림은 없다.
3. 사람 참여 레인의 시도도 창을 연 기록이 전혀 없으면 자동으로 다시 시작한다. 창이 한 번이라도 열렸으면 지금처럼 사람이 정한다.

비목표:

- 꺼지는 순간의 선점 쓰기가 다음 서버의 정리보다 늦게 bd에 반영되는 경우. 결정 1에 따라 받아들인다. 아래 "남는 한계"에 적는다.
- 창을 여는 요청을 보낸 뒤 끊긴 시도의 복구. 그때는 선점 기록이 이미 `written`이고 창 복구 절차가 따로 있다.
- 사람 이름으로 이어받은 담당을 자동으로 푸는 일. 이유는 "푸는 기준"에 적는다.
- dotfiles-b6gf4의 상태. 사용자 승인으로 이미 다시 시작했다.

## 검증된 전제

기준은 beads-ui `a91184992ae1e3521995df0a4bdda44a4cf768cb`다. 재현은 버릴 작업 폴더에서 대기열 상태를 심고 bd 명령을 흉내 내 실제 `createBdMetadata`와 스케줄러로 실행했다. 운영 서버를 끄지는 않았다.

- 구현 시도는 `worker_claim: pending`으로 먼저 기록된다. 담당 이름 `claim_actor`를 기록하고, bd에 선점을 쓰고, 되읽어 확인한 뒤에야 `written`이 된다 — server/worker/scheduler.js:30881, server/worker/scheduler.js:9728, server/worker/scheduler.js:9733, server/worker/scheduler.js:9754
- 선점을 푸는 경로는 모두 `written`만 다룬다. 끊긴 시작의 정리, 시작 실패, 실행 거절, 주기 정리, 풀기 직전의 확인, `released` 기록이 그렇다 — server/worker/scheduler.js:14466, server/worker/scheduler.js:30945, server/worker/scheduler.js:34083, server/worker/scheduler.js:29500, server/worker/scheduler.js:9841, server/worker/scheduler.js:9888
- 재현 A: bd에 선점이 있고 기록이 `pending`인 채 재시작하면 시도는 `superseded · dispatch_interrupted`가 되고 이슈는 `in_progress`로 남는다. 정리와 배정을 세 번 되풀이해도 새 실행은 0건이다. dotfiles-b6gf4의 기록과 같다.
- 재현 B: 서버가 살아 있어도 선점 직후의 되읽기를 한 번 잃으면 시도는 `failed · claim_readback_failed · pending`이 되고 선점이 남는다.
- `superseded`가 된 기록은 같은 저장에서 `queue.json`을 떠나 보관 폴더로 간다. 주기 정리는 `queue.json`의 시도만 본다 — server/worker/queue-store.js:10332, server/worker/queue-store.js:10446, server/worker/queue-store.js:11647, server/worker/scheduler.js:29477
- 재현 C: 그래서 `written`이어도 풀기가 한 번 실패하면 영구히 남는다. 직렬 레인의 맨 앞이 이렇게 남으면 다음 이슈도 시작하지 않는다. 풀기가 성공하는 대조 시험에서는 맨 앞 이슈가 다시 시작한다.
- 재현 D: 사람 참여 레인의 시도가 창을 열기 전에 끊기면 창이 닫혔다는 `failed · session_exited`로 끝나고 선점도 남는다. 끊긴 시작을 다시 배정하는 판정이 사람 참여 레인을 뺀다 — server/worker/scheduler.js:14404, server/worker/scheduler.js:15684
- 운영 서버의 창 방식(`BDUI_LOCAL_WORKER_TRANSPORT=hub`)은 창을 열기 전에 `transport: hub`와 `hub_phase: opening`을 기록한다. 이 기록이 없으면 창을 연 적이 없다 — server/worker/scheduler.js:32087, server/worker/scheduler.js:32420
- `releaseWorkerClaim`은 "풀 것이 없다"와 "실패했다"를 모두 `false`로 돌려준다. bd 명령이 0이 아닌 값으로 끝나면 되읽지 않는다. 부르는 곳은 스케줄러의 두 곳뿐이다 — server/worker/bd-metadata.js:252, server/worker/scheduler.js:9836, server/worker/scheduler.js:29532
- bd의 `--claim --actor`는 같은 담당일 때만 필드를 바꾼다. 다른 담당이나 끝난 상태면 멈춘다 — server/worker/bd-metadata.js:267
- `claim_actor`는 셋 중 하나다. 새 시도의 `bdui-<시도 ID>`, 이어받은 부모 시도의 이름, 사람 세션에서 넘겨받을 때의 사람 이름이다 — server/worker/scheduler.js:9680, server/worker/scheduler.js:9714
- 이미 자기 담당으로 `in_progress`인 이슈는 bd에 쓰지 않고 선점한 것으로 본다 — server/worker/bd-metadata.js:214
- 사람의 재개는 이슈에 담당이 없으면 이전 시도의 기록이 `released`일 때만 받는다 — server/worker/scheduler.js:25460
- 실행 전에 취소된 재개는 `written`이 아니면 시도 기록을 지운다. `pending`으로 남은 선점의 근거도 함께 사라진다 — server/worker/queue-store.js:17284, server/worker/scheduler.js:41124
- 끊긴 시작의 정리는 실행 방식 복원이 실패하면 시도를 닫지 않고 다음 회차에 다시 한다. "확인하지 못하면 닫지 않는다"는 선례다 — server/worker/scheduler.js:14448
- 대기 줄의 이유는 `not_ready:in_progress`를 `⛔ not_ready (in_progress)`로 그린다. Worker와 모니터가 같은 함수를 쓴다. `[지금 시작]`의 대기 문구에는 이 이유가 없어 "실행 조건을 확인하세요"가 나온다 — app/views/worker/lane-model.js:2478, server/worker/launch-feedback.js:9, app/views/worker/launch-feedback.js:94
- 2026-12-24 23시대에 대기열이 있는 18개 저장소를 읽기 전용으로 조회했다. Worker 담당의 `in_progress`는 3건이고 모두 살아 있는 실행의 것이다. 정리할 옛 선점은 없다 — `bd list --status in_progress --json`과 `queue.json` 대조
- 선점 규칙은 dotfiles 계약에 없다. 다른 저장소의 변경은 필요 없다 — `grep -rn worker_claim dotfiles/docs/contracts dotfiles/src/shared` 0건

공개 사례: [Oban](https://hexdocs.pm/oban/Oban.Lifeline.html)의 Lifeline은 시간만 보고 되돌려 실행 중인 작업을 두 번 돌릴 수 있다고 경고한다. [Solid Queue](https://github.com/rails/solid_queue#readme)는 죽은 프로세스가 잡은 작업을 찾아 실패로 표시하고 자동으로 다시 돌리지 않는다. 여기서는 시간을 쓰지 않는다. 누가 선점했고 실행을 시작했는지의 기록으로 판단하고, 실행을 시작한 적이 없을 때만 다시 돌린다.

## 설계

### 정리할 의무가 있는 선점

- 결정: 정리할 의무는 `written`인 시도와, `pending`이면서 `claim_actor`가 Worker 이름(`bdui-`로 시작)인 시도에 있다. 담당 이름을 bd에 쓰기 전에 기록하므로, 이 기록이 "선점을 썼을 수 있다"는 표시가 된다.
- 이 판정은 한 곳에 두고 스케줄러와 대기열 저장소가 함께 읽는다. 전제에 적은 여섯 경로와 기록 삭제가 모두 이 판정을 쓴다.
- `claim_actor`가 없는 옛 기록은 지금처럼 건드리지 않는다.
- 필드와 값의 종류는 늘리지 않는다. `released`의 뜻만 "풀었거나 풀 것이 없음을 확인했다"로 넓힌다.

### 푸는 기준

bd를 새로 읽어 아래 셋 중 하나로 판정한다. 지금의 두 값 반환을 이 셋으로 바꾼다.

| 판정 | 조건 | 시도 기록 |
| --- | --- | --- |
| 풀었다 | 이슈가 `in_progress`이고 담당이 이 시도의 `claim_actor`와 같다. 풀기를 쓴 뒤 되읽었더니 더는 이 담당의 `in_progress`가 아니다 | `released` |
| 풀 것이 없다 | 되읽기는 성공했고, 이슈가 `in_progress`가 아니거나 담당이 다르다 | `released` |
| 모른다 | 읽기 실패, 풀기를 쓴 뒤에도 이 담당의 `in_progress`, 또는 아래 조건이 그 사이 깨졌다 | 바꾸지 않는다 |

- 풀기 명령의 응답을 잃거나 0이 아닌 값으로 끝나도 되읽은 결과로 판정한다. 같은 회차에 다시 쓰지는 않는다.
- 푸는 조건은 지금과 같다. 그 이슈의 최신 시도이고, 살아 있는 실행·열린 창·진행 중인 폐기가 없고, 일시정지로 창을 유지하는 중이 아니고, 이슈에 `pr_url`이 없어야 한다. `pr_url` 확인은 지금처럼 주기 정리에만 있다.
- 결정: 사람 이름으로 이어받은 시도가 `pending`으로 끊기면 풀지 않는다. 사람이 그 뒤에 다시 맡은 것과 구분할 근거가 없다. 이슈는 지금처럼 그 사람의 `in_progress`로 남고 대기 줄에 이유가 보인다. `written`인 경우의 지금 동작은 바꾸지 않는다.

### 기록을 닫는 순서

- 결정: 정리할 의무가 남은 시도 기록은 `queue.json`을 떠나지 않고 지워지지도 않는다. 의무가 남았는지는 위 판정이 정한다. `done`은 예외다. 그 이슈의 상태는 인도 절차가 정한다.
- 끊긴 시작을 정리할 때는 먼저 선점을 정리하고 시도를 `superseded`로 닫는다. "모른다"여도 닫되, 기록이 대기열에 남아 같은 회차의 주기 정리와 다음 회차가 이어서 푼다. 실행 자리는 차지하지 않는다.
- 시작 실패와 실행 거절도 같은 판정으로 바로 정리를 시도하고, "모른다"면 주기 정리에 맡긴다.
- 취소된 재개의 기록은 정리가 확인된 뒤에만 지운다. "모른다"면 지우지 않고 지금의 되읽기 실패와 같이 `failed`로 남겨 주기 정리가 푼다.
- 주기 정리가 하나라도 풀었으면 그 회차에 배정을 한 번 요청한다. 다음 bd 변경을 기다리지 않는다.

### 끊긴 시작의 재배정

- 배정 자격은 지금과 같다. 이슈가 `open`이 된 뒤 보통의 배정 경로가 새 시도를 만든다. 실패로 끝난 시도를 자동으로 다시 돌리지 않는 규칙도 그대로다. 그래서 재현 B는 선점만 풀리고, 사람이 `↻ 이어하기`를 누르면 이어진다.
- 결정: 사람 참여 레인의 시도도 창을 연 기록이 전혀 없으면 `session_exited`가 아니라 끊긴 시작으로 정리해 다시 배정한다. 창을 연 기록은 시작 시각, 실행 프로세스, 세션 ID, 창 전송 방식, 창 번호, 이 시도의 창 레코드 중 하나라도 있는 것이다.
- 창 목록에서 이 이슈의 창이 없음을 확인한 뒤에만 그렇게 한다. 목록을 읽지 못하면 지금처럼 기다린다.

### 화면

- 대기 줄의 `not_ready:in_progress`는 `⛔ 다른 담당이 진행 중`으로 그린다. 자리와 색은 그대로다. Worker와 모니터가 같은 함수를 쓰므로 함께 바뀐다.
- `[지금 시작]`을 누른 뒤의 대기 문구도 같은 말을 쓴다.
- 정리를 확인하지 못해 다음 회차를 기다리는 짧은 동안에는 Worker 자신의 선점에도 같은 문구가 보인다. 이 상태만을 위한 새 이유는 만들지 않는다.
- 다른 `not_ready` 이유의 표시는 바꾸지 않는다.

## 실패와 중단

| 끊긴 곳 | 다시 켠 뒤 |
| --- | --- |
| bd에 쓰기 전 | 풀 것이 없다 → 닫고 다시 배정한다(지금과 같다) |
| bd에 쓴 뒤, `written` 기록 전 | 푼다 → 닫고 다시 배정한다 |
| `written` 기록 뒤, 창이나 프로세스를 열기 전 | 푼다 → 닫고 다시 배정한다(지금과 같다) |
| 푼 뒤, `released` 기록 전 | 풀 것이 없다 → 닫고 다시 배정한다 |
| `released` 기록 뒤, `superseded` 기록 전 | 의무가 없다 → 닫고 다시 배정한다 |
| bd가 응답하지 않음 | 기록을 대기열에 두고 다음 회차에 다시 판정한다 |

새 실행은 이슈가 `open`이고 살아 있는 시도가 없을 때 보통의 배정 경로로만 만든다. 어느 줄에서도 실행이 두 개가 되지 않는다.

### 남는 한계

이전 서버가 띄운 bd 명령이 새 서버의 정리보다 늦게 반영되면 선점이 남는다. bd 명령이 부모보다 오래 살아 쓰기를 마칠 수 있음은 따로 시험해 확인했다. 운영 서버는 launchd가 관리하고 `AbandonProcessGroup`을 켜지 않아, 서버가 끝날 때 같은 묶음의 자식도 정리되므로 드물 것으로 본다. 이 경우 대기 줄에는 `⛔ 다른 담당이 진행 중`이 보인다. 실제로 생기면 그 기록을 근거로 결정 1을 다시 묻는다.

## UI-r7q6과의 겹침

- 겹치는 파일은 `server/worker/scheduler.js`와 그 시험 파일이다. UI-r7q6의 변경(`ea2674bc`)은 알림에 넘기는 값 12줄이고 `reconcileInteractiveSessions` 부근과 시작 알림 두 곳에 있다. 선점·정리·보관 함수에는 닿지 않는다. UI-r7q6의 사양 범위에 있는 `bd-metadata.js`와 `queue-store.js`는 아직 바뀌지 않았다.
- 이 사양은 알림을 더하지 않으므로 반영 순서에 의존하지 않는다. 먼저 구현 중인 UI-r7q6이 먼저 반영될 가능성이 높다. 나중에 반영하는 쪽이 최신 `origin/main`을 합치고 관련 시험을 다시 돌린다.
- 구현 진입 직전에 UI-r7q6의 상태와 `origin/main`을 다시 읽는다. 그 사이 선점·정리·보관 함수가 바뀌었으면 이 사양의 전제를 먼저 대조한다.

## 검증

시험은 실제 `createBdMetadata`와 상태를 가진 가짜 bd 명령을 쓴다. 보관이 실제처럼 일어나도록 이력 기록을 붙인 저장소로 돌린다.

| 시험 | 확인하는 것 | 지금 실패하는 이유 |
| --- | --- | --- |
| `scheduler.test.js` 확인 전 선점 | bd 선점 뒤 `pending`으로 재시작하면 이슈가 풀리고 새 실행이 정확히 1건이다. 옛 기록은 `superseded · released`다 | 풀지 않아 실행이 0건이다 |
| 같은 파일, 풀기 실패 | `written`과 `pending` 모두 첫 풀기가 실패하면 기록이 대기열에 남고, 다음 회차에 풀린 뒤 새 실행이 1건이다 | 기록이 보관돼 영구히 남는다 |
| 같은 파일, 직렬 레인 | 맨 앞 이슈의 선점이 풀려 다시 시작하고, 그 이슈가 끝나면 다음 이슈가 시작한다 | 맨 앞에서 멈춘다 |
| 같은 파일, 되읽기 유실 | 살아 있는 서버에서 되읽기를 잃은 시도는 `failed`로 남고 선점은 풀린다. 사람의 재개가 `owner_mismatch` 없이 받아들여진다 | 선점이 남는다 |
| 같은 파일, 풀기 도중 중단 | 풀고 나서 `released` 전에, `released` 뒤 `superseded` 전에 끊겨도 새 실행이 1건이다 | 앞의 경우 `pending`이면 정리가 끝나지 않는다. 뒤의 경우는 유지 확인이다 |
| 같은 파일, 취소된 재개 | 선점 뒤 취소되면 정리를 확인한 뒤 기록을 지운다. 확인하지 못하면 `failed`로 남고 다음 회차에 풀린다 | 기록이 지워져 선점이 남는다 |
| 같은 파일, 사람 참여 레인 | 창을 연 기록이 없으면 새 실행이 1건이다. 창 번호나 세션 ID가 하나라도 있으면 `session_exited`로 남는다 | 앞의 경우 `session_exited`로 끝난다. 뒤는 유지 확인이다 |
| 같은 파일, 이어받은 담당 | 부모 시도의 Worker 이름을 이어받은 `pending`은 풀린다. 사람 이름이면 풀지 않고 새 실행도 0건이다 | 앞의 경우 풀지 않는다. 뒤는 유지 확인이다 |
| 같은 파일, 다른 담당 | 담당이 다르거나 같은 이슈에 살아 있는 시도·창·폐기가 있으면 bd에 쓰지 않는다. 담당이 다르면 기록만 `released`가 된다 | bd에 쓰지 않는 것은 유지 확인이다. 기록은 지금 `pending`으로 남는다 |
| 같은 파일, 쓰기 전 중단과 `written` 뒤 중단 | 새 실행이 1건이다 | 유지 확인이다 |
| `bd-metadata.test.js` 풀기 판정 | 세 판정을 구분한다. 명령이 실패해도 되읽기가 풀림을 보이면 "풀었다"다 | 두 값만 돌려주고 실패하면 되읽지 않는다 |
| `queue-store.test.js` 보관 조건 | 의무가 남은 `superseded`와 처리한 `failed`는 남고, `released`와 `done`은 옮겨진다. 의무가 남은 기록은 지울 수 없다 | 의무와 관계없이 옮기고 `pending`이면 지운다 |
| `lane-model.test.js`, 두 `launch-feedback` 시험 | 대기 줄과 `[지금 시작]`에 `다른 담당이 진행 중`이 보인다. `not_ready (A-9)`는 그대로다 | 영어 코드와 일반 문구가 나온다 |

기존 시험 `releases only a written claim`은 `claim_actor`가 없는 옛 기록의 유지 확인으로 남긴다.

전체 확인: `npm run tsc`, `npm run lint`, `npx prettier --check <변경 파일>`, `npm test -- --reporter=dot`.

## 착지 뒤 확인

1. 이 저장소의 `[deploy]` 스크립트가 배포한다. Worker가 병합했으면 Worker가, 직접 세션이 병합했으면 그 세션이 배포 결과를 확인한다. 운영 주소의 `healthz`가 병합 커밋을 답하는지 본다.
2. 같은 담당자가 읽기만 해서 확인한다. 대기열이 있는 저장소에서 Worker 담당의 `in_progress`가 모두 살아 있는 시도의 것인지 `bd list --status in_progress --json`과 `queue.json`을 대조한다. 운영 서버를 일부러 끄지 않는다.

중단되면 1의 배포 결과 조회부터 다시 시작한다.

## 결정 (ADR 후보)

- 전제: ADR UI-45ce-2 — 승계 조항의 선점 규칙(`worker_claim` 전이, 종료와 주기 정리에서 해제, 시도 기록이 없는 이슈를 훑는 재조정을 두지 않음)을 유지한다. `written`만 풀던 범위를 같은 시도 기록의 근거로 넓힐 뿐 선택을 뒤집지 않는다.
- 전제: ADR UI-nla4 — 재개할 때 최신 담당을 확인하고 남의 선점을 풀지 않는 규칙을 따른다.
- 정리할 의무가 남은 시도 기록을 대기열에 남긴다 — 되돌리기 어려움에 해당하지 않는다. 판정 한 곳과 보관 조건을 고치면 되고 이유는 코드 주석으로 충분하다 → ADR 아님
- 창을 연 기록이 없는 사람 참여 시도를 다시 배정한다 — 기본 제외인 운영 세부(예외)다 → ADR 아님
- 대기 줄 문구를 바꾼다 — 기본 제외인 화면 문구다 → ADR 아님
