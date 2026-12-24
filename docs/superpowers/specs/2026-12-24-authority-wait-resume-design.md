---
scope:
  - server/worker/worker-session.js
  - server/worker/worker-continuity.test.js
  - server/worker/work-recovery-policy.js
  - server/worker/work-recovery-policy.test.js
  - server/worker/scheduler.js
  - server/worker/scheduler.test.js
  - server/worker/wait-judgment.js
  - server/worker/wait-judgment.test.js
  - server/worker/queue-store.js
  - server/worker/queue-store.test.js
  - server/worker/direction-inquiry.js
  - server/worker/direction-inquiry.test.js
  - server/worker/queue-actions.js
  - server/ws/worker-handlers.js
  - server/ws/worker-handlers.queue-hold.test.js
  - server/ws/queue-summary.js
  - app/views/worker/
  - app/views/monitor/
  - app/utils/
  - app/protocol.md
  - docs/superpowers/specs/2026-09-02-worker-operation-surface-unify-design.md
  - docs/adr/
---

# 권한 대기로 멈춘 Worker 작업을 사람이 다시 잇고, 고치는 이슈가 닫히면 한 번 자동으로 잇는다 (UI-npf7)

<!-- shared-spec-v1
{"original":"wait-resume","plan":null,"tasks":[
{"name":"wait-resume","title":"권한 대기로 멈춘 Worker 작업을 원인이 풀린 뒤 다시 이을 수 있게 한다","workspace":"beads-ui","prefix":"UI","repo":"git@github.com:nakkulla/beads-ui.git","base":"main","scope":["server/worker/worker-session.js","server/worker/worker-continuity.test.js","server/worker/work-recovery-policy.js","server/worker/work-recovery-policy.test.js","server/worker/scheduler.js","server/worker/scheduler.test.js","server/worker/wait-judgment.js","server/worker/wait-judgment.test.js","server/worker/queue-store.js","server/worker/queue-store.test.js","server/worker/direction-inquiry.js","server/worker/direction-inquiry.test.js","server/worker/queue-actions.js","server/ws/worker-handlers.js","server/ws/worker-handlers.queue-hold.test.js","server/ws/queue-summary.js","app/views/worker/","app/views/monitor/","app/utils/","app/protocol.md","docs/superpowers/specs/2026-09-02-worker-operation-surface-unify-design.md","docs/adr/"],"needs":["resume-grant"],"done":"사람이 이을 수 있는 대기는 창이 열려 있든 닫혀 있든 두 탭의 버튼으로 원래 시도와 승인 범위 안에서 한 번 이어지고, 권한 대기에 적은 글은 그 멈춤의 허락으로 전달되며, 멈춘 뒤 연결한 선행이 모두 닫히면 창이 열린 작업이 한 번 자동으로 이어진다","verify":"Test scope의 beads-ui 검사와 repo-ops/script/verify","adr":[1],"split":"beads-ui 서버와 화면이며 beads-ui 배포와 재시작으로 반영하고 되돌린다"},
{"name":"resume-grant","title":"Worker 재개 창에 적은 글을 그 멈춤의 허락으로 읽는 규칙을 둔다","workspace":"dotfiles","prefix":"dotfiles","repo":"git@github.com:nakkulla/dotfiles.git","base":"main","scope":["docs/contracts/session-hub-v1.md","src/shared/skills/flow/workflow/references/execution-resume.md","src/shared/skills/flow/workflow/references/execution-recovery.md"],"needs":[],"done":"이어받은 Worker 세션이 제어 기록이나 첫 지시문의 허락 글을 이번 멈춤에 한해 사용자 허락으로 읽고, 멈춘 작업을 고치는 이슈를 만들거나 고른 세션이 그 이슈를 선행으로 연결한다","verify":"Test scope의 dotfiles 검사와 scripts/run-tests.sh --tier required","adr":[],"split":"Git 목적지와 배포가 다르며 dotfiles가 소유한 세션 허브 계약과 작업 지침이다"}]}
-->

## 목표

권한 대기(`대기 · recovery:authority`)로 멈춘 Worker 작업에 다시 이을 길을 준다. 권한 대기는 Worker가 "승인받은 범위 밖의 허락이 필요하다"고 판단해 멈춘 상태다. UI-f4a5는 전체 검사의 다음 회차를 열 수 없어 이렇게 멈췄고, 그 원인은 dotfiles-vpkz8이 고쳤다. 그런데도 재개, 세션에서 이어가기, 창에 직접 보내는 메시지가 모두 막혀 직렬 레인 s2의 뒤 작업 셋(UI-laef, UI-3jjw, UI-ua50)까지 기다린다.

사용자가 2026-12-24에 정한 것:

1. 사람이 재개할 때 적은 글을 새 허락으로 인정한다. 고르지 않은 안은 대화에서만 허락하는 방식과 재확인만 하는 방식이다.
2. 자동 재개는 고치는 이슈가 닫힐 때 한다. 고르지 않은 안은 세션이 남긴 확인 명령을 서버가 돌리는 방식과 자동 재개를 두지 않는 방식이다.

원래 시도, 승인 범위, 검사 요청과 실행 횟수, 기한은 그대로 잇는다. 같은 판정에 함께 막힌 자격 증명·진전 없음·분류 안 됨 대기의 사람 재개도 고친다. 권한 대기만 고치면 같은 코드에 예외를 하나 더 만들어야 한다.

비목표:
- 막힌 상태를 관리용 조작으로 강제하는 일은 UI-lwxx가 맡는다. 경계는 8절에 적는다.
- 사용량 한도로 멈춘 대기, PR·배포 대기, 답을 기다리는 질문과 보류의 재개 규칙은 바꾸지 않는다.
- 확인 명령의 결과를 근거로 재개하는 기존 판독기는 그대로 둔다. 그 근거를 만드는 쪽을 새로 두지 않는다.
- 일하던 중(`work`)에 창이 사라진 시도와 대화 중(`conversation`)에 창이 사라진 시도의 처리는 바꾸지 않는다.
- 권한 대기를 Discord로 새로 알리지 않는다.

## 검증된 전제

기준은 beads-ui `e1744a815398a8ea0ee2fae2ad06a616af5e9f9a`, dotfiles `35acc834cc2795c29235b5d7784e1d20789a834a`다.

- 창을 유지하는 시도는 `hub_phase`가 `closed`가 아니면 `paused` 단계에서만 재개를 받고 나머지는 `not_resumable`로 거절한다 — server/worker/scheduler.js:35194-35205
- 일시정지한 시도도 대기 사유(`wait`)가 남아 있으면 재개 예약을 만들지 않는다 — server/worker/worker-session.js:304-311
- 재개 예약이 있어도 기술 대기는 `recoveryReady`가 참이 아니면 예약을 지운다. 사람이 눌렀는지는 보지 않는다 — server/worker/worker-session.js:964-976
- `authority`는 원인표에 없어 `unknown_outcome`이 되고, 해소 근거의 판독은 판정이 `wait`나 `repair`일 때만 받는다 — server/worker/work-recovery-policy.js:673-686, server/worker/work-recovery-policy.js:855-857
- 핀으로 받은 계약에는 `authority_required`가 `reason: authority`, `scope: outside_approved_scope`로 있다. dotfiles의 판정 도우미는 이 원인에 `approval`을 돌려준다 — generated/contracts/work-recovery-policy.json:440-444, dotfiles/src/shared/skills/flow/workflow/scripts/worker-decision.py:29
- 해소 근거(`recovery`와 `.probe-*`)를 쓰는 운영 코드는 두 저장소에 없고 시험만 만든다 — `git grep -nE "WORKER_DECISION|probe-" origin/main -- src docs/contracts`(dotfiles), `grep -rnE "savePrivate\(|\.probe-" server scripts`(beads-ui), server/worker/scheduler.test.js:4117
- 창을 유지하는 대기의 관찰은 사유가 `prerequisite`일 때만 이슈의 선행을 다시 읽는다. 선행이 모두 닫히면 `prerequisite:<턴>` 인계로 한 번 잇는다 — server/worker/scheduler.js:19731-19770
- 선행은 `blocks` 관계만 세고 다른 저장소의 선행 상태도 읽는다. 선행이 하나도 없으면 `null`, 모두 닫혔으면 빈 목록이다 — server/worker/scheduler.js:12849-12907
- 직렬 레인은 `prerequisite` 대기에서만 비고, 다른 대기에서는 계속 차지된다 — server/worker/queue-store.js:3400-3403
- 재개 직전에는 작업 폴더, 담당, 이슈 상태, 남은 선행, 착수 자격을 다시 확인하고 점유를 갱신한다 — server/worker/scheduler.js:2328-2378
- 사라진 창의 종료 기록(`gone.json`)은 마지막 턴의 답이나 정지 요청 같은 신호가 있어야 쓴다. 없으면 `recovery_wait`와 `pane_gone`만 남기고 정산하지 않는다 — server/worker/scheduler.js:20492-20526, server/worker/scheduler.js:20900-20922
- UI-f4a5의 대화 기록을 턴 판독기(`readClaudeTurn`)에 넣으면 유휴 중 자동 압축(2026-12-23 20:52) 앞까지는 `대기 · recovery:authority`가 답으로 나오고, 압축까지 넣으면 답이 없다. 압축 요약을 만나면 답을 지우기 때문이다 — server/worker/claude-hub-turn.js:323-330, 압축 앞에서 자른 사본과 원본에 `readClaudeTurn`을 읽기 전용으로 각각 실행해 대조
- 종료 기록이 없으면 창을 유지하는 시도의 닫기는 `hub_window_retained`로 끝난다 — server/worker/scheduler.js:23827-23845
- 창이 닫힌 복구 대기는 시도 재개 함수가 받지만, 화면 요청 처리기가 `provider` 밖의 사유를 `recovery_requires_inquiry`로 먼저 거절한다 — server/worker/scheduler.js:34404-34420, server/ws/worker-handlers.js:9527-9531
- 이어받은 시도는 Worker의 판정 기록을 물려받아 원래 시도 번호를 실행 환경에 넘긴다. 검사 진입점은 검사 요청의 시도 번호가 이 원래 번호와 같으면 같은 요청의 다음 회차를 받는다. 판정 기록의 요청 번호와 검사 접수(예: 608)는 서로 다른 값이다 — server/worker/scheduler.js:31872-31875, server/worker/work-recovery-policy.js:415-426, server/worker/verification-command.js:1240-1246
- 창이 닫힌 시도의 일반 재개는 원래 대화 기록을 찾지 못하면 새 대화로 바꿔 시작한다 — server/worker/scheduler.js:38203-38222
- 문의 대화와 재개가 같은 세션을 함께 잡지 않게 하는 예약은 사람이 멈춘 시도와 도구 수리에만 걸린다 — server/worker/scheduler.js:35316-35340
- 시도에는 시작할 때의 선행 목록이 `hub_initial_wait.blockers`로 남는다 — server/worker/scheduler.js:20951-20957
- 재개 창은 열 때 본 멈춤을 기억하지 않는다. 보낼 때의 최신 판본을 붙이고, 조작별 변경 대조에도 대기의 턴이 없다 — app/views/worker/index.js:1224-1237, server/worker/queue-actions.js:127-146
- 창이 닫힌 시도의 재개 지시문은 사용자가 적은 지침을 기본 절차보다 우선하라고 하지만, 열린 창에는 "원래 승인 범위 안에서"로 전달한다 — server/worker/scheduler.js:35030-35032, server/worker/worker-session.js:315-318
- 카드에는 `authority` 문구가 없어 "조작 결과 확인 필요"로 나온다 — app/views/worker/running-grid.js:1956
- dotfiles 계약은 "`[worker]`로 넣은 지시 자체는 사용자 승인 근거가 아니다"라고 하고, 이어받는 세션에는 원래 승인 범위 안의 남은 단계만 하라고 한다 — dotfiles/docs/contracts/session-hub-v1.md:423, dotfiles/src/shared/skills/flow/workflow/references/execution-resume.md:26
- 이어받기 지침의 주인은 `execution-resume.md`의 `Attempt continuation`이다 — `python3 scripts/instruction-find.py "attempt continuation"`(dotfiles)
- 공개 도구도 사람이 재개해도 원래 정의·입력·시도 기록을 잇는다. AWS Step Functions는 실패한 단계부터 같은 입력으로 잇고 성공한 단계를 다시 돌리지 않으며, Temporal은 멈춤을 풀어도 시도 횟수를 유지한다 — https://docs.aws.amazon.com/step-functions/latest/dg/redrive-executions.html, https://docs.temporal.io/activity-operations/unpause
- 미확인: 사람이 창을 닫을 때 실행기가 종료 기록을 남기지 못한 이유 — UI-f4a5에는 기록이 없다는 사실만 확인했다. 설계는 기록이 없는 경우를 받으므로 이유에 기대지 않는다.

## 설계

### 1. 사람이 이을 수 있는 대기

결정: 사람이 이을 수 있는 대기는 권한(`authority`), 자격 증명(`credential`), 진전 없음(`no_progress`), 분류 안 됨(`unclassified`)이다. 이미 읽을 수 있는 옛 사유 `verification`과 `reconcile`, 창을 연 채 `실패 ·`나 `환경 ·` 결과 줄로 멈춘 대기도 넣는다.

다음은 넣지 않고 지금 규칙을 따른다.
- 선행이 남은 대기, 제공자 한도 대기, PR 대기, 배포 대기
- 예약된 질문이 있는 대기(`action=ask`), 사용자 결정 대기(`awaiting_user`), 보류

서버가 한 곳에서 이 자격을 대기 사유로 판정해 요약에 싣고, 화면과 요청 처리기는 그 결과를 읽는다. 세션이 멈춘 이유가 도구 문제인지 정말 새 허락이 필요한지는 서버가 가리지 않는다. 이어받은 세션이 막힌 지점을 다시 확인해 판단한다.

`authority`는 계약의 `authority_required`로 분류한다. 이 분류가 바뀌어도 Worker가 스스로 대화 창을 열거나 사람을 멘션하지 않는 지금 동작은 유지한다.

### 2. 사람의 재개

사람이 재개를 누르면 대기를 풀고 원래 시도를 잇는다. 창의 상태에 따라 길은 셋이고 자격은 같다.

| 상태 | 처리 |
| --- | --- |
| 창이 열린 대기 | 같은 창에 재개 지시를 한 번 보낸다. 시도 번호와 세션이 그대로다 |
| 일시정지했고 대기 사유가 남은 시도 | 일시정지를 풀면서 위와 같이 잇는다. 대기 사유가 1절 밖이면 지금처럼 대기로 돌아간다 |
| 창이 닫힌 대기 | 기존 시도 재개로 같은 세션을 새 창에서 잇는다. 원래 시도 번호를 물려받아 진행하던 검사 요청도 그대로 잇는다 |

- 해소 근거(`recoveryReady`)만 건너뛴다. 담당, 작업 폴더, 이슈 상태, 남은 선행, 착수 자격, 실행 자리, 직렬 레인의 확인은 자동 재개와 똑같이 거친다. `auto_advance`가 꺼져 있어도 사람의 재개는 된다.
- 실행 자리나 레인이 없으면 거절이 아니라 예약이다. 응답과 카드는 "자리가 나면 이어짐"을 보인다. 예약 중에 일시정지·내리기·폐기를 하면 예약과 허락 글을 함께 버린다.
- 같은 멈춤을 두 화면에서 누르거나 연달아 눌러도 한 번만 전달한다. 응답이 끊기면 같은 요청의 결과부터 확인한다. 허브가 입력을 거절해 정해진 횟수 안에서 다시 보낼 때도 사람이 누른 재개라는 자격과 허락 글을 유지한다.
- 이어받은 세션이 같은 이유로 다시 멈추면 새 멈춤이다. 사람은 다시 누를 수 있고, 서버가 스스로 반복하지는 않는다.
- 글이 없으면 재개 지시는 지금과 같다. 원래 승인 범위와 검사 횟수를 유지하고, 기존 요청의 결과와 막힌 지점을 먼저 확인한 뒤 남은 단계를 잇는다.
- 창이 닫힌 대기는 원래 대화로만 잇는다. 세션 번호나 대화 기록을 확인하지 못하면 새 대화로 바꾸지 않고, 새 시도를 만들지 않은 채 대기를 유지하며 사유를 보인다.
- 창이 닫힌 대기에서 `[세션에서 이어가기]`와 `[워커로 이어가기]`는 같은 예약을 쓴다. 먼저 예약한 쪽만 창을 열고, 예약한 뒤 최신 시도인지와 이미 이어받았는지를 다시 확인한다. 진 쪽은 "대화가 열려 있음"이나 "이미 이어짐"으로 답한다. 살아 있는 문의 대화가 있으면 Worker 재개를 받지 않는다.
- 거절할 때는 사유를 문장으로 보인다. 예: 담당이 바뀜, 선행이 남음, 원래 창의 종료를 확인하는 중.

### 3. 재개할 때 적은 글

결정: 권한 대기에서 사람이 재개 창에 적은 글은 그 멈춤 한 번에 대한 사용자의 허락이다. 다른 대기에서 적은 글은 지금처럼 승인 범위 안의 지시다.

- 허락 글은 기존 지시(`instructions`)와 다른 요청 필드 `grant`로 보낸다. 두 탭의 재개 창만 이 필드를 채운다. 세션이나 도구가 `instructions`로 보낸 글은 지금처럼 지시일 뿐 허락이 되지 않는다. 권한 대기가 아닌 시도에 온 `grant`는 재개하지 않고 사유를 돌려준다.
- 재개 창은 열 때 본 멈춤의 식별자를 고정하고, 판본 충돌로 다시 보낼 때도 그대로 보낸다. 서버는 예약할 때와 허브나 새 시도로 전달하기 직전에 현재 멈춤과 대조한다. 그사이 작업이 이어졌다가 다시 멈췄으면 적은 글을 새 멈춤에 붙이지 않고, 새로 선택해 달라고 답한다. 글 없는 재개도 같은 대조를 거친다.
- 서버에는 호출자 인증이 없으므로 이 구분은 보안 경계가 아니다. 세션이 스스로 허락을 만들게 되는 실수를 막고 출처를 남기는 장치다. 출처는 `source=ui`로 기록한다.
- 서버는 글을 원문 그대로, 출처·고유 식별자·멈춤 식별자·시각과 함께 비공개 제어 기록의 `grant`에 저장한다. 창이 닫힌 시도를 이을 때는 같은 내용을 새 시도의 제어 기록과 첫 지시문에 넣는다.
- 멈춤 식별자는 시도와 그 멈춤을 가리킨다. 이어받은 세션이 다시 멈추면 지난 `grant`는 효력을 잃고, 다음 재개의 글만 새 허락이 된다. 자동 재개에는 `grant`가 없다.
- 재개 지시문은 `grant`가 있는지와 읽을 위치를 알리고 7절의 규칙을 가리킨다. 글이 여러 줄이어도 허브에 보내는 지시문은 한 줄이다.
- 이력과 Discord에는 허락 글이 있었다는 사실과 식별자만 남긴다. 원문은 보내지 않는다.
- 재개 창은 권한 대기일 때만 "적은 글은 이번 멈춤에서 그 행동을 허락한 것으로 봅니다. 무엇을 허락하는지 분명히 적어 주세요"라고 알린다.

### 4. 고치는 이슈가 닫히면 자동으로 잇기

결정: 자동 재개의 근거는 멈춘 뒤 새로 연결된 `blocks` 선행이 모두 닫힌 것이다. 새 근거 형식을 만들지 않고 기존 선행 대기를 쓴다.

- 1절의 대기로 멈출 때 그 이슈의 `blocks` 선행 목록을 기준으로 기록한다. 이후 관찰에서 기준에 없는 선행이 보이면 고치는 이슈가 연결된 것으로 보고 그 ID를 이 멈춤의 기록에 더한다.
- 이 규칙이 배포되기 전에 멈춰 기준이 없는 대기는 시도를 시작할 때 남긴 선행 목록을 기준으로 삼는다. 그래서 배포 전에 연결한 선행도 잃지 않는다.
- 기록한 선행 가운데 열린 것이 있으면 대기 사유를 `prerequisite`로 바꾸고, 원래 사유와 바꾼 대기라는 표시를 남긴다. 카드와 직렬 레인은 지금의 선행 대기 규칙을 따른다.
- 자동 재개는 기록한 선행을 ID별로 다시 읽어 모두 `closed`일 때만 한다. 현재 연결된 선행의 목록이 비었다는 것만으로는 잇지 않는다. 연결이 지워진 선행은 닫힌 것으로 세지 않고 기록에서 뺀다. 남은 것이 없으면 원래 사유의 대기로 되돌린다.
- 연결할 때 이미 닫혀 있던 선행도 근거가 된다. 고친 뒤에 연결하는 경우가 있기 때문이다.
- 같은 멈춤에서는 한 번만 잇는다. 다시 멈추면 그때의 선행 목록이 새 기준이므로 같은 이슈로 되풀이하지 않는다.
- 선행을 읽지 못하면 대기를 유지하고 다음 관찰에서 다시 읽는다. `auto_advance`가 꺼져 있으면 켜질 때까지 기다린다.
- 이 자동 재개는 창이 열린 작업에만 한다. 사람이 닫은 창은 사람이 재개를 고른다(ADR UI-nla4의 기존 규칙). 선행 대기로 바꾼 뒤에 창이 닫혀도 같다.

### 5. 창이 사라진 대기의 정리

결정: 대기나 일시정지 중에 창이 사라진 시도는 대화 기록의 마지막 답이 아니라 프로세스의 종료 근거로 닫는다.

- 대상은 제어 기록의 단계가 `waiting`이나 `paused`이고 PR·배포 대기가 아닌 시도다.
- 창의 소유 기록이 이 시도와 맞고, 창 목록과 창 조회가 모두 없다고 하며, 개설 프로세스가 끝났거나 다른 프로세스로 바뀌었고, 그 프로세스 그룹이 비었을 때만 닫힌 것으로 확정한다. 하나라도 확인하지 못하면 지금처럼 `recovery_wait`에 두고 다음 관찰에서 다시 본다.
- 확정하면 이미 저장된 대기 사유에 맞는 기존 "창이 닫힌 대기"로 옮긴다. 1절의 대기는 사유를 보존한 복구 대기가 되어 사람의 재개를 기다린다. 4절에서 선행 대기로 바꾼 시도는 원래 사유의 복구 대기로 되돌려 옮기고, 연결한 선행이 닫혀도 자동으로 배정하지 않는다. 처음부터 선행 대기였던 시도와 제공자 대기는 각자의 기존 자동 복귀 규칙을 따른다. 일시정지한 시도는 창이 닫힌 일시정지로 남는다.
- 작업 폴더, 브랜치, 대화 기록, 검사 요청은 건드리지 않는다. 결과 없이 끝난 실패로 기록하지 않는다. 확정과 저장 사이에 서버가 재시작해도 같은 판정을 다시 하고 한 번만 옮긴다.
- 이 규칙이 배포되면 지금 `running`, `recovery_wait`, `pane_gone`, `waiting/authority`로 남은 UI-f4a5의 기록도 상태 파일을 고치지 않고 첫 관찰에서 정리된다.

### 6. 화면

- 창이 열린 대기 타일은 머리줄의 `▤ 세션` 다음, `⏸` 앞에 기존 부품 `▶ 재개`(`op-btn rtile__resume`)를 둔다. 누르면 기존 재개 창이 열린다. `⏸`와 폐기는 그대로 둔다. 이 자리를 조작 표면 스펙 §3.2 표의 `▶ 재개` 행에 먼저 더한다.
- 창이 닫힌 대기 카드는 제공자 대기가 이미 쓰는 `[워커로 이어가기]`를 6번 줄에 둔다. 누르면 같은 재개 창이 열린다. `[세션에서 이어가기]`는 그대로 옆에 남아 대화로 정하고 싶을 때 쓴다.
- 두 버튼의 유무는 `tileResolveFields` 하나가 서버의 자격을 읽어 정한다. Worker와 모니터의 카드가 같다.
- 카드의 대기 문구는 사유를 말한다. 권한 대기는 "승인 범위 밖의 허락이 필요해 멈춤 · 재개하면 막힌 곳부터 다시 확인"으로 한다. 자리 대기, 담당 불일치 같은 재개 뒤의 사유는 기존 문구를 쓴다.

### 7. 허락 글을 읽는 쪽 (dotfiles)

- `session-hub-v1.md`의 제어 기록 표에 선택 필드 `grant`를 더한다. `[worker]` 지시 자체가 승인 근거가 아니라는 문장은 유지하고, Worker가 기록한 `grant`는 사람이 재개 창에서 적은 허락이라고 구분한다. 허브와 가드는 이 값을 읽지 않는다. `worker_continuity` v1의 조작과 값 목록은 바꾸지 않는다.
- `execution-resume.md`의 `Attempt continuation`에 읽는 규칙을 둔다.
  - 자기 시도의 기록에서, 멈춤 식별자가 이번 재개와 맞는 `grant`만 읽는다.
  - 글이 가리킨 행동만, 이번 멈춤에서 이어진 실행 동안 허락된 것으로 본다. 모호하면 넓게 짐작하지 않고, 무엇이 더 필요한지 적은 뒤 `대기 · recovery:authority`로 다시 멈춘다.
  - 되돌리기 어려운 행동, 파괴적 행동, 비용이 드는 행동은 글이 그 행동과 대상을 정확히 가리킬 때만 한다.
  - 답 턴에 묶이는 승인 키(`plan_approval` 등), 자격 증명, 사람이 직접 하기로 한 단계는 대신하지 못한다. 가드와 필수 검사, 리뷰도 그대로다.
  - 완료 보고에는 허락의 식별자와 그 허락으로 한 행동만 적는다. 보고는 이슈 댓글로 남으므로 글의 원문은 옮기지 않는다. 스펙과 달라진 부분은 기존 `스펙 이탈` 기록에 같은 방식으로 적는다.
  - 세션은 사용자의 요청으로 재개를 대신 부를 수 있지만 `grant`를 채우지 않는다. 새 허락이 필요하면 사용자가 재개 창에 직접 적는다. 창이 닫힌 작업은 지금처럼 `[세션에서 이어가기]`의 대화에서 답해도 된다.
- `execution-recovery.md`에는 한 줄을 더한다. 멈춘 Worker 작업의 원인을 고치는 이슈를 만들거나 고른 세션은 멈춘 이슈가 그 이슈를 `blocks` 선행으로 기다리게 연결하고 되읽는다.

결정: dotfiles를 먼저 배포하고 beads-ui가 그 뒤에 구현에 들어간다. beads-ui가 먼저 배포되면 화면은 글을 허락이라고 안내하는데 세션은 옛 지침대로 원래 승인 범위만 따르게 된다. 반대 순서에서는 읽을 `grant`가 아직 없을 뿐이고, 그동안 새 지침으로 연결한 선행은 4절의 기준 목록 덕분에 배포 뒤에도 근거로 남는다.

### 8. UI-lwxx, UI-kbv2와의 경계

- 이 설계는 평소 버튼의 정상 재개를 고친다. UI-lwxx의 강제 `resume`은 기록이 어긋나 정상 재개가 거절될 때 쓰는 별도 조작이다.
- UI-lwxx의 "답을 대신 채우지 않고 이미 승인된 범위만 실행한다"는 강제 조작에 그대로 남는다. 강제 요청의 `사유`는 `grant`가 아니다.
- `▶ 재개`와 `[워커로 이어가기]`는 일시정지 해제와 새 권한 대기 모두에서 지금의 재개 요청(`worker-attempt-resume`)을 보낸다. UI-lwxx가 기존 버튼을 강제 처리기로 옮기면서 이 둘도 옮기면, 강제 처리기는 이 설계의 재개 함수를 부른다.
- 그때도 멈춤 대조, 권한 대기에만 받는 `grant`, 대화 예약, 원래 대화 확인, 다른 사람이나 세션의 담당과 작업 폴더 확인은 그대로 적용한다. 기록이 어긋나 거절되던 조건만 UI-lwxx 2절대로 먼저 치우고 진행한다. 남은 선행을 넘는 일은 UI-lwxx가 따로 둔 `skip`의 몫이라 재개가 대신하지 않는다.

UI-kbv2는 카드의 `세션에서 이어가기`·`워커로 이어가기` 쌍을 **이어하기** 하나와 `⋯` 메뉴로 바꾸고, 작업 재개는 메뉴의 ‘Worker에 작업 재개 요청’으로 옮긴다. 대화로 돌아가는 조작과 작업을 잇는 조작을 나누는 점은 이 설계와 같다.
- 이 설계가 먼저 착지하면 UI-kbv2가 닫힌 대기의 `[워커로 이어가기]`를 그 메뉴 항목으로 옮긴다. UI-kbv2가 먼저면 이 설계가 처음부터 그 항목을 쓴다. 어느 쪽이든 같은 재개 창과 같은 자격을 쓴다.
- 열린 대기의 `▶ 재개`는 일시정지 해제처럼 별도 결과를 내는 조작이라 UI-kbv2에서도 그대로 남는다. 두 설계의 착지 순서는 서로 기다리지 않는다.

## Action boundary

- 새로 거절하는 요청은 셋이다. 권한 대기가 아닌 시도에 온 `grant`, 창을 연 뒤 다른 멈춤으로 바뀐 재개, 원래 대화를 확인하지 못한 닫힌 대기의 재개다. 뒤의 둘은 다른 멈춤에 허락이 붙거나 맥락 없는 새 대화가 원래 시도를 소진하는 것을 막는다. 세션이 `grant`를 채우지 않는 것과 모호한 글을 넓게 읽지 않는 것은 dotfiles 지침이다. 근거는 사용자가 "재개할 때 적은 글"을 허락으로 정한 것이다.
- `[세션에서 이어가기]`, 일시정지, 내리기, 폐기, 창에서 직접 답하기, 보류한 질문의 규칙은 그대로 둔다.
- 선행 조회, 창 조회, 이력 기록 중 하나가 실패해도 다른 시도의 관찰과 배정은 계속한다. 이력 기록 실패가 재개를 막지 않는다. 제어 기록이나 허락 글을 저장하지 못하면 그 재개를 보내지 않는다.

## 검증 (Test scope)

임시 작업공간, 가짜 창·허브·프로세스 조회, 가짜 이슈 저장소를 쓴다. 실제 UI-f4a5의 기록, 창, 대화는 시험에 쓰지 않고 같은 모양을 만들어 넣는다.

- **T1 열린 창의 재개** · `worker-continuity.test.js`. 1절의 대기마다 사람 재개 한 번에 허브 `resume` 1회와 `work` 전환을 확인한다. 연속 클릭과 응답 유실 뒤 재시작에도 1회다. 허브가 한 번 거절한 뒤의 재전송에도 자격과 글이 남는다. 담당 불일치, 남은 선행, 자리 없음은 전송 0회다. 지금은 `not_resumable`이나 `technical_wait`로 0회다.
- **T2 일시정지 뒤 재개** · `worker-continuity.test.js`. 권한 대기에서 일시정지하고 재개하면 1회 이어진다. 지금은 예약이 만들어지지 않는다. 대기 사유가 없는 일시정지의 재개는 보존 검사다.
- **T3 허락 글** · `worker-continuity.test.js`, `scheduler.test.js`. 권한 대기에서 적은 여러 줄 글이 원문·멈춤 식별자와 함께 저장되고 지시문은 한 줄이다. 재개 창을 연 뒤 같은 시도가 이어졌다가 다시 권한 대기로 멈추면, 첫 전송과 판본 충돌 뒤 재전송 모두 전달 0회이고 새 선택을 요구한다. 다시 멈추면 효력이 없고, 글 없는 재개·자동 재개·다른 대기에는 `grant`가 없다. 창이 닫힌 시도는 새 시도의 기록과 첫 지시문에 같은 글이 있다. `instructions`로 온 글은 권한 대기에서도 허락이 되지 않는다. 이력과 Discord 자료에는 원문이 없다. 지금은 `grant`와 멈춤 대조가 없다.
- **T4 고치는 이슈** · `scheduler.test.js`. 멈춘 뒤 연결한 열린 선행은 선행 대기로 바뀌고 레인을 비우며, 닫히면 한 번 잇는다. 이미 닫힌 이슈를 연결해도 한 번 잇는다. 다른 저장소의 선행도 같다. 기준 목록이 없는 옛 대기는 시작 때의 목록에 없던 선행으로 잇는다. 닫힌 옛 선행이 있는 이슈에서 새로 연결한 열린 선행의 연결을 지우면 0회이고 원래 대기로 돌아간다. 멈추기 전에 있던 선행, 같은 선행으로 다시 멈춘 경우, 조회 실패, `auto_advance` 꺼짐, 닫힌 창은 0회다. 지금은 권한 대기에서 선행을 읽지 않는다. 처음부터 선행 대기인 작업의 복귀는 보존 검사다.
- **T5 사라진 창** · `scheduler.test.js`. UI-f4a5와 같은 모양(`running`, `recovery_wait`/`pane_gone`, `waiting/authority`, 저장된 `reconcile` 판정, 결과 줄 뒤에 압축 요약이 붙은 대화 기록, 종료 기록 없음)이 관찰 한 번에 창이 닫힌 권한 대기가 되고, 이어서 사람 재개로 같은 세션의 새 시도가 하나 생긴다. 이미 통과한 검사 접수와 사용 횟수가 있는 사례를 넣어, 새 시도가 원래 시도 번호로 같은 접수의 다음 회차를 열고 횟수가 초기화되지 않는지 `verification-command.js`의 원래 시도 대조까지 확인한다. 선행 대기로 바꾼 시도의 창이 닫히면 원래 사유의 대기로 돌아가고, 선행이 닫혀도 자동 배정은 0회다. 대화 기록이 없으면 새 시도와 허락 전달이 모두 0회다. 일시정지, 처음부터 선행 대기였던 시도, 제공자 대기도 각자의 기존 상태로 옮긴다. 개설 프로세스가 살아 있거나, 그룹이 남았거나, 조회가 실패하면 옮기지 않는다. 지금은 계속 `recovery_wait`다. `keeps a closed hub pane in recovery until its runner supplies an exit`는 보존 검사다.
- **T6 닫힌 창의 재개 요청** · `worker-handlers.queue-hold.test.js`, `scheduler.test.js`, `direction-inquiry.test.js`. 같은 이슈에 `[세션에서 이어가기]`와 `[워커로 이어가기]`를 동시에 보내면 어느 순서로도 같은 세션을 여는 창은 하나다. 지금은 둘 다 열 수 있다. 1절의 사유는 재개를 부르고, 예약된 질문·보류·선행이 남은 대기와 권한 대기가 아닌 시도에 온 `grant`는 거절하며 사유 문장이 있다. 지금은 `recovery_requires_inquiry`로 거절하므로 기존 시험의 해당 사례를 바꾼다.
- **T7 판정** · `work-recovery-policy.test.js`, `wait-judgment.test.js`. 권한 대기는 `authority_required`와 `approval`로 기록되고 사람이 풀 수 있는 행이 된다. 지금은 `unknown_outcome`과 `reconcile`이다. `approval`로 기록된 권한 대기에도 자동 대화 개설과 멘션은 0건이다. 판정이 비었거나 `wait`인 기존 시험(`technical_wait keeps %s quiet without a reserved conflict`)은 보존 검사다.
- **T8 화면** · `tile-resolve.test.js`, `running-grid.test.js`, `card-parity-sessions.test.js`, `resume-flow.test.js`. 두 탭에서 열린 대기에 `▶ 재개` 하나, 닫힌 대기에 `[워커로 이어가기]` 하나가 있다. 화면 입력을 손으로 만들지 않고 실제 서버 판정(`wait-judgment`)의 결과를 카드까지 이어서 확인한다. 질문·보류·PR·배포 대기에는 새 버튼이 없다. 허락 안내는 권한 대기에만 나온다. 지금은 권한 대기의 서버 판정에 재개 조작이 없어 버튼과 문구가 없다. 제공자 대기의 기존 `[워커로 이어가기]`는 보존 검사다. 머리줄 넘침은 `docs/design-system.md` 5절의 `scripts/ui-overflow-probe.mjs`로 390×844와 1280×900에서 따로 잰다.
- **dotfiles** · `python3 src/shared/skills/flow/workflow/scripts/check-workflow-contract.py`와 `scripts/run-tests.sh --tier required`. 문서만 바꾸므로 둘 다 보존 검사다. 문장이 있는지만 보는 시험은 새로 만들지 않는다. 대신 바꾼 지침을 읽은 새 세션에 고정한 네 상황(행동과 대상을 분명히 적은 글, 모호한 글, 지난 멈춤의 글, 승인 키를 대신하려는 글)을 주고 차례로 진행, 다시 멈춤, 무시, 거절을 고르는지 한 번 확인해 완료 보고에 결과를 적는다. 바꾸기 전 지침으로는 첫 상황에서도 원래 승인 범위만 따른다.

beads-ui 제출 후보에서 `npm run tsc`, `npm run lint`, 변경 파일 Prettier, `npm run build`, `npm test -- --reporter=dot`의 종료를 확인한다.

## 착지 뒤 확인

1. dotfiles의 `[deploy]`가 지침과 계약을 설치한다. 설치본의 `execution-resume.md`에 `grant` 규칙이 있는지 확인한 뒤 dotfiles 이슈를 닫는다. 그래야 beads-ui 이슈가 구현에 들어갈 수 있다.
2. beads-ui의 `[deploy]`가 공유 서버를 배포하고 다시 띄운다. Worker가 실행 중인 커밋이 병합 커밋을 포함하는지 확인한다.
3. 구현을 맡은 쪽이 대기열을 읽어 UI-f4a5의 시도 `UI-f4a5-1798015460254-2`가 창이 닫힌 권한 대기로 바뀌고 `[워커로 이어가기]`가 있는지 확인한다. 상태 파일을 고치지 않는다.
4. 사용자가 UI-f4a5의 `[워커로 이어가기]`를 글 없이 누른다. 사람이 해야 하는 이유는 멈춘 작업을 다시 시작하는 결정이기 때문이다. 사용자가 요청하면 세션이 대신 부를 수 있다. 원인은 dotfiles-vpkz8이 이미 고쳐 새 허락이 필요하지 않다. 구현 세션이 끝날 때까지 누르지 않았으면 완료 보고의 남은 항목으로 넘긴다.
5. 새 시도가 같은 세션(`2273a3a0-5438-46a8-93ee-fd24e5c724c8`)과 커밋 `094f8132`에서 이어지고, 검사 접수 608의 다음 회차가 시작됐는지 확인한다. 새 접수로 바뀌었으면 원래 요청을 잇지 못한 결함이다.

실제 작업에서 허락 글이 쓰이는 첫 사례는 완료 보고의 허락 식별자로 알 수 있고, 두 작업의 완료 조건은 아니다.

그 전에 UI-f4a5가 다른 방법으로 끝났으면 3~5는 건너뛰고 그렇게 적는다. 중단되면 시도 기록의 `hub_phase`와 `resumed_from`부터 다시 읽는다.

## 경계·후속

- 관찰: 창을 유지하는 권한 대기는 카드에만 보이고 Discord 알림이 없다 — 기술 대기에 멘션을 붙이지 않는 결정(ADR dotfiles/dotfiles-nhnyd)을 따른 동작이라 이 설계에서 바꾸지 않는다.
- 관찰: 대화 중이거나 일하던 중에 창과 실행기가 함께 사라지고 종료 기록이 없는 시도도 `recovery_wait`에 남을 수 있다 — 코드로만 읽었고 재현하지 않았다. 질문과 진행 중인 편집의 복구 규칙이 따로 있어 묶지 않는다.

- 관찰: UI-fkmg가 같은 `running-grid.js`에서 `✕`(내리기)의 표시 조건을 고친다 — 다른 버튼이라 착지 순서 의존이 없고, 뒤에 착지하는 쪽이 머리줄 폭을 다시 확인한다.

## 결정 (ADR 후보)

- 전제: ADR UI-nla4 — 대기 중 창과 소유권을 유지하고, 재개 뒤 담당·권한·자리를 확인하며, 사람이 닫은 창은 사람이 재개를 고른다.
- 전제: ADR UI-qihr — 닫힌 직접 세션의 인계와 `session_exited`의 두 재개 경로는 바꾸지 않는다.
- 전제: ADR UI-s1dc — 검증을 넘긴 시도의 요청과 복귀 지점을 원래 시도에 유지한다.
- 전제: ADR UI-qjiq — 계약 값은 dotfiles가 정의하고 beads-ui는 읽는다. `grant`의 뜻은 dotfiles 작업이 정의한다.
- 전제: ADR dotfiles/dotfiles-2phhc-14 — 승인 키는 키별 답 턴에 묶이고 주입된 턴은 근거가 아니다. `grant`는 승인 키를 쓰지 않는다.
- 전제: ADR dotfiles/dotfiles-nhnyd — Worker는 의도나 현행 결정의 충돌만 묻고, 추가 권한은 정해진 승인 경로로 받는다. 재개 창의 글을 그 경로로 더한다.
- 1. 멈춘 Worker 작업에서 사람의 재개는 대기를 풀되 원래 승인 범위 안에서 잇고, 권한 대기에서 함께 적은 글은 그 멈춤 한 번의 허락이 된다. 되돌리려면 재개 요청 처리, 제어 기록, 두 탭의 재개 창, dotfiles의 허브 계약과 이어받기 지침을 함께 바꿔야 한다. `[worker]`로 넣은 지시는 승인 근거가 아닌데 재개 창의 글은 허락이 되는 것은 맥락 없이는 의외다. 대안은 대화에서 질문에 답해야만 허락하는 방식이었다. 허락의 범위는 더 분명하지만, 사용자는 한 번에 풀 수 있는 쪽을 골랐다. 근거가 두 저장소의 서버·화면·지침에 걸쳐 한 곳의 주석으로 대신할 수 없다. UI-45ce-2가 "그 밖의 승계 조항은 유지한다"로 이어받은 기록(docs/adr/history/UI-mpuol-session-pr-intent-and-verify-repair.md:1646-1648)의 "WS `recovery_requires_inquiry` … 그대로여서 사람 `↻`나 자동 재디스패치로는 재개하지 않는다" 중 사람의 재개 부분만 바꾼다. 자동 재디스패치를 막는 부분과 나머지 조항은 그대로다. UI-45ce-2의 선택인 배포 대기는 뒤집지 않으므로 교체하지 않는다. UI-xa8m과 UI-nla4가 착지할 때처럼 UI-45ce-2에 이 기록을 가리키는 문장을 더한다. 주인은 `server/worker/worker-session.js`와 `server/worker/scheduler.js`다. `summary`: "멈춘 Worker 작업에서 사람의 재개는 원래 승인 범위 안에서 잇고 권한 대기의 재개 창에 적은 글은 그 멈춤 한 번의 허락으로 인정하며, 승인 키와 가드와 필수 검사는 대신하지 못한다" → ADR
- 멈춘 뒤 연결한 선행이 닫히면 한 번 잇는 것. 기존 선행 대기를 넓힌 것이고 이유를 스케줄러의 주석에 적을 수 있어 네 번째 조건(다른 주인 없음)을 채우지 않는다 → ADR 아님
- 프로세스 종료 근거로 사라진 창을 닫는 것. 스케줄러 한 곳의 판정이라 기본 제외에 해당한다 → ADR 아님
- `▶ 재개`의 자리와 카드 문구, `grant`의 필드 이름. 화면 배치와 이름이라 기본 제외에 해당한다 → ADR 아님
