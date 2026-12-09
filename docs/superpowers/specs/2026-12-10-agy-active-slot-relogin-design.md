---
scope:
  - server/routes/account-login.js
  - server/routes/account-login.test.js
---

# UI-mgai · 이름이 `active`인 agy 슬롯의 재로그인을 그 슬롯으로 보낸다

## 목표

계정별 실행 능력이 있는 환경에서 사용량 표의 「재로그인」은 누른 행의 계정을 다시 로그인한다. 저장된 격리 슬롯의 이름이 문자 그대로 `active`이고 그 슬롯이 활성 계정이어도, 그 행의 재로그인은 머신 로그인을 다시 열지 않고 그 슬롯의 계정별 로그인으로 간다. 머신 로그인을 다시 여는 것은 저장된 활성 슬롯이 없어 목록 끝에 붙는 「현재 로그인」 합성 행뿐이다.

## 검증된 전제

기준은 origin/main의 `2e8378e4133af724b947624c5d7480d6c41bf17f`(UI-wksu 착지)다.

- 재로그인 시작은 요청 본문만으로 머신 재로그인을 정한다: 키가 `active`이고 `active: true`이면 계정별 실행 능력이 있어도 머신 로그인 예약을 잡는다 — server/routes/account-login.js:2832,2837
- 머신 로그인 예약은 슬롯 목록을 읽기 전에 잡힌다 — server/routes/account-login.js:2625
- 합성 행 조건(저장 슬롯 수 + 1 번째, 활성 슬롯 없음, 키 없음 또는 `active`)은 예약 뒤의 준비 단계에만 있다 — server/routes/account-login.js:2475,2497
- 사용량 응답은 슬롯 목록 읽기가 성공했을 때 활성 슬롯이 격리돼 있으면 슬롯 이름을 키로 `active: true` 행을 내고, 활성 슬롯이 없을 때만 키 `active`의 합성 행을 붙인다. 목록 읽기가 실패하고 실시간 사용량만 읽힌 경우에도 합성 행이 붙으므로, 화면의 합성 행만으로 저장된 활성 슬롯이 없다고 단정할 수 없다 — server/routes/agy-usage.js:62,299,329,343,364
- 화면의 재로그인 버튼은 행의 키와 활성 여부를 그대로 보낸다 — app/views/usage-meter.js:2263
- dotfiles `agy-auth`의 슬롯 이름 규칙은 `active`를 막지 않는다 — dotfiles `5ecffc1fa` src/shell/bin/agy-auth:86
- 저장소별 agy 계정 고정은 슬롯 키가 아니라 이메일(`policy_email`)로 저장되고, 계정별 보류 표적은 슬롯 다이제스트라 `agy:active`와 겹치지 않는다 — app/views/settings-dialog/account-catalog.js:93, server/worker/scheduler.js:6354
- 머신 로그인 자체를 다시 로그인할 때만 머신 잠금 방식을 쓴다는 것이 UI-wksu의 승인된 동작이다 — docs/superpowers/specs/2026-12-09-repo-agy-account-pin-design.md §5(97행)

## 판정

계정별 실행 능력이 있을 때(`agy.isolation()`이 `true`) agy 재로그인 시작은 머신 로그인 예약을 잡기 전에 슬롯 목록을 한 번 읽고, 다음을 모두 만족할 때만 머신 재로그인으로 정한다.

1. 목록 읽기가 성공했다.
2. 요청 번호가 저장 슬롯 수 + 1이다.
3. 저장된 활성 슬롯이 없다.
4. 요청 키가 `active`이고 `active: true`가 왔다. 키를 생략한 요청은 머신 재로그인이 아니며, 그 번호에 저장 슬롯이 없으면 지금처럼 예약 없이 `account_not_found`로 거절한다.

요청 번호에 저장 슬롯이 있으면 이름과 관계없이 그 슬롯의 계정별 재로그인이다. 머신 로그인 예약을 잡지 않고, 로그인 세션은 그 슬롯을 대상으로 한다. 이름이 `active`인 활성 격리 슬롯도 이름이 다른 같은 슬롯과 똑같이 처리된다. 요청 키가 그 슬롯 이름과 다르면 지금처럼 `account_not_found`로 거절한다.

계정별 실행 능력이 있는데 목록 읽기가 실패하면 `account_list_unavailable`로 거절하고 예약도 로그인 창도 열지 않는다. 합성 행인지 저장 슬롯인지 가릴 근거가 없을 때 머신 로그인으로 넘어가지 않는다.

머신 재로그인으로 정해 예약을 잡은 뒤 준비 단계가 목록을 다시 읽는다. 다시 읽기가 실패하면 `account_list_unavailable`로 끝내고 예약을 놓으며 로그인 창을 열지 않는다(계정별 실행 능력이 없을 때 활성 행이 목록 실패를 넘어가는 지금 동작은 이 경우에 쓰지 않는다). 다시 읽기는 성공했지만 합성 행 조건이 깨졌으면(그 사이 슬롯이 저장된 경우) `account_not_found`로 끝내고 예약을 놓는다.

계정별 실행 능력이 없는 환경은 바꾸지 않는다. 그 환경의 agy 로그인은 모두 머신 로그인이고, 목록 읽기 실패 때 활성 행 재로그인을 허용하는 지금 동작을 유지한다.

클라이언트 요청 모양(`key`, `active`)과 사용량 응답의 합성 행 키는 바꾸지 않는다.

## 검증

`server/routes/account-login.test.js`:

- 계정별 실행 능력이 있고 활성 격리 슬롯 이름이 `active`일 때 번호 1·키 `active`·`active: true` 재로그인이 머신 예약(`begin`)을 부르지 않고 그 슬롯의 계정별 로그인으로 시작한다. 지금은 머신 예약을 잡아 실패한다.
- 계정별 실행 능력이 있고 활성 슬롯이 없을 때 합성 행 번호·키 `active`·`active: true` 재로그인은 머신 예약을 잡는다(보존).
- 계정별 실행 능력이 있고 목록 읽기가 실패하면 키 `active`·`active: true` 재로그인이 `account_list_unavailable`로 거절되고 예약을 잡지 않는다. 지금은 머신 재로그인으로 시작해 실패한다.
- 계정별 실행 능력이 있고 활성 슬롯이 없을 때 키를 생략하고 `active: true`만 보낸 합성 행 번호 재로그인은 머신 예약을 잡지 않고 `account_not_found`로 거절된다(보존).
- 머신 재로그인으로 정한 뒤 준비 단계 목록 다시 읽기가 실패하면 `account_list_unavailable`로 끝나고 예약이 풀리며 로그인 창이 열리지 않는다. 지금은 활성 행이라 로그인을 계속해 실패한다.
- 머신 재로그인으로 정한 뒤 준비 단계 목록에 그 번호의 슬롯이 생겼으면 `account_not_found`로 끝나고 예약이 풀린다.
- 기존 `starts the active agy relogin when the slot list is unavailable`(능력 없음)과 `refuses a saved agy slot named active when the slot list is unavailable`는 그대로 통과한다(보존).

저장소 검증 묶음(`npm run tsc`, `npm run lint`, `npx prettier --check <변경 파일>`, `npx vitest run --reporter=dot`)이 통과한다.

## 결정 (ADR 후보)

- 없음 — UI-wksu 스펙 §5의 승인된 동작(머신 로그인 자체만 머신 잠금 방식)을 코드가 지키게 하는 결함 수정이다. 판정 근거만 요청 본문의 키 문자열에서 서버가 읽은 슬롯 목록으로 옮기고 요청·응답 계약은 그대로 둔다.

## 착지 뒤 확인

1. 배포 담당이 병합된 커밋의 저장소 배포 절차를 실행하고 공유 서버의 실행 경로·포트·HTTP 응답을 확인한다.
2. 중단되면 같은 커밋의 배포 기록에서 미완료 단계부터 확인한다.
