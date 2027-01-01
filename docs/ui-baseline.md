# 기존 화면의 기능과 응답 시간 기준선

[공유 설계 §2와 T1](superpowers/specs/2026-12-14-parallel-ui-design.md)의 기존판
기록이다. 새 위치는 `/next/`의 두 배치에서 찾아갈 곳이다. 조회 중에는 변경을
전송하지 않는다. 편집과 복귀 절차는
[화면 선택 지침](design-system.md#새-기능의-위치와-복귀)을 따른다.

## 재현 방법

저장소 루트에서 잠금 파일에 맞춰 의존성을 설치한 뒤 실행한다. 도구의 입력은 양의
정수인 아래 네 선택지뿐이다. 호스트·포트·저장소 경로·로그인 입력은 받지 않는다.

```sh
node scripts/ui-baseline.mjs --samples 3 --request-ms 5000 --run-ms 60000 --delay-ms 12
npx vitest run scripts/ui-baseline.test.js --reporter=dot
```

- 기본은 조합당 1회다. `--samples`는 최대 100회다. 각 회차에 저장소 1개와 2개,
  평시와 강제 지연, 첫 접속과 재방문을 조합한 8건을 실행한다. 같은 장비와 Node
  버전, 잠금 파일, 소스 모듈 방식으로 비교한다. 처리량 비교 때는 같은 회차 수와
  지연값을 유지한다.
- 별도 Node 프로세스가 매번 비어 있는 임시 홈에서 실행된다. Node 권한으로 자식
  프로세스와 작업 스레드를 막고 읽기는 코드·패키지와 임시 홈, 쓰기는 임시 홈으로
  한정한다. 새 홈의 Worker 상태·설정·빈 DB 파일만 허용한다. 소켓 연결·수신과
  이름 조회를 차단하며, `bd`와 `worker-url`, 사용량 조회는 외부 호출 직전 고정
  응답으로 받는다. 실제 서버에 접속하는 `ws-latency-probe.mjs`는 이 절차에서
  사용하지 않는다.
- 격리 확인이나 허용 목록이 실패하면 중지한다. 한 요청은 기본 5초까지 허용하며
  실행 프로세스 전체는 기본 60초까지 허용한다. 첫 실패에 종료 코드 1로 끝내고
  재시도하지 않는다. 시간 초과는 결과 미확정이다. `attempts`는 시작한 조합 수,
  `successes`는 끝까지 확인한 조합 수, `timeouts`는 제한에 걸린 조합 수다. 첫
  조합 시작 전에 실행 기한이 지나면 `status=run-timeout`에 세 수는 0이다.
  `unfinished`에서 중단 지점을 찾는다.
- 요청보다 먼저 내부 명령의 제한에 걸려도 즉시 멈춘다.
  `node scripts/ui-baseline.mjs --delay-ms 2150 --run-ms 15000`으로 상태 검사
  명령의 2초 제한을 넘기면 앞선 평시 2건만 집계에 남는다. 세 번째 조합에서
  `status=command-timeout`, `attempts=3`, `successes=2`, `timeouts=1`로
  종료한다.
- 표준 출력 JSON의 `samples`에는 성공한 조합만 담는다. `summary`는 조합별 관측
  수와 중앙값을 담고 구간 표본 20개 이상에서 95백분위를 추가한다. 요청별 구간
  표본 수는 같은 조합에서 발생한 여러 요청과 명령을 포함한다. 기한이 지난 조합의
  일부 구간은 통계에서 제외한다.

## 같은 자료로 관측하는 범위

임시 저장소 alpha와 beta는 같은 판본 7, 긴 제목의 후보 UI-1, 닫힌 UI-2, 실행
중인 UI-3과 같은 실행 ID run-1을 쓴다. 첫 전체 전송 뒤 순번 2를 생략하고 3을
준다. 두 저장소 화면의 자료가 비워지는 기존 동작과, 순번 4의 전체 전송에서
alpha만 session-2로 교체되고 beta는 session-1인 것을 확인한다. 이는 큐
저장소에서 관측한 결과다. 열린 전사 창이 연결 복구 후 멎는지는 미확인이다.

먼저 같은 `/healthz`를 두 번 겹쳐 요청한 뒤 다시 한 번 요청한다. 첫 접속은
생존·호환성 검사 캐시를 비우고 재방문에서는 그대로 둔다. 이 구분은 서버 상태
검사에 적용한다. 두 방문 모두 같은 자료로 화면을 새로 열고 설정을 초기화한다. 첫
방문도 같은 프로세스에서 코드를 불러온 뒤 시작하므로 브라우저의 첫 다운로드
비용은 빠진다. 공통 실행 슬롯은 하나로 고정한다. 평시에는 추가 지연 0ms, 강제
지연에서는 각 명령과 주소 조회의 응답을 기본 12ms 늦춘다. 한 저장소의 연속
조회와 다른 저장소의 동시 조회가 각각 대기 원인을 만든다.

| 화면 관측값     | 같은 프로세스의 단조 시계로 기록한 시점                                                |
| --------------- | -------------------------------------------------------------------------------------- |
| card            | 모니터 저장소 → buildLanes → candidateCard를 거쳐 첫 후보의 전체 제목이 문서에 들어옴  |
| editable        | 연결 저장소의 실행 설정에서 기존 claude 값을 가진 위임 대상 선택기가 편집 가능해짐     |
| saved           | 선택기를 codex로 변경하고 서버가 권한·저장·재조회를 거쳐 한 번만 저장을 확인함         |
| worker, monitor | 연결 저장소와 저장소 경로를 명시한 두 실행 설정 창을 다시 읽고 각각 새 값이 보임       |
| dispatch        | 저장한 기본값을 별도 조회해 스케줄러의 resolveExecProfile이 다음 실행의 codex를 선택함 |

각 시점은 상태 검사 뒤 첫 카드 조립 직전부터의 경과 시간이다. 두 설정 창은 실제
`createExecutionPane`으로 그린다. 두 번째 저장소도 같은 방식으로 처음 읽지만
쓰기는 alpha 한 곳에만 한다. 브라우저 대신 jsdom에서 그리므로 화면에 픽셀이
찍히는 시간과 네트워크 왕복은 빠진다. 다음 실행의 설정 선택까지만 확인하고 실제
모델을 실행하거나 계정을 전환하지 않는다.

### 서버 구간

프로세스 안에서 `observeTimings`를 연결한 동안만 `/healthz`와 저장소 실행
기본값·계정 조회/저장을 기록한다. 기본값은 꺼짐이다. 클라이언트가 보낸 ID와
관계없는 임시 번호 `request`로 한 요청의 사건을 묶는다. `kind`, `phase`, 요청
수신으로부터의 `offset_ms`, 해당 구간의 `duration_ms`, `result` 외에 입력이나
출력은 수집하지 않는다. 원본 명령, 경로, 주소, 계정, 이슈 제목, 로그와 오류
문구도 남기지 않는다.

- `receive`는 서버가 요청을 받아 분류하기까지, `submit`은 응답을 직렬화해 전송
  경계에 넘기기까지다. 서버 경과 시간은 제출 구간의 시작 위치와 그 구간의 길이로
  읽는다.
- `lane`은 같은 저장소의 앞 명령 대기, `slot`은 공통 실행 자리 대기, `command`는
  명령 시작부터 종료까지, `decode`는 출력 해석, `address`는 Worker 주소 조회다.
  한 저장에서는 여러 명령이 잡힌다.
- `version`과 `list` 뒤에 붙는 `new`, `join`, `cache`는 각각 새 검사, 진행 중
  검사 합류, 기존 결과 재사용이다. `worker`는 Worker 상태를 읽는 구간이다. 검사
  시간에는 그 안의 명령 대기가 들어가며 동시 요청도 겹친다. 구간을 더해서 전체
  시간을 만들지 않는다.

## 재현 기록

이 작업 트리의 소스 모듈을 macOS arm64, Node v24.11.1에서 위 명령으로 실행했다.
24건을 시도해 24건이 끝났고 시간 초과는 0건이었다. 아래 단위는 ms다. 각 행은 3회
중앙값이다. 숫자는 이 환경의 관측값이며 배포판의 지연 보장값으로 쓰지 않는다.

| 저장소 수 / 부하 / 방문 | 첫 카드 | 편집 가능 | 저장 확인 | Worker 표시 | 모니터 표시 | 다음 실행 선택 |
| ----------------------- | ------- | --------- | --------- | ----------- | ----------- | -------------- |
| 1/normal/first          | 0.76    | 7.23      | 20.07     | 29.05       | 33.60       | 35.16          |
| 1/normal/return         | 0.54    | 6.78      | 19.24     | 26.75       | 31.60       | 33.30          |
| 1/delayed/first         | 0.66    | 32.22     | 114.38    | 145.07      | 173.85      | 186.67         |
| 1/delayed/return        | 0.56    | 29.80     | 112.87    | 145.57      | 171.96      | 184.52         |
| 2/normal/first          | 0.70    | 7.22      | 21.64     | 28.81       | 33.02       | 34.65          |
| 2/normal/return         | 0.56    | 6.54      | 22.22     | 29.55       | 33.72       | 35.15          |
| 2/delayed/first         | 0.66    | 31.17     | 137.13    | 171.00      | 198.16      | 210.97         |
| 2/delayed/return        | 0.60    | 31.18     | 140.88    | 171.53      | 198.43      | 212.91         |

대기가 특정 요청에만 생기므로 같은 방문에서 `get-session-defaults` 각각의 구간
중 가장 긴 시간을 뽑아 3회 중앙값을 냈다. JSON의 `samples[].events`를 `kind`와
`phase`로 거른 뒤 `duration_ms`의 최댓값을 회차별로 구하면 된다. `summary`는
대기 없이 지나간 요청까지 모두 포함하므로 다른 통계다.

| 저장소 수 / 부하 / 방문 | 저장소 대기 | 슬롯 대기 | 명령  | 해석 | 주소 조회 | 제출 |
| ----------------------- | ----------- | --------- | ----- | ---- | --------- | ---- |
| 1/normal/first          | 3.50        | 0.01      | 3.23  | 0.17 | 1.71      | 0.01 |
| 1/normal/return         | 3.00        | 0.02      | 3.22  | 0.15 | 1.56      | 0.01 |
| 1/delayed/first         | 28.36       | 0.01      | 14.17 | 0.19 | 14.50     | 0.01 |
| 1/delayed/return        | 28.13       | 0.01      | 13.94 | 0.19 | 14.46     | 0.01 |
| 2/normal/first          | 6.49        | 2.81      | 2.93  | 0.12 | 3.63      | 0.01 |
| 2/normal/return         | 6.08        | 2.55      | 3.12  | 0.14 | 3.71      | 0.01 |
| 2/delayed/first         | 40.33       | 13.00     | 14.14 | 0.19 | 14.45     | 0.01 |
| 2/delayed/return        | 40.24       | 13.17     | 14.29 | 0.19 | 14.45     | 0.01 |

강제 지연 첫 접속에서 공통 슬롯의 대기는 한 곳일 때 0.01ms, 두 곳일 때
13.00ms였다. 한 곳에서도 저장소 대기는 28.36ms였다. 두 대기를 서로 구별할 수
있음을 확인했다.

## 기능 장부

### 모니터 자동화 보존 검사

기존판과 두 배치의 모니터 상단에서 **자동화 설정**과 **검증·배포**로 들어간다.
기존 조작은 아래 장부의 검사로, 추가 경로는 다음 검사로 대조한다.

- B12·B13·B14의 예약, 자동 진행과 자동 머지는 기존 상단 조작과 저장소 카드에
  남는다. `app/views/monitor/index.test.js`의
  `chains selected changes on each returned revision and keeps individual exceptions`는
  선택한 작업만 보내는지 확인한다.
- E03의 저장소 설정과 수동 실행은 기존 창과 검증·배포 행에서 연다.
  `app/views/monitor/index.test.js`의
  `prioritizes a current hold even after a successful verification`,
  `searches beyond the attention filter and preserves the open repository across refresh`,
  `shares a pending verification with the settings panel`로 확인한다.
- E07의 대화 자동 기동은 세션 설정에서만 바꾼다. 모니터는 기동이 꺼진 이유를
  알린다. `app/views/monitor/index.test.js`의
  `counts only declared automation targets including idle and unknown settings`,
  `locks stale and read-only settings including a preview until work mode`와
  `server/ws/monitor-handlers.test.js`의
  `keeps repo operation controls for an idle workspace`로 확인한다.

### 작업 중 생긴 선행·후속 보존 검사

추가된 표시와 버튼은 기존 자리에 있다. 장부의 행은 그대로이고 다음 검사로
대조한다.

- E03 저장소 탭의 세 버튼은 각자의 값만 저장한다.
  `app/views/settings-dialog/repo-pane.test.js`의
  `writes only the queue value from the first switch`,
  `shows the latest value after a conflict without sending again`,
  `shows what one re-read found after a lost reply`로 확인한다.
- B01·B04는 소유자가 확인된 대표만 열고 닫으면 보드로 돌아온다. E04의
  `↩ 선행·후속 칩`은 연결된 저장소만 바꾼다. 설정을 닫으면 같은 보드가 보인다.
- B01·B04의 `↩ 선행 <ID>`·`↩ 후속 <ID>`, 의존성 칩의 `📥`와 기다리는 작업 문장은
  두 탭이 같다. `app/views/monitor/card-parity-candidates.test.js`의
  `says what each one is to its source in every lane of both tabs`,
  `asks a person to queue a small prerequisite on both cards of both tabs`,
  `shows a kept window what it waits for, the same on both tabs`로 확인한다.

### 장부 읽는 법

W는 `/#/worker`, M은 `/#/monitor`, G는 두 화면 중 진입한 쪽이다. I는 현재
저장소에서 `/#/worker?issue=UI-1`처럼 열거나 G 위에 띄운 이슈 상세다. S는 G에서
연 설정 창이다. 복귀 열의 G는 처음 들어온 탭과 저장소로 돌아가고, I와 S는 원래
창으로 돌아간다는 뜻이다. 다른 해시는 같은 호스트의 루트 뒤에 붙인다. 조작
권한은 현재 제품의 상태·대상·판본·확인 조건을 따른다.

마지막 열은 매번 같은 입력을 쓰는 기존 검사의 파일과 정확한 이름이다. 한 행의
대표 동작을 고정하는 검사이며 해당 파일에는 경계 조건 검사도 있다. 위 T1 검사는
장부의 모든 ID와 검사 이름이 연결되는지 확인한다. 실제 동작은 아래 명령으로
장부에 연결된 검사 파일을 실행해 대조한다.

```sh
npx vitest run --reporter=dot $(awk -F'`' '/^\| [A-F][0-9][0-9] / {print $2}' docs/ui-baseline.md | sort -u)
```

과거 장애의 CPU 포화 여부와 PR 누락 전체가 보관 때문인지는 이 측정으로 판단할 수
없다. 네트워크 재접속과 실제 장애의 인과관계도 별도 재현이 필요하다.

### 접속과 목록

| ID  | 진입 주소와 기능  | 대상                  | 표시 조건과 권한            | 성공                      | 실패·제한                      | 새 위치 (작업)      | 복귀 | 보존 검사                                                                                                          |
| --- | ----------------- | --------------------- | --------------------------- | ------------------------- | ------------------------------ | ------------------- | ---- | ------------------------------------------------------------------------------------------------------------------ |
| A01 | W 프로젝트 선택   | 현재·다른 저장소      | 사용 가능 목록에 있는 대상  | 저장했던 선택 복원        | 사라지거나 숨긴 선택 제외      | 보드 저장소 선택    | W    | `app/main.workspace-default.test.js` restores the saved workspace over the configured default                      |
| A02 | M 프로젝트 선택   | 한 곳 또는 전체       | 보이는 저장소 타일          | 선택한 곳만 강조          | 같은 타일을 다시 누르면 전체   | 보드 범위           | M    | `app/views/monitor/deck.test.js` reports the clicked repo and marks only that tile                                 |
| A03 | G 프로젝트 관리   | 표시 목록             | 관리 창에서 선택 가능       | 체크 상태 전송            | 현재 저장소는 선택기에서 유지  | 저장소 목록 관리    | G    | `app/views/workspace-picker.test.js` toggling a checkbox calls onWorkspaceVisibilityChange with the new visibility |
| A04 | G Git Pull        | 연결 저장소           | 진행 중에는 중복 금지       | 갱신 결과 표시            | 충돌·사용 중을 구분            | 저장소 작업         | G    | `app/main.workspace-git-pull.test.js` shows error on rebase_conflict reject                                        |
| A05 | W 이슈 생성       | 연결 저장소           | 헤더 또는 Ctrl+N, 제목 필수 | 생성 요청                 | 실패하면 입력 유지             | 보드 새 이슈        | W    | `app/main.new-issue.test.js` submit dispatches create-issue                                                        |
| A06 | M 생성 제한       | 여러 저장소           | 헤더 생성 버튼 없음         | 단축키로도 전송 없음      | 선택 후 W에서 생성             | 단일 저장소 새 이슈 | M    | `app/main.new-issue.test.js` ignores Ctrl+N on the monitor tab                                                     |
| A07 | I 제목·본문 편집  | 선택 이슈             | 연필로 필드를 열고 저장     | 필드별 변경 전송          | 거부 시 오류 확인              | 상세 편집           | I    | `app/views/detail-panel/index.test.js` title pencil opens an input; save sends edit-text title                     |
| A08 | G 검색            | 현재 또는 표시 저장소 | 검색어 입력                 | 이슈와 저장소를 함께 열기 | 늦은 응답 무시, 일부 실패 표시 | 보드 검색           | G    | `app/views/worker/issue-search.test.js` opens the clicked result with its id and repository                        |
| A09 | G 정렬            | 후보 목록             | 정렬 기준 선택              | 스펙·생성·수정·병목 순서  | 잘못된 기준은 기본 정렬        | 보기 정렬           | G    | `app/views/worker/candidate-sort.test.js` offers exactly the four presets, spec first                              |
| A10 | G 필터            | 후보·레인             | 착수 가능 여부와 속성       | 일치 후보로 범위 축소     | 자료가 없는 속성은 별도 처리   | 보기 필터           | G    | `app/views/monitor/index.test.js` filters by readiness from the segment                                            |
| A11 | W 완료 기간       | 연결 저장소           | 기간 변경 가능              | 닫힌 이슈 다시 구독       | 전체 선택은 기간 조건 해제     | 완료 레인 기간      | W    | `app/main.closed-range.e2e.test.js` Worker range change re-subscribes its own closed store                         |
| A12 | M 완료 기간       | 보이는 저장소         | 기간 선택                   | 저장된 기간 복원          | 기본 기간으로 복구 가능        | 완료 레인 기간      | M    | `app/main.monitor.e2e.test.js` restores the persisted period on a fresh mount                                      |
| A13 | G 단축키와 도움말 | 브라우저              | 헤더 또는 입력 밖의 ?       | 범례 열기                 | 다른 대화창이 열렸으면 무시    | 도움말              | G    | `app/main.help.test.js` ? key stays quiet while another dialog is open                                             |
| A14 | G 테마            | 브라우저              | 테마 전환 가능              | 어두운 테마 저장          | 밝은 테마로 복원 가능          | 개인 보기           | G    | `app/main.theme.test.js` sets dark data-theme and persists preference                                              |
| A15 | W 본문 편집       | 열린 이슈             | 설명 연필과 저장            | 본문 변경 전송            | 요청 실패 시 오류 확인         | 상세 본문           | I    | `app/views/detail-panel/index.test.js` description pencil opens a textarea; save sends edit-text description       |

### 대기열과 배치

B04의 PR 대기 사유에는 확인된 생성 출처와 후속 이슈 칩을 표시한다. 좁은 폭에서는
줄을 바꾸고, 대상이 확인된 칩에서만 상세를 연다. 닫으면 기존 보드로 돌아간다.
`app/views/monitor/card-parity.test.js`의
`shows verification follow-ups on both tabs`로 확인한다.

B04의 완료 카드에는 제목 아래에 선행과 열린 후속을 표시한다. 파생 관계를
구분하고 좁은 카드에서는 줄을 바꾼다. 확인된 저장소의 상세를 닫으면 보드로
돌아간다. `app/views/monitor/card-parity.test.js`의
`shows completion relationships on both tabs`로 확인한다.

| ID  | 진입 주소와 기능     | 대상                    | 표시 조건과 권한            | 성공                             | 실패·제한                               | 새 위치 (작업)      | 복귀          | 보존 검사                                                                                                                                    |
| --- | -------------------- | ----------------------- | --------------------------- | -------------------------------- | --------------------------------------- | ------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| B01 | G 후보               | 열린 이슈               | 착수 조건과 차단 근거       | 두 탭에 같은 칩·버튼             | 근거 없는 조작 생략                     | 후보 레인           | G             | `app/views/monitor/card-parity.test.js` draws the same chips, badges and buttons for every bead both tabs show                               |
| B02 | G 보류               | 보류 이슈               | 보류 목록 열기              | 양쪽 보류 목록에 표시            | PR 대기와 중복하지 않음                 | 보류 목록           | G             | `app/views/monitor/card-parity.test.js` moves a deferred PR row from PR 대기 to 보류 on both tabs (UI-0d9i §3.4)                             |
| B03 | G 되살리기           | 보류 이슈               | 가능한 카드만               | 대상 저장소에서 복귀 절차        | 다른 대상에 전송하지 않음               | 보류 카드           | G             | `app/views/monitor/index.test.js` opens revival in the deferred card’s workspace                                                             |
| B04 | G 의존성             | 선행 이슈               | 소유 저장소가 확인되면 열기 | 소유 저장소를 따라 이동          | 소유자 미상은 표시만                    | 의존성 칩           | G             | `app/views/worker/queue-blockers.test.js` carries the owning workspace of a foreign blocker                                                  |
| B05 | G 경로 충돌          | 한 저장소의 대기 쌍     | 선언된 작업 범위끼리 비교   | 서로의 겹친 경로 표시            | 범위 없으면 추정 생략                   | 충돌 칩             | G             | `app/views/worker/queue-overlaps.test.js` derives pairwise chips in both directions with colliding prefixes                                  |
| B06 | G 병렬 배치          | 선택 후보               | 해당 저장소의 빈자리와 판본 | 병렬 대기 끝에 추가              | 자리가 바뀌면 중지                      | 배치 미리보기       | G             | `app/views/worker/placement-preview.test.js` sends the candidate to the parallel waiting end on [전체 적용]                                  |
| B07 | G 직렬 배치          | 같은 파일을 바꾸는 후보 | 같은 저장소에서 위치 확인   | 한 직렬 레인에 묶음 배치         | 다른 저장소 레인 거절                   | 배치 미리보기       | G             | `app/views/worker/placement-preview.test.js` recommends two fixed-only same-file candidates into one serial lane in one bundle send          |
| B08 | M 재배치             | 선택한 저장소별 대기열  | 대기 카드도 포함 가능       | 해제한 대기는 기존 자리에 고정   | 저장소별 적용 결과 구분                 | 전체 배치안         | M             | `app/views/monitor/placement-panel.test.js` fixes an unchecked waiting card at its current lane and index                                    |
| B09 | G 드래그             | 대기 행                 | 같은 저장소에 놓기          | 놓은 순서로 변경                 | 다른 저장소로 놓기 거절                 | 대기 레인           | G             | `app/views/worker/lane-drag.test.js` reorders a row to the queue index of the row it lands on                                                |
| B10 | G 터치               | 후보·대기 행            | 350ms 길게 누른 뒤 이동     | 놓은 직렬 레인에 배치            | 먼저 움직이면 스크롤                    | 대기 레인           | G             | `app/views/worker/lane-drag.test.js` places a long-pressed row on the serial lane it is dropped on                                           |
| B11 | M 배치 전략          | 저장소 하나             | 빈 저장소도 선택 가능       | 선택한 곳에만 저장               | 대기열·레인 수는 그대로                 | 저장소 배치 설정    | M             | `app/views/monitor/placement-panel.test.js` saves only the selected empty repository strategy                                                |
| B12 | M 일회 예약          | 일괄 자동 진행          | 지원 서버에서 시각 입력     | 예정 시각 표시, 개별 취소        | 빈 예약은 전송하지 않음                 | 자동 진행 예약      | M             | `app/views/monitor/deck.test.js` shows the pending schedule chip and cancels it from its ✕                                                   |
| B13 | G 자동 진행          | 저장소 판본             | 진행 스위치 사용            | 저장소별 전환                    | 일괄 전환 전 예약 취소 실패 시 중단     | 빠른 설정 자동 진행 | G             | `app/views/monitor/deck.test.js` leaves every repo alone when the schedule cancel fails                                                      |
| B14 | G 자동 머지          | 저장소 판본             | 머지 스위치 사용            | 진행과 별도로 켜고 끔            | 진행 예약을 취소하지 않음               | 빠른 설정 자동 머지 | G             | `app/views/monitor/deck.test.js` keeps the schedule when only the merge bulk toggle is clicked                                               |
| B15 | G 공유 설계 원본     | 그룹의 원래 이슈·검토판 | 등록된 원본과 경로 확인     | 승인한 파일 읽기                 | 경로·판본 불일치 시 거절                | 공유 설계 칩        | G             | `server/worker/shared-spec.test.js` reads the approved unregistered Git blob through an alias and ignores the work tree                      |
| B16 | G 배치 대상 확인     | 공유 설계 대상          | 저장소별 직렬 레인 확인     | 대상과 제외 사유 구분            | 보류 대상은 배치하지 않음               | 공유 설계 배치      | G             | `server/worker/shared-spec-placement.test.js` excludes a held issue and does not adopt an unrelated placement after timeout                  |
| B17 | G 남은 대상 재개     | 기존 배치 요청          | 저장한 요청과 선택 사용     | 기존 배치 확인 후 남은 대상 처리 | 응답 유실·중복 재개에도 철회 유지       | 공유 설계 배치      | G             | `server/worker/shared-spec-placement.test.js` reconciles lost placement responses after restart and preserves withdrawal on duplicate resume |
| B18 | G 독립 스위치        | 해당 저장소             | 자동 진행 상태 변경         | 진행만 끔                        | 머지 설정과 이미 등록된 머지 보존       | 빠른 설정 스위치    | G             | `server/worker/queue-store.test.js` keeps auto merge and every merge entry when turning auto advance off                                     |
| B19 | G 저장소 대기 비우기 | 병렬·직렬 출발 전 대기  | draggable 행 1건 이상       | 확인한 목록만 빼고 건수 표시     | 충돌 시 같은 목록 한 번 재전송          | W 대기·M 묶음 머리  | G 후보 재배치 | `app/views/worker/index.test.js` retries clearing only the confirmed queue once after conflict                                               |
| B20 | M 전체 비우기        | 보이는 저장소 대기      | B19 대상 1건 이상           | 한 번 확인 후 저장소별 순차 처리 | 거절·연결 실패도 저장소별 알림          | M 대기 머리         | G 후보 재배치 | `app/views/monitor/index.test.js` clears confirmed queues across repositories despite a failed request                                       |
| B21 | G 레인 변경          | 대기·실행·새 후속       | 기존 작업 1건 이상 선택     | 목적지와 순서 확인 후 한 번 적용 | 사유·최신 자리 표시, 재전송 없음        | W 대기·M 묶음 머리  | 원래 버튼     | `app/views/monitor/relocation.test.js` shows the same relocation in both boards                                                              |
| B22 | G 총괄 배정          | 후보·대기·실행·완료     | 선택 근거나 실행 기록       | 예정·요청과 항목별 근거 표시     | 미확정은 배정 중, 과거 근거 없으면 생략 | 실행 정보 줄 5b     | 같은 카드     | `app/views/monitor/card-parity.test.js` shows the recorded controller request in both running cards                                          |
| B23 | G 리뷰 선택          | 두 탭의 공통 카드       | 현재 판본·회차와 일치       | 선택과 판정 근거 열기            | 확인할 수 없는 단계 생략                | 실행 정보 줄 5b     | 같은 카드     | `app/views/monitor/card-parity.test.js` shows the same current review choice on both boards                                                  |

두 비우기 버튼은 큐 스냅샷의 `queue`와 `serial_lanes`에서 대기 행을 계산한다.
390px에서도 머리줄은 버튼이 보이도록 줄바꿈한다.

### 세션과 실행

| ID  | 진입 주소와 기능 | 대상                  | 표시 조건과 권한             | 성공                       | 실패·제한                               | 새 위치 (작업)      | 복귀 | 보존 검사                                                                                                          |
| --- | ---------------- | --------------------- | ---------------------------- | -------------------------- | --------------------------------------- | ------------------- | ---- | ------------------------------------------------------------------------------------------------------------------ |
| C01 | G 직접 세션      | 진행 중 세션          | 실행과 겹치지 않는 같은 이슈 | 세션 타일에서 기록 열기    | 실행 수에 중복 산입하지 않음            | 세션 레인           | G    | `app/views/worker/index.test.js` opens the session transcript from a session tile like the monitor does            |
| C02 | G Worker 실행    | 대기 이슈             | 지금 시작 가능할 때          | 선택 이슈 즉시 시작 요청   | 거절 근거가 있으면 대기                 | 대기 카드 지금 시작 | G    | `app/views/worker/index.test.js` starts a gated row now even after its grace has passed                            |
| C03 | G 위임           | 해당 실행의 하위 실행 | 관측한 실행만                | 진행 중과 종료 위임 구분   | 자료 없으면 위임 줄 생략                | 실행 카드 위임      | G    | `app/views/worker/running-grid.test.js` spells out live delegations and folds finished ones into one chip          |
| C04 | G 실행 계정      | 실행 재개 대상        | 계정 선택이 필요할 때        | 선택한 계정으로 진행       | 미확정이면 확인 차단                    | 실행 계정 선택      | G    | `app/views/worker/index.test.js` blocks confirmation until an unresolved account is chosen                         |
| C05 | G 사용자 답변    | 답변 대기 후보        | 대기 근거 표시               | 답변할 세션 확인           | 답변 전 배치 거절                       | 답변 대기 카드      | G    | `app/views/worker/index.test.js` refuses placement for an awaiting_user candidate and names the reason             |
| C06 | G 외부 작업      | 실행의 외부 대기      | 허용된 대기 원인             | 자원과 즉시 실행 조작 표시 | 허용되지 않은 조작 생략                 | 외부 작업 대기      | G    | `app/views/monitor/card-parity.test.js` draws the capacity lines and the run-now button on the external wait card  |
| C07 | G 공급자 대기    | 해당 계정과 서비스    | 검사 가능한 보류만           | 지금 검사를 앞당김         | 성공 전 보류 유지                       | 공급자 대기 사유    | G    | `server/worker/provider-health.test.js` releases the hold only after an accelerated probe succeeds                 |
| C08 | G 진단           | 보류 중인 배포        | 대상 실행·작업·커밋 일치     | 읽기 전용 진단 열기        | 열기만 해서는 보류 유지                 | 배포 진단           | G    | `server/ws/worker-handlers.resolve-session.test.js` opens only a matching held deployment as a read-only diagnosis |
| C09 | G 재개           | 중지·멈춘 시도        | 이어갈 시도와 본 멈춤 확인   | 지시·허락과 함께 재개      | 충돌 시 한 번 재전송, 멈춤 변경 거절    | 실행 카드 재개      | G    | `app/views/monitor/index.test.js` re-reads the revision for each resume send and never retries twice               |
| C10 | G 폐기           | 선택한 시도           | 폐기 결과 확인 후 승인       | 한 번 폐기 요청            | 미승인이면 전송하지 않음                | 실행 카드 폐기      | G    | `app/views/worker/index.test.js` confirms before sending the destructive discard                                   |
| C11 | G 전사           | 선택한 실행·세션      | 현재 기록을 열 때            | 새 줄을 받아 표시          | 세션 ID 교체 후에는 최신 ID로 열기      | 세션 기록 창        | G    | `app/views/worker/index.test.js` opens the current session-lane transcript after an ID refresh                     |
| C12 | I 과거 기록      | 지난 실행             | 이력에서 기록 선택           | 대기열을 떠난 실행도 열기  | 기록 누락을 현재 실행으로 대체하지 않음 | 상세 세션 이력      | I    | `app/views/detail-panel/index.test.js` session-history includes an attempt the queue no longer holds               |
| C13 | G 실시간 기록    | 현재 실행             | 전사 창이 열렸을 때          | 새 줄 반영                 | 중단 시 과거 기록에서 확인              | 세션 기록 창        | G    | `app/views/worker/transcript-drawer.test.js` live append re-renders with the new line                              |

### PR과 상세

초안 PR과 `병합 결정 대기` PR(UI-yvny)은 D01의 보관 묶음에 들어가지 않고 PR 대기
목록에 남는다. 개수는 대기에 넣고 자동 머지와 일괄 머지에서는 뺀다. 결정 대기
카드에서는 D05의 [머지]와 D02의 [보관 해제]를 바로 누른다. D02는 이때 카드의 PR
주소를 함께 보낸다. 초안에서 [머지]를 누르면 병합하지 않고 이유와 PR 링크를
보인다. `app/views/monitor/card-parity.test.js`의
`draws the same words, lines and buttons for both states`로 확인한다.

| ID  | 진입 주소와 기능 | 대상                  | 표시 조건과 권한                                                            | 성공                                                           | 실패·제한                                     | 새 위치 (작업)  | 복귀 | 보존 검사                                                                                                               |
| --- | ---------------- | --------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------- | --------------- | ---- | ----------------------------------------------------------------------------------------------------------------------- |
| D01 | G PR 보관        | 해당 저장소 PR        | 보관 가능한 대기 행                                                         | 보관 묶음으로 이동                                             | 보관 상태에서 머지 금지                       | PR 보관         | G    | `app/views/monitor/index.test.js` [보관] sends worker-merge-shelve with the row repo and revision                       |
| D02 | G 보관 해제      | 보관한 PR             | 묶음에서 해제 선택                                                          | 보관 끄기 전송                                                 | 해제 전 대기 수에서 제외                      | PR 보관 목록    | G    | `app/views/worker/index.test.js` [보관 해제] sends worker-merge-shelve with on false                                    |
| D03 | G 리뷰           | 현재 PR 커밋          | 리뷰 여부와 무관하게                                                        | 리뷰 중에도 머지 허용                                          | 종료 사유와 남은 권한 표시                    | PR 리뷰         | G    | `app/views/worker/index.test.js` allows direct merge while its review session runs (UI-d7fy §5.2)                       |
| D04 | G 충돌           | 충돌 난 PR            | [충돌 해소 후 머지] 또는 최신 base 요구로 거절된 커밋의 [base 갱신 후 머지] | 실행·대기 사유와 다음 시각 표시                                | 허용된 기존 예약만 재개하고 실행 중 중복 차단 | 충돌 해소 카드  | G    | `app/views/worker/pr-wait-row.test.js` uses the server retry decision for an existing conflict seat                     |
| D05 | G 머지           | 대기 PR과 저장소      | 열린 PR의 [머지]                                                            | 리뷰·머지 전 검증 생략                                         | 거절 사유 표시                                | PR 머지         | G    | `app/views/worker/index.test.js` sends the displayed PR and revision with a direct click                                |
| D06 | G 검증           | 검증 보류 PR          | 실패·취소에도 [머지]                                                        | 병합 뒤 검증·배포 자동 실행                                    | 실패한 검증을 성공으로 보지 않음              | PR 검증         | G    | `app/views/worker/index.test.js` leaves the verify gate merge action clickable while holding (UI-6i6ws)                 |
| D07 | G 배포           | 대상 저장소·작업·커밋 | 확인 가능한 보류 건                                                         | 확정한 배포만 해제                                             | 다른 저장소·대상은 해제 불가                  | 후처리 배포     | G    | `app/views/monitor/card-parity.test.js` releases only the confirmed deployment from the matching workspace in both tabs |
| D08 | G 정리           | 머지 뒤 정지한 건     | [정리 재시도] 또는 [검증 재시도]·[배포 재시도]                              | 확정 실패·사용자 취소만 [검증 없이 정리]·[배포 없이 정리] 허용 | 충돌은 자동 재시도하지 않음                   | 후처리 정리     | G    | `app/views/worker/index.test.js` adopts a cleanup conflict without automatically retrying it                            |
| D09 | G 되돌리기       | 이미 머지된 건        | 되돌리기 가능한 폐기                                                        | 별도 되돌리기 PR 안내                                          | 승인 전 실행하지 않음                         | 후처리 되돌리기 | G    | `app/views/worker/index.test.js` offers merged discard as a revert PR operation                                         |
| D10 | I 댓글           | 선택 이슈             | 상세를 연 뒤 작성                                                           | 서버 응답으로 목록 갱신                                        | 조회 실패 안내                                | 상세 댓글       | I    | `app/views/detail-panel/index.test.js` submitting sends add-comment and swaps in the reply payload                      |
| D11 | I 문서           | 원래 저장소의 문서    | 지원 경로만 열기                                                            | 문서 본문 표시                                                 | 접근 거부는 오류 표시                         | 상세 문서       | I    | `app/views/detail-panel/md-viewer.test.js` keeps a forbidden reserved plan as an error                                  |
| D12 | I 산출물         | 이슈 설계·계획        | 서버가 확인한 단계                                                          | 상태와 경로 표시                                               | 없는 단계는 생략                              | 상세 산출물     | I    | `app/views/detail-panel/artifacts.test.js` uses the server spec document verdict                                        |
| D13 | I 프롬프트       | 이슈 또는 실행        | 펼쳤을 때 조회                                                              | 저장된 전송 내용 표시                                          | 미기록과 조회 실패 구분                       | 상세 프롬프트   | I    | `app/views/prompt-inspection.test.js` fetches and renders the attempt send on toggle                                    |
| D14 | I 이력           | 이슈별 사건           | 사건이 있을 때                                                              | 최신순으로 더 보기                                             | 요약 없는 사건 제외                           | 상세 타임라인   | I    | `app/views/detail-panel/worker-timeline.test.js` renders one page of events newest first                                |
| D15 | G 배포           | 단일 배포 대기        | 실행 전 서버 판정 및 대상 확인                                              | 대기 취소 또는 생략 뒤 정리                                    | 대상 변경·실행·불명 시 전송 차단              | 후처리 배포     | G    | `app/views/monitor/card-parity.test.js` confirms a single deployment from either tab                                    |

### 설정과 계정

E14의 agy 계정 줄에는 상태 글 자리에 Worker 보류의 모델과 다음 확인 시각, 그
계정에 고정된 실행 수를 글로 표시한다. 좁은 폭에서는 줄을 넘기고, 읽지 못했거나
없는 줄은 그리지 않는다. 계정별 실행을 쓸 수 있으면 활성 자리의 표지는 ‘머신
로그인’이고 창 아래 안내도 그에 맞춘다. 사용량 창을 닫으면 원래 화면으로
돌아간다. `app/views/usage-meter.test.js`의
`draws each Worker hold of an agy account with its next check`,
`draws how many Worker runs use an agy account`로 확인한다. Claude·Codex 창의
표지와 안내는 그대로다.

E02의 전환 기준은 방식이 전환이고 「기준 사용」이 꺼진 구간에만 끈 뜻을 그 칸
옆에 적는다. 좁은 폭에서는 칸 아래로 줄을 바꾼다.
`app/views/settings-dialog/execution-pane.test.js`의
`explains an unused threshold only where the repo switches`로 확인한다.

| ID  | 진입 주소와 기능   | 대상                      | 표시 조건과 권한                                   | 성공                          | 실패·제한                                      | 새 위치 (작업)           | 복귀 | 보존 검사                                                                                                                  |
| --- | ------------------ | ------------------------- | -------------------------------------------------- | ----------------------------- | ---------------------------------------------- | ------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------- |
| E01 | S 실행             | 대상 저장소               | 총괄·위임 구현과 리뷰어·추론 강도의 auto           | 바뀐 값만 전송                | 거절 시 초안과 사유 유지                       | 빠른 프리셋·실행 세부    | S    | `app/views/settings-dialog/index.test.js` sends only the changed key when a session default is edited                      |
| E02 | S 계정             | 대상 저장소               | 계정과 한도 정책 조회 후 변경                      | 기본 계정 저장·기준 안내      | 쓸 수 없는 계정은 실행 차단 표시               | 빠른 기본 계정·계정 세부 | S    | `app/views/settings-dialog/execution-pane.test.js` banners an unusable layer as a blocked dispatch                         |
| E03 | S 저장소           | 대상 저장소               | 동시 실행 수·직렬 레인 수, 선언이 있으면 검증·배포 | 자동 해소 세션 선택·수동 열기 | 선언 없으면 관련 조작 숨김                     | 타임라인·저장소 세부     | S    | `app/views/settings-dialog/index.test.js` refreshes the selected repository on automatic resolution conflict               |
| E04 | S 표시             | 연결 저장소               | 현재 연결된 대상에서만                             | 칩과 라벨 정책 변경           | 다른 대상은 연결 위치 안내                     | 저장소 표시              | S    | `app/views/settings-dialog/index.test.js` names the connected repository for any other target                              |
| E05 | S 활성 계정        | 서버 전체                 | 기기 로그인 상태 확인                              | 서비스별 전환 정책 표시       | 읽기 실패는 미확인                             | 전체 설정 활성 계정      | S    | `app/views/settings-dialog/index.test.js` draws one active-login auto-switch group per runner on 활성 계정                 |
| E06 | S 프리셋·모델      | 서버 전체                 | 전체 프리셋·판정 칩·모델과 자동 후보 고급 설정     | 프리셋과 활성 모델 관리       | 러너의 마지막 활성 모델은 유지                 | 전체 설정 프리셋·모델    | S    | `app/views/settings-dialog/index.test.js` disables the last enabled model checkbox of a runner                             |
| E07 | S 세션             | 서버 전체                 | 제공된 항목과 판본만                               | 바뀐 선택 저장                | 거절 시 저장된 선택 복원                       | 전체 설정 세션           | S    | `app/views/settings-dialog/conversation-section.test.js` restores the stored selection after a refused save                |
| E08 | S 운영             | 서버 전체                 | 현재 제한과 기본값 확인                            | 바뀐 시간만 단위 변환 후 저장 | 범위 오류 또는 충돌 표시                       | 전체 설정 운영·고급      | S    | `app/views/settings-dialog/timing-section.test.js` sends only the changed keys in one request, minutes as seconds          |
| E09 | S 실행 일괄 변경   | 선택한 여러 저장소        | 대상과 서로 다른 값 확인                           | 선택한 순서로 저장            | 실패·일부 적용 대상을 따로 표시                | 여러 저장소 실행         | S    | `app/views/settings-dialog/bulk-pane.test.js` narrows the selection to the failed and partial repositories                 |
| E10 | S 계정 일괄 변경   | 선택한 여러 저장소        | 선택이 있어야 전송                                 | 선택한 계정·정책 적용         | 일부 실패한 러너 식별                          | 여러 저장소 계정         | S    | `app/views/monitor/bulk-account-apply.test.js` marks partial with the failing runner name when one policy ultimately fails |
| E11 | S 자동 후보        | 러너별 일반·심층·최고난도 | 확인된 역할과 범위만                               | 편집한 러너의 후보 저장       | 숨긴 후보의 기존 저장값 유지                   | 모델 자동 후보·제외      | S    | `app/views/settings-dialog/auto-pool-section.test.js` hides hidden models but keeps a stored one                           |
| E12 | S 대상 변경        | 한 저장소에서 다른 곳     | 저장하지 않은 편집 존재                            | 기존판은 미저장 입력을 버림   | 늦은 응답이 새 대상에 섞이지 않음              | 대상 변경 전 입력 확인   | S    | `app/views/settings-dialog/index.test.js` drops unsaved input when the target changes                                      |
| E13 | I 실행 지정        | 개별 이슈                 | 공개된 설정 키만                                   | 이슈 고정값을 단계별로 전송   | 지원하지 않는 저장값은 비호환 표시             | 상세 실행 지정           | I    | `app/views/detail-panel/exec-settings.test.js` each editable key emits its own mutation                                    |
| E14 | G 사용량·로그인    | 기기 계정                 | 전환 직전 대상 확인                                | 로그인·사용량·Worker 상태     | 계정이 바뀌면 이전 전환 확인 취소              | 전체 설정 계정·비용      | G    | `app/views/usage-meter.test.js` drops the switch confirm when a refresh puts another account at its number                 |
| E15 | S 공통 Worker 주소 | 서버 전체                 | 읽은 판본을 바탕으로 저장                          | 공통 주소 저장                | 충돌 시 입력 보존                              | 운영 세부 설정           | S    | `app/views/settings-dialog/worker-url-section.test.js` saves a typed origin under the revision it read                     |
| E16 | S 크레딧 사용      | 서버 전체                 | 사용 가능한 계정 설정                              | 전체 저장소에 적용            | 개별 저장소 전용으로 오인하지 않도록 범위 표시 | 전체 계정 비용 안내      | S    | `app/views/settings-dialog/bulk-pane.test.js` labels the credit section as applying to every repository                    |

### 연결 화면

| ID  | 진입 주소와 기능        | 대상             | 표시 조건과 권한         | 성공                       | 실패·제한                                | 새 위치 (작업)     | 복귀          | 보존 검사                                                                                                                               |
| --- | ----------------------- | ---------------- | ------------------------ | -------------------------- | ---------------------------------------- | ------------------ | ------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| F01 | #/compare 기간          | 표시 저장소 집합 | 기간 또는 두 날짜 선택   | 해당 기간의 결과 표시      | 실패하면 같은 조건의 이전 표와 시각 유지 | 비교 기간          | #/compare     | `app/views/compare/index.test.js` renders the short and custom comparison periods                                                       |
| F02 | #/compare 조합          | 실행 역할과 모델 | 비교 셀 선택             | 선택 결과를 순위에 반영    | 필터 변경 전 응답 무시                   | 비교 조합          | #/compare     | `app/views/compare/index.test.js` selects a matrix cell and reuses its result for the ranking                                           |
| F03 | #/compare 리뷰 근거     | 과거 리뷰 기록   | 확인된 근거만            | 복원한 이름에 출처 표시    | 미확인 건수와 빈 비율 구분               | 비교 근거          | #/compare     | `app/views/compare/index.test.js` labels the restored reviewer with the verified source                                                 |
| F04 | #/maintenance 보고서    | 선택 기간        | 보고서 조회 가능         | 기간과 수치 표시           | 실패 시 마지막 성공 기간 유지            | 유지보수 보고서    | #/maintenance | `app/views/maintenance/index.test.js` retains the successful period while a refresh fails                                               |
| F05 | #/maintenance 정기 작업 | 예약 지원 서버   | 보고서와 독립            | 시각과 주기 변경 가능      | 이전 예정 시각을 새 값처럼 표시하지 않음 | 유지보수 예약      | #/maintenance | `app/views/maintenance/index.test.js` allows a schedule write during report loading and hides the old due time until a matching refresh |
| F06 | #/maintenance 자동 정리 | 정리 설정·대상   | 변경분 확인 후 전송      | 확정한 설정만 한 번 저장   | 취소 시 전송 없음                        | 유지보수 정리      | #/maintenance | `app/views/maintenance/index.test.js` cancels tidy and settings confirmation without posting                                            |
| F07 | #/adr 직접 주소         | 현재 저장소      | 기존 탭에서 진입         | 설계 결정 목록 표시        | 다른 탭에서는 숨김                       | 더보기 설계 결정   | #/adr         | `app/main.adr.test.js` shows the ADR route only on the adr view                                                                         |
| F08 | #/adr 검색              | 현재 또는 전체   | 번호·제목·요약·스펙·이슈 | 일치 자료 표시             | 오류 있는 검사 영역만 대체               | 설계 결정 검색     | #/adr         | `app/views/adr/index.test.js` searches number, title, summary, spec and bead                                                            |
| F09 | #/adr 인용과 오류       | 설계와 교차 인용 | 인용 정보가 있는 항목    | 참조 경로와 인용 표시      | 일부 검사 실패에도 교차 인용 유지        | 설계 결정 인용     | #/adr         | `app/views/adr/index.test.js` replaces only the failing checker section and keeps cross citations                                       |
| F10 | #/adr 다른 저장소       | 참조 이슈        | 소유 저장소가 있는 대상  | 저장소 전환 후 이슈 열기   | 연결할 수 없는 참조는 텍스트             | 설계 결정 참조     | #/adr         | `app/views/adr/index.test.js` switches the workspace before opening a bead from another repository                                      |
| F11 | #/compare 미확인        | 리뷰 표본        | 확인할 수 없는 첫 리뷰   | 미확인 건수 표시           | 비율은 빈칸으로 유지                     | 비교 근거          | #/compare     | `app/views/compare/index.test.js` draws a dash and the unknown count when every first review is unknown                                 |
| F12 | #/maintenance 확정      | 변경 내역        | 현재 판본과 변경분 확인  | 확정한 변경을 한 번만 전송 | 기존 확인 상태로 재전송하지 않음         | 유지보수 변경 확인 | #/maintenance | `app/views/maintenance/index.test.js` confirms the displayed settings change and sends one write                                        |
