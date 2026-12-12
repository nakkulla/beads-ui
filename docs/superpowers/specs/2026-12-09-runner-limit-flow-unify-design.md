---
scope:
  - server/worker/agy-active-account.js
  - server/worker/runner/agy.js
  - server/worker/runner/provider-outage.js
  - server/worker/runner/codex.js
  - server/worker/session-ref-transcript.js
  - server/worker/scheduler.js
  - server/worker/queue-store.js
  - server/worker/notify.js
  - server/worker/provider-health.js
  - server/codex-active-return.js
  - server/claude-active-return.js
  - server/index.js
  - server/ws/worker-handlers.js
  - generated/contracts/
---

# 세 러너의 한도 대응을 한 흐름으로 합치고 하위 한도 질문 창을 유지한다 (UI-kfu5)

## 1. 목표

2026-12-09 같은 agy 계정의 주간 한도 하나로 세 작업(dotfiles-l5gfa, Cortex-1nks, UI-4kte)이 멈췄다. 한 건은 공급자 보류가 됐지만 전환하지 않았고, 두 건은 계정 근거가 있는데도 「확인 필요」로 남았다. agy 단독 실행과 agy 구현 위임은 한도를 읽는 경로 자체가 없고, agy는 쉬는 중에 계정을 옮기지 않으며 전환 알림도 없다.

이 스펙이 끝나면:

- Claude·Codex·agy의 한도 대응이 같은 순서(계기 → 계정 귀속 → 보류 → 후보 선택 → 전환 → 검증 → 재개 → 알림)로 동작하고, 러너별 차이는 §3 표의 항목뿐이다.
- agy 단독 실행이 실행 중 한도에 걸리면 재시도 횟수를 쓰지 않고 그 계정 보류로 가서, 허용 계정으로 전환되거나 리셋되면 같은 작업을 이어 간다.
- agy 구현 위임의 한도가 실패 계정에 귀속되고, 허용 계정이 검증되면 부모 세션이 이어 간다.
- 계정 근거가 있는 agy 하위 실행 한도는 그 결과가 세션에 어떤 모양으로 전달됐든 그 계정 보류에 묶인다.
- 하위 실행 한도로 세션이 질문을 띄운 창은 닫지 않는다. 원래 모델을 다시 쓸 수 있게 되면 답 없는 질문 창만 끝내고 같은 세션을 이어 간다(사용자 결정 2026-12-09). 부모가 Claude든 Codex든 같다.
- agy도 쉬는 중에 한도에 닿은 활성 계정을 옮기고 기본 계정으로 돌아오며, 모든 agy 전환이 Claude·Codex와 같은 Discord 알림을 보낸다.

비목표:

- 저장소별 agy 설정·계정 고정·계정별 동시 실행 — UI-wksu
- agy 계정별 분리 실행 — dotfiles-5q17
- 하위 한도 때 세션이 묻는 질문의 형식과 구현 모드 결과의 계정 표지 — dotfiles-sbup(이 스펙은 소비자)
- 호출 중 한도의 리셋 전 전환과 agy 리프 보류 알림 문구 — UI-na3c(착지함, 이 스펙은 그 결과 위에 쓴다)
- 다른 모델로의 자동 대체. 모델을 바꾸는 것은 세션의 질문에 사람이 답할 때뿐이다.

## 2. 검증된 전제

기준 커밋 `151cccea15c218149f285252c7c94ef65bc48442`.

- agy 러너 정의에는 한도 분류 함수가 없고, 비성공 결과는 `turn_failed`로 끝난다 — server/worker/runner/agy.js:400, server/worker/runner/session.js:432
- `turn_failed`는 환경 계열 재시도로 가며 한도 문구는 어떤 환경 패턴에도 맞지 않는다 — server/worker/failure-class.js:132, server/worker/failure-class.js:497
- 하위 agy 결과는 `mode === 'review'`일 때만 한도 결과로 읽는다 — server/worker/runner/provider-outage.js:637
- 하위 한도의 회복 분류는 부모 러너의 분류 함수를 부르는데 Codex 러너에는 그 함수가 없다 — server/worker/scheduler.js:3769, server/worker/runner/codex.js:548
- 하위 한도는 상위 계정의 근거로 쓰지 않고, 귀속 못 한 하위 한도는 보류 없이 대기로 끝난다 — server/worker/scheduler.js:3774, server/worker/scheduler.js:3777
- 리뷰 호출과 짝이 맞고 계정 표지가 저장 자리 하나와 일치하면 리뷰 입력 대조가 실패해도 계정 보류는 건다 — server/worker/scheduler.js:3965
- 그러나 대체 계정 시도와 재개 예약은 대조된 리뷰 입력이 있는 시도에만 한다. 대조에 실패한 시도는 보류만 되고 이어지지 않는다 — server/worker/provider-health.js:1787, server/worker/queue-store.js:13038
- 후보 전환 판정에 드는 보류 구성원은 `paused` 시도뿐이다 — server/worker/queue-store.js:8331
- 하위 결과는 `user` 기록의 `<task-notification>` 문자열과 그 호출의 도구 결과에서만 읽는다 — server/worker/runner/provider-outage.js:625
- 자동 창의 대화 기록을 실행 로그로 옮길 때 `user`·`assistant`·`result` 기록이 통과하고, Claude 자동 창에서는 백그라운드 작업 알림(`queued_command` 첨부 기록과 `queue-operation` 기록)도 통과한다. 다른 첨부 기록은 빠진다 — server/worker/session-ref-transcript.js:28, server/worker/session-ref-transcript.js:411, server/worker/hub-attempt-start.js:87(기준 `bd2d3951a49a29d6ce5341510ab63cb48910a1dc`, UI-w3g9 착지). 그 알림 모양을 읽는 공용 함수가 있다 — server/worker/runner/claude-task-notification.js:16
- 2026-12-09 두 사례는 읽히는 모양이 아니었다(실행한 확인: 두 세션 기록에서 리뷰 호출 뒤 `bridge_result`가 든 기록을 찾음). UI-4kte는 세션이 실행 도구의 상태 조회 명령으로 결과를 읽었고 알림은 `queued_command` 첨부 기록으로 왔다. Cortex-1nks는 호출과 결과 사이에 대화 압축이 있었고 알림이 같은 첨부 기록으로 왔다. 같은 날 보류에 성공한 dotfiles-l5gfa는 `user` 기록의 알림 문자열이었다. 세 건 모두 호출 줄과 `account_key`는 정상이었다.
- 질문이나 계획 승인을 기다리는 창은 결과 줄로 닫지 않는다 — server/worker/scheduler.js:16877
- 질문 대기 창은 「결과 미확인」으로 표시된다 — server/worker/scheduler.js:16633, server/ws/worker-handlers.js:2993
- Worker가 열린 창에 할 수 있는 조작은 종료 요청뿐이다 — server/worker/tmux-launcher.js:880
- 보류가 풀리면 창이 닫힌 시도를 같은 세션으로 다시 띄운다 — server/worker/scheduler.js:26830
- 재개한 대화가 없을 때의 처리는 결과가 아예 없을 때만 검사한다 — server/worker/scheduler.js:3455. dotfiles 실행 도구는 요청한 대화 ID와 실제 대화 ID를 비교한다(agy가 새 대화를 열고 성공할 수 있다) — dotfiles `src/shared/skills/tools/agy-runner-bridge/scripts/runner.py:1263`(기준 `9d8b8f8cb8aeaac4b343e9217c05cff408a54692`)
- Claude·Codex의 쉬는 중 전환·복귀는 한 공용 함수가 맡고 전환·복귀마다 `ops` 채널에 알린다 — server/codex-active-return.js:195, server/index.js:346, server/index.js:389
- 판정에 쓰는 사용량 창과 실행 중 계정의 제외 규칙은 러너마다 다르다. Claude는 5시간·주간 창만 세고 실행 중 시도의 계정을 후보에서 뺀다(세션 전용 로그인은 예외). Codex는 모든 창을 세고 계정 없는 실행이 있으면 전환을 막는다 — server/claude-active-return.js:119, server/claude-active-return.js:120, server/codex-active-return.js:792
- agy의 주기 점검은 균형 모드이거나 출발 기록이 있을 때만 일하고 알림 경로가 없다 — server/index.js:434
- 호출 중 한도(`gemini-individual`)는 실패 계정만 리셋을 기다리고 허용된 다른 계정은 리셋 전에도 시도한다(UI-na3c 착지) — server/worker/agy-active-account.js:511
- 리프 보류 알림의 후보 프로브 문구는 Codex와 agy에서 각자의 설정을 따로 읽어 켠다(UI-na3c 착지) — server/worker/scheduler.js:9151
- dotfiles agy 실행 도구는 구현 모드 한도 결과에 계정 표지를 싣지 않는다 — dotfiles `src/shared/skills/tools/agy-runner-bridge/scripts/runner.py:948`
- 대기 결과 줄의 준비 신호 이름은 dotfiles 계약의 핀 사본에서 읽는다 — server/worker/work-recovery-policy.js:15
- 미확인: agy 단독 실행(Worker의 agy 러너)이 실행 중 한도에 걸렸을 때의 결과 기록 — Worker 기록에 agy 러너 시도가 0건이다. dotfiles 실행 도구의 기록에는 같은 `agy` 실행의 한도 오류(표준 오류의 `RESOURCE_EXHAUSTED`·429·`Individual quota reached`와 같은 실행의 표준 출력)가 있다. 두 실행이 같은 출력 형식인지는 구현에서 대조한다(§5).
- 미확인: 질문 도구의 본문(태그 줄)과 같은 턴의 하위 한도 결과를, 턴이 열려 있는 창의 대화 기록에서 Claude·Codex 모두 읽을 수 있는지 — 지금 Worker는 창의 질문 여부만 창 표지로 읽고 질문 본문은 읽지 않는다. 읽을 수 없는 러너에서는 §6이 일반 질문 창으로 동작한다.

## 3. 공용 흐름

한도 대응은 러너와 무관한 한 판정 순서를 쓴다. 판정 규칙(계기 기준, 후보 자격, 보류와 재개, 알림 문구)은 한 곳에서 정하고 러너별 구현은 아래 능력만 제공한다.

| 능력 | Claude | Codex | agy |
|---|---|---|---|
| 계정 목록·사용량 읽기 | 계정 목록 | 계정 목록 | 저장 자리 목록(쉬는 계정은 마지막 관측값) |
| 판정에 쓰는 사용량 창 | 5시간·주간 | 모든 창 | Gemini 5시간·주간(다른 모델 창은 후보 걸러내기에만) |
| 실행의 계정 근거 | 시작 계정 기록 | 실행별 계정 | 시작 때 활성 자리의 키, 하위 실행은 결과의 `account_key` |
| 전환 단위 | 실행별 계정과 활성 로그인 | 실행별 계정과 활성 로그인 | 활성 로그인 하나 |
| 전환할 수 있는 때 | 언제든 | 계정 없는 실행이 없을 때 | agy 실행과 자격 변경이 없을 때 |
| 실행 중 계정의 후보 제외 | 실행 중 시도가 쓰는 계정은 제외(세션 전용 로그인은 예외) | 실행 중 시도가 쓰는 계정은 제외 | 해당 없음(실행 중이면 전환하지 않는다) |
| 후보의 추가 자격 | 없음 | 크레딧 규칙 | 요청 모델의 지원 근거 |
| 전환 뒤 검증 | 없음 | 없음 | 새 계정의 모델·사용량 확인 |
| 실행 중 선제 중단 | 있음 | 있음 | 없음 |

계기는 넷이고 세 러너가 같다: ① 실행 전 사용량 확인, ② 실행 중이거나 끝난 실행의 한도 응답, ③ 하위 실행의 한도 결과, ④ 쉬는 중 주기 점검. 어느 계기든 같은 후보 선택과 같은 보류·재개·알림을 거친다.

- 결정: agy에는 실행 중 선제 중단을 만들지 않는다 — agy 로그인은 실행 중에 바꿀 수 없다.
- 결정: 허용 목록·기준·순서 설정의 모양과 저장 위치는 바꾸지 않는다 — 저장소별 agy 설정은 UI-wksu의 범위다.
- 결정: 표의 러너별 값은 지금 동작 그대로 옮긴다 — 이 스펙은 판정 순서를 합칠 뿐 Claude·Codex의 기존 판정 결과를 바꾸지 않는다.
- UI-wksu는 이 표의 agy 「전환 단위」에 실행별 계정을 더한다. 그때 판정 규칙은 그대로 두고 능력만 바뀌어야 한다.

## 4. 형제 스펙과 맞춘 약속

아래 두 약속은 dotfiles-sbup이 정의하고 이 스펙이 읽는다. 값이 없거나 모양이 다르면 이 스펙의 새 동작은 일어나지 않고 지금 동작으로 남는다(ADR UI-jlov의 소비자 규칙).

**약속 A — 구현 모드 한도 결과의 계정 표지.** agy 실행 도구의 `mode=implement` 결과가 `error_code=usage_limit`이면 `account_key`에 리뷰 모드와 같은 값(그 호출이 쓴 저장 자리의 64자리 소문자 SHA-256)을 싣는다. 근거가 없으면 `null`이다.

**약속 B — 하위 한도 질문.**

- 준비 신호: Worker는 사람이 답할 수 있는 창으로 띄운 세션에만 환경 변수 `BDUI_LEAF_LIMIT_QUESTION=1`을 준다. 신호가 없는 Worker 세션은 지금처럼 `대기 · recovery:provider`로 끝낸다.
- 질문 본문의 마지막 줄: `한도 질문 태그: leaf_limit · <bead_id> · q=<8자리 소문자 16진수> · launch=<launch_id>`
- 질문이 떠 있는 동안 세션은 결과 줄을 쓰지 않는다. 사람이 `기다리기`를 고르면 세션은 `대기 · recovery:provider`로 끝낸다.
- Worker가 답 없는 질문 창을 끝내고 같은 세션을 재개할 때 지시의 첫 줄은 `한도 회복 재개: leaf_limit · <bead_id> · q=<같은 값> · launch=<같은 값>`이다. 세션은 이 줄을 원래 선택으로 그 하위 실행을 다시 하라는 뜻으로 읽는다.

## 5. agy 실행의 한도 판독과 귀속

**단독 실행(러너 agy).**

- agy 러너가 끝난 실행의 결과와 표준 오류에서 사용량 한도를 분류한다. 분류되면 환경 재시도가 아니라 계정 보류로 간다. 재시도 횟수는 줄지 않는다.
- 보류 계정은 그 실행을 시작할 때 읽어 둔 활성 자리의 키다. 시작 때 키를 읽지 못했으면 지금의 실행 전 확인이 쓰는 활성 계정 표적에 건다.
- 한도 문구와 리셋 시각 판독은 dotfiles 실행 도구가 같은 오류에 쓰는 판독(`runtime_quota_error`, runner.py:994)과 같은 문구를 인식한다.
- 테스트 입력은 dotfiles 실행 도구 기록에 남은 실제 한도 실행을 비식별화해 고정한다. 그 기록과 Worker agy 러너의 출력 형식을 구현에서 대조해, 같으면 그 표본이 단독 실행의 수용 기준이 된다. 다르면 다른 점을 `스펙 이탈`로 적고 단독 실행 판독은 문구 인식만으로 착지하며, 나머지 수용 기준은 그대로 진행한다.
- 재개는 같은 대화(`--conversation`)로 한다. 재개를 요청한 대화 ID와 실제로 시작된 대화 ID를 비교해, 다르면 agy가 새 대화를 연 것으로 보고 그 대화를 이 작업의 새 세션으로 받아들인다. 이미 시작된 그 대화를 다시 띄우지 않는다. 대화를 찾지 못해 결과가 없으면 같은 작업 사본에서 새 세션으로 한 번 시작한다.

**하위 실행 결과의 판독.**

- 하위 한도 결과는 세션에 도착한 모양과 무관하게 읽는다. 적어도 다음을 읽는다: 호출의 도구 결과, `user` 기록의 알림 문자열, 턴 도중에 끼어든 알림 첨부 기록(`queued_command`), 세션이 실행 도구의 상태 조회 명령으로 읽은 결과.
- 대화 기록을 실행 로그로 옮기는 단계가 하위 한도 근거가 든 첨부 기록을 버리지 않는다. Claude 자동 창의 알림 첨부 기록은 이미 통과하므로(§2, UI-w3g9) 그 통과를 유지하고 판독 쪽이 그 모양을 읽는다. 판독은 원본 대화 기록에서 계정 보류까지 한 경로로 검증한다.
- 호출과 결과 사이에 대화 압축이 있어도 같은 호출로 짝짓는다.
- 같은 결과가 여러 모양으로 중복 도착하면 한 번으로 센다. 그 `launch`의 더 늦은 성공 결과가 있으면 한도 결과는 무효다.
- 부모가 Codex인 세션에서도 같은 판독을 한다. Codex 부모의 하위 결과(agy 실행 도구와 Codex 실행 도구의 결과)를 읽는 회복 분류를 Codex 러너에 더한다.
- 구현 위임: 하위 agy 결과가 `mode=implement`·`usage_limit`이고 `account_key`가 있으면(약속 A) 한도 결과로 읽는다. `account_key`가 없으면 지금처럼 귀속하지 않는다.

**귀속, 대체 계정 검증, 재개는 따로 정한다.**

- 귀속: 호출과 짝이 맞고 `account_key`가 지금 저장 자리 하나와 정확히 일치하면 그 계정·모델 보류에 부모 시도를 묶는다(지금 규칙). 근거가 없으면 미확인 대기로 남긴다.
- 대체 계정 검증: 보류에 묶인 모든 시도가 대상이다. 리뷰 입력 대조에 실패한 시도, 구현 위임, §6의 질문 대기 시도도 실패 계정의 회복과 허용 계정의 전환·검증 판정에 든다.
- 재개: 리뷰 입력 대조에 성공한 리뷰는 지금처럼 같은 리뷰를 한 번 예약한다. 대조에 실패한 리뷰와 구현 위임은 부모 세션을 한 번 재개한다. 구현 하위 실행을 같은 대화로 이어 가지 않는 것은 dotfiles-sbup §5가 정한 방식(부모가 작업 사본과 앞선 실행의 효과를 확인한 뒤 다시 맡긴다)을 따르기 때문이다.

## 6. 하위 한도 질문 창

- Worker는 자동 구현 창을 띄울 때 `BDUI_LEAF_LIMIT_QUESTION=1`을 준다. 창 없이 도는 실행에는 주지 않는다. 부모 러너가 Claude든 Codex든 같다.
- 창이 질문을 기다리고, 그 질문의 마지막 줄이 약속 B의 태그이며, 같은 턴에 그 `launch`의 한도 결과가 있으면 Worker는 그 시도를 **하위 한도 질문 대기**로 읽는다.
  - 창을 닫지 않는다. 시도는 실행 중으로 남는다.
  - §5의 귀속에 성공하면 그 계정 보류에 이 시도를 질문 대기 구성원으로 묶는다. 실행 중인 시도라도 같은 `q`의 질문이 떠 있는 동안은 보류의 프로브와 전환 판정에 든다. 질문 창 하나만 묶인 보류도 실패 계정의 리셋 전에 허용 계정으로 전환을 시도한다.
  - 「결과 미확인」 표시와 5분 뒤 알림 대신, 진행 중 타일의 마지막 활동 줄을 `하위 한도 질문 · <계정 표시> · 리셋 <시각>`으로 보이고 Discord에 한 번 알린다. 귀속에 실패하면 계정과 리셋 부분을 뺀다.
- 결정: 새 칩이나 버튼을 만들지 않는다 — 마지막 활동 줄의 기존 자리만 쓴다(카드 배치 문법 유지).
- 원래 모델을 다시 쓸 수 있게 되면(실패 계정의 회복, 또는 허용 계정으로 전환하고 검증 통과) Worker는 다음을 모두 다시 확인한 뒤에만 창을 끝낸다: 같은 `q` 값의 질문이 아직 떠 있다, 작업 지시 뒤 사람 입력이 없다, 실행 중인 작업이 없다.
- 종료를 요청하기 전에 닫기 기록에 종료 사유(하위 한도 회복)와 `session_id`·`q`·`launch`를 남긴다. 창이 끝난 것을 확인한 뒤 같은 세션을 약속 B의 재개 줄로 다시 띄운다. 대조에 성공한 리뷰였다면 같은 리뷰 예약을 쓴다. 서버가 종료 요청과 재개 사이에 다시 시작하면 그 기록과 이미 만들어진 후속 시도를 대조해 재개를 정확히 한 번 한다.
- 이 재개는 공급자 자동 재개와 같은 횟수 상한을 쓴다.
- 사람이 먼저 답했거나 창에 입력했으면 Worker는 그 시도를 보류에서 풀고 창을 건드리지 않는다. 계정 보류 자체는 프로브가 푼다.
- 사람이 `기다리기`를 골라 세션이 `대기 · recovery:provider`로 끝내면 지금의 결과 줄 정산(창 종료 → 보류 → 회복 때 재개)을 그대로 따른다.
- 서버가 다시 시작해도 창과 대화 기록에서 같은 상태를 다시 읽어 낸다. 닫기 기록 없이 창이 사라졌으면 끝난 세션의 기존 정산으로 넘긴다.

## 7. 쉬는 중 전환·복귀와 알림

- agy가 Claude·Codex와 같은 주기 점검에 참여한다. 자동 전환이 켜져 있고 허용 목록이 있을 때, 활성 계정의 Gemini 5시간·주간 창이 선제 기준이나 100%에 닿았고 agy 실행과 자격 변경이 없으면 후보로 옮긴다.
- 쉬는 중 후보는 마지막으로 요청된 머신 로그인 agy 모델을 지원해야 한다. 서버 재시작 등으로 요청 기록이 비면 자동 이동의 출발 기록에 든 모델을, 그 기록도 없으면 서버 agy 카탈로그의 기본 모델을 쓴다. 전역 활성 계정을 쓰는 새 직접 실행과 Worker 실행은 전환된 계정을 함께 쓴다.
- 전역 활성 사용량은 기존 주기 점검에서 기존 캐시와 유효 기간을 따르는 조회로 확인한다. 모델 목록을 관측한 적 없는 후보의 검증은 활성 계정 전환 정책 §4를 따른다. 출발 기록, 기본 계정 복귀 조건, 균형 모드와 전환 뒤 검증은 같은 기준을 적용한다.
- 계기와 상관없이 모든 agy 전환과 복귀는 Claude·Codex와 같은 두 알림(`🔁 … 활성 계정 자동 전환`, `↩ … default 계정으로 복귀`)을 `ops` 채널로 보낸다. 효과 문구는 `새로 시작하는 agy 실행부터 적용`이다.
- 보류 진입 알림의 「계정 전환」 줄은 러너와 무관하게 그 보류에 실제로 적용되는 정책에서 만든다.

## 8. 실패와 중단

- 전환 직전에 agy 실행이 생기면 전환을 미루고 다음 점검에서 다시 본다(기존 `busy` 처리).
- 창 종료 재확인이 하나라도 어긋나면 종료하지 않고 다음 점검으로 넘긴다.
- 약속 B의 태그가 깨졌거나 `launch`가 같은 턴의 한도 결과와 맞지 않으면 일반 질문 창으로 다룬다.
- 재개한 세션이 다시 같은 한도에 걸리면 같은 흐름을 다시 탄다. 진전 없는 반복은 기존 자동 재개 상한에서 멈춘다.

## 9. 검증

모두 새 테스트이고, 괄호 안은 구현 전에 실패하는 이유다.

| 수용 기준 | 확인 |
|---|---|
| agy 단독 실행의 한도 결과가 계정 보류가 되고 재시도 횟수가 그대로다 | `server/worker/runner/agy.test.js`, `server/worker/scheduler.test.js` (분류 함수가 없어 `turn_failed`) |
| 실행 도구 기록에서 얻은 비식별 한도 표본이 분류된다 | `server/worker/runner/agy.test.js`의 고정 표본 (표본·분류 없음) |
| 재개한 대화 ID가 요청과 다르면 새 세션으로 받아들이고 다시 띄우지 않는다 | `server/worker/scheduler.test.js` (비교 없음) |
| 구현 위임 한도가 `account_key`의 계정에 귀속되고, 허용 계정 검증 뒤 부모 세션이 한 번 재개된다 | `server/worker/runner/provider-outage.test.js`, `server/worker/provider-health.test.js`, `server/worker/scheduler.test.js` (`mode` 조건에서 버려짐) |
| 리뷰 입력 대조에 실패한 리뷰도 허용 계정 검증 뒤 부모 세션이 한 번 재개된다 | `server/worker/provider-health.test.js`, `server/worker/queue-store.test.js` (대체 계정 시도·예약 없음) |
| UI-4kte·Cortex-1nks 원본 대화 기록에서 줄인 표본(압축 전 호출과 압축 뒤 첨부 알림, 상태 조회 결과)이 실행 로그 변환부터 계정 보류까지 통과한다 | `server/worker/session-ref-transcript.test.js`, `server/worker/runner/provider-outage.test.js`, `server/worker/scheduler.test.js` (판독이 첨부 알림 모양과 상태 조회 결과를 읽지 않음. 변환은 UI-w3g9로 이미 통과하므로 `session-ref-transcript.test.js`는 그 통과의 보존 확인이다). 표본의 이메일·경로는 가린다 |
| 중복 도착한 결과가 한 번으로 세어지고 더 늦은 성공이 있으면 무효다 | `server/worker/runner/provider-outage.test.js` |
| Codex 부모 세션의 agy 하위 한도가 계정 보류에 묶인다 | `server/worker/runner/codex.test.js`, `server/worker/scheduler.test.js` (Codex에 회복 분류 없음) |
| 태그가 있는 질문 창은 닫히지 않고 보류에 묶이며 「결과 미확인」이 아니다. Claude·Codex 각각 | `server/worker/scheduler.test.js` (묶음 없음, 미확인 표시) |
| 질문 창 하나만 묶인 보류가 실패 계정의 리셋 전에 허용 계정으로 전환된다 | `server/worker/queue-store.test.js`, `server/worker/provider-health.test.js` (`paused`만 구성원) |
| 회복 때 답 없는 창만 끝나고 같은 세션이 약속 B의 재개 줄로 한 번 재개된다. Claude·Codex 각각 | `server/worker/scheduler.test.js` (살아 있는 창의 보류 처리 없음) |
| 창 종료 직후 서버가 다시 시작해도 재개가 정확히 한 번이다 | `server/worker/scheduler.test.js` (닫기 기록에 사유 없음) |
| 사람 입력이 있으면 창을 끝내지 않는다 | `server/worker/scheduler.test.js` |
| 태그 없는 질문 창과 `대기 · recovery:provider` 정산은 지금과 같다 | 기존 테스트 보존 확인 |
| agy가 쉬는 중 기준에 닿으면 전환하고 알린다. 실행 중이면 미룬다 | `server/worker/agy-active-account.test.js`, `server/index` 배선 테스트 (점검이 일하지 않음) |
| 세 러너가 같은 계기·후보 입력에서 §3 표대로 판정한다. 모델별 창만 소진된 경우와, 실행 중인 Claude 계정이 후보인 경우를 포함한다 | 러너를 바꿔 같은 표를 돌리는 테스트, `server/claude-active-return.test.js`·`server/codex-active-return.test.js` 기존 사례 보존 확인 |
| 하위 Codex·agy 한도로 상위 계정 보류가 0건이다 | 기존 테스트 보존 확인 |
| 핀 사본에서 준비 신호·질문 태그·재개 줄 세 값을 읽고 생산자 계약과 같다 | 핀 사본을 읽는 소비자 테스트 (값 없음) |

`npm run tsc`, `npm run lint`, 변경 파일 `npx prettier --write`, `npx vitest run --reporter=dot` 전체 통과.

## 10. 착지 뒤 확인

0. 구현 — dotfiles-sbup이 착지한 계약의 생성 파일을 `generated/contracts/`의 핀 사본으로 가져온다(기존 핀 사본 갱신 절차). 확인: 핀 사본을 실제 소비자 코드로 읽어 준비 신호·질문 태그·재개 줄 세 값이 dotfiles 계약과 같다.
1. Worker — 머지 관측 뒤 공유 서버 배포. 확인: `bdui-shared restart` 뒤 프로세스 경로·포트·응답.
2. 사람 — dotfiles-sbup 설치 뒤 agy 위임이 한도에 걸린 자동 창에서 질문이 뜨고 타일에 `하위 한도 질문` 줄이 보이는지 본다. 한도 상황이 없으면 다음 발생 때 확인하고 이 Bead에 댓글로 남긴다.
3. 사람 — agy 전환이 일어난 때 Discord `ops` 채널에 전환 알림이 왔는지 본다.

중단 뒤에는 1번 배포 확인부터 다시 한다.

## 11. 경계·후속

| 종류 | 저장소/rig | admission 클래스 | 분할 근거 | 선행(blocked_by) | Bead ID |
|---|---|---|---|---|---|
| 형제 | dotfiles | user_request | next_owner_requires_prior_acceptance_and_handoff: 결과 형식과 세션 지침은 dotfiles 소유 | 없음 | dotfiles-sbup |
| 형제 | dotfiles | user_request | independently_approvable_failable_resumable_external_effect: 실제 로그인 실험 결과에 따라 실패할 수 있다 | 없음 | dotfiles-5q17 |
| 형제 | beads-ui | user_request | independently_approvable_failable_resumable_external_effect: dotfiles-5q17 결과에 따라 설계가 갈린다 | dotfiles-5q17 | UI-wksu |

- 관찰: 이 Bead 본문의 초기 진단(호출 ID 모양 때문에 귀속 실패)은 틀렸다 — 실제 원인은 §2의 결과 전달 모양이고 본문에 정정을 덧붙였다.

## 12. 결정 (ADR 후보)

- 전제: ADR UI-83wd — 결과 줄 정산, 살아 있는 창의 공급자 거절, 하위 한도는 상위 계정 근거가 아니라는 조항을 그대로 따른다.
- 전제: ADR UI-jlov — 질문 태그와 준비 신호는 dotfiles가 정의하고 beads-ui는 읽기만 한다.
- 전제: ADR UI-lruxt — agy 재로그인 복귀 기록 규칙은 건드리지 않는다.
- agy 하위 실행 한도의 판독을 전달 모양과 무관하게 하고, 구현 위임과 Codex 부모까지 넓히며, 대조에 실패한 리뷰도 부모 세션으로 재개하는 것 — UI-83wd가 승계한 귀속 결정(호출과 짝짓고 계정 표지가 자리 하나와 일치할 때만 보류, 대조된 리뷰는 같은 리뷰 한 번 예약) 안에서 판독 범위와 재개 대상만 넓힌다. 결정을 뒤집지 않으며 이유는 판독·프로브 코드와 dotfiles 스킬 문서에 담긴다 → ADR 아님
- 하위 한도 질문 창은 닫지 않고 계정 보류에 묶으며, 원래 모델이 회복되면 답 없는 창만 끝내고 같은 세션을 재개한다. ① 되돌리려면 dotfiles 세션 지침, 준비 신호, 창 판독, 보류 구성원, 닫기 기록, 재개 지시를 함께 바꿔야 한다. ② 사람이 답하지 않은 질문 창을 Worker가 끝내는 것은 맥락 없이는 놀랍다. ③ 알림만 보내는 안은 사람이 없으면 작업이 멈추고, 창에 답을 넣는 안은 새 입력 기능과 사람 입력 충돌 보호가 필요해 기각했다(사용자 선택 2026-12-09). ④ 규칙이 두 저장소에 걸쳐 있다. 규칙의 주인은 `server/worker/scheduler.js`(창 판독·닫기·재개)와 dotfiles `docs/contracts/workflow-state.yaml`(태그·재개 줄·준비 신호)이다. `summary`: "하위 실행 한도로 질문 중인 자동 창은 닫지 않고, 원래 모델이 회복되면 답 없는 창만 끝내 같은 세션을 재개한다" → ADR
- agy의 쉬는 중 전환과 전환 알림 — 전환 계기와 알림 문구는 운영 세부(기본 제외)이고, 실행을 준비할 때 옮기는 기존 결정은 그대로 남는다 → ADR 아님
- 세 러너의 판정 순서 공유 — 한 모듈 안의 구현 구조이고 이유는 §3 표가 담는다 → ADR 아님
