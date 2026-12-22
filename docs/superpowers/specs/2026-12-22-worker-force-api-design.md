---
scope:
  - server/worker/force/
  - server/worker/queue-store.js
  - server/worker/scheduler.js
  - server/worker/repo-operation-coordinator.js
  - server/worker/pr-actions.js
  - server/routes/worker-queue.js
  - server/app.js
  - server/ws/worker-handlers.js
  - server/ws/connection.js
  - app/protocol.js
  - app/data/queue-actions.js
  - app/data/action-feedback.js
  - app/views/worker/
  - app/views/monitor/
  - docs/design-system.md
  - docs/superpowers/specs/2026-09-02-worker-operation-surface-unify-design.md
  - docs/superpowers/specs/2026-10-02-monitor-worker-parity-design.md
  - docs/adr/
---

# Worker가 관리하는 모든 상태를 API로 강제할 수 있게 한다

<!-- shared-spec-v1
{"original":"force-api","plan":null,"tasks":[
{"name":"force-api","title":"Worker의 모든 상태를 API로 고칠 수 있게 한다","workspace":"beads-ui","prefix":"UI","repo":"git@github.com:nakkulla/beads-ui.git","base":"main","scope":["server/worker/force/","server/worker/queue-store.js","server/worker/scheduler.js","server/worker/repo-operation-coordinator.js","server/worker/pr-actions.js","server/routes/worker-queue.js","server/app.js","server/ws/worker-handlers.js","server/ws/connection.js","app/protocol.js","app/data/queue-actions.js","app/data/action-feedback.js","app/views/worker/","app/views/monitor/","docs/design-system.md","docs/superpowers/specs/2026-09-02-worker-operation-surface-unify-design.md","docs/superpowers/specs/2026-10-02-monitor-worker-parity-design.md","docs/adr/"],"needs":[],"done":"출구 표의 모든 대상과 조작이 강제 요청 한 주소로 처리되고, 화면 버튼은 기록 불일치로 거절하지 않고 막는 것을 먼저 치운 뒤 진행하며, 두 탭의 카드에서 강제 조작 창으로 출구 표의 조작을 고를 수 있고, 성공·실패한 강제 요청이 모두 이력에 호출자와 사유와 함께 남는다","verify":"Test scope의 beads-ui 검사와 repo-ops/script/verify","adr":[1,2],"split":"beads-ui 서버와 화면이며 beads-ui 배포·재시작으로 반영하고 되돌린다"},
{"name":"force-cli","title":"세션이 Worker 강제 요청과 dotfiles 소유 상태 강제를 쓰는 명령을 둔다","workspace":"dotfiles","prefix":"dotfiles","repo":"git@github.com:nakkulla/dotfiles.git","base":"main","scope":["src/shared/skills/flow/workflow/scripts/worker-force.py","src/shared/skills/flow/workflow/scripts/run-repo-ops-deploy.py","src/shared/skills/flow/workflow/references/execution-worker-lane.md","src/shared/hooks/command_guard.py","src/shell/lib/verification_resources/queue.py","src/shell/bin/verification-resources","docs/contracts/verification-resources.md","docs/contracts/workflow-state.yaml","docs/agents/hooks.md","docs/agents/instruction-sot.yaml","tests/verification_resources_test.py","tests/test_run_repo_ops_deploy.py","tests/test_worker_force.py","docs/adr/"],"needs":["force-api"],"done":"사용자가 정리를 요청한 대화의 세션이 worker-force.py 한 명령으로 beads-ui 강제 요청을 보내고, 검사 대기열 요청과 세션 배포 영수증을 사유와 함께 강제로 끝내거나 다시 열 수 있으며, Worker 실행 환경에서는 이 명령이 실행되지 않는다","verify":"Test scope의 dotfiles 검사와 scripts/run-tests.sh --tier required","adr":[3],"split":"dotfiles 배포로 설치되는 명령·가드·계약이며 Git 목적지가 다르고, beads-ui 주소가 먼저 있어야 호출할 수 있다"}]}
-->

## 목표

Worker가 붙들고 있는 작업이 기록 불일치로 멈추면 지금은 버튼도 API도 "요청 거절"만 돌려주고, 남는 수단이 실행 중인 서버의 상태 파일을 직접 고치는 것뿐이다. 2026-12-22 하루에 이런 일이 다섯 번 있었다.

- `UI-1nay`: 세션이 끝낸 뒤에도 Worker 시도 기록 7개와 카드가 남았다. 내리기는 `not_withdrawable`, 묶음 제거는 건너뜀이었다.
- `dotfiles-7fd79`: [폐기]가 `identity_unknown`으로 두 번 거절됐다.
- `hermes-ops-x7e`: [완료로 내리기]가 이어진 옛 일시정지 시도 2개 때문에 `attempt_running`으로, [배포 재시도]는 조건 대기로 끝났다.
- `hermes-ops-pm1`: 다른 작업공간에 남은 대화 창 기록 때문에 `conversation_open`으로 거절됐다.
- `UI-6kvo`: 서버가 대상 커밋으로 응답하는데도 배포 스크립트가 시간 초과로 끝나 배포가 보류로 남았고, 성공으로 확정할 방법이 없었다.

이 설계는 Worker가 막거나 관리하는 모든 것에 "사람이 요청하면 그대로 처리하는" 출구를 하나씩 준다. 화면 버튼과 API가 같은 처리기를 쓰고, 상태가 안 맞는다는 이유로 요청을 거절하지 않는다. 처리하다 실제로 실패하면 어느 단계가 왜 실패했는지 응답과 이력에 남긴다.

비목표:

- 자동 판정이 보류·실패로 들어가는 조건을 느슨하게 하는 일 (dotfiles-ai86w). 이 설계는 들어간 상태에서 사람이 빼내는 길만 다룬다.
- 배포 스크립트의 비교 데이터 확인 단계를 경고로 낮추는 일 (UI-hxh1).
- 무인 Worker 시도가 스스로 강제 요청을 보내는 일. 강제는 사람의 클릭과 사람이 요청한 대화에서만 나온다.
- Beads 이슈 자체의 상태 변경(닫기·되돌리기). `bd`가 그대로 맡는다.
- GitHub가 거절하는 병합(충돌, 보호 규칙, 권한 부족, 닫힌 PR)을 넘는 일. 강제 푸시와 관리자 권한은 쓰지 않는다.

## 검증된 전제

기준: beads-ui `864589473404ae3aecdf3257932ca574aaa2dc04`, dotfiles `3e3b92cddf3d06693c7fd7c888be1767d239c3ad`.

- [완료로 내리기]는 여덟 가지 사유로 거절한다(`not_in_pr_wait`, `merge_sha_missing`, `merge_sha_changed`, `cleanup_not_stopped`, `attempt_running`, `repo_operation_active`, `discard_in_progress`, `conversation_open`) — server/worker/queue-store.js:9669-9718
- `attempt_running`은 종결 집합에 없는 모든 시도를 센다. 종결 집합에 `paused`가 없어 이미 다른 시도로 이어진 옛 일시정지 시도도 진행 중으로 본다 — server/worker/queue-store.js:9684-9691, server/worker/queue-store.js:3295-3316
- 내리기는 `parked`, `recovery_wait`, `not_withdrawable`, `already_resumed`로 거절한다. 선행 대기(`waiting`·`prerequisite_unmet`) 시도는 `not_withdrawable`이다 — server/worker/scheduler.js:42900-42921
- `identity_unknown`은 실행 중으로 기록된 시도에 프로세스 신원 기록이 없을 때 나온다. 프로세스가 없다는 뜻은 아니다 — server/worker/scheduler.js:42620-42626, 43044-43046
- 닫힌 Bead 정리 루프는 복구 대기 시도와 대기열·레인에 앉은 항목만 본다. 대기열 밖에 남은 선행 대기 시도 기록은 치우지 않는다 — server/worker/scheduler.js:8752-8808
- 사람의 배포 확인 조작은 보류를 실패나 취소로만 닫는다. 성공은 평소의 종료 기록과 배포 증거로만 정해진다 — server/worker/repo-operation-coordinator.js:8244-8250, server/worker/queue-store.js:14679-14709
- 이력 기록 함수는 저장소·Bead·조작 이름·요약만 받고 호출자와 사유 필드가 없다 — server/ws/worker-handlers.js:393-408
- [완료로 내리기]는 성공했을 때만 이력에 남는다. 거절된 클릭은 기록되지 않는다 — server/ws/worker-handlers.js:11234-11248
- Worker 대기열을 바꾸는 REST 주소는 `place`, `place-bundle`, `remove` 셋뿐이다 — server/app.js:276-278
- 대기열 상태를 읽을 때 형식을 정리하는 함수가 하나 있다 — server/worker/queue-store.js:8321
- dotfiles 가드는 Worker 배치 주소(`place`, `place-bundle`, `relocate`)만 직접 호출을 막는다. 주인은 `command_guard.py`이고 지침 색인의 주제는 "배치 주소 검색과 Git 설정 차단"이다 — dotfiles src/shared/hooks/command_guard.py:96-97, 679-681; `python3 scripts/instruction-find.py worker-queue`
- 세션용 배포 실행기는 앞선 영수증이 `deployed`·`failed`·`waiting`이 아니면 실제 배포 상태를 보지 않고 `check previous deployment before another run`으로 끝난다 — dotfiles src/shared/skills/flow/workflow/scripts/run-repo-ops-deploy.py:328-342
- 검사 대기열은 요청마다 실행 횟수 한도를 두고 한도에 닿으면 다시 시작하지 못한다 — dotfiles src/shell/lib/verification_resources/queue.py:78, 278
- 검사 대기열에서 `waiting`, `held`, `writing`이 살아 있는 상태이고 `held`·`writing`은 같은 대상의 다른 요청을 막는다 — dotfiles src/shell/lib/verification_resources/queue.py:25, 289
- 미확인: `verification-resources queue <operation>`의 조작 목록에 강제 해제가 없다 — 하위 명령 등록부(dotfiles src/shell/bin/verification-resources:175-191)만 확인했다.
- 미확인: Worker 실행 환경에서 `command_guard.py`가 도는지 — 이 파일에는 훅 억제 변수 처리가 없지만 실행 여부는 훅 등록 쪽에서 정해진다. 그래서 Worker 제외는 가드가 아니라 명령 자신의 검사에 둔다.

## 사용자 결정 (2026-12-22)

1. 범위는 beads-ui Worker 상태 전체와 dotfiles가 소유한 검사 대기열·배포 영수증까지다.
2. 대상별 강제 조작이 기본이고, 사유를 적어야 쓰는 범용 상태 수정을 비상구로 둔다.
3. 사용자가 정리를 요청한 대화에서는 세션이 추가 확인 없이 호출하고 이력에 남긴다.
4. 기록 불일치로 거절되던 배포·검증·정리 재시도와 보류된 PR 머지까지 강제할 수 있다. 실행 중인 검증·배포는 기본으로 기다리고, 요청하면 끝내고 진행할 수도 있다(설계 승인 질문의 답으로 처음 결정을 넓힘).
5. 화면 버튼과 API 모두 요청을 거절하지 않는다. 대화 창이 떠 있어도 처리한다.
6. 배포 스크립트가 비정상 종료했어도 요청하면 배포 성공으로 확정하고 정리·완료까지 진행한다.
7. 배포만이 아니라 검증을 포함해 beads-ui가 막거나 관리하는 모든 것이 강제 대상이다.
8. 버튼이 없던 강제 조작(통과 확정, 선행 건너뛰기, 보류 풀기, 기록 치우기)도 화면에서 누를 수 있게 한다.

## 설계

### 1. 강제 요청 하나

서버는 강제 요청을 한 가지 모양으로 받는다. REST `POST /api/worker/force`와 WebSocket `worker-force`가 같은 처리기를 부른다.

요청은 다음을 담는다.

- `root_dir`: 저장소.
- `target`: 대상 종류와 식별자. 예: `{kind: "pr_wait", bead_id}`, `{kind: "repo_operation", operation_id}`.
- `action`: 출구 표의 조작 이름.
- `actor`: `{kind: "click"}` 또는 `{kind: "session", session_ref}`.
- `reason`: 사람이 읽는 사유 한 줄. 세션 호출과 범용 수정에서는 필수다.
- `interrupt`(선택): 참이면 길을 막는 실행 중 검증·배포 스크립트를 끝내고 진행한다. 기본은 거짓이다.

응답은 항상 다음을 담는다.

- `outcome`: `applied`(끝까지 처리), `started`(배포·검증·머지처럼 오래 걸리는 일을 시작함), `queued`(실행 중인 다른 작업 뒤에 세움), `failed`(처리 중 실제 실패).
- `steps`: 서버가 한 일의 순서 목록. 각 항목은 단계 이름, 결과, 사유를 갖는다. 예: `clear:conversation_record → ok`, `end:attempt a1 → ok`, `settle:pr_wait → ok`.
- `skipped_checks`: 이 요청이 건너뛴 평소 조건의 이름들.
- `queue`: 처리 뒤 대기열.

`refused`라는 결과는 없다. 요청 자체가 잘못된 경우(모르는 대상 종류, 없는 식별자, 사유 누락)만 `bad_request`로 답한다.

변경 대조는 호출자에 따라 다르다.

- 화면 클릭은 지금의 조작별 변경 대조를 그대로 거친다. 사용자가 고른 대상이 그 사이 취소되거나 다른 것으로 바뀌었으면 지금처럼 새 선택을 요구한다. 이것은 상태 불일치 거절이 아니라 "누른 대상이 더는 그 대상이 아님"을 알리는 것이다.
- 세션 호출은 대상을 식별자로 지정하므로 대조 없이 최신 상태에 적용한다.

### 2. 막는 것을 먼저 치우고 진행한다

강제 처리기는 평소 거절 사유가 되던 조건을 만나면 그것을 먼저 정리하고 원래 요청을 이어간다. 정리한 내용은 `steps`에 남는다.

| 평소 거절 사유 | 강제 처리 |
| --- | --- |
| 같은 Bead의 끝나지 않은 시도(`attempt_running`, `bead_running`) | 살아 있는 에이전트 프로세스면 끝내고 종료를 확인한 뒤 `stopped`로 닫는다. 프로세스가 없는 기록은 바로 닫는다 |
| 프로세스 신원 기록 없음(`identity_unknown`) | 작업 폴더와 세션 창으로 살아 있는 프로세스를 찾아 있으면 끝낸다. 찾지 못하면 기록을 닫고 단계에 "프로세스 확인 못 함"을 남긴다 |
| 열린 대화 기록(`conversation_open`) | 기록을 정산 처리한다. 실제 창은 닫지 않는다 |
| 같은 Bead의 대기 중 저장소 작업(`repo_operation_active`) | 취소한다 |
| 실행 중인 검증·배포 스크립트(같은 Bead든 다른 Bead든), 잡힌 배포 잠금 | 기본은 죽이지 않는다. 요청을 그 뒤에 세우고 `queued`로 답한 뒤 끝나면 바로 실행한다. `interrupt`가 참이면 그 스크립트를 끝내고 종료와 잠금 해제를 확인한 뒤 진행한다 |
| 진행 중 폐기(`discard_in_progress`) | 폐기를 포기 처리한다 |
| 머지 커밋 기록 없음·다름(`merge_sha_missing`, `merge_sha_changed`) | GitHub에서 PR 상태와 머지 커밋을 다시 읽어 기록을 갱신한다 |
| 정리가 멈춘 적 없음(`cleanup_not_stopped`), 조건 대기(`condition_wait`) | 조건을 건너뛴다 |
| 이미 이어진 시도(`already_resumed`), 내릴 수 없는 상태(`not_withdrawable`, `parked`, `recovery_wait`) | 이어진 시도까지 한 묶음으로 닫는다 |

`interrupt`로 끝낸 스크립트의 저장소 작업은 `cancelled`와 사유 `forced_interrupt`로 남고 자동 재시도 대상이 아니다. 끝낸 것이 다른 Bead의 배포라면 그 Bead의 카드는 평소의 취소된 배포 상태가 되고, 단계 목록에 어느 Bead의 무엇을 끝냈는지 적는다. 배포를 중간에 끊으면 공유 서버가 반쯤 반영된 상태로 남을 수 있으므로, 이어지는 요청이 배포가 아니면 응답과 이력에 "배포 중단됨, 서버 상태 확인 필요"를 함께 남긴다.

정리 단계가 실제로 실패하면(프로세스가 종료 신호 뒤에도 남음, GitHub 응답 없음) `failed`로 답하고 실패한 단계와 사유를 준다. 이미 끝낸 단계는 되돌리지 않고 `steps`에 남긴다.

### 3. 출구 표

Worker가 관리하는 대상마다 강제 조작이 있다. 표의 조작 이름은 예시이고, 대상과 의미가 요구 사항이다.

| 대상 | 강제 조작 | 의미 |
| --- | --- | --- |
| 시도 기록(모든 상태) | `end` | 실행 중이면 끝내고 `stopped`로 닫는다. 레인을 놓는다 |
| 시도 기록 | `resume` | 대기·일시정지·재시도 대기·사람 확인 대기·보류에서 지금 이어 실행한다 |
| Bead의 Worker 기록 전체 | `clear` | 대기열 자리, 레인 점유, PR 대기 행, 머지 대기열, 시도 기록, 대화 기록, 정리 실패 기록을 모두 치운다. 대기열 밖에 남은 기록도 포함한다. 작업 폴더와 브랜치는 건드리지 않는다 |
| 대기열·레인 자리 | `remove`, `start` | 자리에서 뺀다. 선행·보류와 무관하게 지금 시작한다 |
| 선행 대기 | `skip` | 선행이 닫히지 않았어도 이어 실행한다 |
| 공급자 보류 | `release` | 프로브 판정을 기다리지 않고 푼다 |
| 리뷰 영수증 보류 | `release` | 영수증 없이 머지 대기로 넘긴다 |
| PR 대기 행 | `merge` | 내부 보류와 머지 전 검증을 넘어 병합한다 |
| PR 대기 행 | `settle` | 완료로 내린다. 배포 없이 정리한다 |
| PR 대기 행 | `remove` | 행만 뺀다 |
| 검증 작업(머지 전·머지 뒤) | `run` | 기록 상태와 무관하게 지금 다시 실행한다 |
| 검증 작업 | `pass`, `fail` | 결과를 통과 또는 실패로 확정하고 다음 단계로 넘긴다 |
| 배포 작업 | `run` | 앞선 결과가 불명이어도 잠금이 잡히면 지금 배포한다 |
| 배포 작업 | `pass`, `fail` | 스크립트 종료 코드와 무관하게 성공 또는 실패로 확정한다 |
| 정리 작업 | `run`, `skip` | 다시 실행하거나 건너뛰고 완료로 넘긴다 |
| 실행 중 저장소 작업 | `cancel` | 끝내고 종료를 확인한다 |
| 폐기 작업 | `abandon`, `finish` | 포기하거나 남은 단계를 마저 한다 |
| 대화 기록 | `settle` | 창과 무관하게 기록을 정산한다 |
| 외부 작업 대기 | `resume`, `end` | 지금 이어 가거나 끝낸다 |
| 임의의 대기열 상태 | `patch` | 비상구. 경로와 새 값을 받아 적용한다 |

몇 가지 조작의 세부 규칙이다.

- `merge`: Worker 내부의 보류(리뷰·공유 스펙·실행 기록·열린 해결 대화의 차례 양보)와 머지 전 검증을 넘는다. GitHub의 거절은 넘지 않고 `failed`와 GitHub의 사유를 돌려준다. 병합 뒤 검증·배포·정리는 평소처럼 돈다.
- `settle`: GitHub에서 PR이 병합됐는지 다시 읽는다. 병합이 확인되면 지금처럼 Bead를 닫는다. 병합이 확인되지 않아도 행은 내리되 Bead는 닫지 않고 단계에 "병합 확인 못 함"을 남긴다.
- `pass`: 검증·배포 기록에 `forced: true`, 호출자, 사유, 건너뛴 확인 이름을 적는다. 배포 `pass`는 저장소 설정에 상태 확인 주소가 있으면 그 응답의 커밋을 읽어 함께 적고, 읽지 못해도 확정은 진행하며 "확인 못 함"으로 적는다. 뒤따르는 정리와 완료는 평소 성공과 같은 경로로 이어진다. 다만 강제로 확정한 결과는 다른 작업의 성공 근거로 쓰지 않는다. 공유 스펙 인수와 다른 Bead의 배포 포함 판정은 지금처럼 실제 성공 기록만 본다.
- `patch`: 대기열 상태의 한 경로를 새 값으로 바꾼다. 서버는 바꾼 상태를 형식 정리 함수에 통과시켜 값이 그대로 남을 때만 쓴다. 정리 과정에서 값이 버려지거나 바뀌면 쓰지 않고 `failed`를 돌려준다. 이전 값과 새 값을 이력에 남겨 같은 조작으로 되돌릴 수 있게 한다. 화면에는 노출하지 않는다.

### 4. 화면 버튼

기존 버튼([완료로 내리기], [배포 재시도], [배포 없이 정리], [머지], ✕ 내리기, [폐기], [지금 재시도] 등)은 같은 강제 처리기를 쓴다. 버튼의 이름과 자리는 바꾸지 않는다.

- 버튼을 누르면 2절대로 막는 것을 치우고 처리한다. 상태 불일치로 인한 "요청 거절" 표시는 없앤다.
- 살아 있는 프로세스를 끝냈거나 실행 중인 작업 뒤에 세운 경우에는 결과 줄에 그 사실을 적는다. 예: "실행 중이던 시도 1개를 끝내고 완료로 내렸습니다".
- `failed`면 실패한 단계와 사유를 카드의 결과 줄에 그대로 보인다.
- 기존 버튼이 `queued`로 끝나면 결과 줄에 "앞선 작업이 끝나면 실행"과 함께 `끝내고 지금 진행`을 둔다. 누르면 같은 요청을 `interrupt`로 다시 보낸다.

기존 버튼이 없는 조작은 **강제 조작 창** 하나로 연다.

- 자리: 실행 타일 헤더, 대기 행, PR 대기 행 foot, 저장소 작업 타임라인 행에 `⋯` 아이콘 버튼 하나씩(`.op-btn op-btn--icon`, 툴팁과 `aria-label`은 `강제 조작`). 각 자리의 조작 묶음 맨 끝에 둔다. 조작 표면 스펙 §3.2 표에 네 행을 더하고, 모니터 탭에도 같은 버튼을 단다.
- 창: 그 대상에 쓸 수 있는 출구 표의 조작을 목록으로 보인다. 목록은 서버가 대상별로 만들어 카드 재료와 함께 내려준다. 화면은 다시 판정하지 않는다. 조작을 고르면 한 줄 설명(무엇을 건너뛰는지)과 선택 사유 입력, 실행 중인 검증·배포가 있을 때만 보이는 `실행 중인 작업을 끝내고 진행` 선택이 나온다. 확인을 누르면 강제 요청을 보낸다.
- `patch`는 창에 넣지 않는다. 세션에 요청해 API로 쓴다.
- 창의 결과는 버튼과 같은 결과 줄에 보인다.

### 5. 이력

성공과 실패를 모두 남긴다. 이력 항목은 조작 이름, 대상, 호출자(`click` 또는 세션 참조), 사유, `steps`, `skipped_checks`, 결과를 갖는다. Bead에 속한 대상은 그 Bead의 타임라인에, 저장소 단위 대상은 저장소 이력에 남긴다. 이력 쓰기가 실패해도 조작 결과는 바뀌지 않고 응답에 `history: "failed"`를 싣는다.

### 6. 누가 부르는가

- 화면: 지금 버튼과 같은 권한이다.
- 세션: dotfiles의 `worker-force.py` 한 명령으로 부른다. 명령은 사유를 필수로 받고 세션 참조를 스스로 채운다. 사용자가 그 대화에서 정리나 강제를 요청했을 때 쓰고 추가 확인을 묻지 않는다. 대화형 세션에서는 가드가 강제 주소의 직접 호출을 배치 주소와 같은 방식으로 막아 사유와 세션 참조가 빠진 호출이 생기지 않게 한다.
- 무인 Worker 시도: `worker-force.py`는 Worker 실행 환경(`BDUI_ATTEMPT_ID`)에서 실행을 거부한다. 이것은 상태에 따른 거절이 아니라 호출 권한의 경계다.

해결 대화와 스펙 작성 대화도 세션이다. 사용자가 그 창에서 강제를 요청하면 같은 명령을 쓴다. 대화가 개설 때 받은 실행 권한(실패 한 건)은 바뀌지 않고, 강제는 사용자의 그 요청에서 나온다.

`worker-force.py`의 절차 설명은 workflow `references/execution-worker-lane.md`에 한 절로 두고, 가드 설명은 `docs/agents/hooks.md`의 배치 주소 항목에 더한다.

### 7. dotfiles 소유 상태

같은 명령이 dotfiles가 가진 두 상태도 강제한다.

- 검사 대기열 요청: `release`는 보유·쓰기 중이거나 결과 불명인 요청 하나를 끝내 같은 대상의 다른 요청이 진행하게 한다. `reopen`은 횟수를 다 쓴 요청에 실행을 한 번 더 연다. 사유와 호출 세션을 요청 기록에 남긴다. `reopen`은 사용자가 그 대화에서 새 실행을 명시적으로 요청한 경우이고, 자동 복구가 횟수를 되살리는 것이 아니다.
- 세션 배포 영수증: `started`에 머문 영수증을 끝낸다. 저장소의 상태 확인 주소가 대상 커밋으로 답하면 `deployed`로, 아니면 호출자가 준 결과(`deployed` 또는 `failed`)로 적고 `forced` 표시와 사유를 남긴다. 그 뒤의 재실행은 평소 규칙을 따른다.

검사 대기열 계약 문서와 workflow 상태 계약에 이 조작들을 적는다.

### 8. 실패와 중단

- 서버가 강제 처리 도중 재시작되면 끝낸 단계는 저장된 그대로 남고, 같은 요청을 다시 보내면 남은 단계부터 이어진다. 각 단계는 이미 된 일을 다시 해도 결과가 같다.
- `queued`로 세운 요청은 저장되어 재시작 뒤에도 앞 작업이 끝나면 실행된다. 기다리는 동안 같은 대상에 새 강제 요청이 오면 새 요청이 앞의 것을 대신한다.
- 같은 대상에 강제 요청이 겹치면 먼저 온 것이 끝난 뒤 다음 것이 최신 상태에서 처리된다.
- 자동 처리(스케줄러의 재시도·정리 루프)는 `forced` 표시가 있는 결과를 되돌리지 않는다.

## Action boundary

이 설계는 기존 경로에 새 제한을 더하지 않는다. 유지하는 제한은 넷이다.

- 실행 중인 검증·배포 스크립트와 저장소 배포 잠금은 기본으로 기다린다. 근거는 두 배포가 겹치면 공유 서버가 깨지는 기술적 요구다. 강제 요청은 거절되지 않고 뒤에 서며, `interrupt`를 고르면 앞의 것을 끝낸 뒤 잠금을 잡아 진행한다. 두 스크립트가 동시에 도는 일은 어느 경우에도 없다.
- GitHub의 병합 거절. 근거는 저장소 보호 규칙과 권한이 beads-ui 밖의 것이라는 점이다.
- 화면 클릭의 대상 변경 대조. 근거는 늦게 도착한 옛 클릭이 사용자의 취소를 되돌리지 못하게 하는 기존 결정(UI-xa8m-2)이다.
- 무인 Worker 시도의 강제 호출 금지. 근거는 사용자 결정 3(사람이 요청한 대화)이다. 화면과 세션 경로는 그대로 열려 있다.

자동 판정의 조건은 바뀌지 않는다. 스케줄러가 스스로 하는 머지·배포·정리는 지금과 같은 조건에서만 일어난다.

## Test scope

beads-ui (`force-api`):

- 출구 표 완전성: 시도 상태·원인 어휘, 저장소 작업 종류·상태·보류, PR 대기·머지 대기열·폐기·대화 기록의 모든 값을 순회해 각각 강제 조작이 `applied`·`started`·`queued` 중 하나로 끝나는지 본다. 새 상태 값이 표에 없으면 실패한다. 구현 전에는 처리기가 없어 실패한다.
- 2절 표의 사유마다 한 건: 그 사유로 거절되던 상태를 만들고 강제 요청이 `steps`에 정리 단계를 남기며 처리하는지 본다. `hermes-ops-x7e`(이어진 옛 일시정지 시도)와 `hermes-ops-pm1`(다른 작업공간의 대화 기록) 모양을 포함한다. 구현 전에는 거절 사유가 돌아와 실패한다.
- 대기열 밖 잔재: 닫힌 Bead의 선행 대기 시도 기록만 남은 상태에서 `clear`가 기록을 모두 치운다(`UI-1nay` 모양).
- 배포 `pass`: 스크립트가 124로 끝난 보류 배포를 성공으로 확정하면 정리가 이어지고 기록에 `forced`와 건너뛴 확인이 남는다(`UI-6kvo` 모양). 그 기록이 다른 Bead의 배포 포함 근거로 쓰이지 않는다. 검증 `pass`도 같다.
- 검증·배포 스크립트가 실행 중일 때 강제 요청은 `queued`로 답하고 앞 작업 종료 뒤 실행된다. 실행 중 스크립트는 끝나지 않는다. 재시작 뒤에도 세운 요청이 남는다.
- `interrupt`: 다른 Bead의 배포가 실행 중일 때 `interrupt` 요청은 그 스크립트의 종료와 잠금 해제를 확인한 뒤 진행하고, 끝낸 작업은 `cancelled`·`forced_interrupt`로 남으며 자동 재시도되지 않는다. 두 스크립트가 겹쳐 돌지 않는다.
- `merge`: 내부 보류가 있는 행을 병합하고, GitHub가 충돌로 거절하면 `failed`와 그 사유를 돌려준다.
- `settle`: 병합이 확인되지 않는 행은 내려가되 Bead는 열린 채 남는다.
- 정리 단계 실패: 종료 신호 뒤에도 프로세스가 남으면 `failed`와 단계·사유를 돌려주고 끝낸 단계는 남는다.
- 이력: 성공과 실패 요청이 각각 호출자·사유·단계와 함께 기록된다.
- `patch`: 형식 정리를 그대로 통과하는 변경은 적용되고 이전 값이 이력에 남는다. 값이 버려지는 변경은 쓰지 않는다.
- 화면: 기존 버튼이 강제 처리기를 쓰고 상태 불일치의 "요청 거절" 표시가 사라졌는지, `failed`의 사유가 결과 줄에 보이는지 본다. `app/data/action-feedback.test.js`의 거절 구분 검사는 새 결과 어휘로 바꾼다.
- 강제 조작 창: 네 자리의 `⋯` 버튼이 두 탭에서 같은 재료로 그려지고, 창의 조작 목록이 서버가 준 목록과 같으며, 실행 중 작업이 없으면 끝내기 선택이 보이지 않는다. 카드 동일성 검사와 폭 넘침 탐침을 통과한다.
- 보존 검사: 화면 클릭의 대상 변경 대조(취소된 대상에 대한 늦은 클릭이 적용되지 않음)와 스케줄러의 자동 머지·배포·정리 조건 검사는 그대로 통과한다.

dotfiles (`force-cli`):

- `worker-force.py`가 사유 없이는 실행되지 않고, `BDUI_ATTEMPT_ID`가 있으면 실행되지 않으며, 세션 참조를 요청에 싣는다(`tests/test_worker_force.py`, 새 파일이라 구현 전에는 실패한다).
- 가드가 강제 주소의 직접 호출을 막고 `worker-force.py` 호출은 통과시킨다. 배치 주소 차단 검사는 보존 검사다.
- 검사 대기열: `writing`에 머문 요청을 `release`하면 같은 대상의 다른 요청이 진행한다. 횟수를 다 쓴 요청을 `reopen`하면 한 번 더 실행된다(`tests/verification_resources_test.py`).
- 배포 영수증: `started` 영수증을 강제로 끝낸 뒤 실행기가 재호출을 받는다(`tests/test_run_repo_ops_deploy.py`).
- 계약 문서 검사기가 새 조작을 읽는다.

## 착지 뒤 확인

1. beads-ui `[deploy]`가 서버를 재시작한다. 확인: 상태 확인 주소가 머지 커밋으로 답하고 `POST /api/worker/force`가 모르는 대상 종류에 `bad_request`로 답한다.
2. dotfiles 배포 스크립트가 `force-cli`를 설치한다. 확인: `worker-force.py --help`가 응답한다.
3. 세션이 남아 있는 실제 잔재 하나(`UI-1nay`의 시도 기록 7개)를 `clear`로 치우고 이력 항목을 확인한다.

중단되면 끝난 단계 다음부터 이어 간다. 1과 2는 각 저장소의 배포 기록으로 끝났는지 판단한다.

## 경계·후속

- 관찰: dotfiles-ai86w가 같은 파일(`run-repo-ops-deploy.py`, 검사 대기열)의 자동 규칙을 바꾸는 설계를 다른 세션에서 쓰고 있다 — 그쪽은 자동으로 보류·실패에 들어가는 조건을, 이 설계는 사람이 명시적으로 빼내는 명령을 다룬다. 착지 순서 의존은 없고, 뒤에 착지하는 쪽이 겹치는 줄을 맞춘다.

## 결정 (ADR 후보)

- 전제: ADR UI-qjiq — 계약 키는 dotfiles가 정의하고 beads-ui는 소비한다. 검사 대기열과 영수증의 강제 조작은 dotfiles 작업이 정의한다.
- 전제: ADR UI-xa8m-2 — 화면 클릭은 조작별 변경 대조와 취소 보호를 그대로 거친다. 세션 호출은 대상을 식별자로 지정한다.
- 전제: ADR UI-wi8a — 자동 경로의 성공은 종료 기록과 작업 대상으로만 정한다. 강제 확정은 `forced` 표시가 붙은 별개의 결과이고 다른 작업의 성공 근거가 되지 않는다.
- 전제: ADR UI-jwac — 실행 전 보류된 배포의 생략은 성공 증거가 아니다. 강제 확정도 같은 원칙을 따른다.
- 전제: ADR UI-nla4 — 대기·일시정지 중 창을 유지한다. 강제 정리는 대화 기록만 정산하고 창을 닫지 않는다.
- 전제: ADR UI-45ce — 해결 대화의 개설별 실행 권한은 그대로다. 강제는 그 창에서 사용자가 한 요청에서 나온다.
- 전제: ADR UI-qihr — 닫힌 세션을 Worker에 넘기는 조작은 다루지 않는다.
- 전제: ADR UI-45ce-2 — 새 버튼은 스펙의 슬롯을 먼저 정한다. 강제 조작 버튼 네 자리를 조작 표면 스펙 §3.2 표에 더한다.
- 전제: ADR dotfiles/dotfiles-tc0pc — 반영 차례와 반영 소유자는 그대로다. 강제 해제는 멈춘 요청 하나를 끝낼 뿐 차례를 다른 소유자에게 넘기지 않는다.
- 전제: ADR dotfiles/dotfiles-2phhc-14 — 강제 명령은 승인·선택 키가 아니어서 쓰기 가드의 답 결속 대상이 아니다.
- 사람이 요청한 강제 조작은 Worker의 내부 보류·머지 전 검증·기록 대조를 넘어 처리하고, 거절하는 대신 막는 조건을 먼저 정리한다. 호출자는 화면 클릭과 사용자가 요청한 대화의 세션이다. 이것은 "사람이 카드에서 누른 [머지]만 보류를 넘는다"(UI-ttvg)와 "진행 중인 시도·저장소 작업·폐기·대화 창이 있으면 [완료로 내리기]를 거절한다"(UI-sdcc)를 뒤집는다. 두 기록의 나머지 조항은 새 기록이 그대로 승계한다: UI-ttvg의 일반 병합 경로 전체(공유 스펙 대조, 단일 순차 대기열, 최신 PR·기준·커밋 일치와 `[verify]` 확인, GitHub checks를 읽지 않음, `auto_advance`와 `auto_merge`의 독립, 충돌 해소 양보 시각과 횟수 상한), GitHub 거절을 넘지 않고 강제 푸시·관리자 권한을 쓰지 않음, 자동·일괄 요청은 권한을 얻지 못함, 그리고 UI-sdcc의 "완료로 내리기는 검증·배포 성공 증거를 만들지 않고 작업 폴더와 브랜치를 건드리지 않는다". 되돌리려면 강제 처리기, 모든 버튼의 처리 경로, 결과 어휘를 읽는 화면, dotfiles 명령과 가드를 함께 바꿔야 한다. 세션이 머지 보류를 넘고 서버가 실행 중인 시도를 끝내며 처리하는 것은 맥락 없이는 의외다. 대안은 지금처럼 조작마다 조건을 두고 거절하는 것이었고, 하루에 다섯 번 상태 파일을 직접 고칠 상황이 생겨 버렸다. 근거가 여러 조작과 두 저장소에 걸쳐 한 곳의 주석에 담을 수 없다. 규칙의 주인은 `server/worker/force/`다. `summary`: "사람의 클릭이나 사용자가 요청한 대화의 세션이 보낸 강제 조작은 내부 보류·머지 전 검증·기록 대조를 넘어 처리하고 거절 대신 막는 조건을 먼저 정리하며, 자동·일괄 경로와 GitHub의 거절, 일반 병합 절차는 그대로 둔다" → ADR, supersede UI-ttvg·UI-sdcc
- 검증·배포의 결과를 사람이 강제로 확정하거나 건너뛸 수 있고 결과 불명 상태에서도 그렇다. 확정된 성공은 `forced` 표시와 사유를 달고 그 작업의 정리·완료로 이어지되 다른 작업의 성공 근거는 되지 않는다. 앞선 실행의 종료가 불명이어도 잠금이 잡히면 새 실행을 받고, 사람이 고르면 실행 중인 검증·배포를 끝내고 진행한다. 이것은 "중단·시간 초과·결과 불명은 생략하지 않는다"(UI-ttvg-2)와 "앞선 실행의 종료 여부가 불명확하면 기다린다"(UI-95mm)를 뒤집는다. 나머지 조항은 승계한다: 확정 실패·사용자 취소 한 건의 생략과 머지 전 생략 없음, 생략한 실행은 다른 작업의 성공 근거가 아님(UI-ttvg-2), 새 배포의 성공과 대상을 확인한 뒤에만 포함 근거를 연결하고 원래 종료 결과를 보존함, 자동 후속 실행의 보류 조건 유지(UI-95mm). 되돌리려면 저장소 작업 기록 형식, 정리 진입 조건, 해결 대화의 안내, dotfiles 영수증 조작을 함께 바꿔야 한다. 스크립트가 실패했는데 정리·완료가 이어지는 것은 맥락 없이는 의외다. 대안은 불명이면 사람도 넘지 못하게 두는 기존 방식이었고, 서버가 실제로 떠 있어도 보류가 풀리지 않았다. 근거가 두 기록과 저장소 작업 조정기에 흩어져 한 곳의 주석으로 대신할 수 없다. `summary`: "사람이 강제로 확정하거나 건너뛴 검증·배포는 결과 불명이어도 forced 표시와 사유를 남기고 그 작업의 정리·완료로 이어지며, 다른 작업의 성공 근거는 되지 않고 자동 후속 실행의 보류 조건은 유지한다" → ADR, supersede UI-ttvg-2·UI-95mm
- 세션의 강제 호출은 `worker-force.py` 한 명령으로 하고 Worker 실행 환경에서는 실행하지 않으며, 같은 명령이 검사 대기열 요청과 세션 배포 영수증을 사유와 함께 강제로 끝내거나 다시 연다. 소비자가 모두 dotfiles에 있어 dotfiles의 기록으로 둔다. 되돌리려면 명령, 가드 패턴, 검사 대기열 계약, 배포 실행기, 작업 규칙을 함께 바꿔야 한다. 결과 불명 뒤의 종료와 횟수 재개방을 허용하는 것은 맥락 없이는 의외다. 대안은 불명이면 멈추고 사람이 상태 파일을 고치는 것이었다. 근거가 가드·계약·실행기에 걸친다. `summary`: "세션은 사용자가 요청한 대화에서 worker-force.py 하나로 Worker 강제 조작과 검사 대기열·배포 영수증의 강제 종료·재개방을 하고, Worker 실행 환경에서는 이 명령을 쓰지 못한다" → ADR
- 세션 호출은 변경 대조 없이 최신 상태에 적용한다. 강제 처리기 한 곳의 선택이고 이유를 그 코드 주석에 적을 수 있어 네 번째 조건(다른 주인 없음)을 채우지 않는다 → ADR 아님
- 출구 표의 조작 이름과 응답 필드 이름. 키와 값의 이름이라 기본 제외에 해당한다 → ADR 아님
- 강제 조작 창의 자리와 결과 줄 문구. 화면 배치와 문구라 기본 제외에 해당한다 → ADR 아님
- 실행 중인 검증·배포를 기본으로 기다리고 `interrupt`를 고를 때만 끝내는 것. 강제 처리기 한 곳의 기본값이고 이유를 그 코드 주석에 적을 수 있어 네 번째 조건을 채우지 않는다 → ADR 아님
