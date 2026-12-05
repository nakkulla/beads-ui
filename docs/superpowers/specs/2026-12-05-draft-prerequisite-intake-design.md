---
scope:
  - server/worker/
  - generated/contracts/
---

# Worker를 막는 선행 초안의 분류 대화 열기

## 목표

UI-dse1u는 dotfiles-pwc3u의 승인된 설계를 beads-ui에 적용한다. 원 작업이 다른 저장소의 선행 초안을 기다리면 해당 저장소에서 적절한 대화 한 개를 열고 분류 결과를 같은 대화에 이어 준다. 공유 설계는 dotfiles의 docs/superpowers/specs/2026-12-05-draft-prerequisite-intake-design.md에 있다.

## 검증된 전제

- 실제 의존 증거로 대상을 판정해도 열린 이슈의 경로가 spec_backed가 아니면 후보에서 빠진다 — server/worker/spec-authoring.js:103–123.
- 큐에 있거나 실행 중인 대상은 자동 기동 대상에서 빠진다 — server/worker/spec-authoring.js:125–131.
- 기동 시 대상 자료와 자동 여부를 선행 대화 진입 글에 넘긴다 — server/worker/spec-authoring.js:557.

## 수용 기준

- Worker 정산과 배정 검사에서 관찰한 의존 증거, 대상 저장소와 열린 상태를 확인한다. 미분류와 계획 작성이 필요한 선행까지 인정하고 자동·클릭을 구별해 dotfiles의 해당 진입 글을 전달한다.
- 같은 선행을 여러 소비자가 가리키거나 분류 중 경로가 바뀌어도 자동 대화는 한 개다. 진행 중인 설계 초안, 보류·실행·배치된 이슈, 대리 게이트와 미충족 spec-after-blocker는 기존 제외·대기 규칙을 따른다. 최근 생성 시각만으로 미분류 초안을 지연하지 않는다.
- 자동 열기 스위치가 꺼지거나 기동이 실패하면 기존 알림·수동 복구를 제공한다. 조회 실패는 다음 관찰에서 재판정한다. 원 작업의 대기 상태와 보존 작업공간은 유지한다.
- 승인과 리뷰, 승인된 계획의 배치 목록 검증은 dotfiles 절차를 따른다. 서비스는 조회 가능한 배치·활성 상태를 제공해 응답 유실 시 재중복 배치를 막는다.

## 검증

Test scope:
- npx vitest run server/worker/spec-authoring.test.js 에서 다른 저장소의 미분류 선행, 큰 계획 선행, 중복 관찰, 대상 조회 실패·기동 실패를 검사한다. 변경 전에는 미분류와 큰 계획이 후보에서 빠진다. 기존 제외 조건과 수동 복구는 보존 검사다.
- npx vitest run server/worker/spec-authoring.cross-runtime.test.js 에서 런타임별 선행 진입 글을 dotfiles 원본과 대조한다. 변경 전 사본은 미분류 선행을 이미 분류된 것으로 소개한다.
- 격리 대기열에서 일부 배치 후 응답이 끊긴 상태를 조회해 배치·활성 대상과 남은 대상을 구별한다. 실제 Worker 대기열을 시험에 쓰지 않는다.

## 착지 뒤 확인

beads-ui 배포 담당자가 서비스 실행 상태와 설치된 진입 글 버전을 확인하고 격리 사례에서 대상 판정을 확인한다. 중단 뒤에는 마지막 확인을 마친 배포 단계 다음부터 재개한다.

## 결정 (ADR 후보)

- 없음 — 승인 범위와 두 저장소의 인터페이스는 dotfiles-pwc3u에서 기록한다. 이 작업은 beads-ui에 해당 판정과 진입 글을 적용한다.
