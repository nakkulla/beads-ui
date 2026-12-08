---
scope:
  - server/worker/merge-candidates.js
  - server/worker/auto-merge.js
  - server/worker/merge-queue.js
  - server/worker/completion-intent.js
  - server/worker/queue-store.js
  - server/worker/review-session.js
  - app/views/worker/pr-wait-row.js
  - app/views/worker/lane-model.js
  - generated/contracts/quick-fix-handoff.json
  - generated/contracts/quick-fix-handoff.provenance.json
---

# 리뷰 영수증 없는 PR의 자동 self 리뷰와 큐 비정지 (UI-wgnb)

## 1. 목표

자동 머지가 켜진 저장소에서 `impl_review` 영수증이 없거나 stale·invalid인 PR 대기
행이 사람 클릭 없이 리뷰를 받고, 통과하면 머지·배포·정리로 이어진다. 그 행이 리뷰를
기다리는 동안 뒤 행의 머지는 계속된다.

계기는 dotfiles-l5gfa(PR #795)다. 구현 리뷰가 REVISE를 낸 뒤 원 세션은 수정하고
자체 재확인을 통과(blocking 0)로 판정했지만 영수증을 쓰지 않고 끝났다. 그 행은 사람이
`[리뷰 후 머지]`를 누를 때까지 멈춰 직렬 레인 s1의 16건을 붙잡았다. UI-5sdo는 후보 판정만 넓혀 이를 풀려 했으나(2b999ed3),
자동 등록된 행이 리뷰 없이 `정정 대기`에 머물고 큐 선두에서 drain을 멈춰
되돌렸다(6b009a3d). 2026-12-09 클릭으로 띄운 리뷰 세션은 새 세션이었고, 원 세션이
통과시킨 수정이 실제 설치 형태에서 동작하지 않는 것을 재현해 차단 지적 1건을 냈다.
그러고도 "두 번째 수리는 권한 밖"이라며 영수증 없이 끝났다.

비목표:

- 리뷰 영수증 없이 PR 인도를 기록하지 못하게 막는 쓰기 검사 — dotfiles-fbtf
- `receipt_unbacked`·`spec_id_missing` 메타데이터 대기의 큐 정지(§4.2 결정)
- 자동 머지가 꺼진 저장소와 `[일괄 머지]` 클릭의 등록 집합(§4.1 결정)
- 핀 있는 외부 PR 행의 자동 리뷰(§4.1 결정)

## 2. 사용자 결정 (2026-12-09)

1. 리뷰는 머지의 필수 조건으로 남는다. 표시만 하고 머지하는 안은 기각했다.
2. 자동으로 뜨는 리뷰는 self 리뷰다. 세션이 최종 변경을 스스로 점검하고
   `impl_review=self@<head>`를 쓰며, 카드에 self 리뷰라고 표시한다.
3. 자동 리뷰가 문제를 찾으면 그 세션이 스스로 고치고 다시 점검해 머지까지 간다.
4. 사람이 `[취소]`한 커밋에는 자동 리뷰를 다시 띄우지 않는다.

기존 결정으로 이미 정해진 것: 리뷰 보류는 head당 1회 자동 dispatch를 받고 보류 행
뒤로 drain은 계속된다(`docs/adr/history/UI-u6ud-4-merge-gate-holds.md` 32–35행,
`docs/superpowers/specs/2026-08-27-head-review-layer-removal-design.md` §3.3).
이 스펙은 그 결정이 완료 의도 경로에서 지켜지지 않는 자리를 메운다.

## 3. 검증된 전제

기준 커밋 `b11068e102093c8f891a3d178e790668d127d7fb`.

- 후보 판정은 `gate.enabled === true`가 아닌 리뷰 보류 행을 넣지 않는다 —
  `server/worker/merge-candidates.js:287`
- 자동 머지가 켜진 저장소의 자동 등록은 완료 의도 씨앗이 있는 행만 넣는다(핀 있는
  외부 PR 제외) — `server/worker/auto-merge.js:177`
- 완료 의도가 있는 행은 `processItem`의 보류 판정보다 먼저 완료 경로로 간다. 리뷰
  보류와 자동 dispatch 판정(`holdEntry`)의 호출처는 완료 의도 없는 경로 한 곳이다 —
  `server/worker/merge-queue.js:3022`, `server/worker/merge-queue.js:3212`
- 완료 경로는 phase가 `merging`이 아닌 root에서 GitHub 보류가 없으면 drain을
  멈춘다 — `server/worker/merge-queue.js:2727`
- 완료 조정기는 리뷰 영수증 사유 넷을 `metadata_watch`(`waiting_metadata`)로 보낸다 —
  `server/worker/completion-intent.js:278`
- 조정기의 한 pass는 `github_wait`가 아닌 첫 완료 root를 판정한 뒤 끝난다 —
  `server/worker/completion-intent.js:1125`
- `waiting_metadata` root는 bd 이슈 변경 이벤트에서 게이트를 다시 통과하고, 통과하면
  `gating`으로 돌아간다 — `server/worker/completion-intent.js:2955`,
  `server/worker/completion-intent.js:4866`
- 자동 dispatch 판정은 사유·authority·실행 중 세션·head claim·슬롯 fence 다섯
  조건이고, claim은 큐 항목에 붙는다 — `server/worker/merge-queue.js:1166`,
  `server/worker/review-session.js:535`
- `[리뷰 후 머지]` 클릭은 자동 등록 항목을 수동 authority로 올리고 완료 의도의 대기를
  끝낸 뒤 리뷰 세션을 등록한다 — `server/worker/queue-store.js:15884`, `server/worker/queue-store.js:15933`
- `[취소]`는 큐 항목과 claim을 함께 지우고 제외 기록을 남기지 않는다 —
  `server/worker/queue-store.js:18235`
- 자동 등록은 완료 의도가 남은 root를 다시 큐에 넣고, 세션 PR 행에는 자동 authority를
  새로 준다 — `server/worker/queue-store.js:17813`
- 카드 상태 배지는 완료 의도의 자동 해소 배지(`정정 대기`)를 리뷰 보류 배지보다 먼저
  낸다 — `app/views/worker/pr-wait-row.js:791`, `app/views/worker/pr-wait-row.js:450`
- 리뷰 세션 지시문은 "구현 리뷰 1회, REVISE면 단일 패스 수정"이고 절차의 정본은
  dotfiles 계약이다 — `server/worker/review-session.js:128`, dotfiles
  `docs/contracts/workflow-contract.md:154`
- 클릭과 자동 dispatch는 같은 세션 선택을 쓴다. Bead `session_ref`의 마지막 유효
  항목이 이 머신에서 재개할 수 있는 Claude·Codex 세션이면 재개하고, 아니면 새 세션이다.
  새 세션의 러너는 기록된 공급자를 따르되 마지막 항목이 agy·hermes이거나 기록이 없으면
  현재 실행 설정을 따른다 — `server/worker/session-ref.js:417`,
  `server/worker/session-ref.js:563`, `server/worker/review-session.js:89`, `server/worker/review-session.js:474`,
  `server/worker/review-session.js:542`
- 자동 머지가 켜진 저장소에서 완료 의도 씨앗이 없는 행 중 핀 있는 외부 PR 행만 완료
  의도 없이 등록된다 — `server/worker/auto-merge.js:193`
- dotfiles-l5gfa의 원 세션 보고는 "구현 게이트 REVISE → self-review: blocking=0"이고,
  2026-12-09 클릭 리뷰 attempt는 `continuation_mode: fresh`였으며 같은 head에서 차단
  지적 1건을 냈다 — `bd comments dotfiles-l5gfa`의 작업 보고서와 `impl · r2` 댓글,
  `queue.json`의 attempt 기록
- 미확인: 그 클릭이 원 세션을 재개하지 않고 새 세션을 고른 사유 — 선택 사유는 저장되지
  않는다
- 핀 사본 로더는 provenance 파일의 바이트 수·SHA-256·blob SHA를 사본과 대조하고
  어긋나면 `unsupported`로 읽는다 — `server/worker/quick-fix-handoff.js:175`,
  `server/worker/quick-fix-handoff.js:367`
- driver는 완료 root에서 멈춘 뒤 그 항목이나 intent가 사라지거나 `merging`이 될 때만
  다시 돌고, 보류 재판정 깨움은 큐에 보류가 이미 있을 때만 선다 —
  `server/worker/merge-queue.js:3744`, `server/worker/merge-queue.js:3783`
- 리뷰 세션의 `current` 정산은 보류와 claim을 지우고 완료 의도의 대기는 그대로 둔다.
  Bead를 읽지 못한 게이트는 `invalid` 사유와 `authority_unreadable`을 함께 낸다 —
  `server/worker/queue-store.js:16068`, `server/worker/pr-actions.js:1182`
- 완료 의도 없는 경로도 authority가 있는 보류 행에서 자동 dispatch를 부른다 —
  `server/worker/merge-queue.js:1251`
- 계약 키 `manual_merge_continuation.auto_review_dispatch`의 핀 사본이 이 저장소에
  있다 — `generated/contracts/quick-fix-handoff.json:368`
- 2b999ed3 배포 뒤 dotfiles-l5gfa는 `hold: null`, `review_dispatch: null`, intent
  `waiting_metadata`였고 driver 상태가 `completion_waiting:waiting_metadata`였다 —
  `~/.local/state/bdui/dotfiles-fdf036ac32f8/queue.json`을 읽은 결과와 WS 큐 스냅샷

## 4. 설계

### 4.1 후보 등록

머지 큐 후보 판정이 리뷰 영수증 보류(`review_receipt_missing`·`stale`·`invalid`)를
후보로 받는다. 머지 게이트 판정은 그대로다. `review_receipt_undetermined`는 넣지
않는다. 조상 관계 probe를 못 뜬 상태라 다음 관측이 다시 판정하고, 넣으면 probe 오류에
그 head의 1회를 쓴다. `spec_id_missing`도 넣지 않는다. 보관된 행과 외부 충돌 행을 빼는
기존 필터는 이 판정보다 앞에 그대로 선다.

리뷰 보류 후보의 자동 등록은 큐 항목에 두 가지를 남긴다. 리뷰 보류로 들어왔다는
표시와 그때 관측한 head다(§4.4가 읽는다). 그리고 그 항목은 항상 관측 head와 base에
묶인 자동 authority를 받는다. 완료 의도가 이미 남아 있는 root를 다시 넣을 때도 같다.
지금은 그 복원이 세션 PR 행에만 authority를 줘서, 일반 Worker PR 행은 자동
dispatch의 authority 조건에서 떨어진다.

결정: 넓힌 판정은 자동 머지가 켜진 저장소의 자동 등록에만 쓴다 — 꺼진 저장소의
`[일괄 머지]`와 레인 등록은 지금의 집합을 그대로 쓴다. 그 클릭은 "지금 머지할 수 있는
것"을 넣는 조작이고, 리뷰 보류 행의 출구는 거기서 계속 `[리뷰 후 머지]`다.

결정: 핀 있는 외부 PR 행은 넣지 않는다 — 완료 의도 없이 등록되는 행이라 §4.2의 경로를
타지 않고, 리뷰 세션이 대상 저장소 체크아웃에서 도는 경우는 이 스펙이 시험하지 않는다.
같은 저장소의 세션 PR 행은 완료 의도를 가지므로 넣는다.

### 4.2 완료 경로의 리뷰 보류

완료 의도가 있는 root가 리뷰 영수증 사유로 `waiting_metadata`에 있으면 driver는 그
root를 완료 의도 없는 리뷰 보류 행과 똑같이 다룬다.

- 큐 항목에 보류를 쓴다. 사유는 그 대기의 가장 최근 게이트 사유, head는 지금 관측된
  PR head다.
- 그 root를 이번 pass에서만 건너뛴다. drain을 멈추지 않는다.
- dispatch 전에 그 head의 게이트를 새로 읽는다. 대기에 적힌 옛 사유로 dispatch하지
  않는다. 새 판정이 리뷰 영수증 missing·stale·invalid이면 그 사유로 §3의 다섯 조건을
  판정한다. 새 판정이 통과이면 dispatch하지 않고 대기의 재판정(§4.3)을 일으킨다. Bead나
  head를 읽지 못한 판정이면 보류만 두고 claim을 쓰지 않는다. 리뷰 세션의 `current`
  정산이 메타데이터 이벤트보다 먼저 driver를 깨워도 같은 head에 두 번째 리뷰가 뜨지
  않는 것은 이 순서 때문이다.

root가 `gating`에 있어 driver가 그 root에서 멈춘 동안 조정기가 그 root를 리뷰 사유
대기로 옮기면, 그 전환이 driver를 다시 돌게 한다. 뒤 행이 없고 추가 클릭이나 등록이
없어도 첫 보류와 dispatch 판정이 일어나야 한다.

조정기도 같은 상태의 root를 판정한 뒤 pass를 끝내지 않고 다음 root로 간다. 두 곳이
같은 술어를 쓴다. 한쪽만 바꾸면 뒤 행의 intent가 `gating`에서 `merging`으로 가지 못해
drain이 다시 멈춘다.

리뷰 영수증 사유는 계속 `metadata_watch`다. 재개 조건이 영수증 쓰기라는 점은 바뀌지
않고, 완료 의도를 영수증이 생긴 뒤에 만드는 안은 세션 PR 행의 씨앗 시점과 검증 수리
계보를 함께 옮겨야 해서 택하지 않았다.

결정: `receipt_unbacked`·`spec_id_missing` 대기의 정지는 바꾸지 않는다 — 리뷰
lineage로 풀리지 않는 사유이고 이 스펙의 계기가 아니다.

### 4.3 해제와 재개

root가 리뷰 보류 대기를 벗어나면 driver는 그 항목의 보류를 지운 뒤 판정한다. GitHub
보류는 건드리지 않고 claim은 남긴다(같은 head에 두 번째 자동 리뷰를 막는다).

영수증이 current가 되는 길은 둘이고 둘 다 기존 동작이다. 리뷰 세션 완료 판정이
`current`면 보류와 claim을 지우고 authority를 최종 head에 다시 묶는다. 세션 밖에서
영수증이 써지면 bd 이슈 변경 이벤트가 게이트를 다시 통과시킨다. 어느 쪽이든 intent는
`gating`으로 돌아가 그때의 base에서 검증부터 다시 한다.

### 4.4 취소한 head의 기억

리뷰 보류 항목(§4.1의 표시가 있거나, 리뷰 영수증 사유의 보류나 claim이 있는 항목)을
사람이
`[취소]`하거나 `[일괄 머지 중단]`으로 비우면, 그 head는 자동 등록에서 빠진다.

- 같은 head: 자동 등록이 그 행을 다시 넣지 않는다. 출구는 `[리뷰 후 머지]`다.
- 새 head가 그 뒤에 관측되면 기억이 풀리고 새 lineage로 1회를 받는다. 다시 등록되는
  항목은 §4.1대로 자동 authority를 받으므로 일반 Worker PR 행도 실제로 dispatch된다.
- 등록 직후 첫 보류가 쓰이기 전에 취소해도 §4.1의 표시와 head로 기억한다.
- 클릭(`[리뷰 후 머지]`·`[머지]`)은 기억을 지운다.
- 행이 PR 대기에서 사라지면 기억도 지운다.
- 기억은 리뷰 보류 후보에만 적용된다. 클릭 없이 영수증이 current가 되면 그 행은
  보통의 후보로 등록되고 기억은 그때 지운다.

예: 자동 머지 제외 기록(`auto_merge_skips`)에 그 head와 취소 사유를 남기고, 리뷰
보류 후보의 자동 등록 쓰기가 같은 head의 기록을 존중한다.

리뷰 보류가 아닌 행의 `[취소]`는 바뀌지 않는다.
2026-08-28 스펙 §5.2의 "취소 뒤 재등록은 새 lineage"는 사람이 다시 넣는 재등록에만
남는다.

### 4.5 자동 리뷰 세션

자동 dispatch 세션은 self 리뷰를 한다. 외부 리뷰어를 띄우지 않고, 찾은 문제를 스스로
고친 뒤 다시 점검하며, 통과하면 `impl_review=self@<head>`를 쓴다. 수리 반복의 상한과
절차는 dotfiles 계약이 정한다(§경계·후속의 크로스 리포 unit). 이 저장소가 바꾸는 것은
세 가지다.

- 자동 트리거의 지시문이 self 리뷰임을 말한다. 클릭 트리거의 리뷰어 선택은 그대로다.
- 자동 트리거는 재개할 세션을 고르지 않는다.
- 두 트리거의 지시문에서 "REVISE면 단일 패스"를 계약의 새 문구(수리 뒤 재점검 반복)에
  맞춘다. 지시문은 사실과 금지만 싣고 절차를 다시 쓰지 않는다.
- 계약 핀 사본과 그 provenance 파일을 dotfiles 착지 커밋의 판본으로 함께 다시 받는다.

결정: 새 세션과 self 리뷰는 자동 트리거 전부에 적용한다 — §4.1이 등록에서 뺀 행(자동
머지가 꺼진 저장소의 행, 핀 있는 외부 PR 행)도 사람이 큐에 넣은 뒤 리뷰 보류가 되면
기존 경로로 자동 dispatch를 받고, 그때도 같은 모양이다. 계약의 자동 dispatch 조항이
하나이고 사용자 결정 2가 자동 리뷰 전체를 가리킨다. §4.1의 제외는 등록 집합의
제외이지 세션 모양의 제외가 아니다.

결정: 자동 dispatch는 항상 새 세션에서 돈다. 원 세션을 재개하지 않는다 —
dotfiles-l5gfa에서 원 세션의 자체 재확인은 통과였고 새 세션이 같은 수정의 결함을
찾았다. 자기 판정을 이미 내린 세션에 다시 묻는 것은 점검이 아니다. 러너는 지금의
새 세션 대체 규칙을 그대로 쓴다(§3). 클릭 트리거의 세션 선택(재개할 수 있는 마지막
Claude·Codex 세션, 없으면 새 세션)은 그대로다.

금지 목록(머지·PR 상태 변경·base push·큐 편집), 완료 판정, 슬롯 fence는 바뀌지
않는다.

### 4.6 표시

리뷰 영수증 사유로 대기 중인 root는 `정정 대기` 대신 리뷰 보류 배지를 낸다. 다른
메타데이터 대기의 `정정 대기`·`영수증 대기 — <code>`는 그대로다.

| 상태 | 진행 줄 배지 문구 |
| --- | --- |
| 자동 세션 실행 중 | `최종 변경 리뷰 필요 · 자동 self 리뷰 실행 중` |
| 슬롯 대기 | `최종 변경 리뷰 필요 · self 리뷰 슬롯 대기` |
| 자동 세션이 영수증 없이 끝남 | `최종 변경 리뷰 필요 · 자동 self 리뷰 소진 · <종료 사유>` |
| 취소한 head | `최종 변경 리뷰 필요`, 툴팁에 "취소한 커밋이라 자동 리뷰를 다시 띄우지 않습니다" |
| 클릭 세션 실행 중 | `최종 변경 리뷰 필요 · 리뷰 세션 실행 중` (변경 없음) |

실행 타일의 attempt 배지는 `리뷰 · 자동`에서 `self 리뷰 · 자동`으로 바뀐다. 새 슬롯,
새 칩, 새 버튼은 없다. 모두 기존 진행 줄 배지와 attempt 배지 자리의 문구다. Worker
탭과 모니터 탭은 같은 공유 함수를 쓰므로 함께 바뀐다.

### 4.7 실패와 중단

- 자동 세션이 영수증 없이 끝나거나 launch가 거부되면 claim은 `exhausted`가 되고
  보류는 남는다. 그 행은 계속 양보하고 `[리뷰 후 머지]`가 출구다(기존 동작).
- 서버 재시작: 고아 리뷰 세션 정산이 claim을 `exhausted`로 옮긴다(기존 동작). 보류는
  남고 claim이 없는 root는 다음 pass에서 §4.2대로 1회 dispatch된다.
- 슬롯이 없으면 자동 authority 행은 claim 없이 기다린다(기존 fence).
- 자동 머지가 꺼지면 자동 등록 항목 비우기가 리뷰 보류 항목도 가져간다. §4.4의
  기억은 쓰지 않는다. 사람이 그 행을 취소한 것이 아니다.
- 알림은 더하지 않는다. 리뷰 보류와 자동 리뷰의 진행은 카드 배지와 attempt 기록에만
  남는다.

## 5. 수용 기준과 검증

새 시험은 구현 전 실패 이유를 함께 적는다.

1. 영수증 missing·stale·invalid 행이 후보에 들고 undetermined·`spec_id_missing`은
   빠진다 — `server/worker/merge-candidates.test.js`. 지금은 셋 다 빠진다.
2. 자동 머지 켜짐 + 영수증 없는 행 + 그 뒤의 green 행: 실제 store·조정기·driver를
   이은 한 번의 pass에서 앞 행에 보류가 쓰이고 자동 리뷰 시작이 관측 head로 한 번
   호출되며 뒤 행이 머지된다 — `server/worker/merge-queue.test.js`의 통합 시험. 지금은
   시작 호출이 없고 뒤 행이 `completion_waiting:waiting_metadata`에 막힌다.
3. 같은 head의 다음 pass는 다시 dispatch하지 않고, 큐 밖에서 head가 바뀌면 한 번 더
   한다 — 같은 파일. 지금은 완료 경로에 dispatch 자체가 없다.
4. 조정기가 리뷰 보류 root를 지나 다음 root를 판정한다 —
   `server/worker/completion-intent.test.js`. 지금은 첫 root에서 pass가 끝난다.
5. 영수증이 current가 되면 보류가 지워지고 intent가 `gating`으로 돌아가 머지된다 —
   통합 시험에 이어 쓴다. 지금은 보류가 쓰이지 않아 지울 것도 없다.
6. 리뷰 보류 항목을 취소하면 같은 head는 자동 등록되지 않고, 새 head와 클릭은
   기억을 푼다 — `server/worker/queue-store.test.js`, `server/worker/auto-merge.test.js`.
   지금은 다음 scan이 다시 넣는다.
7. `receipt_unbacked` 대기 root는 여전히 drain을 멈춘다 — 보존 확인.
8. 클릭 경로(자동 항목의 수동 승격과 리뷰 세션 등록)는 그대로다 — 보존 확인,
   `server/worker/queue-store.test.js`의 기존 시험.
9. 자동 트리거 지시문이 self 리뷰를 말하고 클릭 트리거는 말하지 않는다 —
   `server/worker/review-session.test.js`. 지금은 두 트리거가 같은 리뷰 지시를 쓴다.
10. 리뷰 사유 대기 root가 §4.6의 문구를 내고 다른 메타데이터 대기는 `정정 대기`를
    낸다 — `app/views/worker/pr-wait-row.test.js`, attempt 배지는
    `app/views/worker/lane-model.test.js`. 지금은 `정정 대기`와 `리뷰 · 자동`이다.
11. 핀 사본이 dotfiles 판본과 같고 실제 로더가 그 사본을 `supported: true`로 읽는다 —
    기존 cross-runtime 핀 시험과 `server/worker/quick-fix-handoff.test.js`. 사본만 바꾸고
    provenance를 두면 로더 시험이 실패한다.
12. 재개할 수 있는 세션 기록이 있는 Bead에서도 자동 트리거는 재개 세션 없이
    dispatch하고 클릭 트리거는 재개한다. 재개할 수 있는 Claude 기록과 Codex 기록 둘 다
    본다 — `server/worker/review-session.test.js`. 지금은 두 트리거가 같은 세션 선택을
    쓴다.
13. 자동 머지가 꺼진 저장소의 등록과 핀 있는 외부 PR 행은 리뷰 보류 행을 넣지
    않는다 — `server/worker/auto-merge.test.js`. 판정을 넓힌 뒤에도 지켜져야 하는 보존
    확인이고, 넓히기만 하면 실패한다.

전체 묶음: `npm run tsc`, `npm run lint`, `npx vitest run --reporter=dot`.

14. PR 하나가 `gating`에서 driver를 멈춘 뒤 조정기가 리뷰 사유 대기로 옮기면, 추가
    클릭이나 등록 없이 보류가 쓰이고 자동 리뷰가 시작된다 — 통합 시험. 지금은 driver가
    깨어나지 않는다.
15. 리뷰 세션의 `current` 정산이 메타데이터 이벤트보다 먼저 driver를 깨워도 두 번째
    dispatch가 없고, Bead를 읽지 못한 게이트 판정에서는 claim이 쓰이지 않는다 — 통합
    시험. 지금은 완료 경로에 이 판정이 없다.
16. 등록 직후 첫 보류 전에 취소한 행이 같은 head로 다시 등록되지 않고, 취소 뒤 새
    head에서 일반 Worker PR 행이 자동 authority로 등록되어 리뷰가 한 번 시작된다 —
    `server/worker/queue-store.test.js`와 통합 시험. 지금은 다시 등록되고, 복원된 일반
    행에는 authority가 없다.
17. 사람이 넣은 완료 의도 없는 행(자동 머지가 꺼진 저장소, 핀 있는 외부 PR)이 리뷰
    보류가 되어 받는 자동 dispatch도 새 세션 self 리뷰 지시문을 쓴다 —
    `server/worker/review-session.test.js`. 지금은 재개와 일반 리뷰 지시다.

## 6. 착지 뒤 확인

1. 배포 — 주인: Worker(`repo-ops/config.toml` `[deploy]`). 확인: 배포 스크립트가 읽는
   `healthz`의 `source_sha`가 머지 커밋이다.
2. 관측 인계 — 주인: 구현 세션이 PR 인도 전에 완료 보고서 `남은 것`에 `- 다음:` 줄로
   남긴다. 내용: 배포 뒤 처음 나타나는 영수증 없는 PR 행에서 `origin: auto` 리뷰 세션
   attempt, `impl_review=self@<head>`, 머지가 이어지는지와 그동안 driver 상태가
   `completion_waiting:waiting_metadata`로 그 행을 가리키지 않는지. 이 확인은 완료
   조건이 아니다. 머지 전 보증은 §5의 2·4·5번 통합 시험이 맡는다.

중단 뒤 재개: 1은 Worker의 배포 영수증으로 읽는다. 2는 보고서 줄이 있으면 끝난 것이다.

## 구현 unit 후보

- `queue-path`: §4.1~§4.4 — 후보·자동 등록·driver·조정기·취소 기억과 그 시험
- `session-and-ui`: §4.5~§4.6 — 지시문·핀 사본·카드 문구와 그 시험

## 결정 (ADR 후보)

- 전제: ADR UI-ny0h — 머지는 Worker 단일 큐가 하고 머지 자격은 리뷰 영수증을 본다. 이
  스펙은 자격 판정을 바꾸지 않는다.
- 전제: ADR UI-jlov — 리뷰 세션의 절차는 dotfiles 계약이 정본이고 이 저장소는 소비한다.
- 자동 머지 저장소의 리뷰 영수증 보류 행은 완료 의도를 가진 채 큐에 등록되어 양보하고
  head당 1회 자동 self 리뷰를 받으며, 사람이 취소한 head는 자동 등록에서 빠진다. ① 큐
  항목의 보류·claim·제외 기록, 완료 조정기와 driver의 같은 술어, 계약의 자동 dispatch
  문구가 함께 움직여 되돌리기 어렵다. ② 영수증 없는 PR이 사람 없이 큐에 들어가고
  외부 리뷰어 없이 self 리뷰로 머지되는 것은 맥락 없이는 놀랍다. ③ 표시만 하고
  머지하는 안은 수정 요구를 받은 변경이 확인 없이 배포될 수 있다. 사용자가 리뷰 필수
  유지와 자동 self 리뷰를 골랐다(2026-12-09). 원 세션 재개 대신 새 세션을 쓰는 것은
  dotfiles-l5gfa의 관측에 따른 설계 판단이다. ④ 규칙이 `server/worker/merge-queue.js`, `completion-intent.js`,
  `queue-store.js`와 dotfiles 계약에 걸쳐 있다. `summary`: "자동 머지 저장소의 리뷰
  영수증 보류 행은 큐에 등록된 채 양보하며 head당 1회 자동 self 리뷰를 받고, 사람이
  취소한 head는 자동 등록에서 빠진다" → ADR

## 경계·후속

- 크로스 리포 unit: dotfiles quick_fix bead:dotfiles-c6iu — 계약 `Worker manual merge continuation` 문단,
  `workflow-state.yaml`의 `manual_merge_continuation.auto_review_dispatch`, review 스킬의
  `references/worker-manual-continuation.md`를 고친다. 자동 dispatch는 새 세션에서
  리뷰어 `self`로 돈다. 리뷰 lineage 세션은 자동이든 클릭이든 찾은 차단 지적을 고치고
  다시 점검하기를 한 세션에서 최대 3회 한다. 그 뒤에도 남으면 영수증 없이 끝난다. 핀 사본을 다시 만든다. 이 Bead의 구현
  진입은 그 단위의 착지를 기다린다(`blocks`).
- 관찰: `receipt_unbacked`·`spec_id_missing` 대기 root도 큐 선두에서 drain을 멈춘다 —
  후보 판정이 그 행을 넣지 않아 등록 뒤에 사유가 생긴 경우에만 난다.
- 관찰: 자동 머지가 켜진 저장소에서 리뷰 보류가 아닌 자동 등록 행의 `[취소]`는 다음
  scan에 다시 등록된다 — 기존 동작이고 이 스펙은 바꾸지 않는다.
- 관찰: 핀 있는 외부 PR 행은 자동 등록되지 않으므로 사람이 큐에 넣기 전에는 계속
  `[리뷰 후 머지]`를 기다린다 — §4.1 결정으로 뺐다.
