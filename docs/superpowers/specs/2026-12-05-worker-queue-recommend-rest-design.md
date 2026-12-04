---
scope:
  - server/routes/worker-queue.js
  - server/app.js
  - server/ws/worker-handlers.js
  - server/ws/monitor-handlers.js
  - server/worker/runnable-cache.js
  - server/worker/placement-recommend.js
  - package.json
---

# Worker 대기열 추천 배치를 탭 없이 REST로 읽는다 (UI-fjfeu)

## 1. 목표

dotfiles `worker-place` 명령(dotfiles-kjn0n)이 Worker 탭 없이도 대상 Bead의 「추천 배치」를 REST로 받는다. 주소는 대기열을 바꾸지 않고,
브라우저 [적용]이 보낼 요청 본문을 그대로 돌려준다. 명령은 그 본문으로 기존 `/place`·`/place-bundle`을 부른다.
소비자 요구는 dotfiles `docs/superpowers/specs/2026-12-05-hermes-direct-worker-placement-design.md` §3.3·§3.7이다.

비목표:
- 브라우저 [추천 배치]·[적용] 화면과 판정 규칙 변경
- 대기열 쓰기(배치는 기존 주소가 한다), 직렬 레인 증설
- dotfiles 명령 자체 — dotfiles-kjn0n

## 2. 검증된 전제

- 추천 계산 `computePlacement`는 순수 함수이고 지금은 브라우저만 부른다 — `app/utils/placement/compute.js:4`, `app/utils/placement/compute.js:535`
- 브라우저 [적용]의 요청 본문은 `placePayload`·`bundlePayload`가 만들고, REST `/place`·`/place-bundle` 본문과 같은 키다 — `app/utils/placement/apply.js:86`, `app/utils/placement/apply.js:106`, `server/routes/worker-queue.js:221`, `server/routes/worker-queue.js:291`
- 계획이 설정보다 많은 직렬 레인을 요구하면 브라우저는 따로 레인 수를 늘린 뒤 보낸다 — `app/utils/placement/apply.js:183`
- 웹소켓 스냅샷은 `decorateQueue`가 만들고 모니터도 같은 함수를 쓴다. 추천 재료는 여기에만 실린다 — `server/ws/worker-handlers.js:3775`, `server/ws/worker-handlers.js:4109`; REST `GET /api/worker/queue`에는 없다 — `server/routes/worker-queue.js:187`
- jev 판정 예약(`observe`)은 그 작업 공간의 Worker 탭 구독자나 모니터 관측이 있을 때만 켜진다 — `server/ws/worker-handlers.js:2074`
- 후보 목록 채우기는 스캔 구독자 수가 0이면 돌지 않고, 그 수는 모니터 구독자 + Worker 대기열 구독자다 — `server/worker/runnable-cache.js:1060`, `server/ws/monitor-handlers.js:1257`
- 후보 캐시의 구독자 수 함수와 채움 완료 콜백은 WS 구독 때 부르는 `ensureRefreshWired()`만 배선한다. 배선 전 구독자 수 기본값은 늘 1이다 — `server/ws/monitor-handlers.js:1362`, `server/worker/runnable-cache.js:727`
- 후보 캐시 기록은 비공개이고, `runnablePeek`은 미채움과 빈 목록을 모두 `[]`로 돌려준다. 만료·무효화는 기록을 지우지 않고 `at: -Infinity`로만 표시한다 — `server/worker/runnable-cache.js:740`, `server/worker/runnable-cache.js:1237`, `server/worker/runnable-cache.js:1275`
- 구독자가 0이 되면 주기 드라이버를 멈추고 관측을 놓는 정리 함수가 있다 — `server/ws/monitor-handlers.js:1550`, `server/worker/runnable-cache.js:1162`
- 서버가 쓰는 `app/` 모듈은 `package.json` `files`에 있어야 패키지에 실린다. 지금은 `app/utils/placement/lane-order.js`·`app/utils/active-attempts.js`만 있다 — `package.json:65`
- 브라우저 [적용]은 보낼 묶음의 레인이 설정 레인 수 밖일 때만 레인 수를 늘린다 — `app/utils/placement/apply.js:264`
- 계획의 경고는 후보마다 `PlannedPlacement.warnings`에 `code`로 들어 있고, `uncovered`는 그중 하나다 — `app/utils/placement/compute.js:1405`, `app/utils/placement/compute.js:1449`
- 구독되지 않은 작업 공간의 스냅샷은 `peek`이 `null`이고, `requestWorkspaceSnapshot`이 비동기로 만든다 — `server/workspace-snapshot-runtime.js:14`, `server/workspace-snapshot-runtime.js:32`
- 배치 후보 판정은 route·`awaiting_user`·본문/발행 스펙만 보고 `worker_ineligible`로 빼지 않는다 — `server/placement/service.js:52`
- 추천 상태는 `ready`·`pending`·`unavailable`·`fixed_only`·`no_counterpart` 다섯이다 — `server/placement/wire.js:79`
- ADR UI-u6ud: 후보 투영은 비동기 준비 컨텍스트만 읽고 동기 자식 프로세스를 띄우지 않는다 — `docs/adr/UI-u6ud-data-layer-snapshot-projection.md`
- ADR UI-d5brx(배치 추천 조항 승계): 자리 계산은 화면의 순수 함수가 하고, observe는 Worker 탭 구독자나 모니터 가시 구독자가 있을 때만 하며, 레인에는 사람의 `[적용]`·`[전체 적용]`만 쓴다 — `docs/adr/UI-d5brx-attempt-failure-auto-resume.md:1273`, `docs/adr/UI-d5brx-attempt-failure-auto-resume.md:1278`, `docs/adr/UI-d5brx-attempt-failure-auto-resume.md:1279`

## 3. 설계

### 3.1 주소

`POST /api/worker/queue/recommend`, 본문 `{root_dir, bead_ids:[…]}`(1개 이상, 중복 제거). 잘못된 본문은 400 `bad_request`.
응답은 항상 200 `{ok:true, revision, state, reason?, request?, warnings?}`.

- `revision`: 계산에 쓴 대기열 스냅샷의 revision.
- `state`: 아래 §3.3.
- `request`: `state`가 `ready`·`fixed_only`·`no_counterpart`일 때만 있다. `{endpoint:'/place'|'/place-bundle', body:{…}}`이고 body는
  `placePayload`·`bundlePayload`가 만드는 것과 같다(`root_dir`·`expected_revision=revision` 포함). 대상들이 든 첫 묶음 하나만 싣는다.
- `warnings`: `request`에 실린 첫 묶음 후보들의 `PlannedPlacement.warnings` 중 `code === 'uncovered'` 항목만, 같은 상대는 한 번만.

결정: 계산 결과 대신 바로 보낼 요청 본문을 돌려준다 (대안: 계획 전체 `bundles`를 돌려주고 소비자가 변환; 이유: 변환 규칙이
`apply.js` 한 곳에만 있게 하고, dotfiles가 beads-ui 내부 형식을 복제하지 않게 한다 — ADR UI-jlov의 계약 복제 최소화와 같은 방향).

### 3.2 일시 수요

요청 하나가 그 작업 공간에 120초짜리 「추천 수요」를 만들고, 같은 작업 공간의 다음 요청이 시간을 다시 120초로 늘린다.

- 수요가 살아 있는 동안 `runnableScanSubscriberCount`에 1을 더하고, `placementFor`의 `observe`도 참이다.
- 수요를 등록할 때 후보 캐시 배선(구독자 수 함수·채움 완료 콜백)이 되어 있음을 보장한다. `ensureRefreshWired()`에서 배선만 하는 부분을 떼어
  수요 등록도 부르게 하고, 주기 드라이버는 켜지 않는다. 그래서 서버 재시작 뒤 탭이 한 번도 열리지 않아도 채움이 끝나면
  `refanoutWorkerSnapshot` 경로로 투영(`observe`)이 다시 돈다.
- 새 수요가 생길 때와 후보 캐시 기록이 만료됐을 때만 `requestWorkspaceSnapshot(root_dir, 'recommend')`와 후보 캐시 `refresh(workspace)`를
  부른다. 같은 수요 안의 다음 요청(소비자의 5초 재질의)은 다시 스캔하지 않는다. 둘 다 비동기라 응답을 기다리지 않는다.
- 수요가 만료되면 `stopDriverIfIdle()`과 후보 캐시 `releaseObservationsIfIdle()`을 불러 탭이 닫힌 때와 같은 정리를 한다.
- 결정: 수요는 Worker 탭을 연 것과 같은 범위(그 작업 공간의 모든 배치 후보 쌍)를 판정한다 (대안: 대상 쌍만 판정; 이유: 판정 캐시·진행률이
  작업 공간 단위라 범위를 좁히면 탭과 다른 상태가 생긴다. 비용은 탭을 120초 연 것과 같다).

### 3.3 상태

1. 대기열 스냅샷을 `decorateQueue`로 꾸민다. 추천 서비스가 없으면 `unavailable`(`placement_service_missing`).
2. 대상이 이미 대기·실행·PR 대기 중이면 `already_placed`.
3. 대상이 `placement_status`에 없으면: 후보 캐시에 채움 시각·진행 여부를 읽는 공개 조회(예: `fillState(workspace)` → `{filled_at, in_flight}`)를
   더하고, 채움이 진행 중이거나 마지막 채움이 이번 수요가 시작된 시각보다 이르면 `pending`(`candidates_loading`), 이번 수요 시작 뒤 끝난
   채움에도 없으면 `not_candidate`다.
4. 대상들의 상태를 합친다: 하나라도 `unavailable`이면 `unavailable`(그 `reason`), 아니면 하나라도 `pending`이면 `pending`(그 `reason`),
   아니면 모두 `no_counterpart`일 때 `no_counterpart`, 모두 `fixed_only`/`no_counterpart`일 때 `fixed_only`, 그 밖은 `ready`.
5. `ready`·`fixed_only`·`no_counterpart`이면 `computePlacement({queue, relations, display_order, priority, chosen: bead_ids,
   candidates: placement_status의 키})`를 돌린다. `display_order`는 후보 ID 오름차순이다(서버에는 브라우저 표시 순서가 없다; 기본 순서는
   우선순위가 먼저다). 돌려줄 첫 묶음의 레인 번호가 설정된 직렬 레인 수보다 크면(`apply.js`와 같은 판정) `unavailable`(`lane_growth_needed`)이고
   `request`가 없다.
6. 여러 대상 중 일부만 이미 놓였으면 놓인 대상은 빼고 나머지로 계산한다. 모두 놓였을 때만 `already_placed`다(dotfiles 소비자는 대상 하나씩 보낸다).

### 3.4 코드 자리

- 계산은 새 모듈(예: `server/worker/placement-recommend.js`)에 두고, `decorateQueue`·`computePlacement`·`placePayload`·`bundlePayload`·
  `isLonePlace`를 가져다 쓴다. 판정 규칙을 새로 쓰지 않고 `apply.js`·`compute.js`는 고치지 않는다.
- 서버가 새로 import하는 `app/utils/placement/compute.js`·`apply.js`·`occupancy.js`(와 그들이 import하는 `app/` 파일)를 `package.json` `files`에 더한다.
- 수요 기록과 만료는 같은 모듈이 갖고, `worker-handlers.js`의 `observe` 조건과 `monitor-handlers.js`의 스캔 구독자 수가 읽는다.
- 라우트는 `server/routes/worker-queue.js`에 핸들러, `server/app.js`에 등록.

## 4. 오류 처리

- 계산 중 예외는 `unavailable`(`recommend_failed`)로 답하고 로그를 남긴다. 500을 쓰지 않는다 — 소비자는 이것을 추천 없음으로 본다.
- 수요 만료는 판정 중인 jev 호출을 끊지 않는다. 다음 투영에서 관측만 꺼진다.

## 5. 검증

새 테스트(vitest). 모두 주소가 없어 구현 전에는 실패한다.

- `server/routes/worker-queue.test.js`: 400(본문 오류), 단독 후보 `ready` → `/place` 본문이 `placePayload`와 같음, 상대 이동 → `/place-bundle` 본문이
  `bundlePayload`와 같음, `pending`·`unavailable`·`not_candidate`·`already_placed`에는 `request` 없음, `lane_growth_needed`.
- `server/worker/placement-recommend.test.js`: 상태 합치기 표, 채움 진행 중·수요 시작 전 채움 → `candidates_loading`, 수요 시작 뒤 채움에도 없음 →
  `not_candidate`, 수요 120초 연장과 만료, 수요 중 `observe` 참·스캔 구독자 수 +1, 만료 뒤 원래대로와 정리 함수 호출, WS 구독 없이 수요만으로
  배선이 되어 채움 완료가 투영을 다시 부름, 같은 수요의 두 번째 요청은 `refresh`를 부르지 않음, 일부 대상만 놓였을 때의 계산,
  `warnings`가 첫 묶음의 `uncovered`만 담음, 첫 묶음 레인 기준 `lane_growth_needed`.
- `server/worker/runnable-cache.test.js`: 새 공개 조회가 미채움·진행 중·채움 완료·만료를 구분한다.
- 패키지: `npm pack --dry-run` 목록에 서버가 import하는 `app/utils/placement/` 파일이 모두 있다.
- 보존 확인: 기존 `worker-queue.test.js`, `app/utils/placement/*.test.js` 그대로 통과.
- 저장소 검사: `npm test`, `npm run lint`, `npm run prettier:check`.

## 6. 착지 뒤 확인

1. beads-ui 서비스 재시작(Worker 배포 또는 사람) — `projectmgr status beads-ui`가 `running`.
2. `curl -s -X POST <beads-ui>/api/worker/queue/recommend -H 'Content-Type: application/json' -d '{"root_dir":"<dotfiles 절대 경로>","bead_ids":["<열린 Bead>"]}'`이
   200과 `state`를 돌려준다. 탭을 닫은 상태에서 `pending`이 120초 안에 다른 상태로 바뀐다.

중단 뒤에는 서비스 상태와 위 `curl`부터 다시 확인한다.

## 7. 경계·후속

- 관찰: dotfiles-kjn0n이 이 Bead를 `blocks`로 기다린다 — 이 주소가 착지·재시작된 뒤 dotfiles 명령을 구현한다.

## 8. 결정 (ADR 후보)

- 전제: ADR UI-u6ud — 요청은 비동기 준비 컨텍스트만 읽고, 없으면 `pending`으로 답하며 동기로 `bd`를 띄우지 않는다
- 전제: ADR UI-jlov — dotfiles 계약을 런타임에 읽지 않는다. 이 주소는 beads-ui 자기 계산만 내보낸다
- 배치 추천 자리 계산을 서버에서도 돌려 REST 읽기 주소로 내보내고, 그 요청이 탭 없이 일시 수요를 만들어 후보 스캔과 jev observe를 켜며, 그 추천 자리를 dotfiles `worker-place`도 레인에 쓴다(사용자가 Telegram으로 직접 지시한 배치에 한함) — 되돌리기 어려움(두 저장소의 `worker-place`·이 주소·수요 배선이 함께 움직임), 맥락 없이는 놀라움(읽기 주소가 백그라운드 스캔·jev 호출을 켜고, 사람 `[적용]` 밖에서 레인이 쓰임), 실제 맞교환(dotfiles가 compute.js를 직접 부르는 안과 `/place` 자동 자리 모드를 버림), 이유를 둘 다른 곳 없음(여러 모듈·저장소에 걸친 경계). 수요 수명 120초 같은 수치는 운영 세부라 코드에 둔다. `summary`: "배치 추천 자리 계산은 화면과 서버 REST 읽기 주소가 같은 순수 함수로 하고, 그 주소의 요청은 탭 없이 일시 수요로 후보 스캔·jev observe를 켜며, 추천 자리를 레인에 쓰는 것은 사람의 [적용]과 사용자가 Telegram으로 직접 지시한 dotfiles worker-place 배치뿐이다 — 나머지 조항은 UI-d5brx 그대로" → ADR, supersede UI-d5brx
