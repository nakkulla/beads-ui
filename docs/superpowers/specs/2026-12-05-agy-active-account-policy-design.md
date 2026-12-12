---
scope:
  - app/data/limit-policy-settings-store.js
  - app/utils/active-login-return.js
  - app/views/settings-dialog/account-catalog.js
  - app/views/settings-dialog/active-login-status.js
  - app/views/settings-dialog/limit-policy-editor.js
  - app/views/settings-dialog/limit-policy-section.js
  - app/views/usage-meter.js
  - server/active-login-return-store.js
  - server/index.js
  - server/limit-policy-settings.js
  - server/routes/account-login.js
  - server/routes/agy-account.js
  - server/routes/agy-usage.js
  - server/worker/agy-model-list.js
  - server/worker/agy-active-account.js
  - server/worker/attach.js
  - server/worker/provider-health.js
  - server/worker/scheduler.js
  - server/worker/state-paths.js
  - server/ws/limit-policy-settings-handlers.js
  - docs/adr/
---

# agy 활성 계정 전환 정책과 기본 계정 복귀

Bead `UI-4ki7g` · 2026-12-05 · 출처 [dotfiles-83usw, PR #759](https://github.com/nakkulla/dotfiles/pull/759)

## 1. 목표

설정 창 **서버 전체 › 활성 계정**에 agy의 자동 전환, 기본 계정, 순서가 있는 허용 계정 목록, 선제 전환 기준을 둔다. Worker가 agy 실행을 준비할 때 한도에 닿은 계정에서 같은 모델을 쓸 수 있는 계정으로 옮긴다. 기본 계정에서 자동으로 옮겼다면 한도가 회복되고 agy가 쉬는 때 돌아온다. 새 계정을 추가할 때 저장 자리를 확인할 수 없는 활성 로그인은 로그아웃 전에 보호한다.

사용자는 Hermes에서 요청한 모델의 지원이 확인된 후보만 쓰고, 화면 편집 범위는 정책으로 한정하기로 했다. 기존 로그인 자동 보관은 별도 설계로 남기고, 이번에는 미보관 로그인이 있을 때 추가를 멈추기로 했다.

비목표:

- 위임 agy 리뷰·구현의 429 감지, 보류 표적, 레그 재시도 — `UI-slzta`.
- 계정 카드의 수동·자동 전환 배지와 복귀 상태 표시 — `UI-nkd7i`.
- 세션 설정 탭과 그 안의 런타임 행 — `UI-sk2kj`.
- 저장 슬롯 이름 변경, 별칭, 지원 모델 수동 등록, 계정 추가 전 자동 저장. 비활성 계정 재로그인과 그 복귀 기록은 `UI-0nk1k`·`UI-lruxt`의 동작을 따른다.

## 2. 검증된 전제

읽은 base는 beads-ui `20a1f49c735b670cbfaee5bde072d0b1b5728e86`, dotfiles `50398ec645dfea52f5e6a6659cb5d97a3fa0337b`다.

- 한도 게이트는 활성 계정의 Gemini 사용량이 소진되면, 모든 관측 창에 여유가 있는 첫 비활성 슬롯으로 전환을 시도한다. 앞뒤로 실행 모델을 확인하며, 기존 보류 표적이 있으면 한도 게이트보다 먼저 판정한다 — `server/worker/scheduler.js:4987, 5107, 5154, 5222, 16987, 23885`.
- 활성 계정 설정과 저장소별 한도 대응은 별개다. 활성 계정 설정은 네 필드, revision 대조, 기존 저장 상태 이행을 갖는다. 공유 화면과 소켓의 러너 목록은 Claude·Codex 두 개다 — `server/limit-policy-settings.js:1, 69, 192, 245`, `server/ws/limit-policy-settings-handlers.js:48, 73`, `app/views/settings-dialog/limit-policy-section.js:30, 87`, `app/data/limit-policy-settings-store.js:78`.
- Claude·Codex는 기본 계정에서 떠날 때 기록을 남기고, 현재 활성 계정·리셋·사용량을 보고 복귀한다. 출발 기록은 서버 재시작을 넘기지만 agy 키를 읽지 않는다 — `server/codex-active-return.js:203, 254, 282, 387, 548`, `server/active-login-return-store.js:1, 30`.
- 기존 실행용 모델 목록과 사용량은 자격 파일의 크기와 수정 시각을 본다. beads-ui 안에서 자격 변경이 성공하면 보관값을 버리지만, 터미널의 열쇠고리 전환은 그 파일에 드러나지 않는다 — `server/worker/agy-model-list.js:381, 502, 828, 840`, `server/routes/agy-usage.js:578`, dotfiles PR #759 스펙 §3.6.
- `agy-auth list --json`은 저장 슬롯의 계정, 활성 여부, 마지막 사용량을 돌려준다. 저장 슬롯이 없는 활성 로그인에는 활성 슬롯 이름이 없다. 전환은 배타 잠금 아래 원래 로그인을 저장하고 새 계정의 사용량을 읽어야 성공한다. 저장·전환 잠금은 launcher의 공유 잠금과 겹치지 않는다 — dotfiles `src/shell/bin/agy-auth:347, 370, 459, 538, 605`, `docs/agents/agy-runtime.md:72–83`.
- dotfiles가 문서화한 머신 잠금은 `~/.local/state/dotfiles/agy.lock`이다. launcher는 `fcntl.flock` 공유 잠금으로 실행하고 `agy-auth`의 자격 쓰기는 같은 파일의 배타 잠금을 쓴다. 잠금 아래에서 읽을 `list`는 자체 잠금을 잡지 않는다 — dotfiles `docs/agents/agy-runtime.md:72, 76, 82`, `src/shell/lib/dotfiles_install/agy.py:64, 73`, `src/shell/bin/agy-auth:45, 254, 370`.
- 저장 슬롯의 사용량에서 양의 리셋 시각이 지났으면 `list` 출력만 잔여량 100%로 보이고 저장값은 그대로다. 슬롯의 저장 시각과 마지막 사용량 시각은 별도다 — dotfiles `src/shell/bin/agy-auth:336, 357, 370`, `docs/agents/agy-runtime.md:76–78`.
- 계정 추가 로그인 창은 배타 잠금을 쥔 `agy-auth exec-locked`로 열리며, 로그인된 계정이 머리말에 보이면 `/logout`을 보낸다. 사용량 응답은 저장 슬롯이 없을 때 편의상 활성 행을 덧붙인다 — `server/routes/account-login.js:1956, 2099, 2146, 2211`, `server/routes/agy-usage.js:261, 290`.
- 사용량 응답의 슬롯 키와 번호는 전환·삭제·재로그인 요청에 쓰인다. 이메일이 없는 슬롯은 현재 행의 이메일 칸에 슬롯 이름을 대신 보낸다. 활성 로그인 상태 화면은 공용 계정 목록의 활성 행을 읽는다 — `server/routes/agy-usage.js:261`, `server/routes/agy-account.js:95, 142`, `server/routes/account-login.js:2320`, `app/views/settings-dialog/active-login-status.js:66`.
- 실행 준비는 기본값과 별칭을 실제 CLI ID로 해석한다. 현행 한도 보류는 모델을 안 받았을 때 `agy`를 표적에 싣고, 일반 프로브는 사용량 미확인도 보류 해제로 판정한다 — `server/worker/scheduler.js:5116, 5127, 5188, 16983`, `server/worker/provider-health.js:845`.
- dotfiles-83usw는 닫혔고 PR #759가 착지했다. 열쇠고리 전환과 되돌리기는 배포 뒤 확인됐다. 서로 다른 요금제에서 모델이 달랐으며 둘째 계정의 유료 전환 뒤에는 같았다 — dotfiles-83usw의 실측 notes와 2026-12-03 배포 확인 댓글, UI-4ki7g 본문.

## 3. 서버 전체 설정

- 결정: 기존 `limit-policy-settings` 저장·소켓에 활성 계정용 `runners.agy`를 추가한다. 값은 `auto_switch`, `default_account`, 순서가 있는 `accounts`, `preempt_pct`다. 파일에 agy가 없거나 그 항목만 손상되면 꺼짐·기본 없음·빈 목록·소진 시 전환으로 읽는다. 처음 켤 때도 계정을 사용자가 골라야 한다. 이전처럼 아무 비활성 슬롯으로 자동 이동하는 동작은 이 설정으로 대체된다. 기존 Claude·Codex 설정, 저장소 한도 대응, 기존 이행 표시 `rebind_pending`은 두 러너의 계약을 따른다.
- 화면은 기존 편집 부품과 저장 revision 대조를 쓴다. 기본 계정은 후보 목록 밖에 둘 수 있다. agy의 `default_account`와 `accounts`는 서버에서 확인된 계정 이메일을 소문자로 정규화하고, 첫 유효 후보 순서대로 중복을 없앤다. 실행할 때만 그 계정의 현재 저장 슬롯 이름을 찾는다. 다른 이메일로 재사용된 슬롯이 이전 계정의 허용 권한을 이어받지 않는다. 저장된 선택을 목록에서 못 찾으면 값은 남겨 사용자가 지우거나 바꿀 수 있게 하고, 실행 후보에서는 뺀다.
- `/api/agy-usage`는 정본 목록에서 얻은 이메일을 실제 저장 슬롯의 별도 필드에만 싣는다. 슬롯 키·번호·화면용 이메일·활성 행은 기존 소비자 계약을 따른다. 별도 필드가 있는 행만 agy 정책 편집기에 보내고, 사용량과 활성 로그인 상태 화면은 기존 행을 계속 읽는다. `switch`를 지원하지 않거나 목록을 읽을 수 없으면 이유와 저장했던 값을 보여 주고 편집을 잠근다. 저장소별 계정 탭과 세션 탭의 정책 항목은 각 탭의 기존 범위를 따른다.

## 4. 모델·사용량 근거

- `agy models`에서 성공으로 읽은 정확한 CLI 모델 ID를 읽은 계정에 묶어, 마지막 성공 시각과 함께 서버 상태에 저장한다. 활성 실행용 목록은 지금 활성 계정에서 읽은 것만 쓴다. 이전에 활성일 때 얻은 계정별 목록은 자동 전환 후보를 좁히는 근거로만 쓴다. 삭제된 슬롯의 관측은 다시 쓰지 않으며, 이름이 같아도 이메일이나 저장 세대가 바뀐 슬롯으로 이전하지 않는다. 에러·빈 출력은 지원 증거가 아니다. 준비된 계정별 실행 홈이 있는 전역 후보는 모델 목록 기록이 없어도 그 홈에서 모델 지원과 사용 여유를 확인해 현재 전환에 쓸 수 있다. 준비된 홈이 없는 계정은 활성 상태에서 모델을 성공적으로 조회한 기록이 필요하다.
- 지원 확인을 남기는 읽기는 beads-ui의 읽기 전용 보조 프로세스에서 문서화된 agy 잠금을 `fcntl.flock`의 비차단 공유 모드로 얻는다. 같은 잠금을 쥐고 `agy-auth list` → launcher의 `agy models` → `agy-auth list`를 실행한다. launcher는 자체 공유 잠금을 사용한다. 보조 프로세스는 실행 시간 한도와 오류·종료에서 잠금을 모두 놓고, 경합 시 기존 자격 조정 경로에 대기를 돌려준다. 잠금 파일 위치나 규칙은 dotfiles의 현재 계약을 소비한다. beads-ui가 읽는 값은 슬롯 정보와 모델 목록이다.
- 읽기 전후의 계정·슬롯·저장 시각이 같고 서버의 자격 변경 세대가 그대로일 때만 채택한다. 잠금 또는 목록 확인 실패는 새 지원 근거를 만들지 않는다. 모델·사용량을 실행에 쓰기 전에 활성 슬롯의 계정 식별을 다시 확인한다. 터미널 `agy-auth switch`로 저장 계정이 바뀌면 활성 보관값을 폐기하고 새 값을 읽는다. 지원되지 않는 도구나 저장 슬롯 없는 활성 로그인에서는 기존 단일 로그인 실행 경로를 유지하되 자동 전환·복귀와 계정별 근거 작성에는 쓰지 않는다. 이미 저장 계정으로 식별된 상태에서 목록 읽기에 실패하면 그 상태가 확인될 때까지 새 실행에 그 보관값을 쓰지 않는다.
- 자동 전환에 쓸 사용량은 활성 계정의 현재 `/usage`와 대기 계정의 `agy-auth list` 보고값이다. 대기 계정은 마지막 관측에 이미 지난 리셋을 반영한 도구의 값만 쓴다. 사용량이 없거나 판정할 창이 비어 있으면 후보에서 뺀다. 계정별 실행 홈에서 검증한 후보에 머신 로그인 사본이 없다고 전환 도구가 답하면, 같은 저장 세대를 다시 고르지 않는다. 사용량 그룹 표시 변화와 사라진 모델은 전환 뒤 새 조회에서 다시 확인한다. 전환 대상을 알아보기 위해 다른 계정으로 순차 로그인하지 않는다.

## 5. 자동 전환과 복귀

- agy 주 러너 실행과 기존 재개 경로는 argv 검증과 같은 해석을 사용해 기본값·별칭·고정 모델을 실제 CLI ID로 만든다. 이 ID를 전환 함수와 새 하드 보류 표적에 함께 쓴다. 명시적 ID가 없는 과거 표적(`model: 'agy'`)은 기존 사용량 프로브를 따르고 프로브에서 전환을 시작하지 않는다.
- 활성 계정에서 이동을 시작하고 소진 보류를 거는 기준은 기존 **Gemini Models**의 5시간·주간 창이다. 선제 기준은 이 창의 사용률에 적용한다. 선제 기준이 없을 때는 실제 잔여 0이 소진 기준이다. 대상 계정의 여유를 확인할 때는 기존 후보 보호대로 Gemini와, 보고된 경우 Claude·GPT 창까지 본다. 후보 선택·복귀 후보 판정·교체 직후 확인에 같은 여유 기준을 적용한다. 유효한 Gemini 창이 하나 이상이고 보고된 모든 제한 창이 기준 미만이어야 한다. Claude·GPT 창은 대상을 거르는 데만 쓰인다.
- 후보 선택은 설정이 켜져 있고 현재 계정이 기본 또는 허용 계정일 때만 한다. 현재 계정 외의 허용 후보 중 정확한 모델 ID가 기록에 있으며 여유 조건을 충족하는 첫 계정을 고른다. 기본 계정 복귀 기록이 있으면 그 기본 계정은 복귀 조건을 거쳐야 한다. 선제 기준을 넘겨도 후보가 없고 실제 소진 전이라면 원래 계정으로 실행할 수 있다. 실제 소진이고 전환하지 못하면 기존 사용량 보류를 따른다. 계정 목록이나 모델 ID를 확인하지 못한 경우 원래 모델로 다음 판정을 기다린다.
- 후보 판정은 모델 ID, 출발 계정, 사용량 관측을 입력으로 받는 한 서버 경로에 둔다. 위임 리뷰도 이후 이 경로를 부를 수 있게 하고 명령 실행·429 감지·재시도는 분리한다. `UI-slzta`의 소비자는 자신의 레그 모델 ID와 한도 사건을 주고, 동일한 허용 순서와 모델 조건을 적용한다.
- 모든 자동 전환·복귀는 같은 자격 변경 조정을 쓴다. 실행 중인 agy, 로그인 창, 다른 변경, `busy` 또는 `restore_pending`이면 이번 판정은 미룬다. 장기 보류를 새로 만들 이유로 이 응답을 사용하지 않는다. 전환 직전에 정책과 활성/대상 슬롯을 다시 대조하고, 변경 명령의 성공과 결과 계정도 대조한다. 터미널 명령이 그 대조와 CLI 잠금 획득 사이에 슬롯을 바꿀 수 있으므로, 의도한 계정과 다른 답에서는 전환 성공·떠남 기록·실행을 인정하지 않고 새 상태를 확인한다. CLI 잠금은 전환 중 자격 교체를 직렬화한다. 다른 전환 실패는 원인을 남기고, 실제 소진 여부에 따라 대기하거나 원래 계정에서 실행한다. 실패 뒤 어느 계정이 활성인지 모르면 확인할 때까지 실행을 미룬다.
- 쉬는 중 한도 전환·복귀는 현재의 agy 실행·창과 머신 잠금으로 판단한다. 실행 도구 정보 없이 남은 범용 Worker 기록은 한도 점검을 막지 않는다.
- 전환에 성공하면 실행용 보관값을 비우고 그 계정의 현재 모델·사용량을 다시 읽는다. 같은 모델과 기준 미만의 여유가 확인될 때만 이 실행을 시작한다. 확인에 실패하면 다음 판정까지 미루고 해당 후보의 모델 증거가 갱신되면 그 목록을 따르게 한다. 요청 ID가 새 목록에서 빠졌거나 실제 한도에 닿았으면 같은 계정·모델의 선행 자료가 갱신되기 전까지 이 후보를 반복 선택하지 않는다. 전환 중 시작한 이전 계정의 조회나 실행 예약도 무효다.
- 기본 계정에서 실제로 자동 이동한 경우에만 떠남 기록을 남긴다. 출발 기본 계정과 현재 목적지를 각각 이메일·슬롯 이름·저장 시각으로 기록한다. 이동을 일으킨 모델 ID와 기준에 닿은 창들의 가장 늦은 리셋도 저장해 재시작을 넘긴다. 리셋을 모르는 창이 있으면 예정 시각을 비워 두고 이후 조회에서 그 창의 회복을 확인할 때까지 기다린다. 대기 계정의 사용량 근거가 계속 소진을 가리키면 자동 복귀도 계속 기다린다. 다음 후보로 자동 이동하면 목적지의 세 값을 함께 갱신한다. 저장 형식은 기존 출발 기록 저장소를 확장해 공유하고, agy 판정과 자격 변경은 agy 경로가 맡는다. Claude·Codex의 대기열 검사와 계정 갱신은 각 러너에 남는다.
- 주기 확인과 정책·활성 계정 갱신 때, 기록과 현재 활성 계정을 대조한다. 기본 계정의 리셋이 지났고 관측한 창에 여유가 있으며 기록의 모델을 기본 계정에서 쓸 수 있을 때, agy가 쉬는 틈에만 복귀를 시도한다. 복귀는 허용 목록 포함과 무관하다. 방금 요청된 모델을 아는 호출이라면 그 모델도 기본 계정에서 확인되어야 한다. `agy-auth switch`가 돌려준 현재 사용량과 새 모델 조회로 해당 실행이 가능한지 대조한다. 실제 활성 계정이 기본으로 돌아온 순간 떠남 기록은 끝난다. 복귀 뒤 모델 또는 사용량을 확인하지 못한 실행은 보류한다.
- 수동 전환이 성공하거나, 바깥 전환으로 목적지와 다른 계정이 관측되거나, 기본 계정이 바뀌거나 자동 전환을 끄면 기록을 종료한다. 실패한 조회만으로는 기록을 지우지 않는다. 계정 제거·재등록은 이전 기록을 새 슬롯과 연결하지 않는다.
- 보류 해제는 기존 공급자 프로브가 판정한다. 실제 CLI 모델 ID를 기록한 agy 주 러너 사용량 보류에서는 프로브가 아직 소진일 때 같은 전환 판정을 호출할 수 있다. 새 계정인지에 관계없이 이 표적은 활성 계정의 새 모델·사용량 확인까지 통과해야 해제한다. 사용량이 미확인이거나 소진된 상태에서 후보를 못 찾거나 `busy`이면 같은 표적과 재확인 절차를 유지한다. 재시작 뒤에도 표적의 ID로 같은 확인을 한다. 정책이나 활성 계정이 바뀌면 프로브를 한 번 앞당긴다. 선제 기준만 넘긴 경우에는 장기 사용량 보류를 만들지 않는다.

## 6. 새 계정 추가 전 보호

계정 추가 창이 배타 잠금을 쥔 상태에서 로그인된 머리말을 읽었으면, `agy-auth list`에서 같은 이메일의 활성 저장 슬롯을 확인한다. 조회가 돌아왔을 때도 같은 추가 창이 살아 있고 진행 중일 때만 `/logout`을 보낸다. 저장 슬롯이 없으면 `active_unsaved`로 끝내고 먼저 현재 로그인을 저장하도록 안내한다. 목록 장애, 불일치, 복귀 기록 대기는 각 원인을 알리고 같은 지점에서 멈춘다. 로그인 화면부터 열렸으면 기존 계정 추가를 진행한다. 저장 여부 확인은 계정 추가에만 적용한다. 자동 보관이나 수동 명령의 이름 선택은 다음 설계에서 다룬다.

## 7. 수용 기준과 검증

- 설정 저장과 화면 — `server/limit-policy-settings.test.js`, `server/ws.limit-policy-settings.test.js`, `app/data/limit-policy-settings-store.test.js`, `app/views/settings-dialog/limit-policy-section.test.js`. 예전 파일에서 agy는 꺼져 있고 다른 러너 값은 유지된다. 기본·허용·순서·선제 기준이 revision 대조를 거쳐 서버 전체에서 돌아온다. 저장소 변경에 독립적이며 목록 읽기 실패와 사라진 계정을 구분한다. base에는 agy 입력과 값이 없다.
- 계정별 근거와 외부 전환 — `server/worker/agy-model-list.test.js`, `server/routes/agy-usage.test.js`. 파일 stat이 같은 외부 전환에서 이전 활성 목록·사용량·진행 중 응답을 거부한다. 잠금 충돌, 슬롯 이름 재사용, 실패·빈 읽기가 다른 계정의 지원을 만들지 않고, 확인된 비활성 목록은 실행용 선택지에 섞이지 않는다. base는 활성별 근거가 없고 외부 전환을 놓친다.
- 실행과 재개 — `server/worker/scheduler.test.js`. 꺼짐·빈 목록, Starter에서 neon 후보 제외, 정렬된 다음 후보 선택, 실제 소진과 선제 기준의 차이, 비어 있던 기본 모델의 정확한 ID, Claude·GPT 창의 후보 거름, `busy`, 전환 직후 다른 계정·모델·사용량을 검증한다. base는 설정이나 모델을 보지 않고 첫 여유 계정을 고른다. 기존 임시 보류와 사용량 미확인 일반 실행은 보존 확인 사례다.
- 보류 프로브 — `server/worker/provider-health.test.js`. 프로브의 전환 뒤 사용량 미확인·모델 누락·재시작에서 같은 표적을 유지하고, 올바른 새 값이 확인되면 해제한다. base는 사용량 미확인에도 해제한다. 기존 모델 미지정 표적 경로는 보존 확인 사례다.
- 복귀 — agy 정책 단위 테스트와 `server/codex-active-return.test.js`·`server/claude-active-return.test.js`. 재기동 뒤 리셋 전·후, 모르는 리셋, 수동 전환·설정 변경·슬롯 교체, 후속 자동 전환, 잠금·조회 실패에서 기록과 호출이 맞는다. 기본이 후보 목록 밖이어도 복귀할 수 있다. base에는 agy 기록이 없다. 기존 두 러너의 기록과 복귀는 보존 확인 사례다.
- 계정 추가 — `server/routes/account-login.test.js`, `app/views/usage-meter.test.js`. 미보관 활성·목록 장애·복귀 대기·이메일 불일치에서 `/logout`이 전송되지 않고 이유를 표시한다. base는 추가 창에서 로그인된 머리말을 보면 저장 여부를 확인하기 전에 보낸다. 보관된 계정에서 추가, 이미 로그인 화면인 경우, 기존 재로그인은 보존 확인 사례다.
- 구현 단계에서 집중 테스트와 저장소 기본 검증(`npm run tsc`, `npm run lint`, 변경 파일 Prettier, `npx vitest run --reporter=dot`)을 실행한다.

## 8. 착지 뒤 확인

1. 배포 담당 Worker 또는 세션은 `repo-ops/config.toml`의 배포 절차 뒤 공유 서버 프로세스 경로·포트·HTTP 응답을 확인한다.
2. 운영자는 **서버 전체 › 활성 계정**에서 agy 정책 초기값과 현재 계정 목록을 확인한다. 실제 전환 없이 열고 확인할 수 있다. 이후 전환을 사용할 때는 허용한 계정으로 같은 모델이 실행되는지, 조건이 갖춰지면 기본 계정으로 돌아오는지 관측한다.
3. 중단되면 공유 서비스 배포 증거를 읽어 확인되지 않은 단계부터 재개한다.

## 9. 공개 선례

- 우선순위가 있는 후보 중 가용한 곳을 고르고 상태가 회복되면 우선 대상으로 트래픽을 돌려보내는 패턴을 사용했다. [Azure 우선순위 라우팅](https://learn.microsoft.com/en-us/azure/traffic-manager/traffic-manager-routing-methods) · [Azure 상태 확인과 복귀](https://learn.microsoft.com/en-us/azure/traffic-manager/traffic-manager-monitoring)
- 동일 모델의 실행 대상을 바꾸는 재시도와 모델 자체를 바꾸는 전환이 서로 다른 결정이라는 점을 후보 정책에 적용했다. 요금제별 모델 차이와 모델 그룹별 사용량 창은 공개 도구에도 나타난다. [LiteLLM 재시도와 전환](https://docs.litellm.ai/docs/router/learn/reliability) · [Copilot CLI 모델 선택](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/choose-a-model) · [Antigravity 사용량 창](https://antigravity.google/docs/cli/commands/usage)
- 여러 계정을 보관하고 한 계정을 활성으로 두는 CLI 모델을 비교했다. agy의 자동 보관은 기존 도구의 배타 잠금과 충돌 없는 슬롯 할당을 함께 설계할 때 다룬다. [Google Cloud CLI 계정 목록](https://docs.cloud.google.com/sdk/gcloud/reference/auth/list)

## 결정 (ADR 후보)

- 전제: ADR UI-0nk1k — 머신 전역 agy 계정, 자격 변경 잠금, 공급자별 재로그인과 계정 추가 중 새 계정 저장 절차를 승계한다. §5의 전환·복귀 시점과 후보, §6의 계정 추가 전 로그아웃 조건을 이 스펙으로 갱신한다.
- 전제: ADR UI-faddi — 서버 전체 활성 계정 설정, 떠남 기록과 프로브가 보류를 해제하는 규칙을 승계한다. §3·§5의 agy가 더해지는 조항을 이 스펙으로 확장한다. 저장소별 Claude·Codex 정책, 교차 멤버 후보 프로브 등 나머지 조항은 승계한다.
- 전제: ADR UI-lruxt — 재로그인에 대한 복귀 지점 기록은 자동 전환에서 떠남을 기록하는 기능과 수명이 다르다.
- 전제: ADR UI-fjfeu — 활성 계정의 정책은 서버 전체 탭에서 편집한다.
- 전제: ADR UI-h0hwo — agy 실행·선택지는 현재 활성 계정의 CLI 모델 목록에 의존한다.
- agy 자동 전환은 서버 전역에서 허용한 계정과 확인한 모델의 교집합만 사용한다. ① 권한이나 모델 확인 기준을 바꾸면 설정·근거 저장·주 실행·향후 위임 리뷰 호출자가 함께 바뀐다. ② 예비 계정의 잔여 사용량만 보고 고르면 서로 다른 요금제에서 요청 모델을 잃는다. ③ 목록을 사람이 모두 관리하는 안은 모델 접근 변경을 잡지 못하고, 요청 모델을 바꾸는 안은 실행 설정의 권한을 넘는다. ④ 계정 선택과 별도인 모델·권한의 이유가 여러 소비자에 걸친다. 판정은 `server/worker/agy-active-account.js`, 진입점은 `server/worker/scheduler.js`와 `server/worker/provider-health.js`, 근거와 기록은 `server/worker/agy-model-list.js`와 `server/active-login-return-store.js`, 설정은 `server/limit-policy-settings.js`, 계정 추가 전 보호는 `server/routes/account-login.js`가 소유한다. `summary`: "agy 자동 전환은 서버 전체에서 허용한 순서와 계정별 CLI의 모델 관측을 함께 적용하며, 계정을 바꾼 뒤 같은 모델과 사용량을 확인한다. 기본 계정 복귀는 기록된 자동 이동에서만 일어난다" → ADR, supersede UI-0nk1k·UI-faddi
- 초기값은 설정의 실행 조건에서 바로 표현할 수 있다 → ADR 아님
