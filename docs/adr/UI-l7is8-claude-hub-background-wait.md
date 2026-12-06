---
id: 'UI-l7is8'
title: '자동 Claude 창의 백그라운드 작업 대기'
date: '2026-12-06'
summary: '자동 Claude 창은 백그라운드 작업을 같은 시도에서 기다리고 연속 대기 45분에 별도 사유로 닫는다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-06-claude-hub-background-wait-design.md'
bead: 'UI-l7is8'
---

# 자동 Claude 창의 백그라운드 작업 대기

## Context

UI-0reqp의 첫 두 시도에서 Claude는 백그라운드 리뷰 하나를 남겨 두고 응답을 마쳤다. 창이 닫히자 다음 시도가 같은 일을 이어받았다. 셸도 Claude에 실행을 맡길 수 있다. 설치된 Claude에서 15초짜리 셸을 맡겨 보니 실행 접수 직후 Stop 훅에 작업이 남았고, 같은 작업 ID의 완료 알림이 뒤이어 도착했다. 턴의 마지막 작업 수 필드는 생략될 수 있었다.

## Decision

자동 Claude 창의 수명은 해당 시도가 맡긴 작업의 대기와 연결한다. 현재 작업의 최종 결과가 먼저 도착하면 기존 결과 처리 절차를 따른다. 결과가 없고 작업이 남으면 같은 창과 실행 자리를 유지한다. 완료 통지가 오면 그 창의 Claude가 응답할 수 있다. 대기가 45분 연속 이어지면 종료 직전에 증거와 소유권을 다시 확인하고 시간 초과 사유를 남긴다.

작업 입력의 귀속과 결과 줄 보정은 ADR UI-0reqp를 따른다. Stop 입력 해석은 `server/worker/claude-hub-stop.js`, 전사 판독은 `server/worker/claude-hub-turn.js`, 소유 창의 정산은 `server/worker/scheduler.js`가 맡는다.

## Consequences

이 선택은 정상 리뷰가 결과를 돌려줄 시간을 확보하는 동안 실행 자리 하나를 점유한다. 모든 창의 유휴 시간을 늘리는 방법은 결과 줄만 빠진 작업까지 늦게 회수하므로 제외했다. 서버를 다시 시작해도 최초 대기 시각을 되살려야 하며, Worker와 모니터는 같은 활동 상태와 종료 사유를 표시해야 한다. 같은 창에서 작업을 이어받는 동안에는 Discord 재개 알림이 발생하지 않는다.
