---
scope:
  - server/worker/repo-ops-resolver.js
  - server/worker/repo-operation-coordinator.js
  - server/worker/queue-store.js
  - server/worker/repo-operation-runner
  - server/worker/repo-ops-display.js
  - server/worker/pr-actions.js
  - server/worker/pr-poller.js
  - server/worker/completion-intent.js
  - server/routes/repo-ops-script.js
  - app/views/worker/repo-ops-timeline.js
  - app/views/worker/failure-labels.js
---

# 머지 전 검증에서 마지막 진전 이후의 시간을 재는 Worker (UI-wi8a)

## 목표

dotfiles #837은 단독 검증 중 98%에서 기한에 걸렸다. 저장소가 선택하면 검증이 진행되는 동안 총 실행 시간을 제한하지 않는다. 한 저장소의 다음 검증은 앞 검증의 종료가 확인된 뒤에만 시작한다.

비목표:
- dotfiles 선언 활성화와 테스트 진전 계측은 dotfiles-ygkxn이 맡는다.
- 배포·머지 후 검증, 기존 작업의 보관·재시도 횟수, #837 재실행, 저장소 간 잠금 정책은 범위 밖이다.

## 검증된 전제

기준 커밋은 `f72bc93b13d8389178bc45cc42113041d01520a3`이다.

- 선언 해석기는 모르는 키를 거부하고 스크립트 정보와 함께 제한 시간을 반환한다 — server/worker/repo-ops-resolver.js:71, server/worker/repo-ops-resolver.js:192, server/worker/repo-ops-resolver.js:203
- 최초 실행 대기 표시는 실행 전에 사라지며 재시도는 저장된 기준 커밋을 다시 읽는다 — server/worker/queue-store.js:11890, server/worker/repo-operation-coordinator.js:3857
- 별도 실행 프로세스가 시작 기록을 남기고 고정 시간이 지나면 스크립트 그룹에 종료 신호를 보낸다 — server/worker/repo-operation-runner.js:76, server/worker/repo-operation-runner-child.js:225, server/worker/repo-operation-runner-child.js:265
- 검증 결과를 기다리는 쪽에도 실행 후 한도가 있다 — server/worker/repo-operation-coordinator.js:3987, server/worker/pr-actions.js:2348, server/worker/pr-poller.js:1293
- 실패 카드가 현재 선언의 시간을 사용한다 — app/views/worker/repo-ops-timeline.js:476, app/views/worker/failure-labels.js:331

## 실행과 정지 판정

결정: 이전 기준 커밋의 `[verify]`에서만 `timeout_mode = "progress"`를 선택할 수 있다. 이때 `timeout_ms`가 뜻하는 시간은 시작 또는 마지막 진전부터 다음 진전까지다. 생략 시 기존 기본값을 쓴다. 모드를 생략한 저장소는 원래의 총시간 정책을 따른다. 다른 모드, 잘못된 시간, 배포 섹션에 추가한 모드는 거부한다. 후보 스스로 자신의 검증 시간을 바꿀 수 없다.

결정: dotfiles-ygkxn과 공유하는 진행 통로는 검증 스크립트 전용 파일 설명자 3이다. Worker는 이 모드에서만 `REPO_OPS_VERIFY_PROGRESS_FD=3`과 `REPO_OPS_VERIFY_IDLE_MS`를 전달한다. 스크립트가 실제 단계 전환 또는 새 테스트 완료를 확인해 줄바꿈으로 끝나는 양의 십진수 순번을 쓴다. 실행마다 1로 시작하며 이전보다 큰 안전한 정수만 인정한다. 부분 전송과 여러 줄을 처리하고 한 줄은 최대 16자리로 제한한다. 긴 줄의 뒷부분, 반복·역순·잘못된 값, 표준 출력과 에러, 살아 있다는 신호는 무시한다. 통로가 닫혀도 마지막 기한은 남는다. 신호는 성공 판정에 쓰이지 않는다.

실행 프로세스가 단조 시계로 정지를 판정한다. 기한 이후 도착한 신호는 무효다. 정지 시 종료를 확정하고 스크립트 그룹에 TERM을 보낸 뒤 최대 25초의 정리 시간만 준다. 남은 그룹에는 KILL을 보내고 부모가 먼저 끝나도 정리 결과를 확인한다. 정상 종료와 타이머가 겹쳐도 종료 기록은 한 번만 남긴다. 정지 판정 뒤 exit 0도 시간 초과(124)로 기록한다. 종료를 증명하지 못하면 성공·재실행 허가를 만들지 않는다. 기존 로그 경계에 실행별 모드와 한도를 남기며 본문 출력과 분리한다.

## 대기와 복구

첫 실행, 대기 뒤 출발, 같은 요청의 중복 관찰, 재시도와 재시작에 동일한 기준 커밋의 모드를 적용한다. 작업별 모드와 시간은 대기 표시가 사라져도 재구성 가능해야 한다. 과거 레코드는 기존 의미로 읽는다. 대기 시간은 정지 시간에 포함하지 않는다. Worker 재시작 시 실행 중인 감독 프로세스와 시작 기록을 인계받으며 시계나 예산을 초기화하지 않는다.

자동 머지, 수동 머지, 완료 요청에서 이 모드의 실행 결과에 별도의 총시간 한도를 두지 않는다. 보관으로 중지된 재시도나 기록 소실·대상 변경 시에는 기다리기를 끝내고 미확정으로 돌려준다. 성공 기록과 대상 일치 확인을 통과해야 머지할 수 있다. 실패·정지는 기존 분류와 재시도 한도에 따른다. 같은 대상의 검증은 정리 중에도 대기한다.

선언 조회와 화면에 모드를 전달한다. 실패 설명은 해당 실행에서 확인된 정지 시간을 사용하고 과거 기록에 현재 모드의 의미를 소급하지 않는다. 증거가 부족하면 숫자를 생략한다. 기존 머지 후 호환 실행은 고정 한도를 유지한다.

## Test scope

- `server/worker/repo-ops-resolver.test.js`에서 검증 설정 해석과 이전 기준 고정을 확인한다. 변경 전에는 새 키를 거부한다. 잘못된 선언 거부와 기존 기본값은 보존 검사다.
- `server/worker/repo-operation-runner.integration.test.js`에서 짧은 한도를 여러 번 넘기는 실제 자식, 나뉜 신호, 중복·과대·역순·로그 소음, 통로 종료, TERM을 무시하는 자식과 종료 경합을 검사한다. 현재는 첫 한도에서 종료되며 별도 통로가 없다. 정지 후 그룹 소멸과 종료 기록 한 건을 확인한다.
- `server/worker/repo-operation-coordinator.test.js`와 `repo-operation-store.test.js`에서 가상 시계로 605초를 넘긴 뒤 성공·실패, 대기와 재시작, 자동 재시도와 중복 요청, 보관과 기록 소실을 검사한다. 현재는 관찰이 먼저 끝나거나 모드가 사라진다. 직렬 실행과 기존 재시도 수는 보존 검사다.
- `server/worker/pr-actions.test.js`, `pr-poller.test.js`, `completion-intent.test.js`에서 긴 실행의 최종 결과만 반영하고 미확정이면 머지를 막는지 확인한다. 기존 머지 후 검증과 배포는 보존 검사다.
- `server/worker/repo-ops-display.test.js`, `server/routes/repo-ops-script.test.js`, `app/views/worker/repo-ops-timeline.test.js`에서 새 모드 전달과 과거 기록 구분을 확인한다. 현재는 시간 숫자만 전달한다.
- 전체 확인은 저장소의 `npm run tsc`, `npm run lint`, 변경 파일 Prettier 검사와 `npx vitest run --reporter=dot`를 따른다.

## 착지 뒤 확인

1. Worker가 승인된 머지 커밋의 배포를 완료한다. 배포 기록, 실제 서비스 프로세스 경로와 커밋, HTTP 응답을 확인한다.
2. 세션이 배포본 실행기와 격리된 임시 검증 스크립트로 한도를 넘긴 성공과 정지 종료를 확인한다. 운영 큐와 로그는 읽기만 하며 기존 요청의 시도 수와 보관 상태를 대조한다.
3. 세션이 위 결과를 확인한 뒤 dotfiles-ygkxn을 진행한다. 중단 후에는 마지막 증거가 없는 단계부터 재개한다.

## 경계·후속

| 종류 | 저장소/rig | admission 클래스 | 분할 근거 | 선행(blocked_by) | Bead ID |
| --- | --- | --- | --- | --- | --- |
| 형제 | dotfiles | user_request | 다음 소유자가 선행 수용을 필요로 한다. 배포된 Worker가 신호를 읽어야 설정을 켤 수 있다. | UI-wi8a | dotfiles-ygkxn |

## 결정 (ADR 후보)

- 전제: ADR dotfiles/dotfiles-8lp38 — 머지 전 검증은 이전 기준 커밋에 고정하고 배포는 머지된 대상 선언을 따른다.
- 전제: ADR UI-ny0h — 머지 자격은 기존 검증 결과로 판정한다.
- 검증 진행과 종료 결과를 분리한 통로 — 철회하려면 두 저장소의 실행기와 검증기가 함께 바뀐다. 일반 로그를 쓰면 버퍼링으로 실제 완료를 놓치고 반복 출력이 정지를 가린다. 전용 통로의 구현 비용을 감수한다. 어느 한쪽의 설정만으로 양쪽의 신뢰 경계를 설명하기 어렵다. `summary`: "머지 전 검증의 진행 연장은 이전 기준 커밋의 검증기가 전용 통로로 알린 진전만 인정하고 성공은 종료 결과로 판정한다" → ADR
- 10분 정지 한도와 정리 유예 — 시간 수치는 기본 제외 대상이다 → ADR 아님
