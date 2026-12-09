---
id: 'UI-wksu'
title: 'agy 실행별 계정 지정과 머신 로그인 대체 금지'
date: '2026-12-10'
summary: 'agy 실행은 저장소가 정한 계정을 실행별로 받아 계정별 홈에서 돌고, 계정 지정에 실패하면 머신 로그인으로 대신 실행하지 않는다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-09-repo-agy-account-pin-design.md'
bead: 'UI-wksu'
---

# agy 실행별 계정 지정과 머신 로그인 대체 금지

## Context

agy 계정은 머신에 로그인 한 자리뿐이었고 한도 정책도 서버 전체 설정 하나였다. 그래서 저장소마다 다른 agy 계정을 쓸 수 없었고, 한 계정이 한도에 걸리면 모든 저장소의 agy 작업이 함께 멈췄다.

2026-12-09 실험과 dotfiles-5q17의 남은 확인에서 계정별 전용 홈 두 개가 동시에 각자 자기 계정으로 실행되고, 한 자리의 토큰 갱신이 다른 자리와 머신 로그인을 바꾸지 않음이 확인됐다. 짝 결정은 ADR dotfiles/dotfiles-5q17(agy 실행기가 지정된 계정의 전용 홈과 잠금으로 실행하고, 지정에 실패하면 머신 로그인으로 대신 실행하지 않는다)이다.

버린 대안은 둘이다. 머신 로그인을 저장소 차례대로 바꿔 가며 실행하는 안은 서로 다른 계정이 동시에 돌 수 없어 사용자가 기각했다(2026-12-09). 계정 지정에 실패한 실행을 머신 로그인으로 대신 실행하는 안은 다른 계정의 사용량을 조용히 쓰게 된다.

스펙은 `docs/superpowers/specs/2026-12-09-repo-agy-account-pin-design.md`다.

## Decision

- agy 실행의 계정은 머신 로그인 하나가 아니라 실행마다 정한다. 저장소에 agy 항목(정책이나 기본 계정)이 저장돼 있으면 그 저장소 값만 따르고, Worker는 정한 계정을 그 실행에 고정해 `DOTFILES_AGY_ACCOUNT`로 넘긴다. 같은 저장소 세션이 맡기는 agy 하위 실행도 같은 계정으로 돈다.
- 계정 지정에 실패한 실행(자리 없음, 준비 안 됨, 실행기 종료 코드 2)은 머신 로그인으로 대신 실행하지 않고 「계정 준비 필요」로 멈춘다.
- 계정을 정한 실행의 보류·전환·모델과 사용량 검증은 그 계정에 귀속한다. 한도 뒤 전환은 머신 로그인을 바꾸지 않고 다음 실행의 계정을 바꾼다.
- 계정별 실행 능력이 없는 환경(능력 표지 부재·`unavailable`)에서는 같은 설정을 머신 로그인 순서 실행으로 지킨다. 그 순서·예약 규칙은 운영 세부다.
- 동작 규칙의 주인은 `server/worker/scheduler.js`(실행 계정 해석과 순서 대기), `server/worker/agy-active-account.js`(자리별 검증·후보 선택), `server/worker/provider-health.js`(계정별 보류), `server/limit-policy-settings.js`·`server/workspace-accounts.js`(저장소 agy 정책과 기본 계정), `server/routes/account-login.js`(계정별 로그인), dotfiles `src/shell/bin/agy-auth`와 `docs/agents/agy-runtime.md` 「계정별 실행」 절이다.

## Consequences

- 함께 움직이는 소비자: beads-ui 저장소 정책·기본 계정 저장(`server/limit-policy-settings.js`, `server/workspace-accounts.js`, `server/worker/exec-enums.js`), 실행 환경과 계정 해석(`server/worker/scheduler.js`, `server/worker/runner/agy.js`), 계정별 보류 표적(`server/worker/provider-health.js`), 계정별 로그인 버튼(`server/routes/account-login.js`, `app/views/usage-meter.js`), 계정 탭의 agy 묶음(`app/views/settings-dialog/`), dotfiles agy 실행 입구(`DOTFILES_AGY_ACCOUNT`, `agy-auth login|usage|models`). 되돌리려면 이들을 같이 바꿔야 한다.
- 같은 머신에서 저장소마다 다른 agy 계정이 동시에 돈다. 준비되지 않은 계정을 정한 저장소의 agy 실행은 사람이 그 계정을 재로그인할 때까지 멈춘다.
- 저장소에 agy 항목이 없는 저장소와 터미널에서 사람이 직접 띄우는 `agy`는 지금처럼 서버 전체 설정과 머신 로그인을 따른다. 서버 전체 agy 설정의 쉬는 중 전환·복귀는 머신 로그인에만 적용한다.
- 머신 로그인 재로그인의 복귀 기록 규칙(ADR UI-lruxt)은 그대로이며 계정별 로그인에는 적용하지 않는다.
