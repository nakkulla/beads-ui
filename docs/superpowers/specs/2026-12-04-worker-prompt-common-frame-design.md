---
scope:
  - server/worker/runner/preamble.js
  - server/worker/runner/preamble.test.js
  - server/worker/runner/__snapshots__/preamble.test.js.snap
  - server/worker/runner/agy.js
  - server/worker/runner/agy.test.js
  - server/worker/direction-inquiry.js
  - server/worker/direction-inquiry.test.js
  - server/worker/attempt-facts.js
  - server/worker/attempt-facts.test.js
  - server/worker/resolve-session.js
  - server/worker/resolve-session.test.js
  - server/worker/external-wait/session-resume.js
  - server/worker/external-wait/session-resume.test.js
  - server/worker/spec-authoring.js
  - server/worker/spec-authoring.cross-runtime.test.js
---

# Worker가 세션에 넣는 글을 공통 틀에 맞추기

Bead: `UI-y8g6q` (spec_backed). 작성일 2026-12-04, 기준 커밋 `e789e9178f3bcc42d4e29599388d2c702d841ce6`.

## 1. 목표

Worker가 에이전트 세션에 넣는 글을 dotfiles가 정한 공통 틀(dotfiles `src/shared/references/handoff-frame.md`, `dotfiles-m3fc4`)에 맞춘다. 틀은 다섯 덩이 순서(환경 사실 → 이미 확인된 값 → 할 일과 끝나는 지점 → 막힌 것과 그 대신 할 것 → 돌려줄 형식)이고, 오래가는 규칙은 넣지 않고 주인 문서를 가리킨다.

- 대화 진입 글의 사본 셋을 dotfiles가 나눈 새 블록으로 바꾼다. Worker 대화 17,591바이트가 2,500바이트 아래로, 선행 스펙 작성 대화 3,617바이트가 1,000바이트 아래로, 후속 2,014바이트가 800바이트 아래로 준다.
- 작업 프롬프트(시스템 프롬프트)를 다섯 덩이 순서로 다시 묶고, dotfiles 규칙을 다시 적은 문장을 주인 문서를 가리키는 줄로 바꾼다.
- agy 세션이 Claude 도구 이름이 적힌 위임 대기 문단을 받는 결함을 고친다.

비목표:

- 재개, 충돌 해소, 검증 수리, 실패 재개 프롬프트(`server/worker/scheduler.js`) — 관찰한 값과 할 일을 적는 짧은 글이다. 고치지 않는다.
- 리뷰 세션과 REVISE 처분 세션의 작업 프롬프트(`server/worker/review-session.js`, `server/worker/revise-disposition.js`) — 고치지 않는다.
- 사람에게 가는 알림 글(`server/worker/notify.js`, `server/worker/wait-judgment.js`)과 배치 판단 모델에 넣는 질문(`server/placement/`) — 에이전트 세션에 넣는 글이 아니다.
- 결과 줄 문법, 가드의 판정, 시도 사실 카드의 항목 — 글의 자리만 옮기고 뜻을 바꾸지 않는다.
- 세션 레인 블록과 읽기 전용 리뷰 블록의 문장 — 그대로 둔다.

## 2. 검증된 전제

- 작업 프롬프트는 한 함수가 덩이를 이어 붙여 만든다. 지금 순서는 무인 모드, 시도 사실, fast_track, 종점, PR base, 가드 계약, fix-now, 프로세스 수명이다 — server/worker/runner/preamble.js:515, server/worker/runner/preamble.js:529
- 한 벌의 크기는 PR 작업 5,969바이트, quick_fix 6,855바이트다(시도 사실 없이, fast_track 포함). 큰 덩이는 무인 모드 2,329, quick_fix 종점 2,046, 가드 계약 1,846바이트다 — `node -e`로 `applyPreamble`과 각 상수를 불러 잰 값(2026-12-04)
- dotfiles 규칙을 다시 적은 문장은 네 곳이다. 무인 모드의 하드스톱 항목, quick_fix 종점의 리뷰 영수증 항목과 변경 없이 닫기 항목, fix-now 절이다. quick_fix 종점은 스스로 "여기서 복제하지 말고 그 계약을 따르라"고 적는다 — server/worker/runner/preamble.js:47, server/worker/runner/preamble.js:316, server/worker/runner/preamble.js:318, server/worker/runner/preamble.js:319, server/worker/runner/preamble.js:125
- 결과 줄 문법은 사본이라고 스스로 적은 사본이고, 실패 분류기가 읽는 유일한 줄이다 — server/worker/runner/preamble.js:146, server/worker/runner/preamble.js:167
- 시도 사실 카드는 quick_fix 작업에 착지 절과 마무리 절을, 모든 작업에 종료 보고 절을 한 번에 읽는 명령으로 준다 — server/worker/attempt-facts.js:440, server/worker/attempt-facts.js:441, server/worker/attempt-facts.js:445
- 하드스톱이 보호 대상 동작의 차단이고 수정 작업의 차단이 아니라는 규칙은 세 런타임의 항상 읽는 지침에 있다 — dotfiles `src/shared/rules/workflow-entry.md`, dotfiles `generated/codex/AGENTS.md:94`, dotfiles `generated/agy/AGENTS.md:90`(dotfiles `7a2052bf`)
- Worker가 맡긴 quick_fix의 리뷰 영수증 결속은 dotfiles workflow 스킬 `references/finishing-quick-fix.md`의 `### Worker-dispatched quick_fix`가, 변경 없이 닫기는 같은 파일의 `### No-change close (refuted or no-delta)`가 정한다. 시도 사실 카드의 읽기 명령은 앞의 절만 준다 — dotfiles `src/shared/skills/flow/workflow/references/finishing-quick-fix.md:79`, dotfiles `src/shared/skills/flow/workflow/references/finishing-quick-fix.md:126`(dotfiles `7a2052bf`)
- 시도 사실 카드는 넘길 값이 없으면 통째로 빠지고, 절 머리를 찾지 못하면 그 읽기 명령 줄을 뺀다 — server/worker/runner/preamble.js:510, server/worker/attempt-facts.js:408
- 복구 대기 결과 줄은 종점 절의 글 안에서 문자열 바꾸기로 끼워 넣고, 세션 레인 블록은 "아래 종점 절의 결과 줄"이라고 가리킨다 — server/worker/runner/preamble.js:330, server/worker/runner/preamble.js:71
- 줄이려는 문장을 단언하는 테스트는 `server/worker/runner/preamble.test.js`뿐이다 — `rg -l -F '금지 목록이 아니다' server app`, `rg -l -F '다섯 hard-stop' server app`, `rg -l -F '여기서 복제하지' server app`
- 덩이 순서와 한 벌의 글은 테스트가 고정한다. 순서 단언 하나와 조합별 스냅샷이다 — server/worker/runner/preamble.test.js:256, server/worker/runner/preamble.test.js:267
- 수명 문단은 런타임이 `codex`일 때만 Codex 것을 고르고 나머지는 Claude 것을 쓴다. agy 실행기는 런타임 값을 넘기지 않는다 — server/worker/runner/preamble.js:531, server/worker/runner/agy.js:499
- Worker 대화 진입 글의 사본은 한 상수이고 세 곳이 채워 쓴다(멈춤 대화, 실패 대화, 외부 작업 완료). 채우기는 정한 칸만 바꾼다 — server/worker/direction-inquiry.js:174, server/worker/direction-inquiry.js:260, server/worker/direction-inquiry.js:763, server/worker/resolve-session.js:1095, server/worker/external-wait/session-resume.js:67
- 그 사본의 해시는 테스트 세 파일에 같은 값으로 있고, 한 곳은 바이트 수도 고정한다 — server/worker/direction-inquiry.test.js:29, server/worker/direction-inquiry.test.js:395, server/worker/resolve-session.test.js:31, server/worker/external-wait/session-resume.test.js:20
- 스펙 작성 대화 진입 글의 사본은 두 상수이고 해시로 고정돼 있다. 채우기는 `<…>` 칸을 한 번에 바꾸고 모르는 칸은 그대로 둔다 — server/worker/direction-inquiry.js:74, server/worker/direction-inquiry.js:116, server/worker/direction-inquiry.js:125, server/worker/direction-inquiry.test.js:347, server/worker/spec-authoring.cross-runtime.test.js:74
- 설치된 workflow 스킬의 경로를 내는 함수는 Claude와 Codex만 안다. 시도 사실 카드와 base 동기화가 이 함수로 스크립트 폴더를 찾는다. agy의 설치 경로는 `~/.gemini/config/skills/workflow`다 — server/worker/attempt-facts.js:102, server/worker/attempt-facts.js:615, server/worker/base-sync.js:101, `ls -d ~/.gemini/config/skills/workflow`
- 대화는 세 런타임에서 열린다 — server/worker/direction-inquiry.js:477
- beads-ui는 dotfiles 계약을 실행 때 읽지 않고 필요한 부분을 복제한다. 설치된 스킬의 참고 문서가 있는지 보는 일은 시도 사실 카드가 이미 한다 — docs/adr/UI-jlov-dotfiles-contract-and-checker-consumption.md:27, server/worker/attempt-facts.js:363
- 머지 뒤 배포 스크립트가 서비스를 재시작하고 상태 주소를 확인한다 — repo-ops/script/deploy:249, repo-ops/script/deploy:261
- dotfiles가 정한 새 블록의 모양: Worker 대화 블록은 첫 줄, 사실 네 줄, 절차 문서 줄, 마무리 전 금지 문단, 결과 줄 다섯 종류의 형태다. 스펙 작성 대화 블록은 첫 줄, 사실 칸, 절차 문서 줄, `금지:` 한 줄이다. 경로 칸은 셋 모두 `<이 파일의 설치 경로>`다 — dotfiles `docs/superpowers/specs/2026-12-04-agent-handoff-text-common-frame-design.md` 5절, dotfiles `docs/superpowers/specs/2026-12-04-spec-authoring-entry-block-split-design.md` 3절
- dotfiles 선행 둘이 착지했다(`dotfiles-m3fc4` PR 766, `dotfiles-wfr32` PR 768). dotfiles `main`의 세 블록은 Worker 대화 2,278바이트, 선행 스펙 작성 대화 710바이트, 후속 611바이트다. 스펙 작성 대화 블록의 절차 문서 줄은 소절 머리 이름(`### 선행 스펙 작성 대화 절차`, `### 후속 스펙 작성 대화 절차`)을 글자 그대로 담아 채울 칸이 경로 하나뿐이고, 첫 줄과 사실 칸의 이름·순서, `금지:` 줄은 옛 블록과 같다. 세 블록의 첫 줄은 이미 "이 창이나"로 적혀 있다 — dotfiles `src/shared/skills/flow/workflow/references/worker-conversation-entry.md`, dotfiles `src/shared/skills/flow/workflow/references/spec-authoring-conversation.md`(dotfiles `2d71ef11`)
- `server/worker/spec-authoring.cross-runtime.test.js`에서 dotfiles 체크아웃의 글과 사본을 직접 대조하던 테스트는 없어졌고(UI-3cyl4), 그 파일에 남은 사본 단언은 후속 블록의 해시 고정 하나다 — server/worker/spec-authoring.cross-runtime.test.js:73, server/worker/spec-authoring.cross-runtime.test.js:76
- 세션 레인 실행은 무인 모드 절 대신 세션 레인 블록을 받고 가드 계약과 수명 문단을 받지 않는다. 리뷰 실행은 무인 모드 절, 수명 문단, 리뷰 블록만 받는다. route와 스펙 금지 항목은 무인 모드 절의 한 항목이라 세션 레인 실행에는 없고 리뷰 실행에는 있다 — server/worker/runner/preamble.js:50, server/worker/runner/preamble.js:540, server/worker/runner/preamble.js:550, server/worker/runner/preamble.js:577
- 스펙 작성 대화 사본의 크기는 선행 3,617바이트, 후속 2,014바이트다 — `node -e`로 `SPEC_AUTHORING_ENTRY_BLOCK`과 `FOLLOWUP_SPEC_AUTHORING_ENTRY_BLOCK`을 불러 잰 값(2026-12-04)
- 작업 프롬프트는 한 줄이다. 스테일 재검토, 재개, 충돌 해소, 검증 수리, 실패 재개 프롬프트는 함수마다 관찰한 값과 할 일을 적는다 — server/worker/runner/preamble.js:482, server/worker/scheduler.js:744, server/worker/scheduler.js:778, server/worker/scheduler.js:19675, server/worker/scheduler.js:22156, server/worker/scheduler.js:24876, server/worker/scheduler.js:25394
- 지금 블록의 문장에 기대는 기존 단언: fix-now 문구 — server/worker/runner/preamble.test.js:276. 하드스톱 문구 — server/worker/runner/preamble.test.js:312. quick_fix 종점 문구 — server/worker/runner/preamble.test.js:500, server/worker/runner/preamble.test.js:518. 스펙 작성 블록 안의 닫기 요청 단계 — server/worker/direction-inquiry.test.js:378. Worker 대화 블록 안의 `대화 결정:` 단계와 `<원문>` 칸 — server/worker/direction-inquiry.test.js:405, server/worker/direction-inquiry.test.js:442, server/worker/resolve-session.test.js:653. 런타임 없이 채운 글과의 비교 — server/worker/direction-inquiry.test.js:611. 실패 대화의 마지막 줄 대조는 상수에서 마지막 줄을 읽으므로 블록이 바뀌어도 고칠 것이 없다 — server/worker/resolve-session.test.js:701, server/worker/resolve-session.test.js:956
- 미확인: agy에서 하위 에이전트를 만들고 기다리는 도구의 이름 — 이 저장소와 dotfiles에서 확인하지 못했다. 4절은 도구 이름 없이 쓴다
- 미확인: 덩이 순서를 바꿨을 때 세션 동작의 차이 — 잰 적이 없다. 수명 문단을 끝에 둔 이유는 기존 스펙(`docs/superpowers/specs/2026-09-09-worker-runner-harness-reduction-design.md` D1)의 판단이다

## 3. 작업 프롬프트

- 결정: 덩이를 공통 틀의 순서로 다시 묶는다. 수명 문단만 맨 끝에 그대로 둔다 — 턴이 끝날 때에만 쓰이는 사실이고, 끝에 둔 기존 판단을 뒤집을 측정이 없다.
- 결정: 결과 줄 문법 사본과 가드 계약의 문장은 그대로 둔다 — 사용자 결정(2026-12-04). 결과 줄은 분류기가 읽는 줄이라 세션이 끝낼 때 눈앞에 있어야 하고, 가드의 대안 문장은 세션이 볼 수 없는 층에 대한 사실이다.
- 결정: 결과 줄 문법은 종점 절에서 떼지 않는다. 틀의 넷째와 다섯째 덩이 순서가 여기서만 바뀐다 — 복구 대기 줄을 끼워 넣는 코드와 세션 레인 블록의 "아래 종점 절"이 종점 절 안의 문법을 전제한다.
- 결정: route와 스펙 금지 항목은 무인 모드 절에서 떼지 않는다. 금지를 넷째 덩이에 모으는 틀과 여기서 다르다 — 떼어 따로 두면 세션 레인 실행과 리뷰 실행에 그 항목이 드는지가 달라지고, 그 차이를 정할 근거가 없다. 덩이를 넣는 조건(세션 레인, 리뷰, 처분, quick_fix)은 하나도 바꾸지 않는다.
- 결정: dotfiles 규칙을 다시 적은 문장 넷은 주인을 가리키는 줄로 바꾼다 — 사용자 결정(2026-12-04).

새 순서와 처분:

| 덩이 | 담는 것 | 지금 자리에서 달라지는 것 |
|---|---|---|
| 환경 사실 | 무인 모드 절(세션 레인이면 세션 레인 블록) | 하드스톱 항목을 줄인다. route와 스펙 금지 항목은 이 절에 그대로 둔다 |
| 이미 확인된 값 | 시도 사실, fast_track, PR base | fast_track과 PR base가 종점 앞으로 온다. 문장은 그대로다 |
| 할 일과 끝나는 지점, 돌려줄 형식 | 종점 절(결과 줄 문법 사본 포함) | quick_fix 종점의 두 항목을 가리키는 줄로 바꾼다. 결과 줄 문법은 종점 절 끝에 그대로 둔다 |
| 막힌 것과 그 대신 할 것 | 가드 계약, fix-now | fix-now를 줄인다. 가드 계약은 그대로다. 종점 절 뒤에 온다 |
| (끝) | 프로세스 수명 | 4절 |

바꾸는 문장:

- 하드스톱 항목: "고칠 수 없는 외부 조건, 결과 불명, 사람만 내릴 결정은 `blocker` 줄과 결과 줄로 보고하고 끝낸다. 이 환경에서 사람에게 닿는 유일한 경로다. 하드스톱이 무엇을 막는지는 항상 읽는 지침의 Workflow Entry 절이 정한다"는 뜻만 남긴다. 다섯 하드스톱의 이름과 "같은 세션에서 고친다"는 설명은 뺀다.
- quick_fix 종점: 종점 순서 항목과 "배포, 닫기, 정리는 Worker가 한다" 항목은 그대로 둔다. 리뷰 영수증 항목과 변경 없이 닫기 항목은 한 항목으로 줄인다. 그 항목은 "`impl_review` 영수증은 실제로 push한 head에 묶는다. 변경 없이 닫을 때(`refuted`, `no-delta`)는 `resolved`에서 멈추지 않고 세션이 직접 닫는다. 절차는 dotfiles workflow 스킬 `references/finishing-quick-fix.md`의 `### Worker-dispatched quick_fix`와 `### No-change close (refuted or no-delta)`가 정한다"는 뜻을 담는다. 문서와 절 이름을 문장에 직접 적는다. 시도 사실 카드는 빠질 수 있고 뒤의 절은 카드에 없기 때문이다. 앞의 두 문장은 세션이 절을 읽기 전에 멈추는 사고를 막으려고 남긴다. "여기서 복제하지 말고" 항목은 이 항목에 흡수돼 없어진다.
- fix-now: "스펙의 `scope:`와 경계 절은 설계 범위이지 고칠 수 있는 것의 목록이 아니다. 판정은 dotfiles workflow 계약 Follow-ups (a)를 따른다"는 뜻의 한 문장만 남긴다.
- route와 스펙 금지 항목: 문장도 자리도 그대로 둔다. 금지와 대안(선행 Bead를 만들고 `대기 · blocks:<ID>`로 끝낸다)이 이미 한 항목에 있다.

작업 프롬프트 한 줄(`Bead <id> 작업을 계약 네이티브 흐름으로 완료하라.`)은 그대로 둔다. 끝나는 지점은 시스템 프롬프트의 종점 절이 이미 담는다.

수용 기준:

- 한 벌의 크기가 PR 작업 5,600바이트, quick_fix 5,900바이트를 넘지 않는다(시도 사실 없이, fast_track 포함) — `server/worker/runner/preamble.test.js`의 새 테스트(변경 전 quick_fix 6,855바이트라 실패. PR 작업 쪽은 5,969바이트라 실패).
- 덩이가 새 순서로 나온다 — 같은 파일의 순서 테스트를 새 순서로 고친다.
- 결과 줄 문법 사본의 여섯 줄과 가드 계약의 문장이 바뀌지 않는다 — 같은 파일의 기존 단언(보존 검사).
- 복구 준비가 된 실행의 한 벌에 복구 대기 결과 줄이 지금처럼 든다 — 같은 파일의 기존 테스트(보존 검사).
- 조합별 스냅샷은 새 글로 다시 만든다. 리뷰어가 스냅샷 diff로 문장을 확인한다.

## 4. 런타임별 수명 문단

- 결정: agy 세션에는 도구 이름이 없는 수명 문단을 넣는다 — agy의 위임 도구 이름을 확인하지 못했고, 틀린 도구 이름은 없는 줄보다 나쁘다.

`applyPreamble`의 `runtime`이 `agy`를 받고, agy 실행기가 `runtime: 'agy'`를 넘긴다. agy 문단은 "턴이 끝나면 이 프로세스도 끝난다. 위임하거나 백그라운드로 돌린 작업은 같은 턴 안에서 끝까지 기다려 결과를 확인한 뒤에 끝낸다"는 뜻을 담는다. Claude와 Codex 문단은 그대로다.

수용 기준:

- agy 실행기가 만든 글에 `Agent`, `SendMessage`, `spawn_agent`가 없다 — `server/worker/runner/agy.test.js`의 새 테스트(변경 전에는 Claude 문단이 들어가 실패).
- Claude와 Codex 실행기가 만든 수명 문단이 바뀌지 않는다 — 기존 테스트(보존 검사).

## 5. 대화 진입 글 셋

- 결정: 세 사본을 dotfiles의 새 블록으로 바꾸고, 절차 문서 줄의 경로 칸 `<이 파일의 설치 경로>`를 그 대화를 여는 런타임의 설치 경로로 채운다 — dotfiles가 블록을 나눈 뒤에도 옛 사본을 넣으면 절차를 고칠 때마다 사본과 해시를 옮기는 결속이 남는다.
- 결정: 해시 고정은 블록마다 한 곳에만 둔다. Worker 대화 블록의 해시를 되풀이한 두 테스트 파일의 사본과 바이트 수 단언은 지운다 — 같은 값을 세 곳에 두면 블록이 바뀔 때 세 곳을 고쳐야 하고, 한 곳이 같은 것을 지킨다.

경로 채우기:

- 결정: 경로 채우기는 세 런타임의 설치 경로를 아는 새 함수 하나가 맡고, 지금의 스킬 경로 함수는 고치지 않는다. 새 함수는 지금 함수 옆(`server/worker/attempt-facts.js`)에 두고 단위 테스트는 `server/worker/attempt-facts.test.js`에 둔다 — 그 함수를 고치면 agy 시도의 사실 카드와 base 동기화가 찾는 스크립트 폴더까지 바뀐다.
- 새 함수는 Claude(`~/.claude/skills/workflow`), Codex(`~/.codex/skills/workflow`), agy(`~/.gemini/config/skills/workflow`)를 안다.
- 채우는 값은 그 경로 아래의 참고 문서 절대 경로다. Worker 대화는 `references/worker-conversation-entry.md`, 스펙 작성 대화 둘은 `references/spec-authoring-conversation.md`다.
- 여는 런타임의 설치본에 그 파일이 없으면 다른 런타임의 설치본을 차례로 본다(같은 dotfiles 원본에서 설치된다). 어느 곳에도 없으면 경로 대신 "workflow 스킬의 `references/<파일 이름>`"이라고 채운다. 세션이 자기 스킬 폴더에서 찾을 수 있는 이름이다.
- Worker 대화 블록의 채우기는 정한 칸만 바꾸므로 새 칸을 그 목록에 더한다. 스펙 작성 대화 둘의 채우기는 칸 표에 새 칸을 더한다. 세 채우기 함수가 런타임을 받는다.

착지 순서: 이 스펙은 `dotfiles-m3fc4`와 `dotfiles-wfr32`가 착지한 뒤에 구현한다(`blocks`). 사본은 그때 dotfiles `main`의 세 블록을 글자 그대로 옮긴다. "이 tmux 창이나"를 "이 창이나"로 읽는 지금의 고침(UI-7q3m3)은 새 블록이 이미 담고 있어 따로 옮길 것이 없다(2절).

수용 기준:

- Worker 대화 사본이 2,500바이트 아래, 선행 스펙 작성 대화 사본이 1,000바이트 아래, 후속 사본이 800바이트 아래다 — `server/worker/direction-inquiry.test.js`의 새 테스트(변경 전 17,591, 3,617, 2,014바이트라 실패).
- 채운 글에 `<이 파일의 설치 경로>`가 남지 않고, 런타임이 `codex`면 `.codex/skills/workflow/references/`로, `agy`면 `.gemini/config/skills/workflow/references/`로 시작하는 경로가 든다 — 같은 파일의 새 테스트(설치 폴더는 테스트가 만든 임시 폴더).
- 설치본이 어디에도 없을 때 채운 글에 "workflow 스킬의 `references/"가 든다 — 같은 파일의 새 테스트.
- 채운 Worker 대화 글의 첫 줄이 지금과 같다 — 기존 테스트(보존 검사). dotfiles의 bd 쓰기 가드가 이 줄로 대화 세션을 알아본다.
- 채운 선행 스펙 작성 대화 글에 `- 대상 Bead: <ID>`와 `- 열린 경로: 자동` 줄이 지금처럼 든다 — 기존 테스트(보존 검사). dotfiles의 배치 훅이 이 두 줄을 읽는다.
- 세 사본의 해시가 dotfiles 착지 커밋의 블록과 같다 — 구현자가 dotfiles 파일에서 블록을 잘라 해시를 계산한 명령과 값을 작업 보고서에 붙이고, 테스트의 고정값을 그 값으로 바꾼다.

## 6. 테스트

Test scope:

- 작업 프롬프트: 크기 상한 새 테스트, 순서 테스트 고침, 스냅샷 다시 만들기(3절).
- 수명 문단: agy 새 테스트(4절).
- 진입 글: 크기 상한, 경로 채우기 셋(런타임별, 없을 때), 해시 고정값 교체, 되풀이한 해시와 바이트 수 단언 지우기(5절).
- 경로 함수: 런타임 셋의 경로, 다른 설치본으로 넘어가기, 어디에도 없을 때 — `server/worker/attempt-facts.test.js`의 새 테스트(5절).
- 기존 단언의 처분(2절의 마지막 전제 줄이 자리를 적는다): 줄인 문장(fix-now, 하드스톱, quick_fix 종점의 리뷰 영수증·변경 없이 닫기)을 고정한 단언은 남는 뜻(3절 "바꾸는 문장")을 고정하는 단언으로 바꾼다. 블록 밖 절차로 나간 글(닫기 요청 단계, `대화 결정:` 단계, `<원문>` 칸, `<workflow 스킬 디렉터리>`)을 블록에서 찾는 단언은 지운다. 그 글은 dotfiles 문서의 것이고 dotfiles 검사기가 지킨다. 사실 줄(`- 대화 사유:`), 첫 줄, 결과 줄 형태를 보는 단언은 그대로 둔다. 런타임 없이 채운 글과 비교하는 단언은 그 대화의 런타임을 넘겨 채운 글과 비교하게 고친다. 실패 대화의 마지막 줄 대조는 고치지 않는다.
- route와 스펙 금지 항목의 자리 단언(`server/worker/runner/preamble.test.js:368`)은 그대로 통과해야 한다(보존 검사).
- 제외: 바꾼 문장을 한 줄씩 고정하는 테스트는 만들지 않는다. 스냅샷이 한 벌을 고정한다.

검증: `npm test`, `npm run tsc`, `npm run lint`, `npm run build`.

## 7. 착지 뒤 확인

1. 머지 뒤 배포 스크립트가 서비스를 재시작한다. 주체: 배포 스크립트. 확인: 스크립트의 종료 상태 0과 스크립트 안의 상태 주소 확인.
2. 재시작 뒤 처음 시작하는 작업부터 새 글을 받는다. 돌고 있던 세션은 옛 글로 끝까지 간다. 대화 진입 글은 옛 블록과 새 블록이 같은 결과 줄을 쓰므로 섞여도 Worker의 판정이 같다.
3. 머지 뒤에 세션이 하는 확인은 없다. 한 벌과 사본의 크기는 PR의 머지 전 검증(`npm test`의 3절·5절 크기 테스트)이 지키고, 배포된 코드가 그 커밋이라는 것은 1번의 상태 주소 확인(커밋과 경로)이 지킨다. 새 대화가 실제로 열렸을 때의 글은 그 창의 첫 입력으로 볼 수 있고, 사람이 다음 대화에서 본다. 이 Bead의 세션은 작업 보고서의 남은 것 줄에 그 확인을 적어 넘긴다.

끊기면 1번을 다시 돌린다. 재시작은 여러 번 해도 같은 결과다.

## 결정 (ADR 후보)

- 전제: ADR UI-jlov — dotfiles 계약을 실행 때 읽지 않고 필요한 부분만 복제한다. 진입 블록은 계속 사본이고, 실행 때 하는 일은 설치된 참고 문서가 있는지 보는 것뿐이다(시도 사실 카드가 이미 하는 일).
- 전제: ADR dotfiles/dotfiles-7xfs9 — 워크플로우 규칙은 코드나 그 단계에서 읽는 스킬 문서 한 곳에 두고 다른 자리는 가리킨다. 3절과 5절이 이 결정의 적용이다.
- 작업 프롬프트의 덩이 순서와 가리키는 줄로 바꾸는 문장 — 기본 제외 목록의 순서와 문구 → ADR 아님
- agy 수명 문단을 도구 이름 없이 둔다 — 한 파일 안의 구현 선택(기본 제외) → ADR 아님
- 진입 글 사본을 새 블록으로 바꾸고 경로 칸을 설치 경로로 채운다 — 상수 셋과 채우기 함수로 되돌리고, 이유를 그 상수의 주석 한 줄로 적을 수 있다(넷째 조건 실패) → ADR 아님
