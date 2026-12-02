---
scope:
  - server/ws/exec-preset-handlers.js
  - server/ws/exec-preset-apply.test.js
  - server/exec-preset-store.js
  - server/worker/exec-preset-coordinator.js
---

# 프리셋 직접 저장에서 저장소 적용 기록 보존 (UI-lf254)

## 1. 목적

설정 창 `프리셋 관리`에서 프리셋 값을 직접 고쳐 저장할 때(UI-c6hsz), 그 프리셋을 이미 적용한 저장소의
적용 기록(`applied_exec_preset`·`applied_quick_fix_preset`)과 저장소 대기열 revision을 건드리지 않는 서버 쓰기
경로를 둔다. 기존 저장 경로(실행 탭·일괄 설정의 `현재 설정으로 덮어쓰기`, 프리셋 관리의 이름 바꾸기)는 지금처럼
기록을 해제한다.

UI-c6hsz의 승인된 결정 — "저장은 프리셋 레코드만 바꾸고 이미 그 프리셋을 적용한 저장소·이슈 값은 그대로
두며" — 을 서버가 지킬 수 있게 하는 선행이다. UI-c6hsz attempt `UI-c6hsz-1796206000643-1`은 기존
`impl-preset-update`가 적용 기록을 지우고 큐 revision을 올리는 것을 확인하고 이 선행을 만들었다.

## 2. 검증된 전제

기준 커밋 `c286bbbc92ea28eee8957eb1c9913761ce503ff9`.

- `impl-preset-update`는 이름이나 값이 실제로 바뀌면, 등록된 모든 워크스페이스와 연결된 워크스페이스에서 그 프리셋 계열의 큐 기록 id가 같은 곳마다 `clearAppliedExecPreset`으로 기록을 지우고 큐를 fanout한다 — server/ws/exec-preset-handlers.js:213, server/ws/exec-preset-handlers.js:228, server/ws/exec-preset-handlers.js:248
- `clearAppliedExecPreset`은 CAS 큐 변이라 큐 revision을 올린다 — server/worker/queue-store.js:13586
- 기록 해제는 비교 탭 재설계가 정한 의도된 동작이다(전역 실행 설정이 프리셋 없이 바뀌는 경로에서 식별을 지움) — docs/superpowers/specs/2026-09-15-compare-tab-redesign-design.md:337, docs/superpowers/specs/2026-09-15-compare-tab-redesign-design.md:340
- 기존 테스트가 해제 동작을 고정한다: 미적용 프리셋 갱신은 해제를 부르지 않음, 고친 계열 기록만 해제, 이름·값 변경에만 해제 — server/ws/exec-preset-apply.test.js:329, server/ws/exec-preset-apply.test.js:477, server/ws/exec-preset-apply.test.js:517
- 프리셋 저장소 `update`는 `expected_revision`·`id`·`name`·`settings`만 읽고 그 밖의 입력 필드는 무시한다. 판정 순서는 보이지 않는 id면 `invalid`(코디네이터), 정수가 아닌 revision이면 `invalid`, 낡은 revision이면 `conflict`, 그다음 이름·값 검증 실패면 `invalid`다 — server/worker/exec-preset-coordinator.js:848, server/exec-preset-store.js:370, server/exec-preset-store.js:445
- 프리셋 관리 절의 `send`는 저장 시점 스냅샷의 revision을 `expected_revision` 기본값으로 붙이고(payload가 덮어쓸 수 있음), 응답을 `applied`·`conflict`·그 밖(무효 문구)으로 나눠 보인다 — app/views/settings-dialog/preset-manage-section.js:139, app/views/settings-dialog/preset-manage-section.js:150, app/views/settings-dialog/preset-manage-section.js:168, app/views/settings-dialog/preset-manage-section.js:170
- 이 요청의 화면 호출자는 셋이다: 실행 탭 저장, 일괄 설정 저장, 프리셋 관리 이름 바꾸기 — app/views/settings-dialog/execution-pane.js:1198, app/views/settings-dialog/bulk-pane.js:1019, app/views/settings-dialog/preset-manage-section.js:218
- 전역 적용(`apply-impl-preset-global`)의 kv 쓰기 전 기록 해제는 이 요청과 별개 경로다 — server/ws/exec-preset-handlers.js:732
- dispatch는 이슈 자신의 프리셋이 없으면 워크스페이스 계열 기록을 attempt의 `exec_preset`으로 찍는다 — server/worker/exec-preset-coordinator.js:389
- 비교 탭의 묶음은 실행·설정 축(오케스트레이터·구현 리프·리뷰어·설정)으로 정해지고, 행의 프리셋 이름은 묶음 안의 별칭 집계에 쓰인다 — server/worker/compare-projection.js:1169, server/worker/compare-projection.js:1108
- 비교 행의 설정 값은 attempt `exec_profile` → Bead 핀 → 행 프리셋의 현재 설정 순으로 처음 있는 층에서 읽고, 행 프리셋 이름은 기록 id로 현재 목록에서 찾는다 — server/worker/compare-projection.js:1363, server/worker/compare-projection.js:1527
- dispatch의 `deviated_keys`(비교 탭 `핀 조정` 기준)는 이슈 핀을 기록된 프리셋의 현재 설정과 비교한다 — server/worker/exec-preset-coordinator.js:289, server/worker/compare-projection.js:999
- 배포 스크립트는 같은 대상 커밋에서 `npm run build`로 화면 번들을 만든 뒤 공유 서버를 재시작한다 — repo-ops/script/deploy:164
- 화면은 워크스페이스 기록을 id로만 읽는다: 실행 탭 `이미 적용됨` 판정, 일괄 설정 `적용된 프리셋` 이름 — app/views/settings-dialog/execution-pane.js:1148, app/views/settings-dialog/execution-pane.js:1822, app/views/settings-dialog/bulk-pane.js:1104
- 이슈 단위 기록(Bead metadata `applied_exec_preset`)은 프리셋 갱신 때 지금도 지워지지 않는다(`handleMutation`은 bd를 부르지 않음) — server/ws/exec-preset-handlers.js:213

## 3. 결정

- 결정: 기록 보존은 기존 `impl-preset-update`의 선택 인자 `keep_applied_records: true`로 요청한다. 새 요청 종류는 두지 않는다 — 사용자 선택(2026-12-02). UI-c6hsz의 승인된 검증("저장이 `impl-preset-update`에 같은 이름과 바뀐 settings를 보냄")이 그대로 성립한다.
- 결정: 보존을 고르면 저장소 적용 기록은 그대로 남고, 적용 뒤 프리셋 값이 바뀌었다는 새 표시는 더하지 않는다 — 사용자 선택(2026-12-02). 대가는 셋이다. 그 저장소의 이후 attempt에는 같은 프리셋 id가 기록되어 비교 탭 별칭 집계에 고친 프리셋 이름으로 잡힌다(설정 값은 `exec_profile`이 있으면 실제 dispatch 값이고, 없으면 핀 → 프리셋의 현재 설정으로 대신한다). 이슈 핀이 선 이슈는 핀이 그대로여도 고친 값과 달라져 `핀 조정`으로 잡힐 수 있다. 일괄 설정 `적용된 프리셋`은 계속 그 이름을 보인다.
- 결정: 보존 저장은 값만 바꾼다. `name`은 저장된 이름과 같아야 하고, 다르면 `invalid`로 거절한다 — UI-lf254 본문의 "프리셋 ID·이름·계열 … 보존하며 프리셋 값만 저장"과 UI-c6hsz의 "같은 이름과 바뀐 settings"를 따른다. 이름 바꾸기는 지금 경로(인자 없음)로 한다.
- 결정: 인자가 없거나 `false`인 호출은 지금 동작 그대로다. 실행 탭·일괄 설정 저장과 프리셋 관리 이름 바꾸기는 이 Bead에서 바꾸지 않는다 — 기존 요청의 동작 유지는 UI-lf254 본문의 요구다.

## 4. 동작

### 4.1 요청

`impl-preset-update` payload: `{ expected_revision, id, name, settings, keep_applied_records? }`.

| `keep_applied_records` | 프리셋 갱신 | 워크스페이스 적용 기록·큐 revision |
| --- | --- | --- |
| 없음 / `false` | 지금 규칙 | 지금 규칙(이름·값이 바뀌면 그 계열 기록이 같은 id인 곳을 해제하고 큐 fanout) |
| `true` | 지금 규칙 + `name`이 저장된 이름과 같아야 함 | 어느 워크스페이스도 읽거나 쓰지 않음. 큐 fanout 없음 |
| 그 밖의 값(문자열·숫자·`null` 등) | 쓰지 않음 | 쓰지 않음 |

거절 응답은 프리셋 저장소와 같은 모양(`applied: false`, `conflict`, `reason`, 현재 스냅샷)이다. 판정 순서:

1. 인자가 있는데 불리언이 아니면 `invalid`(`conflict: false`). 프리셋 목록을 읽기만 하고 아무것도 쓰지 않는다.
2. 그다음은 지금 순서 그대로다: 보이지 않는 id → `invalid`, 정수가 아닌 revision → `invalid`, 낡은 revision →
   `conflict`.
3. revision 검사를 통과한 `keep_applied_records: true` 요청의 `name`이 그 시점 저장된 이름과 다르면 `invalid`.
4. 이름 중복·계열 키 집합·값 목록 검증 실패는 지금처럼 `invalid`.

성공하면 응답 모양과 프리셋 스냅샷 fanout은 지금 그대로다.

### 4.2 보존하는 것

`keep_applied_records: true` 저장은 프리셋 레코드 하나의 값(`settings`)만 바꾼다. 다음은 바뀌지 않는다.

- 프리셋 id·이름·계열(`applies_to`)·`origin`(이름은 §4.1의 3, 나머지는 저장소 `update`가 이미 보존함)
- 모든 워크스페이스의 `applied_exec_preset`·`applied_quick_fix_preset`과 큐 revision
- 워크스페이스 kv 실행 설정과 큐 오케스트레이션 값(이 요청은 원래 쓰지 않음)
- 이슈 핀과 이슈 metadata `applied_exec_preset`·칩 키(이 요청은 원래 bd를 부르지 않음)

### 4.3 버전 어긋남

- 구버전 클라이언트는 인자를 보내지 않으므로 지금 동작을 받는다.
- 구버전 서버는 모르는 인자를 무시하고 기록을 해제한다. 배포는 같은 대상 커밋에서 화면 번들을 만들고 서버를 재시작하므로
  둘은 같은 커밋에서 나간다. 다만 이미 열린 화면이 새로 고치기 전까지 옛 번들로 남는 시간은 단정하지 않는다. 어느 쪽이든
  실행 값은 바뀌지 않으므로 별도 대응은 두지 않는다.

### 4.4 소비자 계약 (UI-c6hsz)

- `프리셋 관리` 값 편집 저장은 `impl-preset-update`에 `keep_applied_records: true`, 그 프리셋의 저장된 `name`, 바꾼
  `settings`를 보낸다.
- 같은 저장은 편집기를 채운 스냅샷의 revision을 편집기를 펼칠 때 보관했다가 `expected_revision`으로 명시해 보낸다. 저장
  시점의 최신 revision을 쓰면 편집 중 다른 변경이 들어와도 낡은 편집본이 그 변경을 덮어쓴다. 그 사이 목록이 바뀌었으면
  서버는 `conflict`로 답하고 화면은 기존 충돌 문구를 보인다.
- 화면 변경은 UI-c6hsz 소관이며 이 Bead는 화면 파일을 바꾸지 않는다.
- 이 Bead가 착지하면 UI-c6hsz의 `blocks` 선행이 풀린다.

## 5. 검증

`server/ws/exec-preset-apply.test.js`에 다음을 더한다(이름은 예시).

1. 일반 계열: 두 워크스페이스에 적용된 프리셋의 값을 `keep_applied_records: true`로 바꾸면 `applied: true`이고,
   두 워크스페이스의 `applied_exec_preset`과 큐 revision이 그대로이며 `clearAppliedExecPreset`이 불리지 않는다.
2. quick fix 계열: 같은 조건에서 `applied_quick_fix_preset`과 큐 revision이 그대로다.
3. `keep_applied_records: true`에 저장된 이름과 다른 `name`을 보내면 `applied: false`·`reason: 'invalid'`로 답하고
   프리셋 이름·값·목록 revision과 큐가 그대로다.
4. `keep_applied_records: false`는 인자가 없을 때와 같이 기록을 해제한다.
5. 문자열 `'true'` 같은 그 밖의 값은 `applied: false`·`reason: 'invalid'`로 답하고 프리셋 목록 revision·프리셋 값·큐가
   그대로다.
6. `keep_applied_records: true`라도 목록 revision이 낡았으면 `conflict: true`로 답하고 아무것도 쓰지 않는다.

기존 테스트(`keeps empty queue revisions when updating an unapplied preset`, `releases only the edited preset profile
record`, `invalidates only an actual applied preset update`)와 전역 적용 테스트가 그대로 통과하는 것이 기존 요청의 회귀
검증이다.

번들: `npm run tsc`, `npm run lint`, `npx prettier --check <변경 파일>`, `npx vitest run --reporter=dot`.
서버 동작만 바꾸므로 화면 스크린샷 확인은 없다. 배포는 저장소 규칙대로 공유 서버 재시작과 HTTP 응답 확인까지다.

## 6. 결정 (ADR 후보)

- 전제: ADR UI-6i6ws — 승계된 UI-rd2m 조항(워크스페이스는 계열별 적용 기록을 두고 `dispatchPreset`은 이슈 프리셋이 없을 때 그 기록을 쓴다)을 바꾸지 않고 따른다.
- 프리셋 관리 직접 저장은 `impl-preset-update`의 `keep_applied_records: true`로 저장소 적용 기록을 보존하고 그 밖의 저장은 해제한다 — 되돌리기 쉬움: 인자 하나를 없애면 원래 동작이고 저장 형식이 바뀌지 않는다 → ADR 아님
- 보존된 기록에 적용 뒤 값 변경 표시를 더하지 않는다 — 기본 제외 목록: 표시 생략은 화면 문구 수준이고 나중에 표시를 더해도 옮길 소비자가 없다 → ADR 아님

## 7. 관찰

- 관찰: 프리셋 관리의 이름 바꾸기도 기록을 해제한다 — 이름은 id로 다시 찾으므로 해제할 이유가 약하지만, 바꿀지는 그 화면을 소유한 UI-c6hsz 또는 별도 요청의 판단이다.
- 관찰: 보존을 고른 뒤 일괄 설정 `적용된 프리셋`은 값이 달라진 저장소에도 그 이름을 보인다 — 사용자가 새 표시를 두지 않기로 했다(2026-12-02).
