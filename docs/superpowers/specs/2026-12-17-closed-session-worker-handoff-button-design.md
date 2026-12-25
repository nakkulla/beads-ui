---
scope:
  - server/ws/worker-handlers.session-finish.js
  - server/ws/worker-handlers.js
  - server/ws/connection.js
  - server/ws/lane-membership.js
  - server/worker/scheduler.js
  - server/worker/worktree.js
  - server/worker/queue-store.js
  - server/worker/queue-place.js
  - server/worker/stale-work.js
  - server/worker/human-wait.js
  - server/worker/external-wait/session-resume.js
  - AGENTS.md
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

**정정(UI-kbv2).** 두 버튼을 `이어하기`와 `⋯ 다른 작업`으로 바꾼다. 메뉴에서 `Worker에 넘기기`나 `자동 실행으로 전환`을 고르면 작업 폴더·대기열·실행 방식 변경 가능성을 확인받는다. 기존 자격과 처리, 중단된 인계 복구를 유지한다.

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
- 이전 Worker attempt를 사람이 인수한 직접 세션 타일(`yielded_bead_ids`). 그 계보는 기존 이어가기 짝이 맡는다(§3.1 조건 2).

## 2. 검증된 전제

- 직접 세션 타일은 Worker attempt가 없는 `in_progress` 행에서 만들어진다. 다만 사람이 인수한 실패 attempt의 Bead(`yielded_bead_ids`)도 제외 집합에서 빠져 같은 타일이 된다 — server/worker/runnable-cache.js:549-562, app/views/worker/lane-model.js:4389-4446, server/ws/lane-membership.js:139-147
- `[마무리]`는 마지막 `session_ref` 항목이 claude이고 로컬이며 이 저장소의 사람 세션일 때만 보낸다. 판정 1단계는 `in_progress`만 통과시킨다. 세션의 저장소는 `session-hub state`의 `cwd`로 확인한다 — server/ws/worker-handlers.session-finish.js:159-185, :214-249
- Claude 세션 생존은 세션 등록부와 `procStart` 대조로 `alive`·`dead`·`unverified`를 판정하는 공용 함수가 있다 — server/worker/external-wait/session-resume.js:102, :150-160, :258-261
- 세션 레인 창이 결과 줄 없이 사라지면 base 착지가 없을 때 `session_exited`로 실패하고 `ended_by_pane_closure`를 단다. 이 표지는 실패 자동 재개를 막는다 — server/worker/scheduler.js:13142-13181, :9173
- `session_exited` 세션 레인 행에는 `tileResolveFields`가 이어가기 짝을 세우지 않는다. `worker-ineligible` Bead는 실패 행에 `[워커로 이어가기]`가 없다 — app/views/worker/tile-resolve.js:786-799
- 실행 방식(세션 레인·headless)은 디스패치 때 Bead 스냅숏에서 다시 정한다. 실패 자동 재개는 현재 Bead와 직전 attempt의 실행 방식이 다르면 거절한다 — server/worker/scheduler.js:1970-1978, :26041-26052, :36303-36314
- 세션 ID가 없는 attempt의 기본 재개는 `no_session_id`로 거절된다 — server/worker/scheduler.js:33823-33830 (`resolveContinuationForAttempt`)
- 새 디스패치는 `.worktrees/<id>`에 `git worktree add -B <id> … <base>`를 쓴다. 그 전에 같은 자리의 기존 폴더는 `removeIfDiscardable` 또는 잔재 처분으로 간다. 잔재 채택은 경로·브랜치·브랜치 HEAD·상태 다이제스트를 모두 대조하고(`staleResidueIntact`), 채택한 디스패치는 Worker 점유를 건너뛴다 — server/worker/worktree.js:906-914, server/worker/scheduler.js:25682-25732, :26129-26136, server/worker/stale-work.js:60
- 기존 배치 API는 직접 세션 인계 기록과 대기 항목을 연결하지 않고 성공 직후 실행을 요청한다 — server/worker/queue-place.js:517 (`placeBeadInQueue`)
- 사람 보류(human wait)는 같은 Bead 잠금 키로 상태·소유자 유지를 확인한 뒤 완료한다 — server/worker/human-wait.js:1, :244
- 세션 소유 quick_fix 구현은 `.worktrees/.qf/<세션 ID 앞 8자>`에서 한다 — dotfiles `src/shared/skills/flow/workflow/references/execution-quick-fix.md:48`
- 서버가 quick_fix 넘김 본문을 `judgeQuickFixHandoff`로 판정하고, 누락이 없으면 `worker@<digest>` 영수증을 직접 쓰는 선례가 있다 — server/worker/repo-operation-coordinator.js:1960-1989
- Worker가 Bead의 `session_ref` 대화를 fork해 잇고, 공급자가 다르면 거절하는 선례가 있다 — server/worker/scheduler.js:29902-29954 (`launchExternalWaitSession`)
- 현재 유효한 ADR `UI-teg1-2`는 `UI-c45p-2`를 대체하고 배치안 적용 규칙을 `UI-teg1`로 분리했다. 세션 조작은 `UI-mpuol` 승계 조항을 유지한다. 그 승계분은 직접 세션 타일의 조작을 `[마무리]` 하나로 정하고 서버의 Bead 쓰기를 갖지 않는다고 하며(:733-754), `session_exited`의 재개를 `↻ 이어하기` 하나로 정한다(:1275-1297) — docs/adr/UI-teg1-2-quickfix-deploy-wait.md:21-23, docs/adr/history/UI-mpuol-session-pr-intent-and-verify-repair.md:733-754, :1275-1297
- 미확인: 등록부가 `~/.claude/sessions`만 보므로 다른 `CLAUDE_CONFIG_DIR`(cswap 계정)로 뜬 세션은 등록이 없어 `dead`로 읽힐 수 있다. §3.1에서 두 관측이 모두 닫힘일 때만 넘긴다.

## 3. 설계

### 3.1 직접 세션 타일의 `[워커로 이어가기]`

- **표시**: 직접 세션 타일 슬롯 6 foot에 `[마무리]` 바로 뒤에 둔다. 조건은 `[마무리]`와 같고(claude·로컬), 아래 조건 2·3을 화면 재료로도 확인한다. 생존은 그리기 때 판정하지 않는다.
  - 결정 — 생존 판정은 클릭 때 한다 (대안: 서버가 주기적으로 생존을 투영해 닫힌 타일에만 버튼; 이유: 모든 직접 세션 타일을 계속 조회하는 비용이 들고, 넘김 직전 재판정은 어차피 필요하다).
- **서버 op** `session-worker-handoff { root_dir, bead_id }`. 처음 쓰기 전에 아래를 모두 확인한다. 하나라도 실패하면 아무것도 쓰지 않고 이유를 돌려준다.
  1. 끝나지 않은 인계 기록(§3.2)이 있으면 그 기록을 이어간다. 없으면 Bead가 `in_progress`인 직접 세션 타일이어야 한다(`[마무리]` 1단계와 같은 판정). 기록을 이어갈 때도 2~7을 클릭마다 다시 확인하고, 끝난 단계만 건너뛴다.
  2. 이 Bead에 종단이 아닌 Worker attempt, 사람이 인수한 실패 attempt, 이 인계 기록에 연결되지 않은 대기열 자리가 없다. 있으면 `prior_attempt_present`로 거절한다.
  3. 최신 Bead 라벨에 `worker-ineligible`이 없다. 이 클릭은 사람이 Bead를 대기열에 넣는 것과 같은 배치 권한이다. 승인 키를 새로 쓰지 않으며, spec_backed·quick_fix 모두 입장은 기존 Worker 입장 규칙이 판정한다.
  4. 같은 Bead에 진행 중인 사람 보류 요청이 없다. 같은 Bead 잠금 키(`beadDeferLockKey`)를 잡고 판정하며, 잡은 채로 처음 쓰기까지 간다.
  5. 세션이 이 저장소의 사람 세션이다(`[마무리]` 3단계 재사용).
  6. 세션이 닫혔다. 등록부 판정이 `dead`이고 `session-hub state`도 살아 있는 창이 없다고 답해야 한다. `alive`·`unverified`·조회 오류면 `session_open` 또는 `session_unverified`로 거절한다.
  7. 작업 폴더를 넘길 수 있다(§3.3).
- **같은 세션의 동시 클릭**: `[마무리]`의 `in_flight` 집합을 같이 쓴다. 한 세션에는 한 번에 하나의 전송이나 넘김만 돈다.
- 결정 — 버튼을 누르는 것이 넘김 승인이다 (대안: 확인 대화상자를 하나 더 띄우기; 이유: 생존을 재판정한 뒤에만 쓰고, 넘긴 뒤에도 Worker 카드의 ✕·폐기로 되돌릴 수 있다).

### 3.2 인계 기록과 쓰기 순서

넘김은 여러 저장소(Bead·git·대기열)에 쓰므로, 큐 저장소에 인계 기록을 먼저 남기고 단계를 하나씩 기록하며 진행한다.

1. **기록 생성**: 큐 저장소에 `session_handoffs[<bead_id>] = { provider, session_id, route, worktree_plan, steps: [], created_at }`를 쓴다. 이후 단계는 이 기록을 읽고, 끝난 단계는 건너뛴다.
2. **영수증**(quick_fix, 유효한 `quick_fix_review`가 없을 때): `judgeQuickFixHandoff`가 누락 없이 통과하면 `worker@<digest>`를 쓰고 다시 읽는다. 누락이 있으면 `handoff_unreviewed:<누락>`으로 멈추고 기록은 남긴다.
3. **작업 폴더 넘기기**(§3.3). 결과 식별을 기록에 적는다.
4. **Bead를 `open`으로**: `session_ref`는 남긴다(표시 전용이고 fork 출처다). 세션의 점유를 먼저 풀고 배치한다(손으로 넘길 때의 순서와 같다).
5. **배치**: 배치 API가 대기 항목과 인계 기록의 연결(`handoff: <bead_id>`)을 같은 저장 연산에서 쓴다. 자리 이동·재배치는 연결을 보존한다. 자리는 배치 추천을 따르고, 추천이 없으면 병렬 끝이다.

- 단계가 실패하면 앞 단계를 되돌리지 않는다. 기록은 남고, 카드는 기록에서 그려져 `[워커로 이어가기]`가 다시 선다(Bead가 이미 `open`이어도 기록이 끝나지 않았으면 그린다). 다시 누르면 남은 단계부터 이어간다. 서버 재시작 뒤에도 같다.
- 기록은 그 대기 항목으로 시작한 첫 attempt가 사전기록될 때 그 attempt에 옮겨 적고 지운다.
- 기록은 다음 때 버린다(작업 폴더·Bead는 건드리지 않는다): 사람이 ✕나 대기열 비우기로 연결된 대기 항목을 뺄 때, 클릭 때 세션이 다시 살아 있음을 볼 때(`session_open`으로 거절하며 버린다), 투영 때 Bead가 닫혔거나 다른 세션·Worker attempt가 이 기록 밖에서 Bead를 잡았을 때.

### 3.3 작업 폴더 넘기기 (직접 세션)

Worker 작업 폴더는 `.worktrees/<id>`·브랜치 `<id>`다. route가 원본 후보를 정한다: spec_backed는 `.worktrees/<id>`, quick_fix는 `.worktrees/.qf/<세션 ID 앞 8자>`. 후보는 git에 등록된 작업 폴더여야 한다.

| 찾은 것 | 처리 |
| --- | --- |
| 후보 없음, 또는 미커밋·미추적 변경이 없고 HEAD가 그 base 끝과 같음 | quick_fix 폴더는 이 세션이 잡은 `in_progress` Bead가 이것 하나일 때만 지운다. 아니면 그대로 둔다. Worker는 새로 디스패치한다 |
| spec_backed `.worktrees/<id>`에 작업이 있음 | 옮기지 않는다. 전체 식별을 기록한다 |
| quick_fix `.qf/<8자>`에 커밋이나 미커밋·미추적 변경이 있고, 이 세션이 잡은 `in_progress` Bead가 이것 하나 | `git worktree move`로 `.worktrees/<id>`에 옮기고 브랜치를 `<id>`로 만든다. 미커밋 변경은 따라간다. 전체 식별을 기록한다 |
| 같은 세션이 다른 `in_progress` Bead도 잡고 있음, 또는 `.worktrees/<id>`와 `.qf`에 둘 다 작업이 있음 | 이동·삭제 전에 `worktree_owner_ambiguous`로 거절한다 |
| 옮길 자리(`.worktrees/<id>` 또는 브랜치 `<id>`)에 다른 것이 있음 | `worktree_target_occupied`로 거절한다 |

- 전체 식별은 기존 잔재 식별과 같다: 실경로·브랜치·브랜치 HEAD·base·미커밋 상태 다이제스트.
- **채택**: 인계 기록이 연결된 디스패치는 기존 잔재 채택 경로로 폴더를 받는다. `staleResidueIntact`의 전체 대조와 외부 PR·원격 브랜치 소유 검사를 그대로 거친다. 식별이 다르면(클릭 뒤 내용이 바뀜) 기존 잔재 규칙으로 간다.
- 기존 잔재 채택과 다른 점 둘: 첫 실행은 정상 Worker 점유(`in_progress` 쓰기와 다시 읽기)를 거친다. 기동 전·기동 실패 때 채택한 폴더를 지우지 않고 보존한다.
- 결정 — 세션 폴더를 Worker 자리로 옮긴다 (대안: Worker attempt가 세션 폴더 경로를 그대로 쓰기; 이유: Worker의 작업 폴더·브랜치·정리 규칙이 모두 `<id>` 이름을 전제한다).

### 3.4 Worker 첫 attempt의 맥락 (직접 세션)

- 이슈 실행 설정(`resolveDispatchSettings`)을 따른다. 직접 세션의 모델·effort는 복사하지 않는다.
- 실행 러너가 claude이고 그 세션을 fork할 수 있으면(`qualifySessionFork`) fork로 연다. 러너가 다르거나 fork할 수 없으면 새 세션으로 열고, 프롬프트 앞에 `## 이전 세션 인계` 블록(세션 참조·작업 폴더 상태·마지막 커밋)을 넣는다.
- 결정 — 사람 세션은 resume하지 않고 fork한다 (대안: `--resume`으로 같은 대화를 잇기; 이유: 사람 대화 기록에 Worker가 쓰지 않게 하는 선례(외부 작업 완료 인계)를 따른다).

### 3.5 세션 레인 `session_exited` 행의 `[워커로 이어가기]`

- **표시**: 결과 줄 없이 닫힌 `session_exited` 세션 레인 행에 기존 `↻ 이어하기`를 두고, 슬롯 6에 `[워커로 이어가기]`를 더한다. 유무는 `tileResolveFields` 하나가 정한다. `worker-ineligible` Bead에는 서지 않는다.
- **클릭**: 기존 `worker-attempt-resume`에 `exec_override: { exec: 'worker' }`를 싣는다. 서버는 최신 Bead 라벨에 `worker-ineligible`이 없고, 대상 attempt가 `exec: 'session'`·`failed`·cause `session_exited`일 때만 이 지정을 받는다. 다른 attempt에 실린 지정은 `exec_override_refused`로 거절한다.
- 새 attempt는 같은 작업 폴더에서 headless로 돈다. 세션 ID가 있고 러너가 같으면 `--resume`으로 잇는다(Worker가 연 세션이다). 세션 ID가 없으면 같은 작업 폴더에서 새 headless 세션을 열고 `## 이전 세션 인계` 블록을 넣는다(`no_session_id`로 거절하지 않는다).
- **계보의 실행 방식**: 지정으로 시작한 attempt는 `exec_origin: 'handoff'`를 단다. 같은 계보의 실패 자동 재개(`checkFailureResumeLaunch`)와 재시도에서 새 디스패치로 넘어가는 경로는 Bead `exec_lane` 대신 계보의 실행 방식을 쓴다. 재시도 원점·횟수·한도는 기존대로 이어진다. 계보 밖의 새 디스패치는 Bead 설정을 따른다. 어느 경우든 최신 라벨에 `worker-ineligible`이 생기면 headless로 돌지 않는다.
  - 결정 — headless 지정은 그 계보에만 적용하고 Bead의 `exec_lane`은 바꾸지 않는다 (대안: `세션 권장` 칩을 Worker로 바꾸기; 이유: 사용자가 칩으로 고른 실행 방식은 다음 새 디스패치에도 남아야 한다).
- 세션 레인 스펙 §4.5의 "`session_exited`는 클릭 전용"은 유지하고, 클릭 경로가 둘(`↻ 이어하기`·`[워커로 이어가기]`)이 된다. 같은 PR에서 그 스펙 §4.5에 정정 문단을 단다.

### 3.6 카드 문법·모니터

- 두 버튼 모두 슬롯 6 foot의 `.op-btn`이다. 직접 세션 타일에서는 `[마무리]` · `[워커로 이어가기]` 순서이고, 세션 레인 행은 기존 짝 자리(`pair_anchor`)를 쓴다. 카드 헤더 문법 스펙의 슬롯 6 행과 UI-lxxf 정정 아래에 정정 문단을 단다.
- 모니터는 같은 재료와 같은 op로 같은 버튼을 단다. 의도된 차이 표에는 행을 더하지 않는다.
- 거절 이유는 기존 토스트 경로로 한국어 한 줄로 보인다(예: `세션이 아직 열려 있습니다`, `작업 폴더 자리가 이미 쓰이고 있습니다`).

## 4. 오류 처리

- 생존이 `unverified`이거나 hub가 응답하지 않으면 넘기지 않는다. 잘못 넘기면 두 세션이 같은 Bead에 쓴다.
- 단계 실패·응답 유실·서버 재시작은 §3.2의 인계 기록으로 이어간다. 기록은 끝나거나 대기 항목과 함께 지워질 때까지 남는다.
- `git worktree move`가 실패하면 Bead·대기열을 건드리지 않고 그 단계에서 멈춘다.

## 5. 테스트

| 수락 기준 | 검증 | 구현 전 실패 이유 |
| --- | --- | --- |
| 닫힌 claude 직접 세션의 클릭이 기록→영수증→폴더→`open`→배치(연결 포함) 순서로 쓴다 | `server/ws/worker-handlers.session-handoff.test.js` | op가 없다 |
| `alive`·`unverified`·hub 오류면 아무것도 쓰지 않는다 | 같은 파일 | op가 없다 |
| 인수한 실패 attempt·연결 없는 대기 자리·`worker-ineligible`·진행 중 사람 보류면 쓰기 전에 거절한다 | 같은 파일 | op가 없다 |
| 같은 세션의 `[마무리]`와 넘김이 동시에 돌지 않는다 | 같은 파일 | 공유 `in_flight`가 없다 |
| `open` 직후 배치 실패·서버 재시작 뒤 재클릭이 남은 단계만 실행한다 | 같은 파일 | 인계 기록이 없다 |
| 작업이 있는 `.qf` 폴더가 `.worktrees/<id>`로 옮겨지고 미커밋 변경이 남는다 | `server/worker/worktree.integration.test.js` 새 케이스 | 옮기는 함수가 없다 |
| 같은 세션의 다른 Bead가 있거나 두 후보에 작업이 있으면 이동·삭제 없이 거절한다. 자리가 차 있으면 `worktree_target_occupied` | 같은 파일 | 옮기는 함수가 없다 |
| 대기 항목의 자리 이동·재배치 뒤에도 연결이 남고, 첫 attempt 사전기록에서 소비된다 | `server/worker/queue-store` 테스트 | 연결 필드가 없다 |
| 연결된 디스패치가 전체 식별이 맞는 폴더를 채택하고, 클릭 뒤 미커밋 내용만 바뀌면 채택하지 않는다 | `server/worker/scheduler` 디스패치 테스트 | 지금은 `removeIfDiscardable`로 간다 |
| 채택한 첫 실행이 Worker 점유를 쓰고, 기동 실패 때 폴더가 보존된다 | 같은 테스트 | 잔재 채택은 점유를 건너뛰고 일반 실패는 폴더를 지운다 |
| fork 가능하면 fork, 아니면 `## 이전 세션 인계` 블록 | 같은 테스트 | 인계 기록을 읽지 않는다 |
| `session_exited` 세션 레인 행에 버튼이 서고 `worker-ineligible`이면 서지 않는다 | `app/views/worker/tile-resolve.test.js` | `session_exited` 분기가 빈 값을 돌려준다 |
| 지정 resume이 headless로 돌고 Bead `exec_lane`은 그대로다. 세션 ID가 없어도 새 headless 세션으로 연다 | `server/worker/scheduler` resume 테스트 | `exec_override.exec`가 없다 |
| 허용되지 않은 attempt의 지정과 최신 `worker-ineligible`은 거절된다 | 같은 테스트 | 지정 검사가 없다 |
| 지정 계보의 실패 자동 재개·재시도 디스패치가 headless를 유지하고 횟수를 잇는다. 계보 밖 새 디스패치는 Bead 설정을 따른다 | 같은 테스트 | `exec_origin`이 없다 |
| 직접 세션 타일에 `[마무리]` 뒤 버튼이 서고 모니터도 같다 | `running-grid.test.js`, `app/views/monitor/card-parity.test.js` | 버튼이 없다 |
| 기록을 이어가는 재클릭도 생존을 다시 확인해, 세션이 살아 있으면 쓰지 않고 기록을 버린다 | `server/ws/worker-handlers.session-handoff.test.js` | 인계 기록이 없다 |
| ✕·대기열 비우기·Bead 닫힘·다른 점유가 기록을 버리고 폴더·Bead는 건드리지 않는다 | `server/worker/queue-store` 테스트 | 인계 기록이 없다 |
| 새 ADR이 UI-teg1-2의 결정과 나머지 승계 조항을 잇고, `AGENTS.md`의 승계 조항 인용 두 곳이 새 ADR을 가리킨다 | `check-adr-candidates.py`, `adr-index.py` | 새 ADR이 없다 |
| ✕ 철회·폐기한 세션 레인 창 처분은 그대로다 | 기존 scheduler 테스트(보존 확인) | — |

## 6. 결정 (ADR 후보)

- 전제: ADR UI-teg1-2 — 승계 조항 중 직접 세션 조작과 `session_exited` 재개 경로만 아래 후보로 바꾸고, 그 ADR의 직접 반영 배포 대기 결정과 `UI-teg1`의 배치안 적용 규칙, 자동 재개 금지·나머지 승계 조항은 새 ADR이 그대로 잇는다. `AGENTS.md`가 "ADR UI-teg1-2의 승계 조항"으로 가리키는 두 곳은 새 ADR로 바꾼다.
- 1. 닫힌 세션(직접 세션과 `session_exited` 세션 레인 창)을 Worker에 넘기는 일은 사람의 클릭으로만 일어나고, 그 클릭이 넘김 승인이다. 서버는 클릭 때 생존을 다시 확인해 닫혔을 때만 넘긴다. 이로써 직접 세션 타일은 `[마무리]`와 `[워커로 이어가기]` 두 조작을 갖고 서버는 넘김에 필요한 Bead 쓰기를 하며, `session_exited`는 `↻ 이어하기`와 headless 이어가기 두 클릭 경로를 갖는다. 되돌리려면 서버 op와 인계 기록, 디스패치의 채택, 두 탭의 카드 판정을 함께 바꿔야 한다. 자동 인계를 택하지 않은 이유는 닫힌 터미널이 "나중에 다시 열 것"과 구별되지 않아 두 세션이 같은 Bead에 쓸 수 있기 때문이다. 자동 인계는 손이 덜 가지만 이 위험을 진다. 사람의 승인 경계와 여러 모듈의 쓰기 순서에 걸친 결정이라 한 곳의 주석으로 남기기 어렵다. `summary`: "닫힌 세션은 사람의 클릭으로만 Worker에 넘기고 클릭 때 생존을 재확인하며, 직접 세션 타일은 마무리와 워커 이어가기를, session_exited는 두 클릭 재개 경로를 갖는다" → ADR, supersede UI-teg1-2
- 2. 세션 작업 폴더를 Worker 자리(`.worktrees/<id>`)로 옮기는 방식(§3.3). 기본 제외(구현 선택·운영 세부)에 해당하고 §3.3의 소유 규칙과 코드가 정본이다. → ADR 아님
