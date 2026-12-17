---
scope:
  - server/worker/
  - server/routes/
  - server/app.js
  - server/ws/
  - server/limit-policy-settings.js
  - generated/contracts/
  - docs/adr/
---

# 계정 한도와 공유 스펙 변경 뒤 같은 작업을 이어간다 (UI-p683)

<!-- shared-spec-v1
{
  "original": "worker",
  "plan": null,
  "tasks": [
    {
      "name": "workflow", "workspace": "dotfiles", "prefix": "dotfiles",
      "repo": "git@github.com:nakkulla/dotfiles.git", "base": "main",
      "title": "Claude·Codex 하위 실행의 계정 전환과 공유 스펙 자체 리뷰를 실행 절차와 훅에 반영한다",
      "split": "직접 세션과 하위 실행의 공통 규칙·훅을 먼저 설치해야 워커가 이 절차를 호출할 수 있다.",
      "scope": ["docs/contracts/", "src/shared/hooks/", "src/shared/skills/", "src/shell/", "tests/", "generated/", "docs/adr/"],
      "needs": [], "adr": [1, 2],
      "done": "최신 공유 원본을 기존 자체 리뷰로 처리하고 두 실행기 모두 실패한 단계의 계정을 바꿔 이어간다.",
      "verify": "D1·D2와 scripts/run-tests.sh --tier required"
    },
    {
      "name": "worker", "workspace": "beads-ui", "prefix": "UI",
      "repo": "git@github.com:nakkulla/beads-ui.git", "base": "main",
      "title": "워커가 Claude·Codex 한도에서 계정을 바꾸고 공유 스펙 변경을 자체 리뷰로 이어간다",
      "split": "계정 선택 서버와 작업 재개·병합은 beads-ui가 배포한다.",
      "scope": ["server/worker/", "server/routes/", "server/app.js", "server/ws/", "server/limit-policy-settings.js", "generated/contracts/", "docs/adr/"],
      "needs": ["workflow"], "adr": [3],
      "done": "한도나 공유 원본 변경만으로 멈추는 경로가 없고 재시작과 중복 요청에도 원래 작업 한 건만 진행한다.",
      "verify": "U1·U2·C1과 저장소 인도 검사",
      "common": "C1에서 설치된 실행 절차와 서버를 함께 검증한다."
    }
  ]
}
-->

## 목표

Claude와 Codex에서 자동 전환을 켰으면 사용량 한도에 걸린 실행의 계정을 바꾸고 그 단계부터 이어간다. 공유 스펙은 일반 스펙이 오래됐을 때와 같은 절차로 최신 원본을 자체 리뷰하고 계속 진행한다. 두 사건이 겹쳐도 작업을 잃거나 두 번 실행하지 않는다.

비목표:
- 다른 모델로의 자동 교체, 유료 사용 승인 확대, 전환을 끈 사용자의 정책 변경.
- 실제 작업을 임의로 재실행하거나 이미 끝난 PR을 다시 열기. 재현에는 격리한 기록을 쓴다.

## 검증된 전제

기준은 beads-ui `4e9f888925a34a1ffb88dea573a4108cf8f12ccd`, dotfiles `6744c4d3af936c4a1d39475ee42ab0677dd79c40`이다.

- 새 실행에는 계정 선택이 있지만 일반 세션 재시도는 먼저 이전 계정의 보류를 검사한다 — server/worker/scheduler.js:24958, server/worker/scheduler.js:30318, server/worker/scheduler.js:33403
- Codex 하위 실행은 서버의 저장소별 계정 후보를 쓸 수 있다. Claude 구현 한도 재시도에는 같은 계정 경로가 있다 — server/routes/codex-switch-candidate.js:2, dotfiles/src/shared/skills/flow/workflow/references/implementation-transient-retry.md:61
- 양쪽이 임시 실행 모드를 승인 비교에 포함한다. 공유 설계 변경은 별도 무관 근거가 없으면 막힌다 — server/worker/shared-comparison.js:20, server/worker/shared-spec.js:369, server/worker/shared-spec.js:451, dotfiles/src/shared/hooks/shared_spec.py:38, dotfiles/src/shared/hooks/shared_spec.py:893
- UI-lbg7의 10:55:49 실행 모드 복원 전후를 배포판에서 대조하면 본문과 작업별 영향이 같아도 거부되고, 양쪽을 복원 후 값으로 읽으면 통과한다 — `bd history UI-lbg7 --json`의 두 판본을 `bd sql`로 읽고 배포판 `readSharedGroup`과 `validateRow`로 재현했다.
- 공유 판본 절차는 dotfiles의 workflow가 관리한다 — dotfiles에서 `python3 scripts/instruction-find.py shared-spec`으로 확인했다.

## 1. 계정 한도 처리

1. 워커 시작·실행 중·종료·일반 재시도·자동/수동 재개와 세션에서 맡긴 구현·수정·리뷰 등 모든 Claude·Codex 호출에 같은 정책을 적용한다. 어떤 모델을 사용했든 한도가 발생한 실행의 제공자와 계정으로 판단한다. 하위 실행에서만 한도가 났으면 상위 세션은 유지한다.
2. 한도 거절, 해당 실행기의 한도 종료 근거, 유예 경고 뒤 한도로 정지한 최종 결과, 해당 계정의 기존 사용량 보류를 계정 선택 전에 모은다. 실패로 보고됐거나 결과 줄이 없어도 한도 근거가 있으면 전환한다. 일반 실패로 이미 예약된 작업도 재시도 시 원 계정 차단 전에 전환한다. 진행 중인 창의 경고만으로 끊지 않는다. 인용문·시험 출력·일반 429·통신 오류만으로 다른 계정을 소진 처리하지 않는다.
3. 기존 설정에서 해당 실행에 자동 전환이 켜져 있으면 원 계정을 지정했어도 그 시도에서는 바로 다음 허용 계정을 쓴다. 기존 계정 설정과 모델·추론 강도는 유지한다. 서버가 기존 후보 순서, 방금 확인한 사용 가능량, 보류, 모델 지원, 이미 시도한 계정과 유료 사용 권한을 적용한다. Codex의 공용 한도 소진 시 같은 한도를 공유하는 계정은 건너뛴다. 전환 자체를 위해 새 결제나 전역 로그인 변경을 요구하지 않는다.
4. 직접 세션 및 하위 실행도 beads-ui의 같은 선택을 쓴다. 기존 Codex 후보 조회를 유지하고 Claude도 같은 의미로 조회한다. 입력은 저장소, 제공자, 모델, 실패 계정과 시도한 계정 번호, 한도 종류다. 응답은 선택한 번호 또는 전환 꺼짐·후보 없음·조회 실패를 구분한다. 서버가 허용 목록을 확인한다. 비밀값과 이메일을 응답·기록에 추가하지 않는다. 선택한 계정이 실행기에 실제 적용됐는지 확인한다. 원 계정이나 다른 모델로 조용히 대체하지 않는다.
5. 원 실행이 멈춘 것을 확인한 뒤 기존 재개 기록에 선택을 남기고 중단한 호출만 한 번 이어간다. 같은 세션을 열 수 없으면 보존된 작업 사본과 완료 기록으로 기존 복구 절차를 쓴다. 다른 계정도 소진되면 다음 후보를 고른다. 사용 가능한 후보가 있는 동안 모델 변경 질문이나 원 계정 리셋 대기를 먼저 하지 않는다.
6. 같은 한도 사건에서는 계정마다 한 번만 시도한다. 후보가 없거나 조회가 일시 실패하면 기존 계정 상태 점검으로 돌아가고 어느 허용 계정이든 가용해지면 바로 이어간다. 회복 확인 전에는 같은 계정을 반복하지 않는다. 재시작·예약·수동 요청·중복 알림에도 기존 시도 이력과 재시도 상한을 유지한다. 종료 여부가 불명확하면 원 실행과 결과부터 확인한다. 사용자 취소·새 입력·이미 끝난 외부 작업을 덮지 않는다. 전환을 끈 경우 기존 대기·수동 선택을 유지한다.

## 2. 공유 스펙도 일반 스펙처럼 재검토

- 직접 세션과 워커의 배치·시작·재개·구현 훅·검토·제출·병합·완료·전체 인수에서 판본 변경만으로 거부하거나 사람 대기에 넣는 분기를 없앤다. 기존 `shared_spec_changed` 거부와 과거 비교 기록 누락도 같은 절차로 흡수한다. 별도의 무관 판정서 발급이나 수동 재등록을 진행 조건으로 두지 않는다.
- 등록된 원본 저장소와 기준 브랜치에서 최신 발행 스펙과 연결된 계획을 읽는다. 작업의 원본·대상과 권한을 확인한다. 워커가 임시로 넣고 지우는 실행 모드는 문서 변경 근거에서 제외한다. 실제 승인 권한 검사는 유지한다. 읽는 도중 상태가 달라지면 일관된 최신 값으로 다시 판정한다.
- 변경이 있으면 같은 작업을 기존 stale 자체 리뷰로 넘긴다. 훅은 검토를 시작할 수 있게 하고, 실제 판단과 기록은 기존 검토 세션이 맡는다. 변경된 본문·계획·작업과 선행 결과를 현재 유효한 설계 결정(ADR) 및 겹치는 승인 스펙과 비교한다. 충돌이 없으면 최신 원본을 기준으로 필요한 수정·자체 리뷰·영향받은 검사만 수행한다. 변경이 무관하면 유효한 기존 결과를 재사용한다. 원본 소유 쪽에서 현재 판본과 작업별 검토 근거를 갱신하고, 중단했던 단계로 자동 복귀한다.
- 사용자에게 방향을 묻는 경우는 기존 자체 리뷰와 같이 유효한 ADR 또는 같은 대상을 다르게 정한 승인 설계와 실제 충돌할 때다. 선행이 바뀌면 해당 선행을 기다렸다가 계속한다. 원본을 읽을 수 없으면 조회를 복구하고, 원본 위조·작업 삭제·대상 저장소 교체·권한 부족이 확인되면 해당 동작만 멈추고 구체적인 이유를 남긴다. 관련 없는 작업은 진행한다.
- 기존 PR에는 완료 의도와 검증 결과를 보존한다. 원본 대조가 필요한 경로에서는 병합 직전에 새 판본을 발견하면 기존대로 다음 PR에 차례를 넘긴다. 이때 워커가 같은 자체 리뷰를 자동으로 시작하고 결과가 도착하면 대기열을 깨운다. UI-ttvg의 카드 [머지]가 허용하는 생략을 재검토로 막지 않는다. 두 작업은 서로의 새 기능을 전제하지 않으며 어느 순서로 반영하더라도 자동·일괄 요청의 병합 자격과 직접 누른 머지의 권한을 구분한다. 최신판에 필요한 검토·검증이 끝나면 원래 권한으로 이어간다. 이미 요청한 병합·배포의 결과부터 확인한다. 취소 기록, 같은 커밋의 구현 리뷰 한도, 검증·병합 권한을 바꾸지 않는다. 스펙 자체 리뷰와 구현 리뷰는 구분한다.

## 3. 두 조건이 겹칠 때

한도에 걸린 호출의 계정을 바꿔 최신 스펙을 읽고, 검토할 변경이 있으면 해당 검토부터 이어간다. 검토 중 다시 한도에 걸려도 같은 규칙을 적용한다. 계정 교체가 검토 완료를 뜻하지 않고 스펙 갱신도 새 구현 시도를 만들지 않는다. 재시작 뒤에는 기존 실행·검토 기록부터 확인한다. 기존 자동 재개 대상 중 이 두 이유로만 남은 대기·거부는 다시 평가한다. 사용자가 직접 보류·취소했거나 다른 창이 진행 중인 작업은 깨우지 않는다.

## Test scope

- D1 — dotfiles에서 `.venv/bin/python -m pytest -q tests/impl_retry_plan_test.py tests/claude_runner_usage_limit_test.py`. Claude·Codex 각각 구현 중 부분 수정 보존, 연속 소진, 재시작, 중복 전환, 상위와 다른 제공자, 리뷰만 재개를 확인한다. 현재 Claude는 가용 후보를 직접 골라 이어가지 못한다. 전환 꺼짐·결제 권한·오류 오인 방지는 보존 검사다.
- D2 — dotfiles에서 `.venv/bin/python -m pytest -q tests/shared_spec_test.py tests/stale_rereview_inputs_test.py tests/contracts/test_workflow_contract.py tests/contracts/test_minimal_checker.py`. 현재 별도 비교 기록 없이 바뀐 공유 원본은 거부된다. 일반 스펙과 같은 자체 리뷰, 변경 중 재발행, 선행·계획 변경, 실제 방향 충돌을 검사한다. 원본·권한 확인은 보존 검사다. 계약 검사기와 렌더링·생성물 검사 후 최종 후보에서 `scripts/run-tests.sh --tier required`를 실행한다.
- U1 — `npm test -- server/worker/scheduler.test.js server/worker/runner/provider-outage.test.js server/routes/codex-switch-candidate.test.js server/routes/claude-switch-candidate.test.js`. Claude 후보 조회 시험 파일은 이번에 추가하며 변경 전에는 조회 기능이 없어 실패한다. 현재 UI-cfsz 유형의 일반 재시도가 원 계정에서 막히고 Claude 후보 조회가 없다. 같은 제공자·교차 제공자, 시작·실행·종료·재개, 후보 소진과 회복, 지정 계정, 실제 실행 계정과 한 번만 재개됨을 확인한다. 전환 꺼짐·사람 입력·완료 보존을 검사한다.
- U2 — `npm test -- server/worker/shared-spec.test.js server/worker/shared-spec-placement.test.js server/worker/shared-spec-merge.test.js server/worker/continuation-refusal.test.js`. 현재 UI-lbg7 유형과 실제 판본 변경이 재개를 거부한다. 복원 전후, 배치, 검토와 병합 직전 변경, 완료와 인수, 구형 거부 복구를 검사한다. 취소·권한과 독립 PR 진행은 보존 검사다. 자동·일괄 병합의 차례 양보와 UI-ttvg 적용 시 직접 누른 머지의 생략도 보존한다.
- C1 — `npm test -- server/worker/scheduler.test.js`에서 격리한 두 저장소와 설치된 절차에 맞춘 실행기 대역으로 한도 → 전환 → 실행 모드 복원 → 최신판 자체 리뷰 → 재개를 두 제공자 모두 재현한다. 검토 중 한도와 재시작이 겹쳐도 같은 작업이 한 번만 진행되고 추가 사용자 확인은 실제 충돌에서만 발생해야 한다. 현재 자동 재개가 영구 거부된다. 실제 계정 한도를 소모하거나 운영 이슈를 조작하지 않는다.
- beads-ui는 변경 파일 형식 검사 후 `npm run tsc`, `npm run lint`, `npm test -- --reporter=dot`를 통과한다.

## 착지 뒤 확인

1. dotfiles 배포 담당이 계약과 실행기·훅을 설치하고 영향받는 Claude·Codex·shell 설치본과 생성물을 대조한다. 구 서버에서 새 후보 조회가 안 되면 기존 지원 경로를 유지하고 가용성을 다시 확인한다.
2. beads-ui 배포 담당이 공유 서버의 실행 경로·판본·포트·HTTP 응답과 새 계정 선택 지원을 확인한다. Worker는 기존 보류에서 중복 실행과 영구 거부가 남는지 확인한다.
3. 중단 시 마지막으로 배포가 확인된 판본과 현재 실행 기록부터 다시 읽고 빠진 단계만 잇는다.

## 결정 (ADR 후보)

- 전제: ADR UI-ttvg — UI-q8h7에서 승계한 일반 병합 직전 원본 대조와 차례 양보를 유지하고 그 사이에 자체 리뷰를 실행한다. 사람이 직접 누른 [머지]는 기존 생략 권한을 유지한다.
- 전제: ADR UI-qjiq — 공통 계약 값은 dotfiles가 정의하고 beads-ui가 소비한다.
- 전제: ADR UI-cgtk-2 — 진행 중인 창은 보존하고 실행과 하위 실행의 한도 근거를 구분한다.
- 전제: ADR UI-kfu5 — 기존 질문 창과 사람 입력은 보호한다.
- 전제: ADR dotfiles/dotfiles-sbup — 계정만 바꾸며 다른 모델을 자동 선택하지 않는다.
- 전제: ADR dotfiles/dotfiles-npxxp — 등록된 Git 원본을 읽고 각 작업 저장소가 검증·반영을 책임진다.
- 한도에서 Claude와 Codex의 계정 선택은 beads-ui가 맡고 직접 세션과 하위 실행은 그 선택을 해당 호출에 적용한다. 전역 로그인 변경을 기다리면 다른 실행에 영향을 주고 복구 시점도 달라진다. 이 권한 구분은 단일 실행기에서 추론할 수 없고 되돌리려면 선택 서버·양쪽 실행기·재시도 기록을 함께 바꿔야 한다. 계정 전환 절차는 `src/shared/skills/flow/workflow/references/implementation-transient-retry.md`가 맡는다. 자동 구현 모델·강도 후보는 기존대로 beads-ui가 결정하고 `src/shared/skills/flow/workflow/scripts/auto-pool.py`가 응답을 읽는다. 해당 실행에만 계정 선택을 적용하는 규칙도 승계한다. `summary`: "Claude·Codex 사용량 한도에서 beads-ui가 허용 계정을 고르고 실행기는 같은 작업의 중단된 호출만 이어간다" → ADR, supersede dotfiles-2phhc-9
- 공유 원본 변경은 일반 스펙의 자체 리뷰로 처리하고 작업별 결과를 갱신한다. 별도 무관 판정서를 요구하면 검토를 시작하기도 전에 작업이 막힌다. 원본 확인과 검토 권한이 여러 저장소에 나뉘어 한 훅으로 설명할 수 없고 되돌리려면 소유 등록기·직접 세션·워커·인수를 함께 바꿔야 한다. 기록 형식은 `docs/contracts/workflow-state.yaml`, 등록과 갱신은 `src/shared/skills/flow/workflow/references/shared-spec.md`가 맡는다. 각 소비자가 쓰는 선행 결과별로 판단하고 다른 작업에 승인 근거를 전용하지 않는 원칙은 승계한다. `summary`: "공유 스펙이 바뀌면 최신 원본으로 기존 자체 리뷰를 수행하고 해당 작업을 자동으로 이어간다" → ADR, supersede dotfiles-36fqv
- 워커는 병합 직전 원본 대조에서 새 판본을 발견하면 기존 자동 자체 리뷰로 넘기고 완료 의도를 이어간다. 근거가 생길 때까지 외부 갱신만 기다리는 안은 검토할 세션이 없으면 진행되지 않는다. 병합 권한과 설계 갱신의 경계는 한 검사기에서 설명할 수 없고 되돌리려면 재개·검토·병합 대기열을 함께 바꿔야 한다. `server/worker/merge-gate.js`의 대조와 `server/worker/merge-queue.js`의 양보·재판정은 유지한다. `server/worker/scheduler.js`가 자체 리뷰를 재개하고 `server/worker/completion-intent.js`가 결과를 원래 완료 요청에 연결한다. 이 결정은 자체 리뷰를 시작할 책임만 정한다. 병합 허용 조건과 수동 생략 규칙은 그 결정을 소유한 ADR에 둔다. `summary`: "워커는 공유 원본 변경을 자체 리뷰로 넘기고 최신판 검증 후 기존 완료 의도를 이어간다" → ADR
