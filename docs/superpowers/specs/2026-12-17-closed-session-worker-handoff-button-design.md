---
scope:
  - server/ws/worker-handlers.session-finish.js
  - server/ws/worker-handlers.js
  - server/ws/connection.js
  - server/worker/scheduler.js
  - server/worker/worktree.js
  - server/worker/queue-store.js
  - server/worker/external-wait/session-resume.js
  - app/views/worker/tile-resolve.js
  - app/views/worker/running-grid.js
  - app/views/worker/lane-model.js
  - app/views/worker/index.js
  - app/views/monitor/index.js
  - app/protocol.js
  - app/protocol.md
  - docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md
  - docs/superpowers/specs/2026-10-16-worker-queue-session-lane-design.md
  - docs/superpowers/specs/2026-11-19-direct-session-finish-button-design.md
---

# 닫힌 세션을 버튼 하나로 Worker에 넘기기

Bead: `UI-qihr` · 2026-12-17

## 1. 목표

세션이 Bead를 잡은 채 결과 없이 닫히면, 사용자가 카드의 버튼 하나로 그 작업을 Worker에 넘겨 같은 작업 폴더에서 이어가게 한다. 대상은 두 가지다.

- **직접 세션 타일**: 사람이나 Hermes가 연 대화형 세션이 Bead를 `in_progress`로 잡은 카드다(Worker attempt 없음). 실측(2026-12-16, UI-uaze): Hermes 세션 08827f06이 중단된 뒤 카드에 `[마무리]`만 남았다. 사용자는 `[마무리]`로 세션을 다시 불러 "대기열로 돌릴래"라고 답해야 했고, 세션은 점유 해제·빈 작업 폴더 삭제·넘김 영수증·병렬 배치를 손으로 했다.
- **Worker 세션 레인 창**: 결과 줄 없이 닫혀 `session_exited` 실패가 된 행이다. 지금은 `↻ 이어하기`(같은 세션 레인 창 다시 열기)만 있다.

두 경우 모두 자동으로 넘기지 않는다. 사용자가 누를 때만 넘긴다(사용자 결정, 2026-12-16).

비목표:
- 자동 인계·자동 재개. 닫힌 터미널은 "나중에 다시 열 것"과 구별되지 않는다(사용자 결정).
- ✕ 철회·폐기·정지로 사람이 내린 세션 레인 창. 그 처분은 그대로다.
- 자동 구현 창을 사람이 닫았을 때의 착지 근거 정산(UI-5k2l).
- codex·agy 직접 세션과 다른 호스트의 직접 세션. 버튼이 서지 않는다(§3.1).

## 2. 검증된 전제

- 직접 세션 타일은 Worker attempt가 없는 `in_progress` 행에서 만들어진다 — server/worker/runnable-cache.js:549-562, app/views/worker/lane-model.js:4355-4380
- `[마무리]`는 마지막 `session_ref` 항목이 claude이고 로컬이며 이 저장소의 사람 세션일 때만 보낸다. `session-hub state`의 `cwd`로 저장소를 확인한다 — server/ws/worker-handlers.session-finish.js:171-185, :214-249
- Claude 세션 생존은 세션 등록부와 `procStart` 대조로 `live`·`dead`·`unverified`를 판정하는 공용 함수가 있다 — server/worker/external-wait/session-resume.js:150-160, server/worker/scheduler.js:2045-2050
- 세션 레인 창이 결과 줄 없이 사라지면 base 착지가 없을 때 `session_exited`로 실패하고 `ended_by_pane_closure`를 단다. 이 표지는 실패 자동 재개를 막는다 — server/worker/scheduler.js:13007-13046, :9058
- `session_exited` 세션 레인 행에는 `tileResolveFields`가 이어가기 짝을 세우지 않는다. `worker-ineligible` Bead는 실패 행에 `[워커로 이어가기]`가 없다 — app/views/worker/tile-resolve.js:786-799
- 실행 방식(세션 레인·headless)은 디스패치 때 Bead 스냅숏에서 다시 정한다. `worker-ineligible`은 headless로 물러나지 않는다 — server/worker/scheduler.js:1938-1942, :25324-25335
- 새 디스패치는 `.worktrees/<id>`에 `git worktree add -B <id> … <base>`를 쓴다. 그 전에 같은 자리의 기존 작업 폴더는 `removeIfDiscardable` 또는 잔재 처분으로 간다. 식별(경로·브랜치·base)이 맞는 잔재만 채택한다 — server/worker/worktree.js:906-914, server/worker/scheduler.js:24990-25040
- 세션 소유 quick_fix 구현은 `.worktrees/.qf/<세션 ID 앞 8자>`에서 한다 — dotfiles `src/shared/skills/flow/workflow/references/execution-quick-fix.md:48`
- 서버가 quick_fix 넘김 본문을 `judgeQuickFixHandoff`로 판정하고, 누락이 없으면 `worker@<digest>` 영수증을 직접 쓰는 선례가 있다 — server/worker/repo-operation-coordinator.js:1943-1966
- Worker가 Bead의 `session_ref` 대화를 fork해 이어가는 선례가 있다. 러너가 같을 때만 fork한다 — server/worker/scheduler.js:34579-34596
- 현재 유효한 ADR 가운데 직접 세션 처분이나 `session_exited` 클릭 전용을 정한 것은 없다. `docs/adr/*.md` 본문 grep에서 `UI-u6ud-9`(사용량)만 나온다. `session_exited` 클릭 전용은 세션 레인 스펙 §4.5의 결정이다 — docs/superpowers/specs/2026-10-16-worker-queue-session-lane-design.md:147-154
- 미확인: 등록부가 `~/.claude/sessions`만 보므로 다른 `CLAUDE_CONFIG_DIR`(cswap 계정)로 뜬 세션은 등록이 없어 `dead`로 읽힐 수 있다. §3.1에서 두 관측이 모두 닫힘일 때만 넘긴다.

## 3. 설계

### 3.1 직접 세션 타일의 `[워커로 이어가기]`

- **표시**: 직접 세션 타일 슬롯 6 foot에 `[워커로 이어가기]`를 `[마무리]` 바로 뒤에 둔다. 조건은 `[마무리]`와 같다: 마지막 `session_ref`가 claude이고 로컬이며 Bead가 `worker-ineligible`이 아니어야 한다. 생존은 그리기 때 판정하지 않는다.
  - 결정 — 생존 판정은 클릭 때 한다 (대안: 서버가 주기적으로 생존을 투영해 닫힌 타일에만 버튼; 이유: 모든 직접 세션 타일을 계속 조회하는 비용이 들고, 넘김 직전 재판정은 어차피 필요하다).
- **클릭 판정**: 서버 op `session-worker-handoff { root_dir, bead_id }`. 아래를 차례로 확인하고, 하나라도 실패하면 아무것도 쓰지 않고 이유를 돌려준다.
  1. Bead가 여전히 직접 세션 타일이다(`[마무리]` 1단계와 같은 판정).
  2. 세션이 이 저장소의 사람 세션이다(`[마무리]` 3단계 재사용).
  3. 세션이 닫혔다. 등록부 판정이 `dead`이고, `session-hub state`도 살아 있는 창이 없다고 답해야 한다. `live`·`unverified`·조회 오류는 `session_open` 또는 `session_unverified`로 거절한다.
  4. 작업 폴더를 넘길 수 있다(§3.3).
- **넘김 쓰기**(한 번, 순서대로):
  1. quick_fix이고 유효한 `quick_fix_review`가 없으면, `judgeQuickFixHandoff`가 누락 없이 통과할 때만 `worker@<digest>`를 쓰고 다시 읽는다. 누락이 있으면 `handoff_unreviewed:<누락>`으로 거절한다.
  2. 작업 폴더를 넘긴다(§3.3).
  3. Bead를 `open`으로 돌린다. `session_ref`는 남긴다(표시 전용이고, Worker fork의 출처다).
  4. 기존 배치 API로 대기열에 넣는다. 자리는 배치 추천을 따르고, 추천이 없으면 병렬 끝에 둔다. 대기 항목에 넘김 기록 `session_handoff { provider, session_id, worktree?, at }`을 함께 싣는다.
  - 중간 단계가 실패하면 앞 단계를 되돌리지 않고 실패 단계를 카드에 알린다. 다시 누르면 같은 순서로 이어간다(이미 된 단계는 읽기로 건너뛴다).
- **같은 세션의 동시 클릭**: `[마무리]`의 `in_flight` 집합을 같이 쓴다. 한 세션에는 한 번에 하나의 전송이나 넘김만 돈다.
- **spec_backed 직접 세션**: 같은 버튼을 쓴다. `impl_entry`가 없으면 Worker 입장 규칙이 기존 배지로 막는다. 이 op가 승인 키를 쓰지는 않는다.
- 결정 — 버튼을 누르는 것이 넘김 승인이다 (대안: 확인 대화상자를 하나 더 띄우기; 이유: 생존을 재판정한 뒤에만 쓰고, 넘긴 뒤에도 Worker 카드의 ✕·폐기로 되돌릴 수 있다).

### 3.2 세션 레인 `session_exited` 행의 `[워커로 이어가기]`

- **표시**: 결과 줄 없이 닫힌 `session_exited` 세션 레인 행에 기존 `↻ 이어하기`(같은 세션 레인 창 다시 열기)를 두고, 슬롯 6에 `[워커로 이어가기]`를 더한다. 유무는 `tileResolveFields` 하나가 정한다. `worker-ineligible` Bead에는 서지 않는다(headless로 물러나지 않는다는 기존 규칙 유지).
- **클릭**: 기존 `worker-attempt-resume`에 이 시도 한 번만의 실행 방식 지정 `exec_override: { exec: 'worker' }`를 싣는다. 새 attempt는 같은 작업 폴더에서 headless로 돈다. 그 세션 ID가 있고 러너가 같으면 `--resume`으로 잇는다.
  - 결정 — headless 지정은 그 이어가기 계보에만 적용하고 Bead의 `exec_lane`은 바꾸지 않는다 (대안: `세션 권장` 칩을 Worker로 바꾸기; 이유: 사용자가 칩으로 고른 실행 방식은 다음 새 디스패치에도 남아야 한다). 같은 계보의 자동 재시도·재개는 직전 attempt의 실행 방식을 잇는다.
- 세션 레인 스펙 §4.5의 "`session_exited`는 클릭 전용", "`[워커로 이어가기]`를 세우지 않는다"는 이 스펙이 고친다. 클릭 전용은 유지하고, 클릭 경로가 둘(`↻ 이어하기`·`[워커로 이어가기]`)이 된다. 같은 PR에서 그 스펙 §4.5에 정정 문단을 단다.

### 3.3 작업 폴더 넘기기 (직접 세션)

Worker 작업 폴더는 `.worktrees/<id>`·브랜치 `<id>`다. 세션 작업 폴더를 아래 순서로 찾는다: `.worktrees/<id>`(spec_backed 세션), `.worktrees/.qf/<세션 ID 앞 8자>`(quick_fix 세션).

| 찾은 것 | 처리 |
| --- | --- |
| 없음, 또는 미커밋 변경이 없고 HEAD가 그 base 끝과 같음 | quick_fix 폴더라면 지운다. Worker는 새로 디스패치한다 |
| `.worktrees/<id>`에 작업이 있음 | 옮기지 않는다. 넘김 기록에 식별(실경로·브랜치·HEAD·base)을 적는다 |
| `.worktrees/.qf/<8자>`에 커밋이나 미커밋 변경이 있음 | `git worktree move`로 `.worktrees/<id>`에 옮기고 브랜치를 `<id>`로 만든다. 미커밋 변경은 그대로 따라간다. 식별을 넘김 기록에 적는다 |
| 옮길 자리(`.worktrees/<id>` 또는 브랜치 `<id>`)에 다른 것이 있음 | `worktree_target_occupied`로 거절한다 |

- 디스패치는 넘김 기록의 식별과 실제 작업 폴더가 맞으면 그 폴더를 채택한다. 이때 `removeIfDiscardable`·잔재 처분으로 보내지 않는다(예: 기존 잔재 채택 식별 경로 재사용). 식별이 다르면 기존 잔재 규칙으로 간다.
- 결정 — 세션 폴더를 Worker 자리로 옮긴다 (대안: Worker attempt가 세션 폴더 경로를 그대로 쓰기; 이유: Worker의 작업 폴더·브랜치·정리 규칙이 모두 `<id>` 이름을 전제한다).

### 3.4 Worker 첫 attempt의 맥락

- 넘김 기록이 있는 대기 항목의 첫 디스패치는 이슈 실행 설정(`resolveDispatchSettings`)을 따른다. 직접 세션의 모델·effort는 복사하지 않는다.
- 러너가 claude이고 그 세션을 fork할 수 있으면(`qualifySessionFork`) fork로 연다. fork할 수 없으면 새 세션으로 열고, 프롬프트 앞에 `## 이전 세션 인계` 블록(세션 참조·작업 폴더 상태·마지막 커밋)을 넣는다.
- 결정 — 사람 세션은 resume하지 않고 fork한다 (대안: `--resume`으로 같은 대화를 잇기; 이유: 사람 대화 기록에 Worker가 쓰지 않게 하는 선례(검증 수리·외부 작업 완료)를 따른다).
- 넘김 기록은 첫 디스패치가 시작되면 소비된다. 같은 Bead의 다음 새 디스패치에는 실리지 않는다.

### 3.5 카드 문법·모니터

- 두 버튼 모두 슬롯 6 foot의 `.op-btn`이다. 직접 세션 타일에서는 `[마무리]` · `[워커로 이어가기]` 순서, 세션 레인 행에서는 기존 짝 자리(`pair_anchor`)를 쓴다. 카드 헤더 문법 스펙의 슬롯 6 행과 UI-lxxf 정정 아래에 정정 문단을 단다.
- 모니터는 같은 재료와 같은 op로 같은 버튼을 단다. 의도된 차이 표에는 행을 더하지 않는다.
- 거절 이유는 기존 토스트 경로로 한국어 한 줄로 보인다(예: `세션이 아직 열려 있습니다`, `작업 폴더 자리가 이미 쓰이고 있습니다`).

## 4. 오류 처리

- 생존이 `unverified`이거나 hub가 응답하지 않으면 넘기지 않는다. 잘못 넘기면 두 세션이 같은 Bead에 쓰게 된다.
- 넘김 쓰기가 중간에 실패하면 카드에 실패 단계를 보이고, 다시 누르면 남은 단계부터 이어간다. Bead가 `open`인데 대기열에 없는 상태가 남으면 일반 후보 카드로 보이고 `대기로 ↴`로도 복구할 수 있다.
- `git worktree move`가 실패하면 Bead·대기열을 건드리지 않고 거절한다.
- 서버가 재시작돼도 넘김 기록은 대기 항목과 함께 저장소에 남는다.

## 5. 테스트

| 수락 기준 | 검증 | 구현 전 실패 이유 |
| --- | --- | --- |
| 닫힌 claude 직접 세션의 클릭이 영수증·`open`·대기 배치·넘김 기록을 쓴다 | `server/ws/worker-handlers.session-handoff.test.js` | op가 없다 |
| `live`·`unverified`·hub 오류면 아무것도 쓰지 않는다 | 같은 파일 | op가 없다 |
| 같은 세션의 `[마무리]`와 넘김이 동시에 돌지 않는다 | 같은 파일 | 공유 `in_flight`가 없다 |
| 작업이 있는 `.qf` 폴더가 `.worktrees/<id>`로 옮겨지고 미커밋 변경이 남는다 | `server/worker/worktree.integration.test.js` 새 케이스 | 옮기는 함수가 없다 |
| 자리가 차 있으면 `worktree_target_occupied`로 거절한다 | 같은 파일 | 옮기는 함수가 없다 |
| 넘김 기록이 있는 디스패치가 식별이 맞는 폴더를 채택하고 버리지 않는다 | `server/worker/scheduler` 디스패치 테스트 | 지금은 `removeIfDiscardable`로 간다 |
| fork 가능하면 fork, 아니면 `## 이전 세션 인계` 블록 | 같은 테스트 | 넘김 기록을 읽지 않는다 |
| `session_exited` 세션 레인 행에 `[워커로 이어가기]`가 서고, `worker-ineligible`이면 서지 않는다 | `app/views/worker/tile-resolve.test.js` | `session_exited` 분기가 빈 값을 돌려준다 |
| 그 클릭의 resume이 headless로 돌고 Bead `exec_lane`은 그대로다 | `server/worker/scheduler` resume 테스트 | `exec_override.exec`가 없다 |
| 직접 세션 타일에 `[마무리]` 뒤 버튼이 서고 모니터도 같다 | `running-grid.test.js`, `app/views/monitor/card-parity.test.js` | 버튼이 없다 |
| ✕ 철회·폐기한 세션 레인 창 처분은 그대로다 | 기존 scheduler 테스트(보존 확인) | — |

## 6. 결정 (ADR 후보)

- 닫힌 세션(직접 세션과 `session_exited` 세션 레인 창)을 Worker에 넘기는 일은 사람의 클릭으로만 일어나고, 그 클릭이 넘김 승인이다. 서버는 클릭 때 생존을 다시 확인해 닫혔을 때만 넘기고, 세션 작업 폴더를 Worker 자리로 옮겨 잇는다. 되돌리려면 서버 op, 디스패치의 넘김 기록 채택, 작업 폴더 이동, 두 탭의 카드 판정을 함께 바꿔야 한다. 자동 인계를 택하지 않은 이유는 닫힌 터미널이 "나중에 다시 열 것"과 구별되지 않아 두 세션이 같은 Bead에 쓸 수 있기 때문이다. 자동 인계는 손이 덜 가지만 이 위험을 진다. 사람의 승인 경계와 여러 모듈의 쓰기 순서에 걸친 결정이라 한 곳의 주석으로 남기기 어렵다. `summary`: "닫힌 세션은 사람의 클릭으로만 Worker에 넘기고 클릭 때 생존을 재확인하며 세션 작업 폴더를 Worker 자리로 옮겨 잇는다" → ADR
