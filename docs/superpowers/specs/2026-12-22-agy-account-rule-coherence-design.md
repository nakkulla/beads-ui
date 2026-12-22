---
scope:
  - server/worker/provider-health.js
  - server/worker/queue-store.js
  - server/worker/wait-judgment.js
  - server/routes/agy-usage.js
  - app/views/usage-meter.js
  - app/views/settings-dialog/limit-policy-editor.js
  - docs/ui-baseline.md
---

# agy 계정 전환 규칙 정합: 남은 보류 해제와 계정별 Worker 상태 표시 (UI-3drb)

## 1. 목표

2026-12-22 UI-rkhm의 agy 구현 리뷰가 개인 한도로 끝났는데 Worker는 계정을 바꾸지 않았다. 조사에서 세 가지가 어긋나 있었다. 한도가 풀린 지 9일 된 보류가 허용 계정 하나에 남아 그 계정이 후보에서 빠져 있었다. 사용량 창은 머신 로그인에만 `active`를 붙여, Worker가 실제로 쓰는 계정과 보류된 계정을 읽을 수 없었다. 전환 기준 칸이 꺼져 있으면 어떻게 되는지도 화면에 없었다.

이 스펙이 끝나면:

- 실행이 하나도 붙지 않은 agy 계정 보류도 그 계정의 전용 조회로 회복을 확인해 풀린다.
- 사용량 창의 agy 계정 줄에서 머신 로그인 여부, Worker 보류(모델과 다음 확인 시각), 그 계정에 고정된 실행 수를 읽는다.
- 설정의 전환 기준 칸이 꺼져 있을 때의 뜻이 그 칸 옆에 보인다.
- agy 계정을 언제 누가 어떤 기준으로 정하고 바꾸는지가 §3 한 표에 있다.

비목표:

- 중계 하위 에이전트가 실행한 리뷰의 한도 감지 — UI-z3nj
- 리뷰 직전에 계정을 다시 고르는 장치와 실행 도구 사전 확인의 여유 기준 — 만들지 않는다(§3 결정)
- 전환 기준의 기본값과 후보 순서 변경 — 저장소 설정을 그대로 따른다(§3 결정)
- Worker·모니터 카드에 agy 계정 표시
- Claude·Codex 사용량 창의 표지와 안내 문구

## 2. 검증된 전제

기준 커밋 beads-ui `5c321146e91cebe644d262a909c8136a9781757f`, dotfiles `545809d3ac306aec5c3df960c2617ed4e2b919ca`.

- Worker는 부모 실행을 띄울 때 agy 계정을 정한다. 기본 계정이 보류되지 않았고 기준에 닿지 않았으면 그 계정이다. 기본 계정이 없거나, 보류됐거나 기준에 닿았고 방식이 전환이면 허용 목록에서 후보를 찾는다. 후보가 없으면 부모 실행은 기본 계정이나 허용 목록의 계정에 그대로 고정된다 — server/worker/scheduler.js:3352, server/worker/scheduler.js:3538
- 후보는 저장소의 후보 순서 설정으로 정렬한 뒤(주간 사용률 순이면 같을 때 허용 목록 순), 보류가 없고 새로 조회한 사용량이 기준에 닿지 않은 첫 계정이다 — server/worker/agy-active-account.js:163, server/worker/usage-switch-policy.js:55
- 저장소에 agy 설정이 없으면 계정을 고정하지 않고, 방식만 저장되고 기본·허용 계정이 없으면 머신 로그인을 쓴다 — server/worker/scheduler.js:3373, server/worker/scheduler.js:3391
- 전환 기준이 비어 있으면 사용량이 100%에 닿은 구간만 한도로 본다 — server/worker/usage-switch-policy.js:15, server/worker/usage-switch-policy.js:33
- 정한 계정은 실행의 환경 변수로 넘어가고 그 실행이 도는 동안 바뀌지 않는다 — server/worker/scheduler.js:30231, server/worker/scheduler.js:31262
- 계정을 고를 때 그 계정에 걸린 보류가 있으면 후보에서 뺀다. 부모 실행은 모델을 가리지 않고 그 계정의 모든 보류를 본다 — server/worker/scheduler.js:3423, server/worker/scheduler.js:3438
- agy 실행 도구는 하위 실행 직전에 Gemini 주간·5시간 두 구간의 사용량을 조회하고, 그중 남은 양이 0인 구간이 있을 때만 시작 전에 사용량 한도로 끝낸다 — dotfiles src/shared/skills/tools/agy-runner-bridge/scripts/runner.py:922, src/shared/skills/tools/agy-runner-bridge/scripts/runner.py:1245
- agy 사용량 한도 보류의 확인은 보류 종류가 계정별 자격 보류이거나 계정별 실행 시도가 붙어 있을 때만 계정 전용 조회 경로를 탄다. 머신 로그인 방식 시도가 함께 붙어 있으면 전용 조회 뒤 그 시도들을 머신 로그인 경로로 따로 처리한다 — server/worker/provider-health.js:1933, server/worker/provider-health.js:1945
- 전용 조회 경로는 개인 한도의 리셋 시각 전이거나 리셋 시각을 모르면 회복을 확인하지 않고, 붙은 시도가 없어도 회복이 확인되거나 자리가 사라졌으면 보류를 해제한다 — server/worker/provider-health.js:2157, server/worker/provider-health.js:2240
- 붙은 시도가 없는 보류는 머신 로그인 경로로 간다. 그 경로는 머신 로그인이 보류 계정과 같고 agy 실행이 하나도 없을 때만 회복을 검증한다 — server/worker/agy-active-account.js:622, server/worker/agy-active-account.js:654
- 보류의 구성원 조회는 후속 시도가 이어받은 시도를 세지 않는다. 그런 시도의 구성원 기록만 남은 보류는 붙은 시도가 없는 보류로 판정된다 — server/worker/queue-store.js:17473, server/worker/queue-store.js:10547
- 2026-12-22 15:45 KST 전역 보류 상태: agy 계정 하나에 `gemini-4-neon-high` 사용량 한도 보류가 2026-12-09부터 남아 있다. 리셋 시각은 2026-12-13이고 다음 확인 시각은 계속 갱신된다. dotfiles 큐에는 이 보류를 가리키는 구성원 기록이 하나 있는데, 그 시도는 2026-12-09에 후속 시도가 이어받았고 Bead는 머지되어 닫혔다 — `python3 -m json.tool "$HOME/.local/state/bdui/provider-holds.json"`, `python3 -m json.tool "$HOME/.local/state/bdui/dotfiles-fdf036ac32f8/queue.json"`의 `provider_hold_members`와 `attempts`
- 2026-12-22 15:58 KST 그 보류 계정의 전용 조회 판정(§4가 쓰는 판정)은 회복이다(주간 15%, 5시간 25%, 보류 모델 지원). 같은 시각 보류는 남아 있었다 — 기준 커밋의 `observeIsolatedAgy`를 그 자리, `gemini-4-neon-high`, 빈 정책으로 호출
- 보류가 해제되면 정산이 그 보류를 가리키던 구성원 기록을 지운다. Claude 부모의 위임 리뷰 구성원이던 시도는 후속 시도 유무를 보기 전에 공급자 대기 상태로 바뀐다. Codex 부모의 것은 후속 시도가 있으면 바뀌지 않는다 — server/worker/queue-store.js:17941, server/worker/queue-store.js:17966
- 미확인: 그 보류가 머신 로그인 경로의 어느 조건에서 막혔는지 — 확인 시각에 머신 로그인은 보류 계정과 같았으므로 계정 불일치는 아니고, 다른 agy 실행 유무나 머신 로그인 검증 가운데 하나인데 서버가 그 판정을 기록으로 남기지 않는다.
- 대기 판정은 Bead마다 최신 시도만 보고 완료 목록에 있거나 닫힌 Bead를 건너뛴다. 그래서 끝난 Bead의 낡은 시도는 공급자 대기로 바뀌어도 대기 행이 되지 않는다 — server/worker/wait-judgment.js:649, server/worker/wait-judgment.js:921
- 사용량 창은 `/api/agy-usage`를 읽는다. 계정 줄에는 `active` 표지와 상태 글 자리가 있고, 창 아래에 모든 공급자 공통 안내 문구가 있다 — app/views/usage-meter.js:595, app/views/usage-meter.js:2831, app/views/usage-meter.js:2878, app/views/usage-meter.js:3373
- Claude 사용량 응답은 전역 보류를 읽어 계정 줄에 표지를 더한다. 읽기에 실패하면 응답을 그대로 둔다 — server/routes/claude-usage.js:630
- agy 사용량 응답은 자리별 준비 상태와 계정별 로그인 능력을 싣는다 — server/routes/agy-usage.js:388, server/routes/agy-usage.js:527
- `/api/agy-usage`를 읽는 곳은 사용량 창, 설정의 계정 목록, 새 화면 전송 계층이다 — app/views/usage-meter.js:595, app/views/settings-dialog/account-catalog.js:53, app/next/transport.js:60
- 전환 기준 칸은 「기준 사용」 체크와 1–99 숫자 칸, 「% 이상이면 미리 전환」 안내로 그려지며 세 러너가 같은 부품을 쓴다. 방식이 기다림이어도 칸은 흐리게만 그려진다 — app/views/settings-dialog/limit-policy-editor.js:416, app/views/settings-dialog/limit-policy-editor.js:477, app/views/settings-dialog/limit-policy-editor.js:497
- 등록된 모든 저장소의 실행 중 시도를 한 번에 훑는 조회가 있다 — server/worker/balance-runtime.js:238

## 3. 전환 규칙

계정별 실행을 쓸 수 있는 환경에서 agy 계정은 아래 순서로 정해지고 바뀐다. 5행만 이 스펙이 바꾼다.

| 시점 | 판정하는 곳 | 기준 | 결과 |
| --- | --- | --- | --- |
| 1. 부모 실행 시작 | Worker | 기본 계정이 보류되지 않았고 전환 기준에 닿지 않았으면 그 계정. 기본 계정이 없거나, 막혔고 방식이 전환이면 허용 목록을 후보 순서 설정대로 보아 보류가 없고 기준에 닿지 않은 첫 계정 | 그 실행과 그 실행이 맡기는 agy 하위 실행에 고정. 후보가 없으면 기본 계정이나 허용 목록의 계정에 그대로 고정되고 하위 실행이 2행에서 멈춤 |
| 2. agy 하위 실행 직전 | 실행 도구 | Gemini 주간·5시간 구간 가운데 남은 양이 0인 구간 | 시작하지 않고 사용량 한도로 끝남 → 4 |
| 3. 하위 실행 도중 | 공급자 응답 | 개인 한도 429 | 사용량 한도로 끝남 → 4 |
| 4. 한도 뒤 | Worker | 실패한 실행의 계정과 모델 | 그 계정·모델에 보류. 허용 후보가 확인되면 같은 리뷰를 다른 계정으로 재개(UI-903n, UI-z3nj) |
| 5. 보류 해제 | Worker 확인 주기 | 리셋 시각 뒤 그 계정의 전용 조회 | 회복이 확인되면 해제. 붙은 실행이 없어도 같다(§4) |
| 6. 머신 로그인 전환 | 서버 전체 설정 | 서버 전체 agy 정책 | 터미널에서 직접 띄운 agy, agy 설정이 없는 저장소, 방식만 저장하고 기본·허용 계정이 없는 저장소에 적용 |

- 결정: 실행별 계정 고정은 바꾸지 않는다 — 머신 로그인은 한 자리뿐이라 그것을 따라가면 한 계정의 한도가 모든 저장소를 멈춘다(ADR UI-wksu).
- 결정: 리뷰 직전에 계정을 다시 고르는 장치는 만들지 않는다 — 사용자 결정 2026-12-22. ADR UI-wksu의 실행별 고정을 그대로 두는 것이고, 4행이 같은 경우를 자동으로 처리한다.
- 결정: 전환 기준이 꺼져 있을 때의 뜻(한도에 닿은 뒤 전환)과 후보 순서는 바꾸지 않는다 — 사용자 결정 2026-12-22. Claude·Codex와 같은 규칙을 유지하고 값은 저장소 설정에서 넣는다.

## 4. 붙은 실행이 없는 보류의 해제

붙은 시도는 기존 구성원 조회가 세는 시도다. 후속 시도가 이어받은 시도의 기록만 남은 보류는 붙은 시도가 없는 보류다.

agy 사용량 한도 보류에 붙은 시도가 하나도 없고, 계정별 실행을 쓸 수 있고, 보류된 계정의 자리가 준비돼 있으면 그 계정의 전용 조회로 회복을 판정한다.

- 회복은 그 계정의 지금 사용량과 모델 목록으로 판정한다. 보류된 모델을 쓸 수 있고 한도에 닿은 구간이 없어야 한다. 저장소의 선제 전환 기준은 이 판정에 쓰지 않는다.
- 개인 한도 보류는 알려진 리셋 시각 전에는 조회하지 않는다. 리셋 시각을 모르면 기존 확인 주기마다 실제로 전용 조회를 한다.
- 머신 로그인이 어느 계정인지, 다른 agy 실행이 돌고 있는지는 이 판정에 쓰지 않는다.
- 자리가 삭제됐거나 다시 등록됐으면 기존처럼 계정 부재로 해제한다.
- 조회가 실패하거나 결과가 확정되지 않으면 보류를 유지하고 다음 주기에 다시 확인한다.
- 확인하는 동안 그 보류에 시도가 붙으면 해제하지 않고 기존 구성원 처리를 따른다.
- 해제할 때 남아 있던 낡은 구성원 기록은 지운다. 후속 시도가 이어받았거나 Bead가 이미 끝난 그 시도는 재개하지 않고, Worker·모니터에 새 대기 행으로 나타나지 않는다.
- 시도가 붙은 보류는 바꾸지 않는다. 계정별 자격 보류, 계정별 실행 시도가 붙은 보류, 머신 로그인 방식 시도가 붙은 보류, 두 방식이 함께 붙은 보류의 확인·후보 선택·재개는 지금과 같다. 계정별 실행 능력이 없는 환경과 준비되지 않은 자리도 기존 머신 로그인 경로를 쓴다.
- 이미 남아 있는 보류는 배포 뒤 정상 확인 주기에서 같은 규칙으로 풀린다. 상태 파일을 손으로 고치지 않는다.

## 5. 사용량 창의 계정별 Worker 상태

`/api/agy-usage`의 계정 줄에 Worker 상태를 더한다. 예: `worker: { holds: [{ kind, model, resets_at, next_probe_at }], pinned_runs: 2 }`.

- 보류는 전역 공급자 보류의 agy 표적 가운데 계정 키가 그 자리 하나에 대응되는 것이다. 계정을 가리키지 않는 표적은 싣지 않는다.
- 고정 실행 수는 등록된 저장소들의 실행 중 시도 가운데 계정별 실행으로 그 계정에 고정된 것의 수다. agy 하위 실행을 맡길 수 있어 고정된 Claude·Codex 부모 실행도 센다.
- Worker 상태를 읽지 못하면 그 항목만 빼고 기존 응답을 그대로 보낸다. 기존 필드는 바꾸지 않는다.

사용량 창은 agy 계정 줄의 기존 상태 글 자리에 글로만 그린다. 새 칩과 버튼은 없다.

- 계정별 실행 능력이 있으면 머신 로그인 자리의 표지 글을 `active` 대신 `머신 로그인`으로 쓴다. 능력이 없으면 `active`를 유지한다.
- 보류마다 한 줄: `Worker 보류 · <모델> · <시각> 이후 확인`. 시각은 리셋 시각이 남아 있으면 그 시각, 지났거나 없으면 다음 확인 시각이다. 둘 다 없으면 `Worker 보류 · <모델> · 확인 대기`다. 장애 보류는 `Worker 보류(장애)`, 자격 보류는 `Worker 보류(로그인)`으로 종류를 붙인다.
- 고정 실행이 1건 이상이면 `Worker 실행 <n>건이 이 계정 사용 중` 한 줄.
- 재료가 없는 줄은 그리지 않는다.
- agy 창이고 계정별 실행 능력이 있으면 창 아래 안내 문구를 `전환은 머신 로그인만 바꿉니다. 저장소에서 계정을 지정한 Worker 실행은 그 계정에 고정됩니다.`로 쓴다. 그 밖에는 기존 문구다.
- 좁은 화면에서 상태 글은 줄을 넘기고 폭을 넘치지 않는다(docs/design-system.md의 폭 넘침 탐침).

## 6. 전환 기준 칸의 안내

방식이 전환이고 「기준 사용」이 꺼진 구간에 `끄면 한도에 닿은 뒤에 전환` 안내를 보인다. 방식이 기다림이면 이 안내를 보이지 않는다. 세 러너가 같은 부품을 쓰므로 Claude·Codex·agy에 같은 글이 보인다. 동작은 바뀌지 않는다.

## 7. 새 기능의 위치와 복귀

| 예시 | 대상 | 출처 | 공통 또는 레인 위치 | 클릭 | 모바일 | 실패 | 검증 | 복귀 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| STATUS | agy 계정의 Worker 보류와 고정 실행 수 | `/api/agy-usage` 계정 줄의 Worker 상태 | 전역 사용량 창의 agy 계정 줄 상태 글 자리 | 없음(읽기 전용) | 상태 글이 줄을 넘김 | 읽기 실패 시 줄을 그리지 않음 | E14 | 사용량 창을 닫아 원래 화면으로 |
| SETTING | 저장소 한도 정책의 전환 기준 | 저장소 한도 정책 값 | 공통 설정의 계정 탭 전환 기준 칸 | 없음(안내 글) | 좁은 화면에서 칸 아래로 줄바꿈 | 정책을 읽지 못하면 기존 표시 | E02 | 설정을 닫아 원래 화면으로 |

docs/ui-baseline.md의 E14·E02 행에 새 표시와 보존 검사를 연결한다.

## 8. 실패와 중단

- 확인 도중 서버가 재시작되면 보류와 다음 확인 시각은 저장돼 있으므로 다음 주기에 다시 판정한다.
- 전용 조회가 계속 실패하는 계정의 보류는 남는다. 사용량 창의 보류 줄이 그 상태를 보여 준다.

## 9. 검증

새 시험이고 괄호 안은 구현 전에 실패하는 이유다.

| 수용 기준 | 확인 |
| --- | --- |
| 붙은 시도가 없는 계정별 보류가 리셋 시각 뒤 전용 조회에서 회복이 확인되면 해제된다. 머신 로그인이 다른 계정이고 다른 agy 실행이 도는 중에도 같다 | `server/worker/provider-health.test.js` (머신 로그인 경로로 가서 대기) |
| 알려진 리셋 시각 전, 한도에 닿은 구간이 남은 경우, 조회 실패에서는 보류가 남는다 | `server/worker/provider-health.test.js` |
| 리셋 시각을 모르는 붙은 시도 없는 개인 한도 보류가 확인 주기에 전용 조회를 받아, 회복이면 해제되고 조회 실패면 남는다 | `server/worker/provider-health.test.js` (리셋 시각이 없으면 조회를 건너뜀) |
| 확인 도중 시도가 붙으면 해제하지 않는다 | `server/worker/provider-health.test.js` |
| 후속 시도가 이어받은 시도의 구성원 기록만 남은 보류가 해제되고 그 기록이 남지 않는다 | `server/worker/provider-health.test.js` (해제 자체가 일어나지 않음) |
| 그렇게 해제된 뒤 낡은 시도는 재개되지 않고 Worker·모니터의 대기 행으로 나타나지 않는다 | `server/worker/queue-store.test.js`, `server/worker/wait-judgment.test.js` 보존 검사 |
| 능력이 없는 환경, 준비되지 않은 자리, 계정별 자격 보류, 시도가 붙은 보류(계정별·머신 로그인·두 방식 혼합)는 기존 경로와 결과를 그대로 쓴다 | `server/worker/provider-health.test.js`, `server/worker/provider-health.cross-candidate.test.js` 보존 검사 |
| 사용량 응답의 계정 줄에 그 계정의 보류와 고정 실행 수가 실리고, 읽기 실패 때는 기존 응답 그대로다 | `server/routes/agy-usage.test.js` (항목 없음) |
| 사용량 창이 능력에 따라 표지 글을 바꾸고 보류 줄·고정 실행 줄·안내 문구를 그리며, 재료가 없으면 그리지 않는다 | `app/views/usage-meter.test.js` (`active` 고정, 줄 없음) |
| Claude·Codex 사용량 창의 표지와 안내 문구는 그대로다 | `app/views/usage-meter.test.js` 보존 검사 |
| 저장소 계정 탭에서 방식이 전환이고 기준이 꺼진 구간에만 안내가 보인다. 기준을 켜거나 방식이 기다림이면 보이지 않는다 | `app/views/settings-dialog/execution-pane.test.js` (안내 없음) |
| 사용량 창이 1280px과 390px에서 폭을 넘치지 않는다 | 두 폭의 화면 캡처 |

`npm run tsc`, `npm run lint`, 변경 파일 `npx prettier --write`, `npm test -- --reporter=dot` 전체 통과.

## 10. 착지 뒤 확인

1. Worker가 PR 머지를 확인한 뒤 `repo-ops/script/deploy`로 공유 서버를 배포하고 적용 커밋, 프로세스 경로와 포트, HTTP 응답을 대조한다.
2. 운영자 인계: 구현 세션은 완료 보고서의 남은 것에 `agy 사용량 창에서 §2의 오래된 보류 줄이 사라졌는지, 머신 로그인 표지와 안내 문구가 보이는지 확인` 한 줄을 남긴다. 보류가 풀렸는지는 사용량 창의 Worker 보류 줄로 읽으며, 이 확인은 Bead를 닫는 조건이 아니다. 지금 자료로 볼 수 없는 고정 실행 줄은 §9의 컴포넌트 시험으로 확인한다.

중단되면 배포된 커밋과 배포 결과를 읽고 아직 확인하지 않은 단계부터 잇는다.

## 결정 (ADR 후보)

- 전제: ADR UI-wksu — agy 계정은 실행마다 고정하고 보류·전환·사용량 검증을 그 계정에 귀속한다. 붙은 실행이 없는 보류의 해제도 이 귀속을 그대로 적용한다.
- 리뷰 직전에 계정을 다시 고르는 장치를 만들지 않는다 — 새 선택이 아니라 ADR UI-wksu의 실행별 고정을 그대로 두는 것이다(조건 4 불충족: 근거가 그 ADR에 있다) → ADR 아님
- 붙은 시도가 없는 계정별 보류를 전용 조회로 해제한다 — 기본 제외(운영 세부): ADR UI-wksu의 계정 귀속 안에서 확인 경로의 범위만 넓힌다 → ADR 아님
- 사용량 창의 표지·상태 글과 전환 기준 안내 — 기본 제외(UI 표지와 문구) → ADR 아님
