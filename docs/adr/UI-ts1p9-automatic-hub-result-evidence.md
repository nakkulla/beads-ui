---
id: 'UI-ts1p9'
title: '자동 구현 창을 닫는 결과 근거'
date: '2026-12-06'
summary: '자동 구현 창은 현재 시도의 결과를 확인한 뒤 닫고, 결과 미확인 유휴가 5분 이어지면 사람에게 한 번 알린다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-06-auto-hub-result-evidence-design.md'
bead: 'UI-ts1p9'
supersedes: ['UI-l7is8', 'UI-sk2kj']
---

# 자동 구현 창을 닫는 결과 근거

## Context

dotfiles-wdjhp의 두 Codex 시도에서 Worker는 진행 안내를 받은 직후 창을 닫고 재시도했다. 창이 유휴로 보인 이유는 확인할 수 없었지만 두 전사에는 완료·실패 이벤트가 없었다. Claude에서 쓰던 결과 줄 보정과 45분 제한 역시 작업의 실제 결과를 확인해 주지 못한다.

## Decision

Claude·Codex·agy 자동 구현 창의 수명은 해당 시도의 작업과 결과에 연결한다. Worker는 실행과 백그라운드 작업이 끝났는지 살핀 뒤 원격 커밋과 PR, quick_fix 착지, 변경 없는 종료 사유 또는 작업에 기록된 대기·보류를 확인한다. 실제 런타임 실패와 사용자의 중단은 각각의 종료 사유를 따른다. 확인할 수 없는 동안 창과 실행 자리를 유지하고 Worker와 모니터에 ‘결과 미확인’을 표시한다. 유휴가 5분 이어지면 사람에게 한 번 알린다. 세부 종료 순서·증거와 재시도 집계는 [설계](../superpowers/specs/2026-12-06-auto-hub-result-evidence-design.md)를 따른다.

UI-l7is8에서 결정한 백그라운드 작업의 같은 창 대기와 완료 통지의 귀속을 승계한다. 기존 45분 자동 종료와 UI-0reqp에서 승계한 자동 구현 창의 결과 줄 보정·보정 실패 처리는 위 결정으로 대체한다. 서버 설정, 카드 배치, 배포 선언을 포함한 UI-sk2kj의 그 밖의 결정은 [이전 결정의 고정 판본](https://github.com/nakkulla/beads-ui/blob/3748dba423c16df9fcb15d6a6494150cc21815e5/docs/adr/UI-sk2kj-server-session-defaults-tab.md#decision)을 승계한다.

## Consequences

창을 오래 유지하면 실행 자리 하나가 계속 점유될 수 있다. 대신 진행 안내나 기록 조회 실패로 같은 일을 다시 실행하는 일을 막는다. Worker의 창 관찰과 정산, 카드 표시, 알림, 재시도 횟수는 같은 근거를 따라야 한다.
