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
  - server/worker/verification-reporter.js
  - server/worker/verification-turns.js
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
- 직접 반영으로 닫힌 선행을 "그 선행의 병합 커밋이 브랜치에 있어야 한다"(`merge_sha`)는
  조건으로 기다리는 경우. 복귀 판정은 PR 병합 기록만 읽어 지금처럼 거절한다. 사용자가
  판정 규칙을 그대로 두기로 했고, 저장된 대기 기록에 이 조건이 쓰인 적이 없다.
- 결과가 기준 커밋에 묶이지 않는 실행(일반 `npm test` 등)의 기준 실패 판정

세 항목은 이슈 하나와 PR 하나로 반영한다. 배포 단위와 되돌리는 단위가 같다.

## 검증된 전제

beads-ui 기준은 `ea41d418`, dotfiles 기준은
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
- 단독 결과는 파일의 절대 경로가 같아야 인정되고, 리포터는 오류의 메시지만 남긴다.
  기존 실패 비교는 그 첫 줄만 쓴다 — server/worker/verification-rerun.js:147,
  server/worker/verification-rerun.js:185, server/worker/verification-reporter.js:28
- 기준 커밋이 있는 인계 전 전체 검사 47건은 모두 반영 차례(`turn`)나 진전
  방식(`worker_round`)이고, 어느 쪽도 아닌 16건에는 기준 커밋이 없다. 두 형태가 아닌
  자동 검사는 기준이 달라도 결과를 나눠 쓸 수 있다 — `requests.sqlite3` 최근 400건 읽기
  전용 집계, server/worker/verification-command.js:1354, dotfiles
  src/shell/lib/verification_resources/queue.py:794
- PR 검사가 확인된 성공을 다시 쓸 때는 재사용 안내 한 줄만 출력해 원래 경고가 알림에
  실리지 않는다 — server/worker/verification-command.js:1143
- 기준이 되풀이해 깨진 시험은 설치된 dotfiles와 고정 사본을 대조하는
  `*.cross-runtime.test.js`다. dotfiles가 바뀌면 이 저장소의 변경과 무관하게
  실패한다 — server/worker/quick-fix-handoff.cross-runtime.test.js:145, UI-33xk,
  UI-kkyp, UI-4ebn, UI-0e11, UI-3o79, UI-cx2z, UI-8za8, UI-h9ac
- 이 시험들이 직접 가져오는 모듈은 1~4개지만 이어지는 모듈까지 세면 대부분 320개가
  넘는다 — 2026-12-23 상대 경로 import 집계
- Worker가 반영 뒤 이슈를 닫는 두 곳은 상태만 바꾼다. UI-ldxq도 사유 없이 닫혔다 —
  server/worker/pr-actions.js:2669, server/worker/quickfix-landing.js:1282,
  `bd show UI-ldxq --json`
- 교체된 선행은 사유가 비어 있으면 복귀가 거절된다. `merge_sha` 조건은 완료 목록의
  병합 커밋만 읽고 직접 반영은 그 값을 남기지 않는다. 저장된 Worker 기록에서 이 조건은
  0건이다 — server/worker/prerequisite-handoff.js:564,
  server/worker/prerequisite-handoff.js:321, server/worker/quickfix-landing.js:2266,
  `grep -rlE '"kind": ?"merge"' --include='*.json' ~/.local/state/bdui`
- 설치된 `bd`(`6f599b68d`)의 `bd close`는 열린 선행이 있으면 거절하고 `--force`로만
  넘는다. 지금 쓰는 `bd update --status closed`에는 이 거절이 없다. 닫힌 이슈의
  상태를 되돌리면 사유가 지워진다 — beads cmd/bd/close.go:161, beads
  internal/storage/issueops/update.go:55
- `bd close`는 특정 종류의 상위 이슈까지 자동으로 닫을 수 있다. beads-ui와 dotfiles에는
  상위 이슈를 가진 이슈가 없지만 Worker가 다루는 다른 저장소에는 있다 — beads
  cmd/bd/close.go:189, `bd list --all --json` 저장소별 집계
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

전체 검사에서 단독 재실행까지 실패한 파일마다 같은 실행 안에서 다음을 차례로 확인한다.

1. 이 실행의 결과가 기준 커밋에 묶여 있다. 반영 차례(`turn`)나 진전 방식(`worker_round`)으로
   접수돼 `base_sha`를 가진 관리 요청만 해당한다. 진전 방식은 공유되더라도 공유 키에 기준이
   들어 있어 같은 기준끼리만 결과를 나눈다.
2. 그 파일이 입력을 선언했다.
3. 기준 커밋 자체와 비교해 바뀐 경로(커밋, 스테이징, 작업 폴더, 추적되지 않은 새 파일)가
   하나 이상 있고 그 입력에 하나도 닿지 않는다.
4. 기준 커밋의 임시 복제본에서 같은 파일을 단독으로 돌리면 같은 실패가 난다.

넷을 모두 채운 파일은 실패 목록에서 빼고 기준 경고로 남긴다. 하나라도 채우지 못하거나
확인하다 실패한 파일은 지금처럼 최종 실패다. 남은 실패가 없으면 실행은 통과다. 다른 파일이
실패해 실행이 실패로 끝나도 확인된 기준 실패는 경고로 빠지므로 수리 대상에 섞이지 않는다.

- 결정: 1~3번을 채운 파일이 있을 때만 복제본을 만들고 그 파일만 돌린다. 추가 비용은
  복제본 하나와 선언된 시험 수(현재 6개)만큼의 단독 실행을 넘지 않는다.
- 결정: 공유 키에 기준이 들어 있지 않은 요청은 판정에서 뺀다. 공유 규칙을 바꾸지 않고도
  한 기준에서 넘긴 경고가 다른 기준의 성공으로 쓰이지 않는다.
- 결정: 지난 실행의 기록을 조회해 대신하지 않는다. 계약이 같은 환경에서의 단독 확인을
  요구하고, 이 시험들은 설치된 dotfiles에 따라 결과가 바뀌어 지난 기록이 지금 환경을
  증명하지 못한다.
- 같은 실패란 실패한 시험 이름과, 오류마다 메시지 전문과 기대값·실제값 차이 전문이 같은
  것이다. 실행 폴더와 임시 폴더의 이름, pid, 메모리 주소만 지우고 비교한다(dotfiles와
  같은 기준). 어느 한쪽의 오류를 읽지 못했으면 확인하지 못한 것이다. 첫 줄만 보는 기존
  비교(`run_failures`)는 수리 식별용으로 그대로 둔다.
- 한계: 한 시험 안에서 먼저 실패한 단언이 뒤의 새 실패를 가릴 수 있다. 기준이 고쳐지면
  다음 검사에서 실패로 드러난다.

### 입력 선언

결정: 선언은 `scripts/verification-inputs.json` 한 곳에 둔다. 무엇을 선언하는지는
dotfiles 공통 기준을 따르고, 목록은 성공 판정을 맡는 이 저장소가 소유한다.

```json
{
  "version": 1,
  "common": ["package.json", "package-lock.json", "vitest.config.mjs", "test/", "generated/contracts/"],
  "tests": {
    "server/placement/question.cross-runtime.test.js": [
      "server/placement/question.js"
    ]
  }
}
```

- `/`로 끝나는 항목은 폴더, 나머지는 파일 하나다. 시험 파일 자신은 항상 입력이다.
  `common`에는 위 예에 더해 진입점과 판정 코드(`scripts/run-verification.js`,
  `server/worker/`의 `verification-command.js`, `verification-rerun.js`,
  `verification-reporter.js`, `failure-class.js`)를 넣는다.
- 결정: 처음 선언하는 시험은 설치된 dotfiles와 대조하는 아래 여섯 파일이다. 실제로
  무관한 변경을 막아 온 시험만 넣고, 선언하지 않은 시험은 지금처럼 실패다.

  | 시험 (`.cross-runtime.test.js`) | `common`과 자신 외의 입력 |
  | --- | --- |
  | `server/placement/question` | `server/placement/question.js` |
  | `server/worker/codex-model-list` | `server/worker/`의 `codex-model-list.js`, `runner-catalog.js`, `__fixtures__/codex-model-list-cases.json` |
  | `server/worker/compare-first-review` | `server/workflow-enrich.js`, `server/worker/compare-projection.js` |
  | `server/worker/quick-fix-handoff` | `server/worker/`의 `quick-fix-handoff.js`, `operation-recovery.js`, `__fixtures__/quick-fix-handoff-cases.json` |
  | `server/worker/review-selector` | `server/session-defaults.js`, `server/worker/`의 `difficulty.js`, `execution-defaults.js`, `review-selection.js`, `exec-enums.js` |
  | `server/worker/spec-authoring` | `server/worker/`의 `direction-inquiry.js`, `spec-authoring.js` |

- 결정: 입력은 시험이 직접 가져오는 저장소 모듈, 직접 읽는 저장소 파일, 대조하는 값을
  정의한 모듈이다. 이어지는 모듈을 전부 넣으면 `server/worker/`의 거의 모든 변경이 닿아
  판정이 성립하지 않는다. 나머지 모듈의 변경이 결과를 바꿨다면 오류 전문이 달라져 4번에서
  걸린다. 구현에서 빠진 입력을 찾으면 같은 규칙으로 더한다.
- 선언은 후보가 아니라 기준 커밋에서 읽는다. 자기 변경에 선언을 더해 자기 실패를
  경고로 바꿀 수 없다. 선언이 없거나 형식이 틀리면 기준 실패를 판정하지 않는다.

### 기준 복제본

- 저장소에 worktree로 등록되지 않는 임시 폴더에 기준 커밋을 꺼낸다. 의존성은 이
  실행이 쓰는 `node_modules`를 링크한다. 잠금 파일이 `common` 입력이므로 의존성이
  바뀐 후보는 여기까지 오지 않는다.
- `AGENTS.md`의 `node_modules` 심링크 금지는 직접 만든 워크트리의 번들 소스맵을 지키는
  규칙이다. 이 복제본은 번들을 만들지 않고 시험 뒤 버리므로 대상이 아니다. 이유를
  코드에 한 줄 남긴다.
- 시험은 복제본을 작업 폴더로 삼아 복제본 안의 같은 상대 경로로 돌린다. 결과는 각 실행
  폴더 기준의 상대 경로와 프로젝트 이름으로 대조한다. 리포터와 나머지 인자는 후보와 같다.
- 복제본을 쓸 때마다 HEAD가 기준과 같고 추적 파일이 그대로인지 확인한다. 다르면
  확인하지 못한 것으로 본다.
- 복제·체크아웃·상태 확인에도 남은 요청 기한과 기존 300초 무진전 한도를 적용한다. 넘기면
  그 Git 프로세스를 끝내고 확인하지 못한 것으로 본다. 시험 실행에는 기존 한도가 그대로
  걸린다. 새 한도 값은 두지 않는다.
- 끝나면 지우고, 지우지 못해도 결과를 바꾸지 않는다.

### 경고 표시

- 요약은 `warnings: <n> (retried=<a> baseline=<b> advisory=<c>)`로 실제 건수를 내고,
  `warning: baseline: <파일> fails the same way on base <기준 앞 12자리>`를 다른 경고보다
  먼저 쓴다. 7일 안에 세 번 이상이면 기존 `repeated=<n>`을 붙인다.
- 공통 실행기에는 같은 항목 해시로 종류 `baseline`을 넘긴다. 실행기는 이 종류를 이미
  받는다. 한 실행의 경고는 지금처럼 한 번에 기록한다.
- `repo-ops/script/verify`는 이 줄을 모아 맨 앞에 두고 기존 Discord 알림에 싣는다. 검증
  스크립트는 이전 기준의 것이 실행되므로 이 수집은 반영 다음 머지부터 적용된다.
- 실행의 종료 기록에 기준 실패로 넘긴 파일과 경고 줄을 남긴다. PR 검사가 확인된 성공을
  다시 쓸 때는 그 성공을 낸 원래 차례의 종료 기록에서 경고 줄(세 종류 모두)을 읽어 다시
  출력해 알림에 실리게 한다. 재사용 기록에는 그 종료 기록을 찾을 값을 함께 남긴다.
  실행기에는 다시 기록하지 않아 이력 횟수가 늘지 않는다. 기록을 읽지 못하면 재사용은
  그대로 하고 기존 `verification: warn: warning items unavailable` 줄을 낸다.
- 실패로 끝난 실행의 `failed`와 `run_failures`에는 기준 실패로 확인된 파일이 들어가지
  않는다. `final`은 지금처럼 모든 실패 파일의 단독 판정이 끝났다는 뜻이다. 실행이
  통과하면 실패 기록이 없으므로 기존 수리 이슈 재사용과 재시도 경로는 관여하지 않는다.

## C. Worker 종료에 반영 커밋 기록

- Worker가 반영을 확인하고 이슈를 닫을 때 상태와 종료 사유를 한 번의 쓰기로 남긴다.
  사유는 한 줄이다: PR 병합은 `merged: <40자리 커밋>`, 직접 반영은
  `landed: <40자리 커밋>`. Worker가 자기 기록에 남기는 것과 같은 커밋을 쓴다.
- 대상은 PR 정리의 마지막 닫기, 멈춘 병합 PR을 사람이 완료로 내릴 때의 닫기, 직접
  반영의 마지막 닫기다. 이미 닫힌 이슈에는 쓰지 않는다.
- 결정: 닫히는 조건과 바뀌는 이슈의 범위는 지금과 같다. 열린 선행이 남은 이슈도 닫혀야
  하므로 `bd close`에 `--force`를 준다. 상위 이슈(`parent-child`)에 속한 이슈와 그 관계를
  읽지 못한 이슈는 지금처럼 상태만 바꾸고 사유를 남기지 않는다. `bd close`가 상위 이슈까지
  닫을 수 있고 Worker의 되돌리기는 대상 이슈만 복구하기 때문이다.
- 쓰기 실패와 쓰기 뒤 되읽기 실패를 지금처럼 구분하고, 경로마다 있던 복구와 실패 처리를
  바꾸지 않는다. 상태를 되돌리면 `bd`가 사유를 지운다.
- 반영 커밋을 모르면 지금처럼 사유 없이 닫는다. 사유 때문에 정리를 막지 않는다. 그
  이슈가 교체된 선행이면 복귀는 지금처럼 거절된다.
- 결정: 완료를 인정하는 쪽의 규칙은 바꾸지 않는다. 비어 있지 않은 사유와 `merge_sha`
  조건의 병합 기록을 그대로 요구한다. 병합 기록만으로 사유 없는 종료를 인정하는 안은
  완료를 인정하는 길이 하나 더 생겨 고르지 않았다.
- 사유를 읽는 곳(취소·중복·무변경 판정, 비교 탭의 결과 분류, dotfiles의 자기개선 집계와
  공유 설계 검사)은 모두 특정 말머리나 낱말만 찾는다. 위 두 형식은 어디에도 걸리지
  않는다. 구현에서 다시 대조한다.

## Action boundary

새로 막는 것은 없다. 문서 조건과 확인된 기준 실패는 막던 것을 풀고, 이슈가 닫히는
조건은 그대로다. 기준 확인, 복제본 정리, 경고 기록 가운데 무엇이 실패해도 기존 판정으로
돌아간다. 기준 실패 무시는 네 조건을 확인한 파일 밖에서는 계속 금지다.

## 검증 (Test scope)

- A1. 임시 복제본에서 표의 문서 조건 아홉 개를 하나씩 어긋나게 하면 해당 시험 파일이
  종료 0이고 `warning: advisory:` 줄을 낸다. 현재는 실패한다. dotfiles 참조 문서를 읽는 두
  조건은 임시 참조 문서를 만들고 `DOTFILES_ROOT`로 지정해 건너뛰지 않고 실행됐음을
  확인한다 — `npm test -- <시험 파일>`, 변경 전후 결과를 PR 본문의 분류표에 적는다.
- A2. 메시지 종류가 코드에서 빠지면 `app/protocol.test.js`가 실패한다. 워크플로 파일이
  생기면 `scripts/ci-workflow-retired.test.js`가 실패한다(보존 검사).
- B1. 기준에서도 같은 실패가 나고 변경이 입력에 닿지 않으면 종료 0, `baseline=1`, 경고
  항목 종류 `baseline`이다. 기준 쪽 시험이 복제본 안에서 실제로 실행됐는지도 본다. 현재는
  실패한다 — `server/worker/verification-rerun.test.js`(새 파일)에서 임시 git 저장소와 실제
  Vitest로 판정에 기준 커밋을 직접 넘겨 확인한다.
- B2. 다음은 모두 실패로 남는다: 선언이 없는 시험, 변경이 입력에 닿음, 기준 쪽에만 생긴
  입력 변경, 기준에서 통과, 첫 줄은 같고 차이 전문이 다름, 오류를 읽지 못함, 선언이
  후보에만 있음, 변경 경로가 없음, 복제본 준비 실패나 시간 초과. B1이 통과한 뒤에 뜻이
  생기는 경계 시험이다 — 같은 파일.
- B3. 선언된 기준 실패와 이번 변경의 실패가 섞이면 실행은 실패하고, `failed`와
  `run_failures`에는 뒤의 파일만, 경고에는 앞의 파일만 남는다. 현재는 둘 다 실패로 남는다 —
  같은 파일.
- B4. 복제본이 실제로 만들어진 판정 뒤 임시 폴더와 `git worktree list`에 흔적이 없다 —
  같은 파일.
- B5. 반영 차례의 요청과 진전 방식의 요청(직접·공유 실행 모두)은 기준 커밋을 판정에
  넘기고, 기준이 없거나 공유 키에 기준이 들지 않는 요청은 넘기지 않는다. 앞은 현재 넘기지
  않아 실패한다 — `server/worker/verification-queue.integration.test.js`.
- B6. 선언된 시험 파일이 모두 있고, 각 시험이 직접 가져오는 저장소 모듈이 선언에 들어
  있다. 현재는 선언 파일이 없어 실패한다 — `server/worker/verification-rerun.test.js`.
- B7. 검증 스크립트가 `warning: baseline:` 줄을 알림 맨 앞에 싣는다. 현재는 버린다 —
  `repo-ops/script/verify.test.js`.
- B8. 결과 확인을 잃은 PR 검사를 다시 쓸 때 원래 경고 줄이 출력되고 이력 기록은 늘지
  않는다. 현재는 출력되지 않는다 — `server/worker/verification-queue.integration.test.js`.
- C1. PR 정리, 멈춘 병합 PR의 완료 처리, 직접 반영이 닫을 때 각각 정해진 사유를 쓴다.
  현재는 상태만 쓴다 — `server/worker/pr-actions.test.js`,
  `server/worker/quickfix-landing.test.js`.
- C2. 반영 커밋을 모르거나 상위 이슈가 있거나 그 관계를 읽지 못하면 상태만 바꿔 닫는다.
  되읽기 실패의 처리는 경로별로 그대로다(보존 검사): 일반 PR 정리와 직접 반영은 `resolved`로
  되돌리고, 공유 설계 이슈는 되돌리지 않으며, 사람의 완료 처리는 실패를 바로 돌려주고 대기
  행 정산이 거절됐을 때만 되돌린다 — 같은 파일.
- C3. 닫기 명령이 열린 선행 때문에 거절되지 않는 형태로 한 번만 나간다. 현재는 이 경로가
  없다 — `server/worker/bd-metadata.test.js`.
- C4. 정상 종료를 요구하는 대기에서 교체된 선행이 위 두 형식의 사유로 닫혔으면 복귀한다.
  사유는 손으로 넣지 않고 C1의 닫기 경로가 쓴 값을 쓴다. 현재는 그 경로가 사유를 남기지
  않아 거절된다. 빈 사유의 거절과, 직접 반영 선행에 대한 `merge_sha` 조건의 거절은 보존
  검사다 — `server/worker/scheduler.test.js`.
- 최종 후보에서 `npm run tsc`, `npm run lint`, 변경 파일 prettier,
  `npm test -- --reporter=dot`을 통과한다.

## 착지 뒤 확인

1. 저장소의 `[deploy]` 스크립트가 공유 서버를 재시작하고 Worker가 서버가 보고하는
   커밋을 확인한다.

입력 선언은 기준 커밋에서 읽으므로 기준 실패 판정은 이 PR 자신의 검사가 아니라 반영 다음
검사부터 적용된다. 종료 사유는 재시작한 서버가 이 이슈를 닫을 때 처음 실제로 기록된다. 두
효과는 이 PR 뒤에 나타나므로 수용 기준은 위 시험이다. 중단되면 서버가 보고하는 커밋부터
다시 대조한다.

## 결정 (ADR 후보)

- 전제: ADR dotfiles/dotfiles-ai86w — 실제 결과로 판정하고, 무관함이 확인된 기준 실패는
  경고로 남긴다.
- 전제: ADR dotfiles/dotfiles-ckfad — 지침과 스킬 문서 검사는 모두 경고다. 이 저장소의 일반
  문서까지 같은 등급을 쓴다.
- 전제: ADR dotfiles/dotfiles-dsqgl — 성공 판정은 각 저장소가 맡는다. 입력 선언과 기준
  판정을 이 저장소의 진입점에 둔다.
- 전제: ADR UI-lbg7 — 선행 대기의 복귀 규칙을 그대로 두고 그 규칙이 읽는 사유를 채운다.
- 일반 문서 대조도 경고로 내린다. 이유를 검증 스크립트의 단계 표 옆에 적으므로 네 번째
  조건(다른 자리에 이유를 둘 수 없음)에 해당하지 않는다 → ADR 아님
- 기준 실패 판정의 입력 범위와 기준 복제본. 판정 코드와 선언 파일에 이유를 적을 수 있는
  구현 선택이다 → ADR 아님
- Worker 종료 사유의 형식. 문구와 표시 형식은 기본 제외다 → ADR 아님
