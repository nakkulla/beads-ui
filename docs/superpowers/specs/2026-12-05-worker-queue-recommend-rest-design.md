---
scope:
  - server/routes/worker-queue.js
  - server/app.js
  - server/ws/worker-handlers.js
  - server/ws/monitor-handlers.js
  - server/worker/placement-recommend.js
  - app/utils/placement/apply.js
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
- 구독되지 않은 작업 공간의 스냅샷은 `peek`이 `null`이고, `requestWorkspaceSnapshot`이 비동기로 만든다 — `server/workspace-snapshot-runtime.js:14`, `server/workspace-snapshot-runtime.js:32`
- 배치 후보 판정은 route·`awaiting_user`·본문/발행 스펙만 보고 `worker_ineligible`로 빼지 않는다 — `server/placement/service.js:52`
- 추천 상태는 `ready`·`pending`·`unavailable`·`fixed_only`·`no_counterpart` 다섯이다 — `server/placement/wire.js:79`
- ADR UI-u6ud: 후보 투영은 비동기 준비 컨텍스트만 읽고 동기 자식 프로세스를 띄우지 않는다 — `docs/adr/UI-u6ud-data-layer-snapshot-projection.md`

## 3. 설계

### 3.1 주소

`POST /api/worker/queue/recommend`, 본문 `{root_dir, bead_ids:[…]}`(1개 이상, 중복 제거). 잘못된 본문은 400 `bad_request`.
응답은 항상 200 `{ok:true, revision, state, reason?, request?, warnings?}`.

- `revision`: 계산에 쓴 대기열 스냅샷의 revision.
- `state`: 아래 §3.3.
- `request`: `state`가 `ready`·`fixed_only`·`no_counterpart`일 때만 있다. `{endpoint:'/place'|'/place-bundle', body:{…}}`이고 body는
  `placePayload`·`bundlePayload`가 만드는 것과 같다(`root_dir`·`expected_revision=revision` 포함). 대상들이 든 첫 묶음 하나만 싣는다.
- `warnings`: 계획의 `uncovered`(옮기거나 묶지 못한 상대와 이유)를 그대로.

결정: 계산 결과 대신 바로 보낼 요청 본문을 돌려준다 (대안: 계획 전체 `bundles`를 돌려주고 소비자가 변환; 이유: 변환 규칙이
`apply.js` 한 곳에만 있게 하고, dotfiles가 beads-ui 내부 형식을 복제하지 않게 한다 — ADR UI-jlov의 계약 복제 최소화와 같은 방향).

### 3.2 일시 수요

요청 하나가 그 작업 공간에 120초짜리 「추천 수요」를 만들고, 같은 작업 공간의 다음 요청이 시간을 다시 120초로 늘린다.

- 수요가 살아 있는 동안 `runnableScanSubscriberCount`에 1을 더하고, `placementFor`의 `observe`도 참이다.
- 요청은 `requestWorkspaceSnapshot(root_dir, 'recommend')`와 후보 캐시 `refresh(workspace)`를 부른다. 둘 다 비동기라 응답을 기다리지 않는다.
- 결정: 수요는 Worker 탭을 연 것과 같은 범위(그 작업 공간의 모든 배치 후보 쌍)를 판정한다 (대안: 대상 쌍만 판정; 이유: 판정 캐시·진행률이
  작업 공간 단위라 범위를 좁히면 탭과 다른 상태가 생긴다. 비용은 탭을 120초 연 것과 같다).

### 3.3 상태

1. 대기열 스냅샷을 `decorateQueue`로 꾸민다. 추천 서비스가 없으면 `unavailable`(`placement_service_missing`).
2. 대상이 이미 대기·실행·PR 대기 중이면 `already_placed`.
3. 대상이 `placement_status`에 없으면: 이 작업 공간의 후보 캐시가 아직 한 번도 채워지지 않았으면 `pending`(`candidates_loading`), 아니면
   `not_candidate`.
4. 대상들의 상태를 합친다: 하나라도 `unavailable`이면 `unavailable`(그 `reason`), 아니면 하나라도 `pending`이면 `pending`(그 `reason`),
   아니면 모두 `no_counterpart`일 때 `no_counterpart`, 모두 `fixed_only`/`no_counterpart`일 때 `fixed_only`, 그 밖은 `ready`.
5. `ready`·`fixed_only`·`no_counterpart`이면 `computePlacement({queue, relations, display_order, priority, chosen: bead_ids,
   candidates: placement_status의 키})`를 돌린다. `display_order`는 후보 ID 오름차순이다(서버에는 브라우저 표시 순서가 없다; 기본 순서는
   우선순위가 먼저다). 계획의 `lane_count`가 설정된 직렬 레인 수보다 크면 `unavailable`(`lane_growth_needed`)이고 `request`가 없다.

### 3.4 코드 자리

- 계산은 새 모듈(예: `server/worker/placement-recommend.js`)에 두고, `decorateQueue`·`computePlacement`·`placePayload`·`bundlePayload`·
  `isLonePlace`를 가져다 쓴다. 판정 규칙을 새로 쓰지 않는다.
- 수요 기록과 만료는 같은 모듈이 갖고, `worker-handlers.js`의 `observe` 조건과 `monitor-handlers.js`의 스캔 구독자 수가 읽는다.
- 라우트는 `server/routes/worker-queue.js`에 핸들러, `server/app.js`에 등록.

## 4. 오류 처리

- 계산 중 예외는 `unavailable`(`recommend_failed`)로 답하고 로그를 남긴다. 500을 쓰지 않는다 — 소비자는 이것을 추천 없음으로 본다.
- 수요 만료는 판정 중인 jev 호출을 끊지 않는다. 다음 투영에서 관측만 꺼진다.

## 5. 검증

새 테스트(vitest). 모두 주소가 없어 구현 전에는 실패한다.

- `server/routes/worker-queue.test.js`: 400(본문 오류), 단독 후보 `ready` → `/place` 본문이 `placePayload`와 같음, 상대 이동 → `/place-bundle` 본문이
  `bundlePayload`와 같음, `pending`·`unavailable`·`not_candidate`·`already_placed`에는 `request` 없음, `lane_growth_needed`.
- `server/worker/placement-recommend.test.js`: 상태 합치기 표, 후보 캐시 미충전 → `candidates_loading`, 수요 120초 연장과 만료,
  수요 중 `observe` 참·스캔 구독자 수 +1, 만료 뒤 원래대로.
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
- 추천 배치를 REST 읽기 주소로 내보내고 요청이 120초 일시 수요를 만든다 — 소비자가 dotfiles 명령 하나라 함께 되돌리면 끝나고, 수명·범위는 운영 세부라 스펙과 코드 주석에 둔다 → ADR 아님
