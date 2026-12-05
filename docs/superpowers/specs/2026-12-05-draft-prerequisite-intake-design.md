---
scope:
  - server/worker/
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

## 선행과 후속의 대상 경계

선행 후보는 확인된 Worker 의존 관계와 공통 제외 조건을 먼저 적용한 뒤 아래에서 판정한다. 일반 후속 후보는 현재의 미발행 spec_backed 판정을 유지한다.

- route가 없거나 빈 값이면 초안이다. Hermes의 `route_pin.unjudgeable=unset_for_intake`도 포함한다. 임시 생성 표식 `route_pin_unset=proxy_gate` 또는 `route_pin_unset=route_pin_last`, 게이트 이슈, 이미 고정된 quick_fix와 알 수 없는 route 값은 새 대화 기동 대상에서 제외한다.
- spec_backed는 기존 미발행 스펙 조건을 쓴다. full_plan은 스펙 발행 여부와 별개로, 현재 표준 경로의 계획이 완료되기 전까지 대상이다. 완료는 비어 있지 않은 plan_path의 문서가 대상 base에 존재하고, 유효한 plan_review와 그 계획 커밋에 결부된 plan_approval=user@<40hex>가 있으며 승인된 묶음 등록 검사가 일치하는 경우다. 완료된 계획은 기동 대상에서 빠진다. 기존 fast_track 방식으로 이미 유효하게 등록된 묶음도 다시 열지 않는다. 조회 오류는 미완료로 단정하지 않고 재관찰한다.
- 초안 유예는 기존 스펙 초안 증거나 작성 중인 계획 초안(계획 경로가 있고 아직 유효한 승인이 없음)이 있는 대상에만 같은 24시간 기준을 적용한다. 한 번 기록을 소비하지 않고 다시 판단한다. 미분류 이슈의 최근 생성 시각만으로 유예하지 않는다.

## 검증

Test scope:
- npx vitest run server/worker/spec-authoring.test.js 에서 다른 저장소의 미분류 선행, 큰 계획 선행, 중복 관찰, 대상 조회 실패·기동 실패를 검사한다. 변경 전에는 미분류와 큰 계획이 후보에서 빠진다. 기존 제외 조건과 수동 복구는 보존 검사다.
- npx vitest run server/worker/direction-inquiry.test.js 에서 선행 진입 글의 SHA-256을 dotfiles 착지 바이트에 맞춰 고정하고 Claude·Codex·agy 설치 경로 치환을 항상 검사한다. 변경 전 사본은 미분류 선행을 이미 분류된 것으로 소개한다. server/worker/spec-authoring.cross-runtime.test.js의 dotfiles 원본 직접 대조는 DOTFILES_ROOT와 Python·PyYAML이 있는 환경의 보조 검사다.
- npx vitest run server/routes/worker-queue.test.js 는 기존 GET /api/worker/queue가 lanes·running·attempts를 제공하는 보존 검사다. 격리 대기열에서 일부 배치 후 응답이 끊긴 상태를 조회해 배치·활성 대상과 남은 대상을 구별한다. 실제 Worker 대기열을 시험에 쓰지 않는다.

## 착지 뒤 확인

beads-ui 배포 담당자가 서비스 실행 상태와 설치된 진입 글 버전을 확인하고 격리 사례에서 대상 판정을 확인한다. 중단 뒤에는 마지막 확인을 마친 배포 단계 다음부터 재개한다.

## 결정 (ADR 후보)

- 없음 — 승인 범위와 두 저장소의 인터페이스는 dotfiles-pwc3u에서 기록한다. 이 작업은 beads-ui에 해당 판정과 진입 글을 적용한다.
