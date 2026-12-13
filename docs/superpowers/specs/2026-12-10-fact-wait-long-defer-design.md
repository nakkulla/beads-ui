---
scope:
  - server/worker/bead-defer.js
  - server/worker/human-wait.js
  - server/worker/human-wait-store.js
  - server/worker/human-wait-live.js
  - server/ws/worker-handlers.js
  - server/routes/
  - server/worker/notify.js
  - server/worker/spec-authoring.js
  - server/worker/wait-judgment.js
  - app/views/worker/
  - app/views/monitor/
  - repo-ops/script/deploy
  - repo-ops/script/deploy.test.js
---
# 사실 대기를 장기 대기로 받아 레인에서 빼고 한 번 알린다 (UI-hiuv)

## 목표

지금 풀 수 없는 사실을 기다리는 Bead가 직렬 레인 앞자리를 차지해 뒤 작업을 멈추는 일을 없앤다. 그런 Bead는 UI-hkti의 보류 절차로 `deferred`가 되어 레인에서 빠지고, 카드에 사람·기관 응답 대기와 구분되게 보이며, 보류가 확정될 때 Discord로 한 번 알린다.

사례(2026-12-10): dotfiles-k8qo가 경로 없는 대기 노드 dotfiles-hifb를 선행으로 두고 `prerequisite_unmet`으로 끝난 뒤 dotfiles s1 앞자리에 약 2시간 반 남았다. 뒤의 준비된 10건과, 그중 dotfiles-fti9를 기다리던 beads-ui s1의 UI-hkti·UI-mgai·UI-72x2가 시작하지 못했다. 알림은 없었다.

"사실 대기"는 사람이나 기관에 보낸 요청이 없고, 지금 있는 로그·기록·코드로는 확인할 수 없는 사실이 생기기를 기다리는 경우다. 어떤 경우에 이 요청을 보내는지는 dotfiles-1ude가 정한다.

비목표:
- 선행 대기 Bead를 스케줄러가 자동으로 건너뛰거나 옮기는 일 (아래 결정)
- 사실이 생겼는지 서버가 스스로 확인해 재개하는 일
- 경로 없는 대기 노드(`route_pin_unset=proxy_gate`) 선행의 과도기 표시 — dotfiles-1ude가 새 대기 노드 생성을 막고, 유일한 기존 사례 dotfiles-hifb는 별도 결정 전까지 그대로 둔다
- 다른 저장소의 대기열 Bead를 막는 선행을 앞당기는 일 — 배치 절차 몫이다 (dotfiles-1ude)

## 검증된 전제

기준은 origin/main `be771563639d747e1521338fc973752c94bdd034`(UI-hkti 착지 뒤).

- 직렬 레인은 맨 앞 항목만 출발시킨다 — server/worker/scheduler.js:1390-1402
- 선행 대기 사유의 대상은 모두 `kind: 'issue'`로 실리고 선행이 대기 노드인지 구분하지 않는다 — server/worker/wait-judgment.js:1053-1057
- 대기 사유 판정은 알림을 보내지 않으며, 중복 방지 키는 `external_wait:`와 `:redispatch:` 계열만 남기고 지운다 — server/worker/notify.js:305-315
- 지금의 보류는 `open` 또는 PR이 있는 `resolved`에서만 허용된다 — server/worker/bead-defer.js:136
- UI-hkti는 보류 요청 `POST /api/worker/human-wait`, 능력 조회, 요청 상태 조회, 명시적 재개를 정했고 자동 요청에 외부 요청 증거와 재개 검증을 요구한다 — docs/superpowers/specs/2026-12-09-human-wait-defer-design.md:34-38
- UI-hkti의 카드는 '보류' 묶음에 이유와 다음 확인일을 보이고 Worker와 모니터가 같은 카드 재료를 쓴다 — docs/superpowers/specs/2026-12-09-human-wait-defer-design.md:44
- UI-hkti가 착지했다(PR #472). 요청 본문의 `kind`는 이미 수동·자동 구분(`'manual' | 'automatic'`)에 쓰이고, 자동 요청의 필수 항목은 `request_evidence`·`wait_target`·`resume_verification`이다 — server/worker/human-wait.js의 `parseHumanWait`
- 요청 주체 인정은 실행 중인 attempt 하나나 등록된 담당 세션뿐이고, 요청 기록은 `human-wait.json` 원장에 남는다 — server/worker/human-wait-live.js의 `authorize`, server/worker/human-wait-store.js
- 능력 조회는 지금 `{version: 1}`만 돌려준다 — server/routes/worker-human-wait.js
- 카드 재료는 큐 스냅샷의 `human_wait.records` 투영에서 나오고 Worker·모니터가 app/views/worker/human-wait.js를 함께 쓴다 — server/ws/worker-handlers.js의 `human_wait` 투영
- 이 스펙의 필드 이름은 예이고 구현은 위 착지한 이름에 맞춘다.

## 요청 규약

UI-hkti의 보류 요청에 대기 종류를 더한다. 종류는 응답 대기(기존)와 사실 대기 둘이다. 착지한 `kind`는 수동·자동 구분이므로 종류는 별도 필드로 받는다(예: `wait_kind: 'response' | 'fact'`). 종류가 없는 요청은 응답 대기로 읽어 UI-hkti의 동작을 그대로 지킨다.

능력 조회는 서버가 받는 종류 목록을 함께 돌려준다. 목록에 사실 대기가 없거나 목록 자체가 없으면 호출자는 사실 대기를 지원하지 않는 서버로 판정한다.

사실 대기 자동 요청은 외부 요청 증거 대신 세 가지를 낸다. 하나라도 비면 이유를 붙여 거절한다. 착지한 자동 요청 항목에 대응시키면 1번이 `wait_target`, 2번이 `request_evidence`, 3번이 `resume_verification`이다.

1. 기다리는 사실 — 무엇이 어디에 어떤 값으로 생겨야 하는지
2. 지금 확인할 수 없는 근거 — 이미 살펴본 기록의 위치와 그 결과
3. 재개 검증 — 사실이 생긴 뒤 무엇을 대조해 이어 가는지 (UI-hkti의 재개 검증과 같은 항목)

요청할 수 있는 주체는 둘이다.

- 그 Bead를 실행 중인 Worker attempt나 담당 세션. 소유권 대조는 UI-hkti와 같다.
- 그 Bead를 방금 만든 Worker attempt. 대상은 `open`이고 실행된 적이 없으며 `worker_created_from`이 요청한 attempt의 Bead와 같고, 대상의 생성 시각이 서버가 확인한 그 attempt의 시작 뒤여야 한다. 같은 원본의 이전 attempt가 만든 후속을 다음 attempt가 요청하면 거절한다. 정지할 실행이 없으므로 정지 확인 단계는 건너뛰고 나머지 단계(상태·PR 재확인, 레인 철회, 조건부 상태 쓰기)는 그대로 밟는다.

그 밖의 처리는 UI-hkti와 같다. 정지 확인, 레인 철회, 의존 간선 유지, 확인일, 중복 요청 한 번 처리, 명시적 재개가 그대로 적용된다. 서버는 수동 요청에도 대기 종류를 받는다. 실행·세션 카드에서는 수동 보류를 요청하지 않는다(UI-se01). 수동 요청에는 위 세 항목을 요구하지 않고, 기존 필수 입력인 사유에 기다리는 사실을 적으며 카드와 알림은 그 사유를 쓴다.

장기 대기 표지 라벨(dotfiles-1ude가 계약에 정하는 라벨, 예: `long-wait`)이 붙었거나 사실 대기 요청 기록이 있는 Bead는, 요청이 처리 중이든 거절됐든 서버에 닿지 못했든 후속 스펙 작성 대화의 자동 개설 대상에서 뺀다. 요청 수락은 비동기라 실행이 먼저 끝날 수 있고, 요청이 닿지 못하거나 거절된 후속이 `open`으로 남아도 자동 장치가 집어 가면 안 되기 때문이다. 같은 `request_id`의 재요청은 기존 기록을 이어 처리한다. 거절된 Bead는 카드에 거절 이유를 보이고 사람이 배치하거나 보류한다.

재개는 자동이 아니다. 사실이 생겼는지는 사람이 확인하고 재개를 지시한다. 보드와 담당 세션은 그 지시를 전달해 UI-hkti의 명시적 재개를 요청할 뿐 스스로 판단해 재개하지 않는다. `open`으로 돌아온 Bead는 기존 구현 진입·레인 절차를 따른다.

## 카드와 알림

보류 묶음의 카드는 대기 종류를 구분해 보인다. 사실 대기 카드는 응답 대기와 다른 배지 글자를 쓰고(예: `사실 대기`와 `응답 대기`), 이유 자리에 기다리는 사실을 보이며 확인일 표시는 UI-hkti와 같다. Worker 탭과 모니터가 같은 카드 재료를 쓴다. 저장되거나 비교되는 기존 값은 바꾸지 않는다.

사실 대기 보류가 확정되면 Discord로 한 번 알린다. 내용은 Bead, 기다리는 사실, 확인일, 재개 방법이다. 같은 요청의 재시도·재시작·중복 요청은 다시 알리지 않는다. 중복 방지 표시는 요청 기록에 두어 대기 사유 키 정리에 지워지지 않게 한다. 응답 대기와 일반 선행 대기는 지금처럼 알리지 않는다. 알림 전송이 실패해도 보류는 유지하고 실패를 요청 기록에 남긴다.

## 결정

- 결정: 직렬 레인의 앞자리 규칙은 바꾸지 않는다 — 선행 대기 항목만 건너뛰는 동작은 2026-09-16 UI-cmx3이 착지 순서와 배치 의도를 지키려고 없앴고(docs/superpowers/specs/2026-09-16-serial-lane-stack-waiting-row-demotion-design.md:36,70), 2026-12-10 사용자가 그 순서를 유지하기로 다시 정했다. 풀 수 없는 대기는 레인에 남기지 않고 보류로 뺀다.
- 결정: 새 대기 칸이나 새 상태를 만들지 않는다 — 사실 대기는 UI-hkti 보류의 한 종류이고 Bead 상태는 `deferred`다.

## 검증

- server/worker/bead-defer.test.js(UI-hkti의 보류 요청 시험이 있는 파일): 사실 대기 자동 요청이 세 항목을 모두 낼 때 수락되고 하나가 비면 거절된다. 수동 요청은 사유만으로 수락되고 그 사유가 카드 재료에 실린다. 종류 없는 요청이 응답 대기로 처리된다(UI-hkti 착지 뒤 보존 검사). 현재 서버는 종류를 읽지 않아 새 사례가 실패한다.
- 같은 파일: 방금 만든 Bead에 대한 요청이 `worker_created_from` 일치·`open`·실행 기록 없음일 때만 수락된다. 다른 Bead의 attempt가 보낸 요청, 같은 원본의 이전 attempt가 만든 후속에 대한 다음 attempt의 요청, 이미 실행된 Bead는 거절된다. 현재는 이 주체를 받는 경로가 없다.
- server/worker/spec-authoring.test.js: 장기 대기 표지 라벨만 있고 요청 기록이 없는 후속, 그리고 사실 대기 요청이 처리 중이거나 거절된 `spec_backed` 후속에는 실행 종료 뒤 작성 대화가 열리지 않고, 요청 기록이 없는 후속에는 지금처럼 열린다. 현재는 라벨과 요청 기록을 보지 않아 앞 사례들이 실패한다.
- REST 경로 시험(server/routes/worker-human-wait.test.js): 능력 조회가 종류 목록을 돌려주고, 직렬 레인 앞자리 Bead가 사실 대기로 보류되면 대기 행이 사라지며 다음 항목이 앞자리가 된다.
- server/worker/notify.test.js: 사실 대기 확정 때 알림 한 번, 같은 요청 재처리와 서버 재시작 뒤 0번, 응답 대기와 선행 대기는 0번. 대기 사유 키 정리를 한 번 돌린 뒤에도 다시 보내지 않는다. 현재는 이 알림이 없다.
- app/views/worker/wait-vocabulary.test.js와 app/views/monitor/card-parity.test.js: 두 종류의 배지 글자가 다르고 Worker·모니터 카드가 같은 재료를 쓴다.
- 보존 검사: server/worker/scheduler.test.js의 직렬 레인 앞자리 사례(예: `leaves a reserved resume in place behind the serial lane head`)가 그대로 통과한다. 이 스펙은 앞자리 규칙을 건드리지 않는다.

## 경계·후속

| 종류 | 저장소/rig | admission 클래스 | 분할 근거 | 선행(blocked_by) | Bead ID |
|---|---|---|---|---|---|
| 형제 | dotfiles | user_request | 별도 배포되는 workflow 절차·계약이 이 서버 규약을 쓴다 | UI-hiuv | dotfiles-1ude |

## 결정 (ADR 후보)

- 전제: ADR UI-jlov — beads-ui는 dotfiles 계약의 소비자다. 언제 사실 대기를 요청하는지는 dotfiles-1ude가 정하고 이 스펙은 요청을 받는 서버와 화면만 정한다.
- 전제: ADR UI-xy9xl — 배지 글자만 더하고 저장된 값은 바꾸지 않는다.
- 직렬 레인 순서를 지키고 풀 수 없는 대기를 보류로 뺀다 — 다른 자리가 있음: 결정의 주인은 dotfiles-1ude의 ADR 후보이고 이 저장소는 그 결정을 서버에 적용한다 → ADR 아님
- 사실 대기 보류가 확정되면 한 번 알린다 — 기본 제외 목록: 알림 종류와 문구다 → ADR 아님

## 착지 뒤 확인

1. 저장소의 배포 스크립트(`repo-ops/script/deploy`)가 서버 재시작 뒤 능력 조회를 읽어 종류 목록에 사실 대기가 있는지 확인하고, 없으면 배포를 실패로 끝낸다. 이 확인을 스크립트의 기존 라이브 확인 단계에 더하고 repo-ops/script/deploy.test.js가 목록에 사실 대기가 없을 때의 실패를 시험한다.
2. 사실 대기 보류·레인 철회·카드·알림·재개의 동작 확인은 위 검증 절의 격리된 시험이 맡고, 배포 뒤 따로 돌리는 표본 절차는 두지 않는다. 배포가 중단되면 스크립트를 다시 실행해 1번부터 확인한다.
