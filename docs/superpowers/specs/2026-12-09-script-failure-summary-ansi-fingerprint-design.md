---
scope:
  - server/worker/failure-class.js
  - server/worker/failure-class.test.js
  - server/worker/repo-operation-coordinator.test.js
  - server/worker/incidents.test.js
  - server/worker/operation-recovery.test.js
---

# 색 코드가 섞인 스크립트 실패 줄을 요약으로 읽어 검증 실패 지문을 나눈다 (UI-6pyj)

## 1. 목표

repo-ops `verify`가 `npm test`에서 실패하면, 어느 시험이 실패했는지가 그 작업의 실패
요약이 되고, 실패 지문도 그 요약으로 갈린다. 처음 출력된 실패 시험이 다른 실패가
`repo-ops verify: npm test failed`라는 같은 마지막 줄 때문에 한 지문으로 묶여 닫힌 수정의
재발(`recurred_after_fix`)로 집계되는 일이 없어진다(남는 예외는 §2.3).

계기는 dotfiles-v16o(2026-12-09 자기개선 집계)다. 지문 `92a675a548d7`에 재발 표지가
붙었다. 이 지문의 수정은 UI-crtz(계약 사본 재고정)이고, 그 전 실패는 UI-lxxf 검증
작업 `956ad386d87f03af6708ac58`의 계약 사본 바이트 불일치였다. 이번 실패는 UI-ypmqt
검증 작업 `5d044a0c241306ffdbff4206`에서 났고, 원인은 임시 디렉터리 정리 중 생긴
`ENOTEMPTY`였다. 두 실패의 원인은 다르다. UI-crtz의 수정이 실패한 것이 아니다.

비목표:

- 계약 사본 드리프트 자체, `card-parity.test.js`·`verify.test.js`의 임시 디렉터리
  정리 실패 수정
- Python `Traceback` 등 vitest 밖 출력의 요약 규칙(§7 관찰)
- 이미 정산된 작업 기록의 요약 재계산(§3.3 결정)

## 2. 검증된 전제

기준 커밋 `edf69be7dbf62f6838f229d1e8186c247da444b5`.

### 2.1 지문이 같아진 경로

- 작업 지문은 저장소·작업 종류·스크립트 경로·실패 코드·정규화한 요약으로 만든다 —
  `server/worker/resolution-ladder.js:13` `operationIncidentFingerprint`. 집계는 저장된
  `operation.failure.summary`를 읽어 매번 다시 계산한다 — `server/worker/incidents.js:332`.
- 요약은 정산 시 마지막 시도 출력에서 한 번 뽑아 저장한다 —
  `server/worker/repo-operation-coordinator.js:459` → `failure-class.js:288`
  `scriptSummary`. 규칙은 "실패를 알리는 첫 줄, 없으면 마지막 비어 있지 않은 줄"이다
  (`docs/superpowers/specs/2026-08-28-worker-record-timeline-retention-design.md` §6 표의
  verify/deploy 행).
- 첫 줄 판정은 다듬은 줄에 `SCRIPT_FAILURE_LINE_RE`
  (`/^(FAIL|✗|Error|error:|npm ERR!|Traceback|AssertionError)/`, `failure-class.js:270`)를
  대 본다. vitest 출력 줄은 색 코드(ANSI 이스케이프, 예: `\x1b[41m\x1b[1m FAIL`)로
  시작해 이 정규식에 걸리지 않는다. 그래서 요약이 스크립트의 마지막 줄
  `repo-ops verify: npm test failed`(`repo-ops/script/verify:185`)로 떨어지고, 이렇게
  마지막 줄로 떨어진 `npm test` 실패는 모두 같은 지문 `92a675a548d7`을 받는다(§2.2의
  7건). 색 코드 없는 `Error:` 같은 실패 줄이 먼저 출력된 실패는 지금도 그 줄이 요약이다.
- 두 작업의 저장 기록은 모두 `failure.summary: "repo-ops verify: npm test failed"`다
  (`~/.local/state/bdui/beads-ui-c81f88687c6d/queue.json`).

### 2.2 색 코드를 지우면 무엇이 잡히는가

남아 있는 실패 로그 74개(`~/.local/state/bdui/*/repo-operation-logs`, 마지막 시도가
0이 아닌 종료)에 같은 규칙을 색 코드를 지운 뒤 적용했다.

| 지금 요약 | 건수 | 색 코드 제거 뒤 |
|---|---|---|
| 첫 실패 줄이 이미 잡힘 | 29 | 문자열 그대로 |
| 마지막 줄로 떨어짐, 지운 뒤에도 실패 줄 없음 | 38 | 마지막 줄 유지. 36건은 문자열 그대로, 2건은 색 코드만 빠짐(dotfiles `install.sh`의 `[날짜 시간] [ERROR] …` 줄, 로그 `0a8893f01794…`·`ae2ce7aa3897…`) |
| `repo-ops verify: npm test failed` | 7 | 7건 모두 `FAIL <프로젝트> <시험 파일> > <describe> > <시험>` |

7건은 시험별로 갈린다: `quick-fix-handoff.cross-runtime.test.js > pinned projection
drift` 4건, `placement/service.test.js` 2건, `repo-ops/script/verify.test.js` 1건.
통과한 시험의 stderr 줄이 실패 줄보다 먼저 잡힌 경우는 없었다.

### 2.3 여러 시험이 함께 실패할 때와 같은 지문이 남는 경우

요약은 마지막 시도 출력에서 처음 매치된 줄의 앞 200자이고(`failure-class.js:288`),
지문은 그 요약의 날짜·시간·공백을 정규화해 만든다(`resolution-ladder.js:13`). 그래서
다음 경우에는 실패한 시험이 달라도 같은 지문이 남는다.

- 여러 시험이 함께 실패하면 vitest가 먼저 출력한 `FAIL` 줄 하나만 요약이 된다. 출력
  순서를 이 스펙이 보장하지 않는다(vitest는 실패한 suite를 개별 시험보다 먼저 낸다).
  관측한 두 로그(`136ad73b4473…`, `a0ea8d06434b…`)는 마지막 시도에서 2개·3개 파일이
  실패했고, 첫 줄은 경로가 가장 앞선 `server/placement/service.test.js`였다. 같은
  시도에서 함께 실패한 계약 사본 드리프트는 요약에 나오지 않는다.
- 두 시험의 `FAIL` 줄이 앞 200자 안에서 같고 그 뒤에서만 다르면 같은 지문이 된다.

### 2.4 이 지문을 읽는 곳

- 자기개선 집계 — `incidents.js`(재발 표지는 닫힌 Bead의 `incident_fp`와 같은 지문의
  나중 실패), dotfiles `src/shell/lib/projectmgr/self_improvement.py`(`incident_fp`,
  `incident_carry`, `incident_dismiss`를 지문 문자열로 대조). dotfiles 계약은 형식만
  정한다(`workflow-state.yaml` `incident_fp: {format: '<sha256-12-hex>'}`).
- 착지 수정 대기의 재실행 판정 — `scheduler.js:15454` `landingRerunVerdict`. 재실행이
  같은 지문으로 실패하면 `같은 실패 재발`로 소진하고, 다른 지문이면 그 새 실패의 흐름으로
  넘긴다(함수 주석, UI-1fss §4.2). `scheduler.js:22533` `landingSameCause`도 같은 비교다.
- 수정 대기(자가 수리)의 실패 정체 — `resolution-ladder.js:44`
  `selfRepairFailureIdentity`. 수정 대기를 열 때 그 정체를 `used_identities`에 쌓고,
  이미 쓴 정체에는 새 수정 대기를 열지 않는다(`scheduler.js:19542`–`19587`). 새 정체에는
  열린다. `scheduler.js:7795`의 `no_progress` 판정도 같은 정체를 비교한다. 구현 시도
  자동 재개의 Bead당 상한(`ATTEMPT_FAILURE_RESUME_MAX`)은 별도 함수
  `attemptFailureFingerprint`(`scheduler.js:8111`)를 쓰며 이 스펙과 무관하다.
- 자동 진행 — 대상 종류는 `repo_operation`·`cleanup`·`quickfix_landing`이다
  (`resolve-session.js:447`). 대화를 열 때 지문을 저장하고(`resolve-session.js:574`),
  실행 때 같은 저장 행의 지문과 비교한다(`scheduler.js:14294`). 지문당 1회만 쓰도록
  `auto_proceed_used`에 지문 키로 기록한다(`scheduler.js:14416`, `queue-store.js:10065`).
- 복구 분류 — `operation-recovery.js:50`–`78`. 이 분기는 verify·deploy·job의
  `script_failed`이고, 재시도를 소진했고, 첫 시도와 마지막 시도의 `failure.fingerprint`가
  같고, 두 시도의 증거가 모두 확인됐고, 스크립트·대상 SHA·종료 코드가 유효할 때만
  들어온다. `failure.fingerprint`는 실패 코드·종료 코드·신호·`log_digest`(마지막 시도 출력의
  SHA-256)를 다시 해시한 값이다(`repo-operation-coordinator.js:84`
  `failureFingerprint`). 분기 안에서 요약·상세에 환경·인증 패턴(`ENV_ERROR_PATTERNS`,
  `login`·`401`·`token expired` 등)이 있으면 `verification_failure`
  (`env_or_auth_pattern`), 없고 요약이 실패 줄이면 `local_code_defect`, 실패 줄이
  아니면 `verification_failure`(`no_script_failure_line`)다. `local_code_defect`이고
  처분이 `repair`이면 다른 조건(지원 정책, 어댑터, 기각·대체 아님, `manual` 아님 등)에
  따라 수리 Bead를 만든다(`repo-operation-coordinator.js:1383`–`1468`). 두 작업은
  첫·마지막 `failure.fingerprint`가 달라(`15cbe506…`→`f01fdf90…`,
  `68f2bf1b…`→`abc1579d…`) 이 분기에 들지 않았다.
- 표시 — 타임라인 `operation_failed` 이벤트 문장과 그 작업 행을 인용하는 실패 카드는
  정산 때 저장한 요약을 쓴다. `completionFailureSummary`(`completion-intent.js:1568`)와
  정리 실패 요약(`pr-actions.js:3807`)은 저장 요약이 아니라 `output_tail`에서
  `scriptSummary`로 다시 뽑는다. 정리 실패 요약은 `output_tail`에서 요약을 얻지 못하면
  `detail`에도 `scriptSummary`를 적용하고, 그래도 없으면 실패 토큰 문장을 쓴다
  (`pr-actions.js:3806`–`3809`). 출력 끝부분에 실패 줄이 없으면 이 두 곳은 첫 실패 줄을
  보이지 못한다(`server/worker/verify-cmd.test.js:844`의 `preserves output the tail cap dropped`).

## 3. 설계

### 3.1 요약을 뽑기 전에 색 코드를 지운다

`scriptSummary`는 출력 전체에서 터미널 제어 문자를 지운 뒤 줄을 나누고, 지금 규칙
(첫 실패 줄, 없으면 마지막 줄, `condition_wait`이면 마지막 줄)을 그대로 적용한다.
돌려주는 문자열도 지운 문자열이다. 200자 절단은 지운 뒤에 한다. 제거는 Node 표준
`util.stripVTControlCharacters`를 쓴다(`package.json#engines` `node >=22`).

- chosen: `scriptSummary` 안에서 제거한다.
- alternatives: ① `repo-ops/script/verify`에서 `NO_COLOR=1`로 색을 끈다 — 이
  저장소의 verify만 고쳐지고 dotfiles 등 다른 저장소의 스크립트 출력과
  `pr-actions`·`completion-intent`의 같은 함수 호출은 남는다. ② 지문 함수에서만
  지운다 — 저장 요약과 카드 문장은 여전히 색 코드 때문에 마지막 줄을 보이고, 복구
  분류의 실패 줄 판정도 그대로 막힌다.
- evidence: §2.1, §2.2(74개 로그 대조).

### 3.2 지문은 "첫 실패 시험"을 가리킨다

지문 계산식은 바꾸지 않는다. 요약이 바뀌므로 vitest 실패의 지문은 "마지막 시도
출력에서 `SCRIPT_FAILURE_LINE_RE`에 처음 매치된 줄의 앞 200자를 정규화한 값"이 된다.
처음 매치된 줄은 `FAIL`만이 아니다. `FAIL`보다 앞에 `Error`·`AssertionError` 등으로
시작하는 줄이 있으면 그 줄이 요약이 된다. §2.2에서 관측한 7건은 모두 처음 매치된 줄이
`FAIL` 줄이었다. 분류 기준은 이 정규화된 요약 하나이고, 지문이 같은지는 이 값이
같은지로 정한다. 아래 표의 `FAIL` 줄은 처음 매치된 줄이 `FAIL`인 경우를 말한다.

| 사례 | 결과 |
|---|---|
| 원인이 다르고 지금 요약이 같은 실패(UI-lxxf·UI-ypmqt) | 정규화된 요약이 다르면 지문이 다르다. 두 작업의 마지막 시도는 `quick-fix-handoff.cross-runtime.test.js`와 `repo-ops/script/verify.test.js`의 `FAIL` 줄이라 갈린다 |
| 같은 원인의 재시도(같은 시험이 다시 실패) | 같은 `FAIL` 줄이라 지문이 같다. 한 작업 안에서는 지금처럼 마지막 시도의 출력만 본다(UI-ff7r §3.1) |
| 같은 바탕 원인이 다른 시험에서 터짐(UI-ypmqt의 두 시도처럼 `ENOTEMPTY`가 다른 파일) | 지문이 다르다. 바탕 원인을 묶는 일은 사람의 트리아지 몫으로 둔다 |
| 여러 시험이 함께 실패, 또는 차이가 200자 뒤에만 있음 | vitest가 먼저 낸 `FAIL` 줄 하나가 지문이 된다. 다른 시험이어도 같은 지문일 수 있다(§2.3) |
| `FAIL`보다 앞에 다른 실패 줄(`Error:` 등)이 출력됨 | 그 앞선 줄이 지문이 된다. 다른 시험이어도 그 줄이 같으면 같은 지문이다 |
| 원인 상세가 없는 과거 기록 | 저장 요약을 그대로 써서 지금 지문을 유지한다(§3.3) |

- chosen: 첫 실패 줄 하나(지금 규칙 유지).
- alternatives: ① 실패한 모든 `FAIL` 줄 집합으로 지문을 만든다 — 함께 실패한 일시
  실패 하나가 끼면 같은 결함도 지문이 바뀌고, 저장 요약(한 줄)과 지문의 근거가
  갈라진다. ② `FAIL` 뒤의 첫 `Error:` 줄로 바탕 원인을 잡는다 — 그 줄에는 임시 경로
  (`/tmp/bdui-card-parity-ESqUMy`)·SHA 같은 실행마다 바뀌는 값이 섞여 정규화 규칙이
  새로 필요하고, 같은 원인인지 판단할 근거로는 여전히 부족하다. ③ 시험 파일
  경로만 쓴다 — 한 파일 안의 다른 시험 실패가 다시 한 지문으로 묶인다.
- evidence: §2.2, §2.3, UI-ypmqt 로그 두 시도의 `FAIL` 줄.

### 3.3 과거 기록은 다시 계산하지 않는다

지문은 집계 때 저장된 요약에서 다시 계산하지만, 요약은 정산 때 한 번만 저장된다.
이 변경은 정산 뒤 저장 요약을 고치지 않고 로그에서 요약을 다시 뽑지도 않는다. 그래서
이미 정산된 작업은 지금 지문(`92a675a548d7` 포함)을 그대로 유지한다. dotfiles가 보관한
`incident_carry`·`incident_dismiss`·Bead `incident_fp`의 값도 과거 기록에 대해서는
그대로 맞는다.

- chosen: 배포 뒤 정산되는 작업부터 새 요약을 쓴다.
- alternatives: ① 집계 시 `log_path`에서 요약을 다시 뽑는다 — 로그는 보존 기한이 지나면
  사라져 같은 작업의 지문이 시점에 따라 바뀐다. 이미 내린 dismiss·carry 판단도 다른
  지문을 가리키게 된다. ② 저장 기록을 일괄 고친다 — 같은 문제에 더해 Worker 상태
  파일을 다시 쓰는 이관이 필요하다.
- evidence: §2.1(정산 시 저장, 집계 시 재계산), §2.4의 dotfiles 대조 키.

호환 영향:

- 배포 뒤 첫 `npm test` 실패부터 새 지문이 나온다. 그 지문에는 아직 닫힌 수정이 없으므로
  UI-crtz와 같은 원인이 다시 나도 그 첫 발생에는 재발 표지가 붙지 않는다. 다음 자기개선
  트리아지가 이를 새 지문으로 다룬다.
- 실패 줄이 끝내 없는 `npm test` 실패(시험 수집 전 충돌 등)는 지금처럼 마지막 줄로
  떨어져 `92a675a548d7`을 받는다. 이 지문에는 UI-crtz의 `incident_fp`가 남아 있으므로
  그런 실패는 여전히 재발로 표시된다. 2.2의 7건 중 이런 경우는 없었다.
- 색 코드가 섞인 줄로 요약되던 다른 스크립트(§2.2의 dotfiles 2건)는 색 코드만 빠진
  문장으로 한 번 새 지문을 받는다.
- 배포 시점을 가로지르는 착지 수정 대기는 이전 작업(옛 요약)과 재실행 작업(새 요약)의
  지문이 다르게 나와 `같은 실패 재발` 대신 새 실패의 흐름으로 넘어갈 수 있다. 실패
  자체는 새 실패 행으로 남고 사라지지 않는다.
- 수정 대기의 `used_identities`에 옛 정체가 있는 같은 결함이 배포 뒤 다시 실패하면 새
  정체를 받으므로, 그 결함에 수정 대기가 한 번 더 열릴 수 있다. 이 일은 배포 전에 옛 정체로
  수정 대기를 이미 쓴 결함에만 생긴다.
- 자동 진행은 대화를 열 때와 실행할 때 같은 저장 행을 읽으므로, 배포만으로 이미 열린
  대화의 지문 비교(`scheduler.js:14294`)가 어긋나지는 않는다. 다만 배포 뒤 새로 정산된
  실패는 새 지문을 받으므로, `auto_proceed_used`에 옛 지문으로 기록된 1회 사용이 그
  실패의 자동 진행을 막지 못한다. 그 실패에 자동 진행이 한 번 더 허용될 수 있고, 영향은
  자동 진행 대상(`repo_operation`·`cleanup`·`quickfix_landing`) 중 요약이 바뀌는 실패에
  한정된다.

### 3.4 지문을 읽는 다른 판정에 생기는 변화

아래 변화는 각 판정이 원래 의도한 의미로 돌아가는 것이다. 따로 고치지 않는다.

- 착지 수정 대기: 수정 뒤 다른 시험이 실패하면 "같은 실패 재발"이 아니라 새 실패로
  판정된다(`landingRerunVerdict` 주석의 "another cause passes it into that new failure's
  own flow").
- 수정 대기(자가 수리): 정체는 `used_identities`로만 묶인다. 수정 뒤 다른 시험이
  실패하면 새 정체라 새 수정 대기가 열릴 수 있다. 시험이 바뀔 때마다 열 수 있는 수정
  대기의 횟수에는 이 경로의 상한이 없다. 지금은 마지막 줄로 떨어지는 `npm test` 실패가 모두
  한 정체라 그런 실패에는 두 번째 수정 대기가 열리지 않는다. 구현 시도 자동 재개의 Bead당 상한은 다른 지문
  (`attemptFailureFingerprint`)을 쓰므로 이 변화와 무관하다.
- 복구 분류: §2.4의 분기 조건(재시도 소진, 첫·마지막 `failure.fingerprint` 같음, 두
  시도 증거 확인, 유효한 스크립트·대상 SHA·종료 코드)을 모두 만족하고 요약·상세에
  환경·인증 패턴이 없으며 요약이 vitest `FAIL` 줄이면, `verification_failure`
  (`no_script_failure_line`) 대신 `local_code_defect`가 된다. 처분이 `repair`이고 수리 인계
  조건을 만족하면 수리 Bead가 생긴다(`repo-operation-coordinator.js:1383`–`1468`).
  분류기가 실패 줄을 "스크립트가 결함을 스스로 알린 증거"로 쓰도록 설계된 대로다.
  `failure.fingerprint`는 마지막 시도 출력의 해시를 포함하고 vitest 출력에는 시험 시간이
  들어가 두 시도가 같은 값을 갖는 일은 드물다. 같은 분기 조건에서 처음 매치된 줄의 앞
  200자 안에 `login` 같은 인증 패턴 낱말이 있으면, 변경 전후 모두 `verification_failure`이지만
  `proof_gap`이 `no_script_failure_line`에서 `env_or_auth_pattern`으로 바뀐다. 지금은 요약이
  `repo-ops verify: npm test failed`이고 일반 verify 종료의 `failure.detail`은 빈 문자열이라
  분류기가 그 낱말을 보지 못한다(`operation-recovery.js:64`).
- 표시: 저장 요약을 인용하는 타임라인 `operation_failed` 문장과 실패 카드는
  `repo-ops verify: npm test failed` 대신 처음 매치된 실패 줄(관측한 vitest 실패에서는
  실패한 시험의 `FAIL` 줄)을 보인다. `output_tail`에서 다시 뽑는 `completionFailureSummary`와
  정리 실패 요약(`output_tail`에서 못 얻으면 `detail`)은 두 갈래로 바뀐다. 그 입력에서 색
  코드를 지운 뒤 색 코드가 붙어 있던 실패 줄이 첫 매치가 되면 이제 그 줄을 보인다. 그보다
  앞에 색 코드 없는 실패 줄이 있으면 지금처럼 그 앞선 줄을 보인다. 실패 줄이 없고 마지막
  줄에 색 코드가 있으면 같은 마지막 줄에서 색 코드만 빠진다.

## 4. 수용 기준과 검증

새 시험은 구현 전 실패 이유를 함께 적는다.

1. 색 코드가 섞인 vitest 출력(실패 줄 앞에 통과 줄, 끝에 `repo-ops verify: npm test
   failed`)에서 `scriptSummary`가 색 코드 없는 `FAIL …` 줄을 돌려준다 —
   `server/worker/failure-class.test.js`. 지금은 마지막 줄을 돌려준다.
2. 색 코드가 섞인 출력의 `condition_wait` 요약은 색 코드 없는 마지막 줄이다. 200자
   절단은 지운 뒤 길이로 한다 — 같은 파일. 지금은 이스케이프 바이트가 길이에 들어간다.
3. 색 코드가 섞인 실제 형태의 로그로 verify 작업을 정산하면 저장된
   `failure.summary`가 `FAIL …` 줄이다 — `server/worker/repo-operation-coordinator.test.js`.
   지금은 `repo-ops verify: npm test failed`다.
4. 저장 요약이 정규화 뒤에도 서로 다른 `FAIL` 줄인 두 verify 작업은 서로 다른 지문으로
   집계되고, 앞 지문에 `incident_fp`를 단 닫힌 Bead가 있어도 뒤 작업은
   `recurred_after_fix`가 아니다. 저장 요약이 같은 `FAIL` 줄인 두 작업은 한 지문에
   `count: 2`다 — `server/worker/incidents.test.js`. 저장 요약을 입력으로 쓰므로 지금도
   통과하는 보존 확인이고, 집계가 저장 요약 하나로 지문을 정하는 지금 동작을 고정한다.
5. 옛 요약(`repo-ops verify: npm test failed`)이 저장된 작업의 지문은 변경 전과 같은
   값이다 — `server/worker/incidents.test.js`. 보존 확인이다. 집계가 로그에서 요약을
   다시 뽑게 바꾸면 실패한다.
6. verify 작업이 재시도를 소진하고, 두 시도의 증거가 확인되고, 두 시도의 실패 코드·종료
   코드·신호와 출력 바이트가 같아 첫·마지막 `failure.fingerprint`가 같으며, 실행 기록이
   `scriptIdentity(operation) !== null`(`started_at`, 비어 있지 않은 `log_path`, 문자열
   `script_blob_sha`·`script_mode`; `resolution-ladder.js:142`)이고 40자 대상 SHA와 정수 종료
   코드가 있으며, 출력이 환경·인증 패턴 없는 색 코드 섞인 vitest 실패이면 정산 결과가
   `local_code_defect`·`code_defect: true`다 — `server/worker/repo-operation-coordinator.test.js`
   (정산에서 분류까지). 지금은 `verification_failure`·`no_script_failure_line`이다. 같은
   조건에서 `FAIL` 줄의 앞 200자 안 시험 이름에 `login`이 들어가면
   `verification_failure`·`env_or_auth_pattern`이다 — 같은 파일. 지금은
   `verification_failure`·`no_script_failure_line`이라 이 시험도 변경 전에 실패한다. 수리
   Bead 인계 자체는 기존 `local_code_defect` 시험이 맡는다.
   `server/worker/operation-recovery.test.js`의 기존 `no_script_failure_line` 사례는 색 코드
   없는 출력으로 그대로 통과한다.

전체 묶음: `npm run tsc`, `npm run lint`, `npx vitest run --reporter=dot`.

## 5. 착지 뒤 확인

1. 배포 — 주인: Worker(`repo-ops/config.toml` `[deploy]`). 확인: 성공한 배포 영수증의
   `target_sha`가 이 PR의 머지 커밋을 포함하고(`git merge-base --is-ancestor <머지 SHA>
   <target_sha>`), `/healthz`의 `runtime.source_sha`가 그 `target_sha`와 같다. 다른 PR이
   먼저 함께 머지돼 대상 SHA가 머지 커밋보다 앞서도 이 조건으로 닫힌다.
2. 관측 인계 — 주인: 구현 세션이 PR 인도 전에 완료 보고서 `남은 것`에 `- 다음:` 줄로
   남긴다. 내용: 배포 뒤 처음 나오는 beads-ui `npm test` verify 실패에서, 마지막 시도
   로그의 색 코드를 지우고 각 줄에 `trim()`을 적용한 뒤 `SCRIPT_FAILURE_LINE_RE`에 처음
   매치되는 줄의 `slice(0, 200)`(매치가 없으면 마지막 비어 있지 않은 줄에 같은 절단)이 저장
   요약과 같은지. 그 줄이 `FAIL` 줄이면 `/api/worker/incidents`에 `92a675a548d7`이 아닌
   지문으로 나오는지 본다.
   이 확인은 완료 조건이 아니다. 머지 전 보증은 §4의 1·3번이 맡는다.

중단 뒤 재개: 1은 Worker의 배포 영수증으로 읽는다. 2는 보고서 줄이 있으면 끝난 것이다.

## 6. 결정 (ADR 후보)

- 없음 — 2026-08-28 타임라인 스펙 §6의 "첫 실패 줄" 규칙을 색 코드가 섞인 출력에도
  적용하는 결함 수정이다. 지문 계산식과 dotfiles와의 계약(12자 형식)은 그대로다.

## 7. 경계·후속

- 관찰: 원인 조사 결과 UI-crtz의 수정은 실패하지 않았다. dotfiles-v16o는 `fix_failed`를
  쓰지 않았고 이 스펙도 UI-crtz를 다시 열지 않는다.
- 관찰: Python 스크립트는 첫 실패 줄이 `Traceback (most recent call last):`라 같은
  스크립트의 서로 다른 예외가 한 지문으로 묶인다(§2.2 대조에서 10건). vitest 밖 출력의
  요약 규칙은 이 스펙의 범위가 아니다.
- 관찰: 함께 실패한 시험 중 먼저 출력된 일시 실패가 지문을 가져가면 진짜 결함의 재발이
  그 회차에는 보이지 않는다(§2.3). 관측한 두 로그 모두 먼저 출력된 시험은 다른
  시도·작업에서는 통과한 시험이었다.
- 관찰: Bead 본문의 `## scope`는 지문·집계 파일을 적었지만 원인은 요약 추출에 있어 이
  스펙의 `scope`가 실제 변경 범위다. `resolution-ladder.js`와 `incidents.js`는 바꾸지
  않는다.
