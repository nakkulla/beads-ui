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
요약이 되고, 실패 지문도 그 요약으로 갈린다. 서로 다른 시험의 실패가 하나의 지문으로
묶여 닫힌 수정의 재발(`recurred_after_fix`)로 집계되는 일이 없어진다.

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
  `repo-ops verify: npm test failed`(`repo-ops/script/verify:185`)로 떨어지고, 이
  저장소의 모든 `npm test` 실패가 같은 지문 `92a675a548d7`을 받는다.
- 두 작업의 저장 기록은 모두 `failure.summary: "repo-ops verify: npm test failed"`다
  (`~/.local/state/bdui/beads-ui-c81f88687c6d/queue.json`).

### 2.2 색 코드를 지우면 무엇이 잡히는가

남아 있는 실패 로그 74개(`~/.local/state/bdui/*/repo-operation-logs`, 마지막 시도가
0이 아닌 종료)에 같은 규칙을 색 코드를 지운 뒤 적용했다.

| 지금 요약 | 건수 | 색 코드 제거 뒤 |
|---|---|---|
| 첫 실패 줄이 이미 잡힘 | 29 | 그대로 |
| 마지막 줄로 떨어짐, 지운 뒤에도 실패 줄 없음 | 38 | 그대로 |
| `repo-ops verify: npm test failed` | 7 | 7건 모두 `FAIL <프로젝트> <시험 파일> > <describe> > <시험>` |
| 색 코드가 섞인 실패 줄 | 2 | 색 코드만 빠진 같은 문장(dotfiles `install.sh`의 `[ERROR]` 줄) |

7건은 시험별로 갈린다: `quick-fix-handoff.cross-runtime.test.js > pinned projection
drift` 4건, `placement/service.test.js` 2건, `repo-ops/script/verify.test.js` 1건.
통과한 시험의 stderr 줄이 실패 줄보다 먼저 잡힌 경우는 없었다.

### 2.3 여러 시험이 함께 실패할 때

vitest는 실패한 시험의 `FAIL` 줄을 시험 파일 경로 순으로 낸다. 두 로그
(`136ad73b4473…`, `a0ea8d06434b…`)는 마지막 시도에서 2개·3개 파일이 실패했고 첫 줄은
경로가 가장 앞선 `server/placement/service.test.js`였다. 같은 시도에서 함께 실패한
계약 사본 드리프트는 요약에 나오지 않는다.

### 2.4 이 지문을 읽는 곳

- 자기개선 집계 — `incidents.js`(재발 표지는 닫힌 Bead의 `incident_fp`와 같은 지문의
  나중 실패), dotfiles `src/shell/lib/projectmgr/self_improvement.py`(`incident_fp`,
  `incident_carry`, `incident_dismiss`를 지문 문자열로 대조). dotfiles 계약은 형식만
  정한다(`workflow-state.yaml` `incident_fp: {format: '<sha256-12-hex>'}`).
- 착지 수정 대기의 재실행 판정 — `scheduler.js:15454` `landingRerunVerdict`. 재실행이
  같은 지문으로 실패하면 `같은 실패 재발`로 소진하고, 다른 지문이면 그 새 실패의 흐름으로
  넘긴다(함수 주석, UI-1fss §4.2). `scheduler.js:22533` `landingSameCause`도 같은 비교다.
- 자가 수리의 실패 정체 — `resolution-ladder.js:44` `selfRepairFailureIdentity`,
  `scheduler.js:7795`(`no_progress` 판정), 계약 `per_failure_fingerprint: 1`.
- 자동 진행의 지문 확인 — `scheduler.js:14294`(대화를 연 때의 지문과 지금 지문 비교).
- 복구 분류 — `operation-recovery.js:75`. 첫 시도와 마지막 시도의 로그 다이제스트
  (`failure.fingerprint`, 출력 바이트의 SHA-256)가 같을 때만 요약에 실패 줄이 있는지
  보고, 있으면 `local_code_defect`, 없으면 `verification_failure`
  (`proof_gap: no_script_failure_line`)로 둔다. 두 작업은 다이제스트가 달라
  (`15cbe506…`→`f01fdf90…`, `68f2bf1b…`→`abc1579d…`) 이 분기에 들지 않았다.
- 표시 — 타임라인 `operation_failed` 이벤트 문장과 실패 카드·댓글이 같은 요약을
  인용한다. `pr-actions.js:3807`과 `completion-intent.js:1572`도 `scriptSummary`를
  쓴다.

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

지문 계산식은 바꾸지 않는다. 요약이 바뀌므로 vitest 실패의 지문은 첫 `FAIL` 줄,
즉 경로가 가장 앞선 실패 시험 하나를 가리키게 된다.

| 사례 | 결과 |
|---|---|
| 원인이 다르고 지금 요약이 같은 실패(UI-lxxf·UI-ypmqt) | 실패한 시험이 다르면 지문이 다르다 |
| 같은 원인의 재시도(같은 시험이 다시 실패) | 같은 `FAIL` 줄이라 지문이 같다. 한 작업 안에서는 지금처럼 마지막 시도의 출력만 본다(UI-ff7r §3.1) |
| 같은 바탕 원인이 다른 시험에서 터짐(UI-ypmqt의 두 시도처럼 `ENOTEMPTY`가 다른 파일) | 지문이 다르다. 바탕 원인을 묶는 일은 사람의 트리아지 몫으로 둔다 |
| 여러 시험이 함께 실패 | 경로가 가장 앞선 실패 시험이 지문이 된다(§2.3) |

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
- 색 코드가 섞인 실패 줄로 요약되던 다른 스크립트(§2.2의 2건)는 색 코드만 빠진 문장으로
  한 번 새 지문을 받는다.
- 배포 시점을 가로지르는 착지 수정 대기는 이전 작업(옛 요약)과 재실행 작업(새 요약)의
  지문이 다르게 나와 `같은 실패 재발` 대신 새 실패의 흐름으로 넘어갈 수 있다. 실패
  자체는 새 실패 행으로 남고 사라지지 않는다. 착지 수정 대기는 deploy 작업이고 deploy
  요약은 대부분 색 코드가 없어 영향이 드물다.

### 3.4 지문을 읽는 다른 판정에 생기는 변화

모두 각 판정이 원래 의도한 의미로 돌아가는 변화다. 따로 고치지 않는다.

- 착지 수정 대기·자가 수리: 수정 뒤 다른 시험이 실패하면 "같은 실패 재발"이 아니라 새
  실패로 판정된다(`landingRerunVerdict` 주석의 "another cause passes it into that new
  failure's own flow"). 자가 수리는 Bead당 상한(`per_bead_between_human_operations: 2`)이
  계속 묶는다.
- 복구 분류: 첫 시도와 마지막 시도의 로그 다이제스트가 같고 요약이 vitest `FAIL` 줄이면
  `verification_failure`(`no_script_failure_line`) 대신 `local_code_defect`가 된다.
  분류기가 실패 줄을 "스크립트가 결함을 스스로 알린 증거"로 쓰도록 설계된
  대로다. 시험 시간·임시 경로가 출력에 들어가 vitest 로그의 다이제스트는 거의 매번
  달라서 실제로는 드물다.
- 표시: 실패 카드·타임라인·댓글의 요약 문장이 `repo-ops verify: npm test failed`
  대신 실패한 시험 줄을 보인다.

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
4. 실패 시험이 다른 두 verify 작업은 서로 다른 지문으로 집계되고, 앞 지문에
   `incident_fp`를 단 닫힌 Bead가 있어도 뒤 작업은 `recurred_after_fix`가 아니다.
   같은 `FAIL` 줄의 두 작업은 한 지문에 `count: 2`다 —
   `server/worker/incidents.test.js`. 저장 요약을 입력으로 쓰므로 지금도 통과하는
   보존 확인이고, 저장 요약이 같으면 한 지문이 되는 지금 동작을 함께 고정한다.
5. 옛 요약(`repo-ops verify: npm test failed`)이 저장된 작업의 지문은 변경 전과 같은
   값이다 — `server/worker/incidents.test.js`. 보존 확인이다. 집계가 로그에서 요약을
   다시 뽑게 바꾸면 실패한다.
6. 첫·마지막 시도의 다이제스트가 같고 출력이 색 코드가 섞인 vitest 실패인 정산은
   `local_code_defect`로 분류된다 — `server/worker/repo-operation-coordinator.test.js`
   (정산에서 분류까지). 지금은 `verification_failure`·`no_script_failure_line`이다.
   `server/worker/operation-recovery.test.js`의 기존 `no_script_failure_line` 사례는
   색 코드 없는 출력으로 그대로 통과한다.

전체 묶음: `npm run tsc`, `npm run lint`, `npx vitest run --reporter=dot`.

## 5. 착지 뒤 확인

1. 배포 — 주인: Worker(`repo-ops/config.toml` `[deploy]`). 확인: 배포 스크립트가 읽는
   `healthz`의 `source_sha`가 머지 커밋이다.
2. 관측 인계 — 주인: 구현 세션이 PR 인도 전에 완료 보고서 `남은 것`에 `- 다음:` 줄로
   남긴다. 내용: 배포 뒤 처음 나오는 beads-ui `npm test` verify 실패의 타임라인 요약이
   `FAIL …` 줄이고, `/api/worker/incidents`에 `92a675a548d7`이 아닌 지문으로 나오는지.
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
- 관찰: 함께 실패한 시험 중 경로가 앞선 일시 실패가 지문을 가져가면 진짜 결함의 재발이
  그 회차에는 보이지 않는다(§2.3). 두 로그 모두 앞선 시험은 다른 시도·작업에서는
  통과한 시험이었다.
- 관찰: Bead 본문의 `## scope`는 지문·집계 파일을 적었지만 원인은 요약 추출에 있어 이
  스펙의 `scope`가 실제 변경 범위다. `resolution-ladder.js`와 `incidents.js`는 바꾸지
  않는다.
