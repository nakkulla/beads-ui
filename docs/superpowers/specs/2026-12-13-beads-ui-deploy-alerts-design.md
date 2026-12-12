---
scope:
  - repo-ops/config.toml
  - repo-ops/script/deploy
  - repo-ops/script/deploy.test.js
  - repo-ops/script/install-health-watch
  - repo-ops/script/install-health-watch.test.js
  - repo-ops/script/health-watch
  - repo-ops/script/health-watch.test.js
  - server/worker/repo-operation-runner-child.js
  - server/worker/repo-operation-runner.integration.test.js
  - server/worker/repo-operation-coordinator.js
  - server/worker/scheduler.js
  - server/worker/completion-intent.js
  - server/worker/auto-advance-restore.js
  - server/worker/notify.js
  - server/app.js
---

# beads-ui 배포·서비스 유지보수 알림

Bead `UI-7x4b`. 기준 `origin/main b9c1fa34844fd45bc6b861e68b33f9e0114b93b1`.

## 목표

정상 배포와 정상 호환 검사 결과는 배포 로그에서 확인한다. Discord는 배포 성공에
딸린 호환성 경고, 최종 배포 실패, 공유 서비스 장애와 장애 뒤 첫 복구에 사용한다.
2026-12-13 Telegram에서 본 Captain Hook의 정상 배포 알림 두 건이 이 작업의 출발점이다.

비목표:

- 공용 Discord 발송 도구와 다른 서비스의 동작 변경.
- dotfiles 직접 실행기가 단독으로 판단하는 실패의 Discord 발송. 이 실패는 세션 결과에 표시된다.
- 외부 SaaS와 다른 호스트의 감시 추가. Mac Studio 전체의 전원·네트워크 단절 탐지는 이 설계의 감시 범위를 벗어난다.
- 실 Discord 발송을 통한 시험, 서비스 고의 중단, 임의의 retry 정책 변경.

## 검증된 전제

- 호환 검사 성공 결과는 이미 로그에 나오며, 성공 문자열만 있어도 정상 알림을 전송한다 — `repo-ops/script/deploy:64–86`, `repo-ops/script/deploy:489–511`, `repo-ops/script/deploy:519–538`, `repo-ops/script/deploy.test.js:491–509`.
- Worker는 수동 배포 최종 실패의 `failure_notice`를 먼저 소비한다. PR 합류 뒤 배포는 completion intent의 첫 종결에서 알리고, 해당 정리를 구동하는 intent가 없으면 정리 중단 알림이 맡는다. Worker가 맡은 quick fix 배포는 착지 실패 알림이 맡는다 — `server/worker/repo-operation-coordinator.js:1038–1113`, `server/worker/completion-intent.js:1312–1449,2350–2439`, `server/worker/scheduler.js:25086–25159`.
- Mac Studio에서 Worker의 배포 스크립트는 OS가 별도 세션으로 시작하며, dotfiles 직접 실행기의 스크립트는 부모의 세션을 이어받는다. 잠금을 잡고 스크립트를 다시 실행할 때는 같은 프로세스가 유지된다 — `server/worker/repo-operation-runner-child.js:233–249`, 설치된 직접 실행기 `run-repo-ops-deploy.py:205–220`, `repo-ops/script/deploy:120–138`. Mac에서 `spawn`의 두 분기로 이 실행 특성을 확인했다. [Node.js 자식 프로세스 문서](https://nodejs.org/api/child_process.html#optionsdetached), [Python subprocess 문서](https://docs.python.org/3/library/subprocess.html#subprocess.Popen).
- 세션 직접 실행기 `run-repo-ops-deploy.py`는 정책·가져오기·워크트리 정렬, 스크립트 실행 제한, 종료 후 읽기 검증을 소유한다. 실패는 JSON 결과와 종료 코드로 보고한다 — 설치된 dotfiles `ea451b7ce58acf51120d596ecc4c82d8e1e20bd0`의 `workflow/scripts/run-repo-ops-deploy.py:143–166,201–254`, `pr-finish/SKILL.md` 배포 절차.
- 배포 스크립트는 재시작 직전에 원자적으로 시작 기록을 쓰고, 종료 결과를 같은 위치에 남긴다. 기존 복원 기능도 이 기록을 읽는다 — `repo-ops/script/deploy:141–175,261–285`, `server/worker/auto-advance-restore.js:120–145`.
- `/healthz`는 서비스 준비 상태에 따라 HTTP 200 또는 503을 내보낸다. 배포는 이 응답에 더해 대상 커밋과 실행 인스턴스까지 확인한다 — `server/app.js:155–169`, `repo-ops/script/deploy:275–297,413–451`.
- Mac Studio에서 관측한 `launchctl list`와 dotfiles의 `src/shell/projectmgr/services/beads-ui.toml` 및 `repo-health.toml`에는 재사용할 공유 서비스 HTTP 감시가 확인되지 않았다. 기존 `repo-health`는 15분마다 Git 기준 브랜치의 차이를 수집한다. 서버 자체의 `keep_alive`는 프로세스 재기동을 담당한다. 미등록 외부 감시의 존재는 확인할 수 있는 설정 범위 밖이다.
- 배포 자동화가 사용하는 배포 스크립트와 제한은 배포 커밋이 선언한다 — `repo-ops/config.toml:23–25`.

## 공개 사례와 선택지

- 서비스 바깥에서 현재의 사용 불가를 관측하고, 배포 기록은 원인 조사에 사용한다. Google SRE의 접근을 따라 이 작업에서도 잘못된 배포 커밋과 현재 서비스의 준비 상태를 독립 판단한다. [Google SRE 모니터링](https://sre.google/sre-book/monitoring-distributed-systems/)
- 장애가 닫히는 순간을 알리고 예정된 중단에서 가짜 복구가 생기지 않도록 한다. [Prometheus Alertmanager Discord 설정](https://prometheus.io/docs/alerting/latest/configuration/#discord_config), [Datadog 예정 작업 중 알림 처리](https://docs.datadoghq.com/monitors/downtimes/)
- 권고는 Mac Studio의 beads-ui 전용 `launchd` 주기 작업이다. 기존 서버와 별도로 실행되어 서버가 응답하지 않을 때도 점검한다. 배포 스크립트 또는 서버 내부에 감시를 두면 배포 사이의 장애 또는 서버 정지 중의 장애를 놓친다. 다른 호스트의 감시는 Mac Studio 자체도 관측할 수 있지만 별도 배치와 연결 설정이 필요하다. [Apple launchd 작업 가이드](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)

## 배포 알림

- 정상 호환 검사 출력과 배포 완료 줄을 로그에 남긴다. 경고가 하나 이상인 성공 배포만 기존 `ops` 채널에 한 건 보낸다. 경고의 이유·영향·할 일을 유지하고 원본 검사 출력은 로그에만 남긴다. 알림 도구 자체의 실패는 원래 종료 상태에 영향을 주지 않는다.
- Worker 수동 배포는 `failure_notice`, PR 뒤 배포는 completion intent 또는 정리 중단 기록, quick fix 배포는 착지 실패 기록을 발송 근거로 유지한다. 재시도 후 성공, 조건 대기, 같은 실패 재조회에는 발송을 추가하지 않는다. 기존 Worker 발송 스위치와 목적지를 따른다.
- 서비스 장애 알림은 별도의 건강 점검 결과에서만 발생한다. 예를 들어 빌드가 실패해도 현재 서비스가 정상이라면 배포 실패만, 배포 결과와 별개로 서비스도 지속해서 응답하지 않으면 두 사건의 관측 근거를 각각 표시한다.

### 세션 직접 실행기 범위

Telegram 답변 「beads-ui 범위 유지」를 적용한다. 배포 스크립트가 검증된 직접 실행에서
종료 결과를 보고할 수 있으면 그 스크립트가 실패 발송을 맡는다. `ops`에 대상 커밋,
실패 단계, 운영자가 확인할 로그를 포함해 한 건 보낸다. 원시 명령 출력이나 환경값은
포함하지 않는다. 스크립트를 시작하지 못한 오류, 스크립트 강제 종료, 바깥 실행기의
종료 후 읽기 오류는 세션의 기존 JSON과 종료 코드에 남는다.

스크립트는 실행 직후 운영체제 세션을 확인한다. Worker가 시작한 배포는 스크립트가
속한 세션의 ID와 스크립트의 프로세스 ID가 같다. 첫 배포를 시작한 구버전 Worker도
같은 방식으로 구분한다. 부모의 세션을 이어받은 직접 실행에서만 스크립트가 실패를
발송한다. 판별에 실패하면 로그에 기록하고 발송을 생략한다. 기존 실행기에는 환경값을
추가하지 않는다. 스크립트의 단일 종료 경계에서 재시작 종료 기록과 발송을 처리한다.
발송 실패와 시간 제한은 원래 배포 종료 코드를 유지한다. 입력과 배포 대상 확인을
통과한 실행만 발송 대상이다.

## 장애와 복구 판정

- 공유 서비스 주소는 배포가 실제 검증한 `/healthz` 주소를 설치 시 고정한다. 15초마다
  제한 시간 5초로 확인한다. 리다이렉트 없이 해당 주소에서 HTTP 200과 JSON
  `ok === true`를 모두 확인하면 정상이다. 접속 실패, 시간 초과, 다른 상태 코드, 응답 형식 오류는 실패 표본이다. 정상 판정의
  배포 SHA 조건은 공유 서비스 건강 판정에는 적용하지 않는다.
- 예정 작업 밖의 연속 실패 3회에서 장애 기록을 열고 장애 알림을 한 번 시도한다.
  유효한 기존 장애 기록이 있을 때 첫 정상 표본을 복구로 기록하고 한 번 시도한다.
  최초 정상, 반복 실패, 반복 정상은 알림을 만들지 않는다.
- 예정된 재시작은 기존 시작 기록과 해당 배포 잠금이 함께 유효한 시간에만 인정한다.
  시작 기록의 시각부터 최대 90초까지만 실패를 유예한다. 이전 실행의 남은 기록,
  해제된 잠금, 종료 기록, 제한 시간 경과는 실패 관측을 재개한다. 유예한 표본은 사고를
  열거나 실패 횟수에 합산하지 않는다. 이미 열린 장애는 예정 작업에 들어가도 유지하여
  최초 정상에서 닫는다. 운영자가 표지 없이 직접 재시작하면 연속 실패 기준을 적용한다.
- 감시 기록은 사용자 전용 상태 디렉터리에 두고 단일 잠금 아래 원자적으로 교체한다.
  프로세스·서비스 재기동 뒤에도 사고와 알림 시도 기록을 이어받는다. 상태를 안전하게
  기록하지 못하면 로그에 남기고 발송을 보류한다. 알림 호출 전에 시도를 기록해 동일 사고가
  재발송되지 않게 한다. 도구 실패·시간 초과는 로그에 기록한다. 이 방식은 사건마다
  호출을 한 번으로 제한하며 Discord 수신 여부는 도구 응답이 있는 범위에서 확인한다.
- 전용 시간 작업은 기존 공유 서버와 같은 `gui/<uid>` 영역에
  `com.beads-ui.health-watch`라는 이름으로 한 건만 등록한다. Worker 배포와
  세션 배포 모두 같은 영역을 사용한다. 실행 파일은 배포 워크트리에서 사용자 상태
  디렉터리의 판본별 경로로 원자적으로 설치한다. 다음 배포에서 워크트리를 정렬하는
  동안에도 마지막으로 등록된 경로를 사용할 수 있다.

## 구현 순서와 확인 방법

1. 정상 완료 기대값을 먼저 바꾼다. `repo-ops/script/deploy.test.js`에서 정상 호환
   검사 출력이 로그에 남고 대역 호출은 0건임을 확인한다. 기준 커밋은 대역을 호출한다.
   복수 경고 한 건, 발송 제한, 경고와 배포 성공 종료 코드의 독립성은 보존 검사다.
2. 직접 실행 실패의 발송 경계와 수동·자동 중복을 고정한다. 기존 Worker 최종 실패
   테스트는 보존 검사다. 직접 실행의 빌드 실패와 재시작 뒤 실패에서 각각 대역 호출
   1건 및 원래 종료 상태를 기대한다. 기준 커밋은 두 경우에 발송하지 않는다. Worker
   재시도 및 같은 사건 재조회에서는 기존 최종 단계만 발송한다. 이전 Worker의 분리
   실행 방식과 직접 실행기의 부모 세션 상속 방식을 재현해, 첫 배포부터 Worker
   스크립트 발송 0건과 직접 스크립트 발송 1건을 확인한다.
3. HTTP 응답·시계·상태 디렉터리·발송 도구를 대역으로 바꿔 감시의 순서를 검증한다.
   최초 정상, 정상 재시작, 잠금 해제·유예 만료, 비정상 응답, 장애 1회와 첫 복구 1회,
   상태 재독해 및 발송 장애를 각각 관측한다. 기준 커밋에는 이 감시 동작이 없다.
4. 배포 테스트에서 설치 작업을 대역으로 실행해 같은 사용자 영역과 전용 경로, 설정
   변경 시 교체 및 중간 실패 후 재실행을 확인한다. 등록은 성공했지만 실제 작업이
   실행되지 않거나 예전 판본의 기록만 남은 경우 배포 실패를 기대한다. 일회 점검이
   기존 장애 기록을 보존하며 발송 대역 호출 0건인지 확인한다. 기준 커밋에는
   감시 등록과 그 실행을 확인하는 단계가 없다. `npm run tsc`,
   `npm run lint`, 변경 파일 Prettier, `npx vitest run --reporter=dot`를 실행한다.
   알림 시험은 격리된 대역에서만 실행한다.

## 착지 뒤 확인

1. 머지된 커밋의 `[deploy]`가 서비스 재시작과 커밋·작업 트리·HTTP 응답을 확인한다.
   이어서 감시 실행 파일을 설치하고, 새 판본과 짧은 만료 시각 및 이번 점검에만 쓰는
   식별자가 든 점검 요청을 저장한다. 상태 잠금은 요청을 기록한 뒤 풀어 감시가
   잡을 수 있게 한다. 같은 판본의 재실행은 기존 장애 기록을 보존한다.
2. `[deploy]`가 `gui/<uid>`에 전용 작업을 등록하거나 기존의 동일한 등록을 재사용한다.
   명령 경로와 주기를 대조한 뒤 `launchctl kickstart`로 실행한다. 작업은 자신의 실행 환경에서
   검사에 필요한 도구 경로와 서비스 응답을 확인한다. 현재 판본의 유효한 점검 요청을
   받은 실행은 장애 상태를 바꾸거나 Discord를 호출하지 않고, 요청과 같은 식별자·
   판본이 담긴 완료 기록을 저장한다. 점검 요청은 정상 검증 직후 제거된다. 배포가
   멈추면 요청이 만료되면서 정기 점검이 재개된다.
3. `[deploy]`가 30초 안에 이번 완료 기록의 정상 판정과 작업의 종료 코드 0을
   확인해야 배포를 완료로 기록한다. 이 설치·확인은 blocking 단계다. 중단 후에는
   같은 커밋의 `[deploy]`가 새 점검 요청으로 전용 작업 한 건을 대조한다. 만료된
   요청과 이전 판본의 기록은 완료 증거로 인정하지 않는다.
4. 운영 증거는 등록 정보·정상 상태 응답·실제 작업의 점검 기록이다. 장애와 복구는
   배포 전 발송 대역을 이용한 격리 시험으로 확인한다.

## 결정 (ADR 후보)

- 없음 — 저장소 전용 배포와 감시의 운영 규칙은 해당 스크립트 및 이 사양에 둔다.
