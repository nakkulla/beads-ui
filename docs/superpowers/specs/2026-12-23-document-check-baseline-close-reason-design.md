---
scope:
  - scripts/verification-inputs.json
  - scripts/ci-workflow-retired.test.js
  - scripts/ui-baseline.test.js
  - app/protocol.test.js
  - server/bd-json-ownership.test.js
  - server/worker/attempt-facts.cross-runtime.test.js
  - server/worker/verification-rerun.js
  - server/worker/verification-rerun.test.js
  - server/worker/verification-command.js
  - server/worker/verification-queue.integration.test.js
  - server/worker/bd-metadata.js
  - server/worker/bd-metadata.test.js
  - server/worker/pr-actions.js
  - server/worker/pr-actions.test.js
  - server/worker/quickfix-landing.js
  - server/worker/quickfix-landing.test.js
  - server/worker/scheduler.test.js
  - repo-ops/script/verify
  - repo-ops/script/verify.test.js
---

# 문서 대조는 경고로, 무관한 기준 실패는 확인 뒤 경고로 내리고 Worker 종료에 병합 커밋을 남긴다 (UI-x7i3)

## 목표

UI-ldxq(PR #544)가 관찰 결과 검증 설계(dotfiles
`docs/superpowers/specs/2026-12-22-observed-result-verification-design.md`)를
반영하면서 허용 경로 밖이라 남긴 세 가지를 설계 문장과 맞춘다.

- A. 추적 문서의 문구를 읽어 대조하는 조건이 어긋나도 전체 검사가 실패하지 않고
  경고 한 줄을 남긴다.
- B. 이전 기준 커밋에서도 똑같이 실패하고 이번 변경과 무관함이 확인된 시험은
  경고로 남기고 반영을 막지 않는다. 지금은 이 경고가 항상 0건이다.
- C. Worker가 반영을 마치고 이슈를 닫을 때 반영한 커밋을 종료 사유로 남긴다.
  교체된 선행을 Worker가 닫았을 때 기다리던 이슈가 완료 사유를 확인하고 복귀한다.

비목표:

- 통과한 Vitest 결과의 재사용 — UI-sads
- Worker 세션 안에서 `run-verification` 시험의 환경 변수 격리 — UI-mr1z
- 사유 없이 이미 닫힌 이슈의 소급 인정과 채우기. 사용자가 앞으로 닫는 건만
  기록하기로 정했고, 지금 이 문제로 멈춘 이슈는 0건이다.
- 세션과 사람이 닫는 이슈의 종료 사유, 교체된 선행에 사유를 요구하는 규칙
- 기준 커밋을 모르는 실행(일반 `npm test` 등)의 기준 실패 판정

세 항목은 이슈 하나와 PR 하나로 반영한다. 배포 단위와 되돌리는 단위가 같다.

## 검증된 전제

beads-ui 기준은 `8846493c`, dotfiles 기준은
`dc1ba1ddfa339746ce0b88b2c99735e1039c3045`다.

- 문구 조건을 경고로 내리는 도구가 이미 있고, 전체 실행의 리포터가 콘솔의 경고
  줄을 모아 요약과 이력에 남긴다 — server/worker/advisory-check.js:28,
  server/worker/verification-rerun.js:310,
  server/worker/verification-reporter.js:57
- 한 파일에 차단과 경고가 섞이면 조건 단위로 나누고, 검사의 입력은 저장소
  스크립트 옆 한 곳에 선언하며, 저장소 예외는 단계 표 옆에 이유와 함께 적는다 —
  dotfiles src/shared/skills/tools/repo-onboarding/references/repo-ops-steps.md:103,
  dotfiles src/shared/skills/tools/repo-onboarding/references/repo-ops-steps.md:119,
  dotfiles src/shared/skills/tools/repo-onboarding/references/repo-ops-steps.md:123
- `app/styles.design-system.test.js`가 읽는 파일은 CSS와 `app/index.html`뿐이라
  문서 대조가 아니다 — app/styles.design-system.test.js:53,
  app/styles.design-system.test.js:1190
- 단독 재실행까지 실패한 파일은 그대로 최종 실패이고 기준 경고 수는 0으로
  고정돼 있다 — server/worker/verification-rerun.js:278,
  server/worker/verification-rerun.js:350
- 기준 실패를 경고로 내리는 세 조건과 "하나라도 확인하지 못하면 실패"는 dotfiles
  계약에 있고 beads-ui의 고정 사본도 같다 — dotfiles
  docs/contracts/workflow-state.yaml:762,
  generated/contracts/repo-operation-policy.json
- dotfiles는 저장소에 등록되지 않는 임시 복제본에서 기준 실패를 확인한다 —
  dotfiles scripts/test-evidence.py:1536, dotfiles scripts/test-evidence.py:1571
- beads-ui에서도 `git clone --shared`와 `node_modules` 링크로 만든 기준 복제본은
  준비에 0.5초가 걸렸고, 그 안에서 두 파일의 시험 77건이 통과했다. worktree 등록은
  남지 않았다 — 2026-12-23 `npm test -- server/worker/quick-fix-handoff.cross-runtime.test.js server/worker/spec-authoring.cross-runtime.test.js`
- 반영 직전 전체 검사 요청에는 기준 커밋이 있고 인계 전 요청에는 없는 것도 있다.
  최근 접수 400건에서 각각 26건 중 26건, 63건 중 47건이다 —
  server/worker/verification-command.js:1168, `requests.sqlite3` 읽기 전용 집계
- 기준이 되풀이해 깨진 시험은 설치된 dotfiles와 고정 사본을 대조하는
  `*.cross-runtime.test.js`다. dotfiles가 바뀌면 이 저장소의 변경과 무관하게
  실패한다 — server/worker/quick-fix-handoff.cross-runtime.test.js:145, UI-33xk,
  UI-kkyp, UI-4ebn, UI-0e11, UI-3o79, UI-cx2z, UI-8za8, UI-h9ac
- 이 시험들이 직접 가져오는 모듈은 1~4개지만 이어지는 모듈까지 세면 대부분 320개가
  넘는다 — 2026-12-23 상대 경로 import 집계
- Worker가 반영 뒤 이슈를 닫는 두 곳은 상태만 바꾼다. UI-ldxq도 사유 없이 닫혔다 —
  server/worker/pr-actions.js:2669, server/worker/quickfix-landing.js:1282,
  `bd show UI-ldxq --json`
- 교체된 선행은 사유가 비어 있으면 복귀가 거절된다 —
  server/worker/prerequisite-handoff.js:564
- 설치된 `bd`(`6f599b68d`)의 `bd close`는 열린 선행이 있으면 거절하고 `--force`로만
  넘는다. 지금 쓰는 `bd update --status closed`에는 이 거절이 없다. 닫힌 이슈의
  상태를 되돌리면 사유가 지워진다 — beads cmd/bd/close.go:161, beads
  internal/storage/issueops/update.go:55
- 종료 사유의 형식을 정한 계약은 변경 없이 닫는 `refuted`와 `no-delta`에만
  적용된다. 반영 뒤 종료 사유의 형식은 정해져 있지 않다 — dotfiles
  docs/contracts/workflow-state.yaml:1027

## A. 문서 대조 조건을 경고로

결정: 이 저장소나 dotfiles의 문서를 읽어 문구·형식·목록을 대조하는 조건은 모두
경고다. 지침과 스킬 문서뿐 아니라 일반 문서도 같다. 공통 기준은 이번 변경이 건드린
문서의 정합성 검사를 차단으로 두므로, 일반 문서 네 조건은 저장소 예외로
`repo-ops/script/verify`의 단계 표 옆에 이유와 함께 적는다.

| 시험 파일 | 경고로 내리는 조건 | 읽는 문서 |
| --- | --- | --- |
| `scripts/ci-workflow-retired.test.js` | 특정 문구가 없어야 한다 | `AGENTS.md` |
| `repo-ops/script/verify.test.js` | GitHub Actions 절이 유효한 결정을 인용한다 | `AGENTS.md`, `docs/adr/` |
| `repo-ops/script/verify.test.js` | GitHub Actions 절이 선언된 검증 스크립트를 적는다 | `AGENTS.md` |
| `server/worker/attempt-facts.cross-runtime.test.js` | 단계 제목이 참조 문서에 하나씩 있다 | dotfiles workflow 참조 문서 |
| `server/worker/attempt-facts.cross-runtime.test.js` | 무인 대기 참조 문서가 비어 있지 않다 | dotfiles workflow 참조 문서 |
| `app/protocol.test.js` | ADR 메시지 종류가 문서에 적혀 있다 | `app/protocol.md` |
| `scripts/ui-baseline.test.js` | 변경 예시 두 줄의 형식과 연결 | `docs/design-system.md`, `docs/ui-baseline.md` |
| `scripts/ui-baseline.test.js` | 기능 목록의 개수·형식과 시험 이름 | `docs/ui-baseline.md` |
| `server/bd-json-ownership.test.js` | bd JSON 소비 파일이 호환 표에 있다 | `docs/bd-json-compatibility.md` |

- 가르는 단위는 시험 안의 조건이고 기존 `adviseWording`을 쓴다. 파일을 나누거나
  진입점에 조건 목록을 두지 않는다. 이 조건들은 입력과 무관하게 경고이므로 입력
  선언도 필요 없다.
- `app/protocol.test.js`의 해당 시험은 메시지 종류가 코드에 등록됐는지도 함께 본다.
  그 조건은 별도 시험으로 남겨 계속 차단한다.
- 차단으로 남기는 것: 워크플로 파일이 없어야 하는 조건, 검증·배포 선언의 해석,
  은퇴한 배포 선언의 재도입 검사, `app/styles.design-system.test.js`의 CSS와 부품
  검사, 설치된 dotfiles 코드·계약과의 대조(B가 다룬다), 실제 `AGENTS.md`와
  `docs/adr/`를 시험 준비물로 복사해 검증 스크립트의 동작을 보는 시험.
- 구현은 추적 문서를 읽는 시험을 다시 전수로 찾아 분류표를 PR 본문에 싣는다. 표에
  없던 문서 대조 조건은 같은 기준으로 함께 내린다.

## B. 변경과 무관한 기준 실패

전체 검사에서 단독 재실행까지 실패한 파일이 있을 때, 같은 실행 안에서 다음을 차례로
확인한다.

1. 이 실행의 기준 커밋을 안다. 관리되는 검사 요청이 가진 `base_sha`만 쓴다.
2. 단독에서도 실패한 파일이 모두 입력을 선언했다.
3. 기준 커밋에서 바뀐 경로(커밋, 스테이징, 작업 폴더, 추적되지 않은 새 파일)가
   하나 이상 있고 그 입력에 하나도 닿지 않는다.
4. 기준 커밋의 임시 복제본에서 같은 파일을 단독으로 돌리면 같은 실패가 난다.

모든 파일이 네 조건을 채우면 실행을 통과로 판정하고 파일마다 기준 경고를 남긴다.
하나라도 채우지 못하거나 확인하다 실패하면 지금과 똑같이 최종 실패다.

- 결정: 단독에서도 실패한 파일이 전부 2번과 3번을 채울 때만 복제본을 만든다. 하나라도
  못 채우면 어차피 실패이므로 비용을 쓰지 않는다. 그래서 추가 비용은 복제본 하나와
  선언된 시험 수(현재 6개)만큼의 단독 실행을 넘지 않는다. 별도 시간 한도는 두지 않고
  기존 무진전 한도와 요청 기한을 그대로 적용한다.
- 결정: 지난 실행의 기록을 조회해 대신하지 않는다. 계약이 같은 환경에서의 단독 확인을
  요구하고, 이 시험들은 설치된 dotfiles에 따라 결과가 바뀌어 지난 기록이 지금 환경을
  증명하지 못한다.
- 같은 실패란 실패한 시험 이름과 각 오류의 첫 줄이 모두 같은 것이다. 단독 재현을
  판정하는 기존 비교(`run_failures`)와 같은 기준이다. 어느 한쪽의 오류를 읽지 못했으면
  확인하지 못한 것이다.

### 입력 선언

결정: 선언은 `scripts/verification-inputs.json` 한 곳에 둔다. 무엇을 선언하는지는
dotfiles 공통 기준을 따르고, 목록은 성공 판정을 맡는 이 저장소가 소유한다.

```json
{
  "version": 1,
  "common": ["package.json", "package-lock.json", "vitest.config.mjs", "test/"],
  "tests": {
    "server/placement/question.cross-runtime.test.js": [
      "server/placement/question.js"
    ]
  }
}
```

- `/`로 끝나는 항목은 폴더, 나머지는 파일 하나다. 시험 파일 자신은 항상 입력이다.
  `common`에는 위 예에 더해 진입점과 판정 코드(`scripts/run-verification.js`,
  `server/worker/verification-command.js`, `server/worker/verification-rerun.js`,
  `server/worker/verification-reporter.js`)를 넣는다.
- 결정: 처음 선언하는 시험은 설치된 dotfiles와 대조하는 여섯 파일이다 —
  `server/placement/question`, `server/worker/codex-model-list`,
  `server/worker/compare-first-review`, `server/worker/quick-fix-handoff`,
  `server/worker/review-selector`, `server/worker/spec-authoring`의
  `.cross-runtime.test.js`. 실제로 무관한 변경을 막아 온 시험만 넣고, 선언하지 않은
  시험은 지금처럼 실패다.
- 결정: 입력은 시험이 직접 가져오는 저장소 모듈과 직접 읽는 저장소 파일이다. 이어지는
  모듈까지 넣으면 `server/worker/`의 거의 모든 변경이 닿아 판정이 성립하지 않는다.
  이어지는 모듈의 변경이 실패를 만들었다면 기준에서는 통과하거나 다르게 실패하므로
  4번이 걸러 낸다.
- 선언은 후보가 아니라 기준 커밋에서 읽는다. 자기 변경에 선언을 더해 자기 실패를
  경고로 바꿀 수 없다. 선언이 없거나 형식이 틀리면 기준 실패를 판정하지 않는다.

### 기준 복제본

- 저장소에 worktree로 등록되지 않는 임시 폴더에 기준 커밋을 꺼낸다. 의존성은 이
  실행이 쓰는 `node_modules`를 링크한다. 잠금 파일이 `common` 입력이므로 의존성이
  바뀐 후보는 여기까지 오지 않는다.
- `AGENTS.md`의 `node_modules` 심링크 금지는 직접 만든 워크트리의 번들 소스맵을 지키는
  규칙이다. 이 복제본은 번들을 만들지 않고 시험 뒤 버리므로 대상이 아니다. 이유를
  코드에 한 줄 남긴다.
- 복제본을 쓸 때마다 HEAD가 기준과 같고 추적 파일이 그대로인지 확인한다. 다르면
  확인하지 못한 것으로 본다.
- 판정은 후보를 검사하던 같은 리포터와 같은 인자로 한다. 끝나면 지우고, 지우지 못해도
  결과를 바꾸지 않는다.

### 경고 표시

- 요약은 `warnings: <n> (retried=<a> baseline=<b> advisory=<c>)`로 실제 건수를 내고,
  `warning: baseline: <파일> fails the same way on base <기준 앞 12자리>`를 다른 경고보다
  먼저 쓴다. 7일 안에 세 번 이상이면 기존 `repeated=<n>`을 붙인다.
- 공통 실행기에는 같은 항목 해시로 종류 `baseline`을 넘긴다. 실행기는 이 종류를 이미
  받는다. 한 실행의 경고는 지금처럼 한 번에 기록한다.
- `repo-ops/script/verify`는 이 줄을 모아 맨 앞에 두고 기존 Discord 알림에 싣는다. 검증
  스크립트는 이전 기준의 것이 실행되므로 이 수집은 반영 다음 머지부터 적용된다.
- 실행 기록에 기준 실패로 넘긴 파일을 따로 남긴다. 실패로 끝난 실행의 `failed`,
  `final`, `run_failures`의 뜻은 바꾸지 않는다. 통과하면 실패 기록이 없으므로 기존
  수리 이슈 재사용과 재시도 경로는 관여하지 않는다. 같은 후보·기준·명령의 확인된 성공을
  다시 쓰는 규칙도 그대로다.

## C. Worker 종료에 반영 커밋 기록

- Worker가 반영을 확인하고 이슈를 닫을 때 상태와 종료 사유를 한 번의 쓰기로 남긴다.
  사유는 한 줄이다: PR 병합은 `merged: <40자리 커밋>`, 직접 반영은
  `landed: <40자리 커밋>`. 완료 기록에 남기는 것과 같은 커밋을 쓴다.
- 대상은 PR 정리의 마지막 닫기, 멈춘 병합 PR을 사람이 완료로 내릴 때의 닫기, 직접
  반영의 마지막 닫기다. 이미 닫힌 이슈에는 쓰지 않는다.
- 결정: 닫히는 조건은 바꾸지 않는다. 열린 선행이 남은 이슈도 지금처럼 닫혀야 하므로
  `bd close`를 쓴다면 `--force`를 함께 준다. 쓰기 실패와 쓰기 뒤 되읽기 실패를 지금처럼
  구분해 되돌리기와 정리 실패 처리를 유지한다. 되돌리면 `bd`가 사유를 지운다.
- 반영 커밋을 모르면 지금처럼 사유 없이 닫는다. 사유 때문에 정리를 막지 않는다. 그
  이슈가 교체된 선행이면 복귀는 지금처럼 거절된다.
- 결정: 완료를 인정하는 쪽의 규칙은 바꾸지 않는다. 병합 기록만으로 사유 없는 종료를
  인정하는 안은 완료를 인정하는 길이 하나 더 생겨 고르지 않았다.
- 사유를 읽는 곳(취소·중복·무변경 판정, 비교 탭의 결과 분류, dotfiles의 자기개선 집계와
  공유 설계 검사)은 모두 특정 말머리나 낱말만 찾는다. 위 두 형식은 어디에도 걸리지
  않는다. 구현에서 다시 대조한다.

## Action boundary

새로 막는 것은 없다. 문서 조건과 확인된 기준 실패는 막던 것을 풀고, 이슈가 닫히는
조건은 그대로다. 기준 확인, 복제본 정리, 경고 기록 가운데 무엇이 실패해도 기존 판정으로
돌아간다. 기준 실패 무시는 네 조건을 확인한 경우 밖에서는 계속 금지다.

## 검증 (Test scope)

- A1. 임시 복제본에서 표의 문서 조건 아홉 개를 하나씩 어긋나게 하면 해당 시험 파일이
  종료 0이고 `warning: advisory:` 줄을 낸다. 현재는 실패한다 — `npm test -- <시험 파일>`,
  결과를 PR 본문의 분류표에 적는다.
- A2. 메시지 종류가 코드에서 빠지면 `app/protocol.test.js`가 실패한다. 워크플로 파일이
  생기면 `scripts/ci-workflow-retired.test.js`가 실패한다(보존 검사).
- B1. 기준에서도 같은 실패가 나고 변경이 입력에 닿지 않으면 종료 0, `baseline=1`, 경고
  항목 종류 `baseline`이다. 현재는 실패한다 — `server/worker/verification-rerun.test.js`
  (새 파일)에서 임시 git 저장소와 실제 Vitest로 판정에 기준 커밋을 직접 넘겨 확인한다.
- B2. 다음은 모두 실패로 남는다: 선언이 없는 시험, 변경이 입력에 닿음, 기준에서 통과,
  기준에서 다른 오류, 오류를 읽지 못함, 기준 커밋을 모름, 선언이 후보에만 있음, 변경
  경로가 없음, 복제본 준비 실패. 새 판정이 이 경계를 넘지 않는지 보는 시험이다 — 같은 파일.
- B3. 실패한 두 파일 중 하나만 선언돼 있으면 기준 실행은 0회다 — 같은 파일.
- B4. 판정 뒤 임시 폴더와 `git worktree list`에 흔적이 없다 — 같은 파일.
- B5. 관리되는 인계 전 검사와 PR 검사가 요청의 기준 커밋을 판정에 넘긴다. 현재는 넘기지
  않는다 — `server/worker/verification-queue.integration.test.js`.
- B6. 선언된 시험 파일이 모두 있고, 각 시험이 직접 가져오는 저장소 모듈이 선언에 들어
  있다. 현재는 선언 파일이 없어 실패한다 — `server/worker/verification-rerun.test.js`.
- B7. 검증 스크립트가 `warning: baseline:` 줄을 알림 맨 앞에 싣는다. 현재는 버린다 —
  `repo-ops/script/verify.test.js`.
- C1. PR 정리, 멈춘 병합 PR의 완료 처리, 직접 반영이 닫을 때 각각 정해진 사유를 쓴다.
  현재는 상태만 쓴다 — `server/worker/pr-actions.test.js`,
  `server/worker/quickfix-landing.test.js`.
- C2. 되읽기가 실패하면 지금처럼 상태를 되돌리고, 반영 커밋을 모르면 사유 없이 닫는다.
  앞은 보존 검사다 — 같은 파일.
- C3. 닫기 명령이 열린 선행 때문에 거절되지 않는 형태로 한 번만 나간다. 현재는 이 경로가
  없다 — `server/worker/bd-metadata.test.js`.
- C4. 교체된 선행이 위 두 형식의 사유로 닫혔으면 복귀하고, 사유가 비어 있으면 거절한다.
  앞은 형식이 복귀 규칙에 맞는지, 뒤는 보존 검사다 — `server/worker/scheduler.test.js`.
- 최종 후보에서 `npm run tsc`, `npm run lint`, 변경 파일 prettier,
  `npm test -- --reporter=dot`을 통과한다.

## 착지 뒤 확인

1. 저장소의 `[deploy]` 스크립트가 공유 서버를 재시작하고 Worker가 서버가 보고하는
   커밋을 확인한다.

중단되면 서버가 보고하는 커밋부터 다시 대조한다. 종료 사유는 재시작한 서버가 이 이슈를
닫을 때 처음 실제로 기록된다. 그 전에 반영되므로 수용 기준은 C1~C4의 시험이다.

## 결정 (ADR 후보)

- 전제: ADR dotfiles/dotfiles-ai86w — 실제 결과로 판정하고, 무관함이 확인된 기준 실패는
  경고로 남긴다.
- 전제: ADR dotfiles/dotfiles-ckfad — 지침과 스킬 문서 검사는 모두 경고다. 이 저장소의 일반
  문서까지 같은 등급을 쓴다.
- 전제: ADR dotfiles/dotfiles-dsqgl — 성공 판정은 각 저장소가 맡는다. 입력 선언과 기준
  판정을 이 저장소의 진입점에 둔다.
- 전제: ADR UI-lbg7 — 선행 대기의 복귀 규칙을 그대로 두고 그 규칙이 읽는 기록을 채운다.
- 일반 문서 대조도 경고로 내린다. 이유를 검증 스크립트의 단계 표 옆에 적으므로 네 번째
  조건(다른 자리에 이유를 둘 수 없음)에 해당하지 않는다 → ADR 아님
- 기준 실패 판정의 입력 범위와 기준 복제본. 판정 코드와 선언 파일에 이유를 적을 수 있는
  구현 선택이다 → ADR 아님
- Worker 종료 사유의 형식. 문구와 표시 형식은 기본 제외다 → ADR 아님
