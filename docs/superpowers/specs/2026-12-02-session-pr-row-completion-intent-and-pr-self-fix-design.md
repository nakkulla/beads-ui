---
scope:
  - server/worker/merge-candidates.js
  - server/worker/auto-merge.js
  - server/worker/queue-store.js
  - server/worker/completion-intent.js
  - server/worker/pr-actions.js
  - server/worker/scheduler.js
  - server/worker/resolve-session.js
---

# 세션이 올린 PR 행의 completion intent와 머지 전 검증 실패의 무인 수리

Bead: UI-mpuol · 계약: dotfiles-fuov2 (선행) · 형제: UI-d5brx

## 1. 배경

microbiome_bile PR #112(대화 세션이 올린 PR)가 머지 전 검증에서 ruff 오류로 실패한 뒤 아무도 고치지 않고 멈춰 있었다. UI-6i6ws가 사람의 `[검증 후 머지]` 출구를 열었고, 이 Bead는 사람 없이 고쳐서 머지·정리까지 잇는 일을 맡는다.

조사에서 Bead 본문의 전제 하나가 틀린 것을 확인했다. Worker가 돌린 행도 검증 실패 때 수리 실행이 뜨지 않는다. 보류로 표시되고 알림이 가고 대화 창이 열릴 뿐이며, PR 자체 결함은 사용자 답이 있어야 고쳐진다. 사람 없이 PR 브랜치를 고치는 경로는 충돌 해소 하나뿐이다.

사용자 결정(2026-12-02)

- 대상은 Worker 행과 세션이 올린 행 둘 다다.
- 범위는 머지 전 검증 실패와 머지 후 정리·배포 실패다. 구현 도중 실패는 UI-d5brx로 나눴다.
- 수리는 창 없는 무인 실행으로 한다. 무인으로 풀리지 않아 세션이 열릴 때는 hub 세션으로 연다.

용어: "세션이 올린 행"은 Worker attempt 없이 `resolved`와 `metadata.pr_url`로 PR 대기에 오른 같은 저장소 PR 행이다(코드의 `external: true`). 다른 저장소 PR 행(foreign)은 그 가운데 따로 가른다.

## 2. 검증된 전제

- 세션이 올린 행은 수리 후보에서 빠진다: `repairable`은 `!external && !record?.foreign`을 요구한다 — server/worker/merge-candidates.js:268
- completion intent의 씨앗은 그 Bead의 구현 attempt(`target_base`, `base_oid`)가 있어야 만들어진다 — server/worker/merge-candidates.js:335
- 자동 등록은 세션이 올린 행을 completion 없이 올린다 — server/worker/auto-merge.js:173, server/worker/auto-merge.js:186
- 저장소 쪽도 세션이 올린 항목의 intent 생성을 건너뛴다 — server/worker/queue-store.js:15974
- intent의 출처 attempt 검사는 같은 Bead의 attempt를 요구한다 — server/worker/queue-store.js:7073
- 머지 실행은 세션이 올린 행의 completion을 거절한다(`external_completion_unsupported`) — server/worker/pr-actions.js:1872
- 검증 실패는 intent가 있어야 보류가 된다. 판정은 `hold` 동작으로 나오고, 보류 기록·댓글·알림·대화 기동은 `writeHold` 안에서 곧바로 일어난다 — server/worker/completion-intent.js:875, server/worker/completion-intent.js:3121, server/worker/completion-intent.js:2375
- 검증 보류 대화의 맥락은 `completion_intents`의 `holding` intent에서 읽는다 — server/worker/resolve-session.js:881
- intent가 없는 행의 검증 실패는 큐 선두에서 멈춘다(`verify_blocked`) — docs/adr/UI-6i6ws-pre-merge-verify-click-rerun.md:2163
- 충돌 해소의 선례: Worker 행은 구현 attempt의 세션을 이어받는 해소 attempt를 띄우고, 세션이 올린 행은 `session_ref` 세션을 fork하는 무인 attempt를 띄운다. 워크트리가 없으면 PR 브랜치에서 복원하고, 결과는 PR head가 dispatch 때의 head에서 움직였는지로 판정하며 상한은 2회다 — server/worker/scheduler.js:22147, server/worker/scheduler.js:22430, server/worker/pr-actions.js:4402, server/worker/pr-actions.js:4470, server/worker/merge-queue.js:65
- 충돌 해소 프롬프트는 커밋을 얹는 push만 허용하고 머지를 금지한다 — server/worker/scheduler.js:21784
- 해소 세션이 도는 Bead는 머지 후보에서 빠진다 — server/worker/merge-candidates.js:54, server/worker/merge-candidates.js:247
- 세션이 올린 행의 워크트리 복원은 PR 브랜치 이름이 Bead ID와 같을 때만 된다 — server/worker/worktree.js:929
- 머지 게이트는 실행·리뷰 영수증을 조상 관계로 판정한다. 커밋을 얹는 push는 영수증을 무효로 만들지 않는다 — server/worker/receipt-check.js:76, server/worker/receipt-check.js:629
- 머지 후 정리 실패의 자동 재시도는 intent가 읽는다 — server/worker/completion-intent.js:1287, server/worker/pr-actions.js:3478
- 세션이 올린 행도 머지 뒤 내구 `pr_wait` 행으로 승격되어 정리·배포·Bead 닫기를 거친다 — server/worker/queue-store.js:13253 (`promoteMergedExternal`)
- 보류 대화의 (PR, head)당 한 번은 대화를 열기 전에 소진으로 기록되고, 그 행에 살아 있는 대화가 있으면 기동은 열지 않고 돌아온다. 미루는 규칙은 대기에서 보류로 돌아온 경우에만 있다 — server/worker/completion-intent.js:2379, server/worker/resolve-session.js:2004, server/worker/completion-intent.js:3250
- 사고 기록: `repo_operations` 890f24806f3cc1e473eed5a7은 `verify` `failed`, `recovery.disposition: repair`, `handoff: null` — `~/.local/state/bdui/microbiome_bile-158524370961/queue.json`을 python으로 읽음(2026-12-02)
- 미확인: 자동 머지를 껐다 켠 뒤 intent가 보류 기록과 수리 횟수를 보존하는지 — 조사에서 추적하지 못했다. 수용 기준 5로 묶는다.
- 미확인: 충돌 해소 attempt가 `worker-ineligible` Bead에서 어떤 실행 방식으로 뜨는지 — 읽지 못했다. 4.3은 "충돌 해소와 같은 실행 방식"으로 묶었다.

## 3. 목표와 비목표

목표

- 자동 머지가 켜진 저장소에서 세션이 올린 행이 Worker 행과 같은 completion intent를 갖는다. 그 결과 검증 보류, `pre_merge_wait`, 머지 후 정리의 자동 재시도·결함 인계·수정 대기·실패 대화가 같게 돈다.
- 머지 전 검증이 실패하면 알림·대화에 앞서 무인 수리 실행이 PR 브랜치를 고친다. Worker 행과 세션이 올린 행 모두, PR당 2회까지다.
- 무인 수리가 풀지 못하면 지금의 보류(알림, hub 세션 대화, `[검증 후 머지]`)로 넘어간다.

비목표

- 결정: 다른 저장소 PR 행(foreign, 핀 유무와 무관)은 바꾸지 않는다 — 대상 저장소에 rig가 없어 계약이 사람 몫으로 정했다.
- 결정: 자동 머지가 꺼진 저장소는 바꾸지 않는다 — intent는 자동 머지의 기계이고, 꺼 둔 저장소에서 자동 push가 일어나면 스위치의 뜻과 어긋난다. 그 저장소의 출구는 `[검증 후 머지]`다.
- 결정: 사람의 `[머지]` 클릭은 intent를 만들지 않는다 — Worker 행에서도 그렇고 이 Bead가 바꾸지 않는다.
- 결정: 보류 대화의 진입 블록과 자가 수리 규칙은 바꾸지 않는다 — 계약(dotfiles-fuov2)의 결정이다. 무인 수리 뒤에 열리는 대화는 지금의 대화다.
- 충돌 해소 경로, 머지 게이트 판정 규칙, 큐 정지 규칙.
- 새 칩·배지·버튼.

## 4. 설계

### 4.1 세션이 올린 행의 completion intent

자동 등록 pass가 foreign이 아닌 세션이 올린 행을 Worker 행과 같은 길로 올린다. 다른 점은 씨앗의 재료뿐이다.

| 씨앗 항목 | Worker 행 | 세션이 올린 행 |
| --- | --- | --- |
| `target_base` | 구현 attempt의 `target_base` | PR 관측의 base ref |
| `subject.base_sha` | 구현 attempt의 `base_oid` | 등록 시점에 그 base ref가 가리키는 커밋 |
| 출처 attempt | 구현 attempt ID | 없음 |
| `subject.head_sha`, `pr_url` | PR 관측 | PR 관측 |

- base ref나 그 커밋을 읽지 못하면 씨앗을 만들지 않고 그 행을 이번 pass에서 건너뛴다(추측으로 등록하지 않는다).
- 출처 attempt가 없는 intent는 attempt에 정착 표식을 쓰지 않는다.
- `base_sha`가 실제 base와 다르면 기존 규칙대로 다시 핀한다.
- 머지 실행, 정리 재개, intent 완료 판정에서 "세션이 올린 행이라 거절"하던 분기를 foreign 행만 거절하도록 좁힌다.
- 머지 뒤 승격된 내구 행은 `external: true`를 유지한다.

배포 시점의 이관: 이미 큐에 올라 있는 세션이 올린 항목은 건드리지 않는다. 그 항목이 끝나거나 빠진 뒤 다음 자동 등록부터 intent를 갖는다.

### 4.2 무인 검증 수리

검증 실패의 판정 순서는 지금과 같고, 보류를 기록하는 자리 앞에 한 단계가 끼어든다.

1. 같은 후보 재시도까지 실패하면 `pre_merge_wait` 진입 조건을 먼저 본다(기존).
2. 기다림이 아니고 아래 조건이 모두 서면, 보류 알림·댓글·대화를 내지 않고 무인 수리 실행을 띄운다.
   - 검증 실패가 `script_failed`다(실행 환경 실패가 아니다).
   - 자동 머지가 켜져 있다.
   - foreign 행이 아니다.
   - `.worktrees/<Bead ID>`가 있거나, PR 브랜치 이름이 Bead ID와 같아 그 브랜치에서 복원된다.
   - 그 PR의 무인 수리 횟수가 2 미만이다.
3. 조건이 하나라도 서지 않으면 지금처럼 바로 보류가 된다.

수리 실행

- 충돌 해소와 같은 기계를 쓴다. Worker 행은 구현 attempt의 세션을 이어받고, 그 세션이 없거나 세션이 올린 행이면 마지막 `session_ref` 세션을 fork하며, 그것도 없으면 새 세션이다. 실행 방식(무인, 슬롯, 계정, 가드 훅)은 그 행의 충돌 해소 실행과 같다.
- 수리 실행이 도는 동안 그 행은 머지 큐에 없고 자동 등록 후보에서도 빠진다(해소 세션이 도는 Bead와 같은 규칙). 큐의 다른 항목은 막히지 않는다.
- 화면은 충돌 해소가 도는 행과 같은 표시를 쓴다. 실행 중 레인의 타일 하나와 조용한 PR 대기 행이다.
- 첫 입력(예): 어떤 PR의 어떤 head에서 머지 전 검증이 실패했는지, 실패 요약과 로그 경로, 그리고 계약 4.1의 규칙 — 원인이 이 PR의 변경에 있을 때만 승인 범위 안에서 고치고, 실패한 검증을 다시 돌려 통과시킨 뒤 새 커밋을 얹어 push하고 Bead 댓글을 남긴다. 원인이 PR 밖이거나 검증을 낮춰야만 통과하면 아무것도 바꾸지 않고 원인을 댓글로 남기고 끝낸다. rebase·force push·머지는 하지 않는다.

결과 판정

| 수리 실행이 끝났을 때 | Worker의 처리 |
| --- | --- |
| PR head가 dispatch 때의 head에서 움직였다 | 새 head로 다시 판정한다(기존 새 head 경로). 통과하면 머지와 정리로 간다. 다시 실패하면 이 절의 1부터다. |
| head가 그대로다(세션이 고치지 않았거나 실행이 실패했다) | 보류를 기록한다: 알림 한 번, Bead 댓글, 대화 자동 기동(기존 `writeHold`). |
| 실행을 띄우지 못했다(슬롯 대기가 아닌 거절) | 위와 같이 보류를 기록한다. 횟수는 세지 않는다. |

- 보류로 넘어갈 때 대화의 `상황`과 Bead 댓글에 한 줄을 더한다: `무인 수리: <n>회 시도 — <수정 없음 | 한도 도달 | 띄우지 못함: 사유>`. 대화 세션이 같은 진단을 되풀이하지 않게 한다.
- 무인 수리가 도는 동안 「머지 전 검증 실패」 알림은 나가지 않는다.

횟수

- "무인 수리 실행을 실제로 띄운 횟수"다. PR URL 단위로 큐 상태에 기록해 재시작과 intent 재등록을 넘겨 보존한다. 새 head가 와도 지우지 않고, PR이 머지되거나 닫혀 행이 사라질 때 함께 지운다.
- 2회를 쓴 뒤의 검증 실패는 바로 보류가 된다.

흐름 예: 검증 실패 → 무인 수리 1 → 수정 push → 재검증 통과 → 머지 → 정리. 다시 실패하면 무인 수리 2. 세 번째 실패는 보류·알림·대화다.

### 4.3 보류와 대화(무인 수리 뒤)

- 세션이 올린 행의 보류 대화는 구현 attempt가 없으므로 마지막 `session_ref` 항목을 fork하고, 없으면 새 세션이다(기존 규칙). 창은 session hub가 연다.
- `구현 워크트리`는 `.worktrees/<Bead ID>`가 있으면 그 경로, 복원하지 못하면 `(없음)`이다.
- 결정: 원 세션이 살아 있는지는 판정하지 않는다 (대안: 살아 있으면 수리와 대화를 미룬다; 이유: 생존 판정은 Claude 세션만 되고 충돌 해소도 판정 없이 fork한다. PR을 올린 세션은 `resolved`로 일을 끝낸 상태다).
- 기동 미룸: 보류 진입 때 그 행에 앞선 대화가 아직 살아 있으면 새 head의 대화 기동을 미루고 (PR, head)당 한 번을 쓰지 않는다. 앞선 대화가 끝나면 그때 연다. 지금은 이 경우 한 번이 소진되어 대화가 열리지 않고 행이 조용히 보류에 남는다(사용자 답 뒤 수정 push가 곧바로 다시 실패하는 경우). 대기에서 보류로 돌아올 때 쓰는 기존 미룸과 같은 규칙으로 맞춘다.

### 4.4 머지 후 정리·배포

세션이 올린 행의 머지 후 단계가 intent 아래로 들어오면서 Worker 행의 기존 동작이 그대로 적용된다. 이 Bead가 새로 만드는 규칙은 없다.

- 관측형 정리 실패(브랜치 정리, base 포함 확인)의 자동 재시도.
- 스크립트 결함으로 분류된 검증·잡·배포 실패의 수정 Bead 자동 인계와, 그 Bead 착지 뒤 한 번 재실행.
- 실패 대화 자동 기동과 그 대화의 `수정 대기`·`자동 진행`.
- `[deploy]` 종료 코드 75의 조건 대기와 재확인.

## 5. 수용 기준

1. 자동 머지가 켜진 저장소에서 foreign이 아닌 세션이 올린 행이 자동 등록되면 `completion_intents`에 그 Bead의 intent가 생기고, 씨앗의 `target_base`가 PR 관측의 base ref다.
2. Worker 행과 세션이 올린 행 각각에서, 머지 전 검증이 `script_failed`로 실패하고 4.2의 조건이 서면 무인 수리 실행이 뜨고 그동안 알림·Bead 보류 댓글·대화가 나가지 않는다.
3. 수리 실행이 head를 움직이면 새 head가 다시 검증되고, 통과하면 머지와 정리가 끝나 intent가 `completed`가 된다. 수정 커밋을 얹은 head에서 실행·리뷰 영수증이 유효로 남는다.
4. 수리 실행이 head를 움직이지 않고 끝나면 intent가 `holding`이 되고 알림과 Bead 댓글이 한 번 나가며, 대화의 `상황`에 `무인 수리:` 줄이 있다.
5. 같은 PR에서 수리 실행이 두 번 뜬 뒤의 검증 실패는 수리 없이 바로 보류가 된다. 횟수는 서버 재시작과 자동 머지 껐다 켜기 뒤에도 유지된다.
6. foreign 행, 자동 머지가 꺼진 저장소의 행에는 intent도 수리 실행도 생기지 않는다. 워크트리를 복원하지 못한 행은 수리 없이 보류가 된다.
7. 수리 실행이 도는 동안 머지 큐의 다른 항목이 진행된다.
8. 세션이 올린 행의 머지 후 관측형 정리 실패가 자동으로 다시 시도된다.
9. 보류 진입 때 앞선 대화가 살아 있으면 새 head의 대화가 미뤄졌다가 앞선 대화가 끝난 뒤 한 번 열린다.
10. 출처 attempt 없는 intent가 있어도 Worker 행의 기존 intent 시험과 충돌 해소 시험이 그대로 통과한다.
11. Worker 탭과 모니터 탭에서 수리 중인 행과 세션이 올린 보류 행이 각각 충돌 해소 중인 행, Worker 보류 행과 같은 칩·배지·버튼을 갖는다(카드 동일성 시험).

## 6. 시험 범위

- merge-candidates: 세션이 올린 행의 씨앗(base ref 있음·없음, foreign 제외), 수리 실행 중인 Bead의 후보 제외.
- auto-merge·queue-store: 세션이 올린 행의 intent 생성, 출처 attempt 없는 intent의 저장·재적재, 자동 머지 꺼짐에서 미생성, 이미 큐에 있는 항목 미변경, 수리 횟수의 기록·보존·삭제.
- completion-intent: 수리 조건 판정 표(조건 다섯 개 각각이 빠진 경우), 수리 중 알림·댓글·대화 없음, 결과 판정 표의 세 행, 한도 뒤 바로 보류, 기동 미룸.
- scheduler·pr-actions: 두 행 종류의 수리 실행 기동(세션 선택, 워크트리 복원, 거절 사유), 세션이 올린 행의 completion 머지 수락과 foreign 거절, 정리 재개.
- resolve-session: 보류 대화 `상황`의 `무인 수리:` 줄.
- receipt-check: 수정 커밋을 얹은 head에서 영수증 유효.
- 화면: 수리 중인 행과 세션이 올린 보류 행의 카드 동일성.

## 구현 unit 후보

- intent 확장: merge-candidates, auto-merge, queue-store, pr-actions (4.1, 4.4)
- 무인 수리: completion-intent, scheduler, queue-store의 횟수 기록 (4.2)
- 보류 대화 보강: resolve-session, completion-intent의 기동 미룸 (4.3)

## 경계·후속

| 종류(형제\|발견) | 저장소/rig | admission 클래스 | 분할 근거 | 선행(blocked_by) | Bead ID |
| --- | --- | --- | --- | --- | --- |
| 형제 | dotfiles | user_request | next_owner_requires_prior_acceptance_and_handoff — 무인 검증 수리와 자동 재개의 계약 정의 | 없음 | dotfiles-fuov2 |
| 형제 | beads-ui | user_request | independently_approvable_failable_resumable_external_effect — 구현 실패의 자동 재개 | UI-mpuol | UI-d5brx |

## 결정 (ADR 후보)

- 전제: ADR UI-6i6ws — 머지 전 검증 실패의 보류·`[검증 후 머지]`·대화 자동 기동·수정 대기 조항을 그대로 따르고, 세션이 올린 행의 조항과 보류 진입 순서만 바꾼다.
- 전제: ADR UI-jlov — 계약 표면은 dotfiles가 정의하고 beads-ui는 소비한다.
- 전제: ADR UI-ny0h — 머지는 단일 순차 큐가 실행하고 자동 머지 스위치가 자동 등록을 소유한다.
- 자동 머지가 켜진 저장소에서 세션이 올린 같은 저장소 PR 행도 PR 관측으로 씨앗을 만든 completion intent를 갖고, 머지 전 검증 실패는 보류 알림·대화에 앞서 충돌 해소와 같은 무인 실행이 PR 브랜치에 수정 커밋을 얹어 PR당 2회까지 고친다. 세 조건: 되돌리기 어려움(merge-candidates·auto-merge·queue-store·pr-actions·completion-intent·scheduler의 세션이 올린 행 분기와 수리 실행, queue.json의 intent·횟수 기록이 함께 움직인다), 맥락 없이 놀라움(Worker가 돌리지 않은 PR에 Worker의 무인 세션이 push하고, 검증이 실패했는데 알림이 바로 오지 않는다), 실제 트레이드오프(대안: 보류 대화 세션이 묻지 않고 고친다 — 대화 자동 기동 스위치와 hub 서버 상태에 기대고 알림이 먼저 나가서 버렸다). `summary`: "자동 머지가 켜진 저장소에서 세션이 올린 같은 저장소 PR 행도 PR 관측으로 씨앗을 만든 completion intent를 갖고 머지 전 검증 실패는 보류 알림·대화에 앞서 무인 실행이 PR 브랜치에 수정 커밋을 얹어 PR당 2회까지 고친다 — 다른 저장소 PR 행과 자동 머지가 꺼진 저장소, 나머지 조항은 UI-6i6ws 그대로다" → ADR, supersede UI-6i6ws
- 원 세션 생존을 판정하지 않고 fork한다 — 되돌리기 쉽다(기동 한 곳의 조건) → ADR 아님
- 이미 큐에 있는 항목은 이관하지 않는다 — 되돌리기 쉽다(일회성 전환 규칙) → ADR 아님
- 보류 진입 기동을 살아 있는 대화 뒤로 미룬다 — 되돌리기 쉽다(기존 미룸 규칙의 적용 범위) → ADR 아님
