---
scope:
  - server/worker/compare-projection.js
  - server/worker/compare-projection.test.js
  - docs/superpowers/specs/2026-12-03-compare-task-unit-impl-model-view-design.md
  - app/protocol.md
---

# 비교 탭에서 이름에 역할이 없는 Codex 구현 실행 찾기

UI-dj2a · 2026-12-12

## 목표

`dotfiles-tcd1p`처럼 Astra high가 SOL medium에 구현을 맡긴 작업은 `astra → sol` 그룹의 `high` 줄에 집계하고, 펼친 세션에는 `astra · high → sol · medium`을 표시한다. 첫 리뷰에서 반려된 작업은 고친 뒤 승인됐어도 첫 리뷰 통과로 세지 않는다.

비목표:

- 종료된 실행 기록, Bead 메타데이터, 실행·리뷰 영수증의 쓰기 및 소급 갱신
- 비교 화면에 표시하는 리뷰 판정 기준, 사용량 집계, 응답 형식 및 오케스트레이터 강도별 하위 줄의 변경

## 검증된 전제

기준 커밋은 `be7746b234d21122588a1938b46865e6cb839be8`이다.

- 비교 서버는 자식 경로에 `implement` 또는 `impl` 패턴이 있을 때 Codex 자식을 기존 구현 목록에 넣는다. `/root/p1`은 이 규칙에 걸리지 않는다 — `server/worker/compare-projection.js:1417`, `server/worker/compare-projection.js:1425`.
- 시도에 보존된 `receipt_check`에는 파싱된 영수증이나 예전 문자열이 남는다. 구현 실행을 확인할 때는 각 시도의 기록 범위가 이미 정해져 있다 — `server/worker/compare-projection.js:187`, `server/worker/compare-projection.js:283`, `server/worker/codex-children/accumulate.js:39`.
- 종료된 `dotfiles-tcd1p-1797082433223-8`은 `receipt_check.ok=true`이고 단일 `delegated:gpt-6.2-sol:medium` 영수증과 같은 모델·강도의 완료 자식 `/root/p1`을 보존한다. 관측의 구현 리뷰는 별도 agy `review-consult`다 — 로컬 시도 레코드에서 상태·역할·모델·강도·영수증을 `jq`로 대조했다.
- 첫 리뷰와 최신 라운드는 별도 입력에서 계산한다. 실제 Bead는 첫 리뷰 `REVISE`(차단 1·경미 1), 최신 `r2 APPROVE`, PR #826을 보존한다. 같은 실제 입력을 `buildCompareModel`에 넣으면 `astra → 관측 기록 없음` 그룹에 첫 리뷰 통과 0/1이 나온다 — `server/worker/compare-projection.js:1513`, `server/worker/compare-projection.js:1792`, `bd show dotfiles-tcd1p --json`.

## 연결 규칙

1. 기존 역할 표시로 찾은 구현 실행을 우선한다. 세션에 그런 실행이 하나라도 있으면 그 세션의 보충 연결을 생략한다. 리뷰 실행 분류도 기존대로 유지한다.
2. 명시적인 구현 실행이 비어 있을 때만 같은 시도의 `receipt_check.ok === true`인 단일 `delegated` 실행 영수증을 읽는다. 기존 파서의 파싱된 객체와 예전 문자열 형태를 읽고, 40자리 16진수 커밋 SHA와 비어 있지 않은 모델·강도를 요구한다. 구현 단위별 영수증 목록이 있거나 `main`·누락·형식 오류인 영수증은 연결 근거로 쓰지 않는다. Bead의 현재 영수증이나 설정에서 다른 시도로 값을 가져오지 않는다.
3. 같은 시도의 `codex_children` 중 `done`이고 경로와 모델·강도가 기록된 행만 후보로 삼는다. 경로에 리뷰 표시(`review`)가 있거나 `advisor`, `spec`, `plan`이 역할 이름으로 드러나는 행은 제외한다. 남은 행에서 전체 모델 ID와 강도가 영수증에 일치하는 행이 정확히 하나일 때 실제 관측값을 구현 목록에 넣는다. 모델 ID는 `codex:` 공급자 접두어 표기만 맞추며, 버전이 다른 ID나 화면에 보이는 짧은 이름으로 같다고 판정하지 않는다. 화면 이름은 기존 정규화를 거친다.
4. 일치 후보가 없거나 둘 이상이면 보충 연결을 생략한다. 구현 실행이 없는 세션은 기존 작업 집계와 같은 위임 판정(`impl_actor.kind`가 `delegated` 또는 `mixed`)으로 `관측 기록 없음`을 표시한다. 이 표기 판정은 보충 연결에 필요한 영수증의 검사 성공 여부나 단위 수와 무관하다. 작업 전체에 구현 실행이 하나도 없고 어느 세션이든 위임으로 판정하면 작업도 `관측 기록 없음`이다. 위임 판정이 없고 관측이 남은 직접 구현의 기존 표기는 유지한다.

이 연결에는 실제 완료 관측이 필요하다. 영수증은 연결에 쓰고, 모델과 강도 표시는 관측에서 읽는다. 한 작업의 모든 시도를 합치는 집계, `effort_combo`, 리뷰 기록 우선순위 및 통과율 계산은 기존 규칙을 적용한다.

## 구현 순서

1. 비교 서버 테스트에서 실제 사례 모양의 입력으로 모델 그룹·세션 줄·리뷰 수치와 미확인 사례를 고정한다.
2. 비교 서버에서 구현 실행 목록을 만들 때 보충 연결을 한 번 계산한다. 작업 집계와 세션 표시에서 이를 함께 읽는다.
3. 12월 3일 비교 설계의 §4.1과 `app/protocol.md`에 연결 조건을 반영한다. 표본 실행 기록을 읽기 전용으로 다시 투영하고 사전 인계 검증을 실행한다.

## Test scope

- `server/worker/compare-projection.test.js`의 `buildCompareModel` 재현 테스트. Astra high의 완료 자식 `/root/p1`인 `gpt-6.2-sol` medium과 단일 위임 영수증을 넣고 `astra → sol` 그룹과 `high` 하위 줄, 세션 조합, `effort_combo`의 `high → medium`, 작업 1회를 확인한다. 파싱된 영수증과 예전 문자열 영수증 모두 같은 결과를 내야 한다. 기존 코드는 자식 경로를 구현으로 분류하지 못한다. 첫 리뷰 0/1, 차단 1·경미 1, 최신 r2 승인, PR #826은 같은 입력의 보존 검사다.
- 같은 파일에서 일치 후보 둘, 모델 또는 강도 불일치, 상태 미완료, 리뷰·설계·계획 역할만 일치하는 사례의 세션 줄에 `관측 기록 없음`이 나오는지 확인한다. 거부된 단일 위임 영수증과 구현 단위별 `delegated`·`mixed` 영수증도 관측이 있고 명시된 구현 실행이 없으면 같은 값을 보인다. 기존 세션 줄은 이 경우 모두 `직접 구현`을 보여 준다. 작업 줄의 `관측 기록 없음`은 보존 검사다.
- 보존 검사에서는 관측이 전혀 없는 위임 세션의 `관측 기록 없음`, 자식 관측만 있고 영수증이 비었거나 `main`인 세션의 `직접 구현`, 명시적인 구현 실행이 있을 때 그 실행만 사용하는 규칙을 확인한다.
- 명령은 `npx vitest run server/worker/compare-projection.test.js`다. 이후 실제 `dotfiles-tcd1p`의 영수증·관측·리뷰를 읽어 `buildCompareModel`로 위 그룹·세션·리뷰 값을 대조한다. 대상 시도 ID와 PR 번호만 남기고 원본 실행·리뷰 기록은 테스트 저장소에 넣지 않는다.

## 착지 뒤 확인

1. Worker 추적 머지는 Worker가 머지된 `repo-ops/config.toml`의 `[deploy]`로 배포하고 결과와 커밋을 확인한다. 세션 직접 머지의 배포 및 readback은 해당 세션이 맡는다.
2. 배포 담당자는 공유 서비스의 경로·포트·HTTP 응답을 확인한다. 중단된 경우 해당 커밋의 배포 결과 조회부터 재개한다.

## 결정 (ADR 후보)

- 없음 — 저장된 관측을 사용하는 원칙과 응답 계약을 유지하는 비교 탭 내부의 판정 보완이다.
