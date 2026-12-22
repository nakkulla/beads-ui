---
scope:
  - app/protocol.js
  - app/protocol.md
  - app/views/worker/
  - app/views/monitor/
  - app/styles.css
  - server/ws/
  - server/worker/
  - docs/adr/
  - docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md
  - docs/superpowers/specs/2026-09-02-worker-operation-surface-unify-design.md
  - docs/superpowers/specs/2026-11-19-direct-session-finish-button-design.md
  - docs/superpowers/specs/2026-12-17-closed-session-worker-handoff-button-design.md
---

# 같은 대화로 이어가고 Claude·Codex·agy에 마무리를 요청한다 (UI-kbv2)

<!-- shared-spec-v1
{
  "original": "cards", "plan": null,
  "tasks": [
    {
      "name": "hub", "workspace": "dotfiles", "prefix": "dotfiles",
      "repo": "git@github.com:nakkulla/dotfiles.git", "base": "main",
      "title": "세 실행기의 같은 대화를 복원하고 직접 세션 마감 지시를 한 번만 전달한다",
      "scope": ["docs/contracts/session-hub-v1.md", "src/shell/lib/session_hub/", "src/shell/config/herdr/config.toml", "tests/session_hub/"],
      "split": "현재 운영 창의 조회·복원·입력과 Herdr 그룹 설정은 dotfiles가 설치한다. 카드가 쓸 공개 명령을 먼저 배포한다.",
      "needs": [], "adr": [],
      "done": "세 실행기의 직접 세션에 대해 원래 창 선택, 같은 대화 복원과 마감 요청을 지원하고 창 분류와 실행 권한을 분리한다.",
      "verify": "H1~H3, scripts/run-tests.sh --tier required 및 설치본 확인"
    },
    {
      "name": "cards", "workspace": "beads-ui", "prefix": "UI",
      "repo": "git@github.com:nakkulla/beads-ui.git", "base": "main",
      "title": "직접 세션과 Worker 카드에 이어하기 하나를 두고 세 실행기의 마무리를 지원한다",
      "scope": ["app/protocol.js", "app/protocol.md", "app/views/worker/", "app/views/monitor/", "app/styles.css", "server/ws/", "server/worker/", "docs/adr/", "docs/superpowers/specs/2026-08-25-card-header-grammar-unify-design.md", "docs/superpowers/specs/2026-09-02-worker-operation-surface-unify-design.md", "docs/superpowers/specs/2026-11-19-direct-session-finish-button-design.md", "docs/superpowers/specs/2026-12-17-closed-session-worker-handoff-button-design.md"],
      "split": "beads-ui가 작업의 현재 대화와 실행 권한을 확인하고 Worker·모니터에 동일한 조작을 제공한다.",
      "needs": ["hub"], "adr": [1],
      "done": "열린 창에는 즉시 돌아가고 닫힌 대화는 worker에 복원한다. 복귀로 자동 실행을 시작하지 않으며 마무리는 확인받은 이슈에만 보낸다.",
      "verify": "B1~B6 및 저장소 전체 검사",
      "common": "설치된 허브의 공개 규약과 격리된 세 실행기에서 두 화면의 클릭부터 창·대화 식별, 전송 수와 이슈 상태까지 대조한다."
    }
  ]
}
-->

## 목표

직접 작업하던 대화든 Worker가 연 대화든 사용자는 **이어하기** 한 번으로 돌아간다. 허브와 워커 어디에 있는지, 누가 다음 작업을 맡을지 고르지 않는다. 창이 열려 있으면 원래 위치로 가고, 닫혔으면 같은 실행기와 대화로 Herdr의 `worker` 그룹에 연다.

직접 세션의 **마무리**는 Claude·Codex·agy 모두 지원한다. 마지막 명령이 끝났다는 표시와 이슈를 마감했다는 결과를 구분한다. 사용자가 직접 실행을 선택한 작업은 기존 승인과 검증 절차에 따라 그 세션에서 PR까지 진행할 수 있다. 직접 반영하는 `quick_fix`도 기존 절차를 이어간다. 대기열에 다시 넣을 필요가 없다.

비목표:

- 기존 사례 `hermes-ops-rpr`과 `dotfiles-zjvbz`의 상태 변경, 대화 재실행, 실결제 및 시험 메시지 발송은 하지 않는다.
- 보류 뒤 사람의 새 답을 판별하는 규칙과 Discord 운영 전환은 [UI-rkhm](2026-12-22-worker-hold-reentry-design.md)이 맡는다. 11시 9분에 클릭 기록이 없었던 원인은 확정하지 않는다.
- Hermes 자체 대화, 다른 기기에만 있는 세션, 구현·머지·배포 승인, 자동 재시도 정책과 Worker 인계 자격은 넓히지 않는다. Hermes가 열어 준 로컬 코드 세션은 실제 실행기로 판정한다.

## 검증된 전제

- 기준은 beads-ui `bc3754aafd3a1f6956702bd07019def76c306017`, dotfiles `9ef9bc44b4ac5f5fb729f8cdc21e4ef5029c96c6`이다 — 각 저장소에서 `git rev-parse HEAD`, `git remote get-url --push origin`
- 직접 세션의 기록 버튼은 대화 기록을 보여 주고 마감 지시의 화면과 서버는 로컬 Claude만 허용한다. 서버는 이슈와 현재 대화, 작업 경로를 대조한다 — app/views/worker/running-grid.js:1537, app/views/worker/tile-resolve.js:152, server/ws/worker-handlers.session-finish.js:159, server/ws/worker-handlers.session-finish.js:235
- 일반 전송은 Codex·agy 입력을 거절한다. 별도의 중계 경로에는 각 실행기용 입력 확인이 있다. 설치된 일반 전송 코드가 dotfiles와 일치한다 — dotfiles/src/shell/lib/session_hub/claude.py:913, dotfiles/src/shell/lib/session_hub/codex_adapter.py:469, dotfiles/src/shell/lib/session_hub/agy_adapter.py:411, `cmp`로 설치본과 대조, `session-hub capabilities`
- 같은 대화에 복귀하는 실행기별 인자가 있고, 세션 허브는 창 표지와 창을 띄울 작업공간을 별도로 받는다. Herdr의 두 그룹은 창 표지로 나뉜다 — server/worker/session-ref.js:469, server/worker/tmux-launcher.js:1413, dotfiles/src/shell/lib/session_hub/launch.py:629, dotfiles/src/shell/config/herdr/config.toml:119, 설치한 `~/.config/herdr/config.toml`의 두 그룹 대조
- 일반 로컬 Worker의 창 사용과 보류 중 유지 여부는 판정이 다르다. 창을 쓰지 않는 인계 경로도 있다 — `bdui-shared status`의 `BDUI_LOCAL_WORKER_TRANSPORT`, server/worker/scheduler.js:29329, server/worker/scheduler.js:30534, app/views/worker/tile-resolve.js:778
- 직접 세션 인계는 작업 폴더를 처리하고 이슈를 열어 대기열에 넣는다. 기존 대화에서 갈라지거나 새 대화를 열 수도 있다 — server/ws/worker-handlers.session-handoff.js:245, server/worker/scheduler.js:28074, server/worker/scheduler.js:28413
- 사전 확인과 화면 판본 충돌은 클릭 이력을 쓰기 전에 반환할 수 있다. 기록만으로 사용자 입력 여부를 판정할 수 없다 — server/ws/worker-handlers.js:11463, server/ws/worker-handlers.js:11831
- 기존 보류 사례는 대화 복원 뒤 새 답 없이 보류가 재발행됐다. 일반 직접 세션은 해당 사양에서 제외한다 — docs/superpowers/specs/2026-12-22-worker-hold-reentry-design.md:23, docs/superpowers/specs/2026-12-22-worker-hold-reentry-design.md:29, `bd show UI-rkhm --json`과 Worker 이력 대조
- 운영 경로는 현재 dotfiles가 맡는다. 별도 저장소 전환 직전까지 반영된 변경은 인수판과 실제 소비자에서 대조한다 — dotfiles/docs/contracts/session-hub-v1.md:3, dotfiles/docs/superpowers/specs/2026-12-15-session-hub-repository-design.md:93, dotfiles/docs/superpowers/specs/2026-12-15-session-hub-repository-design.md:118, `bd show dotfiles-bhmh9 --json`

## 반영 순서

1. 이 설계의 `hub` 작업은 dotfiles의 `main`에서 구현·배포한다. 공유 작업을 등록한 직후 dotfiles-bhmh9의 최종 운영 전환이 이 `hub` 작업을 기다리도록 `blocks`를 등록하고 방향을 확인한다. 독립 저장소의 인수판이 새 공개 명령을 보존하는 검증은 기존 이전 사양 93·118행을 따른다. 인수 작업과 소비자 변경은 이 설계의 허브 구현을 대신하지 않는다.
2. 보류 뒤 새 답을 기다리는 UI-rkhm은 `hub`와 독립적으로 진행한다. 카드 작업 UI-kbv2는 UI-rkhm과 `hub`가 모두 반영된 뒤 시작한다. 두 선행은 각각 보류 처리와 세 실행기 제어를 제공한다. 등록 확인 때 UI-kbv2의 두 선행 관계를 대조한다.

## 카드에서 하는 일

| 조작 | 열려 있을 때 | 창과 원래 실행이 모두 끝났을 때 |
| --- | --- | --- |
| 이어하기 | 실행 중이거나 답을 기다리는 그 창으로 이동한다. 입력 중인 글과 질문을 유지한다. | Worker가 창을 여는 위치에 같은 대화를 한 번 복원하고 그 창을 선택한다. 대화를 새로 만들지 않는다. |
| 마무리 | 한 번 확인받고 해당 이슈의 마감 지시만 보낸다. | 같은 대화를 복원하고 확인한 지시만 한 번 보낸다. 별도 이어하기 클릭은 필요 없다. |
| ▤ 세션 | 기록을 읽는다. | 기록을 읽는다. |

- Worker와 모니터의 같은 카드에서 기존 `세션에서 이어가기`·`워커로 이어가기` 쌍을 없앤다. 직접 세션 하단은 **이어하기 · 마무리 · ⋯** 순서다. Worker 카드도 대화에 돌아갈 때 **이어하기** 하나를 쓴다. 별도 조작이 없는 카드는 메뉴를 생략한다. 기존 기록 보기와 칩의 의미는 유지한다. `명령 실행 · 완료`는 마지막 명령의 결과이며 이어하기나 이슈 마감 여부를 결정하지 않는다.
- `⋯`의 접근성 이름은 ‘다른 작업’이다. 기존 자격이 있는 경우에만 직접 세션의 ‘Worker에 넘기기’, 작업의 ‘자동 실행으로 전환’, ‘Worker에 작업 재개 요청’ 등 실제 효과에 맞는 항목을 제공한다. 작업을 넘기면 폴더·대기열·실행 방식이 달라질 수 있음을 누르기 전에 알린다. 기존 확인 절차를 지킨다. 새 대화·다른 실행기 선택도 기존에 가능한 곳에서 유지한다.
- 일시정지 해제, 배포·정리·폐기 재시도, PR 머지처럼 별도 결과를 내는 조작의 이름과 확인은 유지한다. 기존 짝 중 이런 조작이 ‘워커로 이어가기’로 표시됐다면 실제 동작을 알 수 있는 이름으로 제공한다. 자동 실행과 복귀를 같은 버튼에 연결하지 않는다.
- 카드 공용 배치 문서 §2·§5.1과 조작 표 §3.2를 먼저 갱신한다. 하단 6번 줄에서 `.op-btn`을 쓰고 중복되는 머리줄 이어하기를 없앤다. 한 줄 카드의 기존 조작 위치에는 같은 조작을 한 번만 그린다. `tileResolveFields`가 복귀와 추가 메뉴를, `sessionFinishFields`가 마무리를 결정한다. 메뉴는 키보드와 터치로 열 수 있고 닫으면 원래 버튼에 초점이 돌아간다.

## 같은 대화를 찾는 순서

1. 화면은 저장소, 이슈, 사용자가 본 실행 또는 현재 세션 참조와 요청 식별자를 보낸다. 서버가 이슈와 최신 대기열을 다시 읽어 대상을 결정한다. 직접 세션은 실행 중인 이슈의 마지막 유효 참조, Worker는 그 작업과 연결된 현재 실행·문의 기록을 사용한다. 사용자 화면과 다르거나 인계 단계가 남아 있으면 최신 상태와 가능한 조작을 표시한다. 다른 대화로 조용히 바꾸지 않는다.
2. 세션 허브가 `hub`·`worker`를 포함한 현재 창에서 같은 대화를 찾는다. 표시 이름이나 이슈 번호만 같은 창을 고르지 않는다. 실행기·세션 ID·실제 저장소·작업 폴더와 현재 프로세스의 연결을 확인한다. 한 창이 여러 표지로 보이면 한 번만 센다. 작업의 담당 실행이 달라졌으면 새 창을 열지 않는다.
3. 살아 있는 대상은 그 자리에서 선택한다. 입력 권한이 없어도 창 선택이 허용되는 경우에는 이동할 수 있다. 작성 중인 글, 질문·권한 창, 실행 중인 턴을 건드리지 않는다. 선택 실패를 종료로 처리하지 않는다.
4. 원래 창과 실행의 종료가 확인되면 같은 세션을 한 번 복원한다. 실행기, 계정 연결, 작업 폴더와 기존 승인 범위를 유지한다. 창 개설 중이면 기존 요청의 결과를 확인한다. 다른 작업의 같은 저장소 창은 막지 않는다. 여러 대상이 충돌하거나 프로세스가 남았거나 계정·작업 폴더를 확인할 수 없으면 해당 사유를 표시한다. 새 대화, 복제, 계정 변경, 대기열 등록으로 대체하지 않는다.
5. 복원한 창과 실행기가 같은 대화에 연결됐음을 확인하고 선택한다. 직접 세션은 사용자 입력을 기다린다. Worker의 원래 질문은 아래 복귀 규칙을 따른다. 이미 열린 창을 `hub`에서 옮기거나 닫지 않는다. 닫혔다가 복원한 창만 `worker` 그룹에 모은다.

### Worker가 맡은 작업

- 기존 문의와 실패 대화, 세션 레인, 일시정지 및 승인 대기는 원래 실행에 연결한다. 살아 있는 창의 선택이나 대화 복귀만으로 실행 자리를 다시 얻거나 일시정지를 풀거나 질문에 답하지 않는다. 결과 없이 닫힌 `session_exited`도 대화 복귀와 명령 실행을 분리한다. 원래 작업이 멈춘 상태에서 복원한 창을 Worker가 추적한다. 기존의 같은 세션 작업 재개는 ‘다른 작업’에서 선택할 수 있다. 일시정지 중에는 유효한 답을 받아도 명시적 재개를 기다린다. 그 밖에는 기존에 진행을 허용하는 답이나 재개 요청 뒤에만 작업을 잇는다. 이미 처리한 명령을 재전송하지 않는다.
- [UI-rkhm의 보류와 수동 이어가기](2026-12-22-worker-hold-reentry-design.md#보류와-수동-이어가기)를 같은 진입점으로 연결한다. 아직 답하지 않은 질문은 그대로 보여 준다. 보류한 질문은 그 규칙에 따라 다시 묻고, 사람이 새로 답할 때까지 이전 보류로 다시 닫거나 작업을 시작하지 않는다. 복원 안내와 마감 지시는 새 답으로 쓰지 않는다. 답을 받으면 기존 승인·담당·자리 확인을 거친다.
- UI-rkhm이 보류 회차 판독과 운영 전환을 먼저 맡는다. 그 뒤 UI-kbv2가 ‘보류와 수동 이어가기’ 2항의 두 버튼을 기본 이어하기와 추가 메뉴로 바꾼다. 새 답 판정과 인계 자격은 그대로 적용하고 구형 문의도 그 경로로 복원한다. UI-kbv2는 두 화면의 조작과 이어지는 결과를 함께 확인한다.
- 외부 작업 완료·정리 실패·공유 배포 등에서 원래 대화가 없고 별도 해소 대화나 새 실행이 필요하면 그 동작을 명시한 기존 선택을 유지한다. 원래 세션으로 돌아간다고 표시한 채 새 실행을 만들지 않는다. 기존 별도 검토·선택 절차는 그 절차가 필요한 실행에 적용한다.

## 두 저장소의 연결

### dotfiles가 제공하는 세션 허브

- 결정: `session-hub` v1에 로컬 전용 `direct` 명령과 `continue`, `finish`, `status` 하위 작업을 추가한다. `capabilities`의 `operations`, `suboperations.direct`와 `direct_session`에 버전 1, 지원 실행기와 동작을 공개한다. 기존 범용 `send`, 중계, Worker 전용 권한은 그대로 둔다. 다른 소비자에게 Codex·agy 임의 입력 권한을 더하지 않는다.
- 표준 입력 JSON 한 건에 버전, 요청 ID, 저장소 실제 경로, 이슈 ID, 실행기, 세션 ID, 예상 작업 경로와 대상 식별 근거를 받는다. 허브도 등록된 실행과 창을 다시 확인한다. 다른 대상에 같은 요청 ID를 쓸 수 없다. `continue`는 문구를 받지 않는다. `finish`는 유효한 단일 이슈 ID만 넣은 고정 마감 문구를 허용한다. 기존 dotfiles `execution-common.md`의 ‘직접 세션 마무리’가 원문이다. 두 저장소의 고정 사본을 원문과 대조한다. 브라우저에서 임의 명령, 실행 파일 경로, 창 ID나 인가 정보를 정하지 못한다.
- 결과는 요청과 대상, 동작, 확인된 창 선택·복원·전달 상태, 실패 사유를 JSON으로 반환한다. `status`는 같은 요청을 다시 실행하지 않고 조회한다. 미실행 거절과 전송 결과 미확인을 구별한다. 내역에 대화 원문·입력 중인 글·인증값을 남기지 않는다. 공개 명령의 기존 종료 코드 규약을 따른다.
- 세 실행기 기본 복원 방식은 `claude --resume`, `codex resume`, `agy --conversation`이다. 허브가 검증한 세션 ID를 독립 인자로 전달하고 실행기의 기존 환경과 시작 화면 보호를 유지한다. 복원 연결이 확인되기 전에는 마감 지시를 입력하지 않는다. 승인 화면을 대신 누르지 않는다.
- Herdr는 직접 복귀 창의 **표시 전용 표지**를 `worker` 포함 목록과 `hub` 제외 목록에 함께 둔다. 복원한 Worker 창도 실제 창 표지로 같은 그룹에 표시한다. 표시 목적으로 Worker 실행·문의 표지, 중계 소유, 입력 권한이나 자동 종료 자격을 만들지 않는다. 기존 허브 탭, 사용자 창과 중계 연결을 보존한다.

### beads-ui가 확인하는 대상과 마감

- 직접 복귀 요청은 `worker-session-continue`, 기존 마감은 `worker-session-finish`로 구분한다. Worker 복귀는 `worker-resolve-in-session`과 해당 실행의 기존 복귀 절차를 쓴다. 서버가 최신 작업에 맞는 경로 하나만 허용한다. 클라이언트와 서버의 메시지 목록·처리기·형식 설명·읽기 전용 화면의 제한을 함께 맞춘다.
- 직접 세션은 작업 중인 이슈, 외부 대기 없음, 다른 Worker의 점유 없음, 로컬의 해당 저장소 대화임을 확인한다. 경로 이탈과 잘못된 식별자를 거절한다. 허브가 현재 사용 중인 계정의 기록을 확인할 수 있으면 기본 경로만 보아 누락으로 단정하지 않는다. 다른 기기·기록 누락·지원 불일치는 이유와 가능한 다음 행동을 보여 준다.
- 마무리 확인을 취소하면 아무것도 보내지 않는다. 확인하면 해당 이슈의 남은 마감만 요청한다. 두 화면은 성공한 전송에만 기존 `마무리 중` 표시와 10분 재전송 대기를 적용한다. 전송 성공은 이슈의 완료 근거로 쓰지 않는다. 세션이 상태와 증거를 확인하고 필요한 질문이나 남은 절차를 수행한다.
- 신구 판본이 섞인 동안 새 기능은 설치본이 지원하는 동작만 제공한다. 새 공개 명령이 없는 구판에서도 원래 지원하던 Claude 마감과 Worker 복귀, 기록 열기를 유지한다. 이미 새 명령을 보냈다면 구판 경로로 다시 보내지 않는다.

## Action boundary

- 이어하기는 창 선택과 대화 복원만 허용한다. 직접 세션의 이슈 상태·담당·작업 폴더·작업 순서를 바꾸지 않는다. 직접 세션 인계는 기존처럼 사용자가 따로 선택하고 양쪽 종료 근거를 확인한 뒤에만 실행한다. Worker의 자동 처리 전환, 정지 및 재시도 권한도 유지한다.
- 마무리가 대신하는 결정은 해당 이슈의 완료 확인뿐이다. 다른 질문·계획·구현·머지·폐기·결제의 승인이 되지 않는다. 다른 이슈에 같은 세션이 연결돼 있어도 대상은 하나다. 진행 중인 턴에 대한 기존 안전한 대기열 입력은 보존한다. 입력이 막힌 경우 사유와 이어하기를 안내하며 강제 중단이나 입력란 덮어쓰기를 하지 않는다.
- 서버는 같은 이슈의 복귀·마감·인계를 동시에 진행하지 않는다. 허브도 같은 세션의 창 개설과 입력을 기존 잠금 아래 다시 대조한다. 두 화면의 연속 클릭, 응답 유실과 재시작 뒤에도 원래 요청에 묶인 개설·전송 근거와 시도 횟수를 유지한다. 창을 열었지만 전송이 불명확한 경우 창은 유지한다. 결과가 불명확하면 원래 요청을 확인하고 자동 재전송하지 않는다.
- 버튼을 누르면 확인 중 표시와 창 이동, 복원, 거절 또는 결과 미확인 중 실제 결과를 보여 준다. 오래된 화면·사전 확인 중단·연결 오류도 조용히 끝나지 않는다. 기존 클릭 이력이 없어도 전송 실패나 창 종료를 추정하지 않는다. 재조회는 읽기만 한다.

## 검증 (Test scope)

실제 사용자 대화에 명령을 보내지 않는다. 임시 홈과 저장소, 별도 세션 기록, 가짜 창·실행기와 제어 가능한 시계로 재현한다. 새 동작은 변경 전 실패 원인을 명시하고 기존 동작은 보존 검사로 구분한다.

| 검사 | 확인 기준 | 변경 전 |
| --- | --- | --- |
| H1 · dotfiles `tests/session_hub/` CLI·창 시험 | 세 실행기 × 열린 창·닫힌 창·개설 중·종료 불명. 열린 창 선택 1회, 닫힌 창은 같은 세션으로 1회 개설, 그 외 추가 창 0개. 두 그룹과 일반 창을 포함하고 같은 이름의 다른 저장소를 제외한다. 실제 그룹 설정으로 복원 창의 분류를 확인한다. | 직접 복귀 명령과 표시 전용 분류가 없다. |
| H2 · 같은 폴더의 실행기별 시험 | 세 실행기의 열린 창과 닫힌 창에서 고정 마감 지시 1회. 임의 문구, 대상 불일치, 타 계정, 입력 중인 글, 질문·신뢰·권한 창, 관찰 전용, 경로 이탈은 전송 0회다. 중계와 기존 Claude 대기열은 보존 검사다. | 일반 전송이 Codex·agy를 거절한다. |
| H3 · 허브 창 경합 시험 | 복원·입력 직전 창 교체, 제출 전후 응답 유실, 중복 및 재시작 뒤 `status` 대조. 새 창과 전송은 각각 최대 1회, 권한 상승과 입력 삭제는 0회다. | 직접 요청 결과 조회가 없다. |
| B1 · `tile-resolve.test.js`, `running-grid.test.js`, `card-parity-sessions.test.js` | 양쪽 화면의 직접·Worker·세션 레인·질문·멈춤·실패·PR 대기·외부 작업 카드에서 복귀 가능한 대화에 이어하기 정확히 1개, 세 실행기의 직접 세션에 마무리 1개, 추가 메뉴의 항목·순서·키보드 복귀·좁은 폭과 데스크톱에서 가로 넘침 0건을 확인한다. | 두 버튼이 공존하고 직접 세션에는 복귀가 없다. |
| B2 · `worker-handlers.session-finish.test.js`와 직접 복귀 시험 | 이전 참조와 현재 참조가 섞인 경우, 공유 세션, 다른 실행이 선점한 경우, Worker 전용 창, 구판 허브와 세 실행기별 복원·마감을 확인한다. 직접 복귀 뒤 이슈·폴더·대기열 변경과 자동 명령은 0건이다. | Claude 제한과 직접 복귀 요청 부재로 실패한다. |
| B3 · `worker-handlers.resolve-session.test.js`, `worker-continuity.test.js`, `scheduler.test.js` | 열린 작업·기존 문의·닫힌 세션 레인의 대화가 유지된다. 일시정지 해제와 무인 전환 0회. 보류된 대화의 기존 처리기로 한 번 연결한다. 두 변경이 함께 있을 때 UI-rkhm T1~T4의 새 답 대기와 T8의 승인 뒤 창 유지를 재확인한다. | 일부 창에 복귀 대신 인계를 제시한다. 기존 질문 보호는 보존 검사다. |
| B4 · `worker-handlers.session-handoff.test.js`와 카드 조작 시험 | 추가 메뉴에서만 기존 인계·자동 실행 전환을 요청한다. 중단된 인계 복구, 실행 불가 라벨, 담당·폴더 검사, 확인 취소, 실패 복구와 별도 재시도 한도는 보존한다. | 메뉴로 분리된 선택이 없다. |
| B5 · `session-finish-action.test.js`와 두 탭의 요청 시험 | 전송 뒤 10분 표시와 취소는 보존한다. 두 탭 경쟁, 개설 후 전송 미확인, 오래된 화면, 조회 실패와 전송 유실에 각각 결과를 표시한다. 같은 지시의 자동 재전송은 0회다. | 새 복귀 결과와 미확인 상태를 표시하지 못한다. |
| B6 · 두 저장소 연동 | 설치된 공개 명령과 격리된 허브·실행기에서 세 실행기의 복원 창 ID와 대화 ID를 확인한다. 직접 진행의 PR 전달과 직접 반영 작업의 기존 절차를 각각 대역으로 확인한다. 실제 외부 쓰기 0회, 담당 변경 0건이다. | 세 실행기의 공통 동작이 없다. |

dotfiles는 관련 시험과 `scripts/run-tests.sh --tier required`를 수행한다. beads-ui는 실행 환경과 의존성을 확인하고 관련 검사 뒤 제출 후보에서 변경 파일 Prettier, `npm run tsc`, `npm run lint`, `npm run build`, `npm test -- --reporter=dot`의 종료와 결과를 대조한다.

## 착지 뒤 확인

1. dotfiles의 배포 절차가 운영 세션 허브와 Herdr 설정을 설치한다. 담당 Worker 또는 직접 세션이 설치본의 공개 기능, 세 실행기, 두 그룹의 표시 규칙과 기존 창 보존을 확인한다. 이 결과와 반영 판본을 `hub` 작업에 남긴다. 별도 저장소로의 운영 경로 전환은 이후 dotfiles-bhmh9가 맡는다.
2. beads-ui의 배포 절차가 공유 서버를 갱신한다. 배포 담당이 대상 커밋과 프로세스 실행 경로, 포트, HTTP 응답, 설치한 허브 지원을 대조한다. 배포판의 격리된 B1·B6에서 두 화면과 실제 공개 명령의 호환을 확인한다. 운영 사례에는 입력하지 않는다.
3. 중단되면 담당자가 동일한 배포 요청의 결과와 현재 설치 판본부터 대조한다. 먼저 성공한 단계를 반복하거나 미확인 창에 마무리를 다시 보내지 않는다.

## 결정 (ADR 후보)

- 전제: ADR UI-nla4 — 로컬 Worker의 원래 창과 담당, 정지와 재개 자격을 지킨다.
- 전제: ADR UI-sw8k4 — 복원한 문의에서 기존 결과 판독 형식을 유지한다.
- 전제: ADR dotfiles/dotfiles-2phhc-10 — 창 선택·복원·입력은 공용 세션 허브가 맡는다.
- 1. 사람이 같은 대화로 돌아가려는 클릭은 직접 세션과 Worker 실행 모두에서 창 선택과 복원만 허용한다. 닫힌 직접 세션의 Worker 인계와 결과 없이 닫힌 세션 레인의 자동 실행 전환은 각각 사용자가 별도 조작을 했을 때만 기존 자격·종료 근거·작업 폴더·재시도 한도를 확인해 처리한다. 직접 세션 마무리와 기존 인계 복구도 유지한다. 복원하면 자동으로 Worker에 맡기는 대안은 한 번 덜 눌러도 되지만, 사용자가 질문만 확인하려는 경우에도 작업 방식이나 폴더가 바뀔 수 있다. 같은 그룹에 있어도 실행 권한이 다른 이유는 화면만 보고 알기 어렵다. 이 결정을 되돌리려면 두 화면과 서버의 요청 판정, 창 복원 및 대기열 인계를 함께 바꿔야 하므로 한 곳의 설명으로는 부족하다. 기존 UI-qihr의 나머지 승계 조항을 유지한다. `summary`: "같은 대화로 돌아가는 클릭은 창만 선택하거나 복원하며 Worker 인계와 자동 실행 전환은 사용자가 따로 선택한다" → ADR, supersede UI-qihr
