---
scope:
  - app/
  - server/
  - types/
  - test/
  - scripts/
  - generated/contracts/
  - docs/design-system.md
  - docs/ui-baseline.md
  - docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md
  - docs/superpowers/specs/2026-08-28-chip-grammar-unify-design.md
  - docs/superpowers/specs/2026-10-02-monitor-worker-parity-design.md
  - docs/superpowers/specs/2026-12-18-jev-auto-assignment-design.md
---

# 프리셋과 개별 설정에서 리뷰어와 추론 강도 자동 선택하기

## 목표

UI-kdym은 배정 설정을 프리셋과 개별 설정으로 모은다. 리뷰를 맡길 실행 도구와 모델을 한 번에 자동으로 고르고, 답을 얼마나 깊이 검토할지 정하는 추론 강도(effort)는 별도로 자동화할 수 있다. 카드와 실효 설정에서 선택 결과와 이유를 확인한다.

비목표:
- dotfiles-s71ey가 소유한 리뷰 선택 규칙, 사용량 조회, 선택 기록 작성과 승인 권한 변경
- 총괄·위임 자동 판단 변경, 사용자 프리셋 재작성, 기본 프리셋 일괄 생성

<!-- shared-spec-v1
{"original":"settings","plan":{"path":"docs/superpowers/plans/2026-12-19-review-auto-settings.md","reason":"사용자가 별도 계획을 요청했다. 선행 설치 확인부터 구형 저장값과 선택 기록의 호환 검증까지 순서를 정한다."},"tasks":[{"name":"settings","workspace":"beads-ui","repo":"git@github.com:nakkulla/beads-ui.git","base":"main","prefix":"UI","scope":["app/","server/","types/","test/","scripts/","generated/contracts/","docs/"],"needs":[],"done":"중복 조합을 제거하고 기존 설정을 보존하며 지원하는 단계별 리뷰 auto와 검증된 결과를 표시한다.","verify":"U1~U5와 인계 전 검증 및 공유 서비스 확인","adr":[]}]}
-->

## 검증된 전제

기준은 origin/main `d5158c81388881489aa83611c291eca0a1936f02`다.

- 단일·일괄 화면이 조합과 자동 선택 기준을 함께 그린다 — app/views/settings-dialog/execution-pane.js:2016, app/views/settings-dialog/bulk-pane.js:1305, app/views/settings-dialog/assignment-controls.js:308
- 조합은 일부 항목만 바꾸며 프리셋은 계열 안의 빠진 값도 지운다 — app/protocol.md:2446, server/ws/exec-preset-handlers.js:726
- 프리셋 리뷰 런타임은 모델 필터이며 저장에서 빠진다 — app/views/settings-dialog/preset-manage-section.js:240, app/views/settings-dialog/preset-manage-section.js:612
- 현재 리뷰어·강도 목록에는 auto가 없고 세션은 도구별 단계 설정을 읽는다 — server/worker/exec-enums.js:59, server/worker/exec-enums.js:99, server/worker/session-review.js:76
- 기존 실효 설정의 리뷰 묶음은 구현용이다 — app/views/detail-panel/effective-settings.js:51
- 선행 설계는 요청과 회차별 선택 결과를 분리한다 — dotfiles의 docs/superpowers/specs/2026-12-19-review-auto-design.md 「요청값과 우선순위」·「UI-kdym이 읽을 출력」
- 미확인: 선행 설치 판본과 최종 계약은 아직 미착지다. 구현 전에 등록 사양과 설치본을 대조한다.

## 설정과 기존 값

1. 단일 저장소와 모니터 일괄 설정의 워커·빠른 수정에서 「기본 조합」 네 버튼과 역할 선택, 미리보기, 적용을 제거한다. 「자동 선택 기준」은 같은 실행 설정에서 독립적으로 열 수 있게 한다. 이전 총괄 설계의 첫 적용 안내를 프리셋·개별 설정으로 바꾸고 전역 구현 후보 편집과 기존 자동 배정은 유지한다.
2. 조합은 적용 당시의 값으로 이미 저장됐다. 사용자 프리셋으로 복제하면 일부 변경이 전체 교체로 바뀌므로 자동 변환하지 않는다. 동명 프리셋, ID, 적용 이력, 판정 칩 연결, 이슈 예외와 과거 설정을 그대로 읽는다. 새 화면은 조합 요청을 보내지 않는다. 이전 화면의 부분 변경 요청 검증과 충돌 방지는 유지한다.
3. 리뷰어 목록에 **자동(auto) · 실행 도구와 모델**을, 강도 목록에 **자동(auto)**을 둔다. 빈 값은 상위 설정 따르기다. 모델과 강도를 각각 고정하거나 둘 중 하나 또는 둘 다 자동으로 둔다. 기존 런타임 필터가 있는 편집기에서는 자동을 선택하면 모델도 자동으로 맞춘다. 고정 도구로 돌아오면 호환되는 모델을 직접 고르게 하고 자동 모델과 고정 도구가 함께 저장된 것처럼 보이지 않게 한다. 다시 열 때도 모델 값으로 복원한다. 별도 리뷰 런타임 키는 저장하지 않는다.
4. 일반·빠른 수정 프리셋의 생성·복제·편집·미리보기와 적용, 단일·일괄 저장소, 이슈 상세는 기존 구현 리뷰 항목을 쓴다. 저장소의 빠른 수정은 quick_fix_impl_review_*를 사용하고 이슈 적용은 기존 impl_review_* 대응을 유지한다. 추천이 새 auto를 만들지 않는다. 각 항목의 명시적 auto는 상위 고정값으로 대체하지 않는다.
5. 사양·계획은 세션 설정의 claude·codex·agy별 spec·plan 리뷰 묶음과 세션 시작 질문에 적용한다. 설정된 모델 auto도 유효한 모델이다. 모델 없는 시작 답은 거부한다. WORKFLOW_SESSION_REVIEW에 선택한 묶음을 그대로 전달한다. 구형 공통 키는 기존 호환 범위에서만 읽고 이슈나 구현 프리셋에 사양·계획 키를 추가하지 않는다.

## Action boundary

- 기존 고정 모델과 지원 강도, 직접 검토(self)·생략(skip)의 허용 범위를 유지한다. self·skip에서 강도와 속도는 적용하지 않는다. 속도·계정·위임 여부는 자동화하지 않는다. 고정값의 지원 여부와 fast 검증을 우회하지 않고 충돌은 해당 칸에 알린다. 강도 auto를 구체 강도로 미리 바꾸거나 모델 auto를 실행 가능한 모델 ID로 해석하지 않는다.
- 서버의 읽기·쓰기 검증, 저장소와 이슈 적용, 세션 전달, 화면 선택 목록·표시·차이 계산, 타입과 계약 사본을 함께 맞춘다. 기존 프리셋 교체 범위는 유지한다. 일괄 편집은 혼합·미변경 항목을 건드리지 않는다. 저장 충돌 시 초안을 보존하고 실패한 대상만 알린다.
- dotfiles-s71ey 착지와 설치를 확인한 뒤 구현한다. 공통 계약 원본과 출처가 확인된 사본을 맞추고 기존 설치 호환 검사로 리뷰 지원을 구별한다. 총괄 지원만으로 리뷰 지원을 가정하지 않는다. 지원을 확인하지 못하면 새 auto 선택·저장만 제한하고 기존 저장값을 임의로 지우는 덮어쓰기를 막는다. 고정값 조회·편집과 다른 저장소는 유지한다. 규격이 달라졌으면 해당 연결을 멈추고 설계 차이를 먼저 해소한다.

## 선택 결과와 근거

dotfiles-s71ey의 선택 기록을 읽기 전용으로 쓴다. 세 단계의 spec_review_selection, plan_review_selection, impl_review_selection을 해당 단계와 대조한다. 버전 1의 gate, anchor(사양·구현 커밋 40자리, 계획 내용 해시 12자리), round(양의 정수)가 독립적으로 확인되는 현재 대상·회차와 모두 맞는 기록만 쓴다. 대조 자료가 없거나 오래된 값, 잘못된 자료, 미지원 버전은 해당 표시만 생략한다. 기록 자체를 현재 판본의 증거로 쓰지 않는다.

- 워커와 모니터의 공통 카드 줄 5b에 「구현 리뷰 선택 · Opus · high」처럼 단계와 선택값을 표시한다. 여러 단계는 한 칩으로 묶고 펼쳐서 단계별로 읽는다. 기존 총괄 칩과 구분한다. 카드 배치·칩 클릭 규격과 기능 장부에 위치와 동작을 먼저 반영한다. 두 탭과 모든 배치에서 같은 자료를 사용한다.
- 칩을 누르면 단계별 요청 출처(sources), 자동 여부(model_source·effort_source), 선택한 도구·모델(runtime·model_token·model_id)과 강도(effort)를 보여 준다. 작성에 참여해 제외한 도구와 한도 소진으로 제외한 도구를 구분하고 quota의 여유·미확인·미검사를 구별한다. 강도 자동일 때만 risk의 복잡·보호 경로·보호 확인 실패와 일반 판단을 설명한다. 닫으면 원래 카드와 스크롤로 돌아간다. 좁은 화면에서는 줄바꿈한다.
- 이슈 실효 설정도 같은 설명을 사용한다. 현재 요청과 당시 선택을 구분하고 결과로 저장값을 대체하지 않는다. 선택만으로 실행·완료를 표시하지 않는다. 완료는 대상·회차가 일치하는 리뷰 기록을 따른다. 기록이 없는 실패나 과거 이슈는 기존 상태를 유지한다. 조회·새로고침으로 선택기 호출, 재시도, 승인 기록 변경을 하지 않는다. 자유 문장, 계정, 사용량 원문은 표시하지 않는다.

## Test scope

- U1. execution-pane.test.js와 bulk-pane.test.js에서 두 계열의 조합 조작과 전송이 사라지는지 확인한다. 지금은 조합이 노출된다. 기준 열기, 기존 편집과 동명 프리셋은 보존 검사다.
- U2. preset-manage-section.test.js, exec-enums.test.js, exec-preset-apply.test.js에서 모델·강도 네 조합과 상속, 필터 복귀, 저장·재조회·이슈 적용·빠른 수정·일괄 혼합·충돌을 대조한다. 지금은 리뷰 auto를 거부한다. 기존 값·ID·속도·부분 변경·구형 호환은 보존 검사다.
- U3. session-review.test.js와 세션 시작 화면 검사에서 세 도구의 사양·계획 묶음과 시작 입력에 auto가 전달되는지 확인한다. 현재 목록에는 없다. 모델 누락 거부, self·skip 제한과 고정값은 보존한다.
- U4. 실효 설정과 워커 표시 검사 및 monitor/card-parity.test.js에서 세 단계, 하나만 자동인 기록, 누락·오류·이전 버전·다른 대상·회차, 선택과 완료 구분을 확인한다. 현재 선택 근거 표시가 없다. 조회 시 호출 0회와 기존 이력은 보존한다. 390×844와 1280×900에서 두 배치의 줄바꿈과 복귀를 확인한다.
- U5. 설치된 선택기와 격리한 저장소에서 양쪽 계열 설정과 세 단계의 요청·결과를 대조한다. 현재 자동 요청이 해석되지 않는다. 구형 설치, 계정 정보 비노출, 재개 시 재선택 없음도 확인한다. 실제 리뷰 실행이나 운영 설정 변경은 하지 않는다.

## 착지 뒤 확인

1. 배포 담당 Worker 또는 직접 병합 세션이 repo-ops 설정에 따라 배포하고 공유 서버의 실행 경로·판본·포트·HTTP 응답을 확인한다.
2. 같은 담당자가 설정과 두 탭을 읽기 전용으로 확인하고 격리 자료의 U5 결과와 대조한다. 중단 시 배포 판본과 마지막 확인 단계부터 재개한다.

## 결정 (ADR 후보)

- 전제: ADR UI-qjiq — dotfiles가 제공한 계약과 출처가 확인된 기록만 소비한다.
- 전제: ADR UI-cx7h — 총괄 배정의 요청과 실행 기록을 보존한다.
- 전제: ADR UI-qrte — 과거 실행을 현재 설정으로 재해석하지 않는다.
- 없음 — 리뷰 선택 권한은 dotfiles에 있고 화면은 기존 설정과 기록의 표시 범위만 넓힌다.
