---
id: 'UI-lruxt'
title: 'agy 비활성 재로그인의 복귀 기록과 시작 정리 복귀'
date: '2026-12-05'
summary: 'agy 비활성 계정 재로그인의 원래 활성 자리는 agy-auth의 디스크 복귀 기록(소유자 표지 포함)에 남고, 복귀는 다른 계정의 지금 로그인을 어디에도 저장하지 않고 버린 채 그 자리로 되돌린다; 로그인 도중 서버가 죽어 남은 기록은 다음 beads-ui 서버 시작 정리가 소유 서버가 죽은 것만 골라 되돌리며, 일반 switch의 저장 안 된 로그인 보호는 그대로다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-05-agy-relogin-checkpoint-restore-design.md'
bead: 'UI-lruxt'
---

# agy 비활성 재로그인의 복귀 기록과 시작 정리 복귀

## Context

ADR UI-qlxsw는 agy 자격이 머신에 한 자리이고, 자격을 바꾸는 동작은 agy 실행이 없을 때 하나씩만 돌며, 시작 정리는 죽은 서버의 잔재만 건드린다고 정했다. 이 ADR은 그 결정을 바꾸지 않고 그 범위 안에서 복귀 수단을 더한다. 짝 결정은 ADR dotfiles/dotfiles-dc7mv-2(agy 계정 자동 전환은 사용자가 수용한 위험)다.

활성 계정이 아닌 agy 계정을 화면에서 재로그인하면 머신 전역 활성 계정이 잠시 그 계정으로 바뀐다. 로그인이 끝나면 원래 활성 자리로 돌아가야 하는데, 일반 `agy-auth switch`는 저장하지 않은 지금 로그인을 지키려고 전환을 거부한다. 또 로그인 도중 서버가 죽으면(배포 재시작 포함) 원래 자리를 기억하는 것이 메모리뿐이라 아무도 되돌리지 못한다.

버린 대안은 둘이다. `switch --discard-active`는 단순하지만 원래 자리가 메모리에만 남아, 배포 재시작과 겹치면 사람이 고쳐야 한다. 잠금을 쥔 채 로그인 전체를 감싸는 명령은 단계 사이 틈이 없지만 로그인 창 처리 전체를 바꿔야 한다.

스펙은 `docs/superpowers/specs/2026-12-05-agy-relogin-checkpoint-restore-design.md`이고, 재로그인 호출부는 UI-0nk1k가, `agy-auth` 쪽 구현은 dotfiles가 맡는다.

## Decision

- agy 비활성 계정 재로그인은 시작할 때 원래 활성 자리를 `agy-auth`의 디스크 복귀 기록에 소유자 표지(`bdui:<서버 pid>:<로그인 세션 id>`)와 함께 남긴다.
- 복귀(`agy-auth restore --owner <표지>`)는 다른 계정의 지금 로그인을 어디에도 저장하지 않고 버린 채 기록된 자리로 되돌린다. 일반 `switch`의 저장 안 된 로그인 보호는 그대로다.
- 로그인 도중 서버가 죽어 남은 기록은 다음 beads-ui 서버의 시작 정리가 되돌린다. 표지가 `bdui:<pid>:` 모양이고 그 pid가 이 프로세스가 아니며 죽은 것일 때만 되돌리고, 살아 있는 다른 서버의 기록과 `bdui:`가 아닌 표지의 기록은 건드리지 않는다.
- 시작 정리는 첫 대기 전에 agy 자격 변경 표지를 잡아 복귀 판정 전에 agy 실행이 뜨지 않게 하고, 복귀에 성공했을 때만 표지를 놓은 뒤 agy 보관값을 버린다(ADR UI-qlxsw의 순서).
- 동작 규칙의 주인은 dotfiles `src/shell/bin/agy-auth`와 `docs/agents/agy-runtime.md` "계정 도구" 절, beads-ui `server/routes/account-login.js`의 시작 정리(`cleanupStale`)와 `server/routes/agy-usage.js`의 목록 해석(`parseAgyAuthList`)이다. 재시도 간격·횟수는 `account-login.js`의 상수가 소유한다.

## Consequences

- 함께 움직이는 소비자: dotfiles `agy-auth`의 `checkpoint`·`restore` 명령과 `list --json`의 `checkpoint`·`capabilities.restore` 키, beads-ui `server/routes/account-login.js`(시작 정리), `server/routes/agy-usage.js`(목록 해석과 화면 응답의 `capabilities.restore`), `app/views/usage-meter.js`(`restore_pending` 실패 문구), UI-0nk1k의 재로그인 호출부. 되돌리려면 이들을 같이 바꿔야 한다.
- 서버 시작만으로 머신 전역 agy 활성 계정이 바뀔 수 있다. 그때 버려지는 것은 죽은 서버가 띄웠던 재로그인 도중의 로그인뿐이다.
- 복귀 기록이 남아 있는 동안 `agy-auth`는 전환·삭제를 `restore_pending`으로 거부하고, 화면은 그 행에 원인과 복구 절차를 보인다. 스케줄러는 기록이 남아 있다는 이유로 agy 실행을 막지 않는다.
- beads-ui 밖에서 띄운 agy가 잠금을 쥐고 있으면 시작 정리의 복귀는 `busy`로 끝나고 기록이 남는다. 다음 서버 시작이 다시 시도하고, 그 전에는 사람이 `agy-auth restore --owner <표지>`로 되돌린다.
- `agy-auth`가 없거나 목록을 읽지 못하면 시작 정리는 agy 단계를 조용히 건너뛴다.
