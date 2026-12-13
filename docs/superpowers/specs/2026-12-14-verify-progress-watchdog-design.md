---
scope:
  - server/worker/repo-ops-resolver.js
  - server/worker/repo-operation-coordinator.js
  - server/worker/queue-store.js
  - server/worker/deploy-lock.js
  - server/worker/repo-operation-runner
  - server/worker/repo-ops-display.js
  - server/worker/pr-actions.js
  - server/worker/pr-poller.js
  - server/worker/completion-intent.js
  - server/routes/repo-ops-script.js
  - server/ws/worker-handlers.js
  - server/ws/worker-handlers.output-tail.test.js
  - app/views/worker/repo-ops-settings.js
  - app/views/worker/repo-ops-timeline.js
  - app/views/worker/failure-labels.js
---

# 검증과 배포에서 마지막 진전 이후의 시간을 재는 Worker (UI-wi8a)

## 목표

dotfiles #837은 단독 검증 중 98%에서 기한에 걸렸다. dotfiles가 선택한 머지 전 검증과 배포 모두 작업이 진행되는 동안 총 실행 시간을 제한하지 않는다. 한 저장소의 다음 검증은 앞 검증의 종료가 확인된 뒤에만 시작한다.

비목표:
- dotfiles 선언 활성화와 검증·배포 진전 계측, 세션용 배포 실행기은 dotfiles-ygkxn이 맡는다.
- 다른 저장소의 설정 전환, 독립 작업(job)·머지 후 호환 검증, 기존 작업의 보관·재시도 횟수, #837 재실행, 저장소 간 잠금 정책은 범위 밖이다.

## 검증된 전제

기준 커밋은 `f72bc93b13d8389178bc45cc42113041d01520a3`이다.

- 선언 해석기는 모르는 키를 거부하고 스크립트 정보와 함께 제한 시간을 반환한다 — server/worker/repo-ops-resolver.js:71, server/worker/repo-ops-resolver.js:192, server/worker/repo-ops-resolver.js:203
- 최초 실행 대기 표시는 실행 전에 사라지며 재시도는 저장된 기준 커밋을 다시 읽는다 — server/worker/queue-store.js:11890, server/worker/repo-operation-coordinator.js:3857
- 별도 실행 프로세스가 시작 기록을 남기고 고정 시간이 지나면 스크립트 그룹에 종료 신호를 보낸다 — server/worker/repo-operation-runner.js:76, server/worker/repo-operation-runner-child.js:225, server/worker/repo-operation-runner-child.js:265
- 검증 결과를 기다리는 쪽에도 실행 후 한도가 있다 — server/worker/repo-operation-coordinator.js:3987, server/worker/pr-actions.js:2348, server/worker/pr-poller.js:1293
- 실패 카드가 현재 선언의 시간을 사용한다 — app/views/worker/repo-ops-timeline.js:476, app/views/worker/failure-labels.js:331
- 배포는 정렬용 잠금을 놓고 작업 트리의 스크립트를 실행한다. 결과 관찰에도 고정 기한이 있다 — server/worker/repo-operation-coordinator.js:2591, server/worker/repo-operation-coordinator.js:2639, server/worker/repo-operation-coordinator.js:4455
- 배포 성공은 정상 종료와 배포 트리 확인이 필요하다. 현재 종료 코드 124는 시간 초과로 분류한 뒤 스크립트 재시도 대상이 될 수 있다 — server/worker/repo-operation-coordinator.js:1784, server/worker/repo-operation-coordinator.js:1858, server/worker/repo-operation-coordinator.js:1336

## 실행과 정지 판정

결정: 이전 기준 커밋의 `[verify]`와 배포 대상 커밋의 `[deploy]`에서 각각 독립적으로 `timeout_mode = "progress"`를 선택할 수 있다. 이때 `timeout_ms`가 뜻하는 시간은 실행 시작(배포 잠금 대기 제외) 또는 마지막 진전부터 다음 진전까지다. 생략 시 기존 기본값을 쓴다. 모드를 생략한 저장소는 원래의 총시간 정책을 따른다. 다른 모드와 잘못된 시간은 거부한다. 후보는 이 선언을 바꿔 자신의 기한을 연장할 수 없다.

결정: 머지 후보 검증(`final_sha` 없는 PR 경로)과 `base_only=true`인 완료 검증에만 검증 진행 모드를 준다. `final_sha=merge_sha`인 머지 후 원장 정리 검증과 롤백용 호환 검증은 기존 총시간을 유지한다. 첫 등록에서 실행 종류를 구분하여 중복·재시도·복원 때도 유지한다. 동일한 검증 증거의 기존 재사용 규칙은 유지한다.

결정: dotfiles-ygkxn과 공유하는 진행 통로는 해당 스크립트 전용 파일 설명자 3이다. Worker는 진행 모드 검증에만 `REPO_OPS_VERIFY_PROGRESS_FD=3`과 `REPO_OPS_VERIFY_IDLE_MS`를 전달하고 배포에는 각각 `REPO_OPS_DEPLOY_PROGRESS_FD=3`, `REPO_OPS_DEPLOY_IDLE_MS`를 사용한다. 스크립트가 실제 단계 전환 또는 새 테스트 완료를 확인해 줄바꿈으로 끝나는 양의 십진수 순번을 쓴다. 실행마다 1로 시작하며 이전보다 큰 안전한 정수만 인정한다. 부분 전송과 여러 줄을 처리하고 한 줄은 최대 16자리로 제한한다. 긴 줄의 뒷부분, 반복·역순·잘못된 값, 표준 출력과 에러, 살아 있다는 신호는 무시한다. 통로가 닫혀도 마지막 기한은 남는다. 신호는 성공 판정에 쓰이지 않는다.

실행 프로세스가 단조 시계로 정지를 판정한다. 기한 이후 도착한 신호는 무효다. 정지 시 시간 초과를 확정하고 스크립트 그룹에 TERM을 보낸 뒤 최대 25초의 정리 시간만 준다. 남은 그룹에는 KILL을 보내고 부모가 먼저 끝나도 정리 결과를 확인한다. 정상 종료와 타이머가 겹쳐도 종료 기록은 한 번만 남긴다. 정지 판정 뒤 exit 0도 시간 초과(124)로 기록하되 원래 종료 결과를 함께 보존한다. 배포 반영 여부는 아래 복구 규칙을 따른다. 실행 시작 기록에 스크립트 그룹과 재사용된 PID를 구분할 실행 식별 정보를 남긴다. KILL 이후 5초 안에 종료를 확인하지 못하거나 감독자가 사라져 그룹 상태가 불명이면 `cleanup_unconfirmed`로 한 번만 기록하고 결과 대기를 끝낸다. 해당 저장소에만 정리 미확인 상태를 영속화해 실행과 재시도를 막고 화면에 표시한다. 재시작 후에도 같은 그룹의 소멸을 확인한 뒤에만 이 차단을 푼다. 식별이 불확실한 프로세스에는 신호를 보내지 않는다. 그동안 다른 저장소의 큐는 진행한다. 기존 로그 경계에 실행별 모드와 한도를 남기며 본문 출력과 분리한다.

## 대기와 복구

첫 실행, 대기 뒤 출발, 같은 요청의 중복 관찰, 재시도와 재시작에 동일한 기준 커밋의 모드를 적용한다. 작업별 모드와 시간은 대기 표시가 사라져도 재구성 가능해야 한다. 과거 레코드는 기존 의미로 읽는다. 대기 시간은 정지 시간에 포함하지 않는다. Worker 재시작 시 실행 중인 감독 프로세스와 시작 기록을 인계받으며 시계나 예산을 초기화하지 않는다.

자동 머지, 수동 머지, 완료 요청에서 이 모드의 실행 결과에 별도의 총시간 한도를 두지 않는다. 보관으로 중지된 재시도나 기록 소실·대상 변경 시에는 기다리기를 끝내고 미확정으로 돌려준다. 성공 기록과 대상 일치 확인을 통과해야 머지할 수 있다. 실패·정지는 기존 분류와 재시도 한도에 따른다. 같은 대상의 검증은 정리 중에도 대기한다.

선언 조회와 설정 화면에 모드를 표시한다. 진행 모드 설정에는 ‘진행 없음’과 간격을 함께 표시한다. Worker가 화면으로 보내는 작업별 데이터에 실행 시점의 모드와 한도를 포함한다. 실패 설명은 해당 실행에서 확인된 정지 시간을 사용하고 과거 기록에 현재 모드의 의미를 소급하지 않는다. 증거가 부족하면 숫자를 생략한다. 기존 머지 후 호환 실행은 고정 한도를 유지한다.

## 배포 진행과 중단

결정: 배포 대상 커밋의 선언을 최초 실행과 재시도, 수동 실행 및 재시작 후 관찰에 적용한다. 설치가 끝나거나 서비스 상태를 확인하는 등 유한한 단계가 전진해야 시간을 갱신한다. 기존 잠금과 정렬 순서를 유지한다. 대기 중 잠금이 바쁘면 진행 모드 배포를 대기 상태에 남기고 내부 잠금을 양보한다. 대기로 실패시키거나 시도 횟수를 쓰지 않는다. 잠금을 얻을 수 없는 실제 오류는 차단한다. 정렬 뒤 배포 스크립트 자체의 잠금 획득을 확인한 후부터 단계별 시간을 잰다. 잠금 전 실행 준비 자체의 정지는 감지한다.

결정: 진행 모드 배포에서만 `REPO_OPS_DEPLOY_PROGRESS_FD=3`과 `REPO_OPS_DEPLOY_IDLE_MS`를 전달한다. 스크립트는 자체 잠금에 실제 경합이 있을 때만 첫 번호 전에 `lock-wait\n`을 한 번 보낸다. 감독자는 이 구간을 작업 시간에서 제외한다. 잠금이 바쁜 동안에만 대기하며, 잠금이 풀린 뒤에도 획득 신호가 없는 정지는 한도 안에 감지한다. 잠금 획득 직후 첫 순번 1을 보내고, 이후에는 유한한 배포 항목을 하나씩 마칠 때만 검증과 같은 형식으로 순번을 높인다. 준비 확인을 반복하는 동안에는 갱신하지 않는다. 잠금 신호의 반복·역순과 검증 통로에 쓴 잠금 신호는 무시한다. 소유자 종료나 통로 단절을 무기한 기다리지 않는다.

배포 결과를 기다리는 자동·수동 경로는 고정 총시간 초과로 결과를 확정하지 않는다. 관찰이 끊기면 같은 작업의 실행·종료 기록을 다시 확인한다. 대상 커밋과 정상 종료, 기존 작업 트리 검사를 모두 통과한 결과만 성공으로 쓴다. 실행 중단이나 시간 초과로 결과가 불분명하면 원래 실행의 종료와 실제 반영 상태를 대조한다. 이미 끝난 작업을 반복하거나 불명확한 배포를 새로 실행하지 않는다. 성공 표식만으로 성공을 확정하지 않는다. 미확정 시 결과 관찰은 끝내고 원인과 해당 대상 커밋을 표시한다. 불명확한 동안에는 자동 재시도와 후속 배포를 대기시키며 확인된 실패에는 기존 정책의 한도와 소비 기록을 적용한다. 종료 코드 75의 조건 대기와 독립 작업의 기존 실행 한도를 유지한다.

## Test scope

- `server/worker/repo-ops-resolver.test.js`에서 검증 설정 해석과 이전 기준 고정을 확인한다. 변경 전에는 새 키를 거부한다. 잘못된 선언 거부와 기존 기본값은 보존 검사다.
- `server/worker/repo-operation-runner.integration.test.js`에서 짧은 한도를 여러 번 넘기는 실제 자식, 나뉜 신호, 중복·과대·역순·로그 소음, 통로 종료, TERM을 무시하는 자식과 종료 경합을 검사한다. 현재는 첫 한도에서 종료되며 별도 통로가 없다. 정지 후 그룹 소멸과 종료 기록 한 건을 확인한다. 소멸을 확인할 수 없는 경우와 감독자 중단도 주입해 같은 저장소만 차단하고 재시작 뒤 해제하는지 확인한다. 현재는 남은 그룹을 구분하지 못한다.
- `server/worker/repo-operation-coordinator.test.js`와 `server/worker/repo-operation-store.test.js`에서 가상 시계로 605초를 넘긴 뒤 성공·실패, 대기와 재시작, 자동 재시도와 중복 요청, 보관과 기록 소실을 검사한다. 현재는 관찰이 먼저 끝나거나 모드가 사라진다. 직렬 실행과 기존 재시도 수는 보존 검사다.
- `server/worker/pr-actions.test.js`, `server/worker/pr-poller.test.js`, `server/worker/completion-intent.test.js`에서 실패·미확정 시 머지를 막는 동작을 보존 검사한다. `server/worker/repo-operation-coordinator.test.js`에서 같은 선언으로 PR·base_only와 머지 후 정리 검증을 호출해 앞의 두 실행만 통로를 받는지 확인한다. 현재는 모두 고정 한도다.
- `server/worker/repo-ops-display.test.js`, `server/routes/repo-ops-script.test.js`, `app/views/worker/repo-ops-timeline.test.js`, `server/ws/worker-handlers.output-tail.test.js`, `app/views/worker/repo-operations.test.js`에서 새 모드 전달과 과거 기록 구분을 확인한다. 현재는 시간 숫자만 전달한다.
- `server/worker/repo-operation-coordinator.test.js`, `server/worker/deploy-lock.test.js`, `server/worker/pr-actions.test.js`에서 배포 잠금 대기, 긴 배포 관찰, 재시작 인계, 마지막 단계 직후 중단과 중복 요청을 검사한다. 현재는 잠금 또는 관찰 기한이 먼저 끝나거나 반영을 확인하지 않고 재시도할 수 있다. 별도 작업, 종료 코드 75와 기존 배포 선언은 보존 검사다.
- `server/worker/repo-operation-runner.integration.test.js`에서 배포 신호와 검증 신호 격리, 잠금 대기 뒤 단계 완료, 정지 종료와 로그 소음을 검사한다. 현재는 배포 진행을 인식하지 못한다.
- 전체 확인은 저장소의 `npm run tsc`, `npm run lint`, 변경 파일 Prettier 검사와 `npx vitest run --reporter=dot`를 따른다.

## 착지 뒤 확인

1. Worker가 승인된 머지 커밋의 배포를 완료한다. 배포 기록, 실제 서비스 프로세스 경로와 커밋, HTTP 응답을 확인한다.
2. UI-wi8a를 맡은 실행 세션이 배포본 실행기와 격리된 임시 검증·배포 스크립트로 한도를 넘긴 성공과 정지 종료를 확인한다. 운영 큐와 로그는 읽기만 하며 기존 요청의 시도 수와 보관 상태를 대조한다.
3. 세션이 위 결과를 확인한 뒤 dotfiles-ygkxn을 진행한다. 중단 후에는 마지막 증거가 없는 단계부터 재개한다.

## 경계·후속

| 종류 | 저장소/rig | admission 클래스 | 분할 근거 | 선행(blocked_by) | Bead ID |
| --- | --- | --- | --- | --- | --- |
| 형제 | dotfiles | user_request | 다음 소유자가 선행 수용을 필요로 한다. 배포된 Worker가 신호를 읽어야 설정을 켤 수 있다. | UI-wi8a | dotfiles-ygkxn |

## 결정 (ADR 후보)

- 전제: ADR dotfiles/dotfiles-8lp38 — 머지 전 검증은 이전 기준 커밋에 고정하고 배포는 머지된 대상 선언을 따른다.
- 전제: ADR UI-ny0h — 머지 자격은 기존 검증 결과로 판정한다.
- 검증·배포 진행과 종료 결과를 분리한 통로 — 철회하려면 두 저장소의 실행기와 검증기가 함께 바뀐다. 일반 로그를 쓰면 버퍼링으로 실제 완료를 놓치고 반복 출력이 정지를 가린다. 전용 통로의 구현 비용을 감수한다. 어느 한쪽의 설정만으로 양쪽의 신뢰 경계를 설명하기 어렵다. `summary`: "검증과 배포의 시간 연장은 각 작업의 기준 커밋이 정한 스크립트가 전용 통로로 알린 진전만 인정하며 성공은 종료 결과와 대상 확인으로 판정한다" → ADR
- 10분 정지 한도와 정리 유예 — 시간 수치는 기본 제외 대상이다 → ADR 아님
