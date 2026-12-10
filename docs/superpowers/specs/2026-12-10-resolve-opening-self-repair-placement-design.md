---
scope:
  - server/worker/authoring-evidence.js
  - server/worker/queue-store.js
  - server/worker/resolve-session.js
  - server/worker/direction-inquiry.js
  - server/worker/tmux-launcher.js
  - server/worker/scheduler.js
  - server/worker/queue-place.js
  - server/routes/worker-queue.js
  - server/app.js
  - repo-ops/script/deploy
---
# 해소 대화의 개설 기록을 배치 가드에 내주고 자가 수리 배치를 다시 대조한다 (UI-enhw)

## 목표

Worker가 연 자가 수리 대상 대화가 수정 Bead를 대기열에 올릴 때, 배치 가드가 "이 세션은 서버가 그 실패 행 때문에 연 대화"임을 서버 기록으로 확인할 수 있게 한다. 서버는 그 증빙을 실은 배치 요청을 자기 기록으로 다시 대조한다.

자가 수리 대상 대화는 두 종류다. 실패 해소 대화(`kind: 'resolve'`)와, 멈춤 사유에 `recovery:no_progress`가 있는 멈춤 대화(`kind: 'inquiry'`)다. 이 문서에서 "해소 대화"는 둘을 함께 가리킨다.

사례(2026-12-10): dotfiles-k8qo의 실패 해소 대화가 수정 Bead UI-hfko를 만들어 배치하려 했으나 가드가 거절해 사용자에게 진입 질문을 했다. 가드가 읽을 수 있는 서버 기록은 스펙 작성 대화의 개설 기록뿐이고, Bead의 `auto_fix_for` 표시는 세션이 직접 쓰는 값이라 근거가 못 된다.

가드가 무엇을 대조해 질문을 면제하는지는 dotfiles-g9xs가 정한다. 이 스펙은 기록, 조회, 개설 표식, 서버 쪽 재대조를 정하고 두 저장소가 함께 쓰는 이름을 확정한다.

비목표:
- 가드의 면제 조건과 절차 문서 — dotfiles-g9xs
- 스펙 작성 대화의 개설 기록과 그 조회 경로의 뜻·형식
- 자가 수리를 할지 말지의 판정, 수정 대기와 재실행
- 증빙 없는 배치 요청의 처리

## 검증된 전제

기준은 origin/main `00a2562ccf85cc674f0cd930e0fa82c2b3971722`.

- 실패 해소 대화의 실행 기록은 `kind: 'resolve'`, 실패 행 키(Bead ID 또는 `repo-op:<id>`), 런타임 세션 ID를 담는다 — server/worker/resolve-session.js:1558-1568, :1818-1821, server/worker/queue-store.js:608-612
- 멈춤 대화의 실행 기록은 `kind: 'inquiry'`이고 멈춤 사유를 `conversation.stop`에 담는다. 수정 대기는 그 사유에 `recovery:no_progress`가 있을 때만 받는다 — server/worker/direction-inquiry.js:847-862, server/worker/scheduler.js:21463-21472
- 세션 ID는 실행 때 알 수도 있고 나중에 창에서 읽어 채울 수도 있다 — server/worker/queue-store.js:612-615
- 서버는 대화를 열기 전에 개설 예약 파일을 남기고, 실행 기록이 없는 창을 발견하면 그 파일로 기록을 되살린다. 파일이 없어도 창 표지만으로 `source: 'recovered'` 기록을 만든다 — server/worker/tmux-launcher.js:278-311, :335-349, server/worker/scheduler.js:22403-22426
- 수정 대기 결과를 받은 대화는 `exiting`으로 바뀌고 창이 사라지면 실행 기록이 지워진다. 정리 시각이 채워지지 않는 종료가 있다 — server/worker/scheduler.js:14556-14559, :21032-21044
- 개설문은 서버가 만들어 일반 프롬프트로 넘긴다 — server/worker/resolve-session.js:1798-1816
- 스펙 작성 개설 기록은 `authoring`이 실린 실행 기록에서만 생기고 세션 ID로 찾는다. 조회는 요청의 저장소와 기록의 저장소가 같을 때만 돌려준다 — server/worker/queue-store.js:5074-5096, server/routes/worker-queue.js:185-208, server/app.js:222
- 배치 요청에 작성 증빙이 실리면 서버가 개설 기록과 다시 대조하고, 실리지 않으면 대조 없이 처리한다. 자리 쓰기는 비동기 대조 뒤에 저장소별로 따로 일어난다 — server/routes/worker-queue.js:337-357, server/worker/authoring-placement.js:28-41, server/worker/queue-place.js:494, :645
- 배포 스크립트는 조회 경로의 판본을 전용 세션 값으로 읽어 확인한다 — repo-ops/script/deploy:431, server/routes/worker-queue.js:188-195

## 해소 개설 기록

서버는 자기가 연 해소 대화마다 개설 기록 하나를 둔다. 기록은 판본, 세션 ID, 실패 행의 저장소 루트, 실패 행 키, 개설 표식을 담는다. 개설 표식은 대화를 열 때마다 서버가 새로 만드는 무작위 값이다.

- 기록은 서버가 직접 연 실행에서만 생긴다. 개설 예약 파일로 되살린 실행은 그 파일의 개설 표식을 이어 쓴다. 창 표지만으로 되살린 실행(예약 파일 없음)에는 기록을 만들지 않는다.
- 세션 ID가 채워질 때 조회할 수 있게 된다. 실행 때 모르고 나중에 채워져도 같다.
- 멈춤 대화는 멈춤 사유에 `recovery:no_progress`가 있을 때만 기록을 만든다. 다른 사유의 멈춤 대화에는 만들지 않는다.
- 기록은 그 개설의 실행 기록이 살아 있는 동안만 유효하다. 조회와 재대조는 매번 같은 개설 표식의 실행 기록이 있고 `live`이며 정리 시각이 비어 있는지 확인한다. `exiting`이거나 지워졌거나 정리됐으면 없는 것으로 다룬다.
- 같은 세션 ID에 다른 내용의 기록을 다시 쓰려는 실행은 기록하지 않는다.
- 서버를 재시작해도 남는다.

서버는 개설문에 개설 표식 줄을 한 줄 넣는다. 줄은 그 값 하나만 담고 줄 전체가 아래 형식과 같다. 가드는 이 줄로 "지금 대화가 시작된 메시지"를 찾는다.

```
개설 표식: <opening_id>
```

## 조회

- 결정: 조회는 `GET /api/worker/resolve-opening?session=<세션 ID>`다. 스펙 작성 조회 경로를 넓히지 않는다 — 설치된 가드는 기존 경로의 응답이 있으면 그 세션을 스펙 작성 대화로 읽는다. 같은 경로에 해소 기록을 섞으면 설치본 판본에 따라 뜻이 달라진다.

요청에 저장소를 주지 않는다. 서버는 모든 저장소의 해소 대화에서 찾는다. 수정 Bead가 실패 행과 다른 저장소에 놓이는 경우(사례의 UI-hfko와 dotfiles-k8qo)에도 읽혀야 하기 때문이다.

- 유효한 기록이 있으면 `200`과 아래 본문을 돌려준다.
- 없거나 유효하지 않으면 `404`와 `{"ok": false, "error": "opening_not_found"}`를 돌려준다.
- 세션 값이 형식에 맞지 않으면 `400`과 `{"ok": false, "error": "bad_request"}`를 돌려준다.
- 세션 값이 `repo-ops-deploy-probe`이면 `200`과 `{"version": "resolve-v1", "revision": <서버 소스 판본>}`을 돌려준다.

```json
{"version": "resolve-v1", "session": "<세션 ID>", "root": "<실패 행 저장소의 절대 경로>", "row": "<Bead ID 또는 repo-op:<id>>", "opening_id": "<개설 표식>"}
```

## 배치 요청의 재대조

- 결정: 해소 증빙은 단일 배치 요청(`POST /api/worker/queue/place`)의 `resolve_verification` 키로 받는다. 본문은 아래와 같고 다섯 필드가 모두 필수다.

```json
{"version": "resolve-v1", "session": "<세션 ID>", "row": "<실패 행 키>", "target": "<수정 Bead ID>", "opening_id": "<개설 표식>"}
```

증빙이 실린 요청은 아래가 모두 맞을 때만 자리를 준다.

1. 그 세션의 유효한 해소 개설 기록이 있고 행 키와 개설 표식이 증빙과 같다.
2. 요청이 놓으려는 Bead가 증빙의 대상이다.
3. 대상 Bead의 `route`가 `quick_fix`이고 `auto_fix_for`가 행을 가리킨다. 행 키가 `repo-op:<id>`이면 `<id>`와 비교한다. 대상은 요청의 저장소에서 읽는다.
4. 이 개설이 다른 대상을 예약하지 않았다.

대상 예약은 자리 쓰기보다 먼저 한다. 서버는 개설 기록에 대상의 저장소와 Bead ID를 한 번만 적고, 그 쓰기가 받아들여진 요청만 자리 쓰기로 넘어간다. 개설 기록은 실패 행의 저장소에 있으므로, 서로 다른 저장소로 향하는 동시 요청도 이 한 번의 쓰기에서 하나만 통과한다. 같은 대상의 요청은 예약을 이어 쓴다. 대조나 자리 쓰기가 거절되면 같은 요청 안에서 예약을 푼다. 예약과 자리 쓰기 사이에 서버가 멈추면 예약이 남고, 재시작 뒤 같은 대상의 재요청은 통과하며 다른 대상의 요청은 거절된다.

하나라도 어긋나거나 대상을 읽지 못하면 `resolve_verification_invalid` 이유로 거절하고 아무 자리도 주지 않는다. 묶음 배치 요청(`place-bundle`)에 실린 해소 증빙과, 작성 증빙과 함께 실린 해소 증빙도 같은 이유로 거절한다. 증빙이 없는 요청은 지금과 같다.

- 결정: 재대조는 서버의 기록과 대상 Bead의 메타데이터만으로 한다 — 스펙 작성 증빙처럼 설치된 dotfiles 판정을 부르면 dotfiles-g9xs가 먼저 착지해야 하고, 두 저장소의 착지 순서가 묶인다.
- 결정: 한 해소 대화가 이 증빙으로 배치할 수 있는 수정 Bead는 하나다 — 자가 수리 절차가 실패 정체당 한 번만 수리하고, 기록 하나로 여러 Bead를 올리는 길을 서버에서 닫는다.
- 결정: 해소 증빙은 단일 배치에서만 받는다 — 자가 수리 절차가 허용하는 대기열 쓰기는 수정 Bead 하나의 배치뿐이고, 묶음 배치는 다른 항목을 옮긴다. dotfiles-g9xs도 단일 배치 요청에만 증빙을 낸다.
- 결정: 사람이 눌러 연 해소 대화와 자동으로 열린 해소 대화를 구분하지 않는다 — 자가 수리 절차가 둘을 같게 다루고, 근거는 서버가 세션과 실패 행을 묶어 둔 사실이다.

## 착지 순서

이 스펙과 dotfiles-g9xs는 서로를 기다리지 않는다. 이 서버만 착지하면 새 경로를 읽는 쪽이 없어 배치 동작이 바뀌지 않는다. 개설문에 표식 줄 한 줄이 더해질 뿐이다. dotfiles-g9xs만 착지하면 가드가 기록을 읽지 못해 지금처럼 진입 질문으로 간다. 두 저장소의 시험은 위 조회 응답과 증빙 본문을 같은 예시로 쓴다.

## 검증

- server/worker/queue-store 시험: 서버가 연 `resolve` 실행과 `recovery:no_progress` 멈춤 실행에서 개설 기록이 생기고, 세션 ID가 나중에 채워져도 조회된다. 다른 사유의 멈춤 실행과 창 표지만으로 되살린 실행에는 생기지 않는다. 예약 파일로 되살린 실행은 같은 개설 표식을 쓴다. 저장·다시 읽기 뒤에도 남는다. 현재는 해소 대화에 개설 기록이 없어 실패한다.
- server/worker/resolve-session, direction-inquiry 시험: 개설문에 개설 표식 줄이 한 번 들어가고 그 값이 개설 기록과 같다. 현재는 줄이 없어 실패한다.
- server/routes/worker-queue 시험: 새 조회가 다른 저장소의 해소 대화 기록을 세션 ID만으로 위 본문 그대로 돌려준다. 없는 세션, `exiting` 실행, 지워진 실행, 정리된 실행에 `404`를, 형식이 틀린 세션에 `400`을 낸다. 배포 확인용 세션 값은 판본을 돌려준다. 수정 대기 결과 뒤(`exiting` → 기록 삭제)의 조회와 배치가 거절된다. 현재는 경로가 없어 실패한다.
- 같은 파일: 해소 증빙이 실린 단일 배치가 네 조건이 맞을 때 자리를 주고, 행 불일치·개설 표식 불일치·`auto_fix_for` 불일치·`route`가 `quick_fix`가 아님·필드 누락·두 번째 다른 대상·묶음 요청·두 증빙 동시 탑재를 각각 `resolve_verification_invalid`로 거절하며 거절 때 대기열과 예약이 바뀌지 않는다. `repo-op:` 행은 ID로 대조한다. 같은 대상의 재요청은 통과한다. 현재는 증빙 필드를 읽지 않아 실패한다.
- 같은 파일: 서로 다른 저장소의 두 대상을 같은 개설로 동시에 요청하면 하나만 자리를 얻는다. 예약 뒤 자리 쓰기 전에 멈춘 상태를 다시 읽으면 같은 대상은 통과하고 다른 대상은 거절된다.
- 보존 검사: 스펙 작성 조회와 작성 증빙 배치의 기존 사례(server/routes/worker-queue.test.js, server/worker/spec-authoring.test.js), 증빙 없는 배치의 기존 사례가 그대로 통과한다.

## 경계·후속

| 종류 | 저장소/rig | admission 클래스 | 분할 근거 | 선행(blocked_by) | Bead ID |
|---|---|---|---|---|---|
| 형제 | dotfiles | user_request | 별도 배포되는 가드와 절차 문서가 이 기록을 읽는다 | 없음 | dotfiles-g9xs |

## 결정 (ADR 후보)

- 전제: ADR UI-jlov — beads-ui는 dotfiles 계약의 소비자다. `auto_fix_for`와 `route`는 계약의 키를 읽는 것이고, 면제 조건은 dotfiles-g9xs가 정한다.
- 자가 수리 배치의 근거를 Bead 표시가 아니라 서버의 해소 개설 기록에 둔다 — 다른 자리가 있음: 결정의 주인은 dotfiles-g9xs의 ADR 후보이고 이 저장소는 기록과 재대조를 제공한다 → ADR 아님
- 해소 기록을 별도 조회 경로로 낸다 — 되돌리기 쉬움: 읽는 쪽이 dotfiles-g9xs 한 곳이고 경로 이름과 응답 한 곳의 선택이다 → ADR 아님

## 착지 뒤 확인

1. 저장소의 배포 스크립트(`repo-ops/script/deploy`)가 서버 재시작 뒤 새 조회 경로를 배포 확인용 세션 값으로 읽어 `resolve-v1` 판본이 돌아오는지 확인하고, 아니면 배포를 실패로 끝낸다. 이 확인을 스크립트의 기존 조회 경로 확인 옆에 더한다.
2. 기록·조회·재대조의 동작 확인은 위 검증 절의 시험이 맡는다. 배포가 중단되면 스크립트를 다시 실행해 1번부터 확인한다.
