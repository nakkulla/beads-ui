---
scope:
  - server/worker/spec-authoring.js
  - server/worker/queue-store.js
  - server/worker/queue-actions.js
  - server/worker/worker-session.js
  - server/worker/scheduler.js
  - server/worker/notify.js
  - server/worker/exec-enums.js
  - server/session-defaults.js
  - server/list-adapters.js
  - server/ws/
  - app/protocol.js
  - app/data/queue-actions.js
  - app/views/settings-dialog/
  - app/views/worker/
  - app/views/monitor/
  - docs/design-system.md
  - docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md
---

# 작업 중 생긴 선행·후속의 자동 처리를 저장소별 버튼으로 나누고 카드에 표시한다

<!-- shared-spec-v1
{"original":"switches-ui","plan":null,"tasks":[
{"name":"placement-switch","title":"작은 후속·선행의 Worker 자동 배치를 저장소별 설정으로 끈다","workspace":"dotfiles","prefix":"dotfiles","repo":"git@github.com:nakkulla/dotfiles.git","base":"main","scope":["src/shared/hooks/worker_placement.py","docs/contracts/workflow-state.yaml","src/shared/skills/flow/workflow/","tests/test_place_worker_queue.py","tests/contracts/test_workflow_contract.py","docs/adr/"],"needs":[],"done":"kv followup_auto_placement가 false이거나 읽을 수 없는 저장소에는 Worker 작업 세션과 fast_track을 포함해 사람 배치 답 없이 quick_fix 선행·후속이 새로 배치되지 않고, 자가 수리와 정기 점검 수정은 그대로 배치되며, 계약·검사기·절차 문서가 같은 규칙을 말한다","verify":"Test scope의 dotfiles 검사와 scripts/run-tests.sh --tier required","adr":[1],"split":"dotfiles 배포로 설치되는 판정 훅과 계약이며, 값이 없으면 켜짐이라 beads-ui보다 먼저 배포할 수 있다"},
{"name":"switches-ui","workspace":"beads-ui","prefix":"UI","repo":"git@github.com:nakkulla/beads-ui.git","base":"main","scope":["server/worker/spec-authoring.js","server/worker/spec-authoring.test.js","server/worker/queue-store.js","server/worker/queue-store.test.js","server/worker/queue-actions.js","server/worker/worker-session.js","server/worker/worker-continuity.test.js","server/worker/scheduler.js","server/worker/scheduler.test.js","server/worker/notify.js","server/worker/notify.test.js","server/worker/exec-enums.js","server/worker/exec-enums.test.js","server/session-defaults.js","server/session-defaults.test.js","server/list-adapters.js","server/list-adapters.test.js","server/ws/","app/protocol.js","app/data/queue-actions.js","app/views/settings-dialog/","app/views/worker/","app/views/monitor/","docs/design-system.md","docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md"],"needs":["placement-switch"],"done":"저장소 탭의 세 버튼이 각각 스펙 작성 창 자동 열기, 작성한 스펙의 자동 배치, 작은 후속·선행의 자동 배치만 바꾸고, 대기열에 없는 선행 때문에 멈춘 작업을 한 번 알리며, 작업 중 생긴 선행·후속이 Worker·모니터 카드에 표시된다","verify":"Test scope의 beads-ui 검사와 repo-ops/script/verify","adr":[],"split":"별도 저장소의 서버·화면이며 beads-ui 배포·재시작으로 따로 반영하고 되돌린다"}]}
-->

## 목표

Worker 작업 중에 생긴 선행·후속은 지금 세 단계로 자동 처리된다. 스펙 작성 창이 열리고, 작성한 스펙이 대기열에 오르고, 스펙이 필요 없는 작은 작업(`quick_fix`)은 곧바로 대기열에 오른다. 사용자가 이 세 가지를 저장소마다 따로 켜고 끌 수 있게 한다. 꺼 둔 저장소에서는 대기열에 없는 선행 때문에 멈춘 작업을 알린다. 작업 중 생긴 이슈인지, 선행인지 후속인지는 카드에서 바로 보이게 한다.

계기: '대화 자동 기동' 하나가 막힌 작업의 대화와 스펙 작성 창을 함께 켜고 끄는데, 설정 설명에는 스펙 작성 창 이야기가 없다(2026-12-22 사용자 질문).

비목표:
- 이미 대기열에 오른 작업의 회수 — 설정은 새 배치 요청에만 적용한다
- 실패 자가 수리와 정기 점검 수정의 켜고 끄기 — 사용자 결정 4
- 정기 점검 자동 수정의 전용 버튼 — 점검은 사용자가 직접 배치해야 시작한다(ADR dotfiles/dotfiles-dbufw)
- 모니터 '자동화 설정'의 일괄 켜기·끄기에 세 버튼 추가 — 요청에 없었다
- 꺼 둔 동안 지나간 후속의 작성 창 자동 열기, 한 번 열렸다가 발행 없이 끝난 창의 재개설 — 사용자 결정 5, 카드 버튼으로 연다

## 검증된 전제

기준: beads-ui 8518d1022deae9e8712867af658636419e328bae, dotfiles d3a704a270774375dd34bb402afd3f95683ffc5b. 2026-12-25 재검토에서 고친 줄은 beads-ui 3708e33f92a6ad41543f4a9064566a08a323fe9a가 기준이며 줄 끝에 (재검토)로 적는다.

- 선행·후속 작성 창은 서버 전체 값 하나(`conversationAutoLaunchEnabled`)로만 자동 열기를 정한다 — server/worker/spec-authoring.js:829, server/worker/spec-authoring.js:1087, server/worker/spec-authoring.js:1329
- 꺼진 동안 본 대상은 `disabled` 결과로 한 번뿐인 자동 열기 기록을 쓰고, 기록이 있으면 다시 판정하지 않는다 — server/worker/spec-authoring.js:1324, server/worker/spec-authoring.js:1280
- 예약은 기록이 하나라도 있으면 거절된다. 사람이 버튼으로 창을 열어도 `disabled` 기록은 그대로 남는다 — server/worker/queue-store.js:12301, server/worker/spec-authoring.test.js:1301
- 선행 관측은 실행 전 대기 판정, 선행 대기로 끝난 attempt의 정산, 저장된 미완 관측, 작성 유예(24시간) 타이머에서 일어난다. 설정 변경은 관측을 일으키지 않는다 — server/worker/scheduler.js:2453, server/worker/scheduler.js:10962, server/worker/scheduler.js:12703, server/worker/scheduler.js:23951
- 창을 유지한 채 선행을 기다리는 Worker는 실행 중 상태로 창의 대기만 기록한다. 선행 관측도, 관측이 읽는 대기 근거도 생기지 않는다. 복제본 시험으로 재현했다. 대기 중 확인을 되풀이해도 관측 0회, 근거 0건, 열린 창 0개였다. 관측 호출만 더하면 근거가 없어 여전히 0개이고, 근거를 넣은 대조 시험은 1개다 (재검토) — server/worker/scheduler.js:20446, server/worker/scheduler.js:20728, server/worker/worker-session.js:147, server/worker/spec-authoring.js:245
- 창을 유지한 채 선행 대기로 들어가는 입구는 셋이다. 대기 보고(`대기 · blocks:<ID>`, `대기 · recovery:prerequisite`), 선행이 실린 대화 인계, 다른 이유로 멈춘 뒤 선행이 연결된 경우(UI-npf7)다. 대기 보고와 멈춘 뒤 연결은 위와 같이 재현했고, 대화 인계는 코드로만 확인했다. 서버는 기다리는 동안 30초 간격으로 막는 선행을 다시 읽는다 (재검토) — server/worker/scheduler.js:20728, server/worker/scheduler.js:20656, server/worker/scheduler.js:20189, server/worker/attach.js:515
- 후속 관측은 attempt가 끝날 때 그 attempt의 시작과 끝 사이에 생긴 이슈를 본다. 창을 유지한 attempt는 선행이 닫힌 뒤에도 같은 attempt로 이어지므로, 선행으로 이미 창을 연 이슈가 그 구간에 들어온다. 선행과 후속의 한 번뿐인 기록은 서로 읽지 않는다 (재검토) — server/worker/spec-authoring.js:1179, server/worker/spec-authoring.js:1123
- Worker가 도구 실패를 고치려고 만드는 수리 초안에는 route와 등급이 없다. 원 attempt의 `tool_fix_id`에 기록되고 일반 선행과 같은 작성 창으로 열린다 — server/worker/spec-authoring.js:171, server/worker/scheduler.js:23665
- 창을 열지 못한 대화 알림(`conversation_unopened`)은 UI-r7q6부터 Discord로 전환된 저장소에서도 `#beads-worker`에 멘션으로 나간다. 자동 열기 꺼짐도 이 경로다. 창이 열린 알림은 전환된 저장소에서 보내지 않고 이슈 스레드가 맡는다 (재검토) — server/worker/notify.js:120, server/worker/notify.js:1303, server/worker/notify.js:1315
- 저장소별 스위치를 큐 기록에 두고 판본 비교로 저장하는 선례가 있다(`repo_ops_auto_resolve`). 충돌 판정 표에 등록하지 않은 조작은 최신 판본이어도 거절된다 — server/worker/queue-store.js:14226, server/worker/queue-actions.js:218, server/worker/queue-actions.js:297, server/ws/worker-handlers.js:852
- 접수된 배치 요청은 자리가 생기기 전 `pending`으로 저장되고 서버가 다시 확인해 마친다 — server/worker/queue-store.js:11919, server/worker/queue-place.js:499
- Worker가 혼자 읽고 dotfiles 스킬이 읽지 않는 값은 beads-ui가 소유하고 계약에 등록하지 않는다 — dotfiles docs/contracts/workflow-state.yaml:694
- 세션의 배치 요청은 `place-worker-queue.py`와 그 안의 `worker_placement_blocked_reason` 판정을 거친다. 정기 점검 도구도 같은 스크립트를 부른다 — dotfiles src/shared/skills/flow/workflow/scripts/place-worker-queue.py:519, dotfiles src/shared/skills/flow/workflow/scripts/create-self-improvement-bead.py:586
- 작업 단계의 Worker 세션은 배치 근거 판정을 통째로 건너뛴다. 출처 조건에만 스위치를 두면 가장 흔한 경로에서 효과가 없다 — dotfiles src/shared/hooks/worker_placement.py:943, dotfiles src/shared/hooks/worker_placement.py:1006, dotfiles src/shared/hooks/bd_write_guard.py:1658
- 그 밖의 세션은 `fast_track`, 출처 조건, Worker 출처 한 단계로 통과한다 — dotfiles src/shared/hooks/worker_placement.py:1200, dotfiles src/shared/hooks/worker_placement.py:1256, dotfiles src/shared/hooks/worker_placement.py:1261
- 해소 대화의 자가 수리는 `self_improvement_tier=auto`와 `auto_fix_for`, 정기 점검 수정은 등급(`auto`·`approved`)과 `self_improvement_from`을 가지며, 그 값은 `discovered-from` 출처와 같다. 최근 실제 이슈 7건에서 확인했다(`bd list --all --json --created-after 2026-12-10`). 등급만으로는 쓴 주체를 보장하지 못한다 — dotfiles src/shared/hooks/worker_placement.py:863, dotfiles src/shared/skills/flow/workflow/scripts/create-self-improvement-bead.py:1063
- 배포 해소 대화가 만드는 묶음 수리는 `auto_fix_for`에 개설 행의 Bead ID나 Bead가 없는 수동 배포의 조작 ID 하나만 적고, 고치는 Bead마다 `discovered-from`을 건다. 그래서 출처가 여럿일 수 있고, 수동 배포로 열린 묶음 수리의 `auto_fix_for`는 어느 출처와도 같지 않다. 해소 개설 기록 대조는 `repo-op:` 행에서 출처 간선을 요구하지 않는다(기준: dotfiles ed9c6050dc93e7b530120ceab5e54180e135190b, 재검토에서 추가) — dotfiles src/shared/skills/flow/workflow/references/worker-conversation-entry.md:200, dotfiles src/shared/hooks/worker_placement.py:861
- 한 요청을 저장소별로 가른 짝은 원 이슈의 진입 질문에서 `지금 세션에서 처리`를 골라도 배치된다 — dotfiles src/shared/hooks/worker_placement.py:495, dotfiles docs/contracts/workflow-state.yaml:352
- 새 kv 키만 더하면 생성 계약 사본은 바뀌지 않는다. `quick_fix_handoff`를 고치면 사본이 바뀌고 beads-ui 시험이 바이트 단위로 대조해 실패한다 — dotfiles docs/contracts/workflow-state.yaml:1336, server/worker/quick-fix-handoff.cross-runtime.test.js:146
- 저장소 kv를 "값 없음"과 "읽기 실패"로 구별하는 읽기가 있고, `authoring_auto_placement`가 kv 전용 bool 키의 선례다 — dotfiles src/shared/hooks/bd_write_guard.py:1504, dotfiles docs/contracts/workflow-state.yaml:687
- 멈춘 부모의 미배치 후속은 후보 카드 슬롯 3에 이미 사유가 나온다. 꺼진 저장소에서는 `배치 요청 미확인`으로 잘못 읽힌다 — server/ws/worker-handlers.js:2738, server/ws/worker-handlers.js:2761
- 카드에는 출처 이슈 번호와 `워커 생성`이 슬롯 5a에 있지만 선행인지 후속인지는 없다 — app/views/worker/lanes.js:1351
- 슬롯 1 속성 칩은 모든 레인과 두 탭이 한 함수로 그린다 — app/views/worker/lanes.js:1588
- 지침 주인: `python3 scripts/instruction-find.py automatic_queue_handoff` 결과, 자동 인계 조건은 계약 `quick_fix_handoff.automatic_queue_handoff`와 `execution-quick-fix.md` `## Entry and handoff order`가 맡는다. 다만 `execution-spec-backed.md`와 `execution-lane-placement.md`는 `lane_deferred` 후속의 영수증 쓰기와 배치를 직접 지시한다 — dotfiles src/shared/skills/flow/workflow/references/execution-spec-backed.md:89, dotfiles src/shared/skills/flow/workflow/references/execution-lane-placement.md:46

## 사용자 결정 (2026-12-22)

1. 스펙 작성 창 자동 열기와 자동 배치를 각각 버튼으로 켜고 끈다. 작은 후속·선행의 자동 배치도 포함한다.
2. 대기열에 없는 작은 선행 때문에 멈추면 알림을 보내고 카드에도 표시한다.
3. 다른 저장소에 만든 선행·후속은 그 이슈가 등록된 저장소의 버튼을 따른다.
4. 실패 자가 수리와 정기 점검 수정은 버튼과 무관하게 계속 자동으로 둔다.
5. 자동 열기를 다시 켜면 아직 다른 작업을 막고 있는 선행만 작성 창을 연다.
6. 작업 중에 생긴 선행·후속은 카드에 표시한다.

## 설계

### 1. 세 버튼의 뜻

'저장소' 탭의 한 묶음에 아래 순서로 둔다. 묶음 이름은 예: "작업 중 생긴 선행·후속".

| 버튼 | 켜짐 | 꺼짐 | 저장 위치 |
|---|---|---|---|
| 스펙 작성 창 자동 열기 | 스펙이 없는 선행·후속의 작성 창을 연다 | 카드의 `[스펙 작성 세션]`으로만 연다 | 큐 기록 `spec_authoring_auto_open` |
| 스펙 작성 후 자동 배치 | 자동으로 열린 창이 리뷰를 마치면 배치한다 | 배치할지 묻는다 | kv `authoring_auto_placement`(기존, 동작 그대로) |
| 작은 후속·선행 자동 배치 | 본문 점검을 마친 `quick_fix`를 배치한다 | 이슈만 남기고 사람이 올린다 | kv `followup_auto_placement`(신규) |

- 결정: 세 값은 모두 대상 이슈가 등록된 저장소에서 읽는다.
- 결정: 작성 창이 `quick_fix`로 분류한 선행의 배치는 둘째 버튼만 따른다. 한 창의 배치 권한이 두 버튼에 걸리지 않게 한다.
- '대화 자동 기동'은 막힌 작업의 대화만 맡는다. 라벨 묶음은 그대로 두고 "언제 열리나요?"에 스펙 작성 창은 저장소 탭에서 정한다고 적는다.

### 2. 스펙 작성 창 자동 열기 (beads-ui)

- `spec_authoring_auto_open`은 저장된 `true`·`false` 또는 값 없음이다. 값이 없으면 설치 설정 `config.toml [worker.direction_inquiry] enabled`를 따른다. 화면은 실제로 적용되는 켜짐·꺼짐을 보인다.
- 결정: 저장된 전역 '대화 자동 기동' 값은 선행·후속 작성 창에 영향을 주지 않는다. 이 서버는 전역 값과 설치 설정이 모두 켜짐이라 배포 직후 동작이 달라지지 않는다.
- 도구 실패 수리는 예외다. 막힌 원 attempt의 `tool_fix_id`와 같은 선행의 작성 창은 지금처럼 전역 '대화 자동 기동'을 따르고 이 버튼을 보지 않는다(사용자 결정 4). 같은 원 작업의 다른 선행에는 버튼을 적용한다.
- 저장은 `repo_ops_auto_resolve`와 같은 방식(저장소 지정, 큐 판본 비교, 충돌 시 최신값 재조회)을 쓴다. 충돌 판정 표와 응답 유실 때 읽는 설정 목록에도 등록한다.
- 꺼진 동안 본 대상은 지금처럼 한 번 알리고 `disabled`로 기록한다. 선행 알림과 후속 알림 모두 "자동 열기 꺼짐 · Worker 탭 [스펙 작성 세션]"으로 적는다.
- 다시 켜면 서버가 그 저장소가 소유한 선행 가운데 아래를 모두 만족하는 것을 한 번 훑어 연다. 서버를 시작할 때도 같은 훑기를 한다. 켠 직후 서버가 멈춰도 빠지지 않게 하기 위해서다.
  - 선행 기록이 `disabled`이고 사람이 버튼으로 연 적도 없다. 버튼으로 창을 열면 그 사실을 같은 기록에 남긴다.
  - 지금도 등록 저장소의 대기 작업을 막고 있다.
  - 기존 판정에서 스펙이 필요하고, 작성 중 유예(24시간)와 살아 있는 대화 조건에 걸리지 않는다.
- 결정: 다시 여는 예약은 `disabled` 기록을 `pending`으로 한 번에 바꿀 수 있을 때만 성립한다. `pending`, 열린 기록, 결과를 모르는 기록, 그 밖의 실패 기록은 다시 쓰지 않는다. 훑기끼리 겹치거나 유예 타이머·버튼과 겹쳐도 창은 한 번만 열린다. 후속과 도구 실패 수리의 기록은 훑지 않는다.

### 3. 작은 후속·선행 자동 배치 (dotfiles)

- 계약: `followup_auto_placement: {type: bool, metadata_key: forbidden, consumer: worker_placement, precedence: [workspace_kv], absent_value: true}`를 `allowed_keys`와 키 목록에 더한다. 검사기가 고정한다. `quick_fix_handoff`는 고치지 않아 생성 계약 사본이 그대로다.
- 적용 대상은 다음을 모두 만족하는 새 배치 요청이다: `route=quick_fix`, `discovered-from` 출처가 있음, 자동 수리 예외가 아님, 자동 작성 창의 요청이 아님, 이미 자리가 있거나 이동하는 요청이 아님.
- 결정: 이 판정은 Worker 작업 세션의 건너뛰기와 모든 `fast_track` 통과보다 먼저 한다. 꺼져 있으면 실제 사용자의 배치 의사가 있어야 통과한다. ADR dotfiles/dotfiles-8d8y6이 작성 창에서 정한 우선순위와 같다. 인정하는 의사는 다음 셋이다.
  - 지금 인정하는 진입 질문 답 전부. 짝으로 이름이 나온 이슈는 `지금 세션에서 처리`도 포함한다.
  - 현재 사용자 턴의 명시적 배치 지시.
  - Hermes가 전한 직접 지시.
- 이 스위치는 조건을 하나 더할 뿐이다. 통과한 요청은 지금의 배치 판정을 그대로 받으며, 배치 지시만으로 출처 조건이 면제되지는 않는다.
- 자동 수리 예외: 등급이 `auto` 또는 `approved`이고, `auto_fix_for`가 이 이슈의 실제 출처와 같거나 `self_improvement_from`이 `hygiene_kind`를 가진 실제 출처와 같을 때만 스위치를 비켜 간다. 등급만 있거나 다른 값이면 일반 후속으로 본다. 출처를 읽지 못하면 예외로 인정하지 않고 사유를 "판정 불가"로 돌려준다. 예외도 새 권한이 아니다(ADR dotfiles/dotfiles-g9xs).
- 출처가 여러 개면 `auto_fix_for`나 `self_improvement_from`이 그 가운데 하나와 같으면 된다.
- 결정: Bead가 없는 수동 배포의 자가 수리는 `auto_fix_for`가 조작 ID라 출처와 같을 수 없다. 이 경우에는 등급이 `auto` 또는 `approved`이고 요청이 서버 해소 개설 기록의 `repo-op:<조작 ID>` 행과 대조되어 통과할 때만 예외로 본다(ADR dotfiles/dotfiles-g9xs의 기존 대조, 사용자 결정 4). 대조되지 않으면 일반 후속이다. 조작 ID처럼 보이는 값만으로 예외를 인정하는 안은 세션이 그 값을 직접 쓸 수 있어 버렸다.

| 값 | 동작 |
|---|---|
| `true` 또는 없음 | 지금과 같다 |
| `false` | 사람 배치 답이 없으면 거절하고 "저장소 자동 배치 꺼짐"을 사유로 돌려준다 |
| bool이 아닌 값 | 경고 한 줄을 남기고 켜짐으로 본다(계약 `ignore_key_and_warn`) |
| 읽기 실패 | 꺼짐처럼 거절하되 사유를 "설정 읽기 실패"로 구분한다 |

세션별 마무리:

- Worker 작업 세션: 묻지 않는다. 본문 점검 영수증과 `route` 핀까지 마친 이슈를 `open`으로 두고 끝낸다. 보고서에는 기존 예외 문구인 `- 관찰: 레인 배치 안 함 — <사유>`를 쓴다. 선행이면 원래 작업의 `prerequisite:` 줄 괄호에 `·직접 배치`를 적고 평소처럼 `대기 · blocks:<ID>`로 끝낸다. 실패로 세지 않는다.
- 대화형 세션: 영수증을 쓰기 전에 값을 읽고, 꺼져 있으면 `fast_track`이어도 출처 조건 밖과 같은 순서로 quick_fix 진입 질문을 한다.
- 스펙 발행을 기다리던 후속(`lane_deferred`)을 나중에 배치하는 세션도 같은 판정을 받는다. 꺼져 있으면 영수증을 쓰기 전에 질문하거나(대화형), 남겨 두고 보고한다(질문을 생략하는 무인 세션).
- 규칙의 주인은 `execution-quick-fix.md` `## Entry and handoff order` 한 곳이다. `execution-spec-backed.md`와 `execution-lane-placement.md`의 직접 배치 지시는 이 판정을 가리키게 고치고, 꺼짐에 따른 "배치 안 함"과 실제 "배치 실패"를 구분한다. `entry-questions.md`에는 조건 한 문장, `execution-worker-lane.md` 7단계에는 `·직접 배치`만 더한다.

### 4. 멈춘 작업 알림과 표시 (beads-ui)

- 선행 관측(`observePrerequisiteSpecs`)에서 스펙 필요 판정과 함께 "직접 올려야 하는 선행"을 판정한다.
- 결정: 창을 유지한 채 선행을 기다리는 작업도 같은 관측을 거친다. 대기 보고와 선행이 실린 대화 인계 두 입구에서 확인한 선행 목록을 대기 기록에 남기고, 알림·카드·다시 켤 때의 훑기가 재시작 뒤에도 같은 목록을 읽는다. 그래서 지금 빠져 있는 이 경우의 스펙 작성 창도 버튼이 켜져 있으면 열린다.
  - 2026-12-25 정정(UI-o7ij): 멈춘 뒤에 선행이 연결된 입구도 같다. 목록은 대기에 들어갈 때만이 아니라 기다리는 동안의 기존 확인마다 읽은 값으로 갱신하고 관측한다. 그래서 배포 전부터 기다리던 창, 조회가 한 번 실패한 창, 기다리는 중에 바뀐 선행도 다음 확인에서 처리된다. 새 타이머는 두지 않는다. 신호를 놓쳐도 현재 상태를 다시 읽어 맞추는 쿠버네티스 컨트롤러와 같은 방식이다.
  - 목록은 창이 실제로 선행을 기다리는 동안에만 근거다. 대기가 끝나면 남은 목록으로 창을 열거나 카드에 표시하지 않는다.
  - 창은 선행마다 한 번만 자동으로 연다. 선행으로 자동 열기를 이미 쓴 이슈는 원래 작업이 끝날 때 후속으로 다시 열지 않는다.
  - 원래 작업의 실행 중 타일에도 기존 `✍️`와 `[스펙 작성 세션]`이 Worker와 모니터 두 탭에 같게 나온다. 지금은 선행에 `discovered-from`이 있을 때 그 선행 카드에만 버튼이 나온다.
- 미배치 조건: `open`인 `quick_fix`, 보류·게이트가 아님, 대기열·실행·PR 대기 어디에도 없음, 살아 있는 대화 없음, 접수되어 복구 중인(`pending`) 배치 요청 없음, 지금도 원래 작업을 막고 있음.
- 첫 알림을 예약하려면 미배치 조건에 더해 대상 저장소의 `followup_auto_placement`가 `false`로 확인돼야 한다. 값을 읽지 못했으면 알리지 않고 기록도 남기지 않으며 다음 관측에서 다시 본다.
- 알림은 선행마다 한 번 보낸다. 보내기 전에 대상 저장소의 큐 기록에 예약을 남겨 재시작과 여러 원 작업이 겹쳐도 한 번만 간다. 전송 결과를 모르면 다시 보내지 않고 카드 표시로 남긴다. 문구 예: "🙋 선행을 대기열에 올려야 함 — `<B>` (막힌: `<A>`) · 자동 배치 꺼짐".
- 카드 표시:
  - 원래 작업의 슬롯 4a: `⛓ <B>` 옆에 `📥`. 툴팁은 "대기열에 직접 올려야 합니다".
  - 선행 카드의 슬롯 3: "`<A>` 작업이 기다림 · 대기열에 직접 올리세요". 조작은 기존 `대기로 ↴`를 쓴다.
  - 두 표시는 예약 기록이 있고 미배치 조건이 맞는 동안 그린다. 설정의 현재 값은 보지 않는다. 다시 켜도 이미 남겨진 선행은 자동으로 오르지 않기 때문이다. 선행이 대기열에 오르거나 닫히면 사라진다.
- 결정: 창이 열리지 않은 알림(직접 배치 필요, 자동 열기 꺼짐, 창 열기 실패)은 수동 배포 알림처럼 설정된 알림 명령으로 직접 보낸다. Discord로 전환된 저장소에서도 한 번 간다. 창이 열린 알림은 지금 규칙을 유지한다.
  - 2026-12-25 정정: 자동 열기 꺼짐과 창 열기 실패는 UI-r7q6가 이미 이렇게 보낸다. 직접 배치 필요 알림만 같은 채널과 멘션으로 새로 더하고, 별도 전송 경로는 만들지 않는다.
- 멈춘 부모의 미배치 후속(UI-8wpal)은 대상 저장소의 값이 `false`로 확인되면 `배치 요청 미확인` 대신 "자동 배치 꺼짐 · 대기열에 직접 올리세요"로 적는다. 값을 모르면 지금 문구를 유지한다.
- 화면 투영은 비동기로 준비한 값만 읽는다. 투영 중에 kv를 동기로 읽지 않는다(ADR UI-u6ud).

### 5. 카드의 선행·후속 표시 (beads-ui)

- 슬롯 1 속성 칩 묶음의 맨 앞에 `↩ 선행` 또는 `↩ 후속`을 단다. 누를 수 없는 표시이고 툴팁은 "`<출처>` 작업 중에 생긴 선행입니다"처럼 적는다. 출처로 가는 링크는 슬롯 5a의 기존 칩이 맡는다.
- 판정은 서버가 한 곳에서 한다. 이슈에 `discovered-from` 출처가 있고, 그 출처 가운데 하나라도 이 이슈에 `blocks`로 막혀 있거나 막혔던 적이 있으면(간선이 남아 있으면) 선행, 아니면 후속이다.
- Worker가 만든 이슈와 대화에서 만든 이슈를 구분하지 않는다. 그 구분은 기존 `워커 생성` 칩이 맡는다.
- 다른 저장소의 출처를 읽지 못해 선행인지 확인할 수 없으면 그리지 않는다. 같은 공유 스펙이나 plan 묶음의 구성원끼리는 이미 묶음 칩이 있으므로 그리지 않는다.
- 모든 레인(후보·대기·실행 중·PR 대기·완료)과 Worker·모니터 두 탭에서 같다.
- 카드 문법 문서의 슬롯 1·3·4a 행에 정정(UI-ntsg)을 더하고, `docs/design-system.md`의 새 기능 위치에 세 버튼과 표시를 적는다.

### Action boundary

- 새 제한은 사용자가 끈 저장소에만 생긴다. 근거는 이번 요청이다. 꺼진 저장소에서도 사람 배치, 카드 버튼, 자가 수리, 정기 점검 수정, 이미 오른 작업의 실행은 그대로다.
- 알림 전송이나 표시 판정이 실패해도 정산, 배치, 다른 작업의 실행은 계속한다.

### 실패와 중단

- 설정이 도중에 바뀌면 배치 요청 시점과 관측 시점의 값을 따른다. 켠 뒤에도 이미 남겨진 `quick_fix`는 자동으로 오르지 않으며 표시가 남아 사람이 올린다.
- dotfiles만 배포된 동안에는 새 버튼이 없다. 옛 beads-ui는 직접 쓴 새 키를 모르는 키로 경고한다. 그래서 dotfiles를 먼저 배포한다.
- beads-ui를 되돌리면 새 큐 값은 무시되고 전역 '대화 자동 기동'이 다시 작성 창을 정한다.

## Test scope

dotfiles:
- `tests/test_place_worker_queue.py`
  - kv `false`에서 Worker 작업 세션, Bead `fast_track`, 저장소 `fast_track`, 출처 조건 충족, Worker 출처 한 단계 각각: 요청 0회. 지금은 모두 통과해 실패한다.
  - kv 읽기 실패에서 Worker 작업 세션: 요청 0회, 사유가 읽기 실패다. 지금 실패한다.
  - kv `false`에서 출처가 맞는 자가 수리(`auto_fix_for`)와 점검 수정(`self_improvement_from`), 출처 없는 `quick_fix`, `spec_backed` 대상, 자동 작성 창의 `quick_fix` 선행, 이미 자리가 있는 대상: 결과가 지금과 같다(보존 검사).
  - kv `false`에서 등급만 있는 후속, 모르는 등급, 출처와 다른 `auto_fix_for`, `hygiene_kind` 없는 출처: 요청 0회. 지금은 통과해 실패한다.
  - kv `false`에서 출처가 둘이고 그 하나와 같은 `auto_fix_for`: 결과가 지금과 같다(보존 검사).
  - kv `false`에서 수동 배포 자가 수리(`auto_fix_for`가 조작 ID이고 다른 Bead로 가는 `discovered-from`이 있음): 해소 개설 기록의 `repo-op:` 행과 대조되면 요청 1회(보존 검사), Bead `fast_track`이지만 대조되지 않으면 0회. 뒤쪽은 지금 통과해 실패한다.
  - kv `false`에서 `Worker 레인에 배치` 답, 짝 이슈의 `지금 세션에서 처리` 답, Hermes 직접 지시: 요청 1회. 짝의 `보류`: 0회(보존 검사).
  - kv `false`에서 출처 조건을 채운 같은 대상: 현재 턴의 명시적 배치 지시가 있으면 1회(보존 검사), 없으면 0회. 뒤쪽은 지금 통과해 실패한다. 출처 조건을 못 채운 대상은 지시가 있어도 지금처럼 거절한다(보존 검사).
  - 값 없음·`true`·문자열: 요청 1회, 문자열은 경고 1회. 경고는 지금 없어 실패한다.
- `tests/contracts/test_workflow_contract.py`: 새 키의 형식과 기본값, 어긋난 값의 검사기 실패. 지금은 키가 없어 실패한다. 생성 계약 사본이 바뀌지 않는지 같은 검사기의 사본 대조로 확인한다(보존 검사).
- 최종 후보에서 `scripts/run-tests.sh --tier required`

beads-ui:
- `server/worker/spec-authoring.test.js`
  - 전역 값이 꺼지고 저장소 값이 켜지면 열고, 반대면 열지 않는다. 다른 저장소의 선행은 그 저장소 값을 따른다. 지금은 전역 값만 봐서 실패한다.
  - 다시 켜면 `disabled` 선행만 한 번 열고, 후속·닫힌 선행·더는 막지 않는 선행·버튼으로 연 선행·`pending`이나 다른 실패 기록은 열지 않는다. 훑기 둘, 유예 타이머, 재시작이 겹쳐도 한 번이다. 지금 실패한다. 버튼으로 연 뒤에도 `disabled`를 기대하는 기존 시험(1301행)은 새 기록에 맞게 고친다.
  - 버튼이 꺼져 있어도 `tool_fix_id` 수리의 작성 창은 전역 값대로 열리고, 같은 원 작업의 일반 선행은 열리지 않는다. 뒤쪽은 지금 실패한다.
  - 직접 올려야 하는 선행을 두 번 관측해도 알림은 한 번이고, 값이 `true`·없음·읽기 실패이거나 배치 요청이 `pending`이면 0번이다. 지금 실패한다.
- `server/worker/scheduler.test.js`, `worker-continuity.test.js`: 창을 유지한 대기 보고, 선행이 실린 인계, 멈춘 뒤 연결된 선행 각각에서 스펙 작성 창이 한 번 열리고 알림과 카드 재료가 생기며 재시작 뒤에도 유지된다. 확인을 되풀이해도 창은 하나다. 목록 없이 이미 기다리던 기록에서도 다음 확인에 열린다. 선행이 닫혀 이어진 뒤에는 남은 목록으로 창도 표시도 생기지 않는다. 응답이 유실된 배치 요청이 복구되는 동안 설정을 꺼도 알림 없이 한 번만 배치된다. 지금 실패한다.
- `server/worker/spec-authoring.test.js`: 선행으로 자동 열기를 쓴 이슈는 그 간선이 사라진 뒤 원래 attempt가 끝나도 후속으로 다시 열리지 않는다. 지금 실패한다.
- `server/worker/notify.test.js`: 직접 배치 필요 알림이 Discord 전환 전후 모두 한 번 전송된다. 지금은 알림이 없어 실패한다. 자동 열기 꺼짐과 창 열기 실패의 전송, 창이 열린 알림의 미전송은 보존 검사다.
- `server/worker/queue-store.test.js`: 새 저장 조작으로 쓴 값이 재시작 뒤 유지되고, 잘못된 값은 값 없음이 되며, 저장소끼리 섞이지 않는다. 지금은 조작이 없어 실패한다.
- `server/ws/`의 큐 조작 시험: 최신 판본의 저장과 무관한 큐 변경 뒤의 저장은 되고, 같은 설정이 바뀌었다 돌아온 옛 판본은 거절된다. 지금은 등록된 조작이 없어 실패한다.
- `server/worker/exec-enums.test.js`, 서버·화면의 세션 기본값 시험: 새 kv 키가 bool로 저장되고 문자열은 거절된다.
- `app/views/settings-dialog/repo-pane.test.js`: 세 버튼이 각자의 값만 쓰고, 꺼짐·켜짐·값 없음과 충돌 뒤 최신값을 바르게 보인다.
- `server/list-adapters.test.js`: 선행, 후속, 출처 여러 개, 읽지 못한 다른 저장소 출처, 공유 스펙 구성원의 판정.
- `app/views/worker/lanes.test.js`와 모니터 카드 동일성 시험: `↩ 선행`·`↩ 후속`, `📥`, 직접 배치 문구가 두 탭에서 같고 재료가 없으면 그려지지 않는다. 다시 켠 뒤에도 표시가 남고 배치하거나 닫으면 사라진다.
- 390px 폭에서 저장소 탭과 카드의 넘침이 없는지 화면으로 확인한다.
- `repo-ops/script/verify`

## 착지 뒤 확인

1. dotfiles: `[deploy]` 스크립트가 훅과 workflow 스킬을 설치한다. 설치본이 배포 커밋과 같은지 대조한다.
2. beads-ui: `[deploy]` 스크립트가 서비스를 재시작한다. 착지 세션이 저장된 값과 기본값으로 계산한 적용 상태를 저장소 탭의 세 버튼과 대조하고, 실제 카드에 `↩ 선행`·`↩ 후속`이 나오는지 읽기 전용으로 확인한다. 설정 값은 바꾸지 않는다.

중단되면 마지막으로 확인한 단계의 설치본 대조부터 재개한다.

## 결정 (ADR 후보)

- 전제: ADR dotfiles/dotfiles-8d8y6 — 자동 작성 창의 배치 권한을 저장소별 설정에 묶은 결정이다. 그 범위와 키를 바꾸지 않고, 당시 제외한 `quick_fix` 선행·후속 경로에 별도 키를 둔다.
- 전제: ADR dotfiles/dotfiles-g9xs — 자가 수리 수정의 배치는 서버 개설 기록 대조를 그대로 따른다.
- 전제: ADR dotfiles/dotfiles-1ude — 멈춘 선행을 건너뛰지 않고 자리를 지킨다. 그래서 꺼진 저장소의 멈춤을 알린다.
- 전제: ADR UI-8wpal — 이미 제출된 배치 요청의 완료와 취소 규칙은 바꾸지 않는다.
- 전제: ADR UI-qjiq — 계약 키는 dotfiles가 정의하고 beads-ui는 소비한다. 그래서 dotfiles를 먼저 착지한다.
- 작은 선행·후속의 Worker 자동 배치 권한은 대상 저장소의 kv 설정 `followup_auto_placement`가 켜진 동안의 새 요청에만 쓴다. 꺼졌거나 읽을 수 없으면 Worker 작업 세션과 `fast_track`도 사람 배치 답 없이 배치하지 못한다. 되돌리려면 dotfiles 판정 훅·계약·검사기·작업 규칙과 beads-ui 설정·알림·표시를 함께 바꿔야 한다. 무인 Worker의 판정 건너뛰기보다 스위치가 앞서고, 끈 저장소에서 원래 작업이 사람을 기다리며 멈추는 것은 맥락 없이는 의외다. 대안은 막는 선행만 계속 자동으로 올리는 것이었지만, 사용자는 멈춤을 감수하고 둘 다 직접 올리기로 했다. 근거가 두 저장소에 걸쳐 한 곳의 주석에 담을 수 없다. 판정의 주인은 `src/shared/hooks/worker_placement.py`, 키 형식의 주인은 `docs/contracts/workflow-state.yaml`이다. `summary`: "작업 중 생긴 quick_fix 선행·후속은 대상 저장소의 설정이 켜진 동안에만 사람 답 없이 Worker에 배치하고, 꺼졌거나 읽을 수 없으면 Worker 세션과 fast_track에서도 사람 배치 답을 요구한다" → ADR
- 스펙 작성 창 자동 열기를 '대화 자동 기동'에서 떼어 저장소별 큐 값으로 둔다. beads-ui 서버만 읽는 값이고 이유를 설정 코드 주석에 적을 수 있어 네 번째 조건(다른 주인 없음)을 채우지 않는다 → ADR 아님
- 카드의 `↩ 선행`·`↩ 후속`과 `📥` 표시. 화면 라벨과 배치라 기본 제외에 해당한다 → ADR 아님
