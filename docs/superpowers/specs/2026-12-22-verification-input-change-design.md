---
scope:
  - server/worker/verification-
  - scripts/run-verification
---

# 전체 검사 도중 바뀐 것에 따라 결과를 인정하거나 한 번 다시 검사한다 (UI-f4a5)

## 목표

통과한 전체 검사를 결과와 무관한 변화 때문에 버리지 않는다. 결과에 영향을 줄 수 있는 실행 도구가 도중에 바뀌었을 때만 사람에게 묻지 않고 한 번 다시 검사한다. 후보 내용이 바뀐 결과는 지금처럼 인정하지 않는다.

2026년 12월 22일 UI-1nay에서 26,619건이 모두 통과했지만, 검사 도중 dotfiles 배포가 공통 실행기의 시작 파일을 교체해 결과가 무효가 됐다. 승인된 1회도 소진돼 사람에게 재실행을 물었다. 조사한 이틀 동안 인계 전 전체 검사 38건 중 3건이 이 파일의 변경 커밋과 시간이 겹쳤고, 그중 무효가 확인된 것은 이 한 건이다.

사용자는 실행기를 비교에서 빼는 방법과, 남은 경우의 자동 재검사를 함께 선택했다.

비목표:
- UI-1nay의 재실행과 반영은 원래 Worker가 맡는다. 새로 승인한 검사를 원래 반영 차례에 연결하는 문제는 dotfiles-9pkyl이 다룬다.
- 직접 세션에서 실패를 고친 뒤 하는 재검증은 dotfiles-8625b가 다룬다.
- 배포가 진행 중인 검사를 기다리게 하거나 실행기 판본을 검사마다 고정하지 않는다.
- 병합 전후 검증, 설치·타입 검사·빌드, 파일을 지정한 테스트의 판정은 바꾸지 않는다.
- 무효가 된 실행의 횟수 반환(`void`)과 반복 보류는 UI-ldxq와 공통 실행기가 정한 대로 둔다. 이 설계는 어떤 결과를 무효로 보고할지만 바꾼다.

## 검증된 전제

기준은 beads-ui `8846493ccbbda4ac278bb7f5ea4acb781b8e6095`, dotfiles `2d68e4a4039994d207851c93a100762920fa95d7`다. 처음에는 beads-ui `8ebf4eb095bcee36c8d56145ad660637bc69518c`, dotfiles `d3a704a270774375dd34bb402afd3f95683ffc5b`에서 확인했고, 그 뒤 UI-ldxq(#544)가 같은 파일을 바꿔 2026-12-23 재검토에서 아래를 다시 읽었다.

- 검사 입력에는 커밋과 작업 폴더 전체, Node·검사 명령·공통 실행기의 실행 파일, 검사기 파일이 한 값으로 묶인다. 환경 변수까지 더한 값이 따로 있다. 커밋과 작업 폴더만 묶은 값(`content`)도 따로 계산해 접수 기록에 남긴다 — server/worker/verification-command.js:88, server/worker/verification-command.js:137, server/worker/verification-command.js:153, server/worker/verification-command.js:191, server/worker/verification-command.js:1499
- 이 대조는 인계 전 전체 Vitest에만 적용된다 — server/worker/verification-command.js:1207, server/worker/verification-command.js:1501
- 시작 직전에 값이 다르면 검사를 실행하지 않고 오류로 끝난다. 종료 0 뒤에 다르면 125를 반환한다 — server/worker/verification-command.js:296, server/worker/verification-command.js:1641
- 위 두 경우에 후보 내용은 그대로이고 도구만 바뀌었으면 공통 실행기에 `void`(`cause=tool_version`)를 보고해 시작 횟수를 돌려받는다. 같은 요청을 다시 호출하면 다시 준비되고, 성립한 실행 없이 같은 원인이 두 번 이어지면 `void_repeated`로 멈춘다. 실행기가 `void`를 지원하지 않거나 거절하면 횟수는 쓴 채로 남는다 — server/worker/verification-command.js:530, dotfiles/docs/contracts/verification-resources.md:67, dotfiles/docs/contracts/verification-resources.md:77, dotfiles/src/shell/lib/verification_resources/queue.py:624, dotfiles/src/shell/lib/verification_resources/queue.py:668
- 환경 변수까지 더한 값은 같은 요청인지 가리는 데도 쓰인다. 통과 뒤 `BDUI_ATTEMPT_ID`만 다른 프로세스에서 같은 요청을 다시 읽으면 125가 된다. Worker는 시도마다 이 값을 새로 정한다. 횟수를 돌려받은 요청도 도구가 바뀐 채로 남으면 같은 이유로 계속 125다 — server/worker/verification-command.js:1341, server/worker/verification-command.js:1509, server/worker/scheduler.js:30921, server/worker/verification-queue.integration.test.js:2583. 처음 검토 때 임시 홈에서 모의 실행기로 재현했고 이번에는 코드로 다시 확인했다
- 비교하는 공통 실행기 파일은 시작 파일이고 배정 로직은 별도 폴더에서 읽는다. 라이브러리만 바뀐 배포는 지금도 대조에 걸리지 않는다 — dotfiles/src/shell/bin/verification-resources:15
- 실행기의 응답은 호출마다 버전·접수 번호·회차·횟수를 대조하고, 결과는 접수·종료·원본 해시로 확인한다 — server/worker/verification-queue.js:267, server/worker/verification-command.js:602
- 각 저장소가 실행할 검사와 성공 조건, 재시도 횟수를 정한다. 종료 코드만 보고 재실행하지는 않는다 — dotfiles/docs/contracts/verification-resources.md:3, dotfiles/docs/contracts/verification-resources.md:35, dotfiles/docs/contracts/verification-resources.md:39
- 재검증 도구는 종료 0인 결과에 후속 실행을 허용하지 않는다. 공유 결과는 실제 시작이 1회여야 인정한다 — dotfiles/src/shared/skills/flow/workflow/scripts/worker-repair-check.py:728, dotfiles/src/shell/lib/verification_resources/queue.py:820
- dotfiles와 서버의 인계 확인은 비공개 기록의 `environment`, 연결의 `inputs`, 종료 기록의 `binding`·`exit`·`hash`를 읽는다 — dotfiles/src/shell/lib/verification_resources/queue.py:709, dotfiles/src/shell/lib/verification_resources/queue.py:771, dotfiles/src/shell/lib/verification_resources/queue.py:827, server/worker/verification-handoff.js:442, server/worker/verification-handoff.js:763
- 결과를 관찰하는 쪽은 종료 코드와 무관하게 입력을 다시 비교한다. 그래서 공유 검사가 실패하는 동안 도구가 바뀌면 소비자는 원래 실패 대신 125를 받는다. 직접 실행의 최초 확인은 통과했거나 시작하지 못했을 때만 비교한다 — server/worker/verification-command.js:689, server/worker/verification-command.js:994, server/worker/verification-command.js:1641
- 공유 실행을 찾는 기준에는 `attempt_limit`이 없다. 한도가 다른 요청이 한 실행에 연결될 수 있고, 처음 시작한 요청이 취소돼도 남은 소비자가 있으면 실행이 이어진다 — server/worker/verification-command.js:214, server/worker/verification-command.js:1058, server/worker/verification-command.js:1354
- 공통 실행기는 실행 중인 요청의 취소·기한·차례를 0.5초마다 확인한다 — dotfiles/src/shell/bin/verification-resources:93
- 파일별 자리 조절에서는 최초 보고에 없던 항목이나 끝났다고 보고한 항목을 나중에 넣을 수 없다. 실행 중인 검사에는 자리가 1개 이상 남는다 — dotfiles/src/shell/lib/verification_resources/elastic.py:441, dotfiles/src/shell/lib/verification_resources/elastic.py:463, dotfiles/docs/contracts/verification-resources.md:169
- 재검증 도구와 대기열은 종료 코드 1~123만 확정 실패로 받는다 — dotfiles/src/shared/skills/flow/workflow/scripts/worker-repair-check.py:319, dotfiles/src/shell/lib/verification_resources/queue.py:889, dotfiles/src/shell/lib/verification_resources/queue.py:1510
- 한 번의 시작 안에서 이미 여러 프로세스를 차례로 돌린다. 전체 실행이 1로 끝나면 실패한 파일만 단독으로 다시 돌려 판정한다. 프로세스마다 300초 무진전 감시를 따로 두고 출력은 한 원본에 이어 쓴다. 판정은 종료 기록의 `rerun`에 남는다 — server/worker/verification-command.js:374, server/worker/verification-command.js:441, server/worker/verification-command.js:464, server/worker/verification-rerun.js:310
- 도구 변경을 다루는 기존 시험이 지금의 거절·횟수 반환 동작을 고정하고 있다 — server/worker/verification-queue.integration.test.js:2466, server/worker/verification-queue.integration.test.js:2498, server/worker/verification-queue.integration.test.js:2531, server/worker/verification-queue.integration.test.js:2554, server/worker/verification-queue.integration.test.js:2603, server/worker/verification-queue.integration.test.js:2637, server/worker/verification-queue.integration.test.js:2664, server/worker/verification-queue.integration.test.js:2767, server/worker/verification-queue.integration.test.js:2820, server/worker/verification-queue.integration.test.js:2836

## 선택

공통 실행기에 새 회차를 신청하는 방법과 비교해, **이미 배정받은 실행 안에서 재검사하는 방법**을 택한다. 새 회차는 dotfiles의 대기열·재검증 도구·공유 결과 판정을 함께 바꿔야 하고, 그 사이 반영 차례를 잃을 수 있다. 같은 실행 안에서 다시 돌리면 요청·소유권·차례·기한을 그대로 쓰고 beads-ui만 바꾸면 된다. 대신 재검사하는 동안 자리를 더 오래 쓴다.

승인 뒤 UI-ldxq와 dotfiles-ai86w가 무효가 된 실행의 횟수를 돌려주는 `void`를 반영했다. 새 회차를 위해 dotfiles를 바꿔야 한다는 비용은 그만큼 줄었지만 선택은 그대로다. 횟수를 돌려받은 검사는 호출한 쪽이 125를 받은 뒤 같은 요청을 다시 호출해야 돌고, 도구가 바뀐 채로 남으면 다시 호출해도 125다. 같은 실행 안의 재검사는 호출한 쪽에 한 번에 결과를 주고 차례와 기한을 그대로 쓴다. 횟수 반환은 재검사하지 못한 경우를 받는 경로로 남긴다.

## 입력 구분

| 묶음 | 포함하는 것 |
| --- | --- |
| 후보 내용 | 커밋, 작업 폴더의 파일·모드·링크(설치된 의존성과 추적 밖 파일 포함), 검사 명령 인자. 지금 제외하는 경로는 그대로 제외한다 |
| 실행 도구 | Node와 검사 명령의 실행 파일, 후보 폴더 밖에서 읽는 검사기 파일 |
| 실행 환경 | OS·아키텍처·Node 판본, 지금 비교하는 환경 변수 |
| 공통 실행기 | `verification-resources` 시작 파일 |

후보 폴더 안의 실행 파일은 후보 내용에 속한다. `node_modules`의 Vitest가 바뀌면 의존성 변경으로 보고 재검사하지 않는다. 후보 내용과 도구가 함께 바뀌면 후보 내용의 규칙을 따른다.

용도에 따라 필요한 묶음만 비교한다.

- **다른 요청의 검사 재사용**: 네 묶음이 모두 같아야 한다. 지금의 조건을 유지한다. 접수할 때와 다른 도구로 통과한 공유 실행은 이미 연결된 요청에만 결과를 준다. 도구가 원래대로 돌아와도 새 요청은 이 성공을 재사용하지 않고 새로 검사한다.
- **같은 요청의 재제출, 재시작 뒤 복귀, 결과 회수**: 후보 내용만 비교한다. 요청 ID·소유자·단계·범위·차례·병렬 수 등 다른 요청 대조는 유지한다.
- **실행 중 변화**: 검사를 실제로 실행한 쪽이 시작과 끝에 후보 내용과 실행 도구를 비교한다. 판정을 종료 기록에 남기고, 이후 결과를 읽는 쪽은 자신의 도구·환경과 다시 비교하지 않는다.

## 처리 규칙

| 바뀐 시점 | 후보 내용 | 실행 도구 | 공통 실행기·환경 변수 |
| --- | --- | --- | --- |
| 접수 뒤, 시작 전 | 시작하지 않고 거절 (유지) | 바뀐 도구를 기준으로 기록하고 시작 | 그대로 시작 |
| 실행 중, 종료 0 | 무효, 재검사 없음 (유지) | 아래 조건에서 한 번 재검사 | 통과 인정 |
| 실행 중, 실패 | 직접 실행은 원래 실패, 공유 실행은 결과 미확인 (유지) | 원래 실패 | 원래 실패 |
| 종료 뒤 결과 회수 | 무효 (유지) | 원래 결과 인정 | 원래 결과 인정 |

실패한 검사는 도구가 바뀌었더라도 다시 돌리지 않는다. 직접 실행은 지금도 원래 실패를 내고, 공유 실행의 소비자는 125 대신 원래 실패를 받게 된다. 후보 내용을 읽지 못하면 결과 미확인(125)으로 끝낸다. 실행 도구를 끝에 읽지 못하면 바뀐 것으로 본다.

공통 실행기를 비교에서 빼면 그 파일이 검사 도중 바뀌었다는 사실만으로는 결과를 의심하지 않는다. 설치된 실행기를 직접 부르는 통합 시험이 교체 전후 어느 판본으로 돌았는지도 구분하지 않는다. 라이브러리 교체를 이미 구분하지 못하므로 새로 잃는 보장은 시작 파일 하나다. 실행기와의 호환은 호출마다 하는 버전·응답 대조가 계속 확인한다.

## 같은 실행 안의 재검사

다음을 모두 확인했을 때만 한다. 하나라도 확인하지 못하면 재검사하지 않고 지금처럼 결과 미확인(125)으로 끝낸다.

1. 직접 실행이면 그 요청이, 공유 실행이면 재검사 직전에 살아 있는 소비자 중 하나 이상이 자동 검사(`obligation=automatic`)이며 아래 2를 만족한다. 처음 시작한 요청이라도 취소됐으면 근거로 쓰지 않는다. 한도가 적힌 소비자만 남았으면 재검사하지 않는다.
2. 그 요청에 `attempt_limit`이 적혀 있지 않다. 적힌 값은 사용자가 정한 한도와 구별할 수 없으므로 그대로 존중한다. 새 방식의 Worker 요청은 사용자가 한도를 정했을 때만 이 값을 적는다.
3. 첫 실행이 종료 0이고 원본 출력이 온전하며, 그 실행이 띄운 프로세스가 모두 끝났다.
4. 후보 내용은 그대로이고 실행 도구만 바뀌었다.
5. 재검사를 시작하기 직전에 공통 실행기의 원래 요청이 실행 중이고 취소되지 않았으며 기한이 남았는지, 반영 차례가 연결돼 있으면 같은 발급 번호로 유효한지, 작업 소유권이 그대로인지 다시 확인했다. 시작한 뒤에는 공통 실행기의 기존 감시를 재검사가 끝날 때까지 받는다.

재검사에는 다음을 적용한다.

- 한 실행에 최대 한 번이다. 다시 접수하지 않으며 공통 실행기의 시작 횟수는 1로 남는다.
- 같은 명령을 바뀐 도구로 처음부터 실행한다. 최종 결과는 재검사의 종료 코드다. 1~123은 확정 실패로 기존 수정·재검증 절차에 넘긴다. 무진전 중단(124)이나 그 밖의 코드는 그대로 전하되 수정이나 재실행의 근거로 쓰지 않는다.
- 도구가 또 바뀌거나, 재검사를 시작하지 못하거나, 원본을 저장하지 못하면 결과 미확인으로 끝낸다. 세 번째 실행은 없다.
- 전체 기한은 늘리지 않는다. 300초 무진전 감시는 재검사가 실제로 시작한 때부터 새로 센다.
- 파일별 자리 조절을 쓰지 않는 실행은 처음 배정받은 병렬 수 안에서 돌린다.
- 파일별 자리 조절(UI-bzom)을 쓰는 실행은 재검사 전체를 나눌 수 없는 항목 하나로 다룬다. 최초 보고의 미시작 목록에 이 항목을 하나 더해 두고, 재검사가 필요하면 진행 중으로 옮겨 한 자리에서 직렬로 끝낸다. 필요 없으면 시작하지 않고 목록에서 뺀다. 공통 계약을 바꾸지 않는 대신 이때의 재검사는 병렬 실행보다 오래 걸린다.
- 이 작업과 UI-bzom 중 나중에 반영하는 쪽이 위 연결과 T8을 구현한다. 이 작업이 먼저면 마무리할 때 UI-bzom에 두 내용을 추가 요구로 남기고 다시 읽어 확인한다. 어느 쪽도 상대를 기다리지 않는다.

## 먼저 반영된 횟수 반환·단독 재실행과의 결합

이 사양을 승인한 뒤 UI-ldxq(#544)가 같은 파일에 두 동작을 넣었다. 도구만 바뀌어 무효가 된 결과를 공통 실행기에 `void`로 보고해 시작 횟수를 돌려받는 동작과, 전체 실행에서 실패한 파일만 단독으로 다시 돌려 판정하는 동작이다. UI-ldxq의 설계는 무효가 된 결과를 다시 검사하는 동작을 이 작업에 맡기고, 자신은 그 재검사가 횟수를 쓰지 않게만 한다고 비목표에 적었다(dotfiles `docs/superpowers/specs/2026-12-22-observed-result-verification-design.md`). 아래 결정은 위 처리 규칙 표, 재검사 조건, T1~T7의 기대 결과를 바꾸지 않고 두 동작과 맞물리는 지점만 정한다.

- 결정: 시작 전에 실행 도구만 바뀐 검사는 처리 규칙 표대로 바뀐 도구를 기준으로 기록하고 시작한다. 지금의 시작 거절과 미시작 실행의 `void` 보고는 도구 변경에 대해 없앤다. 횟수를 돌려받은 요청을 도구가 바뀐 채로 다시 호출한 경우도 같은 규칙으로 시작한다.
  - 버린 대안: 거절과 횟수 반환을 유지하고 다음 호출에서 시작한다. T4의 "실행 1회로 통과"와 어긋나고, 도구가 바뀐 채로 남으면 지금처럼 계속 125가 된다.
- 결정: 재검사 중 도구가 다시 바뀌지 않았으면 결과는 재검사의 종료 코드이고 `void`를 보고하지 않는다. 공통 실행기의 시작 횟수는 1로 남는다.
  - 버린 대안: 자동 검사도 `void`만 보고하고 다음 호출이 다시 검사한다. 호출한 쪽이 125를 받고 스스로 다시 호출해야 하므로 사용자가 고른 같은 실행 안의 자동 재검사가 아니다.
- 결정: 재검사 조건을 채우지 못했거나 재검사 중 도구가 또 바뀌어 결과 미확인(125)으로 끝나면 지금의 `void` 보고를 그대로 둔다. 근거는 실행한 쪽이 종료 기록에 남긴 판정이다. 후보 내용은 그대로이고 실행 도구만 바뀌었으며 종료 0이라는 내용이다. 횟수 반환과 `void_repeated` 보류는 공통 실행기가 정한다. 돌려받은 횟수로 하는 다음 실행은 같은 요청을 다시 호출한 쪽의 새 시작이고, "세 번째 실행은 없다"는 한 번의 시작 안에 적용한다. 실패로 끝난 실행, 후보 내용이 바뀐 실행, 취소나 기한 만료로 끝난 실행은 지금처럼 보고하지 않는다.
  - 버린 대안: 이 작업 뒤에는 `void`를 보고하지 않는다. 수동·독립 검사와 한도가 적힌 요청이 돌려받던 횟수를 다시 쓰게 되어 UI-ldxq가 반영한 동작을 되돌린다.
- 결정: 결과를 읽는 쪽은 후보 내용만 지금 값과 비교하고, 도구에 대한 판정은 종료 기록에서 읽는다. 결과 관찰, 늦게 확인된 종료, 공유 소비자의 마지막 확인, 직접 실행의 종료 뒤 확인이 모두 해당한다. 종료 기록이 도구 변경으로 무효라고 적은 결과에만 `void`를 보고하고 125를 낸다. 실행한 쪽의 종료 코드는 지금처럼 명령의 결과 그대로 두어, 공통 실행기가 보는 종료와 종료 기록의 `exit`가 계속 일치한다.
  - 버린 대안: 읽는 쪽이 도구를 계속 비교한다. 시도 번호가 바뀐 Worker나 도구가 바뀐 뒤의 프로세스가 통과한 결과를 다시 버려 T4와 T6의 결과 회수가 성립하지 않는다.
- 결정: 재검사 조건의 "첫 실행이 종료 0"은 지금의 전체 판정을 말한다. 전체 실행이 0이거나, 실패한 파일이 단독 재실행에서 모두 통과한 경우다. 도구 비교는 이 판정이 끝난 뒤에 한다. 재검사도 같은 판정을 한 묶음으로 거친다. 실제 실행 수는 전체 실행만 세고 단독 재실행은 지금처럼 `rerun`에 남긴다. 재검사를 했으면 `rerun`은 재검사의 판정이다.
  - 버린 대안: 재검사는 전체 실행 한 번의 종료 코드만 쓴다. 같은 검사가 재검사일 때만 엄격해져, 단독으로는 통과하는 파일 하나 때문에 확정 실패가 된다.

## 기록과 호환

- 두 실행의 출력은 한 원본에 순서대로 남긴다. 사이에 재검사 사유를 알리는 한 줄을 넣는다. 경로·계정·환경 변수 값은 쓰지 않는다.
- 종료 기록에 실제 실행 수, 바뀐 도구의 종류, 접수 때의 도구로 통과했는지를 더한다. 전제에 적은 기존 항목의 이름, 의미와 서로 묶이는 관계는 바꾸지 않는다. dotfiles와 인계 확인은 수정하지 않는다.
- 도구 변경으로 무효가 된 결과인지도 같은 종료 기록에 남긴다. 기존 `rerun` 항목은 그대로 둔다.
- 옛 기록을 변환하지 않는다. 검사 코드가 후보 폴더에 들어 있어, 코드가 바뀌면 후보 내용도 달라진다.

## Action boundary

- 새로운 금지나 승인 단계를 만들지 않는다. 수동·독립·재현·야간 검사는 자동 재검사를 하지 않고, 결과 인정 규칙만 함께 바뀐다.
- 사용자가 정한 횟수와 금지, 기한, 취소, 차례와 소유권 확인은 그대로 둔다.
- 입증하지 못한 125는 통과나 재실행의 근거로 쓰지 않는다.

## 검증 (Test scope)

임시 홈의 모의 실행기로 상태를 만들고 종료 코드, 검사 명령의 실제 실행 수, 접수된 시작 횟수를 함께 센다. T1~T5는 `scripts/run-verification.test.js`, T6~T8은 `server/worker/verification-queue.integration.test.js`에 둔다.

"지금은"으로 적은 기준선은 호출한 쪽이 받는 종료 코드와 실행 수다. 지금은 125와 함께 횟수를 돌려받는 경우가 있지만 기준선의 종료 코드는 같다.

기존 시험은 T1~T7과 어긋나는 기대값만 바꾸고 횟수 반환의 검증은 남긴다.

- `server/worker/verification-queue.integration.test.js`의 시작 전 도구 교체 시험(`returns the attempt of a check whose tool changed before it started`)은 T4의 기대값으로 바꾼다.
- 도구가 바뀐 채로 다시 호출하는 두 시험(`leaves a returned check paused while its tool stays changed`, `leaves the returned check of a Worker attempt paused while its tool stays changed`)은 다시 호출하면 시작해 통과한다는 기대값으로 바꾼다.
- 한도 없는 자동 검사를 쓰는 사례는 T2와 T3의 기대값으로 바꾼다. `returns the attempt of an %s check whose tool changed and runs it once more`, `stops an %s check without another run after its tool changed twice in a row`, `returns the attempt of a %s check whose tool changed`, `finishes a returned %s check that no scheduler took over`가 해당한다. 횟수 반환과 `void_repeated`는 독립 검사 사례와, 재검사 중에도 도구가 바뀌는 자동 검사 사례로 계속 확인한다.
- 실패한 검사의 횟수 유지, 다음 후보의 검사, 실행기가 `void`를 받지 않는 경우, 독립 검사의 인계 복귀 시험은 기대값을 바꾸지 않는다.

- **T1 실행기 교체**: 시작 전과 실행 중에 시작 파일을 바꾼다. 종료 0, 실행 1회. 지금은 둘 다 125이고 시작 전 교체에서는 검사가 실행되지 않는다.
- **T2 도구 교체 뒤 재검사**: 후보 폴더 밖의 모의 Vitest를 첫 실행 중 바꾼다. 종료 0, 실행 2회, 접수된 시작 1회, 원본에 두 출력과 사유 한 줄을 확인한다. 재검사가 1~123으로 실패하거나 무진전으로 중단되면 각각 원래 코드와 124를 낸다. 지금은 125, 실행 1회다. Node는 같은 묶음으로 판정하므로 별도 교체 시험을 두지 않는다.
- **T3 재검사하지 않는 경우**: 도구가 두 번 바뀜, `attempt_limit` 명시, 수동·독립 검사, 첫 실행의 자식 생존, 첫 실행과 재검사 사이의 취소·소유권 상실·차례 상실·기한 만료를 각각 확인한다. 사이 구간의 사례는 공통 실행기의 다음 감시가 돌기 전에 일어나도록 순서를 고정한다. 도구가 두 번 바뀐 경우만 실행 2회이고 나머지는 1회다. 모두 통과로 끝나지 않는다. 첫 항목은 재검사가 없는 지금 코드에서 실패한다. 나머지는 유지 검사다.
- **T4 시작 전 도구 교체와 결과 회수**: 시작 전에 도구를 바꾸면 실행 1회로 통과한다. 통과한 뒤 시도 번호나 도구를 바꿔 같은 요청을 다시 읽어도 원래 종료 코드가 나오고 추가 실행은 0회다. 지금은 모두 125다.
- **T5 후보 내용 변경**: 소스·모드·의존성·커밋을 시작 전, 실행 중, 종료 뒤에 바꾼다. 모두 125이고 재검사는 없다. 도구를 함께 바꿔도 같다. 유지 검사다.
- **T6 공유 실행**: 소비자별 접수와 실제 공유 실행의 접수를 나눠 센다.
  - 재검사로 통과하면 두 소비자가 모두 종료 0을 받고 공유 실행의 접수는 1건이다. 도구 교체와 실패가 겹치면 두 소비자가 원래 실패 코드를 받는다. 지금은 모두 125다.
  - 한도 없는 요청이 시작한 실행에 1회로 제한한 요청이 연결된 뒤 앞 요청이 취소되면 재검사하지 않는다. 한도 없는 소비자가 남아 있으면 재검사한다.
  - 도구를 A에서 B로 바꿔 재검사로 통과한 뒤 A로 되돌리면 새 요청은 새로 검사한다. 시작 전에 바뀐 도구로 통과한 경우도 같다.
  - 이미 연결된 요청은 시도 번호나 도구가 달라진 프로세스에서 다시 읽어도 처음 연결한 실행의 결과를 받고 새 실행을 만들지 않는다. 지금은 125다.
  - 처음부터 도구·환경·실행기가 다른 요청은 이전 성공을 재사용하지 않는다. 유지 검사다.
- **T7 설치된 실행기 연동**: 격리한 홈에서 설치된 실행기로 재검사를 거친 결과를 확정한다. 지금은 둘 다 확정되지 않는다.
  - 직접 요청은 반영 차례와 발급 번호가 그대로이고 인계 확인이 반영 단계로 복귀시키는지 본다.
  - 공유 요청은 차례 없이 소비자별 연결과 원본을 확인하고, 재검증 도구가 공유 결과를 통과로 읽어 구현 단계로 복귀하는지 본다.
- **T8 파일별 자리 조절과의 연동**: 두 작업 중 나중에 반영하는 쪽이 둔다. 첫 검사의 모든 파일이 끝난 뒤 재검사가 필요한 경우와 필요 없는 경우에 공통 실행기가 보고를 모두 받아들이고, 동시 실행 수가 배정을 넘지 않으며, 최종 결과가 확정되는지 확인한다.

제출 후보에서 `npm run tsc`, `npm run lint`, 변경 파일 Prettier, `npm run build`, `npm test -- --reporter=dot`의 종료와 결과를 확인한다.

## 착지 뒤 확인

1. Worker가 기존 `[deploy]`로 공유 서비스를 배포하고 실행 경로·포트·HTTP 응답과 실제 커밋을 확인한다. 중단되면 배포 기록과 실행 종료, 실제로 반영된 커밋을 먼저 확인한다. 기존 배포기가 지원하는 경우에만 남은 확인을 이어 하고, 그 밖에는 기존의 배포 미확인 절차를 따른다.
2. 검사 코드는 작업 폴더마다 따로 있다. 이미 만들어진 폴더에는 새 기준을 받은 뒤부터 적용된다. 진행 중인 작업의 폴더를 이 작업이 대신 갱신하지 않는다.

## 결정 (ADR 후보)

- 전제: ADR dotfiles/dotfiles-dsqgl — 공통 실행기는 자리를 나누고 beads-ui가 검사와 성공 조건을 정한다.
- 전제: ADR dotfiles/dotfiles-nhnyd-2 — 확정 실패 뒤의 재검증 회차와 명시적 제한은 그대로 두고, 무효가 된 통과 결과만 다룬다.
- 전제: ADR UI-s1dc — 재검사하는 동안에도 같은 시도가 작업 소유권과 복귀 지점을 유지한다.
- 인계 전 전체 검사에서 실행 도구만 바뀌면 같은 실행 안에서 한 번 다시 검사한다. 재시도 횟수와 한 모듈 안의 판정 규칙이라 기본 제외 대상이다 → ADR 아님
