---
id: 'UI-1800'
title: '자동 구현 후보를 세 등급으로 나눠 서버 전역에서 관리한다'
date: '2026-12-14'
summary: '자동 구현 설정은 beads-ui 서버가 전역으로 소유하고 공통 등급별 후보와 기존 설정을 함께 제공하며 dotfiles는 조회 API로 읽는다'
status: 'accepted'
spec: 'docs/superpowers/specs/2026-12-14-delegation-tier-settings-design.md'
bead: 'UI-1800'
supersedes: ['UI-y7h1']
---

# 자동 구현 후보를 세 등급으로 나눠 서버 전역에서 관리한다

## Context

두 후보의 순서만으로는 일반·심층·최고난도에 Terra·Sol·Astra를 각각 배정할 수 없었다. 두 칸을 유지하면 저장 형식은 단순하지만 화면과 실행기가 서로 다른 후보를 선택할 수 있다. 등급마다 같은 모델을 고를 수 있어야 기존 고정 설정과 후보 두 개의 의미도 보존된다.

## Decision

자동 구현 후보와 추론 강도 범위는 모든 저장소가 공유한다. `server/auto-pool-store.js`가 사용자가 편집한 도구의 설정만 새 형식으로 받아 판본이 일치할 때 문서 전체를 교체한다. 추출은 조사에만 쓰고 구현에는 일반·심층·최고난도를 쓴다. 기존 두 후보 중 첫째는 일반, 둘째는 심층과 최고난도에 적용한다. 한 후보는 고정, 빈 목록은 제외, 도구 생략은 기본값 따르기다.

등급과 자동 선택 조건은 dotfiles가 발행한 `generated/contracts/execution-defaults.json`의 고정 사본을 따른다. 계정에서 고정 버전을 실행할 수 있는지는 실행할 때 확인한다. dotfiles는 `GET /api/auto-pool`로 저장된 항목만 읽는다. 응답 형식은 dotfiles-iwq07의 `docs/superpowers/specs/2026-12-14-delegation-tiers-design.md` 중 ‘두 저장소의 접점’, 화면의 구독·저장 규칙은 `app/protocol.md`의 ‘Auto pool channel’에서 정한다.

## Consequences

직접 지정한 모델과 강도는 유지하고 자동으로 둔 항목에만 설정을 적용한다. 일반 조사에는 구현 후보 설정을 적용하지 않는다. 두 형식을 함께 읽는 비용이 들지만 사용자가 다른 도구를 편집해도 기존 선택이 남는다. 구버전으로 돌아가려면 설정 원본을 먼저 보존하고 서버·설정 화면과 dotfiles 판독기가 같은 문서를 읽을 수 있는지 확인해야 한다.
