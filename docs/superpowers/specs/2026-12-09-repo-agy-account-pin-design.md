---
scope:
  - server/limit-policy-settings.js
  - server/worker/queue-store.js
  - server/worker/scheduler.js
  - server/worker/agy-active-account.js
  - server/worker/runner/agy.js
  - server/routes/account-login.js
  - server/routes/agy-account.js
  - server/ws/worker-handlers.js
  - server/workspace-accounts.js
  - server/worker/exec-enums.js
  - server/routes/agy-usage.js
  - server/worker/provider-health.js
  - app/views/settings-dialog/
  - app/views/usage-meter.js
  - app/views/monitor/bulk-account-apply.js
---

# 저장소별 agy 계정 설정·고정과 계정별 동시 실행 (UI-wksu)

## 1. 목표

지금 agy 계정은 머신에 로그인 한 자리뿐이고 정책도 서버 전체 설정 하나다. 그래서 저장소마다 다른 agy 계정을 쓰게 할 수 없고, 한 계정이 한도에 걸리면 모든 저장소의 agy 작업이 함께 멈춘다.

이 스펙이 끝나면:

- 설정 창의 저장소별 「계정」 탭에 Claude·Codex와 같은 모양의 agy 묶음이 있어, 저장소마다 한도 대응 방식(전환·기다림)·허용 계정·전환 기준·후보 순서·기본 계정을 정한다.
- Worker는 그 저장소의 agy 실행(단독 실행과, 그 저장소 세션이 맡기는 agy 하위 실행)을 정해진 계정으로 띄운다.
- 서로 다른 계정을 쓰는 agy 실행이 동시에 돈다(사용자 결정 2026-12-09).
- 계정별 로그인은 기존 「재로그인」·「+ 계정 추가」 버튼으로 한다. 계정별 로그인 중에는 다른 계정의 agy 실행이 막히지 않는다.

2026-12-09 실제 로그인 실험과 dotfiles-5q17의 남은 확인에서 계정별 전용 홈의 동시 실행이 확인됐고, dotfiles-5q17은 능력 표지를 `per_account`로 착지시켰다(§2). 능력 표지가 없거나 `unavailable`인 환경에서는 이 스펙이 §6의 순서 실행으로 동작한다.

비목표:

- 계정별 분리 실행의 구현 — dotfiles-5q17
- 한도 판정 흐름 자체 — UI-kfu5(이 스펙은 그 흐름에 agy의 실행별 계정 능력만 더한다)
- 터미널에서 사람이 직접 띄우는 `agy`의 계정 선택 — 지금처럼 머신 로그인을 쓴다.

## 2. 검증된 전제

기준 커밋 `5b59565e6c4ce9b50c72f721d4668a5caa1364ae`.

- 저장소별 한도 정책은 Claude·Codex만 읽고 그 밖의 러너는 빈 정책을 돌려준다 — server/limit-policy-settings.js:63, server/worker/queue-store.js:8642
- 서버 전체 agy 설정은 계정을 이메일로 적고 소문자로 맞춘다 — server/limit-policy-settings.js:387
- 저장소별 계정 탭은 러너마다 같은 함수로 줄을 그린다 — app/views/settings-dialog/execution-pane.js:2313, app/views/settings-dialog/execution-pane.js:2393
- agy 재로그인·계정 추가는 머신 잠금을 통째로 잡는 명령으로 로그인 창을 띄운다 — server/routes/account-login.js:881
- 실행 전 사용량 확인의 보류는 계정이 아니라 「활성 계정」 한 표적에 건다 — server/worker/scheduler.js의 `AGY_HOLD_ACCOUNT`(`grep -n 'AGY_HOLD_ACCOUNT' server/worker/scheduler.js`)
- 재로그인 중 원래 활성 자리의 복귀 기록 규칙이 있다 — docs/adr/UI-lruxt-agy-relogin-checkpoint-restore.md
- 저장소 기본 계정 키는 Claude·Codex 둘만 받는다 — server/worker/exec-enums.js:180, server/workspace-accounts.js:141
- agy 계정 목록 해석은 자리의 이름·계정 같은 정해진 항목만 옮긴다(새 `isolated` 항목은 지금 전달되지 않는다) — server/routes/agy-usage.js:167
- 모델 검증은 후보가 머신의 활성 자리일 때만 통과한다 — server/worker/agy-active-account.js:633
- 지금 회복 경로는 보류 하나에서 대체 계정 하나를 고른 뒤 묶인 시도들에 그 계정을 넘긴다 — server/worker/provider-health.js:1784, server/worker/provider-health.js:1811
- 「+ 계정 추가」는 대상 계정 없이 시작하고, 서버는 로그인이 끝난 뒤에야 이메일을 받아 자리 이름을 정한다 — app/views/usage-meter.js:2599, server/routes/account-login.js:2348, server/routes/account-login.js:516
- 2026-12-09 실험(dotfiles-5q17 스펙 §2에 기록): 임시 홈에서 로그인한 자격은 그 홈 안의 파일로만 저장되고, 화면 없는 실행이 되며, 임시 홈과 머신 로그인을 동시에 실행하면 각자 자기 계정의 사용량을 낸다. 머신 로그인은 바뀌지 않았다.
- dotfiles-5q17의 남은 확인(dotfiles `docs/agents/agy-runtime.md` 「계정별 실행」 절의 E3·E4): 서로 다른 계정의 전용 홈 두 개를 동시에 실행해 각자 자기 계정을 냈고, 한 자리의 토큰 갱신이 다른 자리의 자격과 머신 로그인을 바꾸지 않았다. 능력 표지는 `per_account`로 착지했다 — ADR dotfiles/dotfiles-5q17, dotfiles `src/shell/bin/agy-auth`의 `cmd_state`

## 3. 형제 스펙과 맞춘 약속

**약속 C — 계정별 실행 입구(dotfiles-5q17 정의, 이 스펙이 소비).** 값이 없거나 모양이 다르면 §6의 순서 실행으로 동작한다.

- 능력 표지: `agy-auth state --json`의 `isolation` 값이 `per_account`이면 계정별 실행을 쓸 수 있다. 값이 없거나 `unavailable`이면 쓸 수 없다.
- 준비 표지: `agy-auth list --json`의 각 자리에 `isolated`(불리언)가 있다. `true`인 자리만 계정 지정 실행을 받는다.
- 실행: `agy` 실행기가 환경 변수 `DOTFILES_AGY_ACCOUNT=<자리 이름>`을 받으면 그 계정의 전용 홈에서 실행한다. 변수가 없으면 지금처럼 머신 로그인으로 실행한다. 자리가 없거나 준비되지 않았으면 실행하지 않고 종료 코드 2로 끝나며, 머신 로그인으로 대신 실행하지 않는다.
- 로그인: `agy-auth login <자리 이름> --account <이메일>`이 호출한 터미널에서 그 계정 전용 홈의 로그인 화면을 띄우고, 로그인이 끝나면 그 자리를 준비 상태로 만든다. 머신 잠금을 잡지 않는다.
- 사용량: `agy-auth usage <자리 이름> --json`이 그 계정의 지금 사용량을 자리 목록과 같은 모양으로 돌려준다.
- 모델: `agy-auth models <자리 이름> --json`이 그 계정이 지금 쓸 수 있는 모델 ID 목록을 돌려준다.
- 계정 표지: `DOTFILES_AGY_ACCOUNT`가 있는 실행에서 `agy-auth account-key --json`은 그 자리의 키를 돌려준다. 하위 실행 결과의 `account_key`는 그 실행이 쓴 계정이다.
- 잠금: 계정 지정 실행은 그 계정의 잠금만 쓴다. 머신 잠금(`agy.lock`)은 머신 로그인 실행과 머신 로그인 변경에만 쓴다.

**약속 D — 공용 흐름의 러너 능력(UI-kfu5 정의, 이 스펙이 소비).** 한도 판정 규칙은 UI-kfu5의 공용 흐름이 갖고, 이 스펙은 agy의 「전환 단위」에 실행별 계정을 더한다. 판정 규칙은 바꾸지 않는다.

## 4. 저장소별 설정

- 저장소별 한도 정책이 agy를 Claude·Codex와 같은 항목(방식, 허용 계정, 5시간·주간 기준, 후보 순서)으로 받는다. 기본 계정 고정도 같은 방식으로 받는다(저장소 계정 키에 agy를 더한다). 계정은 서버 전체 agy 설정과 같게 이메일로 적는다.
- 계정 탭에 「agy 이 저장소 Worker」 묶음을 Claude·Codex 묶음과 같은 부품으로 그린다. 저장, 여러 저장소 일괄 적용, 충돌 처리도 같은 경로를 쓴다.
- 선택할 수 있는 계정은 저장 자리가 있는 계정이다. 계정 목록이 자리의 `isolated` 값을 화면까지 전달하고, 준비되지 않은 자리(`isolated`가 `true`가 아님)는 고를 수는 있되 「재로그인 필요」로 표시한다.
- 「설정 없음」은 그 저장소에 agy 항목(정책이나 기본 계정)이 한 번도 저장되지 않은 상태다. 그 저장소의 agy 실행은 지금과 같게 서버 전체 설정과 머신 로그인을 따른다. 기존 값을 옮기는 작업은 없다.
- 저장소에 agy 항목이 하나라도 저장돼 있으면 그 저장소의 실행은 저장소 값만 따르고 서버 전체 agy 설정은 적용하지 않는다. 조합별 동작:
  - 기본 계정이 있다: 첫 계정은 기본 계정이다. 방식이 전환이면 한도 때 허용 목록에서 후보를 고르고, 기다림이면 전환하지 않는다.
  - 기본 계정 없이 허용 목록만 있다: 첫 계정은 공용 흐름의 후보 선택(순서·여유·모델 지원)이 허용 목록에서 고른 계정이다.
  - 방식만 저장돼 있고 계정이 없다: 계정은 머신 로그인을 쓰고, 한도 동작은 저장소의 방식을 따른다. 기다림이면 서버 전체 설정이 자동 전환이어도 이 저장소의 실행 때문에 전환하지 않는다.

## 5. 계정 지정 실행

계정별 실행을 쓸 수 있을 때(약속 C의 능력 표지):

- Worker는 agy 실행을 시작할 때 계정을 정한다: 저장소의 기본 계정 → 그 계정이 한도면 공용 흐름이 허용 목록에서 고른 후보. 정한 계정은 그 실행에 고정하고 시도 기록에 남긴다.
- agy 단독 실행에는 그 계정을 `DOTFILES_AGY_ACCOUNT`로 준다. 그 저장소의 Claude·Codex 세션에도 같은 값을 주어, 세션이 맡기는 agy 하위 실행이 같은 계정으로 돈다.
- 계정을 정한 실행의 보류는 「활성 계정」 표적이 아니라 그 계정에 건다. 다른 계정의 실행은 그 보류에 막히지 않는다.
- 한도 뒤의 전환은 머신 로그인을 바꾸지 않고 다음 실행의 계정을 바꾸는 것이다. agy 실행이 없기를 기다리지 않는다.
- 모델·사용량 검증은 고른 자리의 환경에서 한다: 약속 C의 사용량·모델 조회로 그 계정의 지금 값을 읽고 결과를 그 자리에 귀속한다. 머신의 활성 자리가 아니어도 통과할 수 있다.
- 한 계정의 보류에 여러 저장소의 시도가 묶였을 때: 실패 계정의 회복 여부는 함께 쓰되, 대체 계정의 선택과 재개 직전의 허용 여부는 시도마다 그 저장소의 정책으로 판정한다. 방식이 기다림이거나 그 후보를 허용하지 않은 저장소의 시도는 대체 계정으로 재개하지 않는다.
- 쉬는 계정의 사용량은 지금처럼 마지막 관측값을 쓰되, 후보 검증과 사용량 표시는 약속 C의 사용량 조회로 그 계정의 지금 값을 읽는다.
- 서버 전체 agy 설정의 쉬는 중 전환·복귀는 머신 로그인에만 적용한다.
- 재로그인·계정 추가 버튼은 약속 C의 로그인 명령을 기존 로그인 창 방식으로 띄운다. 머신 잠금을 잡지 않으므로 다른 agy 실행이 `busy`로 끝나지 않는다. 머신 로그인 자체를 다시 로그인할 때만 지금 방식(복귀 기록 포함)을 쓴다.
- 「+ 계정 추가」는 버튼이 여는 기존 패널에서 대상 이메일을 먼저 받는다. 서버가 기존 자리 이름 규칙으로 자리를 정한 뒤 로그인 명령을 시작한다. 로그인한 계정이 입력한 이메일과 다르면 그 자리는 준비되지 않는다. 등록된 자리가 하나도 없을 때도 같은 순서다.
- 결정: 계정 지정에 실패한 실행(자리 없음, 준비 안 됨, 종료 코드 2)을 머신 로그인으로 대신 실행하지 않는다 — 다른 계정의 사용량을 조용히 쓰게 된다. 그 실행은 「계정 준비 필요」로 멈추고 재로그인 버튼을 안내한다.
- 결정: 새 칩이나 버튼을 만들지 않는다 — 「계정 준비 필요」와 §6의 「agy 계정 순서 대기」는 카드의 기존 대기 사유 자리에 글로만 보이고, 「재로그인 필요」는 계정 목록의 기존 재로그인 버튼 옆 상태 글이다. 기존 자리에 맞지 않으면 카드 배치 문법 스펙을 같은 변경에서 먼저 고친다.

## 6. 계정별 실행을 쓸 수 없을 때

능력 표지가 없거나 `unavailable`이면:

- 저장소별 설정은 그대로 저장되고 표시된다.
- Worker는 머신 로그인을 저장소가 정한 계정으로 바꾼 뒤 실행한다. 로그인 변경은 agy 실행이 없을 때만 할 수 있으므로, 지금 머신 로그인과 다른 계정이 필요한 실행은 앞선 agy 실행이 끝날 때까지 시작을 기다린다. 기다리는 실행은 대기 사유를 「agy 계정 순서 대기」로 보인다.
- 계정 고정이 지켜지는 구간: agy 하위 실행을 맡길 수 있는 실행 구성(agy 구현 위임이나 agy 리뷰어)의 세션은 띄울 때 그 저장소의 계정을 예약한다. 머신 로그인이 그 계정일 때만 세션을 시작하고, 예약이 살아 있는 동안(세션이 끝날 때까지) 다른 계정으로의 머신 로그인 변경을 막는다. agy 하위 실행을 쓰지 않는 구성의 세션은 예약하지 않는다.
- 같은 계정을 쓰는 실행끼리는 지금처럼 동시에 돈다.
- 결정: 순서 대기가 한 계정을 굶기지 않게, 기다리는 실행이 있으면 지금 계정의 새 실행을 더 시작하지 않고 실행이 비는 대로 계정을 바꾼다 — 그렇지 않으면 바쁜 저장소가 로그인을 계속 쥔다.

## 7. 실패와 중단

- 로그인 창이 끝나기 전에 서버가 죽으면: 계정별 로그인은 머신 로그인을 건드리지 않으므로 되돌릴 것이 없다. 그 자리는 준비 안 됨으로 남고 다시 로그인하면 된다.
- 실행 중 그 계정의 로그인이 만료되면 지금의 자격 실패 처리(자격 대기와 재로그인 안내)를 그 계정에만 적용한다.
- 저장소가 정한 계정의 자리가 삭제되면 그 저장소의 agy 실행은 「계정 준비 필요」로 멈춘다.
- 능력 표지가 실행 중간에 바뀌면 이미 시작한 실행은 그대로 두고 다음 실행부터 새 값으로 판정한다.

## 8. 검증

새 테스트이고 괄호 안은 구현 전에 실패하는 이유다.

| 수용 기준 | 확인 |
|---|---|
| 저장소 정책이 agy 항목을 저장·검증·충돌 거절한다 | `server/limit-policy-settings.test.js`, `server/worker/queue-store.test.js` (agy가 빈 정책) |
| 계정 탭에 agy 묶음이 Claude·Codex와 같은 부품으로 보이고, 실제 설정 저장 요청으로 기본 계정이 저장되며, 계정 목록 응답에 준비 상태가 실려 「재로그인 필요」가 표시된다 | `app/views/settings-dialog/` 테스트, `server/workspace-accounts.test.js`, `server/routes/agy-usage.test.js`, 1280px·390px 화면 확인 (묶음 없음, agy 키 거절, `isolated` 미전달) |
| 기본 계정 없이 허용 목록만 있는 저장소와 기다림만 저장한 저장소가 §4의 조합대로 동작한다 | `server/worker/queue-store.test.js`, `server/worker/scheduler.test.js` |
| 능력이 있으면 실행과 그 저장소 세션에 `DOTFILES_AGY_ACCOUNT`가 실린다 | `server/worker/scheduler.test.js` (변수 없음) |
| 서로 다른 계정의 두 실행이 동시에 시작되고 보류가 계정별로 걸린다 | `server/worker/scheduler.test.js` (활성 계정 표적 하나) |
| 한도 뒤 전환이 머신 로그인 변경 없이 다음 실행의 계정만 바꾼다. 머신 로그인이 A인 채로 B의 모델 지원 여부에 따라 재개가 갈린다 | `server/worker/agy-active-account.test.js` (활성 자리만 검증 통과) |
| 같은 계정 보류에 묶인 두 저장소 가운데 전환을 허용한 저장소의 시도만 대체 계정으로 재개된다 | `server/worker/provider-health.test.js` (고른 계정을 모든 시도에 넘김) |
| 계정 지정 실패가 머신 로그인으로 대신 실행되지 않는다 | `server/worker/scheduler.test.js` |
| 능력이 없으면 다른 계정의 실행이 순서 대기하고 굶지 않으며, 기다리던 실행이 시작된다 | `server/worker/scheduler.test.js` |
| 능력이 없을 때, 저장소 A의 세션이 뜬 뒤 첫 agy 하위 실행을 맡기기 전에 저장소 B가 머신 로그인을 바꾸지 못한다(두 부모가 시간차를 두고 위임) | `server/worker/scheduler.test.js` |
| 재로그인·계정 추가가 능력이 있을 때 계정별 로그인 명령을 쓴다. 계정 추가는 이메일을 먼저 받아 자리를 정하고, 등록된 자리가 없을 때도 동작한다 | `server/routes/account-login.test.js`, `app/views/usage-meter` 테스트 (머신 잠금 명령, 대상 없는 시작) |
| agy 설정이 없는 저장소의 동작이 지금과 같다 | 기존 테스트 보존 확인 |

`npm run tsc`, `npm run lint`, 변경 파일 `npx prettier --write`, `npx vitest run --reporter=dot` 전체 통과.

## 9. 착지 뒤 확인

1. Worker — 머지 관측 뒤 공유 서버 배포. 확인: `bdui-shared restart` 뒤 프로세스 경로·포트·응답.
2. 사람 — 능력 표지가 `per_account`일 때, 계정마다 「재로그인」을 한 번씩 눌러 Google 로그인을 마친다. 브라우저 로그인은 사람만 할 수 있다. 확인: 계정 목록에서 「재로그인 필요」 표시가 사라진다.
3. 사람 — 두 저장소에 서로 다른 agy 계정을 고정하고 agy 작업을 하나씩 올린다. 능력 표지가 `per_account`이면 두 실행이 동시에 돌고 각 계정의 사용량만 오르는지 본다. `unavailable`이면 둘이 순서대로 돌고 기다리던 작업이 시작되는지 본다.

중단 뒤에는 대상 커밋의 배포 성공부터 다시 확인하고, 계정 목록의 준비 상태와 이미 올린 작업의 시도 기록을 대조해 끝나지 않은 단계만 한다.

## 10. 경계·후속

| 종류 | 저장소/rig | admission 클래스 | 분할 근거 | 선행(blocked_by) | Bead ID |
|---|---|---|---|---|---|
| 형제 | dotfiles | user_request | independently_approvable_failable_resumable_external_effect: 실제 로그인 실험 결과에 따라 실패할 수 있다 | 없음 | dotfiles-5q17 |
| 형제 | beads-ui | user_request | independently_approvable_failable_resumable_external_effect: 이 스펙은 공용 흐름 위에 능력만 더한다 | dotfiles-sbup | UI-kfu5 |

## 11. 결정 (ADR 후보)

- 전제: ADR UI-lruxt — 머신 로그인의 재로그인 복귀 기록 규칙을 그대로 따르고, 계정별 로그인에는 적용하지 않는다.
- 전제: ADR UI-83wd — 승계된 시작 계정 기록과 하위 한도의 계정 귀속을 agy의 실행별 계정에도 같게 쓴다.
- 전제: ADR dotfiles/dotfiles-83usw — 쉬는 agy 계정의 사용량은 마지막 관측값이다.
- 전제: ADR dotfiles/dotfiles-5q17 — agy 실행기가 지정된 계정의 전용 홈과 잠금으로 실행하고, 지정에 실패하면 머신 로그인으로 대신 실행하지 않는다.
- agy 실행의 계정을 머신 로그인 하나에서 실행별 지정으로 바꾸고, 지정에 실패하면 머신 로그인으로 대신 실행하지 않는다. ① 되돌리려면 저장소 정책, 실행 환경, 보류 표적, 로그인 버튼, dotfiles 실행 입구를 함께 바꿔야 한다. ② 같은 머신에서 agy가 저장소마다 다른 계정으로 도는 것과 준비 안 된 계정에서 실행이 멈추는 것은 맥락 없이는 놀랍다. ③ 머신 로그인을 순서대로 바꾸는 안은 동시에 돌 수 없어 사용자가 기각했고(2026-12-09), 실패 때 머신 로그인으로 대신 실행하는 안은 다른 계정의 사용량을 쓴다. ④ 규칙이 두 저장소와 설정·실행·보류에 걸쳐 있다. `summary`: "agy 실행은 저장소가 정한 계정을 실행별로 받아 계정별 홈에서 돌고, 계정 지정에 실패하면 머신 로그인으로 대신 실행하지 않는다" → ADR
- 계정별 실행을 쓸 수 없을 때의 순서 실행 — 능력 표지에 따른 대체 동작이고 대기 순서는 운영 세부(기본 제외)다. → ADR 아님
- 저장소 설정과 서버 전체 설정의 우선순위 — Claude·Codex의 기존 규칙을 agy에 그대로 적용한다. → ADR 아님
