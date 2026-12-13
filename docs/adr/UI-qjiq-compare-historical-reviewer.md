---
id: 'UI-qjiq'
title: '비교 탭의 과거 리뷰어 출처와 dotfiles 계약 소비'
date: '2026-12-13'
summary: 'dotfiles 계약 키 부재 시 표시를 생략한다. 비교 탭의 과거 리뷰어 이름은 검증된 읽기 전용 증거와 출처를 표시할 수 있으며 계약 키·품질 통계는 기존 규칙으로 읽는다.'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-13-compare-first-review-evidence-design.md'
bead: 'UI-qjiq'
supersedes: ['UI-jlov']
---

# 비교 탭의 과거 리뷰어 출처와 dotfiles 계약 소비

## Context

첫 구현 리뷰어를 기록하기 전에 끝난 작업에는 후속 자체 승인만 남기도 한다. 최신 승인자로 첫 리뷰어를 추정하면 다른 사람에게 리뷰를 귀속할 수 있다. 조회 때마다 원본 대화를 읽으면 로그 보존 기간과 실행기 형식에 따라 결과가 달라진다.

기존 UI-jlov는 서버가 실행 중 다른 저장소에 의존하거나 보호 경로 목록을 두 곳에서 관리하면서 생기는 차이를 피하려고 계약 소비와 설치된 검사 도구의 역할을 구분했다. 그 경계를 유지하면서 검증된 과거 이름의 표시만 허용한다.

## Decision

비교 탭에서 첫 구현 리뷰어가 미확인으로 남을 때만 검증된 읽기 전용 자료로 이름과 출처를 표시할 수 있다. `repo-ops/script/deploy`가 자료를 검증하고, `server/worker/compare-projection.js`가 현재 작업과 대조하며, `app/views/compare/index.js`가 출처를 표시한다. 첫 판정·지적·품질 집계는 기존 계약 키만 사용한다. 누락된 키나 모델 버전, 추론 강도를 만들지 않는다.

이 예외 외에는 UI-jlov의 계약 소비 규칙을 그대로 적용한다.

- beads-ui 서버는 dotfiles 계약 파일을 런타임에 읽지 않는다. 표시·편집에 필요한 subset(허용 키 목록, 값 enum, 영수증 정규식, route preset 조합)을 코드 안의 계약 축별 registry(`server/worker/exec-enums.js`, `server/workflow-enrich.js` 등)로 명시하고, 그 registry가 source mapping·허용값·formatter·편집 가능성·검증을 소유한다.
- 계약과의 동등성은 런타임 의존이 아니라 dotfiles 체커와 계약 파일을 직접 읽는 cross-runtime 테스트로 확인한다.
- 계약 키가 관측되지 않으면 표시를 생략(fail-quiet)하고 계약 쪽 정정은 별도로 제기한다. beads-ui는 소비자이며 정의자가 아니다.
- 설치본 체커를 runtime에 spawn해 `--json`으로 소비하는 소비자는 둘이다: ADR 탭 신호와 Worker 착지 알림의 보호 경로 표시. 체커 규칙은 JS로 복제하지 않는다.
- 현재 표·이력만 JS frontmatter 리더(`server/adr/adr-frontmatter.js`)가 읽고, 그 리더는 "표를 그릴 수 있는가"만 판정한다. 전체 검증의 정본은 `adr-index.py --check`의 exit다.
- ADR 탭의 spawn은 비동기 warm 경로에서만 일어나고, 저장소당 in-flight 하나와 spawn 동시성 상한을 두며 `cwd`는 저장소 루트다(상한·타임아웃 값의 정본은 `server/adr/adr-signals.js` 상수).
- Worker 착지 알림의 보호 경로 판정은 `self_improvement_tier=auto` Bead가 바뀐 채 착지할 때 착지당 한 번, 설치본 dotfiles `check-protected-paths.py`를 비동기 spawn한다. ADR 탭의 warm 경로 제한에 세지 않고, `cwd`는 Worker 저장소 루트이며 타임아웃 값의 정본은 `server/worker/protected-paths.js` 상수다. close·배포 같은 착지 결과는 판정에 기대지 않는다.
- 보호 경로 판정 실패(범위 미상·git 오류·체커 부재·비정상 exit·타임아웃·비JSON)는 줄을 생략하지 않고 `보호 경로: 확인 못 함 (<사유>)`로 적는다. 생략하면 "보호 경로 없음"과 구별되지 않기 때문이고, 이것은 계약 키 부재 fail-quiet 원칙의 예외다.
- 체커 JSON의 kind 어휘는 registry 상수로 두고, 미지의 kind는 버리지 않고 `기타`로 그린다.
- ADR 탭의 환경 오류(`python3` 부재·체커 파일 부재·exit 2·타임아웃·비JSON)는 체커별로 기록하고 그 체커의 결과만 비우며 나머지 표·신호는 그대로 싣는다.

## Consequences

과거 리뷰어 표시를 철회할 때는 배포 입력, 비교 응답과 화면 출처를 함께 거둔다. 조사 원문은 응답에 싣지 않는다. 계약 소비 방식을 바꾸려면 각 등록부와 두 검사 경로, 착지 알림 및 실행 환경 대조 테스트를 함께 수정해야 한다.
