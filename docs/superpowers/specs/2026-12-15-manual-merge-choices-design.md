---
scope:
  - app/views/worker/
  - app/views/monitor/
  - app/styles/
  - app/data/
  - app/protocol.md
  - app/protocol.js
  - server/ws/
  - server/worker/
  - server/e2e/
  - docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md
  - docs/adr/
  - docs/ui-baseline.md
  - AGENTS.md
  - repo-ops/config.toml
---

# PR 카드의 [머지] 하나로 내부 보류와 머지 전 검증을 건너뛰고 병합한다 (UI-ttvg)

## 목표

사용자가 Worker나 모니터의 PR 대기 카드에서 [머지]를 누르면 그 PR을 바로 병합한다. 리뷰·공유 스펙·실행 기록 같은 내부 보류와 머지 전 검증은 이 클릭에서 모두 건너뛴다. 사람이 고르는 머지 버튼은 [머지] 하나뿐이다. GitHub가 막은 PR을 푸는 기존 [충돌 해소 후 머지]·[base 갱신 후 머지]는 머지 방식의 선택이 아니어서 그대로 둔다. 머지 전 검증이 필요하면 사용자가 따로 실행한다. 자동 머지·일괄 머지·대기열 자동 요청은 지금처럼 머지 전 검증과 내부 보류를 거친다. 병합 뒤의 검증·배포·정리도 지금처럼 Worker가 자동으로 실행한다.

비목표:
- 실제 사례 PR(`hermes-ops-8xr` #5, `hermes-ops-3gf` #7)을 병합하거나 승인판을 고치지 않는다.
- 공유 스펙 변경이 작업에 영향을 주는지 판단하는 규칙은 UI-725b가 맡는다.
- 자동 재리뷰, 자동·일괄 머지의 자격, 저장소별 검증·배포 스크립트, GitHub 보호 규칙은 바꾸지 않는다.

## 개정 이력

- r1(0b13ba78): [바로 머지]·[검증 후 머지] 두 버튼에 조건부 [리뷰 후 머지]를 더했다.
- r2(2026-12-17, 사용자 결정): 사람이 누르는 머지 버튼을 [머지] 하나로 줄이고 머지 전 검증을 생략한다. 사용자는 세 질문에 모두 추천안으로 답했다.
  - 병합 뒤 검증·배포·정리는 평소처럼 자동으로 실행한다.
  - 병합 뒤 실패의 재시도 버튼과 건너뛰기 버튼을 모두 유지한다. 취소된 실행에도 건너뛰기를 허용한다.
  - [리뷰 후 머지] 버튼은 없애고 `구현 리뷰 없음` 표시만 남긴다.
- r2 리뷰 반영(astra REVISE): #509 원인 전제를 기록 대조로 바로잡았다. 실제 원인은 세션이 먼저 쓴 `shared_result`와 Worker 근거 문자열의 불일치다. 병합 뒤 첫 검증이 머지 전 취소 기록에 막히지 않게 했다. 건너뛰기를 확정 실패·사용자 취소로 한정했다. 충돌 해소·base 갱신의 기존 흐름을 유지했다. `BEHIND`는 GitHub 거절로만 판정한다. 새 메시지 종류를 확정했다.
- 계기는 `hermes-ops-3gf` PR #7이다. 사용자가 머지 전 검증을 취소하자 카드가 「검증 실패 · 수정 대기」로 남았고 [검증 후 머지]만 보였다. 실패 생략의 대상 판정 `stopped()`는 `op.state === 'failed'`만 받는다. 그래서 취소된 검증(`state: 'cancelled'`)에는 [검증 없이 머지]가 붙지 않았다.

## 다른 도구의 방식

- GitHub merge queue는 관리자에게만 「Merge without waiting for requirements to be met (bypass branch protections)」 체크박스를 준다. 일반 대기열 경로와는 별개의 선택이다 (docs.github.com, merging-a-pull-request-with-a-merge-queue).
- GitLab merge train은 「Merge immediately」를 준다. 비용이 크니 긴급할 때만 쓰라고 경고한다 (docs.gitlab.com/ci/pipelines/merge_trains).
- Graphite·Trunk는 우선순위나 fast-track을 올려도 검사는 다시 돌린다. 검사를 건너뛰려면 GitHub에서 직접 병합해야 한다 (graphite.com/docs/get-started-merge-queue, docs.trunk.io/merge-queue/using-the-queue/emergency-pull-requests). Mergify 문서에서는 우선순위 조정만 확인했고, 바로 병합 버튼은 찾지 못했다 (docs.mergify.com/merge-queue/priority).
- 조사한 문서 어디에도 병합 뒤 배포를 건너뛰는 설정은 나오지 않았다. GitHub·GitLab에서는 실패한 PR을 대기열에서 빼고 다시 넣는다.
- 이 저장소에 적용하면: 사람의 명시적 클릭에만 우회 권한을 주고, 자동 경로는 그대로 두며, 병합 뒤 단계는 평소대로 돈다.

## 검증된 전제

기준 커밋은 `0d0af063835bea14bd4e0069dd41765026b35034`다. 아래 줄 번호는 그 커밋 기준이다.

- 카드의 머지 버튼 하나가 상황마다 다른 라벨을 쓴다: `이어하기 선택`, `정리 재시도`/`배포 재시도`, `충돌 해소 후 머지`, `base 갱신 후 머지`, `리뷰 후 머지`, `검증 후 머지`, `다시 머지`, 기본 `머지` — `app/views/worker/pr-wait-row.js:1889-1905`. 그 조건은 `verify_failed`(1539), `review_after_merge`(1563), `followup_waiting`(1588), `needs_reclick`(1391)이다.
- 머지 전 검증 보류의 배지는 두 가지다. 실행 시작 실패·시간 초과·스크립트 준비 실패는 「검증 실행 실패 · 환경 확인」이다. 그 밖의 사유는 취소를 포함해 「검증 실패 · 수정 대기」다 — `pr-wait-row.js:298-303`. 취소된 검증의 판정 사유는 `repo_operation_cancelled`다 — `server/worker/repo-operation-coordinator.js:5725-5733`. 사용자 취소는 `state: 'cancelled'`, `cancellation_reason: 'user_request'`로 저장되고 `failure` 객체는 없다 — `server/worker/queue-store.js:13142-13156`.
- 실패 한 건 생략은 머지 전(`mergeSkip`)과 병합 뒤(`cleanupSkip`)에 같은 `stopped()`를 쓴다. `stopped()`는 `state === 'failed'`와 `failure` 객체를 요구한다 — `server/worker/pr-failure-skip.js:30-48,57,152`. `cleanupSkip`은 머지 전 검증 기록을 정리 생략 대상에서 뺀다 — `pr-failure-skip.js:90-93`. 정리가 저장된 생략을 소비할 때도 `op.state === 'failed'`만 받는다 — `server/worker/pr-actions.js:3439-3461`. 카드는 실패 생략이 있으면 [검증 없이 머지]·[검증 없이 정리]·[배포 없이 정리]와 [검증 후 머지]·[검증 재시도]·[배포 재시도]를 짝지어 그린다 — `pr-wait-row.js:2286-2345`.
- 검증 실행은 기준 커밋·대상 트리·스크립트로 식별된다. 같은 식별의 실패·취소 기록이 있으면, 사람의 재시도 권한이 없는 한 그 기록을 다시 채택한다 — `server/worker/repo-operation-coordinator.js:2962-3005`. 병합 뒤 검증도 이 경로를 쓴다(`pr-actions.js:3524`). squash 병합에서는 병합 뒤 검증의 기준 커밋(병합 커밋의 부모)과 트리가 머지 전 검증과 같을 수 있다. 그러면 머지 전에 취소한 기록이 병합 뒤 검증의 결과로 채택되고 정리가 멈춘다.
- 두 탭은 같은 `worker-merge-queue-add`를 보낸다. 서버는 단일 대기열에 넣고, 차례가 오면 다시 판정한다 — `app/views/worker/index.js:1287`, `app/views/monitor/index.js:1341`, `server/ws/worker-handlers.js:8923-8960`. 이 처리기는 모르는 필드를 무시한다. 모르는 메시지 종류는 `unknown_type`으로 거절된다 — `server/ws/connection.js:933-940`. 일괄 요청은 `worker-merge-queue-add-all`이다 — `server/ws/worker-handlers.js:9068`.
- 병합 판정은 GitHub의 병합 가능 상태(`CONFLICTING`/`DIRTY`, `BEHIND`)와 리뷰·공유 스펙·검증 보류를 함께 본다. `BEHIND`는 GitHub 상태값을 그대로 `base_behind`로 바꾼 것이다. 저장소가 최신 base를 강제하는지는 따로 판정하지 않는다 — `server/worker/merge-gate.js:361-402`, `server/worker/gh.js:776-778`.
- 충돌 해소와 base 갱신은 기존 요청의 권한과 남은 횟수를 이어받는다. 해소된 PR은 일반 검증·병합 경로로 돌아간다 — `server/worker/merge-queue.js:2124-2128`, UI-ww0z 스펙 §3·§4.
- 열린 해결 대화가 있으면 머지 대기열이 차례를 양보한다 — `server/worker/merge-queue.js:2049`, `server/worker/queue-store.js:5076`(PR #511 사례).
- 병합 뒤 정리는 검증 커밋과 배포 증거를 대조한다(`verify_head_sha_unobserved`, `deployment_unconfirmed`) — `server/worker/pr-actions.js:3485,3890`, `app/views/worker/tile-resolve.js:59`. 배포 미확인은 배포 반영 확인까지 기다린다 — `server/worker/repo-operation-coordinator.js:2515-2545`. 정리가 멈춘 병합 완료 행은 ADR UI-sdcc의 [완료로 내리기]로 사람이 내릴 수 있다.
- 공유 스펙 인수의 검증 근거는 병합 커밋의 부모를 기준으로 한 성공 검증 중 트리가 병합 트리와 같은 기록이다. 검증 단계는 따지지 않는다 — `server/worker/shared-finish.js:87-111`. 실제 PR #509(UI-qrte, squash 병합 `bdc8dce28e`)의 병합 뒤 검증 `dbf0974c…`는 기준 `a9bc75c8`(부모)·트리 `47d61edf`(병합 트리)·PR 커밋 `4133db33`으로 이 조건을 만족한다. 같은 Bead의 배포 `292c29fd…`도 성공했다. 그런데도 정리는 `parent_close`에서 `shared_spec_result`로 멈췄다(보존본 `~/.local/state/bdui/beads-ui-c81f88687c6d/queue.json.backup-UI-qrte-UI-ww0z-direct-merge-1797430226`). 멈춘 지점은 기존 `shared_result` 대조다(`shared-finish.js:265-283`). 직접 병합한 세션이 UI-qrte에 `shared_result`를 먼저 썼다: 같은 `landing`과 `revision`, `verified: true`, `deployed: true`, 근거 문자열은 `verify: 'session:tsc+lint+build+test@4133db33…'`와 `deploy: 'session:run-repo-ops-deploy@bdc8dce2…'`다. Worker 정리가 만든 근거는 `repo-op:dbf0974c…`·`repo-op:292c29fd…`다. 대조는 `previous.deploy === evidence.deploy`와 `previous.verify === evidence.verify`를 요구하므로 거절된다. UI-ww0z(PR #511)도 세션이 쓴 `deploy: 'session:run-repo-ops-deploy@…'`와 Worker 근거가 달라 같은 지점에서 멈췄다.

## 카드의 [머지]

두 탭은 같은 카드 재료와 클릭 처리를 쓴다. PR 대기 카드의 상태 자리(슬롯 1)와 조작 자리(슬롯 6)에 반영하고, 카드 문법 §2·§5.1과 화면 기준표도 함께 고친다.

| 카드 상태 | 지금 | 개정 뒤 |
| --- | --- | --- |
| 병합 가능, 보류 없음 | [머지] → 대기열에서 머지 전 검증 뒤 병합 | [머지] → 바로 병합 |
| 리뷰 보류, 후속 착지 대기 | [리뷰 후 머지] | [머지]. `구현 리뷰 없음` 같은 보류 사유는 본문에 표시만 한다 |
| 공유 스펙 재검토 대기 | 보류 배지, 리뷰 버튼이 섞여 나옴 | [머지] |
| 머지 전 검증 실패·취소·결과 불명 | [검증 후 머지], 실패면 [검증 없이 머지] | [머지] 하나. 배지는 취소를 `검증 취소됨`으로 따로 그리고, 환경 오류는 「검증 실행 실패 · 환경 확인」을 유지한다 |
| 다시 눌러야 하는 행 | [다시 머지] | [머지] |
| base가 뒤처짐(`BEHIND`) | [base 갱신 후 머지] | [머지]. GitHub가 최신 base 요구로 병합을 거절하면 그때 [base 갱신 후 머지]로 바뀐다 |
| GitHub가 충돌로 병합 불가(`CONFLICTING`/`DIRTY`) | [충돌 해소 후 머지] | 그대로. [머지]는 보이지 않는다 |
| 병합 뒤 정리·검증·배포 실패 | [정리 재시도]/[검증 재시도]/[배포 재시도]와 [검증 없이 정리]/[배포 없이 정리] | 그대로. 취소된 실행에도 건너뛰기를 붙인다 |
| 실행 공급자 변경 | [이어하기 선택] | 그대로 |

- [머지]는 Worker가 병합할 수 있는 열린 PR에서만 보인다. 외부 PR은 기존 대상 표시(`머지 ↗ <저장소>`)와 연결 확인을 유지한다.
- 버튼 설명(`title`과 접근 가능한 이름)에 「리뷰·머지 전 검증 없이 바로 병합」을 적는다. 저장소에 자동 배포가 설정돼 있으면 「검증하지 않은 코드가 배포될 수 있음」도 덧붙인다. 확인 창은 띄우지 않는다. 한 번의 명시적 클릭이 곧 선택이다.
- [충돌 해소 후 머지]·[base 갱신 후 머지]는 사람이 고르는 머지 방식이 아니다. GitHub가 그대로는 병합하지 못하는 PR을 푸는 기존 절차다. 라벨과 동작을 바꾸지 않는다. 해소·갱신이 만든 새 커밋은 기존처럼 일반 검증·병합 경로로 돌아간다(UI-ww0z). 사람이 [머지]로 바로 병합하려면 새 커밋에서 [머지]를 다시 누른다. 이전 커밋에 준 [머지] 권한은 새 커밋으로 넘어가지 않는다.
- 진행 중인 리뷰·검증은 강제로 끝내지 않는다. 그 결과를 기다리지도 않는다. 이미 병합을 호출했거나 다른 작업이 브랜치를 바꾸는 중이면 버튼을 잠그고 현재 상태를 보인다.
- 버튼은 공용 `.op-btn`으로 그린다. 좁은 카드에서는 버튼 단위로 줄을 바꾼다.

## 리뷰가 실제로 없는지 표시한다

[리뷰 후 머지]는 없애지만 리뷰 사실은 계속 보인다. 서버는 구현 리뷰, 공유 스펙, 병합 가능 여부를 따로 읽어 두 탭에 준다. 일시적인 조회 실패에서 리뷰가 없다고 추측하지 않는다.

- 구현 리뷰가 필요한 작업에서 실제로 읽은 결과 기록이 없으면 본문에 `구현 리뷰 없음`을 표시한다. 다른 보류가 있어도 가리지 않는다. 기록이 잘못됐거나 현재 커밋에 맞지 않으면 그 이유를 구별해 보인다. 정상 생략과 리뷰 면제 작업에는 누락을 표시하지 않는다.
- 조회 중이면 `리뷰 확인 중`, 조회에 실패하면 확인 실패로 구분한다. 같은 커밋의 확정 사실을 일부만 온 응답으로 지우지 않는다. PR이나 커밋이 바뀌면 이전 판정을 버린다.
- 공유 스펙 보류만으로 리뷰가 없다고 판정하지 않는다. 두 사유가 모두 확인되면 둘 다 표시한다.
- 자동 머지의 커밋당 1회 자동 재리뷰와 그 취소·소진 기록은 그대로다. 사람이 리뷰를 다시 돌리고 싶으면 자동 머지를 켜거나 세션에서 따로 요청한다.

## 요청과 병합 순서

1. 서버가 새 조작의 지원 여부를 두 탭에 알린다. [머지] 요청은 새 메시지 종류 `worker-merge-direct`로 보낸다. 요청에는 작업 공간·이슈·PR 번호·대상 브랜치·PR 커밋·대기열 판본을 담는다. 구형 서버는 이 종류를 `unknown_type`으로 거절한다. 그래서 기존 등록·검증·리뷰를 시작하지 않는다. 탭은 지원 알림이 없으면 [머지] 클릭을 이 요청으로 보내지 않고 연결 문제로 안내한다. 새 서버를 모르는 구형 탭은 지금처럼 `worker-merge-queue-add`를 보내고, 그 요청은 검증을 거친다. 요청 형식과 오류는 `app/protocol.md`와 `app/protocol.js`에 적는다.
2. 서버는 최신 PR을 읽어 대상을 대조한 뒤 선택을 대기열 항목에 저장한다. 클릭을 받는 단계부터 검증과 리뷰를 시작하지 않는다. 바로 병합 권한은 이 요청에만 생긴다. 기존 수동 등록, 레인 요청, 일괄·자동 요청, 과거 저장 기록, 재시작 때 빠진 값에는 생기지 않는다. 모르는 값이나 상충하는 요청은 거절한다.
3. 이미 자동 대기, 후속 대기, 리뷰·검증·공유 설계 보류 중이어도 같은 대상의 새 [머지]를 대기열과 완료 상태에 함께 반영한다. 이전 실행의 늦은 응답이 선택을 덮거나 리뷰를 새로 시작할 수 없다. 같은 요청을 반복해도 자리나 시도 횟수가 늘지 않는다. 취소·보관하면 권한도 회수한다. 다른 PR, 후속 작업, 새 커밋으로는 넘어가지 않는다.
4. 차례가 오면 [머지] 항목은 머지 전 검증, 리뷰·공유 스펙·실행 기록 보류, `base_behind` 같은 내부 판정으로 멈추지 않는다. 최종 대조에서도 같은 선택을 적용한다. 열린 해결 대화가 질문 상태로 남아 있어도 [머지]의 차례를 막지 않는다(PR #511). 대화의 소유는 「병합 뒤」에 적은 대로 정리한다. 이 생략을 통과 기록으로 남기지 않는다. 자동·일괄 요청과 구형 요청은 원래 조건을 그대로 따른다.
5. 호출 직전에 권한이 살아 있고 대상이 그대로인지 확인한다. 대상 저장소·브랜치가 바뀌었거나 작업과 PR의 연결을 확인할 수 없으면 호출하지 않는다. GitHub 병합 요청에는 선택한 커밋을 고정한다. GitHub가 충돌이나 최신 base 요구로 거절하면 [머지] 권한을 회수하고 기존 [충돌 해소 후 머지]·[base 갱신 후 머지]를 보인다. 이 판정은 GitHub의 거절 응답으로 하고, `BEHIND` 상태만으로 미리 막지 않는다. 거절은 PR 커밋별로 완료 상태에 기록한다. 같은 커밋에서는 카드가 [머지] 대신 해당 버튼을 보여, 같은 거절을 되풀이하지 않는다. 커밋이 바뀌면 기록을 버린다. PR 커밋이 바뀌면 새 커밋에서 다시 [머지]를 누르게 한다. 권한 부족, 닫힌 PR, 보호 규칙, 외부 저장소 인계 제약은 우회하지 않는다. 강제 푸시와 관리자 권한은 쓰지 않는다.
6. 요청 결과가 불분명하면 같은 PR이 반영됐는지부터 확인한다. 응답 유실, 재시작, 중복 클릭으로 미확인 호출을 되풀이하지 않는다. `MERGED`와 병합 커밋을 확인한 뒤에만 완료 처리를 시작한다. 이미 병합된 PR은 남은 처리부터 이어간다.

## 병합 이후

- 대기열 기록과 카드에 선택한 방식([머지]), 건너뛴 절차, 실제 병합 결과를 구별해 남긴다. 생략은 그 PR의 머지 전 단계에만 적용한다. 기존 실패를 성공으로 바꾸거나 다른 작업에 검증 결과를 빌려주지 않는다. 여섯 단계 진행 표시(UI-c1qz)에서 머지 전 검증 칸은 `생략`으로 그린다.
- 병합 뒤 저장소의 `[verify]`·`[deploy]`·정리와 외부 대상의 반영 확인은 평소처럼 자동으로 돈다.
- [머지]로 병합한 PR의 첫 병합 뒤 검증은 머지 전 검증의 실패·취소 기록에 막히지 않는다. 같은 식별의 실패·취소 기록이 남아 있으면 [머지] 권한을 사람의 재시도 권한으로 써서 그 기록의 후속 실행을 한 번 만든다(`retry_of`). 재시작·중복 요청·늦은 응답은 이 후속 실행을 다시 만들지 않는다. 기존 재시도 이력과 한도는 그대로 센다. 병합 시점에 머지 전 검증이 아직 돌고 있으면 병합 뒤 검증은 지금처럼 그 실행에 합류한다. 성공하면 그 기록을 쓰고, 실패·취소로 끝나면 같은 규칙으로 후속 실행을 한 번 만든다. 후속 실행이 실패하면 아래의 재시도·건너뛰기 버튼을 따른다.
- PR #509·#511 대응(공유 스펙 인수): 같은 작업에 이미 완료된 `shared_result`가 있으면 Worker 정리는 그 기록을 인수 완료로 받아들인다. 조건은 같은 `revision`과 같은 `landing`, `verified: true`, `deployed: true`, 그리고 `landing`이 대상 base 끝에 포함된 것이다. 이때 Worker 근거와 근거 문자열이 달라도 거절하지 않는다. 먼저 쓴 기록을 덮어쓰지도 않는다. 다른 `landing`이나 `revision`, `verified`·`deployed`가 참이 아닌 기록, 리뷰 갱신(`review`) 조건 불일치는 지금처럼 거절한다. 이 기록이 없을 때는 Worker 근거로 지금처럼 `shared_result`를 쓴다. 병합 뒤 검증 근거를 인정하는 지금의 동작(`shared-finish.js:87-111`)은 보존 검사로 지킨다. 그 밖의 정당한 거절에는 「머지 완료」와 멈춘 조건을 카드에 함께 표시하고 그 단계만 재개한다. 근거 없는 인수·배포 성공은 남기지 않는다.
- PR #511 대응: 직접 병합 뒤 `cleanup_failed`로 멈춘 카드는 사유별로 처리한다. 확정된 실패(`script_failed`)는 [검증 재시도]·[배포 재시도]와 건너뛰기를 보인다. 검증 커밋 미관측(`verify_head_sha_unobserved`)은 재관측한다. 같은 병합 커밋의 성공한 병합 뒤 검증 기록이 있으면 그 기록으로 정리를 잇는다. 배포 미확인(`deployment_unconfirmed`)은 기존 배포 확인 절차를 따른다. 결과 불명인 두 사유에는 건너뛰기를 붙이지 않는다. 그래도 끝나지 않는 병합 완료 행은 ADR UI-sdcc의 [완료로 내리기]로 사람이 내린다.
- 병합이 확인되면 그 Bead의 열린 해결 대화는 소유를 내려놓는다. 대화 자체는 닫지 않고 「병합됨」 상태를 알린다. 이 대화 때문에 병합 뒤 정리가 멈추거나, [폐기] 말고는 카드를 내릴 수 없게 되지 않게 한다.
- 병합 뒤 검증·배포 실패의 [검증 재시도]·[배포 재시도]와 [검증 없이 정리]·[배포 없이 정리]는 유지한다. 생략 대상은 확정된 실패와 사용자 취소(`state: 'cancelled'`, `cancellation_reason: 'user_request'`) 한 건이다. 이 판정은 `pr-failure-skip.js` 한 곳에 두고, 카드 표시·요청 승인·정리 소비(`pr-actions.js`의 `skip_verify`와 배포 생략)가 모두 그 판정을 쓴다. 취소된 검증을 생략하면 검증을 다시 돌리지 않고 배포로 넘어간다. 취소된 배포는 이미 서비스를 바꿨을 수 있다. 그래서 기존 배포 확인(`cancelled:` 보류, `repo-operation-coordinator.js:2515-2545`)이 끝나 결과가 확정된 뒤에만 건너뛰기를 붙인다. 중단·시간 초과·결과 불명은 지금처럼 제외한다. 머지 전 단계의 생략(`mergeSkip`, [검증 없이 머지])은 [머지]가 대신하므로 없앤다.

## 지금과 달라지는 동작 대조

유지돼야 할 동작:
- 자동 머지와 일괄 머지는 같은 PR·커밋에서 머지 전 검증과 리뷰·공유 스펙 보류를 그대로 지킨다. 같은 카드에 [머지]가 보여도 자동 경로는 바로 병합하지 않는다.
- 자동 머지의 커밋당 1회 자동 재리뷰와 그 취소·소진 기록을 유지한다.
- 실제 충돌은 해소 세션으로만 풀린다. GitHub가 거절한 최신 base 요구는 갱신으로만 풀린다. [충돌 해소 후 머지]·[base 갱신 후 머지]는 해소 뒤 기존 권한과 남은 횟수로 일반 검증·병합에 돌아간다(UI-ww0z).
- 최신 base를 강제하지 않는 저장소에서는 `BEHIND` PR도 [머지]로 병합된다.
- 병합 뒤 `[verify]`·`[deploy]`·정리가 자동으로 돌고, 그 재시도·건너뛰기 버튼이 그대로 나온다. 환경 오류 배지 「검증 실행 실패 · 환경 확인」도 그대로다.
- 병합 뒤 검증 근거를 공유 스펙 인수에 인정하는 지금의 동작.
- 구형 탭, 과거 대기열 기록, 레인 요청, 일괄 요청은 바로 병합 권한을 얻지 못한다.

막혀야 할 동작:
- 새 PR 커밋에는 이전 [머지] 권한이 이어지지 않는다. 충돌 해소·base 갱신이 만든 커밋도 같다.
- 권한 부족, 보호 규칙, 닫힌 PR, 대상 저장소·브랜치 불일치는 [머지]로도 넘지 못한다.
- 구형 서버는 [머지] 요청을 거절하고 기존 등록·검증·리뷰를 시작하지 않는다.
- 결과 불명(`verify_head_sha_unobserved`, `deployment_unconfirmed`, 중단, 시간 초과)에는 건너뛰기가 붙지 않는다.

의도적으로 없어지는 동작(사용자 결정):
- 사람이 카드에서 「검증 후 머지」를 고르는 길. 자동 머지가 꺼진 저장소에서 사람이 머지 전 검증을 거쳐 병합하고 싶으면, 같은 저장소의 `repo-ops/script/verify`를 따로 돌리고 [머지]를 누르거나 자동 머지를 잠시 켠다.
- [리뷰 후 머지], [검증 후 머지], [검증 없이 머지], [다시 머지]. 모두 [머지]에 흡수된다.

## Test scope

| 확인할 동작 | 검증과 변경 전 상태 |
| --- | --- |
| 머지 전 상태 전부에서 머지 버튼이 [머지] 하나, 충돌 상태의 [충돌 해소 후 머지] 유지, 병합 뒤 버튼 유지, 여섯 단계 표시의 머지 전 검증 칸 `생략`, 두 탭 일치, 좁은 카드 | `app/views/worker/pr-wait-row.test.js`, `app/views/worker/index.test.js`, `app/views/monitor/index.test.js`, `app/views/monitor/card-parity.test.js`. 지금은 리뷰 보류에 [리뷰 후 머지], 검증 실패에 [검증 후 머지], `BEHIND`에 [base 갱신 후 머지]가 나온다. 폭 320px에서 줄바꿈과 클릭 대상을 확인한다. |
| 검증 취소 카드(`repo_operation_cancelled`)에 `검증 취소됨`과 [머지] 표시, 환경 오류 배지 보존, 같은 상태에서 자동 머지는 보류 유지 | `pr-wait-row.test.js`, `server/worker/auto-merge.test.js`. 지금은 「검증 실패 · 수정 대기」에 [검증 후 머지]만 나온다. |
| 공유 보류와 유효한 리뷰, 실제 누락, 오래된 기록, 조회 실패, 관측 순서 역전, 커밋 교체 | `server/worker/pr-observations.test.js`, `pr-poller.test.js`, `merge-gate.test.js`, `server/ws/worker-handlers.receipt-projection.test.js` |
| `worker-merge-direct` 전달, 구형 서버의 `unknown_type` 거절과 등록·검증·리뷰 호출 0회, 구형 탭 요청은 검증 경로, 잘못된 조합, 다른 저장소·커밋 거절 | `server/ws/worker-handlers.workspace-target.test.js`, `server/worker/attach.test.js`, 탭 쪽은 `app/views/worker/index.test.js`(지원 알림이 없으면 새 요청을 보내지 않음). 구형 서버의 거절은 `server/ws/connection.js:933-940`의 기본 분기로 성립하며 새 검사는 두지 않는다. 지금은 이 메시지 종류가 없다. |
| [머지]에서 검증·리뷰 호출 0회와 지정 커밋 병합, 검증 실패 상태에서 재실행 없이 병합, 일괄 요청은 같은 상태에서 검증, 공유 스펙 변경·외부 PR | `server/worker/pr-actions.test.js`, `shared-spec-merge.test.js`, `merge-queue.test.js`. GitHub 대역으로 병합 호출 수와 지정 커밋을 센다. |
| `BEHIND`에서 [머지]가 지정 커밋으로 병합 요청, GitHub가 최신 base 요구나 충돌로 거절하면 권한 회수 후 같은 커밋에서 기존 갱신·해소 버튼, 해소·갱신 뒤 기존 요청의 검증·병합 복귀와 새 커밋의 우회 거절 | `server/worker/pr-actions.test.js`, `merge-queue.test.js`. 지금은 `BEHIND`에서 갱신부터 한다. |
| 대기 중 선택 변경, 중복·취소·재시작, 늦은 응답, 반영 여부 불명, 열린 해결 대화가 차례를 막지 않음 | `server/worker/queue-store.test.js`, `merge-queue.test.js`, `completion-intent.test.js` |
| squash 병합에서 머지 전 검증 취소 → [머지] → 병합 뒤 검증이 새 후속 실행으로 돌고 배포까지 진행, 진행 중이던 머지 전 검증의 합류와 실패 시 후속 실행 한 번, 재시작·중복 요청에 추가 실행 없음 | `server/worker/pr-actions.test.js`, `server/worker/repo-operation-coordinator.test.js`. 지금은 취소 기록이 채택돼 정리가 멈춘다. |
| 취소된 병합 뒤 검증의 건너뛰기가 표시·승인·소비까지 이어져 검증 재실행 없이 배포, 취소된 배포는 확인이 끝난 뒤에만 건너뛰기, 결과 불명·중단·시간 초과는 건너뛰기 없음 | 새 `server/worker/pr-failure-skip.test.js`, `server/worker/pr-actions.test.js`, `pr-wait-row.test.js`. 지금은 `stopped()`와 `skip_verify`가 취소를 받지 않는다. |
| 세션이 먼저 쓴 완료 `shared_result`(근거 문자열이 다름)가 있을 때 Worker 정리가 `parent_close`를 통과하고 기록을 덮지 않음, 다른 `landing`·`revision`이나 미완료 기록은 계속 거절, 병합 뒤 검증 근거 인정의 보존 | `server/worker/shared-spec-placement.test.js`, `pr-actions.test.js`. UI-qrte 기록의 모양을 옮긴 고정 입력을 쓴다. 지금은 `shared_spec_result`로 멈춘다. |
| #511 사유별 처리: `verify_head_sha_unobserved` 재관측, `deployment_unconfirmed` 확인 대기, 열린 해결 대화의 소유 해제 | `server/worker/pr-actions.test.js`, `queue-store.test.js`, `app/views/worker/tile-resolve.test.js` |
| 보존 검사 | `server/worker/auto-merge.test.js`, `merge-candidates.test.js`, `review-session.test.js`, `server/e2e/worker-flow.test.js`. 자동 재리뷰 1회와 취소·소진, 일괄 등록, 충돌·권한·정리 제약 |

저장소의 지정된 검증 절차로 변경 파일 서식, 타입 검사, 린트, 전체 테스트, 빌드를 확인한다. 실제 사용자 PR에는 검증용 병합 요청을 보내지 않는다.

## 착지 뒤 확인

1. Worker나 병합을 맡은 세션이 병합된 판본의 `[deploy]`를 실행한다. 배포용 작업 폴더의 커밋과 서비스 프로세스 경로·포트·HTTP 응답을 확인한다.
2. 같은 담당자가 공유 서비스에서 두 탭의 버튼과 표시를 읽기 전용으로 확인한다. 실제 보류 PR이 없으면 테스트 대역에 같은 입력을 넣어 대조한다. 배포 전부터 있던 대기 항목에 바로 병합 권한이 생기지 않았는지 확인한다.
3. 중단되면 병합 커밋과 마지막 배포·정리 결과부터 확인하고, 끝나지 않은 단계만 재개한다.

## 결정 (ADR 후보)

- 전제: ADR UI-wgnb — 자동 머지의 커밋당 1회 재리뷰와 취소 기록을 유지한다.
- 전제: ADR UI-wi8a — 진행·생략과 실제 성공을 구분한다.
- 사람이 카드에서 누른 [머지] 하나에만 내부 보류와 머지 전 검증을 건너뛰는 권한을 준다. 그 PR의 그 커밋에만 적용한다. 자동·일괄·레인 요청, 구형 요청, 과거 기록은 지금 자격을 그대로 따른다. 「검증 후 머지」를 사람의 선택지로 남기면 머지 버튼이 둘이 된다. 사용자는 수동 병합에서 검증을 기다리지 않기로 했다. 다른 도구들도 사람의 우회를 별도 경로로 두고 자동 경로는 그대로 둔다. 되돌리려면 두 탭, 요청 형식, 저장·복구, 최종 병합 판정을 함께 바꿔야 해서 한 모듈에 근거를 둘 수 없다. 책임은 이렇게 나눈다: `server/ws/worker-handlers.js`가 `worker-merge-direct`를 받아 대상을 대조한다. `server/worker/queue-store.js`가 권한을 대기열 항목에 저장하고 회수한다. `server/worker/merge-queue.js`가 차례에서 내부 보류를 넘긴다. `server/worker/pr-actions.js`가 호출 직전 대조와 커밋 고정 병합, 병합 뒤 첫 검증의 후속 실행을 맡는다. 이 후보는 UI-q8h7의 수동 등록 자격 한 줄만 뒤집는다. 나머지는 UI-q8h7을 승계한다. ADR을 쓸 때 다음을 다시 적는다. ① GitHub checks·Actions를 읽지 않고, 기준 브랜치와 PR을 합친 일회용 작업 폴더에서 검증한다. ② 성공 응답 뒤에도 `MERGED`를 관측할 때까지 차례를 유지한다. ③ `auto_advance`와 `auto_merge`는 독립이고, 자동 머지는 여러 저장소에 동시에 켤 수 없다. ④ 충돌 해소의 `merge_resolution_wait_seconds`, 횟수 상한, 남은 실행 자리 검사 규칙을 지킨다. 공유 스펙을 병합 직전에 다시 대조하는 일반 경로와 기존 대기열·배포 책임도 이어받는다. `summary`: "사람이 카드에서 누른 [머지]만 내부 보류와 머지 전 검증을 넘어 그 PR을 바로 병합하고 자동·일괄 경로와 나머지 병합 규칙은 유지한다" → ADR, supersede UI-q8h7
- 실패 한 건 생략은 병합 뒤 검증·배포 단계에만 남긴다. 사용자가 취소한 실행에도 생략을 허용한다. 머지 전 단계의 생략은 [머지]가 대신한다. 취소는 사용자의 명시적 중단이라 결과 불명과 다르다. 대안은 취소 뒤에는 재시도만 허용하는 것이었다. 기각한 이유는 사용자가 검증을 멈춘 뜻이 다시 돌리는 것이 아니기 때문이다. 재시도만 남기면 사용자가 멈춘 검증을 다시 기다려야 한다(`hermes-ops-3gf` #7에서 이 때문에 카드가 멈췄다). 결과 불명은 실제 결과가 성공일 수 있어 계속 제외한다. 취소를 받으려면 판정(`pr-failure-skip.js`), 카드 표시(`app/views/worker/pr-wait-row.js`), 요청 승인(`server/ws/worker-handlers.js`), 저장(`queue-store.js`), 정리의 소비(`pr-actions.js`)가 같은 판정을 써야 한다. 그래서 판정 한 곳을 두고 나머지는 그것을 부른다. 나머지는 UI-o4id를 승계한다. ADR을 쓸 때 다시 적는다: 특정 실행·PR·이슈·단계·커밋 대조(`server/worker/pr-failure-skip.js`), 실패한 실행에 이슈별로 남기는 생략 기록(`queue-store.js`), 정리 전 병합 반영 확인, 생략 뒤 배포에 기존 설정 적용, 중단·시간 초과·결과 불명 제외. `summary`: "PR 한 건의 생략은 병합 뒤 검증·배포의 실패나 사용자 취소 한 건에만 적용하고 머지 전 생략은 [머지]로 대신한다" → ADR, supersede UI-o4id
