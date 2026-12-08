---
scope:
  - server/worker/interactive-progress.js
  - server/worker/session-ref-transcript.js
  - server/worker/scheduler.js
  - server/worker/queue-store.js
  - server/worker/tmux-launcher.js
  - server/worker/resolve-session.js
  - server/worker/direction-inquiry.js
  - server/worker/external-wait/session-resume.js
  - server/worker/attempt-facts.js
  - server/worker/notify.js
  - app/views/worker/
  - app/protocol.md
  - generated/contracts/
---

# 대화 결과의 기록 줄 판독 — 표식을 넘긴 대화는 둘째 줄 기록으로만 판정한다

Bead UI-sw8k4 · 2026-12-07 · 선행 dotfiles-tgr4y · 뒤따르는 형제 UI-xy9xl

## 목표

Worker가 대화를 열 때 "새 형식을 읽을 수 있다"는 표식과 그 대화가 맡은 행을 세션에 넘기고, 표식을 넘긴 대화의 결과(인계·직접 마무리·보류)를 마지막 답 둘째 줄의 `@workflow-result` 기록으로만 판정한다. 표식 없이 연 대화와 이미 저장된 기록은 지금처럼 말머리로 읽는다. 이 이슈의 착지가 새 말과 기록 줄을 켜는 순간이다.

형식의 정본은 dotfiles 계약 `docs/contracts/common-settings.json`과 그 예시이고, 이 스펙은 dotfiles 스펙 `docs/superpowers/specs/2026-12-07-result-record-and-result-words-design.md`(dotfiles-tgr4y)와 같은 결정을 공유한다. 형식 자체는 여기서 다시 정하지 않는다.

사용자 결정(2026-12-07, Cortex 대화형 세션):
- 말 바꾸기와 기록 줄 도입을 한 번에 한다.
- 턴 값은 실행기 기록 파일에 이미 있는 값을 쓴다.
- 첫 줄은 `<표시 이름> · <한 줄>` 꼴이고, 타임라인과 알림은 지금처럼 그 첫 줄을 쓴다.
- beads-ui 쪽은 두 이슈로 나누고 dotfiles가 먼저 착지한다(tgr4y → 이 이슈 → UI-xy9xl).

비목표:
- 발행기, 가드, 계약 개정, Discord·Hermes 쪽 숨김 — dotfiles-tgr4y
- 작업 레인 화면의 상태 문구(`대화에서 마무리 중` 등) — UI-xy9xl
- `수정 대기 ·`·`자동 진행 ·` 줄의 형식과 검증, 터미널 결과 줄(`성공 ·` 등)의 판독
- 결과 종류별 뒤처리(인계 예약, 창 닫기, 마무리 알림, 되돌리기)의 동작

## 검증된 전제

기준 커밋 `ddc51971fc316b87c1c2302243da8966492bb0d1`. dotfiles 쪽 전제는 dotfiles-tgr4y 스펙이 착지한 상태를 가리킨다.

- 대화 결과는 마지막 답의 첫 줄을 말머리 여섯 개와 `수정 대기 ·`·`자동 진행 ·`에 맞춰 읽는다 — server/worker/interactive-progress.js:29, server/worker/interactive-progress.js:73, server/worker/scheduler.js:17084
- 마지막 답은 기록 파일 끝 64KiB에서만 읽고, 첫 줄과 400자로 줄인 발췌만 남긴다. 발췌는 줄바꿈을 지운다. 세션·턴 정보는 읽는 과정에서 버린다 — server/worker/interactive-progress.js:13, server/worker/interactive-progress.js:19, server/worker/interactive-progress.js:208, server/worker/session-ref-transcript.js:155
- 답이 끝난 것으로 보는 조건은 허브가 알려 주는 창 상태가 실행 중이 아니고 마지막 답이 있는 것이다. 같은 답을 다시 처리하지 않는 열쇠는 답의 시각이다 — server/worker/scheduler.js:17070
- 진단 JSON이 붙는 보류 답은 발췌에서 첫 줄 길이만큼 잘라낸 나머지가 `{`로 시작하는지로 가린다 — `git grep -nF 'excerpt?.slice' origin/main -- server/worker/scheduler.js`
- 대화는 설치된 `session-hub open`으로 열고, 환경 변수는 `--env K=V`로 넘긴다. 실패 해결의 두 경로(Bead 행, 저장소 작업 행) 모두 계정 실행 옵션의 환경을 넘길 수 있고, Bead 실패 경로는 리뷰 환경을 더한다 — server/worker/tmux-launcher.js:244, server/worker/tmux-launcher.js:1172, server/worker/resolve-session.js:1693, server/worker/resolve-session.js:1836, server/worker/session-launch-accounts.js:15
- 행 식별자는 Bead ID이거나 `repo-op:<operation_id>`다 — server/worker/resolve-session.js:178
- 세션에 보내는 진입 안내문은 dotfiles 안내문을 손으로 옮긴 사본이고 끝 다섯 줄이 결과 줄 예시다. 원본은 dotfiles workflow 스킬의 `references/worker-conversation-entry.md`이고, 결과 줄 지침의 주인 조회(`python3 scripts/instruction-find.py "결과 줄"`, dotfiles에서 실행)가 그 파일을 낸다. 실패 대화에 덧붙는 글도 `워커가 이어감`을 글자로 쓴다 — server/worker/direction-inquiry.js:154, server/worker/direction-inquiry.js:165, server/worker/resolve-session.js:197
- 설치된 workflow 스킬의 파일 경로를 실행기별로 푸는 함수가 있다 — server/worker/attempt-facts.js:117
- 타임라인과 알림은 결과 줄의 첫 줄만 쓴다(`대화 결과 · <첫 줄>`, `결정: <첫 줄>`) — server/worker/scheduler.js:17269, server/worker/notify.js:896
- 대화 기록 보기는 assistant 답 전체, 펼친 도구 출력, Claude 결과 본문을 각각 그린다 — app/views/worker/transcript-drawer.js:917, app/views/worker/transcript-drawer.js:1019, app/views/worker/transcript-drawer.js:1047
- Codex 에이전트 메시지는 `commentary`와 `final_answer` 두 단계가 같은 꼴로 투영되고, 인계를 확정하면 스케줄러가 곧바로 창을 닫는다 — server/worker/session-ref-transcript.test.js:194, server/worker/scheduler.js:17272
- 같은 답을 걸러내는 비교는 두 곳이다. 처리 시각 이하의 답을 건너뛰는 곳과, 시각·첫 줄·발췌가 같으면 갱신을 생략하는 곳이다 — server/worker/scheduler.js:17075, server/worker/scheduler.js:17594
- 외부 작업 완료 대화는 창을 열기 전에 재개 예약을 쓰고, 서버가 다시 뜨면 발견한 창으로 대화 기록을 다시 만든다 — server/worker/external-wait/session-resume.js:522, server/worker/external-wait/session-resume.js:637
- UI-sk2kj의 그 밖의 결정은 고정 판본으로 UI-ts1p9 → UI-61u6i를 거쳐 현행 ADR UI-9k9kg(UI-61u6i 고정 판본의 결과 확인 후 창 종료·카드 조작·공유 배포 조항)와 UI-slzta(UI-egxdn의 결정 전체, 곧 UI-61u6i가 승계한 UI-ts1p9 조항 전체)가 승계하고, 그 판본은 첫 줄의 말머리 여섯 개로 대화 결과 종류를 정한다 — docs/adr/UI-9k9kg-worker-launch-account-and-refusal-handoff.md, docs/adr/UI-slzta-delegated-agy-review-recovery.md, `git show 17afd266:docs/adr/UI-ts1p9-automatic-hub-result-evidence.md`
- dotfiles 계약은 `generated/contracts/`의 바이트 사본과 출처 기록으로 들여온다. 지금 네 개가 있고 `common-settings`는 없다 — package.json:67, `ls generated/contracts`

## 대화를 열 때

1. 결과 줄을 쓰는 대화 종류(문의, 실패 해결의 Bead 행과 저장소 작업 행, 외부 작업 완료)를 열기 직전에 설치된 dotfiles 발행기의 지원 버전 조회를 실행한다. 종료 코드 0이고 목록에 `1`이 있으면 그 대화는 새 형식이다. 명령이 없거나, 실패하거나, 제한 시간 안에 답하지 않으면 옛 형식이다.
2. 새 형식 대화에는 환경 변수 `WORKFLOW_RESULT_RECORD_VERSION=1`과 `WORKFLOW_RESULT_ROW=<행 식별자>`를 다른 환경과 함께 항상 넘긴다. 리뷰 설정 유무와 무관하다.
3. 대화 기록에 그 대화의 형식(새 형식 또는 옛 형식)과 행 식별자를 열 때 한 번 적는다. 외부 작업 완료 대화는 창을 열기 전에 쓰는 재개 예약에 넘길 형식과 행을 먼저 저장하고, 서버가 다시 떠 발견한 창으로 대화 기록을 다시 만들 때 그 값을 옮긴다. 다른 종류도 창을 연 뒤 대화 기록을 쓰기 전에 서버가 멈출 수 있으면 같은 방식으로 열기 전에 저장한다. 열린 뒤에는 바꾸지 않는다. 형식 값이 없는 기존 기록은 옛 형식이다. 같은 행의 대화를 다시 열면 그때 다시 정한다.
4. 세션에 보내는 글은 모두 형식에 맞춘다. 새 형식 대화에는 dotfiles 새 안내문의 사본(발행기 호출 한 줄)을, 옛 형식 대화에는 지금 사본을 보낸다. 결과 줄의 말을 글자로 부르는 다른 글도 같다: 실패 대화에 덧붙는 글의 `워커가 이어감`, 외부 작업 완료 대화 머리글의 `이 대화에서 마무리`, 도구 실패 진단 안내의 "나중에 결과 줄 아래"(`direction-inquiry.js`, `resolve-session.js`, `external-wait/session-resume.js`). 새 형식에서는 새 말로 쓰고, 진단 JSON은 "발행기 출력 아래"에 쓰라고 적는다. 새 형식 대화에 옛 예시 줄을 직접 쓰게 하는 글이 남지 않아야 한다.
5. 스펙 작성 대화와 세션 레인은 이 결과 줄을 쓰지 않으므로 표식을 넘기지 않는다.

끄는 방법: 서버 설정 하나로 1의 조회를 건너뛰고 모든 대화를 옛 형식으로 연다(예: 설정 키 `worker.result_record`, 기본 켬). 이미 열린 새 형식 대화는 끝날 때까지 새 형식으로 읽는다.

## 읽을 때

옛 형식 대화의 판독은 한 글자도 바꾸지 않는다. 아래는 새 형식 대화에만 적용한다.

1. **판독 순서.** 계약의 순서를 따른다. 둘째 줄이 기록 접두로 시작하면 첫 줄과 무관하게 기록부터 판독하고, 기록이 깨졌어도 특수 결과 줄로 돌리지 않는다. 둘째 줄에 기록 접두가 없을 때만 첫 줄이 `수정 대기 ·`나 `자동 진행 ·`인 답을 지금 처리기로 보낸다. 표시 이름이 이 두 글과 같아도 종류는 기록이 정한다.
2. **답 전체와 연결 정보 읽기.** 실행 중이 아닌 창의 새 마지막 답이 계약의 최종 답 규칙(Claude `stop_reason`, Codex `phase`/`task_complete`, agy 마지막 응답)으로 그 턴의 최종 답인지 먼저 확인한다. 최종 답이 아니면 `not_final_assistant`이고, 기록이 있어도 뒤처리를 하지 않으며 알리지도 않는다. 같은 턴의 최종 답이 나타나면 그 답으로 판정한다. 최종 답에 대해 답의 전체 글, 그 답이 든 세션 번호, 그 답의 턴 값, 그 답을 가리키는 안정된 식별값(기록 항목의 고유 번호나 위치)을 읽는다. 턴 값은 계약의 실행기별 규칙을 따른다. 끝 64KiB 안에 답의 시작이나 턴을 연 항목이 없으면 더 앞까지 읽는다. 끝내 읽지 못하면 계약대로 `truncated` 또는 `turn_mismatch`다.
3. **판정.** 계약의 판독 규칙을 그대로 적용한다. 세션은 대화 기록의 세션 번호, 행은 열 때 적은 행 식별자와 대조한다. 결과는 확정(종류), 재사용(같은 답의 재관측), 보류(사유) 중 하나다. 첫 줄의 글자로 종류를 추정하지 않는다. 새 형식 대화에서 옛 말머리로 시작하는 답도 기록이 없으면 결과가 아니다.
4. **확정.** 종류별 뒤처리는 지금과 같다. 저장하는 결과의 `line`과 타임라인·알림의 글은 답의 첫 줄 전체다.
5. **기록 없는 답(`missing_record`).** 결과가 없는 턴이다. 지금의 "결과 줄 없이 끝난 턴"과 똑같이 사용자 답을 기다리는 대화로 둔다. 다만 첫 줄이 옛 말머리 여섯 개나 새 기본 말(`직접 마무리 ·`)로 시작하면 세션이 발행기 없이 결과 줄을 손으로 쓴 것이므로, 6과 같은 방식으로 `대화 결과 보류 · 기록 줄 없음`을 남기고 한 번 알린다. 이것은 알리기만 하는 것이고, 그 글자로 종류를 정하지 않는다.
6. **그 밖의 보류.** 기록이 있는데 받아들이지 못한 경우다. 대화는 답을 기다리는 상태로 남기고, 그 답을 처리한 것으로 표시하며, 타임라인에 `대화 결과 보류 · <사유>` 한 줄을 남기고 그 행의 대화 알림으로 한 번 알린다. 같은 답으로 다시 알리지 않는다. 사유 글은 계약의 사유 코드마다 한국어 한 줄로 둔다(예: `turn_mismatch` → `기록의 턴이 이 답의 턴과 다름`).
7. **다시 시도하는 길.** 보류된 대화는 열린 채 남으므로 사람이 그 창에서 한 번 더 말하면 세션이 새 턴에서 발행기를 다시 부르고, 새 턴 값의 기록이 정상 판정된다. 사람은 지금 있는 행 버튼(`[워커로 이어가기]`, `[정리 재시도]` 등)으로도 끝낼 수 있다.
8. **중복.** 새 형식 대화에서는 판독기에 닿기 전의 두 비교(처리 시각 이하 건너뛰기, 시각·첫 줄·발췌가 같으면 갱신 생략)가 답의 식별값과 기록 내용을 함께 본다. 그래서 첫 줄과 시각이 같고 기록만 다른 두 답이 합쳐지지 않는다. 처리한 답의 식별값을 처리 시각과 함께 남긴다. 확정한 (세션, 턴, 행) 묶음과 그 답의 식별값도 대화 기록에 남긴다. 같은 답을 다시 보면 저장된 결과를 다시 쓰고, 같은 묶음의 다른 답은 `second_record`, 내용이 다른 기록은 `conflicting_record`로 보류한다. 마무리 뒤 새 턴의 인계 기록은 묶음이 달라 지금처럼 Worker로 되돌린다.
9. **진단 JSON이 붙는 보류.** 본문은 답 전체에서 첫 줄과 기록 줄을 뺀 나머지다. 400자 발췌에서 잘라 쓰지 않는다.

계약의 판독 규칙과 실행기별 턴 값 규칙은 한 모듈에 두고, `generated/contracts/`로 들여온 dotfiles 예시(결과 예시와 턴 값 예시)로 검증한다.

## 기록 줄 숨김

- 저장하는 발췌와 화면에 보내는 마지막 답 글에서 기록 줄을 뺀다. 뺄 줄은 답의 첫 번째 비어 있지 않은 줄 바로 다음 줄이 `@workflow-result `로 시작할 때 그 한 줄이다. 글자 수 자르기는 뺀 뒤에 한다.
- 대화 기록 보기는 assistant 답, 펼친 도구 출력(발행기 출력), Claude 결과 본문 각각을 그리기 직전에 같은 규칙으로 그 줄을 뺀다. 도구 출력은 출력의 첫 번째 비어 있지 않은 줄 바로 다음 줄에 같은 규칙을 적용한다. 기록 파일은 고치지 않는다.
- 숨김은 대화 형식과 무관하게 항상 한다.

## 계약 사본

dotfiles-tgr4y가 착지한 커밋의 `docs/contracts/common-settings.json`과 `tests/fixtures/common-settings/`의 결과 예시·턴 값 예시를 `generated/contracts/`에 바이트 사본과 출처 기록으로 들여온다. 서버는 dotfiles 저장소의 파일을 실행 중에 읽지 않는다. 표시 이름 설정은 읽지 않는다. 첫 줄을 통째로 보여 주면 되기 때문이다.

## 실패와 중단

- 지원 버전 조회가 실패하면 그 대화만 옛 형식으로 연다. 대화 열기를 막지 않는다.
- 새 형식 대화 도중 서버가 다시 떠도 형식과 행은 대화 기록에서 읽는다.
- 새 형식 대화의 세션이 발행기 없이 옛 말머리만 쓰면 기록 없는 답이 되어 대화가 답을 기다린다. 창은 닫히지 않고 행도 그대로다. 사람이 그 창에서 다시 말하거나 행 버튼으로 끝낸다.
- 기록 파일을 읽지 못하는 경우의 처리(읽을 수 없는 답 표시)는 지금과 같다.

## 수용 기준과 검증

시험은 `npx vitest run --reporter=dot <파일>`로 돌린다.

1. 판독 모듈이 들여온 결과 예시 전부에서 기대와 같은 상태·종류·사유·표시를 내고, 턴 값 예시 전부에서 기대 턴 값을 낸다 — `server/worker/interactive-progress.test.js`에 예시 대조 시험을 더한다. 지금은 사본과 판독이 없어 실패한다.
2. 열 때: 조회가 `1`을 답하면 문의·실패 해결(Bead 행, 저장소 작업 행)·외부 작업 완료 대화의 `open` 인자에 두 환경 변수가 있고 대화 기록에 형식과 행이 적힌다. 조회가 실패하거나 설정으로 끄면 두 변수가 없고 옛 형식으로 적힌다. 스펙 작성 대화에는 넘기지 않는다 — `server/worker/resolve-session.test.js`, `server/worker/direction-inquiry.test.js`, `server/worker/external-wait/session-resume.test.js`. 지금은 변수와 형식 기록이 없어 실패한다.
3. 세션에 보내는 글: 새 형식 대화의 안내문에 발행기 호출 줄이 있고 옛 예시 세 줄이 없으며, 실패 덧붙임·외부 작업 완료 머리글·도구 실패 진단 안내에 옛 말이 없다. 옛 형식 대화의 안내문은 지금과 같다 — `server/worker/direction-inquiry.test.js`. 앞은 지금 실패하고 뒤는 보존 확인이다.
4. 새 형식 대화에서 유효한 기록이 붙은 답은 종류별로 지금과 같은 뒤처리를 하고 타임라인이 `대화 결과 · <첫 줄>`이다. 옛 말머리로 시작하지만 기록이 없는 답은 결과로 처리하지 않고 `대화 결과 보류 · 기록 줄 없음`과 알림 한 번을 남긴다. 말머리 없는 보통 답은 아무것도 남기지 않는다 — `server/worker/scheduler.test.js`. 지금은 앞이 첫 줄을 읽지 못해, 뒤가 말머리로 읽어 실패한다.
5. 보류: 세션·턴·행이 어긋난 기록, 두 번째 기록, 깨진 기록은 뒤처리 없이 타임라인 `대화 결과 보류 · <사유>`와 알림 한 번을 남기고, 같은 답을 다시 관측해도 더 남기지 않는다. 다음 턴의 유효한 기록은 확정된다 — `server/worker/scheduler.test.js`. 지금은 실패한다.
6. 새 형식 대화의 `수정 대기 ·`·`자동 진행 ·` 답과 진단 JSON이 붙는 보류 답이 지금과 같은 결과를 낸다. 표시 이름이 `수정 대기`인 정상 기록과 깨진 기록은 특수 처리기로 가지 않고 기록 판독 결과를 따른다 — `server/worker/scheduler.test.js`. 진단 JSON 사례는 기록 줄 때문에 지금 실패하고, 나머지는 보존 확인이다.
7. 옛 형식 대화와 형식 값이 없는 기존 기록의 판정이 지금과 같다 — 기존 `scheduler.test.js`·`interactive-progress.test.js`·`queue-store.test.js` 사례가 그대로 통과한다(보존 확인).
8. 숨김: 둘째 줄이 기록인 답의 저장 발췌와, 대화 기록 보기의 assistant 답·발행기 도구 출력·Claude 결과 본문에 그 줄이 없다 — `server/worker/interactive-progress.test.js`와 `app/views/worker/transcript-drawer.test.js`. 지금은 줄이 나와 실패한다.
10. 최종 답: 같은 턴에 기록을 붙인 중간 글(Codex `commentary`, Claude `tool_use` 직전 글) 뒤에 최종 답이 오면 중간 글로는 창을 닫지 않고 최종 답만 판정한다 — `server/worker/scheduler.test.js`. 지금은 중간 글을 마지막 답으로 읽어 실패한다.
11. 중복: 시각과 첫 줄이 같고 기록이 다른 두 답, 같은 답의 재관측, 서버 재시작 뒤 보류 답의 재관측에서 결과와 알림 횟수가 계약 예시와 같다 — `server/worker/scheduler.test.js`. 앞의 사례는 지금 합쳐져 실패한다.
12. 외부 작업 완료 복구: 창을 연 뒤 대화 기록을 쓰기 전에 서버가 다시 떠도 복구한 대화 기록의 형식과 행이 재개 예약의 값과 같다 — `server/worker/external-wait/session-resume.test.js`. 지금은 형식 값이 없어 실패한다.
9. 사본의 출처 기록이 dotfiles-tgr4y 착지 커밋과 파일 해시를 가리킨다 — 기존 계약 사본 검사에 `common-settings`를 더한다. 지금은 사본이 없어 실패한다.

## 착지 뒤 확인

1. 서버 재시작 — 저장소 `[deploy]` 스크립트. 확인: 상태 확인 주소가 새 버전으로 답한다.
2. 표식 전달 — Worker. 확인: 착지 뒤 처음 열리는 Worker 대화의 대화 기록에 형식이 새 형식으로 적히고, 그 창의 진입 안내문에 발행기 호출 줄이 있다.
3. 끝맺음 — 사람. 그 대화에 답해 끝낼 때 사람 손이 필요하다(대화는 사용자 결정으로만 끝난다). 확인: 타임라인의 `대화 결과 · …` 줄이 그 답의 실제 첫 줄과 같고(계정이 표시 이름을 바꿨으면 그 이름), 기록의 `kind`에 맞는 뒤처리가 일어나며, Discord 알림과 대화 기록 보기에 `@workflow-result` 줄이 보이지 않는다.
4. 보류가 뜨면 타임라인의 사유를 읽고, 같은 사유가 두 대화에서 반복되면 설정으로 끄고 원인을 본다.

중단 뒤 다시 시작할 곳: 2가 옛 형식으로 적히면 설치된 발행기의 지원 버전 조회부터, 3에서 결과가 읽히지 않으면 타임라인의 보류 사유부터 본다.

## 경계·후속

- 관찰: 다른 기기의 dotfiles가 tgr4y 이전이면 그 기기에서 여는 대화는 조회가 실패해 옛 형식으로 열린다 — 따로 맞출 것이 없다.
- 관찰: 작업 레인의 `대화에서 마무리 중` 같은 화면 문구는 이 착지 뒤에도 옛 말이다 — UI-xy9xl이 맞춘다.

## 결정 (ADR 후보)

- 전제: ADR UI-jlov — dotfiles 계약 파일을 실행 중에 dotfiles에서 읽지 않는다. 계약과 예시는 `generated/contracts/`의 고정 사본으로 들여오고, 설치본 명령은 실행해서 그 출력만 쓴다(지원 버전 조회).
- 전제: dotfiles ADR dotfiles-9036c — 대화 종료는 세션과 턴에 연결된 결과 종류로 판정하고, 양쪽이 지원할 때만 대화별로 켠다. 이 스펙은 그 결정의 보드 쪽 적용이다.
- 표식을 넘겨 연 대화의 결과는 둘째 줄 기록으로만 판정하고 첫 줄 글자로 추정하지 않으며, 표식 없이 연 대화와 저장된 기록은 말머리로 계속 읽는다. 대화의 형식은 열 때 정해 대화 기록에 적는다. 되돌리려면 열기 경로, 판독, 진입 안내문 사본, 저장된 대화 기록의 형식 값, dotfiles 발행기를 함께 맞춰야 한다. 같은 `인계 ·` 첫 줄이 어떤 대화에서는 결과이고 어떤 대화에서는 아닌 이유는 이 맥락 없이 알기 어렵다. 기록이 없으면 말머리로 대신 읽는 대안은 사용자가 표시 이름을 바꾸거나 두 종류에 같은 이름을 쓰면 잘못 판정하고, dotfiles 계약이 금지한다. 판정 규칙이 스케줄러, 판독 모듈, 열기 경로에 걸쳐 한 줄로 둘 주인이 없다. 현행 UI-9k9kg와 UI-slzta가 고정 판본으로 승계한 말머리 판독 조항과 적용 범위가 겹치므로 두 ADR을 대체한다. 착지 때 새 ADR은 말머리 판독을 옛 형식 대화로 한정하고, UI-9k9kg와 UI-slzta 자체의 결정과 그 밖의 승계 조항은 바꾸지 않은 채 고정 판본 링크로 짧은 ADR에 다시 적는다. `summary`: "Worker 대화 결과는 열 때 정한 형식에 따라 새 형식 대화는 둘째 줄 기록으로만, 옛 형식 대화는 말머리로 판정한다." → ADR, supersede UI-9k9kg·UI-slzta
