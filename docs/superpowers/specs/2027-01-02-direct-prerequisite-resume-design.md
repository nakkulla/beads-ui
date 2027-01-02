---
scope:
  - server/app.js
  - server/routes/worker-queue.js
  - server/routes/worker-queue.test.js
  - server/worker/direct-prerequisite.js
  - server/worker/direct-prerequisite.test.js
  - server/worker/queue-store.js
  - server/worker/queue-store.test.js
  - server/worker/queue-actions.js
  - server/worker/queue-remove.js
  - server/worker/scheduler.js
  - server/worker/scheduler.test.js
  - server/worker/prerequisite-handoff.js
  - server/worker/worker-continuity.test.js
  - server/worker/notify.js
  - server/worker/notify.test.js
  - server/ws/direct-session.js
  - server/ws/worker-handlers.session-handoff.js
  - server/ws/worker-handlers.session-handoff.test.js
  - server/ws/worker-handlers.session-finish.js
  - server/ws/worker-handlers.session-continue.test.js
  - server/ws/queue-summary.js
  - server/ws/push-patch.test.js
  - app/views/worker/lane-model.js
  - app/views/worker/lane-model.test.js
  - app/protocol.md
  - docs/adr/
---

# 선행 이슈가 해결되면 작업하던 대화에서 자동으로 이어 간다

UI-gocc · 2027-01-02 · 설계 제안

## 목표

구현 중 선행 작업이 생기면 멈추는 직접 세션이 원 작업을 Worker에 등록한다. 사용자가 Telegram에서 Hermes를 통해 연 작업 창도 여기에 포함한다. Worker는 선행이 해결되면 원래 창에 한 번 재개를 요청한다. 창이 닫혔으면 세션 ID로 같은 대화를 복원한다. 복원을 시도해도 실패한 경우에는 작업 파일과 기존 승인을 검증한 뒤 새 대화가 같은 작업을 이어받는다.

**사용자 결정** — 같은 대화를 먼저 잇는다. Hermes가 열었어도 구현 승인을 받고 선행 때문에 멈췄다면 같은 기준으로 자동 재개한다. 작성 중인 글과 답을 기다리는 질문을 건드리지 않는다. 설치된 결과가 필요한 선행만 배포까지 기다린다. 복원 실패가 확정되고 파일과 승인이 확인되면 새 대화로 이어 간다. 사용자가 보류한 일은 자동으로 시작하지 않으며, 필요한 검사 재실행은 아래 규칙대로 처리한다.

**승인받을 제안** — 작업 파일이나 기존 승인 중 하나라도 확인할 수 없으면 새 대화를 열지 않고 원본을 보존한다. 확인하지 못한 항목과 다음 행동을 한 번 알린다. 복원 결과를 아직 모르면 같은 요청부터 조회한다. 구현 진입 답은 별도로 받는다.

비목표:
- 기존에 열린 이슈를 찾아 일괄 복귀시키지 않는다. UI-iyas의 창과 작업 트리는 조회만 한다. 이 사례를 시험 대상으로 삼지 않는다.
- UI-iyas의 복원 창 정리, UI-eefg의 성공 배포 후 정리, UI-qu5k의 실패 조사 자리 해제를 변경하지 않는다.
- 선행 자체의 자동 배치 범위, 직접 세션의 수동 인계, 사람의 답이나 외부 작업을 기다리는 절차와 병합 권한을 바꾸지 않는다.

<!-- shared-spec-v1
{
  "original": "worker", "plan": null,
  "tasks": [
    {
      "name": "session", "workspace": "dotfiles", "prefix": "dotfiles",
      "repo": "git@github.com:nakkulla/dotfiles.git", "base": "main",
      "title": "선행 해결 뒤 직접 세션을 복원하고 실패가 확인되면 검증한 작업을 새 대화로 잇는다",
      "scope": ["docs/contracts/workflow-state.yaml","docs/contracts/session-hub-v1.md","src/shared/skills/flow/workflow/references/execution-worker-lane.md","src/shared/skills/flow/workflow/references/execution-resume.md","src/shared/skills/flow/workflow/references/execution-spec-backed.md","src/shared/skills/flow/workflow/references/entry-questions.md","src/shared/skills/flow/workflow/scripts/direct-prerequisite.py","src/shared/skills/flow/workflow/scripts/check-workflow-contract.py","src/shared/hooks/bd_write_guard.py","src/shared/hooks/worker_placement.py","src/shell/lib/session_hub/","tests/contracts/test_workflow_contract.py","tests/guard_cases/bd-write.yaml","tests/session_hub/test_direct_session.py","tests/test_direct_prerequisite.py","docs/contracts/verification-resources.md","src/shared/skills/flow/workflow/references/execution-dispatch.md","src/shared/skills/flow/workflow/references/execution-quick-fix.md","src/shared/skills/flow/workflow/scripts/execution-evidence/receipt_owner.py","src/shared/skills/flow/workflow/scripts/worker-repair-check.py","src/shared/skills/flow/workflow/scripts/impl-selector.py","src/shared/hooks/workflow_predicates.py","src/shared/hooks/implementation_gate.py","tests/guard_cases/implementation-gate.yaml","tests/impl_selector_test.py","tests/test_land_quick_fix.py","tests/test_worker_repair_check.py","tests/session_hub/test_direct_prerequisite_hermes.py","docs/adr/"],
      "split": "직접 세션의 절차, 승인 검사와 허브는 dotfiles에서 배포한다. 기존 Worker와 호환되는 기능을 먼저 설치한다.",
      "needs": [], "adr": [1, 2],
      "done": "같은 대화를 우선 복원하고 실패가 확정되면 작업 파일과 승인을 검증해 새 직접 대화 하나에만 인계한다. Hermes가 연 창은 원 토픽의 질문·답과 턴 종료 알림을 잇는다. 자동 입력으로 새 승인을 만들지 않는다.",
      "verify": "D1~D7, dotfiles 필수 검사와 설치 후 기능 조회"
    },
    {
      "name": "worker", "workspace": "beads-ui", "prefix": "UI",
      "repo": "git@github.com:nakkulla/beads-ui.git", "base": "main",
      "title": "직접 연 세션이 선행 이슈를 기다리며 멈추면 선행 해결 뒤 Worker가 자동으로 이어 간다",
      "scope": ["server/app.js","server/routes/worker-queue.js","server/routes/worker-queue.test.js","server/worker/direct-prerequisite.js","server/worker/direct-prerequisite.test.js","server/worker/queue-store.js","server/worker/queue-store.test.js","server/worker/queue-actions.js","server/worker/queue-remove.js","server/worker/scheduler.js","server/worker/scheduler.test.js","server/worker/prerequisite-handoff.js","server/worker/worker-continuity.test.js","server/worker/notify.js","server/worker/notify.test.js","server/ws/direct-session.js","server/ws/worker-handlers.session-handoff.js","server/ws/worker-handlers.session-handoff.test.js","server/ws/worker-handlers.session-finish.js","server/ws/worker-handlers.session-continue.test.js","server/ws/queue-summary.js","server/ws/push-patch.test.js","app/views/worker/lane-model.js","app/views/worker/lane-model.test.js","app/protocol.md","docs/adr/"],
      "split": "Worker 대기열과 선행 점검은 beads-ui가 배포한다. 설치된 허브와 승인 검사 지원을 확인하고 연결한다.",
      "needs": ["session"], "adr": [3],
      "done": "Hermes가 연 창을 포함해 원 작업당 직접 대기 한 자리를 유지하고 선행 충족 뒤 원 대화 또는 검증된 대체 대화 하나의 인수까지 확인한다. 보류와 중복 실행을 막는다.",
      "verify": "W1~W6, beads-ui 전체 검사와 공유 서버 확인",
      "common": "C1과 C2에서 구·신 네 조합, 격리 창의 재개 횟수, 미커밋 파일 보존, Hermes 원 토픽 연결을 확인한다."
    }
  ]
}
-->

## 검증된 전제

기준은 beads-ui `5d18368f3f1968a1076faa6c014614bb13bacaed`, dotfiles `1b01533c8f9753108941555dfad90a0922553e83`이다. 알림 소비자 hermes-ops는 `b767c754e2aebd985ededec99dd2fa864c72fdf1`로 대조했다. 세 저장소에서 `git ls-remote origin refs/heads/main`과 `git rev-parse origin/main`이 일치했다. 아래 dotfiles의 짧은 문서명은 `src/shared/skills/flow/workflow/references/` 기준이다.

- 선행을 대기열에 놓는 절차와 원 작업을 놓는 절차가 다르다. 직접 세션은 원 작업의 상태를 열림으로 바꾸고 사유만 남긴다 — dotfiles execution-worker-lane.md:259-282,308-331. `python3 scripts/instruction-find.py '선행'`에서도 ADR dotfiles-1ude가 이 문서를 절차의 주인으로 가리킨다.
- Worker가 다시 살피는 두 후보 모두 대기열이나 직렬 레인에 있어야 한다. 준비된 이슈 목록은 재검사 계기다 — server/worker/scheduler.js:44368-44454.
- 실제 시작 전에는 열린 원 작업, 보류 여부, 양쪽 관계 조회, 다른 저장소의 종료 사유까지 확인한다. 일부 배포 확인은 재개한 세션의 몫이다 — server/worker/scheduler.js:30758-30792, server/worker/prerequisite-handoff.js:469-479,506-531,550-575. 배포 성공과 커밋 포함 여부, 직접 배포의 실제 결과를 대조하는 경로도 있다 — server/worker/scheduler.js:25991-26021.
- 기존 수동 인계는 로컬 Claude와 종료 근거를 요구한다. 대화로 돌아가는 클릭에는 자동 실행 권한이 없다 — server/ws/worker-handlers.session-handoff.js:59-68,118-146, docs/adr/UI-kbv2-same-conversation-return.md:24-32.
- 허브는 직접 대화를 선택·복원하거나 고정 마감 문구를 보낸다. 선행 복귀 동작은 없다. 마감은 실행 중에도 대기열에 들어갈 수 있다 — dotfiles docs/contracts/session-hub-v1.md:383-421,429-451.
- Codex의 중계 창 열기는 `--resume`을 거절한다. 로컬 `direct`는 별도 경로로 `codex resume <세션 ID>`를 실행한다. 복원 중 끊기거나 연결을 확인하지 못하면 결과가 불명확할 수 있다 — dotfiles src/shell/lib/session_hub/cli.py:843-844,1100,1293-1300, src/shell/lib/session_hub/direct_session.py:802-819,876-911,1117-1137,1141-1152.
- Hermes가 연 Codex 창에는 중계 표지와 개설 토픽이 있다. 열린 창에서 기존 대화 선택·고정 마감 입력은 가능하다. 선행 복귀 전용 입력은 아직 없다 — dotfiles src/shell/lib/session_hub/codex_adapter.py:774-781, codex_startup.py:58-65,210-224, direct_session.py:618-666,923-973.
- 일반 복원은 표시용 표지만 넣고 새 터미널에 이전 개설자 자격을 주지 않는다. 알림은 등록된 창에서만 만든다 — dotfiles src/shell/lib/session_hub/direct_session.py:802-829, launch.py:731-740,879-902, delivery.py:1256-1288,1329-1357, tests/session_hub/test_direct_session.py:1301-1316.
- 질문·턴 끝의 목적지는 개설 정보와 검증된 Telegram 경로에서 정한다. 질문에 답할 때는 현재 창과 개설자도 대조한다 — hermes-ops plugins/relay-watch/delivery.py:19-21,221-276,323-335,357-399, dotfiles src/shell/lib/session_hub/delivery.py:1182-1202, relay.py:680-684,701-709.
- 격리 관찰 — 위 판본의 `Desk`·가짜 Herdr에서 `open_codex`로 Hermes 창을 열었다. 가상 질문·턴 끝 각각에 `Delivery.route`가 원 토픽을 골랐고 기존 창 선택과 고정 입력도 성공했다. 닫고 `direct continue`를 호출하자 같은 ID로 복원됐지만 새 터미널의 중계 표지·개설자·`Journal.find` 결과가 모두 비었다. 실제 Telegram 발송은 하지 않았다.
- 새 ID만 넘기면 기존 작업을 맡았다고 증명할 수 없다. 작은 수정의 작업 폴더와 반영 담당 판정은 세션 ID를, 검사 재실행은 원 승인과 현재 세션의 일치를 확인한다 — dotfiles src/shared/hooks/workflow_predicates.py:953-962,1101-1111, src/shared/skills/flow/workflow/scripts/execution-evidence/receipt_owner.py:117-145,223-239, src/shared/skills/flow/workflow/scripts/worker-repair-check.py:124-135, docs/contracts/verification-resources.md:189.
- 작업을 넘겨받은 Worker의 새 실행 선택은 직접 세션에 적용되지 않는다. 작은 수정의 최초 승인 근거는 사용자가 답한 턴의 담당 등록이다 — dotfiles execution-resume.md:161-164, entry-questions.md:15,30, src/shared/hooks/bd_write_guard.py:2867-2883.
- `bd ready --help`에서 진행 중 이슈는 제외된다. 대기 중 원 작업을 열림으로 돌리는 절차를 유지한다. 깨끗한 임시 작업 트리도 잠금이 없으면 정리 대상이다 — dotfiles execution-spec-backed.md:33-38,53-57.
- 미확인: 각 실행기의 향후 설치판까지 입력칸과 복원된 대화를 판별할 수 있다고 전제하지 않는다. C1에서 지원하는 화면을 격리해 검증하고 운영에서 판별할 수 없으면 입력을 보류한다.

## 선택 근거

[Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/connect-to-resource.html)의 대기 건별 응답 식별, [LangGraph](https://docs.langchain.com/oss/python/langgraph/interrupts)의 같은 대화 복귀와 중복 실행 주의, [Argo](https://argo-workflows.readthedocs.io/en/latest/walk-through/suspending/)의 명시적 보류 해제를 참고했다. 이 제품을 설치할 필요는 없다.

- **채택** — Worker는 깨울 시점을 판단하고 직접 세션이 작업을 맡는다. 같은 대화에서 맥락과 승인 범위를 유지하고, 실제 복원이 실패하면 검증된 인계 기록으로 이어 간다. 단순히 알리고 끝내는 안은 복구할 수 있는 일까지 사용자가 다시 설명해야 해서 제외했다.
- 열린 이슈에서 과거의 승인과 메모를 찾아 자동 배치하면 등록 단계는 줄지만, 현재 보류와 지난 실행의 기록을 구별할 수 없다.
- 기존 수동 인계로 실행까지 넘기면 Worker의 실행 절차를 재사용할 수 있다. 열린 창과 다른 실행기를 놓치고 새 실행이 원래 대화의 판단을 잃을 수 있다.

## 1. 직접 세션이 멈출 때

1. 현재 승인 범위에서 바로 고칠 수 있는 문제를 먼저 처리한다. 기존 선행 관문으로 실제 `blocks` 관계와 대상 저장소를 확인한다. 선행 이슈의 배치·보류는 종전대로 처리한다. 선행 배치 실패나 선행 보류를 무시하고 원 작업을 시작하지 않는다.
2. 원 작업의 담당인 직접 세션이 편집과 자식 실행을 멈춘다. 시작 여부를 모르는 검사가 있으면 원래 접수를 보존한다. 같은 세션의 여러 이슈는 승인·선행·대기 자리를 건별로 확인하되 한 대화에서 두 턴을 동시에 시작하지 않는다.
3. 담당을 놓기 **전에** 원래 승인, 현재 이슈와 최신 세션, 실행기, 기기, 실제 저장소와 작업 폴더, 브랜치 또는 분리된 HEAD, 중단 단계, 선행별 조건을 확인하고 비공개 기록을 만든다. 추적·스테이징·미추적 변경의 경로, 삭제 여부, 파일 종류·모드와 내용 지문을 구분해 남긴다. 작업 폴더 생성 전이라면 그 사실과 시작 기준을 명시한다. 새 대화에서도 원문 대화 없이 이어갈 수 있도록 승인한 문서나 본문 판본, 이미 마친 일, 미완 단계와 금지한 조작, 검사·반영 접수 위치도 함께 남긴다. 원래 요청과 대기 회차에 귀속한 식별값은 재시작·중복 접수에서 유지한다. 이전 대기를 인수한 뒤 실제로 다시 막혀야 다음 회차를 만든다.
4. 로컬 허브와 Worker가 모두 지원하면 Worker가 대기 전용 자리와 등록 근거를 함께 저장한다. 기존 배치의 위치 선정·충돌 검사를 공유하되 일반 실행으로 넘어갈 수 없는 자리다. 동일 등록은 기존 자리로 답한다. 다른 담당·실행·수동 인계가 있으면 빼앗지 않는다. 세션은 큐를 다시 읽어 실제 위치와 회차를 확인한다.
5. 원래 절차대로 각 이슈를 `open`으로 돌리고 `prerequisite:` 메모를 함께 남긴다. 상태·관계·대기 자리를 다시 읽고 `대기 · blocks:<ID>` 형식으로 끝낸다. 기존 승인·설정은 그대로 둔다. 대기 중인 작업 폴더는 자동 정리에서 제외한다. 임시 작업 트리는 이 대기가 소유하는 잠금으로 보호하며 다른 잠금을 풀지 않는다.
6. 등록과 상태 변경 사이에 선행이 닫혀도 승인된 원 세션과 Worker 중 하나만 잇는다. 자리가 확정되기 전이면 원 세션이 예약 취소를 확인한 뒤 계속한다. 자리가 확정됐으면 Worker가 열림과 중단 턴 종료를 확인한 뒤 즉시 다시 판단한다. 등록만 끝나고 세션이 죽었으면 남은 상태 변경의 담당과 원래 근거부터 대조한다. 근거가 없으면 자동 해제하지 않고 막힌 지점을 알린다.

**연결 실패** — 미지원 또는 접수 전 확정 거절이면 종전의 열림·메모·작업 보존을 마치고 자동 복귀 미등록을 알린다. 지원 환경의 일시 단절은 먼저 저장한 허브의 비공개 등록을 다음 서버 시작·정기 확인에서 같은 회차로 대조한다. 대기 의사와 당시 승인, 현재 상태가 모두 맞고 접수가 없다고 확정된 때에만 누락된 자리 하나를 복구한다. 첫 접수와 미접수 확인 후 보완 한 번이 상한이다. 접수 여부가 불명확하면 조회만 하고, 보완도 실패하면 한 번 알리고 멈춘다. 열림 전환 실패는 정상 대기로 보고하지 않는다. 임의 이슈 검색이나 일반 배치로 우회하지 않는다.

## 2. 두 저장소가 확인할 기록

- dotfiles가 `docs/contracts/workflow-state.yaml`에 지원 판본, 등록·취소·인수의 필수 값과 판정 결과를 정의한다. 허브 동작과 입력 판정은 `docs/contracts/session-hub-v1.md`에 둔다. 검사기·가드·설치 사본을 함께 검증한다. beads-ui는 지원 판본만 소비한다. 다른 저장소의 소스 파일을 운영 중에 읽지 않는다.
- Worker 큐 조회와 허브 기능 조회에 아래 반영 순서에 따라 각자 `direct_prerequisite` v1 지원을 알린다. 양쪽 지원을 확인한 뒤에만 새 대기를 등록한다. 등록·상태 조회·취소·인수는 기존 등록 저장소 확인을 거치는 전용 요청으로 한다. 일반 배치·사람 강제 요청·마감과 분리한다. 접수에는 판본, 등록 저장소, 이슈, 회차, 기존 담당의 비공개 증빙 참조와 선행 목록이 필요하다. 같은 회차에 대상이나 내용이 다르면 거절한다.
- 서버와 허브가 각각 **로컬에 보관한 원본**과 대조한다. 요청에 적힌 경로·세션 ID·승인값만으로 창을 열 수 없다. 같은 기기의 등록된 허브와 원래 실행기를 쓴다. **Hermes가 Telegram에서 중계로 연 Claude·Codex·agy 작업 창은 포함한다.** 개설자가 Hermes라는 사실은 구현 승인을 대신하지 않는다. 별개의 Hermes 봇 대화, 원격 호스트, 출처 불명 요청과 무관한 창은 조작하지 않는다. 허브는 임의 명령·본문·실행 설정을 받지 않는다.
- 비공개 증빙은 저장소·공유 임시 폴더 밖의 원래 세션 저장소에 둔다. 로컬 허브가 보관하는 등록 목록을 통해 등록·인수 사실만 대조한다. 큐 공개 조회와 두 탭에는 이슈, 위치, 대기 상태와 선행별 사유만 보낸다. 회차 일치 확인은 원 요청자와 해당 회차의 인수자로 검증된 세션에만 돌려준다. 화면·입력 원문, 계정, 요청 ID, 파일 내용은 공개하지 않는다.
- `spec_backed`와 기존 `full_plan`은 원래 구현 승인과 검토한 판본, 공유 작업이면 등록된 대상도 대조한다. `quick_fix`는 최초 담당 등록이 실제 사용자 답에 의해 허용됐고 같은 세션에서 성공했음을 가드 판정과 상태 되읽기로 보존한다. 이 증거는 원래 작업의 이번 중단을 잇는 용도로만 사용한다. 자동 실행 설정, 메모나 `session_ref` 단독, 과거 승인만 있는 열림, 사양 작성 중, 진입 전, 대리 답은 자격이 없다.

### 2.1 Hermes가 연 창과 원래 Telegram 토픽

1. **멈출 때** 허브가 원래 창의 중계 개설 기록, 실행기·세션 ID·터미널과 알림 등록을 대조한다. 최초 Telegram 개설 정보(`opened_from`의 플랫폼·프로필·방·토픽과 사용자 연결)를 원 대기 회차에 비공개로 보존한다. 일반 토픽과 번호 토픽을 구별한다. 현재 셸 환경, 이슈 이름, 창 표지 하나만으로 출처를 만들지 않는다.
2. **열린 창**은 같은 실행과 알림 등록을 재사용한다. 새 창 등록이나 개설 알림을 반복하지 않는다. 중계 입력·답과 재개 요청은 같은 창 잠금 안에서 최신 상태를 대조한다. 작성 중인 글이나 미결 질문이 있으면 그대로 두고 기존 토픽의 답을 기다린다.
3. **ID 복원 또는 §5의 새 대화**는 허브가 검증된 원 개설과 이번 회차에 한해 연결한다. 새 창의 실제 터미널·프로세스·실행 세대·세션 ID를 확인해 중계 표지와 개설자 기록, 알림 원장의 새 창 식별자 및 원 토픽을 함께 등록한다. 세대가 없는 실행기는 기존 식별 규칙을 따른다. 첫 질문을 놓치지 않도록 창을 여는 시점부터 사건을 보존하고, 입력 전에 연결을 되읽는다. 시작 화면은 기존의 검증된 중계 절차로만 처리한다. 사용자 답·승인과 이전 창의 버튼·전송 권한은 복사하지 않는다.
4. **질문과 턴 끝**은 기존 `origin=opened`와 `opened_from` 형식으로 각각 원 토픽에 한 번 전달한다. 공식 이동 기록이 있으면 기존 토픽 이동 규칙을 따른다. 현재 창에 대한 답만 원래 출처 확인을 거쳐 한 번 적용한다. 이전 창의 미결 전송은 원래 사건으로 확인하고, 복원 과정에서 이전 턴을 다시 알리지 않는다. 재개 안내는 Hermes의 사용자 메시지나 답이 아니다.
5. **연결을 확인할 수 없을 때의 제안** — 해당 대기만 보존하고 잘못된 토픽으로 보내거나 작업 입력을 넣지 않는다. 이미 연 창은 유지하고 그 회차의 연결만 대조한다. 확인되지 않은 수신지 대신 Worker 대기 행에 이유를 한 번 표시한다. 일시적인 Telegram 전송 장애는 기존 전송 확인 절차에 맡기며 작업을 중복 시작하지 않는다. 일반 직접 창과 수동 복원에는 중계 권한을 추가하지 않는다.

## 3. Worker가 다시 살필 때

**대기 자리** — Worker와 모니터의 같은 대기 행에 한 번만 보인다. 기존 자리 표현과 사유 영역으로 선행 대기, 배포 대기, 입력 대기, 사람이 확인할 문제를 구별한다. 새 조작은 만들지 않는다. 구현 실행 자리는 대기 중 차지하지 않는다. 원 작업의 실행 담당, 직접 세션의 기록과 수동 조작 경로를 보존한다. 일반 구현 시도나 일반 실행 항목으로 저장하지 않는다. 전용 대기 기록을 기존 위치 계산과 화면에 합치며, 배치·재배치·내리기와 자동 정리 모두 같은 기록을 본다.

**판정 순서**

1. 등록 직후, 선행 변경 알림, 서버 시작, 기존 정기 재확인 때 대기 중인 회차를 살핀다. 다른 저장소에서만 변경됐거나 알림이 빠져도 정기 확인으로 찾는다. 준비 목록에 원 작업이 들어오면 기존 선행 재확인을 재사용한다. 목록이 잘리지 않게 조회한다. 일반 대기 기록이 지워져도 직접 대기 예약을 잃지 않는다.
2. `open`, 대기 회차, 최신 담당과 승인, 취소 이력, 배치 위치·직렬 선두·자동 진행·일시정지·가용 자리와 실행 제한을 대조한다. 실제 의존 관계 두 조회와 대상 저장소에서 **모든** 선행의 완료 사유를 확인한다. 추가된 선행도 기다린다. 삭제·교체는 원 조건의 승계를 확인한다. 취소·반박·미해결·판정 불명은 성공으로 세지 않는다.
3. 등록 때 선행마다 승인한 작업에 필요한 최종 효과를 명시한다. 단순 완료는 정상 종료, 코드 반영은 대상 기준에 포함된 커밋, 설치된 결과가 필요한 경우에만 그 커밋을 포함한 성공 배포나 해당 서비스의 검증된 실행 판본까지 확인한다. 같은 저장소의 무관한 최신 성공, 단순 PR 생성이나 `resolved`로 대신하지 않는다. 배포가 뒤늦게 끝나면 다시 검사한다. 자동 확인이 불가능한 필수 효과는 한 번 알리고 보존한다. 서버가 메모 속 명령을 실행하지 않는다.
4. 조건이 모두 맞으면 이슈와 대화 단위로 한 건만 예약하고 허브 호출 직전 다시 대조한다. 기존 직접 작업의 창을 깨우는 동안만 시작 자리를 예약한다. 입력을 기다리면 시작 자리만 양보한다. 직접 세션이 인수하면 대기 자리와 시작 예약을 정산하고 원래 직접 실행으로 추적한다. 독점 레인에 있으면 기존 실행과 같은 순서 보호를 인수 후에도 유지하고 원 작업이 그 레인을 놓는 시점에 해제한다.

## 4. 같은 대화를 먼저 복원한다

1. 로컬 허브는 Claude·Codex·agy에서 원래 대화, 기기, 계정 폴더, 실행 위치와 작업 트리의 연결을 대조한다. 대화 시작 폴더와 구현 작업 트리는 다를 수 있다. 원 창과 실행이 하나로 확인되면 그 창을 쓴다. 둘 다 종료가 확인된 때만 전체 세션 ID로 복원을 한 번 시도한다. Codex는 Hermes가 연 창도 로컬 허브의 `codex resume <세션 ID>` 경로를 쓴다. 중계 `open --resume`의 거절과 기존 `direct continue`의 창 선택·복원 동작을 유지한다.
2. 실행 중, 입력 초안, 미결 질문, 계획·신뢰·권한·로그인 화면이 있으면 선택·붙여넣기·제출하지 않는다. 바쁜 상태가 풀리면 최신 턴과 대기 자격부터 다시 본다. 새 사람 입력이 보이면 내용으로 허락을 추정하지 않고 사람이 이어받았는지 확인한다. 빈 입력칸과 동일한 프로세스를 증명할 수 없으면 입력하지 않는다.
3. 허브는 복원·새 대화 개설·입력 직전에 각각 시도를 기록한다. 같은 대화와 아래 새 대화에 동일한 입력 보호를 적용한다. 창과 입력칸의 확인한 판본이 그대로인 경우에만 고정된 재개 안내를 넣고, 제출 직전에 원래 예약·취소 여부와 입력칸을 다시 확인한다. 안내에는 해당 이슈의 중단 지점과 실제 조건을 비공개 기록에서 대조하라는 지시만 담는다. 자동 입력 표시는 모든 실행기에서 사람 답과 구분한다. 이 입력으로 권한 창에 답하거나 승인 키를 만들지 않는다.
4. 복원에 성공하면 새 대화 경로를 닫는다. 재개 안내가 도착한 것과 세션이 실제 인수한 것을 구분한다. 전달 뒤 인수 대기나 입력 실패는 대화 복원 실패로 바꾸지 않는다.

## 5. 복원 실패가 확정되면 새 직접 대화로 잇는다

1. **전환 조건** — 원래 ID에 대한 허브의 복원 시도와 그 실패가 기록돼야 한다. 예를 들어 원 계정에서 해당 ID의 기록이 없어 복원 요청이 확정 거절됐거나 실행기가 복원 실패로 끝난 경우다. 원 창·이전 실행·복원 시도에서 열린 실행이 모두 끝났고, 재개 안내가 제출되지 않았으며 다른 인수자도 없음을 확인한다. ID 누락, 시간 초과, 읽기 오류, 계정 불일치, 실행 중, 입력 대기, 권한 거부는 전환 근거가 아니다. 단순 오류 코드만 보고 새 창을 열지 않는다.
2. **개설 전 검증** — §1의 작업 폴더 실경로·저장소·작업 트리와 브랜치·HEAD, 변경 목록과 지문을 현재 값과 대조한다. 폴더 생성 전이라면 실제로 기존 작업물이나 다른 담당이 없는지 확인한다. §2의 원 승인, 대상 이슈·판본·범위·실행 설정, 유효한 선행 조건과 보류·철회 이력을 다시 확인한다. 원래 대화 기록이 없어도 독립적으로 남긴 원 승인과 인수 자료로 검증할 수 있어야 한다.
3. **단 한 번의 인계** — 이슈와 원 대기 회차에 새 대화 개설을 먼저 예약한다. 허브가 동일 기기·실행기·계정과 원래 설정으로 새 직접 대화를 한 번 열고, 실제로 연 프로세스와 새 ID를 기록한다. 원 대화와 같은 작업 폴더에서 기존 파일을 그대로 쓴다. 기록을 복제하거나 새 작업 트리로 옮기지 않는다. Hermes가 연 창은 §2.1의 원 토픽 연결을 먼저 확인한다. 시작 안내는 검증된 원 작업의 비공개 자료를 찾게 하는 고정 문구다. 대화 원문이나 임의 명령을 전달하지 않는다.
4. 복원된 창이 늦게 나타나거나 사용자가 직접 이어받으면 양쪽 상태부터 대조한다. 예약을 소유한 한 대화만 인수할 수 있다. 개설 결과가 불명확하면 같은 회차의 창·프로세스·전달 기록만 확인한다. 새 대화가 끝나도 또 다른 대화를 열지 않는다.

## 6. 인수한 대화가 남은 일만 실행한다

1. 원 대화와 새 대화 모두 첫 편집·검사·반영 전에 현재 담당, 대기 회차, 보류, 최신 이슈 입력, 기준·사양과 작업 파일을 다시 대조한다. 이전 검사와 반영의 실제 결과를 확인하고 완료한 일은 반복하지 않는다. 승인 범위가 달라지면 원래 재검토·질문 절차로 돌아간다.
2. 전용 인수 절차가 대기 기록, 최초 승인된 담당 등록, 실제 도착한 대화와 현재 프로세스를 대조하고 회차를 한 번 소비한다. 같은 대화는 기존 담당을 복구한다. 새 대화는 원 ID에서 새 ID로 이어진 인수 증거를 남겨 이전 담당의 쓰기를 막고, 인수자가 `open → in_progress`와 새 `session_ref` 추가를 함께 처리한다. 기존 참조 이력은 보존한다. 표시용 참조가 권한을 주지 않는다. 인수 도중 멈추면 양쪽을 되읽어 미완 정산만 하고, 담당이 불명확하면 어느 쪽도 쓰지 않는다.
3. 새 세션은 원래 요청·작업 단위·검사 승인·검토 내역·기한·사용 횟수와 원래 비공개 기록의 위치를 이어받는다. 현재 세션 ID를 원래 ID로 위장하거나 승인 키를 다시 쓰지 않는다. 작업 트리 쓰기 검사, 구현 설정, 검사 재실행과 반영 담당 판정이 같은 인수 증거를 대조한다. 특히 `quick_fix`의 기존 `.worktrees/.qf/<session8>` 경로는 유지한다. 확인된 인수자에게만 해당 폴더와 원 접수를 연결한다. 새 ID는 추가 횟수나 Worker 권한을 주지 않는다.
4. 인수와 상태 복구를 되읽은 뒤 미완 단계부터 진행한다. 폴더 생성 전에 멈췄다면 정상 절차로 한 번만 만든다. 이번 대기가 건 잠금만 인수나 철회가 확정된 뒤 해당 소유자가 해제한다. 외부 변경을 덮어쓰거나 이전 작업을 지우지 않는다.

## Action boundary

- **사용자 보류가 우선이다.** 진입 질문에서 보류한 일은 등록하지 않는다. 보류·내리기·취소·사람의 인수는 해당 예약을 무효화한다. 보류 직후 다시 열리거나 같은 요청이 늦게 도착해도 되살리지 않는다. 일시정지는 명시적으로 풀어야 한다. 사람의 답이나 다른 작업의 재개로 대신하지 않는다.
- 보류와 재개가 겹치면 같은 예약의 변경 순서로 판정한다. 보류 확인 후에는 새 입력을 보내지 않는다. 전송이 먼저 끝났더라도 인수 직전 다시 검사한다. 인수가 끝난 뒤의 중단은 진행 중 작업의 원래 규칙을 따른다. 사용자 조작과 다른 세션의 새 담당 등록을 이전 회차가 덮지 않는다.
- 대기 한 회차에서 ID 복원은 최대 한 번, 실패 확인 뒤 새 대화 개설은 최대 한 번이다. 두 경로를 합쳐 재개 안내 제출과 인수는 각각 최대 한 번이다. 요청 번호 변경·중복 알림·서버 재시작으로 횟수를 초기화하지 않는다.
- **검증 불가 시 제안** — 필수 파일이나 승인 중 하나라도 누락·불일치·조회 불가면 자동 인수를 멈춘다. 원래 작업 폴더와 기록을 보존하고 빠진 근거와 확인할 행동을 한 번 알린다. 추측으로 새 대화를 열거나 이미 연 창에서 작업하지 않는다. 새 대화 개설 실패도 같은 방식으로 처리한다. 시간 초과나 응답 유실은 원 요청 상태만 조회하고, 확인할 수 없으면 한 번 알린다. 입력 중에는 조건이 풀리기를 기다리고 다른 이슈의 처리는 계속한다.
- 필요한 기본·필수·전체 검사 재실행은 묻지 않고 결과만 알린다. 원래 접수·사용 횟수·기한을 유지한다. 원인을 고치지 않고 같은 실패가 반복되거나 사용자 상한에 닿으면 묻는다. 실제 시험 실패 처리, 범위 변경, 병합에 이 허용을 적용하지 않는다.
- 창 복귀 클릭은 선택과 복원만 한다. 직접 대기로 열린 이슈에도 검증된 원 세션에 한해 수동 조작의 대상 확인을 이어 간다. 실행을 넘기려면 사용자가 원래의 인계를 명시적으로 고르고 기존 자격과 종료 근거를 충족해야 한다. 이때 예약을 먼저 동결하고 인계 성공 시 철회한다. 실패 여부가 불명확하면 동결을 유지한다. Worker가 이미 맡은 시도, 외부 대기, 사용량 회복과 마감 입력은 각자의 권한을 유지한다. 직접 예약이 보인다는 이유로 자동 정리·강제 실행·추가 결제·권한 승인을 허용하지 않는다.

## 겹치는 작업과 반영 순서

1. dotfiles에서 등록·허브·가드, 원 토픽 연결과 새 대화의 작업 폴더·검사 인수 기능을 먼저 설치한다. 그동안 구판 Worker에서는 기존 대기 절차를 유지한다. 두 저장소의 배포·되돌리기 단위가 달라 한 설계를 두 작업으로 나눈다. 다음 행동과 중단 기준은 이 문서에서 정하므로 별도 계획서는 두지 않는다. hermes-ops는 기존 질문·알림 형식을 그대로 소비하므로 소스 변경과 배포 없이 대조한다.
2. beads-ui 구현 전과 제출 직전에 아래 세 이슈의 상태, 승인한 범위와 최신 기준을 다시 읽는다. 이미 반영된 변경 위에 연결하고, 진행 중이면 각 작업 트리는 분리한다. 같은 함수가 실제로 충돌하면 먼저 반영된 판본의 동작을 보존하고 뒤 작업에서 함께 검증한다. 파일이 겹친다는 이유로 세 이슈끼리 순서를 강제하지 않는다.
   - 공통 경로는 `server/worker/scheduler.js`, `queue-store.js`와 두 파일의 테스트다. 선행 재검사와 직접 대기의 취소·복구만 추가한다.
   - UI-iyas는 추가로 `server/worker/prerequisite-handoff.js`, `worker-continuity.test.js`, `notify.js`와 그 테스트, `server/ws/queue-summary.js`, `push-patch.test.js`, `app/views/worker/lane-model.js`와 그 테스트, `app/protocol.md`가 겹친다. 원래 Worker의 복원 창 판정을 먼저 존중한다. 직접 세션 대기를 창 정리 대상으로 보내지 않는다.
   - UI-eefg는 추가로 `server/worker/worker-continuity.test.js`가 겹친다. 그쪽이 확정한 성공 배포는 조회만 하고 정리 횟수와 완료 기록을 바꾸지 않는다.
   - UI-qu5k 초안은 추가로 `server/routes/worker-queue.test.js`가 겹친다. 실패 조사 자리의 해제는 직접 대화 재개 신호가 아니다. 초안이 바뀌면 겹침을 다시 비교한다.
3. dotfiles 허브는 D1~D7과 자체 필수 검사를 통과한 판본에서 먼저 지원을 알린다. 구판 Worker와는 종전 절차를 유지한다. 설치된 허브의 기능을 확인한 뒤 beads-ui 작업을 시작한다. Worker는 W1~W6·C1·C2 및 자체 필수 검사를 통과한 판본에서 지원을 알린다. 후보의 연동 시험은 격리 환경에서 실행하므로 운영 Worker의 새 지원 표시에 의존하지 않는다. 겹치는 다른 작업이 나중에 반영되면 해당 경합 검사를 그 기준에서 다시 한다.

## Test scope

아래 이름은 구현 때 검증할 동작이다. 각 항목의 앞부분은 현재 빠진 동작이며 '보존'은 기존 경로의 회귀 검사다.

- D1 · 신규 `tests/test_direct_prerequisite.py` — 선행 처리 뒤 원 작업 등록, 여러 이슈, 폴더 생성 전과 잠긴 임시 폴더, 관계 생성 중 선행 완료, 등록·상태 변경 사이 중단과 단절 복구. 현재 원 작업 등록이 없다. 보존 — 선행을 별도로 보류한 경우와 원래 메모 형식.
- D2 · `tests/guard_cases/bd-write.yaml`, `tests/test_direct_prerequisite.py` — 세 구현 경로에서 실제 담당 등록 근거를 확인해 원 대화나 검증된 새 대화 한 곳만 인수한다. 현재 복귀 전용 증빙이 없다. 보존 — 합성 턴·위조·다른 판본·다른 이슈·과거 승인·보류로 일반 승인과 담당 등록이 불가능하다.
- D3 · `tests/session_hub/test_direct_session.py` — 세 실행기의 열린 창과 종료된 대화에 각각 한 번 전달한다. 현재 전용 동작이 없다. 보존 — 입력 중·미결 질문·신뢰·권한·다른 계정·중복 창·상태 변화·제출 직전 사람 입력·허브 재시작에서 오발송과 초안 손실 0건.
- D4 · `tests/contracts/test_workflow_contract.py`와 `check-workflow-contract.py` — 지원 판본과 필수 값이 빠지면 거절한다. 현재 양쪽이 합의한 형식이 없다. 보존 — 구판 절차와 별칭. `.venv/bin/python scripts/render.py`, `.venv/bin/python scripts/check-rendered.py`, `scripts/run-tests.sh --tier required`로 마친다.
- D5 · `tests/session_hub/test_direct_session.py`, `tests/test_direct_prerequisite.py` — 원 ID 복원 실패를 확인한 뒤 파일과 승인 모두 일치하면 새 ID 하나만 연결한다. 현재 대체 대화 인계가 없다. 파일 변경·승인 누락·원 창 재등장·개설 응답 유실·보류를 각각 시험한다. 보존 — `tests/session_hub/test_session_hub_relay_codex.py`의 `test_cli_forbidden_options`로 중계 거절을 확인한다.
- D6 · `tests/guard_cases/implementation-gate.yaml`, `tests/impl_selector_test.py`, `tests/test_worker_repair_check.py`, `tests/test_land_quick_fix.py` — 인수한 새 ID가 기존 폴더에서 원래 검사 접수와 반영 절차를 이으며 이전 ID와 무관한 ID의 쓰기는 거절한다. 현재 ID가 달라지면 기존 작업과 검사를 잇지 못한다. 보존 — 일반 작업의 소유 검사, 사용자 횟수 제한과 재실행 규칙.
- D7 · 신규 `tests/session_hub/test_direct_prerequisite_hermes.py` — Hermes 중계로 연 Claude·Codex·agy 각각에서 열린 창, 같은 ID 복원, 복원 실패가 확인된 새 대화의 개설·토픽·입력·답을 검사한다. 현재는 복원 뒤 중계 표지와 알림 연결이 사라진다. 보존 — 수동 `continue`의 표시 표지는 권한을 주지 않고, 무관한 창과 오래된 버튼·위조한 출처·미결 질문·입력 초안은 조작할 수 없다.
- W1 · `server/routes/worker-queue.test.js`, `server/worker/queue-store.test.js` — 동일 회차 중복, 다른 요청 번호, 등록 응답 유실, 늦은 취소와 재시작에도 자리 하나이며 다른 대상의 등록을 거절한다. 현재 전용 자리가 없다.
- W2 · 신규 `server/worker/direct-prerequisite.test.js`와 기존 `scheduler.test.js` — 서로 다른 두 저장소의 선행 중 하나만 닫힘, 취소 종료, 교체·추가, 준비 목록 누락·조회 실패, 늦은 포함 배포와 무관한 성공을 구분한다. 현재 직접 세션은 재검사 후보에 없다. 보존 — 직렬 선두와 자동 진행 끔, 일반 선행 복귀.
- W3 · `server/worker/worker-continuity.test.js` — 중복 알림, 자리 부족, 전송 직전 보류, 전달 뒤 인수 전 보류, 인수 쓰기 유실과 수동 재개 경합에서 실제 인수는 최대 한 번이다. 현재 직접 인수를 확인하지 않는다. 보존 — 검사 접수·상한과 기존 Worker 담당.
- W4 · `server/worker/direct-prerequisite.test.js`, `server/worker/notify.test.js`, `server/ws/worker-handlers.session-{continue,handoff}.test.js` — 복원 실패 확정과 검증 성공 시 새 대화 하나만 인수한다. 미확인·파일 불일치·승인 누락이면 개설 0건, 알림 한 번이다. 현재 전환 판정이 없다. 보존 — 기존 클릭과 인계 자격, 수동 인수 뒤 자동 실행 0건.
- W5 · `server/ws/push-patch.test.js`, `app/views/worker/lane-model.test.js` — 두 탭에 같은 대기 한 줄, 철회 즉시 제거, 비공개 정보 노출 0건. 현재 직접 대기 행이 없다.
- W6 · `server/worker/scheduler.test.js`, `queue-store.test.js`, `server/routes/worker-queue.test.js` — 복원 창 정리·뒤이은 배포 정산·실패 조사 해제와 직접 재개가 동시에 와도 서로의 예약을 소비하지 않는다. 현재 직접 예약이 없다. 보존 — 기존 세 경로의 결과와 횟수.
- C1 · `server/worker/worker-continuity.test.js`와 `tests/session_hub/test_direct_session.py`의 격리 연동 시험 — 임시 저장소, 가짜 이슈·대기열과 격리된 Herdr를 쓴다. 실제 계정이나 유료 요청 없이 각 실행기의 기록과 입력 화면을 재현하는 시험용 실행기를 사용한다. 구·신 네 조합에서 양쪽 신판만 활성화하고 구판으로 되돌려도 새 실행이 생기지 않아야 한다. 열린 창·닫힌 창에서 같은 대화 ID, 같은 작업 폴더, 변경 파일 14개와 새 파일 1개의 바이트·스테이징 상태, 원래 승인과 검사 이력이 유지되고 재개 1건임을 확인한다. 복원 실패 뒤 검증을 통과하면 새 ID 하나로 같은 파일과 승인·검사 이력을 인수하고, 재시작 뒤에도 실행은 한 번이다. 보류·입력·미결 질문·복원 결과 불명·파일 또는 승인 검증 실패에서는 실행 0건이다. 현재는 정상 복귀도 0건이다.
- C2 · `server/worker/worker-continuity.test.js`와 D7의 격리 연동 — Telegram 중계로 연 구현 승인 창에서 선행 해제 뒤 세 경로를 각각 실행한다. 매번 원래 토픽을 확인해 질문 한 건, 그 질문에 대한 답 한 번, 턴 끝 한 건을 대조한다. 배포된 소비자와 같은 형식의 입력으로 hermes-ops의 `Delivery.route`에 대조하고 가짜 발송기로 목적지·횟수를 확인한다. 원래 토픽과 저장소 기본 토픽을 다르게 설정한다. 일반 토픽·이동한 토픽·초기 연결 중단·이전 버튼·중복 사건·보류·질문 대기·작성 중 글도 검사한다. 현재 같은 ID 복원 뒤 원 토픽 연결이 없다. 실제 봇·운영 창·UI-iyas는 사용하지 않는다.

beads-ui는 지정한 파일을 `npm test --`로 확인하고 변경 파일에 Prettier를 적용한다. 제출 후보에서 `npm run tsc`, `npm run lint`, `npm test -- --reporter=dot`을 실행한다. 양쪽 최종 검사는 각 저장소의 공통 실행 절차를 따른다.

## 착지 뒤 확인

1. dotfiles의 배포 스크립트가 허브와 영향받은 실행기의 절차·가드를 설치한다. 배포 담당은 대상 커밋 포함, 설치된 지원 판본, 새 대화의 인수 증거 대조, Hermes 원 토픽 연결과 가드의 합성 입력 거절을 격리 예제로 확인한다. 확인 전에는 소비 작업을 시작하지 않는다.
2. beads-ui 배포 스크립트가 공유 서비스를 갱신한다. 배포 담당은 배포 커밋, 실행 경로·포트·HTTP 응답, 큐 조회의 지원 판본과 기존 대기열 보존을 확인한다. 실제 이슈를 깨워 시험하지 않는다.
3. 중단되면 마지막으로 확인한 저장소의 배포 결과부터 다시 읽어 미완 단계만 잇는다. 호환되지 않으면 신규 등록과 자동 입력을 멈추고 진행 중 예약을 비공개 원본과 함께 보존한다. 이전 서버가 일반 작업으로 실행할 수 있는 큐 항목은 남기지 않는다. 복구 후 전송·인수 기록부터 대조한다.

## 결정 (ADR 후보)

- 전제: ADR UI-kbv2 — 대화 선택과 자동 실행 전환의 권한을 나눈다. 실행을 Worker로 넘기지 않는다.
- 전제: ADR UI-lbg7 — 선행 대기를 실행 전에 정산하고 조건을 다시 확인한다.
- 전제: ADR UI-xa8m-2 — 중간의 취소를 뒤늦은 요청이 덮지 못한다.
- 전제: ADR UI-qjiq — 공유 규칙은 dotfiles가 정의하고 beads-ui가 검증된 부분을 소비한다.
- 전제: ADR dotfiles/dotfiles-2phhc-10 — 창 조작은 공용 허브만 한다.
- 전제: ADR dotfiles/dotfiles-2phhc-11 — Hermes의 답은 허브의 중계와 출처 판정을 거친다. 자동 복귀로 답·종료 권한을 늘리지 않는다.
- 전제: ADR dotfiles/dotfiles-2phhc-14 — 자동 입력과 지난 대화의 턴은 새로운 승인 근거가 아니다.
- 전제: ADR dotfiles/dotfiles-1ude — 선행을 기다려도 직렬 순서를 지킨다.
- 전제: ADR dotfiles/dotfiles-vpkz8 — 원래 검사 이력과 사용자 상한을 유지한다.
- 1. 허브는 원 ID로 같은 대화를 먼저 복원한다. 실패가 확정되면 파일·승인을 확인한 새 직접 대화 한 곳에 원 작업만 넘긴다. 알림으로만 끝내면 복구할 수 있는 일도 멈추며, 새 대화의 첫 입력을 승인으로 읽으면 권한이 늘어난다. 되돌리려면 입력 출처, 폴더 소유, 검사·반영 증빙을 함께 바꿔야 하며 한 명령만으로는 권한의 이유가 남지 않는다. 운영 규칙은 dotfiles의 선행 관문과 쓰기 가드, 검사 담당 확인이 맡는다. `summary`: "같은 대화 복원이 실패했을 때만 파일과 승인을 검증한 새 직접 대화 하나가 기존 권한과 한도 안에서 작업을 잇는다" → ADR
- 2. Hermes가 연 작업 창의 자동 복원·대체에 한해 원 개설과 현재 대기 회차를 검증한 허브가 새 창의 중계 자격과 원 토픽 연결을 함께 복구한다. 일반 복원 창에 표지만 복사하면 관계없는 창에 답할 수 있고, 아무 연결도 옮기지 않으면 후속 질문을 받을 수 없다. 되돌리려면 허브의 개설자 판정과 창 등록, 알림 원장과 답 검증을 함께 바꿔야 하며 어느 한 표지의 설명으로는 권한의 범위를 알 수 없다. 운영 규칙은 dotfiles의 `session-hub-v1.md`, `relay.py`와 `delivery.py`가 맡는다. `summary`: "Hermes가 연 창의 선행 복귀는 원 개설을 검증한 복원·대체 창에만 중계 자격과 원래 Telegram 토픽을 다시 연결한다" → ADR
- 3. Worker가 직접 세션의 대기 자리와 깨울 시점만 맡고 실행과 파일은 원래 대화 또는 인수한 직접 대화가 맡는다. 일반 배치가 실행까지 맡는 관행과 다르다. 일반 인계는 열린 창을 잃고 중복 실행을 부를 수 있다. 되돌리려면 큐·재개·창 인계·두 화면과 허브를 함께 바꿔야 하며 어느 한 모듈에도 이 분리의 이유를 온전히 담을 수 없다. 등록과 복귀는 `server/worker/queue-store.js`와 `scheduler.js`가 맡는다. `summary`: "Worker가 직접 세션의 선행 대기를 추적하고 한 대화의 인수만 확인하며 직접 작업을 Worker 실행으로 전환하지 않는다" → ADR
