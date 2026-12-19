---
scope:
  - app/views/worker/difficulty.js
  - app/views/worker/difficulty.test.js
  - server/ws/difficulty-handlers.test.js
  - server/worker/difficulty-requests.js
  - server/worker/difficulty.test.js
---

# 체크한 이슈만 JEV에 보내고 가장 가까운 등급 받기

## 목표

UI-d9q1의 세 결정을 함께 적용한다. 사용자가 새 목록에서 고른 건만 판정하고, 보낼 글은 필요할 때 펼치며, JEV가 근거가 적어도 가장 가까운 등급을 내도록 한다. 지난 요청 확인과 새 판정은 독립적이다.

비목표:
- 로컬 난이도 계산, 총괄 배정, 실행 설정과 수동 등급의 우선순위 변경
- 과거 기록 일괄 변경 또는 실제 비용이 드는 자동 재호출

<!-- shared-spec-v1
{
  "original":"dialog","plan":null,
  "tasks":[
    {
      "name":"rating","workspace":"dotfiles","prefix":"dotfiles","base":"main","repo":"git@github.com:nakkulla/dotfiles.git",
      "title":"JEV가 근거가 적어도 항목별로 가장 가까운 점수를 고르게 한다",
      "split":"JEV 질문을 만드는 도구는 dotfiles에서 설치한다.",
      "scope":["src/shell/lib/decision/difficulty.py","src/shell/lib/decision/difficulty_request.py","tests/issue_difficulty_test.py"],
      "needs":[],"adr":[],"done":"새 JEV 정상 응답은 모두 등급을 가지며 기존 기록과 요청당 전송 제한을 보존한다.","verify":"D1, D2와 dotfiles 필수 검사 및 설치 확인"
    },
    {
      "name":"dialog","workspace":"beads-ui","prefix":"UI","base":"main","repo":"git@github.com:nakkulla/beads-ui.git",
      "split":"판정 창은 beads-ui 공유 서버에서 배포한다.",
      "scope":["app/views/worker/difficulty.js","app/views/worker/difficulty.test.js","server/ws/difficulty-handlers.test.js","server/worker/difficulty-requests.js","server/worker/difficulty.test.js"],
      "needs":["rating"],"adr":[],"done":"명시 선택과 전송, 지난 요청 조회, 접힌 미리보기와 미전송 복귀를 두 탭에서 확인한다.","verify":"U1~U5와 beads-ui 필수 검사 및 공유 서버 확인"
    }
  ]
}
-->

## 검증된 전제

beads-ui 기준은 c58cf5d3a2e79065ff583207dc88a93ac92fd8df, dotfiles 기준은 46f4efacfe0eaa2bceb907b20cb99882bee16e66이다.

- 기본 모드는 선택과 관계없이 후보를 모은다. 지난 요청 자동 조회가 전송 대상을 채우면 새 전송이 막힌다 — app/views/worker/difficulty.js:221, app/views/worker/difficulty.js:665, app/views/worker/difficulty.js:806
- 실제 전송 글은 선택 목록 아래에 그대로 출력된다. 처음부터 펼쳐진 별도 상세 영역은 실행 설정이다 — app/views/worker/difficulty.js:483, app/views/worker/difficulty.js:1169
- 중단 뒤 응답 없는 행은 미전송으로 표시된다. 닫기는 남은 반복을 끊는다 — app/views/worker/difficulty.js:828, app/views/worker/difficulty.js:1022, app/views/worker/difficulty.js:1217
- 미확인 예약은 조회만 가능하다. 서버가 전송 직전 검증하고 설치된 도구에 요청한다 — server/ws/difficulty-handlers.js:543, server/worker/difficulty-requests.js:128, server/worker/difficulty-requests.js:175, server/worker/difficulty-requests.js:223
- JEV 질문의 unknown이 빈 점수를 만들어 등급을 없앤다. 허용되지 않은 선택은 공통 응답 검사에서 거부한다 — dotfiles/src/shell/lib/decision/difficulty.py:43, dotfiles/src/shell/lib/decision/difficulty.py:63, dotfiles/src/shell/lib/decision/difficulty.py:76, dotfiles/src/shell/lib/decision/__init__.py:149
- 미확인: 캡처의 최초 중단 원인 — 행에 원인과 전송 시도 기록이 함께 보이지 않는다.

## 판정 창

1. Worker와 모니터 일괄 창은 항상 0건에서 시작한다. 저장소별 목록은 준비되는 대로 보여 주고 조회가 끝나야 선택과 전송을 연다. 이슈 체크박스를 바로 보인다. 미판정·현재 필터의 범위 선택은 명시적인 전체 선택 체크박스로 제공한다. 필터 조작이나 저장소 포함만으로 체크하지 않는다. 범위를 벗어난 체크는 해제한다. 저장소와 이슈 쌍으로 중복을 빼고 체크된 유효 행만 건수·미리보기·전송에 동일하게 쓴다. 개별 창도 자동 체크 없이 시작하며 확정 등급 재판정과 수동 교체는 여기서만 허용한다.
2. 「보낼 글 N건」은 처음과 대상 변경 때 접는다. 펼치면 정제된 작업 요약·검증 조건·위험 신호를 대상별로 읽을 수 있다. 비용·재전송 경고, 제외 저장소, 진행 상태와 「N건 판정」은 밖에 둔다. 실행 설정을 접지 않는다.
3. 「N건 판정」을 누를 때만 선택을 확정한다. 빈 선택, 조회 중, 처리 중에는 누를 수 없다. 요청과 대상 저장 실패 시 한 건도 보내지 않고 이유를 표시한다. 연속 클릭은 한 번만 처리한다. 결과는 별도 「선택한 판정 반영」으로만 저장한다. 수동 교체는 반영도 직접 선택한다.

## 지난 결과와 중단

- 창 열기와 목록 갱신에서는 저장 키 유무만 확인한다. 요청 내용을 복원하거나 조회하지 않는다. 저장된 요청이 있으면 「지난 결과 보기」를 표시한다. 결과 존재를 먼저 조회하면 사용자의 결정을 어기므로 버튼을 누른 뒤에만 해당 범위의 저장 내용을 검증하고 원래 식별자로 조회한다. 잘못된 저장값이나 조회 실패는 안내하고 목록 복귀를 허용한다. 지난 결과가 현재 체크나 전송 대상을 덮어쓰지 않는다.
- 지난 요청을 보지 않아도 새 선택을 보낼 수 있다. 새 요청이 미확인 건의 조회 단서를 덮어쓰지 않도록 기존 단일 기록도 읽고 요청별로 구분한다. 원문은 저장하지 않는다. 기존 요청에 대한 복구·중복 제출은 같은 요청으로만 처리한다. 전송 직전 선택한 행에 한해 기존 미확인 시도를 대조하고 겹치는 행은 원 요청 조회로 안내한다. 다른 행은 계속 보낸다. 명시적으로 끝난 건의 새 판정만 새 시도로 취급한다.
- 중단·닫기는 후속 전송을 멈춘다. 인증·호출 제한은 현행 공통 중단 규칙을 따른다. 이미 보낸 행의 결과는 보존한다. 시작하지 않은 행과 원 요청에 예약이 없다고 확인된 중단 후속 행은 「다시 선택 가능」으로 표시한다. 원인이 확인될 때만 함께 적는다. 목록으로 돌아와 현재 전송 가능 여부를 다시 확인하고 체크한 뒤 「N건 판정」으로 보낸다. 자동 합산하지 않는다.
- 전송 또는 반영 도중 응답이 끊겼다면 「결과 미확인」으로 구분한다. 조회 실패나 시간 초과를 미전송으로 바꾸지 않는다. 지난 결과 조회에서 재전송·재반영하지 않는다. 닫힌 창의 늦은 응답은 새 창에 영향을 주지 않는다.

## 가장 가까운 등급

dotfiles의 새 JEV 질문에서만 여섯 항목 모두 주어진 사실에 가장 가까운 0·1·2점 중 하나를 고르도록 요청한다. 근거가 적어도 가장 타당한 선택을 하고 없는 사실을 만들지 않도록 명시한다. unknown을 선택지에서 뺀다. 기존 위험 하한과 합계로 등급을 계산한다. 보류 뒤 다시 묻는 방식은 비용과 한 번 전송 규칙 때문에 쓰지 않는다.

정상 응답은 등급을 갖는다. 선택지 위반·누락은 응답 오류로 끝내고 0점이나 임의 등급으로 메우지 않는다. 기존 요청 형식과 저장 형식은 유지한다. 과거 pending은 「이전 등급 없음」으로 구별하고 새로 선택할 수 있게 한다. 이전 도구가 보낸 새 pending은 등급 없는 응답 오류로 안내해 반영을 막는다. 필터·이력·비용 안내에서도 보류를 새 판정 결과처럼 보여 주지 않는다.

## Action boundary

사용자가 체크한 대상과 확인한 전송만 허용한다. 권한·판본·저장소 공개 범위·수동 지정 보호, 정제 뒤 보낼 자료가 없는 행의 제외와 요청별 대상당 한 번 전송을 유지한다. 자료 제외는 전송 전에 사유를 보이며 정상 행을 막지 않는다. UI-99z0의 자료 정제와 UI-6sq8의 부분 조회 실패 처리를 유지한다.

## Test scope

실제 외부 전송 없이 가짜 응답과 호출 횟수로 검증한다.

- D1. tests/issue_difficulty_test.py에서 근거가 적은 유효 입력의 질문과 응답을 검사한다. 현재 unknown을 허용해 실패한다. 모든 점수·위험 하한과 최종 등급을 확인하고 규격 밖 unknown은 오류로 끝낸다.
- D2. 같은 파일에서 로컬 빈 점수와 과거 pending 조회, 시간 초과·중복·중단의 호출 수 보존을 확인한다. 기존 동작 유지 검사다. 최종 후보는 scripts/run-tests.sh --tier required로 확인한다.
- U1. app/views/worker/difficulty.test.js에서 이전 자동 복원 기대를 바꾼다. 구 저장값으로 열기·새로고침 때 조회와 전송 0회, 버튼으로 조회만, 복귀 후 새 선택 전송을 확인한다. 현재 자동 조회로 실패한다.
- U2. 같은 파일에서 두 탭과 개별 창의 초기 0건, 범위 체크·해제, 제외·중복·필터 전환, 연속 클릭과 실제 전송 목록 일치를 확인한다. 현재 자동 포함으로 실패한다.
- U3. 같은 파일에서 긴 글을 좁은 화면으로 열어 기본 접힘, 펼친 세 필드, 비용·버튼 노출을 확인한다. 현재 전문이 펼쳐진다.
- U4. 같은 파일과 server/worker/difficulty.test.js에서 중단·닫기·인증 실패·시간 초과·반영 중 단절 뒤 다시 열어 미시도만 재선택하고 다른 행은 진행하는지 확인한다. 현재 단일 저장값과 일괄 복귀 차단으로 실패한다.
- U5. server/ws/difficulty-handlers.test.js와 창 테스트에서 설치 도구와 같은 등급 응답의 명시 반영, 구 pending 표시와 새 무등급 응답 거부를 확인한다. 현재 보류를 결과로 표시한다. 부분 조회, 권한·판본·수동 교체, 저장 실패는 유지 검사다. 저장소의 npm test -- --reporter=dot 및 타입·린트·서식 검사를 따른다.

## 착지 뒤 확인

1. dotfiles 배포 담당은 repo-ops/script/deploy 완료와 설치 경로를 확인하고 설치본 질문에서 unknown이 빠졌는지 네트워크 호출 없이 검사한다.
2. beads-ui 배포 담당은 선행 설치 확인 뒤 repo-ops/script/deploy로 공유 서버의 실행 경로·포트·HTTP 응답과 창의 초기 0건을 확인한다. 실제 판정은 보내지 않는다.
3. 중단되면 각 저장소의 착지 커밋과 배포 기록을 대조하고 첫 미확인 단계부터 확인한다.

## 결정 (ADR 후보)

- 전제: ADR UI-qrte — 판정과 실행 설정을 분리하고 기존 실행에는 소급하지 않는다.
- 없음 — 질문 선택지와 창 조작은 각 소유 코드에서 되돌릴 수 있고 저장 형식과 실행 권한은 유지한다.
