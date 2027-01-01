# Agents

## 설계 결정 기록 (ADR)

- 정본: `docs/adr/README.md` "현재 유효한 결정". 충돌 시 supersede ADR
  필요(`adr` 스킬; 인덱스는 생성물이라 직접 편집 금지).

## Beads (bd)

- 사용법·타입·우선순위·의존성 어휘는 `bd-usage`/`bd-runtime` 스킬이 정본이다.
  `CHANGES.md`는 갱신하지 않는다.
- 이 저장소가 읽고 표시하는 workflow 계약 표면(라벨·metadata 키·`status` 어휘)의
  정본은 dotfiles `docs/contracts/workflow-state.yaml`이다. beads-ui는
  소비자이며 정의자가 아니다(ADR UI-qjiq). 계약 키가 없으면 표시를 생략하고 계약
  쪽 정정을 별도로 제기한다. 비교 탭의 과거 리뷰어 이름에 한해 검증된 읽기 전용
  증거와 출처를 표시할 수 있다.

## Coding Standards

- ESM. `PascalCase`: 클래스·인터페이스. `camelCase`: 함수·메서드·콜러블 변수.
  `lower_snake_case`: 그 외 변수·매개변수. `UPPER_SNAKE_CASE`: 상수.
  `kebab-case`: 파일·디렉터리.
- 런타임 코드는 JSDoc 타입 주석 `.js`; 타입 전용 정의만 `.ts`(런타임 코드·부작용
  금지). 필요하면 파일 상단에 `@import` JSDoc 블록.
- 모든 함수·메서드에 `@param`; `@returns`는 반환 타입이 자명하지 않을 때만. 빈
  컬렉션으로 초기화되거나 타입이 바뀔 수 있는 지역 변수는 `@type` 명시.
- 모든 제어문에 중괄호. `?.`/`??`는 값이 의도적으로 nullable할 때만.

## 워커·모니터 카드 배치 문법

`candidateCard`·`miniRow`·`runningTile`을 건드리기 전에 정본을 읽는다:
`docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md`(§2 줄
순서, §5.1 슬롯 표), `2026-08-28-chip-grammar-unify-design.md`(칩 클릭 의미),
`2026-09-02-worker-operation-surface-unify-design.md`(§3.2 `.op-btn`). 슬롯이
없는 새 라벨·칩·버튼은 스펙을 먼저 갱신해 슬롯을 정한 뒤 단다(ADR UI-45ce-2의
승계 조항). 재료가 없는 줄은 그리지 않는다(fail-quiet).
`[이어하기]`·`[세션에서 해결]`·`⋯ 다른 작업`의 유무와 이름은 `tileResolveFields`
하나가 정한다 — 렌더러는 다시 판정하지 않는다.

- 공급자 보류의 해제는 프로브가 판정하고 `↻ 지금 프로브`는 그 판정을 앞당기는
  조작이다 — 카드 위의 조작은 target을 지우지 않는다
  (`2026-09-09-provider-outage-hold-release-design.md`).
- 모니터는 여러 저장소를 한 번에 보는 Worker 탭이다. 같은 Bead의 카드는 두
  탭에서 같은 칩·배지·줄·버튼을 갖고, 카드 재료는 `buildLanes`나
  `app/views/worker/` 공유 함수 한 곳에서 만든다 — 탭 파일이 카드 입력을 손으로
  다시 조립하지 않는다. Worker에 탭 도구를 더하면 모니터에도 달거나
  `docs/superpowers/specs/2026-10-02-monitor-worker-parity-design.md` §9 의도된
  차이 표에 행을 더한다. 카드 동일성 테스트가 표 밖의 차이를 잡는다.
- 조작·칩의 모양(크기 토큰·공용 부품 `.op-btn`·`.ui-*`·원시 값 금지·폭 넘침
  탐침)은 `docs/design-system.md`가 정본이다 — 새 조작은 부품으로만 그린다.
- 새 칩과 설정 이슈는
  [새 기능의 위치와 복귀](docs/design-system.md#새-기능의-위치와-복귀)를 따른다.

## Unit Testing Standards

- 한 테스트는 한 동작만; 이름은 능동 동사("should…" 금지); setup → execution →
  assertion을 빈 줄로 구분.
- 테스트를 통과시키려고 구현을 고치지 않는다.

## Pre-Handoff Validation

- 새 워크트리 첫 검증 전 `node --version`이 `package.json#engines`를 만족하는지
  확인한다. Worker 워크트리는 Worker의 설치 결과 줄(`node_modules=ok`)이 의존성
  증거이고, 직접 만든 워크트리는 `npm run ci:verified`로 `npm ci`한다(다른
  체크아웃의 `node_modules` 차용·심링크 금지 — 소스맵이 경로 독립적이어야 한다).
- `npm run tsc`, `npm run lint`, `npx prettier --write <변경 파일>`,
  `npm test -- --reporter=dot`을 지킨다. 개발 중에는 관련 검사로 재현하고 제출할
  후보에서 전체 검사를 한다. 자리 대기에는 기본 기한이 없고 명시한 전체 기한,
  상위 작업 기한과 취소만 적용한다. 관리되는 인계 전 전체 검사만 실제 시작 또는
  각 시험·파일이 처음 끝난 때부터 300초 동안 새 완료가 없으면 중단한다. 배정
  대기는 여기에 넣지 않는다. 중단 뒤에는 workflow의
  `references/execution-dispatch.md`를 따른다. 대기가 셸 도구의 전경 한도를 넘길
  수 있으면 직접 세션은 백그라운드로 실행해 완료 알림을 받고, 무인 세션은
  workflow의 `unattended-waits.md`를 따른다. 종료 근거와 남은 실행 승인을
  확인한다. `| tail`로 진행을 가리지 않는다.
- 직접·야간·Worker의 설치·타입 검사·빌드·Vitest는 위 npm 스크립트와
  `npm run build`, `npm run test:watch`로 실행한다. 단일 파일과 `--maxWorkers`도
  `npm test --` 뒤에 넘긴다. 기기 공통 실행기가 없으면 사유를 남기고 같은 명령을
  한 번만 실행한다. 배정 대기·결과 미확인은 성공이나 재실행 허가로 세지 않는다.
- 번들은 tracked가 아니다(`.gitignore`); 로컬 정적 모드 확인이 필요하면
  `npm run build`.

## Worker pitfalls

- 최종 검사 전에 `node scripts/run-verification.js capabilities --json`과
  `$HOME/bin/verification-resources capabilities --json`을 대조한다. 양쪽의 v1
  지원이 확인되면 workflow의 `execution-dispatch.md` 중 Shared verification
  queue를 따른다. 구판 확인 시 기존 명령을 유지한다. 조회 오류나 응답 유실은
  원래 요청으로 확인하고 우회 실행하지 않는다.
- 각 단계마다 공통 계약의 비공개 `route=check` 접수 JSON(0600)을 세션 저장소에
  남겨 `VERIFICATION_QUEUE_FILE="$file" npm test -- --reporter=dot`처럼 해당
  명령에만 넘긴다. 인계 전 전체 Vitest는 `stage=pre-handoff`, `scope=full`이다.
  자동 검사만 `obligation=automatic`을 쓴다. 독립 확인·수동·강제·야간·재현은
  별도 요청으로 실행한다. 결과 확인은 npm 진입점이 맡는다. 기한과 실행 횟수는
  후보가 바뀌어도 유지한다.
- Worker는 편집과 다른 명령을 모두 끝낸 뒤 마지막 전체 검사를 전경에서 기다린다.
  이때만 `handoff=true`로 하고 `attempt_id`와 `owner`는 `BDUI_ATTEMPT_ID`,
  `bead_id`는 `WORKFLOW_BEAD_ID`를 사용한다. quick_fix는 먼저
  `land-quick-fix.py`의 `--prepare-turn`으로 차례를 얻어 반환된 `turn`과 같은
  후보·원격·기준을 검사한다. 반영만 남은 복귀에서는 편집하지 않고 원래 세션이
  같은 차례로 한 번 반영하고 원격을 확인한다. 수정이 필요하면 차례를 양보하고
  구현 자리를 다시 받는다.

- zsh: 글롭은 따옴표 — `grep -rn 'x' --include='*.js' server`;
  `app/main.bundle.js`는 grep에서 제외.
- 파이프 뒤 exit code는 마지막 명령의 것이다 — `set -o pipefail` 또는
  `cmd >log 2>&1; echo rc=$?`.
- 한글 JSDoc 설명은 `jsdoc/match-description`에 걸린다 — ASCII
  토큰(식별자·`false` 등) 하나를 넣는다.
- 큰 파일은 `Read`를 offset/limit 400~800줄로 나눠 읽고, 편집은 `Edit`로
  한다(heredoc 치환 편집 금지).
- vitest 출력은 ANSI 색을 포함한다 — 개수를 셀 때 `--reporter=dot`과 `grep -a`.
- base 동기화(`git merge origin/main`)에서 번들의 modify/delete 충돌이 나면
  `git rm -q -- app/main.bundle.js app/main.bundle.js.map`으로 삭제를 채택하고
  병합 커밋을 만든다.

## Post-Merge Runtime Validation

- 머지는 완료가 아니다: 이 저장소는 공유 서비스 배포까지 마쳐야 완료다. 배포
  선언은 머지된 커밋의 `repo-ops/config.toml` `[deploy]`(ADR UI-45ce-2의 승계
  조항)이고, Worker가 추적하는 Bead PR 머지는 관측 후 Worker가 배포·정리한다.
  실패 사다리·자동 처리 범위의 정본은 dotfiles이며 이 저장소는 핀 사본
  `generated/contracts/repo-operation-policy.json`만 읽는다.
- Worker가 추적하지 않는 quick_fix ref push나 세션 직접 머지는 배포 실행과 증거
  확인까지 그 세션이 소유한다: 정본 런타임은 `.worktrees/.repo-ops-deploy`, 외부
  executor는 `.worktrees/.repo-ops-deploy.lock`의 `fcntl.flock` 계약을 쓴다.
- 공유 서버는 `bdui-shared restart` 뒤 프로세스 경로·포트·HTTP 응답을 확인한다.
  `bdui`(로컬 개발은 `npm link`)는 다른 포트의 ad-hoc 개발 서버 전용이다. 최신
  소스를 즉시 반영하려면 `BDUI_FRONTEND_MODE=live`(아니면 정적 번들이 서빙되므로
  `npm run build` 선행).

## GitHub Actions

- `.github/workflows/`는 비어 있고 재추가하면 테스트가 실패한다. 머지 자격은
  checks를 보지 않는다(ADR UI-lwxx) — `gh pr checks`를 호출하지 않는다.
- 머지 전 검증은 Pre-Handoff Validation이 맡고,
  `[verify]`(`repo-ops/script/verify`)는 머지 직전 candidate에서 도는 별개
  안전망이다.

## Pull Request Target

- PR은 fork `origin`(`nakkulla/beads-ui`)이 기본 대상이다. `upstream`은 사용자가
  명시적으로 요청할 때만.
