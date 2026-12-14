---
scope:
  - generated/contracts/execution-defaults.json
  - generated/contracts/execution-defaults.provenance.json
  - server/auto-pool-store.js
  - server/routes/auto-pool.js
  - server/ws/auto-pool-handlers.js
  - server/worker/execution-defaults.js
  - server/worker/runner-catalog.js
  - app/data/auto-pool-store.js
  - app/views/settings-dialog/
  - app/protocol.md
---

# 자동 배정 설정에서 공통 등급표 사용

UI-1800 · 기준 d838d155cc07ae7b87f0ff84cea05b596abb0f1a

## 목표

사용자가 설정 창에서 본 등급별 후보와 실제 실행기가 읽는 후보를 일치시킨다. dotfiles-iwq07의 `docs/superpowers/specs/2026-12-14-delegation-tiers-design.md` 중 ‘두 저장소의 접점’을 공유 응답 기준으로 쓴다. 새 판독기가 배포된 뒤 이 변경을 구현한다.

비목표:
- jev 호출, 판단 기준 정의, 실행 중인 작업의 재배정, 저장소별 설정 추가.
- 총괄·정식 리뷰·직접 지정 모델이나 기존 프리셋의 변경.

## 검증된 전제

- 저장소는 구현 후보를 두 개로 제한하지만 Codex 별칭 Astra를 받는다 — server/auto-pool-store.js:49-55,142-160,234-259, server/auto-pool-store.test.js:149-158.
- 서버는 설정 전체를 판본이 맞을 때만 교체한다. 조회 응답은 판본 1로 저장값을 그대로 보낸다 — server/auto-pool-store.js:384-439, server/routes/auto-pool.js:16-45.
- 화면은 낮은 자리와 높은 자리를 사용한다. 이름·강도·기본값은 서버의 후보 정보에서 온다 — app/views/settings-dialog/auto-pool-section.js:1-19, server/ws/auto-pool-handlers.js:87-109.
- 실행 기본값 사본은 원본 커밋과 파일 내용으로 검증할 수 있다 — generated/contracts/execution-defaults.provenance.json:1-8, server/worker/execution-defaults.js:81-102.
- 이 저장소의 기본 구현 모델은 Astra 고정이고 강도만 자동이다 — `bd kv get workflow_session_defaults --json`에서 확인.

## 설정 화면

‘프리셋·모델’에서 Claude·Codex·agy 각각의 공통 등급, 역할 예시, 기본 모델과 실제 설정을 보여 준다. 추출은 조사 전용으로 표시한다. 일반·심층·최고난도는 자동 구현 모델을 따로 선택할 수 있다. 기본 Codex는 추출 Luna, 구현 Terra·Sol·Astra 순이다. 등급별 선택이 일반 조사에는 영향을 주지 않는다고 안내한다.

기본값 따르기, 자동 구현 제외, 모델 하나로 고정, 등급별 지정, 강도 하한·상한을 지원한다. 여러 등급에 같은 모델을 고를 수 있다. 계정 목록에서 사라진 고정 버전은 표시와 경고를 유지한다. 모델을 직접 바꾸지 않은 채 다른 도구만 수정해도 기존 선택이 사라지지 않는다. 고정 모델이 실제 계정에서 실행될지는 실행 시 확인한다.

모델과 추론 강도는 각각 자동으로 둔 항목만 바뀐다고 안내한다. 두 저장소의 기존 Astra 고정값은 유지한다. 이때도 자동 강도는 공통 기준과 설정한 범위를 따른다. 화면은 모델 이름을 보고 강도를 지정하거나 Codex만 한 단계 내리지 않는다.

등급·기본값·자동 허용 여부는 dotfiles 배포 커밋에서 가져온 실행 기본값과 출처 파일로 제공한다. 계열을 나열하는 화면 전용 규칙은 두지 않는다. 고정 사본의 등급 정보가 없거나 검증에 실패하면 새 등급 편집만 비활성화하고 기존 설정과 다른 탭은 보존한다. 화면은 `docs/design-system.md`의 공용 부품과 폭 기준을 따른다.

## 호환과 저장

1. 서버는 기존 설정을 열어도 자동으로 다시 쓰지 않는다. 기존 두 후보는 첫째를 일반, 둘째를 심층과 최고난도로 표시한다. 빈 목록·단일 후보·기본값 추종을 구별한다. 사용자가 해당 도구를 편집한 경우에만 새 형식으로 저장한다. 제외는 빈 목록, 단일 모델 고정은 기존 한 항목 형식도 허용한다.
2. 설정 채널, 화면의 임시 편집값, 디스크, 조회 응답이 같은 의미를 유지한다. 새 설정은 `tiers` 세 자리와 `effort` 범위를 함께 저장한다. `GET /api/auto-pool`은 `schema: 2`로 저장한 도구만 반환한다. 같은 응답 안의 기존 `models` 항목도 보존한다. 기본값은 화면의 후보 정보로만 보낸다.
3. 지원하지 않는 계열·잘못된 등급·강도 역전·두 형식 혼용을 거절한다. 구형 화면이 새 등급을 소실시키는 저장은 차단하고 새로고침을 안내한다. 서버가 발행한 판본과 일치할 때만 설정 전체를 원자적으로 교체한다. 충돌 시 임시 편집값을 보존해 다시 확인할 수 있게 한다. 중단·실패 시 마지막으로 저장된 문서에서 재개하고 자동 재저장하지 않는다.

## Test scope

| 확인할 결과 | 검증과 변경 전 차이 |
| --- | --- |
| 세 등급 저장·재시작·조회와 기존 0·1·2개 호환, 충돌·저장 실패 시 원본 보존 | `server/auto-pool-store.test.js`, `server/routes/auto-pool.test.js`. 현재 세 자리를 저장하거나 새 응답을 보낼 수 없다. 기존 판본 충돌은 보존 검사다. |
| 동일한 후보 검증과 이전 화면의 덮어쓰기 방지 | `server/ws/auto-pool-handlers.test.js`, `server/worker/execution-defaults.test.js`, `server/worker/runner-catalog.test.js`. 현재 공통 등급 정보가 없다. 고정 사본 검증은 보존 검사다. |
| 기본값·제외·단일·등급별 지정, 모델 고정과 자동 강도의 구별, 설정 미변경 시 보존과 충돌 안내 | `app/views/settings-dialog/auto-pool-section.test.js`. 현재 낮은 자리와 높은 자리만 있다. 격리 서버에서 설정 창을 열어 390×844와 1280×900에서 각 항목과 저장 버튼을 확인한다. |

격리 서버에 지정한 Codex 세 후보, 기존 두 후보, 생략 도구가 섞인 응답을 dotfiles-iwq07의 판독기로 읽는다. 화면과 실제 해석 결과의 후보·강도·판본이 같아야 한다. 사본과 합친 커밋의 원본 바이트를 대조하고 저장소의 인계 전 검증을 수행한다.

## 착지 뒤 확인

1. beads-ui 배포가 고정 사본·출처를 검증하고 공유 서비스를 재시작한다. 담당 세션은 실행 경로·포트·응답과 설정 화면의 기본값을 확인한다.
2. 공유 설정은 쓰지 않고 새 응답을 설치한 dotfiles 판독기로 읽어 판본·실제 후보를 비교한다. 중단 뒤에는 서비스에 반영된 커밋과 설정 판본 확인부터 재개한다.

## 경계·후속

| 종류 | 저장소/rig | admission 클래스 | 분할 근거 | 선행(blocked_by) | Bead ID |
| --- | --- | --- | --- | --- | --- |
| 형제 | dotfiles | user_request | next_owner_requires_prior_acceptance_and_handoff. 이 설정을 읽을 판독기와 공통표를 먼저 배포한다. | 없음 | dotfiles-iwq07 |

## 결정 (ADR 후보)

- 전제: ADR UI-qjiq — dotfiles 계약은 고정한 사본으로 소비하고 배포 시 다른 저장소를 직접 읽지 않는다.
- 전제: ADR dotfiles/dotfiles-2phhc-9 — 사용자가 정한 구현 설정은 이 서버가 소유한다.
- 서버 전역 설정의 위치를 유지하면서 순서에 기대던 두 후보를 등급별 선택으로 전환한다. 되돌리려면 두 저장소의 판독기와 설정 화면·서버·기존 문서 처리가 함께 움직여야 한다. 같은 모델을 여러 등급에 두는 이유와 추출 전용 행이 화면만으로는 드러나지 않는다. 두 칸만 유지하면 Terra·Sol·Astra를 함께 쓸 수 없으므로 호환 판독 비용을 감수한다. 이 경계는 양쪽 저장소에 걸친다. `summary`: "자동 구현 설정은 beads-ui 서버가 전역으로 소유하고 공통 등급별 후보와 기존 설정을 함께 제공하며 dotfiles는 조회 API로 읽는다" → ADR, supersede UI-y7h1
