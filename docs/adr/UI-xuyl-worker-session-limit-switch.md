---
id: 'UI-xuyl'
title: 'Worker 창 유지와 Claude 사용량 한도 전환'
date: '2027-01-01'
summary: 'Worker는 대기와 일시정지 중 창을 유지하고 완료·내리기·실행을 이을 수 없는 경우에만 닫되, 사용량 한도로 멈추면 사람이 이어받은 창도 닫고 허용 계정의 새 창에서 같은 세션을 잇는다'
status: 'accepted'
bead: 'UI-xuyl'
supersedes: ['UI-nla4']
---

# Worker 창 유지와 Claude 사용량 한도 전환

## Context

질문이나 대기 때마다 창을 열면 대화와 담당이 분리된다. UI-zxkk에서는 재개한 작업의 담당 등록이 빠져 검사를 마친 뒤에도 반영할 수 없었다. 반대로 사용량 한도로 멈춘 창을 계속 열어 두면 다른 계정이 있어도 자동 계속 시각까지 기다리게 된다. 기존 창이 자동으로 깨어나면 같은 세션이 두 곳에서 실행될 수 있다.

## Decision

로컬 Worker는 자동 실행과 사람 참여 실행 모두 대기·질문·인계·일시정지 동안 같은 창과 대화를 유지한다. 작업과 자식 명령, 편집이 멈춘 뒤 실행 자리를 돌려주고 이슈와 작업 폴더의 소유권은 보존한다. 일시정지 중 받은 답은 결정으로만 기록하고 명시적으로 재개할 때 원래 질문과 최신 담당, 실행 권한과 자리를 확인한다. 최종 완료, 내리기 또는 기존 실행을 이을 수 없는 복구 때만 소유자와 입력을 다시 확인해 창을 닫는다.

Claude 자동 실행의 `work` 단계에서 허브가 현재 실행기의 사용량 한도 정지(`limited`)를 확인하면 사람이 앞서 글을 보냈어도 같은 턴을 다시 확인해 실행기를 끝낸다. 보내지 않은 입력이 있거나 입력칸을 확인할 수 없으면 창을 유지한다. 확인한 PR과 직접 반영 결과가 우선한다. 전환할 때는 종료를 확인한 뒤에만 beads-ui가 고른 허용 계정의 새 창에서 같은 세션과 작업 폴더를 잇는다. 대기 정책과 전환할 계정이 없는 경우의 보류는 유지한다.

성공은 확인한 결과로만 인정한다. 이 예외 밖에서는 정식 결과 줄과 실제 공급자 거절 판독, 계정 귀속과 사람 입력 우선 규칙을 유지한다. 하위 실행 한도 회복은 준비 신호와 같은 턴의 한도 근거가 있는 원래 질문에 사람이 먼저 입력하지 않았을 때만 한 번 이어간다. [기존 정산 결정](https://github.com/nakkulla/beads-ui/blob/95e99712f0ce59b1ad130f00170c80aceacb0de3/docs/adr/UI-cgtk-2-auto-hub-result-line-settlement.md#decision)의 나머지 승계 조항과 사람 참여 세션의 입력을 보호하는 일시정지 절차를 유지한다.

배정과 정산은 `server/worker/scheduler.js`, 창 제어는 `server/worker/worker-session.js`와 dotfiles의 `docs/contracts/session-hub-v1.md`가 맡는다. [검증 인계](UI-s1dc-verification-handoff.md), [직접 세션 인계와 수동 종료](UI-kbv2-same-conversation-return.md), [대화 결과 판독](UI-sw8k4-conversation-result-record-format.md), [배포 대기](UI-45ce-2-quickfix-deploy-wait.md)의 권한과 증거 기준을 유지한다.

## Consequences

Worker와 모니터는 서버가 확인한 상태와 조작만 표시한다. 입력칸을 읽지 못하면 창을 유지한 이유를 표시한다. 창 유지나 전환 기준을 되돌리려면 정산과 창 조작, 재시작 복구 기록과 두 화면의 조작 조건을 함께 바꿔야 한다.
