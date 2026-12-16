---
scope:
  - server/worker/scheduler.js
  - server/worker/resource-sampler.js
  - server/worker/verification-records.js
  - server/timing-settings.js
  - app/views/worker/
  - app/views/monitor/
  - app/views/settings-dialog/timing-section.js
  - app/protocol
  - types/
  - docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md
---

# CPU가 계속 바쁘면 새 세션 시작을 잠시 미루고 검증 자리 조절을 직접 켠다 (UI-gg7j)

<!-- shared-spec-v1
{
  "original":"worker","plan":null,
  "tasks":[
    {
      "name":"worker","workspace":"beads-ui","prefix":"UI","base":"main","repo":"git@github.com:nakkulla/beads-ui.git",
      "split":"세션 시작 문턱과 표시, 정책 기록 판독은 beads-ui 서버와 함께 배포하고 설정 0으로 따로 끈다.",
      "scope":["server/worker/","server/timing-settings.js","app/views/worker/","app/views/monitor/","app/views/settings-dialog/","app/protocol","types/","docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md"],
      "needs":[],"adr":[1],"done":"CPU가 5분째 바쁘면 대기 레인의 자동 시작만 최대 20분 미루고 두 탭이 같은 사유를 보이며, 직접 전환한 정책을 그대로 읽는다.",
      "verify":"U1~U8과 beads-ui 전체 검증"
    },
    {
      "name":"host","workspace":"dotfiles","prefix":"dotfiles","base":"main","repo":"git@github.com:nakkulla/dotfiles.git",
      "title":"검증 자리 조절 방식을 비교 없이 명령으로 바꾸고 비교 절차를 걷어낸다",
      "split":"공통 실행기와 계약, launchd 작업은 dotfiles가 설치하고 독립적으로 되돌린다.",
      "scope":["src/shell/bin/verification-resources","src/shell/lib/verification_resources/","src/shell/projectmgr/services/","src/shell/config/","docs/contracts/verification-resources.md","docs/adr/","tests/","scripts/required-tests.json","generated/"],
      "needs":[],"adr":[2],"done":"명령 하나로 관측·고정·자동을 바꾸고 Worker 실행 시도는 바꾸지 못하며 비교 작업이 기기에서 사라지고 이 Mac의 방식이 자동이다.",
      "verify":"D1~D5와 scripts/run-tests.sh --tier required"
    }
  ]
}
-->

## 목표

두 가지를 한다.

1. beads-ui Worker는 기기 CPU가 몇 분째 바쁠 때 대기 레인의 새 구현 세션을 자동으로 시작하는 일만 잠시 미룬다. 저장소별 동시 실행 상한, 실행 중인 세션, 자동 진행 스위치는 그대로 둔다.
2. dotfiles의 공통 실행기는 검증 자리 조절 방식(관측·고정·자동)을 실측 비교 없이 명령 하나로 바꾼다. 비교 절차와 5분 주기 작업은 걷어낸다.

배경: 첫 비교는 시작 9초 만에 배포와 겹쳐 결과 불명확으로 남았고 그 뒤 27시간 동안 관측 방식이었다. 보관된 기기 표본 26시간치(약 13,800개)를 계약의 과부하 기준에 대입하면 충족이 0회였고, 5분 평균 CPU 여유 15% 미만은 7구간·합계 44분·최장 22분이었다(`verification-resources/v1/machine-samples` 재생).

사용자 요청과 정정(2026-12-16):

- "CPU 상황에 맞게 작업 수를 조절, 저장소별 최대 병렬 수와 상관없이" → 사용자가 고른 안은 저장소별 상한을 유지하고 기기 전체 문턱을 더하는 것이다(§1).
- "비교 없이 켜기" → §3. 2026-12-15의 "검증된 경우만 자동 적용"을 뒤집는다.
- CPU 기준 "너무 미루지 않도록 여유는 최소만" → 5분 평균 여유 15% 미만으로 해석했다. 제시했던 세 안 중 가장 느슨한 값이다.
- 계속 바쁠 때의 대기 상한 20분. 방식 전환은 세션이 지시를 받아 실행한다.
- "켜 주면 안 돼?" → 이 Mac의 방식을 자동으로 바꾸는 일까지가 요청이다. host 작업을 마무리하는 대화형 세션이 이 지시를 근거로 실행한다(착지 뒤 확인 2).

비목표:

- 저장소별 동시 실행 상한을 CPU에 따라 올리거나 내리지 않는다.
- 실행 중인 세션을 멈추거나 끝내지 않는다. 자동 진행 스위치를 끄지 않는다.
- 실패 재개, PR 검증 수리, 충돌 해소, 리뷰·대화 세션의 시작은 문턱의 대상이 아니다. 검증과 배포의 시작은 기존 계약의 부하 확인을 그대로 따른다.
- 계약의 과부하 기준 수치(여유 15%·지연 100ms·3회 연속)는 바꾸지 않는다.
- hermes-ops는 바꾸지 않는다. 실행기의 `run`만 호출한다.

## 검증된 전제

- beads-ui 기준은 bdc8dce28e0f7fabcf216f50d3a8b4eca2758899이다. 디스패치 패스는 워크스페이스마다 `slots - occupied`로 빈 자리를 세고 대기 레인을 순서대로 채운다. 실패 재개와 PR 검증 수리는 그 앞에서 따로 시작한다 — server/worker/scheduler.js:37254,37263,37332,37333
- 대기 진입 유예는 admission 기록 `grace_period`로 시작을 미루고 `[지금 시작]` 지시가 있는 행은 그 문을 지난다. 두 탭은 이 기록을 같은 함수로 그린다 — server/worker/scheduler.js:1554,37377,37495, app/views/worker/lane-model.js:2422
- 서버 전역 타이밍 설정 표가 있고 대기 진입 유예가 그 표의 값이다 — server/timing-settings.js:53, app/views/settings-dialog/timing-section.js:40
- 표본 수집은 5초 간격이며 실행 중인 시도·검증·배포나 부하 대기 중인 배포가 없으면 멈추고 창을 비운다. 2026-12-16 23:32에 마지막 표본은 1,447초 전 것이었다 — server/worker/resource-sampler.js:33,727,750,924
- beads-ui의 정책 판독은 비교 식별자가 없는 기록을 관측 방식일 때만 유효로 본다. 아니면 관측 기본값으로 표시한다 — server/worker/verification-records.js:257,275
- 검증 실행은 실행기가 자식에 준 환경값으로 병렬 수를 정하고 정책 파일을 직접 읽지 않는다 — scripts/run-verification.js:143
- 슬롯 3은 이미 기기 부하로 미룬 검증·배포의 사유와 경과, 다음 확인을 담는다 — docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md:269
- dotfiles 기준은 592bda1f6212aa1e7d6c11c4251d03c105a0031d이다. 부하 판정은 자동 방식이면서 비교 시각이 있는 정책에서만 측정값을 내고 나머지는 `inactive`다 — dotfiles/src/shell/lib/verification_resources/pressure.py:48,50, dotfiles/docs/contracts/verification-resources.md:65
- 정책 유효성은 관측이 아닌 방식에 세 배포 SHA와 비교 식별자를 요구한다 — dotfiles/src/shell/lib/verification_resources/policy.py:54,67
- 실제 사용자 상태를 바꾸는 길은 비교 기록을 요구하는 `apply`뿐이다. `simulate`는 임시 HOME에서만 돌고 재승인은 로컬 터미널 입력을 요구한다 — dotfiles/src/shell/bin/verification-resources:57,61,72,76, dotfiles/src/shell/lib/verification_resources/policy.py:208
- 5분 주기 비교 작업은 서비스 선언 하나와 설정 두 곳, 필수 시험 목록에 등록돼 있다. projectmgr는 선언은 남았지만 활성 목록에 없는 서비스의 launchd 작업을 내리고 plist를 지운다 — dotfiles/src/shell/projectmgr/services/verification-comparison.toml:15, dotfiles/src/shell/config/fleet.toml:121,160, dotfiles/src/shell/config/service-restart-map.toml:87, dotfiles/scripts/required-tests.json:78, dotfiles/src/shell/lib/projectmgr/runtime.py:48,81
- 실행기 시험은 `simulate`를 쓴다. 비교 모듈 밖에서 `status`의 `deployed`·`candidate_id`·`comparison`을 읽는 곳은 없다. beads-ui 서버는 실행기의 `pressure`와 `history`만 호출한다 — dotfiles/tests/verification_resources_test.py:93, server/worker/verification-records.js:38,114, `grep -rnE 'candidate_id|"deployed"'`를 dotfiles `src`·`tests`·`scripts`, beads-ui `server`·`scripts`, hermes-ops `repo-ops`·`scripts`에 실행
- Worker는 실행 시도에 환경값 `BDUI_ATTEMPT_ID`를 주고 dotfiles에는 이 값과 무인 실행 표지를 읽는 판정이 이미 있다 — server/worker/scheduler.js:27395, dotfiles/src/shell/lib/agent_context.py:28,124
- 미확인: 표본 26시간치에는 2026-12-16의 인위적 부하 시험 구간이 섞여 있다 — 표본만으로는 그 구간을 가려낼 수 없다.

## 1. 새 세션 시작 문턱 (beads-ui)

### 1.1 바쁨 판정

- 입력은 서버가 이미 남기는 5초 표본의 CPU 여유 비율이다.
- 최근 5분을 덮는 연속 표본의 평균 여유가 15% 미만이면 바쁨이다. 평균이 15% 이상으로 돌아오면 바로 풀린다.
- 연속 표본은 같은 서버 실행에서 값이 모두 있고 간격이 15초 미만인 구간이다. 덮은 구간이 4분 30초보다 짧으면 측정 없음이다. 배포로 서버가 다시 뜨면 5분 동안 측정 없음이 되는 것은 의도한 동작이다.
- 측정 없음이면 미루지 않는다. 서버를 막 시작했거나 실행 중인 작업이 없던 기기의 첫 세션은 바로 시작한다.
- 결정: 문턱은 계약의 `pressure` 판정을 쓰지 않고 beads-ui가 자기 표본으로 판정한다 — 계약 기준은 서버 응답 지연까지 겹쳐야 서고 26시간 동안 한 번도 서지 않았다.
- 결정: 15%와 5분은 설정으로 내놓지 않는다 — 조절 손잡이는 §1.2의 대기 상한 하나로 충분하다.

### 1.2 미루는 대상과 상한

- 대상은 디스패치 패스가 병렬 대기 행과 직렬 레인 머리에서 자동으로 집는 새 구현 세션이다. 판정은 서버 전역이라 모든 워크스페이스에 같이 적용된다.
- `[지금 시작]`으로 지시한 행은 문턱을 지난다. 대기 진입 유예와 공급자 보류를 넘는 기존 규칙과 같다.
- 대기 시계는 행마다 센다. 문턱이 그 행의 시작을 처음 미룬 때부터 연속으로 미룬 시간이다.
- 미뤄진 지 상한이 지난 행은 바빠도 시작한다. 어느 행도 문턱 때문에 상한보다 오래 기다리지 않는다.
- 풀리면 평소대로 빈 자리를 채우고 그 행의 시계를 지운다. 나중에 다시 미뤄지면 새로 센다.
- 결정: 같이 미뤄진 행은 같이 풀리고 한꺼번에 시작하는 것을 따로 늦추지 않는다 — 문턱이 없을 때와 같은 동작이고 다시 바빠지면 다음 행부터 미뤄진다.
- 미루는 동안에는 실행 중인 작업이 없어도 표본 수집을 유지하고, 새 표본마다 다시 판정해 풀리면 패스를 깨운다.
- 표본 창은 메모리에만 둔다. 서버를 다시 시작하면 측정 없음에서 출발하므로 미뤄져 있던 행은 다음 패스에서 시작하고 남은 대기 표시는 지워진다.
- 설정 행은 `docs/design-system.md`의 `새 기능의 위치와 복귀`를 따른다.
- 상한은 서버 전역 타이밍 설정이다(예: `cpu_start_wait_seconds`, 기본 1,200초, 0~7,200초, 분 단위 표시). 설정 창의 `대기 진입` 묶음에 `CPU가 바쁠 때 시작 대기 상한` 행으로 둔다. 0이면 문턱이 없다.

### 1.3 표시

- 미뤄진 대기 행은 대기 진입 유예와 같은 통로(admission 기록)로 사유, 대기 시작 시각, 상한 시각을 받는다(예: 사유 `cpu_wait`).
- 두 탭의 슬롯 3에 `CPU 여유 부족으로 시작 대기 12분 · 늦어도 8분 뒤 시작`처럼 경과와 남은 상한을 쓴다. 카드 문법 §5.1에 이 정정을 먼저 더한다.
- 조작은 기존 `[지금 시작]` 그대로다. 새 버튼이나 칩은 없다.

## 2. Action boundary

- 새 제한: 대기 레인의 자동 시작이 건당 최대 20분 늦어질 수 있다. 근거는 2026-12-16 사용자 요청이다.
- 범위 밖: §목표의 비목표에 적은 세션 종류, 수동 시작, 실행 중인 세션.
- 남는 선택: 행별 `[지금 시작]`, 설정 0으로 끄기, 저장소별 상한 조절, 자동 진행 스위치.
- 표본을 읽지 못하거나 판정이 예외를 내면 미루지 않고 기존 패스를 그대로 진행한다.

## 3. 검증 자리 조절 방식의 직접 전환 (dotfiles)

### 3.1 명령과 권한

- 결정: `verification-resources mode <observe|fixed|auto> --json` 하나가 방식을 바꾸고 바뀐 정책을 출력한다 — 착지 뒤 확인과 계약이 같은 명령을 가리켜야 한다.
- 이미 그 방식이면 기록을 바꾸지 않고 현재 정책을 출력한다. 되돌리기는 `mode observe`다.
- 같은 사용자의 터미널과 대화형 세션에서 실행한다. 세션은 사용자의 명시적 지시가 있을 때만 실행한다. 이 문장은 계약 문서에 두고 지침 줄은 더하지 않는다.
- Worker 실행 시도와 무인 실행 안에서는 거절하고 정책을 바꾸지 않는다(예: dotfiles의 기존 무인 실행 판정을 쓴다).
- 자동은 전체 10자리와 저장소별 상한(dotfiles 4, beads-ui 6, hermes-ops 2)으로 시작하고, 고정은 Vitest 한 실행 최대 6개다. 배정과 목표 증감 규칙은 계약 그대로다.

### 3.2 기록 형식

- 직접 전환한 `policy.json`은 `revision`이 빈 객체, `comparison_id`가 null, `reason`이 `owner`다. 세 방식 모두 이 형식이 유효하다. 목표가 증감하면 `reason`은 기존 값으로 바뀐다.
- `pressure --json`은 방식이 자동이고 모의 기록이 아니면 측정 판정을 낸다. 관측·고정은 지금처럼 `inactive`다. 비교 시각 조건은 없앤다.
- beads-ui는 이 형식을 세 방식 모두에서 유효로 읽고 `owner`를 `직접 전환`으로 표시한다.
- 옛 beads-ui가 새 기록을 읽으면 관측으로 표시할 뿐이고 실제 배정은 실행기가 정한다. 그래서 두 작업은 어느 쪽이 먼저 착지해도 된다.

### 3.3 걷어내는 것

- 서비스 `verification-comparison`을 활성 목록에서 빼 projectmgr의 기존 비활성 정리로 내리고, 재시작 목록과 필수 시험 등록을 지운다. 선언 파일은 그 정리가 선언 없이도 동작할 때만 함께 지운다.
- 하위 명령 `compare`, `approve-new`, `apply`, `observe`와 비교·준비 확인·부하 재생 모듈, 그 시험.
- `status --json`의 `deployed`, `candidate_id`, `comparison` 필드.
- 계약의 `기기 전환과 복귀` 절은 §3.1의 직접 전환으로 바꿔 쓰고, `시작 전 부하 확인`의 "비교 결과로 적용된" 조건과 `기록`의 정책 필드 설명을 §3.2에 맞춘다.
- `simulate`는 임시 HOME 전용 시험 도구로 남긴다.
- 기기에 남은 비교 기록 파일(요청·시작·비교·착지 확인·상태·잠금)은 지우지 않고 읽지 않는다.

## 4. 검증

beads-ui. 아래 시험은 모두 새 시험이고, 문턱·판독 변경이 없어 지금은 실패한다.

- U1 `5분 평균 여유가 15% 미만일 때만 바쁨으로 판정한다` — 14.9%·15.0%, 4분 29초 구간, 15초 간격 단절을 가른다.
- U2 `바쁘면 대기 레인의 자동 시작을 미루고 실행 중인 세션은 그대로 둔다` — 두 워크스페이스에서 같은 사유가 기록된다.
- U3 `측정이 없으면 미루지 않는다` — 표본 없음과 판정 예외 두 경우.
- U4 `지금 시작 지시는 문턱을 지난다`, `실패 재개와 PR 검증 수리는 바쁠 때도 시작한다`.
- U5 `미뤄진 지 상한이 지난 행은 바빠도 시작한다`, `풀렸다가 다시 미뤄지면 시계를 새로 센다`, `설정이 0이면 미루지 않는다`.
- U6 `미루는 동안 표본 수집을 유지하고 풀리면 패스를 깨운다`.
- U7 `Worker와 모니터가 같은 시작 대기 줄을 그린다` — 카드 동일성 시험에 대기 행을 더한다. 390·1280px 화면을 캡처해 줄 넘침을 본다.
- U8 `직접 전환한 자동 정책을 자동으로 읽는다`.
- 보존 확인: 대기 진입 유예·빈 자리·직렬 레인 시험과 `npm run tsc`, `npm run lint`, `npm test -- --reporter=dot`.

dotfiles. D1~D4는 명령이 없어 지금은 실패한다.

- D1 `mode auto`가 비교 기록 없이 정책을 쓰고 `pressure`가 측정 판정을 낸다.
- D2 Worker 실행 시도 환경에서 `mode`를 거절하고 정책이 그대로다.
- D3 `mode observe`로 돌아가고, 같은 방식을 다시 지정하면 기록이 바뀌지 않는다.
- D4 걷어낸 하위 명령은 사용법 오류로 끝나고 서비스·필수 시험 목록에 비교 작업이 없다.
- D5 계약의 새 정책 예제가 `check policy --json`을 통과한다.
- 보존 확인: 실행기의 배정·대기 시험과 `scripts/run-tests.sh --tier required`.

## 착지 뒤 확인

1. dotfiles의 `[deploy]`가 실행기를 설치한다. `launchctl list`에 `com.dotfiles.verification-comparison`이 없고 plist가 지워졌는지, `verification-resources status --json`이 관측 방식을 내는지 확인한다.
2. host 작업을 마무리하는 대화형 세션이 1 직후 `verification-resources mode auto --json`을 실행한다. 근거는 사용자의 2026-12-16 지시다. 이 명령은 Worker 실행 시도에서 거절되므로(§3.1) 이 단계만 대화형 세션이 맡고, host 작업은 이 단계를 확인한 뒤 닫는다. `status --json`의 방식이 자동이고 `pressure --json`이 `inactive`가 아닌지 확인한다. beads-ui가 아직 옛 판본이면 화면은 관측으로 보인다(§3.2).
3. beads-ui의 `[deploy]`와 Worker가 공유 서버를 다시 띄운다. 실행 SHA와 `/healthz`를 확인하고 설정 창에 새 행이 보이는지, 2가 끝났다면 두 탭의 사용량 상세가 `자동 · 직접 전환`을 보이는지 확인한다.
4. 켠 뒤 며칠간 `verification-resources history --json`의 날짜별 대기 시간을 본다. 검증이 눈에 띄게 늦어지면 `mode observe`로 돌린다. 이 관찰은 완료 조건이 아니다.
5. 중단 뒤에는 각 저장소의 실제 배포 판본과 `status --json`을 먼저 읽고 확인되지 않은 첫 단계에서 잇는다.

## 결정 (ADR 후보)

- 전제: ADR dotfiles/dotfiles-dsqgl — 공통 실행기가 검증 자리를 나누고 저장소가 검사와 통과 기준을 정한다. 이 구분은 그대로 따른다.
- 전제: ADR UI-wi8a — 대기를 작업 진전이나 실패로 세지 않는다.
- 기기 CPU가 계속 바쁘면 새 구현 세션의 자동 시작만 상한이 있는 시간 동안 미룬다. 되돌리려면 디스패치 패스, 두 탭의 대기 줄, 타이밍 설정을 함께 걷어야 한다. 직전 설계는 CPU를 이유로 세션 시작을 미루지 않는다고 적었고 2026-09의 결정은 자동 큐 정지를 없앴으므로, 시작만 미루고 상한 뒤에는 시작하며 측정이 없으면 미루지 않는다는 조건을 모르면 어긋나 보인다. 계약의 부하 판정을 빌리는 안은 한 번도 서지 않아 버렸고 회복까지 무기한 기다리는 안은 Worker 밖의 부하로 큐가 설 수 있어 버렸다. 이 근거는 상수나 주석에 담기지 않는다. `summary`: "기기 CPU가 계속 바쁘면 새 구현 세션의 자동 시작만 상한 있는 시간 동안 미루고 자동 진행은 끄지 않는다" → ADR
- 검증 자리 조절 방식은 실측 비교 없이 사용자의 지시로 바꾼다. 되돌리려면 실행기 명령, 정책 기록을 읽는 beads-ui, 계약, launchd 작업을 함께 되살려야 한다. 직전 설계는 비교 통과와 로컬 터미널 승인을 요구했으므로 세션이 명령 하나로 바꾸는 모습은 근거 없이는 권한 완화로 보인다. 비교를 유지하는 안은 세 저장소 검증을 24회 돌리는 동안 배포가 없어야 해서 이 기기에서 끝나지 않았다. 누가 바꿀 수 있는지는 사용자가 준 권한이라 코드 한 줄로는 설명되지 않는다. `summary`: "검증 자리 조절 방식은 실측 비교 없이 사용자의 명시적 지시로 전환하고 Worker 실행 시도는 바꾸지 못한다" → ADR
