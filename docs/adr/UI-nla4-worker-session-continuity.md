---
id: 'UI-nla4'
title: 'Worker 대기 중 창 유지와 재개 권한'
date: '2026-12-21'
summary: 'Worker는 대기와 일시정지 중 창을 유지하고 완료·내리기 또는 실행을 이어갈 수 없는 경우에만 닫는다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-21-worker-session-continuity-design.md'
bead: 'UI-nla4'
supersedes: ['UI-cgtk-2', 'UI-kfu5']
---

# Worker 대기 중 창 유지와 재개 권한

## Context

작업과 질문마다 창을 다시 열면 실행 환경을 분리하기 쉽다. 그러나 UI-zxkk와 UI-t2p6에서 같은 대화가 다른 창으로 옮겨갔고, UI-zxkk에서는 재개한 작업의 담당 등록이 빠져 검사를 마친 뒤에도 반영할 수 없었다. 사용자는 작업을 멈추거나 질문에 답해도 원래 창에서 진행 상황을 확인해야 한다.

## Decision

로컬 Worker는 자동 실행과 사람 참여 실행 모두 대기·질문·인계·일시정지 동안 같은 창과 대화를 유지한다. 작업과 자식 명령, 편집이 멈춘 근거를 확인한 뒤 실행 자리를 돌려주고 이슈와 작업 폴더의 소유권은 보존한다. 일시정지 중 받은 답은 결정으로만 기록한다. 명시적인 재개 뒤에도 원래 질문과 최신 담당, 실행 권한과 자리를 먼저 확인한다. 최종 완료, 내리기 또는 기존 실행을 이을 수 없는 복구 때만 소유자와 입력을 다시 확인해 창을 닫는다.

성공은 확인된 결과로만 인정한다. 정식 결과 줄과 실제 공급자 거절의 판독, 계정 귀속, 하위 실행 한도 회복과 사람 입력 우선 규칙은 유지한다. 한도 회복 시 준비 신호와 같은 턴의 한도 근거가 있는 원래 질문에 사람이 먼저 입력하지 않았을 때만 한 번 이어간다. [기존 정산 결정](https://github.com/nakkulla/beads-ui/blob/95e99712f0ce59b1ad130f00170c80aceacb0de3/docs/adr/UI-cgtk-2-auto-hub-result-line-settlement.md#decision)의 나머지 승계 조항을 유지하고, UI-lbm5에서 이어진 사람 참여 세션의 일시정지 제한은 입력을 보호하는 정지 절차로 바꾼다.

`server/worker/scheduler.js`가 배정과 정산을 맡고 창 조작은 dotfiles의 `docs/contracts/session-hub-v1.md`를 따른다. [검증 인계](UI-s1dc-verification-handoff.md), [직접 세션 인계와 수동 종료](UI-qihr-closed-session-worker-handoff.md), [대화 결과 판독](UI-sw8k4-conversation-result-record-format.md), [배포 대기](UI-45ce-2-quickfix-deploy-wait.md)의 권한과 증거 기준을 유지한다.

## Consequences

창이 열려 있어도 작업이 멈춰 있을 수 있다. Worker와 모니터는 서버가 확인한 상태와 조작만 표시한다. 창을 다시 열던 방식으로 되돌리려면 배정과 정산, 세션 허브, 재시작 복구 기록과 두 화면의 조작 조건을 함께 바꿔야 한다.
