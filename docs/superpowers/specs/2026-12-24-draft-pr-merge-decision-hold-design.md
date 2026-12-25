---
scope:
  - server/worker/gh.js
  - server/worker/merge-gate.js
  - server/worker/merge-candidates.js
  - server/worker/auto-merge.js
  - server/worker/attach.js
  - server/worker/merge-queue.js
  - server/worker/completion-intent.js
  - server/worker/pr-actions.js
  - server/worker/pr-poller.js
  - server/worker/pr-observations.js
  - server/worker/verification-turns.js
  - server/worker/queue-store.js
  - server/worker/force/
  - server/worker/notify.js
  - server/ws/worker-handlers.js
  - app/data/
  - app/views/worker/
  - app/views/monitor/
  - app/protocol.js
  - app/protocol.md
  - docs/ui-baseline.md
  - docs/design-system.md
  - docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md
  - docs/superpowers/specs/2026-10-01-pr-wait-merge-shelve-design.md
---

# 초안 PR의 병합 보류와 병합 결정 대기 (UI-yvny)

<!-- shared-spec-v1
{
  "original":"worker","plan":null,
  "tasks":[
    {
      "name":"worker","workspace":"beads-ui","prefix":"UI","base":"main","repo":"git@github.com:nakkulla/beads-ui.git",
      "split":"병합 판정과 화면은 beads-ui 서버가 배포한다. 표시를 읽는 쪽이 먼저 배포되어야 표시를 쓰기 시작해도 병합이 새지 않는다.",
      "scope":["server/worker/gh.js","server/worker/merge-gate.js","server/worker/merge-candidates.js","server/worker/auto-merge.js","server/worker/attach.js","server/worker/merge-queue.js","server/worker/completion-intent.js","server/worker/pr-actions.js","server/worker/pr-poller.js","server/worker/pr-observations.js","server/worker/verification-turns.js","server/worker/queue-store.js","server/worker/force/","server/worker/notify.js","server/ws/worker-handlers.js","app/data/","app/views/worker/","app/views/monitor/","app/protocol.js","app/protocol.md","docs/ui-baseline.md","docs/design-system.md","docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md","docs/superpowers/specs/2026-10-01-pr-wait-merge-shelve-design.md","docs/adr/"],
      "needs":[],"adr":[1],
      "done":"초안 PR과 병합 결정 대기 PR에 자동·일괄 병합 명령이 나가지 않는다. 카드가 이유를 보이고, 초안이 풀리거나 사용자가 결정하면 다시 진행한다. 결과를 모르는 병합 차례는 근거가 있을 때만 풀리고 같은 커밋의 재시도는 끝난다.",
      "verify":"W1~W16, 저장소 필수 검사, 배포된 커밋 확인"
    },
    {
      "name":"contract","workspace":"dotfiles","prefix":"dotfiles","base":"main","repo":"git@github.com:nakkulla/dotfiles.git",
      "title":"병합을 사용자가 결정하는 작업의 표시 키를 계약에 정하고 전달 절차가 쓰게 한다",
      "split":"계약 키의 정본과 세션 절차는 dotfiles가 소유하고 설치도 따로 한다. beads-ui가 배포된 뒤에 써야 한다.",
      "scope":["docs/contracts/workflow-state.yaml","src/shared/skills/flow/brainstorming/references/spec-document.md","src/shared/skills/flow/workflow/references/finishing.md","src/shared/skills/review/pr-finish/SKILL.md","src/shared/skills/flow/workflow/scripts/check-workflow-contract.py","tests/contracts/"],
      "needs":["worker"],"adr":[],
      "common":"C1에서 계약의 두 키를 배포된 beads-ui가 읽는지, 같은 예시 값으로 두 저장소의 판정이 같은지 확인한다.",
      "done":"계약에 표시 키와 사유 키의 형식·쓰는 주체·시점·해제가 있고, 사양 작성·PR 전달·병합 절차가 그 키를 따른다.",
      "verify":"D1~D3와 C1, 저장소 필수 검사, 설치본 확인"
    }
  ]
}
-->

## 목표

1. 초안 PR에는 병합 명령을 보내지 않는다. 카드에 이유를 보이고 PR 대기에 둔다. 초안이 풀리면 다시 병합 대상이 된다.
2. 사양에서 병합을 사용자가 결정하기로 한 작업은 PR이 PR 대기에 들어올 때 자동으로 보관한다. 자동 병합과 일괄 병합에서 빠지고 카드에 `병합 결정 대기`로 보인다.
3. 결과를 모르는 병합 차례를 근거가 있을 때 미반영으로 확정하고, 같은 커밋의 끝없는 재시도를 없앤다.

계기는 PR nakkulla/Cortex#59다. 사용자가 병합하지 않기로 하고 초안으로 둔 PR에 Worker가 병합을 시도했고, 거절된 뒤에도 재시도가 이어졌다.

용어: **차례**는 같은 원격 브랜치에 병합을 한 번에 하나씩만 보내게 하는 순번이다. **보관**은 PR을 자동·일괄 병합에서 빼 두는 상태(`merge_shelved`)다.

비목표:
- Worker가 초안을 스스로 푸는 동작(`gh pr ready`)
- Worker 알림이 나가는 채널의 복구 — UI-r7q6
- 병합으로 닫은 이슈의 종료 사유 기록 — UI-x7i3
- Cortex-4rbr와 PR #59의 상태 변경. 읽기만 한다.

## 사용자 결정 (2026-12-24)

- 초안 PR은 PR 대기에 두고 표시만 한다. 알림은 없다.
- 초안 PR에서 [머지]를 누르면 안내만 하고 병합하지 않는다.
- `병합 결정 대기` 카드는 PR 대기 목록에 펼쳐 두고 [머지] 한 번으로 보관을 풀고 그 커밋을 병합한다. [보관 해제]도 남기며, 누르면 자동 병합에 맡긴다.
- 병합을 사용자가 결정하는 작업은 PR을 올리면서 자동으로 보관한다(이슈의 추가 요청).

## 공개 사례 (2026-12-24 조회)

- 초안을 병합하지 않는다: GitHub 문서는 "Draft pull requests cannot be merged"라고 적는다([About pull requests](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/about-pull-requests)). Kodiak도 초안이면 병합하지 않는다([Features](https://kodiakhq.com/docs/features)). 두 문서에서 도구가 초안을 스스로 푸는 동작은 찾지 못했다. → 초안에는 명령을 보내지 않고 [머지]도 안내만 한다.
- 초안과 별개의 보류 표시를 둔다: Kodiak의 차단 라벨([Config](https://kodiakhq.com/docs/config-reference))과 Prow Tide의 `missingLabels`([Config](https://docs.prow.k8s.io/docs/components/core/tide/config/)). → 초안과 `병합 결정 대기`를 다른 표시로 둔다.
- 빠진 이유를 보인다: Tide의 상태는 병합 대상인지, 아니면 왜 아닌지를 적는다([PR authors](https://docs.prow.k8s.io/docs/components/core/tide/pr-authors/)). → 카드에 이유를 적고 따로 알리지 않는다.
- 조건이 다시 맞으면 돌아온다: Mergify에서 자동으로 등록된 PR은 조건이 맞는 채로 갱신되면 돌아오고, 사람이 요청한 PR은 새 요청이 필요하다([Lifecycle](https://docs.mergify.com/merge-queue/lifecycle)). → 초안이 풀리면 자동 등록으로 돌아오고, 사람의 [머지]는 끝나면 새로 눌러야 한다.

## 검증된 전제

기준: beads-ui `4d670f3f60354b7e073b4a2c84dd4bd7784e10fe`, dotfiles `620d9b3443bd7897f5be76b54a5e33153248d122`.

- PR 상세 조회는 초안 여부를 읽지 않는다 — server/worker/gh.js:215-216
- 초안이어도 GitHub은 `mergeable=MERGEABLE`, `mergeStateStatus=CLEAN`으로 답한다 — 2026-12-24 `gh pr view 59 --repo nakkulla/Cortex --json isDraft,mergeable,mergeStateStatus`(읽기만)
- 그래서 게이트와 병합 직전 확인이 초안을 통과시킨다 — server/worker/merge-gate.js:436, server/worker/pr-actions.js:5841
- GitHub은 초안 PR을 병합할 수 없다고 문서에 적고, `gh pr merge`에는 초안 사전 검사가 없다 — docs.github.com 「About pull requests」, cli/cli `pkg/cmd/pr/merge/merge.go`(2026-12-24 조회)
- 분류되지 않은 거절은 차례에 `unknown`을 남긴다 — server/worker/pr-actions.js:6053-6064
- 전송 기록이 있는 `writing` 차례는 다시 얻을 때마다 `landing_write_unconfirmed`로 끝나고, 횟수를 다 쓴 차례는 `landing_write_exhausted`로 끝난다 — server/worker/verification-turns.js:596-629
- 거절 뒤 게이트가 다시 통과하면 완료 의도는 횟수 제한 없이 `gating`으로 돌아간다 — server/worker/completion-intent.js:5997-6005. 격리된 상태 폴더에서 두 거절 사유를 각각 돌려 12단계 중 병합 시도 6번, 제외 기록 0건, 알림 0건을 확인했다. 재진입에는 사유 구분이 없어 임의의 세 번째 사유에서도 같았다.
- 차례를 쓰지 않는 병합은 분류되지 않은 거절을 그냥 거절로 돌려준다. 위 재진입과 만나면 회차마다 실제 병합 명령이 다시 나간다 — server/worker/pr-actions.js:6108-6116(코드로 읽음)
- 앞선 설계는 응답 유실과 시간 초과를 미반영의 증거로 보지 않고 원격 상태를 대조하라고 정했다 — docs/superpowers/specs/2026-12-21-shared-verification-queue-design.md:98-99, docs/superpowers/specs/2026-12-22-pr-verification-priority-design.md:101
- 공용 차례는 병합 프로세스를 모른다. 쓰기를 시작할 때 프로세스 그룹을 넘기지 않고, 상태 응답에도 쓰기 시작 시각이 없다. 그래서 서버만 죽고 `gh`가 남아도 `child_live=false`일 수 있다 — server/worker/verification-turns.js:1232-1236, dotfiles src/shell/lib/verification_resources/queue.py:1357-1363
- 강제 병합은 보내기 전에 `calling`을 남기고, 분류되지 않은 거절 뒤에도 그대로 둔다. 그동안 새 [머지]는 이전 요청에 붙고 보관은 거절된다 — server/worker/pr-actions.js:6068-6094, server/worker/force/pr-waits.js:54-66, server/worker/queue-store.js:21287-21302, :25388
- 일반 병합에는 그런 기록이 없고 확인 기한은 함수 안의 변수라 재시작하면 사라진다 — server/worker/pr-actions.js:5970-6049, server/worker/merge-queue.js:3027, :3313
- 병합이 관측된 차례를 poller가 `included`로 확정하는 자리가 이미 있다 — server/worker/pr-poller.js:659, :996
- 공용 차례 도구는 쓰기가 끝났다는 소유자의 확인(`settled`)과 함께 `absent`를 받는다 — dotfiles src/shell/lib/verification_resources/queue.py:1235-1237
- `gh api graphql`의 `isInMergeQueue`와 `autoMergeRequest`로 GitHub 쪽에 남은 병합 예약을 읽을 수 있다 — 2026-12-24 PR #59에서 `false`와 `null`을 확인
- 자동 등록·일괄 병합·수리 등록은 보관된 이슈를 뺀다 — server/worker/merge-candidates.js:252-256. 충돌한 PR은 게이트가 막아도 후보가 된다 — server/worker/merge-candidates.js:308
- poller는 PR 관측을 기록하기 전에 같은 회차에서 이슈를 읽는다 — server/worker/pr-poller.js:742, :759. 자동 등록은 관측 기록이 있어야 일어난다 — server/worker/auto-merge.js:191-197
- 관측은 poller 말고도 클릭과 병합 차례의 게이트가 기록한다 — server/worker/pr-actions.js:1934
- 보류에서 되살릴 때 서버가 보관을 함께 푼다 — server/ws/worker-handlers.js:10991-11015. 보류 중에는 보관이 병합을 막는 유일한 기록이라 [보관 해제]를 거절한다 — server/ws/worker-handlers.js:10438-10470
- [보관 해제] 요청에는 PR 주소가 없다 — server/ws/worker-handlers.js:10356-10357, :10474-10479
- 이슈를 읽지 못한 관측은 `review_receipt_undetermined`로 막힌다 — server/worker/merge-gate.js:533
- 세션이 올린 PR은 큐의 `pr_wait`에 없고 메모리 등록부에만 있다. 보관 기록은 두 경우 모두 가능하다 — server/worker/queue-store.js:25335-25412
- 사람의 [머지]는 보관을 지우고 그 PR의 그 커밋에 직접 병합을 건다 — server/worker/queue-store.js:21318. 그 전에 폐기·대화·시도를 먼저 정리한다 — server/worker/force/pr-waits.js:93-125. 이 병합은 자격 게이트가 아니라 대상 확인만 거치므로 리뷰 보류와 머지 전 검증을 넘는다 — server/worker/pr-actions.js:5036-5130
- 지금 화면은 보관된 행에 [머지]를 그리지 않는다 — app/views/worker/pr-wait-row.js:1817-1818. 누를 수 있는지도 정해진 게이트 사유에서만 참이다 — app/views/worker/pr-wait-row.js:1611-1617
- 충돌한 PR은 게이트 판정보다 먼저 충돌 해소로 보낸다 — server/worker/pr-actions.js:5460-5493
- 큐에서 빠진 완료 의도는 다음 자동 등록에서 다시 들어간다. `completed`, 같은 커밋의 `holding`, 유효한 후속 대기는 제외하고, `needs_human`은 다른 저장소 인계 사유가 풀린 경우만 되살린다 — server/worker/queue-store.js:24753-24830. 그래서 이 설계의 `gating`은 돌아오고 `needs_human`의 `retry_exhausted`는 돌아오지 않는다.
- 지금 계약에는 병합 결정 주체를 나타내는 키가 없다 — dotfiles docs/contracts/workflow-state.yaml `metadata.parent_keys`(386-514행)를 읽음
- 계약의 소비 키는 beads-ui에 읽는 코드가 있어야 검사를 통과하고, dotfiles 코드는 계약에 없는 키를 쓸 수 없다 — dotfiles src/shared/skills/flow/workflow/scripts/check-workflow-contract.py:421-430
- 생성되는 키 묶음은 `pattern`이 있는 키만 담는다. 두 키에 `pattern`을 두지 않으면 beads-ui가 고정한 사본이 바뀌지 않는다 — dotfiles scripts/render.py:150-169
- Worker 알림은 지금 Discord 전환 조건 때문에 보내지지 않는다 — server/worker/notify.js:588
- 미확인: PR #59 병합 명령이 돌려준 실제 오류 문구 — 서비스 로그에 없다. 이 설계는 문구에 기대지 않는다.
- 미확인: 실제 #59의 되풀이가 위 재현과 같은 경로였는지 — 당시 단계 기록과 모양은 맞지만 내부 사유는 남지 않았다.

## 설계

### 1. 두 가지 막힘을 게이트가 판정한다

- PR 관측에 초안 여부를 더한다. 값을 읽지 못하면 관측 오류로 다룬다.
- 게이트는 열린 PR에서 병합 가능성보다 먼저 두 가지를 본다. 초안이면 `pr_draft`, 병합 결정이 남았으면 `merge_decision_pending`이다. 둘 다면 `merge_decision_pending`이 이기고 초안 사실은 함께 싣는다.
- 자동 등록, 일괄 병합, 병합 직전 확인, 완료 의도의 재판정, 고정된 다른 저장소의 PR이 모두 이 한 판정을 쓴다. 병합 직전 확인은 GitHub과 이슈를 새로 읽는다.
- 예외는 사람의 [머지] 하나다. 화면과 사용자가 요청한 세션이 쓰는 강제 병합(`worker-force`의 `pr_wait` `merge`)은 고른 PR의 고른 커밋에 한해 `merge_decision_pending`을 넘는다. 그 클릭이 곧 사용자의 결정이다. `pr_draft`는 이 경로도 넘지 못한다.
- 이 두 사유의 PR은 충돌 상태여도 후보가 아니다. 머지 전 검증, 자동 리뷰, 충돌 해소, base 갱신도 새로 시작하지 않는다. 충돌 해소로 보내는 분기보다 이 판정이 먼저다.
- 결정: 이 두 사유는 실패가 아니다. 큐에 있던 항목은 제외 기록 없이 빠지고, 완료 의도는 끝내지 않고 `gating`에 둔다. 제외 기록은 커밋에 묶이므로, 남기면 초안이 풀려도 같은 커밋이 다시 등록되지 못한다.

### 2. 초안 PR

- 다음 관측에서 초안이 풀려 있으면 평소 자격 판정으로 돌아간다. 자동 병합이 켜진 저장소는 스스로 다시 등록한다.
- 사람의 [머지]는 첫 확인 단계에서 `pr_draft`로 끝낸다. 보관, 폐기, 대화, 시도를 정리하기 전이라 아무것도 바뀌지 않는다. GitHub의 거절은 그대로 알린다는 ADR UI-lwxx의 규칙을 따른다.
- 병합 직전 확인과 전송 사이에 초안으로 바뀔 수 있다. 명령이 분류되지 않은 이유로 거절되면 PR을 한 번 다시 읽고, 초안이면 4절의 규칙으로 미반영을 확정한다. 이미 명령을 보낸 요청이므로 `gating`이 아니라 4절의 종료로 끝낸다. 초안이 풀려도 그 커밋은 사람의 [머지]를 기다린다. 스스로 돌아오는 것은 보내기 전에 초안으로 확인된 PR뿐이다.

### 3. 병합 결정 대기

**표시.** 이슈 metadata `merge_decision=user`가 "이 작업의 병합은 사용자가 결정한다"는 뜻이다. 선택 키 `merge_decision_reason`은 병합 전에 할 일이나 이유를 한 줄로 적는다. 정본은 dotfiles 계약이다(5절). 키가 있는데 값이 `user`가 아니면 결정이 남은 것으로 본다. 모르는 값을 무시하면 되돌릴 수 없는 병합이 나가기 때문이다.

**보관하는 시점.** poller가 이슈를 읽어 표시를 확인하면 PR 관측을 기록하기 전에 보관을 쓴다. 자동 등록은 관측 기록이 있어야 하므로 등록이 보관보다 앞설 수 없다. 보관 쓰기가 실패해도 게이트가 `merge_decision_pending`으로 막는다. 관측을 기록하는 다른 경로도 같은 판정을 함께 싣고, 이 판정이 없는 관측은 자동 등록의 근거로 쓰지 않는다. Worker가 올린 PR과 세션이 올린 PR에 똑같이 적용한다.

**표시가 늦게 붙은 경우.** 이미 큐에 있으면 다음 관측에서 보관하며 큐에서 뺀다. Worker가 그 항목을 처리 중이면 빼지 않고, 병합 직전에 새로 읽은 이슈가 막는다.

**보관 기록.** 사람이 누른 보관과 구분되게 출처를 남긴다(예: `source: 'merge_decision'`). 보관이 주는 기존 효과(직렬 레인 비우기, 검증 보류, [보류로 전환])는 그대로다.

**푸는 방법.**

- [머지]: 보관을 풀고 화면에 보인 커밋을 병합한다. 기존 사람 병합 경로를 그대로 쓰므로 다른 카드의 [머지]처럼 리뷰 보류와 머지 전 검증도 넘는다. 카드의 도움말이 이를 밝힌다. 평소 검사를 거쳐 병합하려면 [보관 해제]를 쓴다. 요청이 살아 있는 동안은 다시 보관하지 않는다. 병합 없이 끝나면(충돌, 새 커밋, 취소, GitHub 거절) 다음 관측에서 다시 `병합 결정 대기`가 되고 실패 사유를 함께 보인다.
- [보관 해제]: "이 PR은 자동 병합에 맡긴다"는 결정을 PR 주소와 함께 큐에 남긴다(예: `merge_released`). 요청은 누른 카드의 PR 주소를 싣고, 서버는 저장 직전에 현재 PR과 같을 때만 기록한다. 다르거나 주소가 없으면 `target_changed`로 답하고 아무것도 바꾸지 않는다. 이 기록이 있으면 새 커밋이 올라와도 다시 보관하지 않는다. PR 주소가 바뀌면 새 결정을 기다린다. 기록은 PR 대기를 떠날 때 보관 기록과 같은 규칙으로 지운다. 사람이 누른 것만 결정으로 본다. 보류에서 되살리며 풀리는 보관은 결정이 아니어서 다음 관측에서 다시 `병합 결정 대기`가 된다.
- 세션에 요청: 사용자가 병합을 요청한 세션이 병합하면 poller가 병합을 관측해 평소처럼 정리한다.
- 표시 제거: 이슈에서 키를 지우면 다음 관측에서 이 출처의 보관만 풀린다. 사람이 누른 보관은 그대로다. [보관 해제]와 같은 보호를 쓴다. 이슈가 보류 중이거나 상태를 읽지 못하거나 보류 전환이 진행 중이면 풀지 않고, 되살린 뒤 다시 판정한다.

### 4. 보낸 병합 명령의 기록과 끝

**전송 기록.**

- 결정: 모든 병합 명령은 보내기 전에 전송 기록을 큐에 저장한다. 강제 병합의 `calling`이 하던 일을 일반 병합에도 두는 것이며, 차례를 쓰는지와 상관없다. 저장하지 못하면 보내지 않는다.
- 기록에는 요청, PR 주소, 커밋, base 브랜치, 보낸 시각, 확인 기한(기본 30분), 명령 프로세스의 신원(번호와 시작 시각), 종료 결과를 둔다. 신원과 종료 결과는 아는 즉시 덧붙인다. 충돌이나 인증처럼 이미 분류되는 거절은 지금처럼 바로 정산하고 기록도 닫는다.
- 기록이 열려 있는 PR에는 새 병합 명령을 보내지 않는다. 재시작이나 연결 대기에서 돌아오면 게이트보다 먼저 결과를 확인한다. 기한은 저장한 값을 쓰고 다시 세지 않는다.

**미반영 확정.**

- 결정: PR이 열려 있다는 사실만으로는 확정하지 않는다. 명령이 끝났고, 그 PR이 같은 커밋으로 열려 있으며, 다음 중 하나일 때만 확정한다.
  1. 명령이 끝난 뒤에 읽은 PR이 초안이다. GitHub은 초안을 병합하지 않는다.
  2. 확인 기한이 지났고, GitHub에 병합 대기열 항목과 자동 병합 예약이 모두 없다.
- 명령이 끝났다는 근거는 저장된 종료 결과이거나, 저장된 신원의 프로세스가 더는 없다는 확인이다. 공용 차례의 `child_live`는 쓰지 않는다. 서버만 죽고 `gh`가 살아 있으면 끝난 것이 아니다.
- 근거를 읽지 못하면 확정하지 않고 다음 관측에서 다시 본다. 이전 판본이 남긴 차례와 `calling`처럼 근거가 없는 기록은 자동으로 풀지 않는다. 카드에 사유를 보이고 사람이 푼다.
  - 공용 차례가 있으면 지금처럼 사용자가 요청한 세션이 `force-release`로 차례를 정리한다. Worker는 그 차례가 `not_landed`로 끝난 것을 읽으면 남은 전송 기록과 `calling`도 아래와 같이 정산한다.
  - 공용 차례가 없으면 확인 기한이 지난 뒤 사람의 새 [머지]가 그 기록을 대신한다. 같은 PR의 같은 커밋이라 두 번 병합되지 않는다.
- 확정은 병합이 관측된 차례를 `included`로 정리하는 poller 자리의 짝으로 둔다. 게이트가 막아 차례를 다시 얻지 않는 PR에서도 풀린다. 공용 차례를 `absent`로 바꾼 다음, 전송 기록을 닫고 강제 병합의 `calling`을 실패로 바꾸고 아래 종료를 남기는 일을 한 번의 큐 저장으로 한다. 중간에 멈추면 다음 관측이 같은 순서로 이어 간다.
- 확정되면 같은 브랜치의 다른 PR이 차례를 얻고, 사람은 새 [머지]를 누를 수 있다. 병합이 확인되면 기존 병합 뒤 단계로 간다.

**재시도의 끝.** 거절 뒤 같은 커밋의 재시도는 사유와 상관없이 끝이 있다.

- 결정: 명령을 보낸 뒤 미반영이 확정된 요청과 `landing_write_exhausted`는 바로 끝낸다. 초안이 풀리거나 재시작해도 그 커밋을 자동으로 다시 등록하지 않는다.
- 결정: 명령을 보내기 전의 거절은 완료 의도와 커밋마다 기한 하나를 둔다. 첫 거절 때 시작하고, 사유가 바뀌어도 다시 세지 않는다. 회차마다 뒤 항목에 차례를 넘기고, 30분이 지나면 마지막 사유로 끝낸다. 기한은 저장해 재시작 뒤에도 잇는다.
- GitHub 연결 대기, 리뷰와 공유 사양 대기, 초안과 결정 대기는 각자의 규칙으로 기다린다. 그동안은 이 기한을 멈추고, 돌아오면 남은 시간부터 잇는다.
- 끝난 완료 의도는 `needs_human`의 `retry_exhausted:<사유>`다. 완료 의도가 없는 항목은 기존처럼 커밋에 묶인 제외 기록을 남긴다. 카드는 사유를 보이고 [머지]를 둔다. 알림과 실패 대화는 기존 규칙을 따른다.

### 5. 계약과 절차 (dotfiles)

- `metadata.parent_keys`에 `merge_decision: {enum: [user]}`와 `merge_decision_reason`(`format`으로 적는 비지 않은 한 줄)을 더하고 소비 키 목록에도 넣는다. `pattern`은 두지 않아 생성물과 beads-ui의 고정 사본이 바뀌지 않는다.
- 사양은 고정된 한 줄 `병합 결정: 사용자 — <이유>`로 적는다. 전달 절차는 산문을 해석하지 않고 이 줄의 유무와 키를 대조한다.
- 쓰는 주체와 시점: 사양이 병합을 사용자 결정으로 두면 사양을 쓴 세션이 사양 리뷰 통과를 기록한 뒤 구현 진입을 묻기 전에 쓰고 다시 읽는다. 공유 사양은 해당하는 작업의 이슈마다 쓴다. 구현 중에 사용자가 정하면 그 세션이 쓴다. PR이 없는 `quick_fix`에는 쓰지 않는다.
- PR 전달 절차는 `pr_url`과 `resolved`를 쓰기 전에 그 줄과 키가 맞는지 확인하고, 빠졌으면 먼저 쓴다.
- 사양 작성 지침은 병합을 멈추는 장치로 초안 PR 대신 이 키를 쓰라고 안내한다. 초안은 "아직 끝나지 않은 PR"에만 쓴다.
- 병합 절차(`pr-finish`)에서는 사용자가 그 PR의 병합을 요청한 것이 결정이다. 사유가 있으면 병합 전에 그 일을 확인한다. 초안이면 `gh pr ready`는 사용자가 요청한 세션이 한다.
- 키를 지우는 것은 사용자가 지시했을 때만이다. 병합된 뒤에는 기록으로 남긴다.
- 순서: beads-ui가 먼저 배포된다. 반대로 하면 세션이 초안 대신 키를 쓰는데 Worker가 아직 읽지 않아 PR이 자동 병합될 수 있다. 계약 검사기도 소비 키를 읽는 코드가 먼저 있기를 요구한다. 정의는 여전히 dotfiles 작업이 하고, 키를 쓰는 이슈가 없는 동안 beads-ui는 아무것도 표시하지 않으므로 ADR UI-qjiq와 어긋나지 않는다.

### 6. 화면과 알림

두 탭이 같은 재료와 문구를 쓴다. 슬롯은 2026-08-25 카드 문법을 따르고 같은 변경에서 `정정(UI-yvny)`을 더한다. 보관 카드에는 [머지]가 없고 `보관 N`에만 있다고 적은 2026-10-01 보관 사양 3.4절에도 같은 정정을 더한다.

| 상태 | 슬롯 1 | 슬롯 3 | 슬롯 6 |
| --- | --- | --- | --- |
| 초안 | `초안 PR` | `GitHub에서 초안을 풀면 다시 병합 대상이 됩니다` | 기존 [머지]·[보관] |
| 병합 결정 대기 | `병합 결정 대기` | 사유, 초안 여부, 마지막 병합 실패 사유 중 있는 것 | [머지]·[보관 해제]·기존 [보류로 전환] |

- `병합 결정 대기` 카드는 PR 대기 목록에 두고 접힌 `보관 N`에 넣지 않는다. 사람이 누른 보관은 지금처럼 `보관 N`에 있다.
- 레인 개수의 `대기`에는 넣고 `보관`에는 넣지 않는다. `자동 머지 N`과 `일괄 머지` 개수에서는 초안과 함께 뺀다.
- 초안에서 [머지]를 누른 결과는 `초안 PR이라 병합하지 않았습니다. GitHub에서 초안을 풀면 다시 병합 대상이 됩니다`와 PR 링크다.
- 두 상태 모두 경고 색을 쓰지 않는다. 실패가 아니라 기다리는 상태다.
- 알림을 새로 만들지 않는다. 기존 PR 제출 알림에 `병합 결정 대기`와 사유만 덧붙인다. 전송 여부와 채널은 UI-r7q6이 정한다.

### 7. 실패와 중단

- 서버 재시작: 보관과 해제 기록은 큐에 남는다. 첫 관측 전에는 관측이 없어 자동 등록이 일어나지 않는다.
- 이전 판본으로 되돌리면 출처를 모르는 서버가 보관 기록을 사람의 보관으로 읽는다. 병합은 여전히 막힌다.
- GitHub이나 이슈를 읽지 못하면 기존 연결 대기와 `review_receipt_undetermined`로 막히고, 다른 PR은 진행한다.
- 한 PR이 초안이나 결정 대기로 머물러도 큐의 뒤 항목과 같은 브랜치의 다른 PR은 진행한다.
- 이전 판본으로 되돌리면 서버가 새 전송 기록을 읽지 못한다. 그때는 지금처럼 공용 차례의 `writing`이 다음 명령을 막는다.

## 수용 기준과 시험

각 새 시험은 기준 커밋에서 실패해야 한다. 이유를 괄호에 적는다. 모두 격리된 시험 자료를 쓴다.

beads-ui:
- **W1** 초안 PR은 자동 등록과 일괄 병합 후보에 없다. 충돌 중이어도 같다 — `merge-candidates.test.js`, `auto-merge.test.js` (지금은 후보가 된다)
- **W2** 큐에 든 뒤 초안이 된 PR은 병합 명령 없이 빠지고 제외 기록이 없다. 충돌 중이면 해소 세션도 열리지 않는다. 일반 항목과 완료 의도 항목 모두 — `merge-queue.test.js`, `completion-intent.test.js` (지금은 명령을 보낸다)
- **W3** 보내기 전에 초안으로 확인된 PR은 같은 커밋에서 초안이 풀리면 다시 등록된다. 보낸 뒤 초안으로 미반영이 확정된 커밋은 초안이 풀리고 재시작해도 등록되지 않고 새 [머지]만 받는다 — `auto-merge.test.js`, `queue-store.test.js` (두 상태가 없다)
- **W4** 초안에서 사람의 [머지]는 `pr_draft`로 끝나고 보관·대화·시도·폐기 기록이 그대로다 — `force/pr-waits.test.js` (지금은 정리하고 명령을 보낸다)
- **W5** 표시가 있는 PR은 첫 관측부터 보관되고, 그 회차와 다음 회차에 큐에 들어가지 않는다. Worker PR과 세션 PR 모두 — `pr-poller.test.js`, `auto-merge.test.js` (표시를 읽지 않는다)
- **W6** 보관 쓰기가 실패하거나 처리 중에 표시가 붙어도 병합 직전 확인이 막는다. 판정이 없는 관측으로는 등록되지 않는다 — `pr-actions.test.js`, `merge-candidates.test.js` (같은 이유)
- **W7** [머지]는 결정 대기를 넘어 보관을 풀고 고른 커밋만 병합하며, 살아 있는 동안 다시 보관되지 않는다. 결과 불명인 동안 새 [머지]는 명령을 더 보내지 않는다. 미반영이 확정되면 강제 요청이 실패로 끝나고 다시 `병합 결정 대기`가 되며 새 [머지]가 새 요청을 연다 — `force/pr-waits.test.js`, `pr-poller.test.js` (표시를 읽지 않고 `calling`이 남는다)
- **W8** [보관 해제] 뒤에는 재시작과 새 커밋에도 다시 보관되지 않는다. PR 주소가 바뀌면 다시 보관된다. 누른 뒤 저장 전에 PR이 바뀌거나 주소가 없는 요청은 `target_changed`다 — `queue-store.test.js`, `pr-poller.test.js`, `worker-handlers` 시험 (해제 기록과 주소 대조가 없다)
- **W9** 키를 지우면 이 출처의 보관만 풀리고 사람의 보관은 남는다. 모르는 값은 결정이 남은 것으로 본다. 보류했다 되살린 PR은 다시 `병합 결정 대기`다. 보류 중이거나 상태를 읽지 못할 때 키를 지워도 보관은 풀리지 않는다 — `pr-poller.test.js`, `worker-bead-defer.test.js` (같은 이유)
- **W10** 명령이 끝난 뒤 초안으로 읽힌 `writing` 차례는 `absent`가 되고 같은 브랜치의 다른 PR이 차례를 얻는다. 재시작 뒤에도 같다. 서버만 죽고 명령 프로세스가 살아 있으면 풀지 않고, 끝난 뒤 푼다 — `verification-turns.test.js`, `verification-queue.integration.test.js` (지금은 풀리지 않는다)
- **W11** 초안이 아닌 `writing` 차례는 기한이 지나고 병합 대기열과 자동 병합 예약이 모두 없을 때만 풀린다. 기한 전, 예약이 있을 때, 읽기 실패, 다른 커밋, 근거 없는 이전 기록은 그대로 둔다 — `verification-turns.test.js` (첫 경우가 풀리지 않는다. 나머지는 보존 확인)
- **W12** 미반영이 확정된 요청과 `landing_write_exhausted`는 게이트가 통과해도 한 번에 `retry_exhausted`로 끝나고 뒤 항목이 진행한다. 정산 도중 멈춰도 다음 관측이 마친다. 세션이 `not_landed`로 정리한 차례는 남은 큐 기록도 정산되고, 차례 없는 기록은 기한 뒤 새 [머지]로 대신한다 — `completion-intent.test.js`, `queue-store.test.js` (지금은 끝없이 돈다)
- **W13** 두 탭의 카드가 6절의 표, 위치, 개수, 문구를 따른다 — `pr-wait-row.test.js`, `card-parity.test.js`, `pr-counts` 시험 (문구와 상태가 없다)
- **W14** 같은 요청의 병합 명령은 차례를 쓰지 않아도 한 번만 나간다. 응답을 잃고 바로 재시작한 경우와 연결 대기에서 돌아온 경우를 포함하며, 기한은 처음 값을 쓴다. 전송 기록을 저장하지 못하면 보내지 않는다 — `pr-actions.test.js`, `merge-queue.test.js` (지금은 다시 나간다)
- **W15** 명령 전의 거절이 이어지면 뒤 항목이 진행하고 30분 뒤 끝난다. 두 사유가 번갈아 나와도, 재시작해도 기한은 하나다. 따로 기다린 시간은 빼고 센다. 커밋이 바뀌면 새로 센다 — `completion-intent.test.js`, `merge-queue.test.js` (끝나지 않는다)
- **W16** 표시도 초안도 아닌 PR의 자동 등록·병합·보관·해제가 그대로다 — 기존 시험 (보존 확인)

dotfiles:
- **D1** 계약에 두 키와 소비 목록이 있고 검사기가 빠진 쪽을 잡는다 — `tests/contracts/test_workflow_contract.py` (키가 없다)
- **D2** PR 전달·사양 작성·병합 절차가 키의 쓰기, 확인, 초안과의 구분을 한 곳씩 담고 나머지는 가리킨다 — `tests/contracts/test_finish_contract.py` (문구가 없다)
- **D3** 지침 분량 검사와 기존 계약 검사가 통과한다 — `tests/contracts/test_instruction_budgets.py` (보존 확인)

공통:
- **C1** beads-ui가 배포된 뒤 `check-workflow-contract.py --beads-ui-root <배포된 체크아웃>`이 통과한다. 결정 있음·사유 있음·모르는 값·키 없음 예시를 계약의 형식과 beads-ui의 판정에 각각 넣어 결과를 대조한다 — `contract` 작업이 맡는다 (키를 읽는 코드와 계약이 없다)

## 착지 뒤 확인

1. beads-ui 배포(저장소 `[deploy]`, Worker): 공유 서버의 상태 응답이 병합 커밋을 가리키는지 본다. 대기열 조회 응답이 정상이고 기존 보관 기록이 그대로인지 읽기만으로 확인한다.
2. dotfiles 설치(저장소 `[deploy]`, Worker): 1번이 끝난 뒤 진행한다. 설치본 계약에 두 키가 있는지 확인하고 C1을 실행한다.

중단되면 배포된 커밋과 설치본을 읽어 끝나지 않은 번호부터 잇는다. 실제 초안 PR로 시험하지 않는다.

## 결정 (ADR 후보)

- 전제: ADR UI-lwxx — 사람의 조작은 내부 보류를 넘고 GitHub의 거절은 사유로 답한다. 초안은 GitHub의 거절로 다루고, 결정 대기는 내부 보류로 보아 [머지]가 푼다.
- 전제: ADR UI-qjiq — 계약 키의 정의자는 dotfiles다. 이 사양은 dotfiles 작업에 정의를 두고 beads-ui는 읽기만 한다. 키가 없으면 아무것도 표시하지 않는다.
- 전제: ADR UI-wgnb — 리뷰 보류 행의 자동 리뷰는 그대로이며 초안과 결정 대기 행에는 시작하지 않는다.
- 병합을 사용자가 결정하는 작업은 초안 PR이 아니라 이슈의 계약 키로 표시하고, Worker는 그 PR을 보관한 채 사람의 결정을 기다린다. 되돌리려면 dotfiles 계약과 사양·전달·병합 절차, beads-ui의 게이트·보관·화면을 함께 바꿔야 한다. 초안이라는 GitHub의 표시가 이미 있어 별도 키를 두는 이유는 맥락 없이 알기 어렵다. 대안은 초안 상태만 쓰는 것이었으나 "덜 끝남"과 "사용자 결정 대기"를 구분하지 못하고 병합 때 초안을 푸는 단계가 더 필요하다. GitHub 라벨은 저장소마다 만들어야 하고 이슈에서 보이지 않는다. 두 저장소에 걸친 선택이라 한쪽 코드에만 이유를 둘 수 없다. `summary`: "병합을 사용자가 결정하는 작업은 초안 PR이 아니라 이슈의 계약 키로 표시하고 Worker는 그 PR을 보관한 채 사람의 병합이나 보관 해제를 기다린다" → ADR
- 병합 명령마다 전송 기록을 먼저 남기고, 명령 종료와 GitHub 관측이 함께 있을 때만 미반영을 확정한다 — 넷째 조건 불충족: 이유를 판정 코드의 주석으로 남길 수 있다 → ADR 아님
- 키 이름, 카드 문구와 위치, 개수 집계, 배포 순서 — 기본 제외(키 이름, 화면 배치, 절차) → ADR 아님

## 겹침과 순서

- UI-ppym(완료, `550c95c4`)과 UI-laef(완료, `1aca3779`)는 기준 커밋에 들어 있다. 이 설계는 그 위에서 확인했다.
- UI-x7i3(열림, 사양 있음)은 `pr-actions.js`와 `verification-turns.js`가 겹친다. 종료 사유와 검사 분류라 전제는 겹치지 않는다.
- UI-kbv2(열림, 사양 있음)는 `server/worker/`, 두 탭 화면, 카드 문법 사양이 겹친다. 이어하기 조작이라 전제는 겹치지 않는다.
- UI-bzom(열림)은 `server/worker/`가 겹친다. 검증 자리 배정이라 전제는 겹치지 않는다.
- UI-ntsg, UI-eliy, UI-su2v, UI-sf9i(모두 열림, 사양 있음)는 `queue-store.js`, 두 탭 화면, `notify.js`, `protocol.md` 가운데 일부가 겹친다. 후속 자동화, 검증 자리 한도, 창 조작, 유지보수 알림이라 결정이 부딪히지 않는다.
- 어느 것도 선행이 아니다. 나중에 반영하는 쪽이 최신 기준에 맞춘다.
