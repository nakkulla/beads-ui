---
scope:
  - server/routes/agy-usage.js
  - server/routes/agy-usage.test.js
  - server/routes/account-login.js
  - server/routes/account-login.test.js
  - app/views/usage-meter.js
  - app/views/usage-meter.test.js
  - docs/adr/
---

# agy 비활성 계정 재로그인의 복귀 지점 기록과 복귀

Bead: `UI-lruxt` · 경로 `spec_backed` · 2026-12-05 · 출처 `UI-0nk1k`

## 1. 목표

UI-0nk1k는 사용량 [관리]에서 agy의 활성이 아닌 계정도 다시 로그인하게 한다. agy 자격은 머신에 한 자리라, 그 로그인은 활성 계정을 잠시 바꾼 뒤 원래 계정으로 돌아와야 한다. UI-0nk1k는 돌아오는 단계를 `agy-auth switch <원래 자리>`로 적었지만, 지금 `switch`는 저장하지 않은 로그인을 지키는 수동 전환용이라 이 복귀를 할 수 없다. 대상과 다른 이메일로 로그인한 경우 그 계정에 저장 자리가 없으면 `active_unsaved`로 거부하고, 저장 자리가 있으면 확인되지 않은 로그인으로 그 자리를 덮어쓴다.

이 스펙은 다음을 정한다.

1. dotfiles `agy-auth`에 재로그인 전용 "복귀 지점 기록"(`checkpoint`)과 "복귀"(`restore`)를 더한다. 복귀는 지금 로그인을 어디에도 저장하지 않고 기록해 둔 원래 자리로 되돌린다.
2. beads-ui 서버가 로그인 도중 재시작되면(배포 때마다 일어남), 다음 시작 정리가 죽은 서버의 복귀 기록을 찾아 원래 계정으로 되돌린다.

일반 `switch`의 보호(`active_unsaved` 거부, 되돌려 저장)는 그대로 둔다.

사용자 결정(2026-12-05, 질문 도구 답): 복귀 수단은 "복귀 지점 기록"으로 한다. 검토한 다른 두 안은 다음과 같다.
- `switch --discard-active` 옵션 하나만 더하는 안: 중간에 끊기면 사람이 직접 고쳐야 한다.
- 잠금을 쥔 채 전 과정을 감싸는 `agy-auth relogin` 명령: beads-ui 로그인 창 처리를 크게 바꿔야 한다.

비목표:
- [관리] 버튼, 비활성 재로그인의 호출 순서와 신원 확인, 화면 문구 — UI-0nk1k
- Claude·Codex 재로그인 — UI-0nk1k
- Worker 자동 재로그인 — UI-s4g1
- 복귀 대기 중 Worker의 agy 실행 차단(§3.4 결정)

## 2. 검증된 전제

base: beads-ui `cbe6fbfdea4be5d85d83317cf57194398a08582e`, dotfiles `7fccf7be98573eefa106714290b4bc4150b7c4e5`

dotfiles `src/shell/bin/agy-auth`(설치본 `~/bin/agy-auth`와 바이트 같음 — `cmp` 실행):

- `switch`는 활성 계정의 저장 자리가 없으면 `active_unsaved`로 거부한다 — `src/shell/bin/agy-auth:436-438`
- `switch`는 교체 전에 활성 값을 그 계정의 자리에 덮어쓴다(되돌려 저장) — `src/shell/bin/agy-auth:439-443`
- 활성 항목이 없으면(로그아웃 상태) 되돌려 저장 없이 교체한다 — `src/shell/bin/agy-auth:432-434`
- `save NAME`은 자리 `NAME`에 원래 있던 계정이 무엇이든 덮어쓰고, 같은 계정의 다른 이름 자리만 거부한다 — `src/shell/bin/agy-auth:358-361`
- 모든 자격 변경은 agy 잠금의 배타 잠금을 한 번 시도하고, 못 잡으면 `busy`(75)다 — `src/shell/bin/agy-auth:214-225`
- `capabilities`는 `save`·`switch`·`remove` 셋이다 — `src/shell/bin/agy-auth:34`
- 상태 폴더는 `~/.local/state/dotfiles/agy-auth`다 — `src/shell/bin/agy-auth:47`
- `/logout` 뒤에도 미리 보관한 첫 계정 사본으로 재로그인 없이 돌아갈 수 있었다(2026-12-03 실제 계정 확인) — `docs/agents/agy-runtime.md:82`, dotfiles-83usw notes

beads-ui:

- agy 로그인은 `agy-auth exec-locked`로 연 창에서 하고, 성공하면 창을 닫은 뒤 추가 모드에서만 `save`를 부른다 — `server/routes/account-login.js:2146-2160`
- 로그인 세션은 시작부터 끝까지 agy 자격 변경 표지를 쥐고, 표지가 서 있는 동안 Worker와 대화 창은 agy를 새로 띄우지 않는다 — `server/routes/account-login.js:2229-2258`, `server/worker/scheduler.js:5108-5110`, `server/worker/tmux-launcher.js:1203-1205`
- 표지는 프로세스 메모리의 값 하나다 — `server/worker/agy-model-list.js:340-359`
- 시작 정리는 소유 서버 프로세스가 죽은 잔재(그 서버의 tmux 세션 포함)만 지우고, 이 프로세스와 살아 있는 서버의 것은 남긴다 — `server/routes/account-login.js:2617-2656`
- 시작 정리는 `listen` 콜백에서 기다리지 않고 부르며, 그 뒤 같은 콜백이 Worker 기동으로 이어진다 — `server/index.js:395`, `:429`
- `agy-auth list --json`의 해석은 알려진 `capabilities` 키 셋만 고른다 — `server/routes/agy-usage.js:105-151`
- 서버는 `PATH` 다음 `~/.local/bin`에서 `agy-auth`를 찾는다 — `server/routes/account-login.js:525-548`
- `agy-auth`가 낸 오류 코드는 그대로 응답의 `error`가 되고(`server/routes/agy-usage.js:580-601`), 화면은 모르는 코드를 전환이면 `전환 실패 — <코드>`, 삭제면 `삭제 실패 — <코드>`로만 보인다 — `app/views/usage-meter.js:1120-1127`, `:218-250`
- 목록 해석이 실패하면 `NO_CAPABILITIES`(셋 다 거짓)를 쓴다 — `server/routes/agy-usage.js:58-62`, `:273`
- 잠금 `busy` 재시도는 `LOCK_RETRY_MS`·`LOCK_RETRY_LIMIT` 간격·횟수로 한다 — `server/routes/account-login.js:175-176`, `:2207-2218`
- 자격 변경 표지가 서 있으면 모델 목록 재조회는 바로 거짓으로 끝나고, `invalidate()`는 목록을 지운 뒤 그 재조회를 부른다. 그래서 기존 자격 변경은 모두 표지를 놓은 뒤 보관값을 버린다 — `server/worker/agy-model-list.js:660-663`, `:840-843`, `server/routes/account-login.js:2158-2159`, `server/routes/agy-usage.js:567-572`
- 서버는 `listen` 전에 agy 모델 목록 읽기(`agy models`)를 이미 시작한다 — `server/index.js:213`
- `switch`는 대상이 이미 활성 계정의 자리면 교체하지 않고, 되돌리기 실패에는 `restore_failed`와 `_backup-` 항목을 쓴다 — `src/shell/bin/agy-auth:445-447`, `:398-415`
- 한도 자동 전환은 `switch` 실패를 로그만 남기고 전환 없음으로 끝낸다 — `server/worker/scheduler.js:5250-5253`
- 자격 변경 표지를 잡으면 세대 값이 오르고, 스케줄러는 실행을 띄우기 전에 잡은 세대와 지금 세대를 비교한다. 서버 시작 때는 그 전에 잡은 세대가 없다 — `server/worker/agy-model-list.js:340-346`, `server/worker/scheduler.js:18598-18603`

## 3. 설계

### 3.1 dotfiles `agy-auth`: 복귀 지점 기록과 복귀

- 결정: 복귀는 새 명령 두 개 `checkpoint`·`restore`가 맡는다. 둘 다 호출자가 준 `--owner`(소유자 표지) 문자열에 묶인다 (대안: `switch --discard-active`; 이유: 기록이 디스크에 남아야 서버 재시작 뒤 자동 복귀가 가능하다. 또한 일반 `switch`에 보호를 끄는 옵션을 두지 않아야 수동 전환에서 실수로 로그인을 잃지 않는다).
- `agy-auth checkpoint --owner OWNER [--json]`:
  - 동작: 배타 잠금 → 이미 기록이 있으면 `restore_pending`(종료 코드 2)이다. 활성 항목이 없거나 읽을 수 없으면 `not_signed_in`이다. 활성 계정의 자리가 없으면 `active_unsaved`다. 이 셋 모두 아무것도 쓰지 않는다.
  - 셋 다 통과하면 활성 값을 그 계정의 자리에 되돌려 저장한다(쓰고 다시 읽어 대조). 이어서 복귀 기록 `checkpoint.json`(`slot`·`account`·`owner`·`created_at`, 0600)을 상태 폴더에 쓴다.
  - 되돌려 저장이 실패하면 기록을 쓰지 않는다.
  - 출력은 `{ok, checkpoint: {slot, account, owner, created_at}}`이다.
- `agy-auth restore --owner OWNER [--json]`:
  - 배타 잠금 → 기록이 없으면 성공 `{ok: true, restored: null}`이다. 같은 복귀를 두 번 불러도 안전하다.
  - 기록의 `owner`가 다르면 `checkpoint_owner_mismatch`(2)이고 아무것도 바꾸지 않는다.
  - 기록한 자리의 사본을 읽어 모양과 계정(`account`)이 맞는지 확인한다. 맞지 않으면 `unknown_slot` 또는 `credential_unreadable`이고, 기록과 활성 항목을 그대로 둔다.
  - 확인을 통과하면 그 사본을 활성 항목에 쓰고 다시 읽어 대조한 뒤 기록을 지운다. 출력은 `{ok, restored: {slot, account}}`다.
  - 지금 활성 계정이 기록의 `account`와 같으면(로그인 창에서 원래 계정을 다시 고른 경우) 교체하지 않는다. 지금 값을 그 자리에 되돌려 저장하고 기록을 지운다. 같은 계정의 더 새 로그인을 옛 사본으로 덮지 않기 위해서다(`switch`의 "이미 활성인 자리"와 같은 규칙).
  - 다른 계정의 활성 로그인은 어느 자리에도 저장하지 않고, `_backup-` 항목도 만들지 않는다. 확인되지 않은 자격은 남기지 않는다.
  - 활성 항목 쓰기나 대조가 실패하면 `checkpoint_restore_failed`(stage 포함)이고 기록은 남는다. `switch` 되돌리기 실패의 기존 `restore_failed`와 다른 코드다. 다시 부르면 처음부터 같은 절차를 밟는다.
  - `/usage`는 읽지 않는다. 사본은 몇 분 전까지 활성이던 값이고, beads-ui의 실행 전 사용량 읽기가 다시 확인한다.
- 기록이 있는 동안의 다른 명령:
  - `switch`는 `restore_pending`(2)로 거부한다.
  - `remove <기록한 자리>`도 `restore_pending`으로 거부한다.
  - `save <기록한 자리>`는 활성 계정이 기록의 `account`와 같을 때만 허용하고, 다르면 `restore_pending`이다. 복귀 전까지 기록한 자리의 사본은 그 계정의 값으로만 바뀐다.
  - 그 밖의 `save`, `exec-locked`, `list`는 그대로다.
- `list --json`:
  - `capabilities.restore: true`를 더한다.
  - 최상위 `checkpoint` 키에 기록(`slot`·`account`·`owner`·`created_at`)을 넣는다. 기록이 없으면 `null`이다.
- `OWNER`는 `^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$`이고, 어긋나면 `bad_request`(2)다. `agy-auth`는 표지의 뜻을 해석하지 않는다.
- 비밀값 경계는 dotfiles 스펙 `2026-12-03-agy-auth-keychain-switch-design.md` §3.2 그대로다. 출력·오류·기록 파일에 토큰을 넣지 않는다.

### 3.2 beads-ui 소비자 계약 (UI-0nk1k가 지킴)

- UI-0nk1k의 비활성 재로그인은 다음 순서로 동작한다.
  1. 시작 때 `agy-auth checkpoint --owner bdui:<서버 pid>:<로그인 세션 id>`로 원래 활성 자리를 기록한다. 실패하면 로그인을 시작하지 않는다.
  2. 로그인한 이메일이 대상과 같을 때만 기존 `save`로 대상 자리에 저장한다.
  3. 성공·실패·취소·시간 초과와 무관하게 같은 표지로 `restore`를 부른다.
- UI-0nk1k의 결정 줄은 "활성 자리 `save`"와 "`switch <원래 자리>`"로 적혀 있다. 이 두 자리를 위의 `checkpoint`와 `restore`가 대신한다. 순서, 신원 확인, 그리고 "복귀가 실패하면 원인과 복구 명령을 보인다"는 부분은 UI-0nk1k 그대로다. 보이는 복구 명령은 `agy-auth restore --owner <표지>`다.
- 비활성 재로그인 단추는 `capabilities.restore`가 참일 때만 보인다(ADR UI-qlxsw의 "거짓인 동작은 숨김" 규칙).

### 3.3 beads-ui: 목록 해석과 시작 정리 복귀 (이 Bead)

- `parseAgyAuthList`:
  - `capabilities.restore`를 더 읽는다(참일 때만 참). 실패 답과 `NO_CAPABILITIES`의 값은 거짓이다.
  - `checkpoint`는 네 값이 모두 문자열일 때만 `{slot, account, owner, created_at}`이고, 그 밖에는 `null`이다.
  - 화면 응답의 `capabilities`에도 `restore`가 함께 실린다.
- 시작 정리(`cleanupStale`의 sweep)에 agy 복귀 단계를 더한다.
  - 불변식: sweep은 첫 `await` 전에 agy 자격 변경 표지를 잡는다. 그래서 정리와 같은 콜백에서 이어지는 Worker 기동이 복귀 판정 전에 agy를 띄우지 않는다. 표지를 잡지 못하면 agy 단계를 건너뛴다.
  - 순서: 표지를 잡은 뒤 `agy.settle()`로 이미 시작된 agy 읽기(시작 때의 `agy models`)가 끝나기를 기다리고, 목록을 읽어 복귀한다. 표지는 예외 경로를 포함해 `finally`로 먼저 놓고, 복귀에 성공했을 때만 그 뒤에 보관값을 버린다(`agy.invalidate()`). 표지를 쥔 채 버리면 재조회가 막혀 모델 목록이 다음 주기까지 비기 때문이다(기존 자격 변경과 같은 순서).
  - `agy-auth list --json`의 `checkpoint`를 읽는다. 다음 세 조건이 모두 맞을 때만 `agy-auth restore --owner <그 표지> --json`을 부른다.
    - 표지가 `bdui:<pid>:` 모양이다.
    - 그 pid가 이 프로세스가 아니다.
    - 그 pid가 기존 `ownerGone` 판정으로 죽었다.
  - 이 조건 때문에 살아 있는 다른 서버(공유 서버 옆 개발 서버)의 진행 중 로그인과, `bdui:`가 아닌 표지의 기록은 건드리지 않는다.
  - `busy`면 기존 잠금 재시도 간격으로 잠깐 다시 시도한다. 그래도 실패하면 기록을 남긴 채 로그만 쓴다. 다음 시작이 다시 시도한다.
  - 보관값 폐기는 ADR UI-qlxsw의 "성공 뒤 보관값을 버린다"를 따른다.
  - 요약에 `restored_agy`(0 또는 1)를 더한다.
  - 표지를 잡으며 세대 값이 하나 오르지만, 시작 때는 그 전에 잡은 실행 세대가 없어 막히는 실행이 없다.
- 목록을 읽지 못하거나 `agy-auth`가 없으면 아무것도 하지 않는다(fail-quiet).
- 화면: agy 계정 전환·삭제가 `restore_pending`으로 실패하면 행 문구가 원인과 복구 절차를 보인다. 예: `재로그인 복귀가 끝나지 않아 바꾸지 않음 — agy-auth list --json의 checkpoint.owner로 agy-auth restore --owner <표지> 실행`. 다른 코드의 문구는 그대로다.

### 3.4 잠금 경계와 남는 위험

- `checkpoint`·`exec-locked`·`save`·`restore`는 각자 배타 잠금을 잡는다. beads-ui 안에서는 로그인 세션이 쥔 자격 변경 표지가 단계 사이의 틈을 막는다. 그래도 beads-ui 밖에서 띄운 agy(터미널, 보조 창)가 그 틈에 공유 잠금을 쥐면 `restore`는 `busy`가 된다.
- 결정: 복귀 기록이 남아 있는 동안에도 스케줄러는 `checkpoint`를 읽어 agy 실행을 막지 않는다 (대안: 기록이 있으면 Worker agy 실행 거부; 이유: 이 상태는 밖에서 띄운 agy와 몇 초 틈이 겹칠 때만 생긴다. 막으려면 실행마다 `agy-auth list`를 읽어야 한다. 또 로그인 세션의 실패 문구가 복구 명령을 보이고, 다음 시작 정리가 다시 시도한다).
- 기록이 남아 있는 동안 한도 자동 전환은 `restore_pending` 실패로 끝나고, 기존 처리대로 로그만 남긴다. 화면 전환·삭제는 §3.3의 문구로 원인과 복구 절차를 보인다.
- 진행 중 로그인이 있는데 서버가 죽은 경우는 다음 순서로 처리된다.
  1. 다음 시작 정리가 그 서버의 tmux 세션을 닫는다(기존).
  2. 같은 정리가 복귀 기록을 되돌린다(이 스펙).
  3. 로그인 중 `/logout`된 상태, 또는 다른 계정으로 로그인된 상태 모두 원래 자리로 돌아온다.

## 4. 수용 기준과 검증 (Test scope)

새 사례는 구현보다 먼저 쓰고 base에서 실패를 확인한다.

dotfiles `tests/agy_auth_test.py`. 가짜 `security`와 임시 HOME을 쓰는 기존 하네스이며, base에는 `checkpoint`·`restore` 명령이 없어 새 사례가 모두 실패한다.

- `checkpoint`:
  - 활성 계정 자리에 최신 값이 되돌려 저장되고 기록이 생긴다.
  - 저장되지 않은 활성 계정은 `active_unsaved`, 로그아웃 상태는 `not_signed_in`, 이미 기록이 있으면 `restore_pending`이다. 이 경우 모두 기록이 없거나 그대로다.
  - 공유 잠금이 잡혀 있으면 `busy`다.
  - 잘못된 표지는 `bad_request`다.
- `restore`, Bead의 두 재현:
  - 저장 자리가 없는 다른 계정으로 로그인된 상태에서 원래 자리로 돌아오고, 그 계정은 어디에도 저장되지 않는다.
  - 저장 자리가 있는 다른 계정으로 로그인된 상태에서 원래 자리로 돌아오고, 그 다른 계정의 자리 사본은 바이트 그대로다.
- `restore`, 나머지 경로:
  - 로그아웃 상태에서 돌아온다.
  - 원래 계정으로 다시 로그인된 상태면 교체 없이 그 최신 값이 기록한 자리에 저장되고 기록이 지워진다.
  - 기록이 없으면 `restored: null`이다.
  - 표지가 다르면 `checkpoint_owner_mismatch`이고 아무것도 바뀌지 않는다.
  - 활성 항목 쓰기 실패면 `checkpoint_restore_failed`이고 기록이 남는다. 다시 부르면 성공한다.
  - 공유 잠금이면 `busy`이고 기록이 남는다.
- 기록 중 거부:
  - `switch`는 `restore_pending`이다.
  - 기록한 자리의 `remove`는 `restore_pending`이다.
  - 다른 계정으로 기록한 자리를 덮는 `save`는 `restore_pending`이다.
  - 같은 계정 `save`와 다른 자리 `save`는 성공한다.
- `list`: `capabilities.restore` 참, 기록이 있을 때와 없을 때의 `checkpoint` 값.
- 보존 확인: 기록이 없을 때 기존 `switch`의 `active_unsaved`와 되돌려 저장 사례가 그대로 통과한다(기존 사례).
- 비밀값 노출 없음: 새 사례 모두에서 표준출력·표준오류·기록 파일·가짜 `security` argv에 토큰 문자열이 없다.
- 집중 검증은 `.venv/bin/python -m pytest tests/agy_auth_test.py -q`, 저장소 기본 검증은 `scripts/run-tests.sh --tier required`다.

beads-ui:

- `server/routes/agy-usage.test.js`:
  - `capabilities.restore`와 `checkpoint`를 읽는 사례.
  - 키가 없거나 모양이 틀리면 거짓·`null`인 사례.
  - base 해석은 이 키를 버려 실패한다.
- `server/routes/account-login.test.js`:
  - 다음 경우마다 `restore --owner <표지>`를 부르는지, 부르지 않는지 확인한다.

    | 기록 | 부르는가 |
    | --- | --- |
    | 죽은 서버의 `bdui:` 표지 | 한 번 부름 |
    | 살아 있는 서버 표지 | 부르지 않음 |
    | 이 프로세스 표지 | 부르지 않음 |
    | `bdui:`가 아닌 표지 | 부르지 않음 |
    | 기록 없음 | 부르지 않음 |

  - `busy`가 이어지면 기록을 남기고 요약 `restored_agy`가 0인 사례.
  - sweep이 동기 구간에서 자격 변경 표지를 잡아 첫 `await` 시점에 `agyCredentialChangeActive()`가 참이고, 끝나면 거짓인 사례.
  - 복귀 전에 `settle`을 기다리고, 성공하면 `end` 다음에 `invalidate`가 불리며, 실패·복귀 없음이면 `invalidate`가 불리지 않는 사례(호출 순서 기록).
  - base sweep에는 agy 단계가 없어 실패한다.
- `app/views/usage-meter.test.js`: agy 전환과 삭제가 `restore_pending`으로 실패하면 행 문구에 `agy-auth restore`가 들어가는 사례. base는 전환에 `전환 실패 — restore_pending`, 삭제에 `삭제 실패 — restore_pending`만 보여 실패한다. 다른 코드의 기존 문구 사례는 보존 확인이다.
- `npm run tsc`, `npm run lint`, 변경 파일 `npx prettier --write`, `npx vitest run --reporter=dot` 통과.

## 5. 착지 뒤 확인

1. dotfiles-3rejv 착지: dotfiles `[deploy]`(`repo-ops/script/deploy`)가 `install.sh shell --services`로 `~/bin/agy-auth`를 설치하고, `install.sh --check`가 설치본이 원본과 바이트로 같은지와 `~/.local/bin/agy-auth` 링크를 확인한다(`scripts/verify-shell-runtime.py:202-207`). 이 deploy 통과가 dotfiles 단위의 배포 증거이고, 그 Bead가 닫히면 UI-0nk1k의 선행 하나가 풀린다.
2. 이 Bead 머지: beads-ui `[deploy]`가 공유 서버를 재시작하고 `/healthz`의 `source_sha`·`source_repo`로 새 코드가 떴는지 확인한다. 이 deploy 통과가 이 Bead의 배포 증거다.
3. 비차단 운영자 확인(완료 보고서의 `- 다음:` 줄): 1·2가 모두 끝난 뒤 `GET /api/agy-usage` 응답의 `capabilities.restore`가 참인지 본다. 서버가 실제로 찾는 `agy-auth`가 새 명령을 갖는지 보는 확인이다. 거짓이면 `ps -wwE -p <bdui pid>`의 `PATH`로 찾은 `agy-auth`를 확인하고 결함 Bead를 연다.
4. 중단되면 각 저장소의 deploy를 다시 실행한다. 두 deploy는 서로 독립이고, 기록이 없으면 시작 정리의 agy 단계는 아무것도 하지 않는다.

## 6. 경계·후속

- 크로스 리포 unit: dotfiles quick_fix bead:dotfiles-3rejv — §3.1과 §4 dotfiles 사례를 `src/shell/bin/agy-auth`, `tests/agy_auth_test.py`, `docs/agents/agy-runtime.md` "계정 도구" 절에 반영한다. 이 Bead는 그 단위를 기다리지 않는다. 새 키가 없으면 §3.3은 아무것도 하지 않고, 테스트는 가짜 `agy-auth`로 돈다. 그 단위는 실제 소비자인 UI-0nk1k에 `blocks`로 묶인다.
- UI-0nk1k는 이 Bead와 위 dotfiles 단위에 `blocks`로 묶이고, 둘이 닫힌 뒤 §3.2 계약으로 비활성 재로그인을 구현한다. §3.2는 UI-0nk1k에 댓글로 전한다. Worker는 시작할 때 댓글을 본문의 `## 추가`로 옮겨 처리한다(계약 `Review gates — Bead comment input order`). 이 세션은 UI-0nk1k의 상태·클레임·대기열 자리를 바꾸지 않는다.

## 7. 결정 (ADR 후보)

- 전제: ADR UI-qlxsw — agy 자격은 머신에 한 자리이고, 자격 변경은 agy 실행이 없을 때 하나씩만 돌며, 성공 뒤 보관값을 버린다. 시작 정리는 죽은 서버의 잔재만 건드린다. 이 스펙은 그 범위 안에서 복귀 수단을 더한다.
- 전제: ADR dotfiles/dotfiles-dc7mv-2 — agy 계정 자동 전환은 사용자가 수용한 위험이다.
- agy 비활성 재로그인은 원래 활성 자리를 `agy-auth`의 디스크 복귀 기록에 남기고, 복귀는 지금 로그인을 저장하지 않고 그 자리로 되돌린다. 로그인 도중 서버가 죽으면 다음 서버 시작 정리가 그 기록을 되돌린다 — ① 되돌리기 어려움: dotfiles `agy-auth`의 `checkpoint`·`restore`·`list` 키, beads-ui 시작 정리와 목록 해석, UI-0nk1k 재로그인 호출부가 함께 움직여야 한다; ② 맥락 없이는 놀랍다: 서버 시작만으로 머신 전역 agy 활성 계정이 바뀔 수 있고, 일반 `switch`는 저장하지 않은 로그인을 지키는데 이 복귀만 그 로그인을 버린다; ③ 대안 `switch --discard-active`는 단순하지만 배포 재시작과 겹치면 사람이 고쳐야 해서, 잠금을 쥔 감싸는 명령은 단계 사이 틈이 없지만 로그인 창 처리 전체를 바꿔야 해서 버렸다; ④ 두 저장소에 걸친 선택이라 코드 한 곳에 이유를 담을 수 없다. 동작 규칙의 주인은 dotfiles `src/shell/bin/agy-auth`·`docs/agents/agy-runtime.md` "계정 도구" 절과 beads-ui `server/routes/account-login.js`의 시작 정리다. `summary`: "agy 비활성 계정 재로그인의 원래 활성 자리는 agy-auth의 디스크 복귀 기록(소유자 표지 포함)에 남고, 복귀는 다른 계정의 지금 로그인을 어디에도 저장하지 않고 버린 채 그 자리로 되돌린다; 로그인 도중 서버가 죽어 남은 기록은 다음 beads-ui 서버 시작 정리가 소유 서버가 죽은 것만 골라 되돌리며, 일반 switch의 저장 안 된 로그인 보호는 그대로다" → ADR
- 복귀 기록이 남아 있어도 스케줄러가 agy 실행을 막지 않는다 — 몇 초 틈의 드문 경우에 대한 운영 판단으로 기본 제외(운영 세부·예외) → ADR 아님
- 기록 중 `switch`·기록 자리 `remove`·다른 계정 `save` 거부 — `agy-auth` 한 파일 안의 동작 규칙이고 주인이 코드다(넷째 조건 실패) → ADR 아님
