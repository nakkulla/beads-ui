---
scope:
  - server/worker/verification-command.js
  - server/worker/verification-reporter.js
  - server/worker/verification-rerun.js
  - server/worker/verification-queue.integration.test.js
  - scripts/run-verification.test.js
  - repo-ops/script/verify
  - repo-ops/script/verify.test.js
  - AGENTS.md
---

# 전체 검사의 멈춤을 시험 하나 단위로 판정하고 중단 뒤에도 이어 간다 (UI-l5ei)

## 목표

기기가 바빠 자리를 적게 받아도 멀쩡한 전체 검사가 "멈춤"으로 중단되지 않게 한다. 정말
멈춘 검사는 지금처럼 300초 안에 끝내고, 어느 파일에서 멈췄는지 기록에 남긴다. 중단이
확인된 검사는 원인을 고친 뒤 사람에게 묻지 않고 같은 요청으로 다시 검사할 수 있게 한다.

사용자 결정은 다음과 같다.

- 멈춤은 시험 하나가 끝났는지로 판단하고 300초는 그대로 둔다 (2026-12-25 답).
- 중단 뒤 자동으로 이어 가도록 dotfiles 규칙도 함께 고치고 먼저 반영한다 (2026-12-25 답).
- 다시 검사하는 일은 묻지 않고 진행한다. 가장 큰 피해는 멈추는 것이다 (2026-12-23 기준).

### 원인

이슈 본문의 가설은 "다른 파일이 모두 끝나고 이 파일만 남았다"였다. 기록은 다르다.
중단된 실행은 자리를 15개 요청하고 **1개만** 받아 파일을 하나씩 돌렸다. 시험 약 2만
8천 개 중 15,155개만 끝난 상태였다. 감시는 파일이 끝날 때만 시간을 새로 재므로, 자리가
하나면 "진전 없는 시간"은 파일 하나의 길이와 같다.
`server/worker/verification-queue.integration.test.js`는 UI-f4a5 병합(2026-12-24 19:09)
전 112~126초였고 그 뒤 단독 실행에서 282~361초가 걸렸다. 한도 300초와 겹치므로, 자리를
하나만 받은 인계 전 전체 검사는 멀쩡해도 중단된다. 그 병합 뒤 자리 하나로 돈 관리 검사는
한 건이었고 그것이 중단됐다.

비목표:

- 긴 통합 시험 파일을 나누는 것. 사용자가 판정 단위 변경을 골랐다.
- 300초와 600초 한도 값, 자리 배정 규칙과 우선순위.
- 시작하지 못한 검사(자리 대기 만료), 명시 기한 만료, 취소, 결과를 잃은 검사(125)의 처리.
- Worker의 PR 검증·배포 작업이 124를 정산하고 재시도하는 규칙 (UI-eliy가 반영한 규칙).
- 간헐 실패 시험의 수정. UI-eliy가 이미 고쳤다.
- UI-46uj의 5초 시험 제한, UI-x7i3의 기준 실패 판정.
- UI-smw3의 창, 작업 폴더, 요청 기록을 이 작업이 직접 고치는 것.

## 검증된 전제

beads-ui 기준은 `64a23a4ea27d68df3b2109085b808d90be8f3938`, dotfiles 기준은
`1910097093860545fbd8388a6347f193cf7a477b`다.

- 감시는 새 식별자를 받을 때만 300초를 다시 잰다 — server/worker/verification-command.js:45
- 보고기는 시험 파일이 끝날 때만 식별자를 보낸다 — server/worker/verification-reporter.js:50
- 실패한 파일의 단독 재실행도 같은 감시를 받고, 거기서 중단되면 판정이 열린 채 남는다 —
  server/worker/verification-command.js:667
- 중단은 종료 코드 124로 기록하며 남은 파일은 적지 않는다 —
  server/worker/verification-command.js:676, server/worker/verification-command.js:735
- PR 검증 스크립트도 파일이 끝날 때만 진행을 알린다. 한도는 600초다 —
  repo-ops/script/verify:273, repo-ops/config.toml:22
- 중단된 실행(접수 번호 680)의 `granted`는 1, 종료 코드는 124, 상태는 `finished`이고 결과
  확인 시각도 있다 — `requests.sqlite3`를 읽기 전용으로 조회
- 단독 재실행이 이 파일에서 282초 걸려 한도까지 18초 남은 실행이 있다 — 2026-12-24 21:47
  종료된 실행의 출력 원본
- 저장소 시험이 명시한 시간 제한은 가장 길어도 90초이고, 이 파일의 시험 하나는 가장 길 때
  약 26초였다 — 시험 파일의 제한 인자 검색, UI-smw3 진단 로그 3건
- 설치된 Vitest 4.0.15는 시험 하나가 끝날 때 `onTestCaseResult`를 부른다. 1초짜리 시험 8개
  파일에서 신호 간격이 8.3초에서 1.3초로 줄었고, 시험 3만 개에서 총 시간은 1.17초와
  1.23초였다 — 임시 복제본에서 실제 Vitest로 측정
- 간헐 실패 시험은 인계 판정이 검사 상태를 먼저 읽고 완료 기록을 나중에 읽은 제품 결함
  때문이었다. UI-eliy가 완료 기록을 본 뒤 상태를 다시 읽게 고치고 순서를 고정한 시험을
  넣었다. 새 기준에서는 순서를 고정한 재현도 통과한다 — server/worker/verification-handoff.js:714,
  임시 복제본에서 확인
- dotfiles의 승인 도우미와 공통 실행기는 124 미만의 종료만 확정 실패로 받는다 —
  dotfiles/src/shared/skills/flow/workflow/scripts/worker-repair-check.py:539,
  dotfiles/src/shell/lib/verification_resources/queue.py:929
- 사용자가 승인한 한 번의 새 검사도 원래 검사의 종료가 124면 거절한다 —
  dotfiles/src/shell/lib/verification_resources/queue.py:1903
- 두 곳의 비교를 함께 넓혀야 "중단 → 최신 main만 병합 → 관련 시험 통과 → 다음 회차 통과"가
  이어진다. 도우미만 넓히면 `authorize-repair`에서 막힌다 — 임시 복제본에서 Worker와 직접
  세션 두 경우로 확인
- 공통 실행기는 시작 전에 정한 위치에서 저장소가 남긴 종료 기록을 직접 읽고, 접수·회차·출력
  해시를 대조하는 기능을 이미 갖고 있다. 접수 번호 680은 이 대조를 통과해 124가 나온다 —
  dotfiles/src/shell/lib/verification_resources/queue.py:734, 운영 기록을 읽기 전용으로 조회
- 이 대조를 124의 조건으로 넣으면 위 경로는 Worker와 직접 세션 모두 통과하고, 저장소의 종료
  기록을 치우면 둘 다 거절된다 — 임시 복제본에서 확인
- dotfiles 검사는 안쪽 자리 대기가 만료되면 종료 기록 없이 124를 돌려준다. 바깥 요청은
  `finished`가 될 수 있어 상태와 종료 코드만으로는 실제 중단과 구별되지 않는다 —
  dotfiles/scripts/test-evidence.py:1907
- 중단된 실행 680에서 돌던 파일은 `verification-queue.integration.test.js`다. 자리가 하나였고,
  이 파일의 이름이 찍힌 시험부터 60개가 남았는데 그 뒤 끝난 시험은 51개뿐이다 — 출력 원본과
  같은 후보의 단독 실행 로그(시험 84개)를 대조
- 전체 검사의 소유자 절차는 `execution-dispatch.md`가 주인이고 시간 초과 문장은 309행과 337행에
  있다 — `scripts/instruction-find.py timeout`, dotfiles/docs/agents/instruction-sot.yaml:68
- 명시 기한이 지나 끝난 실행은 `finished`가 아니라 `expired`다 —
  dotfiles/src/shell/lib/verification_resources/queue.py:535
- 자리를 받지 못한 검사도 124로 끝나지만 시작 기록이 없고 `not_run`으로 구별한다 —
  dotfiles/docs/contracts/verification-resources.md:36,
  dotfiles/docs/contracts/verification-resources.md:51
- UI-smw3의 시도는 선행 이슈 대기 상태다. 적힌 조건에 병합 커밋 요구가 없어 Worker는
  UI-l5ei의 닫힘만 확인해 되돌리고, 조건 자체는 돌아온 세션이 직접 확인한다 —
  server/worker/prerequisite-handoff.js:301, server/worker/prerequisite-handoff.js:563,
  server/worker/prerequisite-handoff.js:471

## 다른 도구의 방식

- CircleCI와 Bitrise는 한동안 출력이 없으면 중단한다. 의미 없는 출력도 시간을 늘리므로
  이 저장소가 이미 버린 방식이다.
  <https://support.circleci.com/hc/en-us/articles/360007188574>,
  <https://docs.bitrise.io/en/bitrise-ci/workflows-and-pipelines/steps/detecting-and-aborting-hanging-steps>
- cargo-nextest는 시험 하나마다 시간을 재고 느리거나 멈춘 시험의 이름을 보여 준다.
  <https://nexte.st/book/slow-tests>

## 설계

### 1. 진전의 단위 (beads-ui)

결정: 관리되는 인계 전 전체 검사와 PR 검증의 전체 검사는 **새 시험 하나가 끝날 때마다**
진전으로 본다. 통과, 실패, 건너뜀을 모두 끝난 것으로 치고 같은 시험은 한 번만 센다. 시험이
없거나 불러오다 실패한 파일을 위해 파일의 끝도 지금처럼 한 번 센다.

- 로그 출력, 자리 배정, 상태 조회, 시험의 시작은 진전이 아니다.
- 한도와 시계의 시작점은 그대로다. 첫 전체 실행, 단독 재실행, 도구가 바뀐 뒤의 재검사는
  각자 시작한 때부터 새로 잰다.
- 신호는 지금의 전용 통로로만 보낸다. PR 검증 스크립트는 한 번 확인할 때 새로 끝난 시험이
  있으면 순번을 한 번 올린다. 시험 수만큼 줄을 쓰지 않으며 Worker가 읽는 순번 형식과 뜻은
  바뀌지 않는다. 인계 전 검사의 통로는 보고기와 실행기가 같은 커밋에서만 쓰는 내부 형식이라
  2절에 필요한 파일의 시작, 시험의 이름과 끝을 함께 보낸다. 시계는 끝난 신호로만 늘린다.
- 감시가 없는 실행(직접 `npm test`, 파일을 고른 실행)은 바뀌지 않는다.

진전은 성공의 근거가 아니다. 통과는 지금처럼 종료 코드와 결과 기록으로만 정한다.

### 2. 중단 기록 (beads-ui)

감시가 실행을 중단하면 출력 원본에 한 줄, 종료 기록에 같은 내용의 항목을 남긴다.

- 한도, 배정받은 자리 수, 끝나지 않은 파일의 상대 경로와 프로젝트
- 파일마다 끝난 시험 수와 마지막으로 끝난 시험의 이름

불러오는 중에 멈춘 파일도 이름이 나와야 한다. 시작한 파일을 알 수 없으면 "확인하지 못함"으로
적는다. 이 기록을 만들지 못해도 중단과 종료 코드 124는 그대로다. 단독 재실행이 중단되면
출력에 같은 줄을 남기고 기존 판정(첫 실행의 실패 유지)을 바꾸지 않는다.

예: `verification: stopped after 300s without a finished test (1 worker): server/worker/a.test.js (51 finished, last: …)`

### 3. 확인된 중단의 다음 회차 (dotfiles)

결정: **시작한 명령이 스스로 124로 끝났고** 다음이 모두 맞으면 확정 실패로 다룬다.

- 요청 상태가 `finished`이고 자식 프로세스 그룹이 끝났다.
- 공통 실행기가 시작 전에 정한 위치에서 **저장소가 남긴 종료 기록을 직접 읽어** 124임을
  확인했다. 접수, 회차, 후보와 출력 원본의 해시도 맞아야 한다.

종료 코드와 상태만으로는 받지 않는다. 안쪽 단계가 자리를 못 받아 124로 끝난 검사는 종료
기록이 없거나 `not_run`이므로 지금처럼 거절된다. 호출자가 보낸 종료 코드나 해시는 이 확인을
대신하지 못한다. 확인은 공통 실행기가 하고 결과 응답에 담으며, 도우미는 그 응답이 있을 때만
실패로 기록한다. 응답의 키 이름은 계약 문서가 정한다.

그 뒤는 기존 "진전에 따른 재검증"과 같다. 도우미에 실패 항목과 원인을 내고, 원인을 고쳤거나
최신 기준을 합친 후보에서 관련 시험을 통과시키면 같은 요청의 다음 회차가 묻지 않고 열린다.
내용이 바뀌지 않은 후보는 기존 규칙대로 회복 근거가 필요하다. 고친 것 없이 같은 원인이
되풀이되면 기존 규칙대로 멈춘다. 횟수, 기한, 취소, 수리 금지, 소유권 규칙은 바뀌지 않는다.

- 적용 대상은 도우미의 결과 확인, 공통 실행기의 다음 회차 예약, 소진된 원래 검사 뒤에
  사용자가 승인한 한 번의 새 검사다. 공유 실행과 직접 실행 모두 세 곳이 같은 확인을 쓴다.
- 125, `expired`, `unknown`, 취소, `not_run`은 지금처럼 확정 실패가 아니다.
- 수동 재검사의 대기 순서(`priority.py`)는 순서만 정하므로 바꾸지 않는다. PR 작업의 이전 실행
  대조와 자원 회복 관찰의 종료 코드 비교도 대상이 아니다.
- 실패 항목은 중단 때 **돌고 있던, 끝나지 않은 파일**이다. 2절의 기록에서 읽는다. 관련 검사는
  새 후보에서 그 파일들을 단독으로 끝까지 돌려 통과시키는 것이다. 그 파일이 단독으로 통과해도
  실패 항목에서 빼지 않는다. 실제 원인(예: 자리 하나와 파일 단위 감시)은 원인 칸에 적는다.
- 2절의 기록이 없는 옛 중단에서 출력에 마지막으로 나온 파일 이름은 단서일 뿐이다. 배정 자리,
  그 파일에 남은 시험 수와 이후 끝난 시험 수처럼 중단 때 그 파일이 돌고 있었음을 보이는 근거가
  있을 때만 실패 항목으로 적는다. 접수 번호 680은 위 전제의 대조로 이 조건을 채운다.
- 돌고 있던 파일을 확인하지 못했거나 관련 검사가 통과하지 않으면 회차를 열지 않는다.
  Worker는 방향을 묻지 않고 기존 기술 대기로 근거를 남긴다.
- 공통 실행기는 `capabilities`에 `stopped-check-v1`을 알린다. 도우미는 이 기능이 있을 때만
  124를 확정 실패로 기록하고, 없으면 지금처럼 기록을 남기지 않고 거절한다.
- 규칙의 정본은 `docs/contracts/verification-resources.md`의 "Worker의 진전에 따른 재검증"이고
  소유자의 절차는 workflow의 `references/execution-dispatch.md`다. 두 문서에서 "시간 초과는
  수리를 허가하지 못한다"는 문장을 위 구분에 맞춘다.

도구 판본 변경처럼 "성립하지 않은 실행"으로 돌리고 횟수를 돌려주는 방법은 쓰지 않는다. 그
절차는 같은 후보를 다시 준비하는 길이라, 고친 후보로 넘어가야 하는 이 경우에 맞지 않는다.

도우미와 실행기는 같은 dotfiles 배포로 바뀐다. 한쪽만 새 판본인 짧은 동안에는 지금처럼
거절되므로 배포가 끝난 뒤 다시 부르면 된다.

### 4. 지침 (beads-ui)

`AGENTS.md`의 "새 파일의 첫 완료 뒤 300초"를 시험 단위로 고친다. 중단 뒤 절차는 복사하지 않고
workflow의 `execution-dispatch.md`를 가리킨다.

## 겹치는 작업과 순서

- **UI-eliy** (반영됨): 자리 대기 만료(시작 전)를 실행 안 됨으로 보류한다. 멈춤(시작 후)과 뜻이
  다르며, 시작 전 124에 2절의 기록이나 3절의 규칙을 적용하지 않는다. 이슈 본문의 간헐 실패
  시험은 이 작업에서 원인과 함께 고쳐졌으므로 여기서 다시 고치지 않는다. 통합 시험 파일의
  시험도 늘어 1절의 필요가 더 커졌다.
- **UI-bzom** (선행 대기): 승인된 스펙이 파일별 무진전 감시를 보존 대상으로 적었다. 자리를
  나누는 단위는 파일 그대로이고 멈춤을 재는 단위만 시험으로 바뀐다. UI-bzom은 구현에 들어갈
  때 이 단위를 보존 대상으로 삼는다.
- **UI-x7i3** (구현 전): 같은 보고기와 판정 파일을 고친다. 기준 복제본의 시험 실행에는 이
  단위가 그대로 적용된다. 복제 같은 Git 단계의 300초 한도는 UI-x7i3 소유다.
- **UI-f4a5** (반영됨): 승인된 스펙 `2026-12-22-verification-input-change-design.md`가 재검사의
  124를 "수정이나 재실행의 근거로 쓰지 않는다"고 적었다. 3절이 이 문장을 대신한다. 도구 변경에
  따른 재검사가 한 실행에 한 번이라는 규칙은 그대로다.
- **UI-46uj** (구현 전): 5초 시험 제한 때문에 종료 코드 1로 실패하는 다른 문제다. 겹치는
  파일이 없다.

## Test scope

dotfiles:

- D1 `tests/test_worker_repair_check.py`: 시작한 검사가 124로 끝났고 기록이 맞으면 `--result`가
  `failed`를, 기준만 합친 후보와 통과한 관련 검사를 담은 `--repair`가 `run`을 돌려준다. Worker와
  직접 세션 모두 확인한다. 지금은 `exit unconfirmed`로 막힌다.
- D2 같은 파일: 고친 것 없이 같은 원인이 되풀이되면 `no_progress`로 기다린다. 125, 출력 해시
  불일치, 저장소의 종료 기록이 없는 124는 계속 거절하고 실패로 기록하지 않는다. 앞은 지금
  도달할 수 없어 실패하고, 뒤는 보존 검사다.
- D3 `tests/verification_resources_test.py`: `finished`이고 종료가 124인 회차에 다음 회차가 한 번
  예약되고 `capabilities`에 `stopped-check-v1`이 있다. 지금은 거절된다. `expired`와 자리 대기
  만료의 124, 바깥은 `finished`지만 안쪽이 `not_run`이거나 종료 기록이 없는 124에는 예약되지
  않는다(보존 검사). 공유 실행과 직접 실행을 모두 본다.
- D4 같은 파일: 원래 검사가 124로 끝나 소진된 반영 차례에서 사용자가 승인한 새 검사 한 번이
  접수된다. 지금은 `original check not exhausted`로 거절된다. 종료 기록이 없으면 계속
  거절된다(보존 검사).
- 전체: dotfiles 필수 검사(`scripts/run-tests.sh --tier required`).

beads-ui:

- B1 `scripts/run-verification.test.js`: 한 파일에서 서로 다른 두 시험이 끝난 신호가 실제 보고기와
  실행기의 수신을 거쳐 시계를 새로 시작한다. 지금은 파일이 끝날 때만 신호가 온다. 같은
  식별자의 반복이 시계를 늘리지 않는 것은 보존 검사다.
- B2 `server/worker/verification-queue.integration.test.js`: 실제 Vitest로 한 파일의 총 길이가
  줄인 한도를 넘지만 시험마다 끝나는 검사가 자리 하나에서 통과한다. 지금은 124로 중단된다.
- B3 같은 파일: 시험 하나가 돌아오지 않거나 파일을 불러오다 멈추면 124로 끝나고, 출력과 종료
  기록에 그 파일과 자리 수가 남는다. 지금은 이름이 없다. 종료 124와 자식 정리는 보존 검사다.
- B4 `repo-ops/script/verify.test.js`: 실제 Vitest의 한 파일에서 시험들이 서로 다른 확인 구간에
  끝나면 구간마다 진행 순번이 오른다. 지금은 파일당 한 번이다. 한 구간에 여러 시험이 끝나면
  순번은 한 번만 오른다. 멈춘 시험에서 순번이 더 오르지 않는 것은 보존 검사다.
- B5 `server/worker/verification-queue.integration.test.js`: 설치된 dotfiles로 "실제 중단 → 새 종료
  기록에서 끝나지 않은 파일을 읽음 → 기준만 합친 후보에서 그 파일을 단독 통과 → 다음 회차
  통과"를 공유 실행과 직접 실행에서 확인한다. 지금은 종료 기록에 파일이 없어 실패한다. 설치된
  실행기에 `stopped-check-v1`이 없으면 이웃 시험처럼 건너뛴다. 이 이슈의 인계 때는 건너뛰지
  않고 통과한 결과를 작업 기록에 남긴다. 이것이 설치된 dotfiles 규칙의 수용 확인을 겸한다.
- B6 이 이슈의 인계 전 전체 검사는 명령에 `--maxWorkers=1`을 붙여 돌린다. 결함이 난 조건
  그대로 전체 검사가 끝나는지 보는 수용 기준이며, 돌아온 UI-smw3 세션이 확인할 근거다. 약
  25~30분이 걸린다. 지금은 통합 시험 파일이 300초를 넘기면 중단된다. 282초에 끝난 관측도 있어
  변경 전에 항상 실패하는 시험은 아니다.
- 전체: `npm run tsc`, `npm run lint`, 변경 파일 Prettier, B6의 전체 검사
  (`npm test -- --reporter=dot --maxWorkers=1`).

## 착지 뒤 확인

1. dotfiles의 `[deploy]` 스크립트가 도우미와 공통 실행기를 설치하고 기존 설치 확인을 마친다.
   배포 절차는 바꾸지 않는다. 설치된 규칙이 실제로 도는지는 뒤이은 beads-ui 작업이 구현 진입 때
   `capabilities`의 `stopped-check-v1`을, 인계 전에 B5의 통과를 확인해 기록한다. 없거나
   실패하면 beads-ui를 인계하지 않는다.
2. beads-ui의 `[deploy]` 스크립트가 공유 서버를 재시작하고, 병합을 마무리하는 Worker가 서버가
   보고하는 커밋과 응답을 확인한다. 진행 중인 다른 작업 폴더는 최신 main을 합칠 때 새 감시를
   받는다.
3. UI-l5ei가 닫히면 Worker가 UI-smw3를 기존 선행 대기 복귀로 잇는다. **돌아온 UI-smw3 세션**이
   선행 조건 확인의 일부로 접수 번호 679를 도우미로 다시 읽고, 680의 중단 결과를 낸 뒤 최신
   main을 합쳐 다음 회차를 받는다. UI-l5ei의 완료 조건은 아니다.
   - 도우미가 사유 없는 `wait`을 돌려주거나 회차가 아직 자리를 기다리면 진행 중이다. 같은 접수
     번호를 계속 본다. `no_progress`처럼 사유가 있는 `wait`은 그 사유의 기존 절차를 따른다.
   - `blocked`면 거절이다. 새 요청을 만들지 않고 사유를 기존 기술 대기와 작업 보고서에 남긴다.
   - 도중에 끊기면 같은 승인과 접수 번호로 도우미를 다시 불러 마지막 상태부터 잇는다.
   - `generation` 2의 결과와 앞 회차의 124가 함께 남으면 복귀가 확인된 것이다.

중단되면 마지막으로 확인된 번호의 다음 단계부터 잇는다.

## 경계·후속

- 관찰: 통합 시험 파일 하나(약 5분 20초)가 전체 검사 시간을 거의 정한다 — 나누면 검사가
  빨라지지만 멈춤 판정과는 무관하고, 같은 파일을 고치는 UI-bzom이 기다리고 있다.

## 결정 (ADR 후보)

- 전제: ADR UI-wi8a — 시간 연장은 전용 통로로 알린 진전만 인정하고 성공은 종료 결과로
  판정한다. 단위만 시험으로 좁히고 통로와 판정은 그대로 둔다.
- 전제: ADR dotfiles/dotfiles-nhnyd-2 — 확정 실패 하나에 후속 실행 하나만 연결한다.
- 전제: ADR dotfiles/dotfiles-vpkz8 — 자동 전체 검사는 묻지 않고 이어 가고 고친 것 없이 같은
  실패가 되풀이될 때만 멈춘다. 중단이 확인된 검사에도 이 결정을 적용한다.
- 전제: ADR dotfiles/dotfiles-torau — 자리를 받지 못한 124는 실행 안 됨이며 실패가 아니다.
- 멈춤을 재는 단위를 시험으로 바꾸는 것. 한 저장소 안의 한도 운영 세부이고 보고기와 지침에
  이유를 적을 수 있다 → ADR 아님
- 확인된 중단을 확정 실패로 다루는 것. 새 선택이 아니라 위 두 결정의 적용 범위를 분명히 한
  것이고 계약 문서가 이유를 가진다 → ADR 아님

<!-- shared-spec-v1
{"original":"progress","plan":null,"tasks":[
{"name":"stopped-round","title":"중단이 확인된 전체 검사도 원인을 고친 뒤 묻지 않고 다음 회차로 이어 간다","workspace":"dotfiles","repo":"git@github.com:nakkulla/dotfiles.git","base":"main","prefix":"dotfiles","scope":["docs/contracts/verification-resources.md","src/shell/lib/verification_resources/queue.py","src/shared/skills/flow/workflow/references/execution-dispatch.md","src/shared/skills/flow/workflow/scripts/worker-repair-check.py","tests/verification_resources_test.py","tests/test_worker_repair_check.py"],"needs":[],"done":"시작한 검사가 124로 끝나고 기록이 확인되면 확정 실패로 받아 같은 요청의 다음 회차와 사용자가 승인한 새 검사를 열고, 125·기한 만료·취소·실행 안 됨은 지금처럼 거절한다","verify":"Test scope의 dotfiles 항목과 dotfiles 필수 검사","adr":[],"split":"도우미와 공통 실행기는 dotfiles가 설치하고 배포한다"},
{"name":"progress","title":"인계 전 전체 검사가 긴 통합 시험 파일 하나 때문에 300초 무진전 중단으로 끝나지 않게 한다","workspace":"beads-ui","repo":"git@github.com:nakkulla/beads-ui.git","base":"main","prefix":"UI","scope":["server/worker/verification-command.js","server/worker/verification-reporter.js","server/worker/verification-rerun.js","server/worker/verification-queue.integration.test.js","scripts/run-verification.test.js","repo-ops/script/verify","repo-ops/script/verify.test.js","AGENTS.md"],"needs":["stopped-round"],"done":"전체 검사의 멈춤을 시험 하나 단위로 판정하고 중단 때 남은 파일을 기록하며, 중단된 검사가 다음 회차에서 통과하는 경로가 설치된 dotfiles로 확인된다","verify":"Test scope의 beads-ui 항목과 beads-ui 필수 검사","adr":[],"split":"beads-ui는 다른 Git 대상이고 서버를 따로 배포하며, 설치된 dotfiles 규칙이 있어야 B5와 UI-smw3의 복귀를 확인할 수 있다"}
]}
-->
