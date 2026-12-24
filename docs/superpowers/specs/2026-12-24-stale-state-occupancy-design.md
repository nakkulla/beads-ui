---
scope:
  - server/worker/balance-runtime
  - server/worker/state-paths
  - server/worker/verification-progress
  - app/state-home.test.js
---

# 끝난 실행의 낡은 기록을 점유로 세지 않고, 시험이 실제 상태 폴더에 쓰지 못하게 한다 (UI-smw3)

## 1. 목표

운영 상태 폴더(`$HOME/.local/state/bdui`)에 시험이 남긴 큐 파일이 쌓여 있다. 그 안의 "실행 중" 기록 때문에, 도는 실행이 없어도 계정 점유 판정이 늘 "사용 중"으로 나온다. 점유 판정은 어떤 러너(Claude·Codex·agy)를 지금 누가 쓰고 있는지 보는 검사다. 결과가 "사용 중"이면 머신 로그인 전환과 확인을 미룬다.

이 스펙이 끝나면:

- 등록되지 않은 상태 폴더의 기록 가운데 이 기기의 마지막 부팅 전에 시작한 것은 점유로 세지 않는다. 지금 남아 있는 잔여는 지우지 않아도 판정에서 빠진다.
- 시험이 도는 동안에는 상태 폴더 설정이 비어도 실제 홈의 상태 폴더를 쓰지 않는다.
- 살아 있을 수 있는 실행을 보호하는 기존 판정은 그대로다.

비목표:

- 남아 있는 잔여 폴더의 삭제나 이동 — 이 변경 뒤에는 판정에 영향이 없고, 운영 상태 삭제는 사람 승인이 필요하다(§5)
- 등록된 저장소의 기록 정산과 생존 판정
- 균형 모드의 후보 선택 규칙과 기본값
- 시험 파일마다 있는 상태 폴더 정리 코드의 일괄 수정

## 2. 검증된 전제

기준 커밋 `945e4d042234cb9fc91e6fbbe403f651e5a9c84e`. 상태 폴더 조회는 모두 읽기 전용이고 2026-12-24에 했다.

- 점유 판정은 등록된 저장소의 큐와, 디스크에서 찾은 미등록 상태 폴더의 큐를 따로 검사해 합친다. 미등록 폴더에는 살아 있는지 확인하는 단계가 없고, 종료 기록이 있을 때만 뺀다 — server/worker/balance-runtime.js:238, server/worker/balance-runtime.js:275
- 러너 이름이 없는 "실행 중" 기록은 모든 러너의 점유로 센다. 증거가 없으면 쉬는 것으로 보지 않는다는 의도된 규칙이다 — server/worker/balance-runtime.js:132, server/worker/balance-runtime.js:174
- 균형 모드 설계는 다른 저장소의 실행과 생존을 확인할 수 없는 실행이 있으면 전환을 막고, 종료가 확인된 실행은 쉬는 것으로 본다 — docs/superpowers/specs/2026-12-07-idle-account-balance-design.md:43
- 상태 폴더 384개 가운데 341개가 등록되지 않았다. 등록 목록은 공유 서버의 `list-workspaces` 응답 30곳이다. 이 폴더들 때문에 사용 중이 되는 수는 Claude 40곳, Codex 39곳, agy 38곳이고, 마지막 부팅(2026-12-04 19:45) 전에 시작한 기록을 빼면 셋 다 0곳이다 — 저장소의 `discoverQueueStates`와 `inspectBalanceQueues`를 실제 폴더에 호출해 셌다
- 잔여는 세 묶음이다. `workspace-*` 337개(2026-07-16부터 08-18), `ws-0c65a812b078`(09-08), `project-a-73a6bffc3377`(12-07). 사용 중 기록의 저장소 경로는 모두 `/repo`이고 시작 시각은 대부분 `1000`(1970년)이다 — 각 `queue.json` 조회
- 08-14의 38개는 `attach.test.js`가 만드는 시험 자료와 폴더 이름, pid, 시작 시각, 저장소 경로가 같다. `project-a-73a6bffc3377`은 `scheduler.test.js`를 비롯한 여러 시험이 쓰는 고정 경로 `/tmp/example-workspace/project-a`의 폴더 이름이다 — server/worker/attach.test.js:860, server/worker/attach.test.js:996, server/worker/scheduler.test.js:209
- 상태 폴더 경로는 `XDG_STATE_HOME`이 비면 실제 홈으로 정해진다. 경로는 쓸 때마다 다시 계산한다 — server/worker/state-paths.js:26
- 시험 파일들은 정리 단계에서 `XDG_STATE_HOME`을 지운다. 공용 설정은 그 뒤에 임시 경로를 다시 넣는다 — server/worker/attach.test.js:867, server/worker/scheduler.test.js:2206, test/setup-node.js:42
- 그 사이에 늦게 끝난 비동기 작업은 빈 값을 본다. 같은 순서를 흉내 낸 시험 20개에서 빈 상태가 238번 관측됐다 — 저장소 밖 임시 폴더의 재현 시험을 `npm test -- --root <임시 폴더>`로 실행
- 정리 뒤의 늦은 쓰기는 지금도 일어난다. 공용 설정이 넣는 임시 경로에 2026-12-24 04:59자 `project-a-73a6bffc3377/queue.json`이 있고 "실행 중" 기록을 담고 있다 — `$TMPDIR/bdui-test-no-state/bdui` 조회
- 화면 쪽 시험 묶음(jsdom)의 공용 설정에는 상태 폴더 격리가 없다. 이 묶음에도 서버 코드를 실제로 돌리는 시험이 있다 — vitest.config.mjs:26, test/setup-vitest.js:1, app/views/monitor/card-parity-fixture.js:922
- 상태 폴더를 따로 계산하는 서버 코드는 검증 진행 파일 한 곳이다 — server/worker/verification-progress.js:17
- Vitest는 시험 프로세스에 `VITEST=true`를 넣고 자식 프로세스가 이를 물려받는다. 이 저장소에 같은 표시를 보는 코드가 이미 있다 — server/worker/worker-hold-rollout.js:551
- 세 러너 모두 균형 모드가 꺼져 있다. 그래서 지금 영향을 받는 곳은 균형 판정이 아니라 agy의 두 경로(§3 표)다 — `$HOME/.local/state/bdui/limit-policy-settings.json` 조회, server/worker/balance-account.js:19
- 미확인: 2026-12-07의 `project-a-73a6bffc3377`을 쓴 시험이 어느 것인지 — 여러 시험이 같은 경로를 쓰고 실행 기록이 남아 있지 않다. 재현한 것은 새는 틈이고 그 사건 자체는 아니다.
- 미확인: 이 값 때문에 agy 확인이나 재개가 실제로 멈춘 사건 — 서버가 그 판정을 기록하지 않고, 상태 폴더에 `agy_review_launch_unconfirmed` 기록도 없다. 오래 남아 있던 agy 보류는 UI-3drb 배포 뒤 풀렸다.

## 3. 점유 판정

등록되지 않은 상태 폴더의 기록에만 규칙 하나를 더한다. 기록된 시작 시각이 이 기기의 마지막 부팅보다 앞서면 그 실행은 끝난 것으로 보고 세지 않는다. 재부팅을 넘겨 사는 프로세스는 없으므로 이것은 추정이 아니라 종료의 증거다.

- 대상은 시도 기록(`started_at`), 대화 창 기록(`launched_at`), 위임 실행 기록(`started_at`)이다. 기록마다 자기 시작 시각으로 판정한다.
- 부팅 전 시도라도 거기에 딸린 위임 실행은 따로 본다. 큐에 저장된 위임 실행과 별도 감시 기록 모두, 위임 실행이 부팅 뒤에 시작했으면 지금처럼 사용 중으로 센다.
- 시작 시각이 없거나 숫자가 아니면 지금처럼 사용 중으로 센다. 위임 실행도 같다. 부팅 시각을 구하지 못하면 아무 기록도 빼지 않는다.
- 부팅 뒤에 시작한 기록은 러너 이름이 없어도 지금처럼 센다.
- 등록된 저장소, 읽지 못하는 큐 파일과 위임 감시 기록, 종료 기록, 계정 보류를 다루는 방식은 바꾸지 않는다.

- 결정: 기준은 부팅 시각 하나로 한다. "러너 이름이 없음"이나 "등록되지 않음"으로 거르면 살아 있을 수 있는 실행까지 놓친다. 저장소 경로가 `/repo`인지 보는 방법은 시험 자료의 모양에 기댄다.
- 결정: 등록된 저장소에는 이 규칙을 쓰지 않는다. 그 기록은 Worker의 기존 정산이 생존을 직접 확인한다.

받아들이는 한계가 둘 있다. 부팅 뒤에 시작해 비정상으로 끝난 미등록 기록은 다음 재부팅까지 사용 중으로 남는다. 재부팅 뒤 같은 대화 창을 되살린 미등록 실행은 세지 않는다.

점유 값과 상태 폴더를 읽는 곳은 다음과 같다.

| 읽는 곳 | 쓰는 값 | 이 변경의 영향 |
| --- | --- | --- |
| agy 보류의 머신 로그인 확인 — server/worker/provider-health.js:2002 | 사용 중 | 잔여 때문에 걸리던 점유 조건이 풀린다 |
| 머신 로그인 방식 agy 리뷰의 재개 — server/worker/scheduler.js:28580 | 사용 중. 큐의 agy 실행 기록도 직접 읽음 | 잔여 때문에 걸리던 점유 조건이 풀린다. 직접 읽는 검사는 그대로다 |
| Claude·Codex 로그인 균형 — server/index.js:425 | 사용 중, 보류 | 균형 모드를 켜면 쉬는 때에 전환된다. 지금은 꺼져 있다 |
| agy 로그인 균형과 계정이 고정되지 않은 agy 새 실행 — server/worker/agy-active-account.js:944, server/worker/scheduler.js:29543 | 사용 중, 보류 | 위와 같다. 새 실행도 균형 모드를 켰을 때만 이 판정을 거친다 |
| Claude·Codex 새 실행의 계정 선택 — server/worker/scheduler.js:7808 | 보류만 | 없음 |
| agy 사용량 확인의 자체 검사 — server/worker/scheduler.js:7536 | 러너가 agy인 기록만 직접 읽음 | 없음. 잔여에 해당 기록이 없다 |
| 옛 프리셋·실행 기본값의 이전 — server/worker/exec-preset-coordinator.js:669 | 해당 저장소의 큐 원본 | 없음. 큐를 찾는 방식은 바꾸지 않는다 |

## 4. 시험의 상태 폴더 격리

상태 폴더 경로를 정하는 함수 한 곳에서 막는다. Vitest가 도는 프로세스에서 `XDG_STATE_HOME`이 비어 있으면 실제 홈 대신 시스템 임시 폴더 아래의 시험용 경로를 돌려준다. 시험 묶음이 무엇이든, 정리 순서가 어떻든 결과가 같다.

- `XDG_STATE_HOME`에 값이 있으면 지금처럼 그 값을 쓴다. Vitest 밖에서는 규칙이 바뀌지 않는다.
- 검증 진행 파일은 `XDG_STATE_HOME`이 빈 문자열이거나 없을 때 쓰는 기본 경로만 이 함수에서 받는다. 값이 있을 때의 해석은 그대로 둔다. 공백만 있는 값도 지금처럼 그대로 써서, Vitest 밖에서 기존 복구 증거를 찾는 위치가 달라지지 않는다.
- 환경 변수를 새로 짜서 띄운 자식 프로세스에는 `VITEST` 표시가 없다. 그런 시험은 지금처럼 자기 상태 폴더를 직접 넘긴다.

- 결정: 경로 함수에서 막는다. 시험 파일의 정리 코드를 하나씩 고치면 수십 곳을 바꿔야 하고 새 시험이 같은 틈을 다시 만든다. 시험 전체의 `HOME`을 바꾸면 git 신원처럼 홈에 기대는 시험까지 흔든다.
- 결정: 예외를 던지지 않고 시험용 경로를 돌려준다. 늦은 쓰기에서 예외가 나면 관계없는 시험이 간헐적으로 실패한다.

## 5. 잔여 폴더

- 결정: 이 작업은 잔여 폴더를 지우거나 옮기지 않는다. 목표는 §3만으로 채워지고, 되돌릴 수 없는 삭제를 구현과 배포에 묶지 않기 위해서다.
- 사람이 나중에 지우기로 하면 대상은 `workspace-*` 337개와 `ws-0c65a812b078`, `project-a-73a6bffc3377`이다. "등록되지 않음"으로 고르면 안 된다. `beads-2e55f963c1d4`와 `deployment-recovery-b8f2d2d416e7`도 미등록이지만 실제 저장소의 옛 상태다.

## 6. 검증

괄호 안은 구현 전에 실패하는 이유다. "보존"은 지금도 통과하는 검사다.

| 수용 기준 | 확인 |
| --- | --- |
| 미등록 폴더에 부팅 전에 시작한 "실행 중" 기록만 있으면, 러너 이름이 없어도 세 러너 모두 쉬는 것으로 나온다 | `server/worker/balance-runtime.test.js` (사용 중으로 나옴) |
| 미등록 폴더의 부팅 전 대화 창 기록과 부팅 전 위임 실행도 세지 않는다 | `server/worker/balance-runtime.test.js` (사용 중으로 나옴) |
| 부팅 전 시도에 딸린 위임 실행이 부팅 뒤에 시작했거나 시작 시각이 없으면 사용 중이다. 큐에 저장된 기록과 별도 감시 기록에서 각각 확인한다 | `server/worker/balance-runtime.test.js` 보존 |
| 부팅 뒤에 시작한 미등록 기록, 시작 시각이 없는 기록, 부팅 시각을 구하지 못한 경우는 사용 중이다 | `server/worker/balance-runtime.test.js` 보존 |
| 등록된 저장소의 부팅 전 기록, 읽지 못하는 큐 파일은 사용 중이고 미등록 폴더의 계정 보류는 그대로 읽힌다 | `server/worker/balance-runtime.test.js` 보존 |
| 서버 쪽 시험 묶음에서 시험 도중 `XDG_STATE_HOME`을 지워도 상태 폴더가 실제 홈 아래가 아니다 | `server/worker/state-paths.test.js` (실제 홈이 나옴) |
| 화면 쪽 시험 묶음에서 아무 설정 없이도 상태 폴더가 실제 홈 아래가 아니다 | `app/state-home.test.js` 새 파일 (실제 홈이 나옴) |
| `XDG_STATE_HOME`이 비면 검증 진행 파일의 경로도 실제 홈 아래가 아니다 | `server/worker/verification-progress.test.js` 새 파일 (실제 홈이 나옴) |
| `VITEST` 표시가 없으면 검증 진행 파일의 경로는 값이 없을 때, 값이 있을 때, 공백만 있을 때 모두 지금과 같다 | `server/worker/verification-progress.test.js` 보존 |
| `VITEST` 표시가 없으면 기본 경로는 `$HOME/.local/state`이고, `XDG_STATE_HOME`이 있으면 그 값이다 | `server/worker/state-paths.test.js` 보존. 기본 경로 시험은 표시를 지우고 확인하도록 고친다 |
| 전체 시험을 돌린 뒤 실제 상태 폴더에 새 폴더가 생기지 않는다 | 전체 `npm test` 앞뒤로 `ls "$HOME/.local/state/bdui"` 목록 비교 |

부팅 시각은 시험이 값을 넣을 수 있어야 한다. 전체 확인은 `npm run tsc`, `npm run lint`, 변경 파일 `npx prettier --write`, `npm test -- --reporter=dot`이다.

## 7. 착지 뒤 확인

1. 저장소의 `[deploy]` 스크립트가 공유 서버를 다시 시작하고 `/healthz`의 `source_sha`가 병합 커밋인지 확인한다.

중단되면 병합 커밋의 배포 기록에서 이 단계부터 다시 확인한다.

## 결정 (ADR 후보)

- 미등록 상태 폴더의 부팅 전 기록을 점유에서 뺀다. UI-egxdn 설계의 "종료가 확인된 실행은 쉬는 것으로 본다"를 따르고 뒤집지 않는다. 조건 4 불충족: 이유를 판정 함수의 주석 한두 줄로 남길 수 있다 → ADR 아님
- 시험 중에는 상태 폴더 함수가 실제 홈을 돌려주지 않는다. 기본 제외: 한 파일 안의 구현 선택이다 → ADR 아님
