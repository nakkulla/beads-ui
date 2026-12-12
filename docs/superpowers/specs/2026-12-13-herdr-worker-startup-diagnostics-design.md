---
scope:
  - server/worker/hub-attempt-start.js
  - server/worker/hub-attempt.js
  - server/worker/scheduler.js
  - server/worker/session-log.js
  - server/worker/runner/provider-outage.js
  - server/worker/runner/codex-outage.js
  - server/worker/runner/agy.js
  - server/routes/claude-usage.js
  - app/main.js
  - app/views/usage-meter.js
  - app/views/worker/lane-model.js
  - app/views/worker/running-grid.js
  - docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md
  - docs/superpowers/specs/2026-09-02-worker-operation-surface-unify-design.md
---

# Herdr Worker 시작 오류와 Claude 세션 재로그인 안내

## 목표

UI-gx5q에 기록된 장애에서는 계정별로 Claude를 여는 도구인 cswap이 세션 로그인 거부를 화면에 남기고 종료했다. Worker가 이 오류를 읽지 못해 일반 종료로 처리했다. 새 시도에서 확인된 시작 오류를 남기고, 같은 작업을 보는 Worker·모니터 카드에서 해당 계정의 재로그인 위치를 찾을 수 있게 한다.

비목표

- 배포 전에 끝난 시도의 기록 보충, 재분류, 재실행.
- 실제 계정 로그인이나 실제 Worker 재시도를 통한 검증.
- 로그인 자동 시작과 Discord 전송(UI-s4g1).
- 실행기와 정산 종류에 관계없이 터미널 화면 전체를 저장하는 기능.

## 검증된 전제

코드를 확인한 기준은 `origin/main` `503ef4963f5874b3b53aff402143b703d35d3613`이다.

- Claude·Codex·agy 자동 대화형 허브 실행은 터미널(TTY)의 입력과 두 출력을 그대로 물려받는다. 스트림 실행 분기는 오류 파일을 물려받고, 사람이 쓰는 별도 대화 창은 자동 실행 분기 밖이다 — server/worker/hub-attempt-start.js:249–269, 294–327, server/worker/runner/session.js:681–693, server/worker/scheduler.js:26686–26694.
- 허브 부트스트랩은 종료 상태를 `exit.json`에 쓰고 서버가 `release.json`을 쓸 때까지 남는다. 정산은 시도 ID와 창의 소유자를 확인한다 — server/worker/hub-attempt-start.js:294–342, server/worker/scheduler.js:16998–17028.
- Claude의 기존 분류기는 시도별 `stderr.log`의 오류를 읽는다. 러너는 이 파일을 미리 만들 수 있다 — server/worker/scheduler.js:4117–4134, 4233–4248, server/worker/runner/session.js:585–593, 681–693, server/worker/runner/provider-outage.js:18–33.
- Herdr의 새 Claude 시작은 대화가 열리기 전에 세션 ID를 할당한다. 현재 로그인 회복 경로는 ID가 있으면 재개를 선택하므로 기록이 만들어지지 않은 시도는 `prior_session_unavailable`로 끝날 수 있다 — server/worker/scheduler.js:17105–17128, 25628–25639, 25827, 31289–31306, 31897–31928.
- 설치된 cswap은 세션 로그인 거부를 표준 오류에 한 줄로 쓰고 코드 1로 끝낸다. [cswap 거부 처리](https://github.com/nakkulla/claude-swap/blob/a279d67fc1a1f0a1668de276dcd11939af116833/src/claude_swap/cli.py#L235-L237)
- Codex는 구조화된 인증 거부를 읽고 일반 표준 오류를 공급자 판정에 사용하지 않는다. agy의 표준 오류 신호는 `AGY_ERROR`이고 계정 로그인 보류에는 격리 실행 근거가 필요하다 — server/worker/runner/codex-outage.js:246–280, server/worker/runner/agy.js:416–446, server/worker/scheduler.js:4239–4257.
- Claude 사용량 응답은 현재 보류 중인 계정에 `loginHeld`를 붙인다. 해당 행의 조작은 이미 `steps: 'session'`을 보내며 서버는 해당 세션 로그인을 실행한다 — server/routes/claude-usage.js:637–659, app/views/usage-meter.js:2402–2415, server/routes/account-login.js:931–941.
- 설치된 Herdr 0.9.5의 `herdr pane read --help`에 `recent-unwrapped`와 텍스트 출력이 있다. Herdr는 화면에 표시된 출력을 돌려준다. [Herdr CLI 문서](https://herdr.dev/tui/docs/cli-reference/#read-sources)

## 시작 오류의 기록과 정산

자동 대화형 허브의 시작 경계를 기존 부트스트랩이 소유한다. 자식의 입력·출력 연결과 프로세스 그룹을 그대로 두어 키 입력, 창 크기 변경, 화면 표시, 종료 신호가 같은 경로를 타게 한다. 부트스트랩이 `exit.json`을 쓰기 전에만 필요한 시작 오류를 읽고, 완료 후에는 기존 정산에 넘긴다.

첫 지원 대상은 이번에 확인한 cswap 계정 거부다. Claude를 명시적으로 cswap 계정으로 띄웠고, 종료 코드가 1이며, 이 실행에서 대화가 초기화되지 않았고, 취소나 종료 요청이 없는 경우에만 읽는다. 새 시작과 같은 대화를 재개하려던 시작 모두 현재 시도의 초기화 근거를 기준으로 삼는다. 이전 대화가 파일에 남아 있는지는 초기화 근거와 구별한다.

화면에서 현재 시작 이후 출력임을 확인한 고유한 줄만 쓴다. 예를 들어 이 시작의 경계를 표시한 뒤 Herdr의 자동 줄바꿈을 푼 최근 출력에서 그 경계 이후를 취한다. 답을 입력한 창, 다른 시도의 화면, 중복되거나 모호한 후보, 멀티플렉서 읽기 실패는 보류의 근거가 되지 않는다. 창 번호와 시작 경계, 계정이 모두 맞아야 한다. 정확한 cswap 거부 형식은 기존 판정기에서 공유하고, 오류의 두 계정 번호 및 실행 계정을 대조한다. 실행기 명령·프롬프트를 화면 오류로 해석할 수 있는 넓은 문자열 탐색은 범위 밖이다.

보관할 화면 데이터는 검증한 cswap 오류 한 줄이다. `stderr.log`가 이미 만들어져 있어도 한 줄을 쓰기 전에 소유자 전용 권한(`0600`)을 적용한다. 화면 전체나 입력은 상태·로그·카드에 저장하지 않는다. 읽기 시간과 출력 크기를 제한하며, 빈 응답, 시간 초과, 경계 유실, 권한 설정·보관 실패에는 기존 종료 기록을 남긴다. 수집 실패를 로그인 실패로 기록하지 않는다. 분류를 위한 오류 파일 기록은 `exit.json`보다 먼저 완료한다.

기존 계정 보류가 적용되면 그 계정만 보류하고 일반 실패 재시도·재개 건수를 올리지 않는다. 이후 계정이 회복됐는지는 기존 공급자 확인이 결정한다. 카드 조작은 보류를 풀거나 작업을 재시도하지 않는다. Codex·agy의 기존 구조화된 결과 판정 및 스트림 경로의 원래 오류 입력을 보존한다.

이 시작의 로그인 거부와 대화 초기화 전 종료를 시도·실행 식별자에 묶어 남긴다. 서버를 다시 띄워도 정산과 회복은 그 시도의 근거를 읽는다. 공급자가 회복을 확인하고 기존 회복 자격을 충족하면, 새 시작으로 요청했던 시도에서 할당만 된 세션 ID와 초기화·대화 기록 부재를 확인해 같은 계정과 설정으로 새 대화를 한 번 연다. 보류 중에는 시작하지 않는다. 기존 회복 횟수 제한과 중복 방지를 그대로 적용한다. 재개하려던 유효한 대화가 있으면 기존 재개 경로를 사용한다. 시도가 이미 초기화됐거나 기록의 부재를 확인할 수 없으면 새 시작을 강제하지 않는다. 대화 시작 후의 구조화된 로그인 거부는 기존 판정(ADR UI-83wd)을 따른다.

## 카드와 재로그인

같은 시도의 확인된 로그인 보류는 두 작업 탭의 공용 카드 입력에서 만든다. 슬롯 3의 보류 이유는 `계정 N 로그인 풀림 · 재로그인 필요`로 표시한다. 현재 계정 번호를 확정할 수 없으면 확인된 계정 이름과 상태만 표시한다. 슬롯 6의 `[재로그인]` 진입은 공용 `.op-btn`으로 만들고, 기존 사용량 영역에서 해당 계정의 세션 재로그인 조작을 찾을 수 있게 한다. 카드 클릭만으로 로그인 명령을 실행하지 않는다. 탭을 옮기는 사이 계정 번호가 바뀌면 현재 목록과 계정 키를 다시 맞춘다. 키를 대조하지 못하면 재로그인 대상 선택을 넘기지 않는다.

기존 계정 선택과 취소 화면을 사용한다. 카드 공용 규칙의 슬롯 3·6 및 조작 표에 이 배치를 기록한다. Worker와 모니터의 렌더러에는 같은 원인과 조작을 공급한다.

## 조사한 대안

- 권고안은 Herdr가 가진 시작 화면에서 확인된 한 줄을 골라 기록한다. 원래 터미널을 유지하고, 실측한 오류와 기존 세션 재로그인 경로를 한 번에 연결한다.
- 오류 출력 전체가 필요하면 실행기에서 시작 진단을 별도로 내보내고 그 경계를 검증해야 한다. [Node.js stdio](https://nodejs.org/api/child_process.html#optionsstdio)의 파이프는 오류 출력을 수집할 수 있지만 그 연결의 TTY 속성이 달라진다. [script](https://man7.org/linux/man-pages/man1/script.1.html) 방식은 터미널을 유지하면서 화면을 기록하므로 오류 출력만 골라내는 출처로는 쓸 수 없다.

## 검증

### Test scope

- `server/worker/tmux-launcher-hub.test.js`의 실제 부트스트랩과 가짜 자식·Herdr로 초기화 전 cswap 거부 한 줄만 `exit.json`보다 먼저 해당 시도의 `stderr.log`에 남는지 검증한다. 미리 만든 오류 파일도 쓰기 전에 `0600`이 되는지 확인한다. 현재 코드는 대화형 오류 파일에 그 줄을 남기지 않는다.
- 같은 경계에서 모의 읽기의 시간 초과·타 창·타 계정·경계 이전 줄·초기화 후 실패·취소·정상 종료가 거부 근거로 기록되지 않는지 검증한다. 단독 가짜 프로세스를 연결한 터미널에서 입력과 두 출력의 TTY 속성, 창 크기 전달과 종료 처리를 대조한다. 가짜 입력만 쓴다.
- `server/worker/scheduler.test.js`의 허브 정산 경로에 모의 오류를 넣어 시도의 계정에만 보류가 생기고 일반 재시도·재개가 예약되지 않는지 검증한다. 기존 stderr 전용 테스트와 달리 허브 종료에서 출발한다. 재기동 후 같은 시도에 보류가 중복되지 않는지 대조한다. 기존 Claude 스트림 분류, Codex 로컬 오류, agy 격리 계정 판정은 보존 검사다.
- 같은 허브 경로에서 세션 ID가 미리 할당된 새 시작이 거부되는 경우를 검증한다. 가짜 공급자 응답이 보류일 때는 실행 요청이 0건이며, 회복이 확인되면 가짜 실행기가 같은 계정과 설정으로 새 대화 요청을 한 번 받는다. 회복 결과를 다시 처리해도 중복 실행과 일반 재시도·재개 건수 증가가 없다. 유효한 이전 대화는 기존 재개 경로를 타며, 이미 초기화된 시도와 기록 부재를 확인할 수 없는 시도에는 새 대화가 예약되지 않는다.
- `app/views/monitor/card-parity.test.js`와 `app/views/usage-meter.test.js`에서 동일한 보류 카드, 대상 계정 전달, 계정 불일치 때 조작 생략을 확인한다. 현재 작업 카드에는 해당 계정의 세션 재로그인 진입이 없다. 누른 뒤 열리는 로그인 동작은 모의 요청으로 대조한다.
- 저장소 표준 검증은 `npm run tsc`, `npm run lint`, 변경 파일 포맷, `npx vitest run --reporter=dot`이다.

### 실행 순서

1. 가짜 실행기로 자동 대화형 시작 오류의 실패 검증을 고정하고 부트스트랩에 기록을 연결한다.
2. 같은 검증 입력을 종료 정산과 가짜 공급자 회복까지 보내 계정별 보류와 회복을 입증한다.
3. 공용 보류 카드와 기존 사용량 계정 조작을 연결해서 두 탭과 좁은 폭을 검증한다.
4. 전체 검증과 한 번의 통합 리뷰를 거쳐 한 PR로 전달한다.

## 착지 뒤 확인

1. 머지된 커밋의 `repo-ops/config.toml`에 선언된 `[deploy]`를 Worker가 실행한다. 공유 서비스 배포 영수증에서 배포 커밋과 결과를 확인한다.
2. 배포된 서버의 프로세스 경로와 포트, HTTP 응답을 확인한다. 재개 지점은 머지 SHA의 배포 영수증이며 작업 재실행이나 로그인은 검증의 전제가 아니다.

## 결정 (ADR 후보)

- 없음 — 실행기의 터미널 연결, 공급자 보류, 계정 로그인 계약을 재사용한다. 시작 오류 보관 범위와 카드 진입은 이 사양과 작업 카드 배치 문서가 소유한다.
