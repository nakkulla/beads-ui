---
scope:
  - server/worker/direction-inquiry.js
  - server/worker/scheduler.js
  - server/worker/tmux-launcher.js
  - server/worker/queue-store.js
  - server/worker/notify.js
  - server/ws/worker-handlers.js
  - server/ws/connection.js
  - app/views/worker/lanes.js
  - app/views/worker/gate-labels.js
  - docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md
  - docs/superpowers/specs/2026-10-02-monitor-worker-parity-design.md
---

# 대기열 작업을 막는 spec_backed 선행의 스펙 작성 대화 — beads-ui 소비자

Bead: `UI-cdrc` · 날짜: 2026-11-13 · 계약 정본: dotfiles `dotfiles-hid4r` 스펙 `docs/superpowers/specs/2026-11-13-prerequisite-spec-authoring-conversation-design.md`

## 1. 목표

dotfiles 계약 `needs_human_reentry.conversation_auto_launch.prerequisite_spec_authoring`과 진입 블록 `## 스펙 작성 대화`를 소비해 세 가지를 구현한다.

1. Worker 대기열의 작업을 막는 스펙 미발행 `spec_backed` 선행 B에 스펙 작성 대화를 자동으로 연다(공용 스위치가 꺼져 있으면 알림만 보낸다).
2. 사람이 스펙을 확정해야 하는 선행을 카드에 표시한다.
3. 대화를 여는 버튼을 단다.

대상 판정·식별자·한 번 규칙의 정의는 계약이 소유한다. 이 스펙은 그 정의를 코드 registry로 복제해 쓴다(ADR UI-jlov).

## 2. 검증된 전제

- 선행 대기로 끝난 attempt는 `waiting/prerequisite_unmet`과 `cause_detail.blockers`로 정산된다. 이때 알림이나 문의는 없다 — `server/worker/scheduler.js:9022-9061`
- dispatch 패스는 준비되지 않은 대기열 항목에 `prerequisite_unmet`과 막는 선행 목록을 기록한다 — `server/worker/scheduler.js:8705`
- 대화형 세션 종류는 `resolve`·`inquiry`·`external_resume`·`session_lane`이다 — `server/worker/queue-store.js:547`
- 창 표지(pane marker)가 재시작 사이의 중복 기동을 막는다 — `server/worker/tmux-launcher.js:24-49`
- 진입 블록 사본과 슬롯 채우기는 `CONVERSATION_ENTRY_BLOCK`·`fillConversationEntry`가 한다 — `server/worker/direction-inquiry.js:78`, `server/worker/direction-inquiry.js:157`
- 행 게이트는 살아 있는 대화가 있는 행에서 기동을 거부한다 — `server/worker/resolve-session.js:1434`
- 멈춤·실패 대화가 함께 쓰는 자동 기동 스위치는 하나다 — `server/conversation-settings.js:7`
- 확인 필요 알림 경로가 있다 — `server/worker/notify.js:680`
- 기존 `[세션에서 이어가기]` 처리기(`worker-resolve-in-session`)는 attempt·실패 기록이 없는 Bead를 `no_terminal_failure`로 거부한다 — `server/ws/worker-handlers.js:8296-8302`, `server/ws/connection.js:754`
- 후보 카드는 스펙이 발행되지 않으면 slot 4a에 `스펙 미발행`을 단다 — `app/views/worker/lanes.js:1005-1007`
- 카드의 새 요소는 그 요소가 답하는 질문으로 슬롯이 정해지고, 스펙 갱신이 먼저다 — `docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md:249-252`, `AGENTS.md:29-35`
- 같은 Bead의 카드는 Worker 탭과 모니터 탭에서 같은 재료로 그린다 — `AGENTS.md:42-47`
- 선행이 닫혀 `bd ready`에 다시 들어오면 원 Bead는 자동으로 다시 실행된다 — `docs/superpowers/specs/2026-08-28-worker-prerequisite-wait-tier-design.md`, `docs/superpowers/specs/2026-09-22-prerequisite-wait-residue-session-resume-design.md`
- 미확인: 다른 rig 선행 B의 저장소 루트 해석이 기존 교차 저장소 선행 조회로 충분한지 — 구현 때 `2026-09-03-cross-repo-queue-prerequisite-wait-design.md`의 해석기로 확인한다.

## 3. 설계

### 3.1 대상 판정 (계약 복제)

계약 3.1의 네 조건을 코드 registry로 옮긴다.

- 판정 시점은 두 곳이다. 하나는 attempt를 `waiting/prerequisite_unmet`으로 정산한 직후, 다른 하나는 dispatch 패스가 `prerequisite_unmet`을 기록할 때다.
- B의 route, 상태, `spec-after-blocker` 라벨, ready 여부는 기존 스냅샷과 교차 저장소 조회에서 읽는다. 스펙 근거는 기존 `placement_spec` 판정을 그대로 쓴다.
- 조회가 실패하면 대상이 아니라고 보고, 다음 관측에서 다시 판정한다.

### 3.2 기동

- **새 대화 종류**: `spec_authoring`. 창 표지는 `@bdui_spec_authoring_bead`, 행은 B다. 자동 기동은 백그라운드 문의 tmux 세션에, 클릭은 사용자 세션에 연다.
- **한 번 규칙**: B당 자동 기동 기록을 대기열 저장소에 영속한다. 기록이 있으면 다시 열지 않는다. 판정 시점이 두 곳이고 재시작도 있으므로, 기록이 중복을 막는 정본이다. 창 표지와 행 게이트는 기존대로 그 앞에서 막는다.
- **세션**: B의 저장소 루트에서 새 세션으로 연다. 첫 입력은 계약 진입 블록의 사본에 슬롯을 채운 것이다. 슬롯 값은 B, 막힌 원 Bead 목록, 각 원 Bead의 `prerequisite:` 줄, 원 attempt ID, 보존 워크트리다. dispatch 건너뜀에서 판정돼 attempt가 아직 없으면 원 attempt ID·`prerequisite:` 줄·보존 워크트리 중 없는 값을 `(없음)`으로 채운다(계약 3.3 그대로). runner는 기존 resolver를 따른다.
- **알림**: 기동할 때, 또는 스위치가 꺼진 상태에서 대상이 처음 판정될 때, B당 한 번 확인 필요 경로로 보낸다. 문구는 `🙋 스펙 확정 필요 — <B> (막힌: <O...>)`다.
- **실패**: tmux가 없거나 기동에 실패하면 기존 대화와 같이 실패를 기록하고 알림만 남긴다. 자동 기동 기록은 남겨서 자동으로 재시도하지 않는다. 버튼으로는 다시 열 수 있다.

### 3.3 카드 표시

사람의 답을 기다리는 상태는 하나다.

| 상태 | 조건 | B 카드 slot 1 머리 배지 | 원 Bead 카드 slot 4a |
| --- | --- | --- | --- |
| 스펙 확정 필요 | 3.1 대상 | `✍️ 스펙 확정 필요` | `⛓ <B>` 옆 `✍️` |

- 스펙이 `published`인 B는 대상이 아니다(UI-a444). 발행된 후보 카드에는 `스펙 미발행` 표시가 없어 이미 배치 가능으로 보이고, 원 Bead 카드의 `⛓ <B>` 칩이 어느 선행이 막는지 보여 주며, 구현 진입 질문은 스펙 작성 대화의 창과 스레드로 온다. 그래서 따로 `구현 진입 답 필요` 상태를 두지 않는다.
- B와 원 Bead의 카드에는 B의 작성 창을 여는 `[스펙 작성 세션]` 버튼을 슬롯 6에 둔다. 작성 창이 열려 있으면 슬롯 3에 스펙 작성 상태, 턴 경과와 마지막 말, Discord 조작을 한 줄로 표시한다(UI-zazh5). 시작 화면 대기는 기존 문구와 경과 기준을 쓴다. 서버에 스레드가 있으면 `↗ Discord`, 브리지가 응답을 기다리고 있으면 `Discord 준비 중`을 표시한다. 연결 근거가 없으면 진행만 표시한다.
- 원 Bead 하나를 여러 선행이 막으면 각 작성 줄의 ID·상태·Discord 조작을 해당 선행과 짝짓는다. 선행 카드가 화면에 없어도 원 카드에서 같은 정보를 볼 수 있다. B 카드에서는 같은 작성 대화의 Discord 조작을 한 번만 표시한다. 진행 자료는 대상 저장소의 원본 대기열에서 Bead와 `spec_authoring` 종류가 일치하는 열린 대화만 사용한다.
- 버튼은 새 WebSocket 요청(예: `worker-spec-authoring-session`, payload `{ bead_id, expected_revision }`)을 보낸다. 서버 처리기는 B가 3.1 대상인지 다시 판정한 뒤 `spec_authoring` 런처로 사용자 tmux 세션에 연다. attempt·실패 기록을 요구하지 않고, 스위치와 B당 자동 기동 기록에 상관없이 연다. 행 게이트(살아 있는 대화)와 tmux 부재 거부는 그대로다. 기존 `worker-resolve-in-session`의 거부 규칙은 바꾸지 않는다.
- Worker 탭과 모니터 탭은 같은 공유 함수로 그린다. 카드 배치 문법 스펙 §5.1 슬롯 표에 새 배지·칩·버튼 행을 먼저 더한다.

결정: 머리 배지는 B 카드 slot 1에 둔다 (대안: slot 4a 칩만 둠; 이유: 사용자가 "앞에 다른 이모지로" 사람이 확정할 자리를 표시해 달라고 했고, slot 1은 머리 상태 배지 자리다).

## 4. 수락 기준

1. 공용 스위치가 켜져 있고 B가 대상이면, B당 대화 하나가 열리고 알림이 한 번 나간다. 재시작이나 다음 dispatch 패스로 다시 열리지 않는다.
2. 스위치가 꺼져 있으면 알림만 한 번 나간다. 버튼은 열린다.
3. 제외 대상(quick_fix, route 미설정, `published`, `in_progress`, 준비되지 않은 `spec-after-blocker`, 아무것도 막지 않는 후속)에는 대화도 알림도 없다.
4. 진입 블록 사본이 dotfiles 정본 바이트와 같고, 다이제스트 고정 시험이 이를 확인한다.
5. 대화 기동은 원 Bead의 상태, 클레임, 대기열 자리, 보존 워크트리를 바꾸지 않는다.
6. 3.3의 상태가 두 탭에서 같게 그려진다. B가 대기열에 들어가거나 `in_progress`가 되면 표시가 사라진다.
7. 배포 뒤 `dotfiles-p41u6`이 대기 중이면 `dotfiles-0ufwj`에 대화 하나가 열린다(실측).

## 5. 시험

- 대상 판정 단위 시험: 네 조건을 하나씩 어긴 경우와 모두 만족한 경우.
- 한 번 규칙: 두 판정 시점에서 겹친 경우와 재시작을 모사한 경우.
- 스위치 꺼짐 경로, 기동 실패 경로.
- 버튼 처리기: 스위치 OFF이고 B에 attempt가 없을 때 클릭으로 열림, 자동 기동 기록이 있어도 클릭으로 열림, 살아 있는 대화가 있으면 거부, 대상이 아닌 Bead는 거부.
- 진입 블록 다이제스트 고정.
- 카드 렌더: `스펙 확정 필요` 상태의 두 탭 동일성(기존 카드 동일성 시험).

## 6. 경계·후속

- 선행: dotfiles `dotfiles-hid4r` 계약 착지(진입 블록 바이트와 계약 키).
- 비목표: 아무것도 막지 않는 후속의 자동 기동, `full_plan` 선행, 스펙 리뷰 뒤 자동 배치.

## 7. 결정 (ADR 후보)

- 전제: ADR UI-jlov — 계약 subset을 코드 registry로 복제하고, 계약 키가 없으면 fail-quiet로 표시를 생략한다.
- 스펙 작성 대화 종류·B당 영속 기동 기록·버튼 처리기 — 이 저장소의 소비자(`scheduler.js`·`queue-store.js`·`tmux-launcher.js`·`direction-inquiry.js`·`worker-handlers.js`·`lanes.js`)가 함께 바뀌어 되돌리기는 어렵지만, 맥락 없이 의외 아님에서 실패한다: 왜 이 대화를 여는지·왜 막는 선행만인지는 ADR dotfiles/dotfiles-hid4r(ADR dotfiles/dotfiles-6sc5i 교체 후보)가 기록하고, 이 저장소는 ADR UI-jlov대로 그 계약을 복제한다 → ADR 아님
- `✍️` 배지·칩·버튼의 자리와 문구 — UI 배치·라벨·버튼(기본 제외 목록) → ADR 아님
