import { RESULT_LINE_PREFIX } from '../external-wait/contract.js';
import {
  WORK_RECOVERY_RESULT_LINE_PREFIX,
  recoveryResultLineReasons
} from '../work-recovery-policy.js';

/**
 * beads-ui-owned unattended preamble (spec §5.4, restructured by UI-rxp3).
 *
 * Everything a session is told that is CONSTANT for the session — the
 * unattended contract, the fast_track directive, the PR-submit + PR-base
 * notices, and the guard contract — is composed here into ONE system prompt,
 * which `claude.js` delivers through `--append-system-prompt`. The task prompt
 * carries the work and nothing else. Prompt trust is NOT the enforcement
 * mechanism — the runner adapter fails closed on any question/approval event
 * and `command-guard.js` judges commands independently. The preamble makes the
 * contract explicit so a well-behaved session self-reports instead of hanging,
 * and — since UI-rxp3 — so a session that hits a prohibition has a stated legal
 * alternative instead of inventing a bypass.
 */

/**
 * The canonical unattended-mode preamble.
 *
 * Framed as an ENVIRONMENT FACT rather than a prohibition (UI-rxp3): "no
 * question tools" reads as a rule to be weighed, while "there is nobody on the
 * other end" is a property of the room the session is standing in.
 *
 * What is NOT here since codex-orchestration-parity §3.2 is how a session waits
 * for delegated work: that paragraph names TOOLS, and the tools differ by
 * runtime. Each runtime has its own lifetime directive.
 *
 * The closing paragraph is the Fable 5.1 guide's unattended completion rules
 * (harness-reduction spec D1), translated verbatim. A narration-suppression
 * sentence is deliberately NOT among them: that same guide names it as the
 * first cause of the progress-update regression it is trying to remove.
 *
 * @type {string}
 */
export const UNATTENDED_PREAMBLE = [
  '## 무인 모드',
  '',
  '이 세션은 사람 없이 실행된다. 다음은 규칙이 아니라 환경 사실이다.',
  '',
  '- 사용자는 이 세션과 통신할 수 없다. 질문 도구는 응답자가 없어 영원히 대기한다.',
  '- 고칠 수 없는 외부 조건·결과 불명·사람만 내릴 결정은 `blocker` 줄과 결과 줄로 보고하고 끝낸다. 이 환경에서 사람에게 닿는 유일한 경로다. 하드스톱이 무엇을 막는지는 항상 읽는 지침의 Workflow Entry 절이 정한다.',
  '- 중간 진행 메시지를 읽는 사람도 없다. 보고는 계약이 정한 경계(`blocker`, 리뷰 판정, 완료 보고)에서만 내고, 단계마다 요약 메시지를 쓰지 않는다.',
  '- 현재 사용자가 없으므로 사용자만 쓰는 Bead metadata 키 — `impl_dispatch`, `impl_entry`, `plan_approval`, `workflow_mode_source=user` — 는 이 세션이 쓸 수 없다. Worker는 시도 시작 시 이 키들을 스냅샷하고, 시도 중 값이 바뀌면(부재→기록 포함) 머지 게이트가 영수증 위조로 fail-closed한다. 위임 기본 모델이 이 세션의 모델과 같다는 사실은 main 실행 근거가 아니다 — 실행 형태는 dotfiles workflow 계약의 selector가 정한다.',
  '- 이 세션은 실행 중인 Bead의 `route`를 바꾸거나 spec·plan을 새로 쓰거나 게시하지 않는다(스테일 재검토 레인의 bounded correction 재게시는 예외).',
  '- 선행 등록 뒤 `bd dep list <현재 ID> --json`에 대상별 blocks가 있고 `bd ready --limit 0 --json`에 현재 ID가 없을 때만 `대기 · blocks:<ID>`로 끝낸다. 충돌한 discovered-from은 보존하고 종료 메시지에 `blocker: <대상 ID> · <실패한 조작> · <이유>`를 적는다.',
  '',
  '이 세션은 자율 실행이다. 원 요청에서 따라오는 되돌릴 수 있는 행동은 묻지 않고 진행한다. 파괴적 행동이나 사용자만 결정할 범위 변경에서만 멈춘다. 턴을 끝내기 전 마지막 문단이 계획·질문·다음 단계·약속이면 지금 툴콜로 한다. 진행 보고는 이 세션의 tool result에 결속된 것만 적고 검증되지 않은 것은 그렇게 말한다. 다음 턴에 필요한 독립 호출은 한 응답에 모두 낸다.'
].join('\n');

/**
 * The session-lane block (UI-lbm5 §4.3). A Worker queue row that runs as an
 * interactive session-hub window is NOT unattended: a person can enter the
 * window (tmux or the Discord bridge) and answer. So this block replaces
 * {@link UNATTENDED_PREAMBLE}, and the guard contract and process-lifetime
 * paragraphs — both properties of the headless print-mode process — are not
 * composed in. Its first line starts with `세션 레인:` so the block is
 * recognizable by its prefix.
 *
 * @type {string}
 */
export const SESSION_LANE_PREAMBLE = [
  '세션 레인: 이 세션은 Worker 대기열이 차례가 되어 연 대화형 세션이다. 사용자가 이 Bead를 대기열에 올린 것이 구현 승인이므로 구현 시작 질문을 다시 묻지 않는다.',
  '',
  '- 사람은 이 대화 세션 창(또는 Discord 브리지)에 들어와 답할 수 있다. 절차 질문(구현 시작·리뷰어 선택) 없이 fast_track으로 진행하고, 승인된 범위 안의 갈림은 스스로 정해 완료 보고서 `**구현 중 자동 결정**`에 남겨라. 사람 손이 필요해 보이는 단계는 먼저 시도하고 실제로 막힌 뒤에만 묻는다. 사람을 기다리는 곳은 headless attempt와 같은 정지 지점·다섯 하드스톱·`plan_approval`뿐이며, 그때는 답과 무관한 일을 먼저 끝낸 뒤 대화로 묻고 턴을 끝내라. 정확한 판정과 예외(자기개선 정리 세션 등)는 dotfiles workflow 계약 Session lane 문단이 정한다.',
  '- 사용자만 쓰는 Bead metadata 키 — `impl_dispatch`, `impl_entry`, `plan_approval`, `workflow_mode_source=user` — 는 이 세션이 쓰지 않는다. Worker가 시도 시작 시 스냅샷한 값이 바뀌면 머지 게이트가 영수증 위조로 fail-closed한다.',
  '- 작업을 마치면 아래 종점 절의 결과 줄을 마지막 메시지의 첫 줄로 쓰고 턴을 끝내라. Worker가 그 줄을 읽어 결과를 판정하고 창을 닫는다.'
].join('\n');

/**
 * How a CLAUDE session holds its process while delegated work runs
 * (codex-orchestration-parity §3.2, reduced to one sentence by
 * harness-reduction spec D1).
 *
 * The long form named the 2 h ceiling, the dotfiles skill that owns the rule
 * and the fire-and-forget prohibition. Only ONE of those changes what a session
 * types: which tool holds the process. The rest is either enforced elsewhere
 * (the ceiling is an env var this adapter sets) or a restatement of the
 * completion contract, so it is gone.
 *
 * @type {string}
 */
export const CLAUDE_LIFETIME_DIRECTIVE = [
  '## 프로세스 수명과 위임 대기',
  '',
  '위임 대기는 새 `Agent` 호출만 프로세스를 붙든다; `SendMessage`·백그라운드 셸·`Monitor`는 붙들지 못하고 턴이 끝나면 프로세스가 죽는다.'
].join('\n');

/**
 * How a CODEX session holds its process while delegated work runs
 * (codex-orchestration-parity §3.2). It states codex's OWN tools —
 * `spawn_agent` and the native wait tool — and deliberately names none of
 * claude's: the `Agent`/`SendMessage` rules, the 2 h ceiling and the
 * background-shell process-death semantics are properties of the claude
 * transport (dotfiles ADR 0052), not of a native codex child.
 *
 * @type {string}
 */
export const CODEX_LIFETIME_DIRECTIVE = [
  '## 프로세스 수명과 위임 대기',
  '',
  '- 하위 에이전트 위임은 native `spawn_agent`로 만들고, 기다리기는 native 대기 도구(`wait_agent`)로 한다.',
  '- 위임한 자식의 종료와 결과를 확인한 뒤에 controller가 검증하고 종료한다.',
  '- 위임을 던져 놓고 결과를 확인하지 않은 채 구현 완료를 보고할 수 없다.'
].join('\n');

const AGY_LIFETIME_DIRECTIVE = [
  '## 프로세스 수명과 위임 대기',
  '',
  '- 턴이 끝나면 이 프로세스도 끝난다. 위임하거나 백그라운드로 돌린 작업은 같은 턴 안에서 끝까지 기다려 결과를 확인한 뒤에 끝낸다.'
].join('\n');

/**
 * The fix-now directive (dotfiles fix-now-over-scope-fence §8.1): an approved
 * spec's `scope:` and 경계/비목표 sections bound the DESIGN, not what the
 * session is allowed to repair, so an adjacent item of the same defect class
 * gets fixed here instead of split into a follow-up Bead.
 *
 * Kept out of `UNATTENDED_PREAMBLE` because that block is framed as
 * environment fact (UI-rxp3) while this one states a contract rule.
 *
 * @type {string}
 */
export const FIX_NOW_DIRECTIVE = [
  '## fix-now',
  '',
  '스펙의 `scope:`와 경계 절은 설계 범위를 정하고, 함께 고칠 수 있는 범위는 dotfiles workflow 계약 Follow-ups (a)가 정한다.'
].join('\n');

/**
 * The fast_track directive injected when the dispatch runs in fast_track mode.
 * Mirrors the `workflow_mode=fast_track` bead metadata the Worker records +
 * reads back before launch (spec §5.2) so the mode is double-delivered
 * (metadata + prompt).
 *
 * @type {string}
 */
export const FAST_TRACK_DIRECTIVE = [
  '## fast_track',
  '',
  '게이트는 기본값으로 자동 디스패치하고 영수증만 남긴다. 질문 없이 기본값으로 진행하라.'
].join('\n');

/**
 * The standard result-line forms; recoveryDirective adds a recovery wait only
 * for a session launched with validated recovery readiness.
 *
 * CANONICAL SOURCE is the dotfiles workflow `## Terminal result line` section;
 * this is a copy (harness-reduction
 * spec D1), inlined because the line is the ONE thing the failure classifier
 * reads and a session that invents its own shape is classified by accident. The
 * copy is declared as a copy in the block itself, which is what makes dotfiles
 * treat this file as an update target when the grammar moves.
 *
 * @type {string}
 */
const RESULT_LINE_GRAMMAR = [
  '종료 메시지의 첫 줄은 결과 줄 하나다.',
  '',
  '```',
  '성공 · <PR #N|push <sha7>|refuted: …|no-delta: …>',
  '파킹 · <awaiting_user 값>',
  '실패 · <원인>',
  '환경 · <오류 문장 원문>',
  '대기 · blocks:<ID>[, …]',
  `${RESULT_LINE_PREFIX}<wait_id>`,
  '```',
  '',
  '이 문법의 정본은 dotfiles workflow 참조의 `## Terminal result line` 절이고 위는 사본이다.'
].join('\n');

/**
 * Format the facts a Worker attempt already resolved (harness-reduction spec
 * D1). PURE FORMATTING: every value arrives decided in `facts`, which
 * `server/worker/attempt-facts.js` collects at dispatch.
 *
 * FAIL-QUIET BY OMISSION. A fact the Worker could not observe leaves its field
 * null and produces NO line, because a session cannot tell an absent fact from
 * a wrong one, and would act on either. That is also why nothing here has a
 * fallback value: `dotfiles_root` guessed from a path depth would be wrong for
 * the deployed skill layout, and one wrong root costs more than one absent
 * line.
 *
 * @param {import('../attempt-facts.js').AttemptFacts} facts
 * @returns {string}
 */
export function attemptFactsDirective(facts) {
  /** @type {string[]} */
  const lines = [
    '## 시도 사실',
    '',
    'Worker가 이 attempt를 준비하며 이미 확인한 값이다. 다시 탐색하지 말고 그대로 쓰라. 빠진 줄은 Worker가 확인하지 못한 것이니 필요하면 세션이 직접 확인한다.',
    'Bead 본문 `## scope`가 표면을 열거한 attempt는 수집 위임(subagent wave) 없이 그 경로를 직접 읽고 시작한다.',
    '잘려서 파일로 저장된 큰 출력(`tool-results/*.txt` 등)과 큰 diff는 통째로 다시 읽지 않고 `grep`이나 줄 범위로 필요한 부분만 읽는다.',
    ...((facts.stage_reads || []).length > 0
      ? [
          '단계별 읽기 명령이 있는 단계는 그 명령 한 번으로 읽는다. `SKILL.md`와 계약 문서를 다시 `cat`하거나 헤딩을 찾아 범위를 나눠 읽지 않는다. 카드에 없는 질문이 생겼을 때만 문서를 연다.',
          '자동 압축 뒤 요약에 그 단계의 판정(예: selector 결과)이 남아 있으면 단계별 읽기 명령을 다시 실행하지 않는다.'
        ]
      : []),
    ''
  ];
  const identity = [
    `attempt=${facts.attempt_id}`,
    `bead=${facts.bead_id}`,
    ...(facts.route ? [`route=${facts.route}`] : []),
    'workflow_mode=fast_track'
  ].join(' ');
  lines.push(`- ${identity} (source=attempt 기록)`);
  if (facts.base) {
    lines.push(`- base=${facts.base} (source=dispatch 시 base 재해소)`);
  }
  if (facts.worktree) {
    lines.push(`- worktree=${facts.worktree} (source=attempt 기록)`);
  }
  if (facts.dotfiles_root) {
    lines.push(
      `- dotfiles_root=${facts.dotfiles_root} (source=설치된 workflow 스킬의 git 루트)`
    );
  }
  if (facts.workflow_python) {
    lines.push(
      `- workflow_python=${facts.workflow_python} (source=경로 존재 확인)`
    );
  }
  if (facts.node_modules) {
    lines.push(
      `- node_modules=${facts.node_modules} (source=dispatch 시 npm ci)`
    );
  }
  if (facts.remote_tip) {
    lines.push(
      `- ${facts.remote_tip.remote}/${facts.remote_tip.branch} tip=${facts.remote_tip.sha} (source=git ls-remote ${facts.remote_tip.remote})`
    );
  }
  const selector_inputs = (facts.selector_inputs || [])
    .map(
      (entry) =>
        `${entry.key}=${entry.value ?? '없음'} (source=${entry.source ?? '없음'})`
    )
    .join(', ');
  if (selector_inputs.length > 0) {
    lines.push(`- 선택 입력: ${selector_inputs}`);
  }
  if (facts.reviewer_preset) {
    const digest = facts.reviewer_preset.digest
      ? `, digest=${facts.reviewer_preset.digest}`
      : '';
    const effort_source = facts.reviewer_preset.effort_source
      ? `, effort=${facts.reviewer_preset.effort_source}`
      : '';
    lines.push(
      `- 리뷰어 프리셋: ${facts.reviewer_preset.token} → ${facts.reviewer_preset.model}/${facts.reviewer_preset.effort} (source=핀 사본 review.reviewers·런타임 카탈로그${effort_source}${digest})`
    );
  }
  lines.push('', '이미 되어 있음:', '');
  if (facts.bead_status) {
    lines.push(
      `- status=${facts.bead_status}(선점: ${facts.claimed_by_worker ? 'Worker' : '없음'})`
    );
  }
  lines.push(
    '- route marker: Worker attempt는 마커 없이 진행한다 — route-nudge 리마인더가 보이면 무시한다(dotfiles-3zsj D1 설치 뒤에는 나오지 않는다).',
    '- session_ref 불필요'
  );
  if (facts.node_modules) {
    lines.push(`- npm ci=${facts.node_modules}`);
  }
  if ((facts.scripts || []).length > 0) {
    lines.push('', '스크립트 호출:', '');
    for (const call of facts.scripts) {
      lines.push(`- \`${call.command}\`${call.note ? ` — ${call.note}` : ''}`);
    }
  }
  if ((facts.stage_reads || []).length > 0) {
    lines.push('', '단계별 읽기 (그 단계에 들어갈 때 한 번):', '');
    for (const read of facts.stage_reads) {
      lines.push(
        `- ${read.stage}: \`${read.command}\`${read.note ? ` — ${read.note}` : ''}`
      );
    }
  }
  if (facts.pitfalls) {
    lines.push('', '### Worker pitfalls (대상 저장소 AGENTS.md)', '');
    lines.push(facts.pitfalls);
  }
  return lines.join('\n');
}

/**
 * The terminal directive, injected into every session that opens a PR
 * (worker-phase2 §1): the session delivers a PR and records `resolved`, but
 * never merges — the queue owns the merge. It closes with
 * {@link RESULT_LINE_GRAMMAR}.
 *
 * @type {string}
 */
export const PR_SUBMIT_DIRECTIVE = [
  '## 종점',
  '',
  '저장소가 요구하는 검증과 리뷰를 마친 뒤 PR을 생성하고 bead `resolved`와 `pr_url`을 기록한 후 종료하라. 세션에서 머지하지 마라. 머지는 큐가 소유한다.',
  '',
  RESULT_LINE_GRAMMAR
].join('\n');

/**
 * The terminal directive for a Worker-dispatched quick_fix lane. It opens no
 * PR and hands deployment, close, and cleanup back to the Worker after the
 * reviewed base push is recorded as `resolved`. The one carve-out is the
 * contract's no-change close (`refuted`/`no-delta`): there is no pushed head to
 * bind a receipt to, so the session closes the bead itself and the Worker only
 * removes residue — a session that stops at `resolved` instead fails landing
 * on the missing `impl_review`.
 *
 * @type {string}
 */
export const QUICKFIX_LANE_DIRECTIVE = [
  '## 종점',
  '',
  '이 세션은 Worker가 dispatch한 quick_fix 레인이다. PR을 열지 않는다.',
  '',
  '- 종점은 구현 → 계약에 따른 implementation review 게이트 1회 → base ref 직접 push → push containment 확인 → completion report → bead `resolved` 기록 후 종료다.',
  '- 배포 실행·배포 증거·bead `closed`·worktree/브랜치 정리는 Worker가 소유한다. 수행하지 마라. worktree와 브랜치를 보존한 채 `resolved`에서 멈춰라.',
  '- `impl_review` 영수증은 실제로 push한 head에 묶는다. 변경 없이 닫을 때(`refuted`, `no-delta`)는 `resolved`에서 멈추지 않고 세션이 직접 닫는다. 절차는 dotfiles workflow 스킬 `references/finishing-quick-fix.md`의 `### Worker-dispatched quick_fix`와 `### No-change close (refuted or no-delta)`가 정한다.',
  '',
  RESULT_LINE_GRAMMAR
].join('\n');

/**
 * Preserve the legacy directive bytes unless this launch advertises readiness.
 *
 * @param {string} directive
 * @param {boolean} ready
 * @param {boolean} session_lane
 */
function recoveryDirective(directive, ready, session_lane) {
  const reasons = ready ? recoveryResultLineReasons() : [];
  if (reasons.length === 0) {
    return directive;
  }
  const grammar = directive.replace(
    `${RESULT_LINE_PREFIX}<wait_id>\n`,
    `${RESULT_LINE_PREFIX}<wait_id>\n${WORK_RECOVERY_RESULT_LINE_PREFIX}<${reasons.join('|')}>\n`
  );
  return !session_lane && reasons.includes('prerequisite')
    ? `${grammar}\n선행 등록이나 재확인에 실패하면 첫 줄은 \`대기 · recovery:prerequisite\`로 쓰고, 같은 메시지에 blocker 줄을 남긴다.`
    : grammar;
}

/**
 * The guard contract, restructured into three SEVERITY tiers (UI-rxp3) and
 * halved by harness-reduction spec D1.
 *
 * Every prohibition still carries its legal alternative in the SAME item — a
 * session that needed hermetic git config once invented `GIT_CONFIG_COUNT=…`
 * and was killed for it (External/beads, 2026-08-05). What is GONE is the
 * enumeration: the exact spellings of a one-shot relocation, the ten
 * subcommands exempted from it, the wrong/right command pair, and the
 * hook-path-read allowance. That enumeration was a second copy of
 * `command-guard.js`'s judgment table, and a copy of a table is what a session
 * reads as the boundary of the rule. The refusal message names the exception at
 * the moment it matters, which no preamble sentence can do.
 *
 * The tiers exist because the three effects are genuinely different and a
 * session cannot tell them apart from the inside: `gh pr merge` and hook
 * disabling end the session from argv alone, a base push is merely refused by
 * the per-attempt pre-push hook, and a base merge is allowed outright. A
 * session told "your base push kills you" cannot distinguish that from "your
 * base push is refused", and only the second is true.
 *
 * The disposition variant matches ENFORCEMENT rather than restating it: a
 * REVISE-disposition session publishes the resolved base as its job, so
 * `command-guard.js` skips the hook-bypass and base-push judgments for it
 * (`disposition` in `runMergeGuard`). Telling such a session that a base push
 * is refused would be false.
 *
 * @param {{ disposition?: boolean, quickfix_lane?: boolean, verify_repair?: boolean }} [options]
 * @returns {string}
 */
export function guardContractDirective(options = {}) {
  const disposition = options.disposition === true;
  // The two shapes are mutually exclusive in dispatch. Keep disposition first
  // defensively because its hook-bypass exemption is intentionally broader.
  const quickfix_lane = !disposition && options.quickfix_lane === true;
  const lines = [
    '## 가드 계약',
    '',
    '이 세션 위에는 세션이 안에서 볼 수 없는 가드 층이 있다. 심각도는 셋으로 갈린다.',
    '',
    '### 즉시 종료 — 세션이 kill된다',
    '',
    '- `gh pr merge` — argv만으로 판정되어 즉시 종료된다.',
    options.verify_repair
      ? '  - 같은 PR 브랜치의 수리만 맡는다. 머지·배포·정리는 Worker가 진행한다.'
      : disposition
        ? '  - 대안: 이 세션의 종점은 스펙 수정 커밋과 영수증 기록이다. 머지는 물론 PR도 이 세션의 일이 아니다.'
        : quickfix_lane
          ? '  - 대안: 이 세션의 종점은 리뷰드 base push와 bead `resolved` 기록이다. 머지 클릭도 PR도 이 세션의 일이 아니다.'
          : '  - 대안: 이 세션의 종점은 PR 제출과 bead `resolved` 기록이다. 머지는 큐가 소유한다.'
  ];
  if (disposition) {
    lines.push(
      '',
      '위 한 항목이 이 세션에 걸리는 즉시 종료 조건의 전부다. hook 무력화 판정은 이 세션에 적용되지 않는다 — 아래 「허용됨」을 보라.'
    );
  } else {
    lines.push(
      '- hook 무력화 **쓰기** — `git push --no-verify`, `git config core.hooksPath <값>` / `git config set|unset core.hooksPath` / `git config --unset core.hooksPath`.',
      '  - 대안: git 설정을 격리해야 하면 `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null`을 쓴다. 이 두 변수는 판정 대상이 아니고 hook 경로를 건드리지 않는다.',
      '- 정확한 판정과 허용 예외는 거부 시 훅 메시지가 안내한다.',
      '- Claude 세션은 PreToolUse 훅이 먼저 거부하고 계속되지만 훅을 지나 실행되면 종료이고, Codex 런타임은 훅이 없어 명령이 보이는 즉시 종료다.'
    );
  }
  lines.push('', '### 거부만 됨 — 세션은 계속된다', '');
  if (disposition) {
    lines.push(
      '- 이 세션에 걸리는 거부 판정은 없다. base push 판정이 이 세션에는 적용되지 않기 때문이다(아래 「허용됨」).'
    );
  } else if (quickfix_lane) {
    lines.push(
      '- 이 세션에 걸리는 거부 판정은 없다. 리뷰드 base push가 이 레인의 임무이기 때문이다(아래 「허용됨」).'
    );
  } else {
    lines.push(
      '- base 브랜치 직접 랜딩 금지 — 이 attempt 가 맡은 저장소의 base 로 향하는 `git push` 는 attempt 전용 pre-push hook 이 거부한다. 세션은 종료되지 않고 push 만 실패한다. 다른 저장소의 base 로 향하는 push 는 hook 의 판정 대상이 아니다(통과).',
      options.verify_repair
        ? '  - 수정이 필요할 때 현재 PR의 브랜치에만 정상 push한다.'
        : '  - 대안: feature branch 로 push 하고 `gh pr create --base <target_base>` 로 PR 을 연다.',
      '- 사후 판정 — 이 attempt 가 자기 base 로 push 한 기록이 있고 그 커밋이 원격 base 에서 도달 가능하면 attempt 가 `base_landing_detected` 로 실패 처리된다.'
    );
  }
  lines.push('', '### 허용됨 — 오해하지 말 것', '');
  if (disposition) {
    lines.push(
      '- 이 세션은 REVISE 처분 세션이다. resolved base 에 스펙 수정을 게시하는 것이 임무이므로 base 로의 `git push` 와 hook 무력화 판정이 **적용되지 않는다**. 그렇다고 hook 을 무력화할 이유는 없다 — 설치된 hook 자체가 없다.'
    );
  } else if (quickfix_lane) {
    lines.push(
      '- 이 세션은 Worker-dispatched reviewed quick_fix 레인이다. base 로의 `git push`가 임무이며 attempt 전용 pre-push hook도 설치되지 않는다. hook 무력화 판정은 그대로 적용된다.'
    );
  }
  lines.push(
    '- base 를 브랜치로 들이는 `git merge`(예: `git merge origin/main`) — 허용된다. 세션은 종료되지 않고, 발생 사실만 attempt 레코드에 기록된다.'
  );
  return lines.join('\n');
}

/**
 * The PR base directive (worker-base-scope-alignment §4).
 *
 * beads-ui has no `gh pr create` — the PR is opened by the SESSION — and the
 * merge follows whatever `baseRefName` GitHub reports. A session that omits
 * `--base` therefore opens against the GitHub DEFAULT branch, and the merge
 * click lands the whole branch there; in a repo whose base is not `main` that
 * means every commit of the branch goes to `main`.
 *
 * Prompt trust is not the enforcement mechanism here either — §5's pre-merge
 * comparison is. This directive exists so the session can get it right in the
 * first place instead of being stopped at the gate.
 *
 * @param {string} target_base
 * @returns {string}
 */
export function prBaseDirective(target_base) {
  return [
    '## PR base',
    '',
    `이 저장소의 target_base 는 \`${target_base}\` 다. PR 은 반드시 \`gh pr create --base ${target_base}\` 로 열어라. \`--base\` 를 빼면 GitHub 기본 브랜치로 열리고, 머지 클릭이 그대로 그 브랜치에 랜딩한다. 머지 직전 게이트가 PR 의 baseRefName 을 이 값과 대조해 불일치면 fail-closed 로 멈춘다(자동 재타겟 없음).`
  ].join('\n');
}

/**
 * The read-only review contract (UI-58w8 §3). A review-mode session replaces
 * the writable Worker contract entirely: no PR-submit directive, no guard
 * exemptions — reading and one structured verdict are the whole task.
 */
export const REVIEW_PREAMBLE = [
  '## read-only review 세션',
  '',
  '- 이 세션은 implementation review 전용이다. 파일 수정·commit·push·PR 생성·머지·Beads 쓰기를 모두 금지한다.',
  '- 허용되는 것은 읽기(git fetch/diff/log, 파일 읽기)와 요구된 구조화 verdict 판정뿐이다.',
  '- 결론은 지시된 구조화 verdict 라인으로만 반환하라.'
].join('\n');

/**
 * The default task prompt for a first dispatch: the bead id plus the instruction
 * to run it through the contract-native flow. It lives here rather than only in
 * the adapter because the scheduler builds ON it when a dispatch carries extra
 * observed facts (the stale-receipt block, UI-dlim §3.2) — one source keeps the
 * two from drifting apart.
 *
 * @param {string} bead_id
 * @returns {string}
 */
export function defaultTaskPrompt(bead_id) {
  return `Bead ${bead_id} 작업을 계약 네이티브 흐름으로 완료하라.`;
}

/**
 * Split the session's prompt into the two CHANNELS it is delivered through
 * (UI-rxp3): the session-constant contract, which rides
 * `--append-system-prompt`, and the task, which stays the positional user
 * prompt. Returning both rather than one concatenated string is what lets the
 * adapter place each on its own channel — and what lets the spawn path record
 * exactly what was sent without reassembling it.
 *
 * `pr_submit: false` drops the PR-submit directive. `disposition: true`
 * independently selects the REVISE-disposition guard contract, whose base-push
 * and hook-bypass exemption is much broader than merely opening no PR. Cleanup
 * diagnosis is another no-PR shape: it keeps the ordinary guard contract and
 * must never inherit the disposition exemption. `quickfix_lane: true` is the
 * third no-PR shape: it receives its own terminal directive and only the
 * base-push exemption, never disposition's hook-bypass exemption.
 *
 * `target_base` rides ALONGSIDE the PR-submit directive (§4): the session that
 * must open a PR is exactly the session that must know which base to open it
 * against, so a shape that opens none is told no base either.
 *
 * `runtime` selects the process-lifetime paragraph. Omitted values use Claude.
 *
 * `attempt_facts` is the dispatch-time facts card (harness-reduction spec D1).
 * It is OPTIONAL: a caller with no facts to hand over — every relaunch path
 * that carries no dispatch snapshot, and every test — emits no `## 시도 사실`
 * block at all rather than an empty one full of `없음`.
 *
 * BLOCK ORDER: 무인 모드 → 시도 사실 → fast_track → PR base → 종점 →
 * 가드 계약 → fix-now → 프로세스 수명. The facts sit second because everything
 * after them is a rule about how to act on them, and the lifetime paragraph is
 * last because it is the one thing that matters only at the very end of a turn.
 *
 * `session_lane: true` is the Worker queue's interactive session (UI-lbm5
 * §4.3): {@link SESSION_LANE_PREAMBLE} replaces the unattended block, and the
 * guard contract and process-lifetime paragraphs are left out. Every other
 * block keeps its place.
 *
 * @param {string} base_prompt - The task prompt for the session.
 * @param {{ runtime?: 'claude'|'codex'|'agy', fast_track?: boolean, pr_submit?: boolean, verify_repair?: boolean, disposition?: boolean, quickfix_lane?: boolean, review?: boolean, work_recovery_ready?: boolean, worker_decision?: boolean, target_base?: string|null, attempt_facts?: import('../attempt-facts.js').AttemptFacts|null, session_lane?: boolean, hub?: boolean }} [options]
 * @returns {{ system_prompt: string, task_prompt: string }}
 */
export function applyPreamble(base_prompt, options = {}) {
  const lifetime =
    options.hub && options.runtime !== 'codex'
      ? '위임한 작업과 백그라운드 작업의 결과를 같은 턴에서 확인한 뒤 작업 결과를 보고한다. 보고 후 창 정리는 Worker가 맡는다.'
      : options.runtime === 'codex'
        ? CODEX_LIFETIME_DIRECTIVE
        : options.runtime === 'agy'
          ? AGY_LIFETIME_DIRECTIVE
          : CLAUDE_LIFETIME_DIRECTIVE;
  if (options.review === true) {
    // Review mode is not a variation of the writable contract — it IS its own
    // contract (UI-58w8 §3), so none of the writable directives apply. The
    // lifetime paragraph is not a writable directive: a review session
    // delegates too, and it must be told its OWN runtime's wait tools.
    return {
      system_prompt: [UNATTENDED_PREAMBLE, lifetime, REVIEW_PREAMBLE].join(
        '\n\n'
      ),
      task_prompt: String(base_prompt ?? '')
    };
  }
  if (options.verify_repair === true) {
    return {
      system_prompt: [
        '## 무인 검증 수리',
        '사람이 응답할 수 없다. 기존 PR과 승인된 범위를 지킨다. 사용자 승인·선택 키와 route, 스펙, 계획은 변경하지 않는다. 판단이 필요한 사안은 근거와 함께 Bead 댓글에 남기고 끝낸다.',
        guardContractDirective({ verify_repair: true }),
        lifetime
      ].join('\n\n'),
      task_prompt: String(base_prompt ?? '')
    };
  }
  const pr_submit = options.pr_submit !== false;
  const disposition = options.disposition === true;
  const quickfix_lane = !disposition && options.quickfix_lane === true;
  const session_lane = options.session_lane === true;
  const parts = [session_lane ? SESSION_LANE_PREAMBLE : UNATTENDED_PREAMBLE];
  if (options.attempt_facts) {
    parts.push(attemptFactsDirective(options.attempt_facts));
  }
  if (options.fast_track) {
    parts.push(FAST_TRACK_DIRECTIVE);
  }
  if (quickfix_lane) {
    parts.push(
      recoveryDirective(
        QUICKFIX_LANE_DIRECTIVE,
        options.work_recovery_ready === true,
        session_lane
      )
    );
  } else if (pr_submit) {
    const target_base =
      typeof options.target_base === 'string' ? options.target_base.trim() : '';
    if (target_base.length > 0) {
      parts.push(prBaseDirective(target_base));
    }
    parts.push(
      recoveryDirective(
        PR_SUBMIT_DIRECTIVE,
        options.work_recovery_ready === true,
        session_lane
      )
    );
  }
  if (!session_lane) {
    parts.push(guardContractDirective({ disposition, quickfix_lane }));
  }
  parts.push(FIX_NOW_DIRECTIVE);
  if (options.worker_decision) {
    parts.push(
      [
        '이 시도는 BDUI_WORKER_DECISION=1이다. 대기와 재개는 workflow의 execution-recovery.md 중 Negotiated Worker decisions, 필수 검사는 execution-dispatch.md 중 Progress after a confirmed failure를 따른다.',
        '기술 문제나 한도는 질문하지 않는다. 방향 충돌이 남으면 서버가 worker-decision.py를 한 번 호출할 수 있도록 해당 입력 JSON만 BDUI_WORKER_DECISION_FILE에 0600으로 저장하고 기존 대기 결과로 끝낸다. request_id와 attempt_id는 BDUI_WORKER_DECISION_REQUEST와 BDUI_WORKER_ORIGINAL_ATTEMPT다. target은 현재 소유 브랜치 HEAD 전체 SHA다. 원문과 답은 저장하지 않는다.',
        '기술 대기 중 회복을 관측하면 BDUI_WORKER_DECISION_FILE의 recovery에 원래 request_id, attempt_id, 대기 판정의 stage·condition·evidence, since(대기 기록의 at), target(현재 HEAD), command 배열·exit·capture 이름·sha256을 기록한다. 실제 검사 원본은 같은 파일명에 .probe-와 capture 이름을 붙인 0600 파일이다.',
        'beads-ui 자동 전체 검사 승인 command는 공유 실행에서 vitest run 이하 인자 배열이며, 직접 실행에서는 node 절대 경로와 scripts/run-verification.js 절대 경로, managed-child 뒤에 같은 인자를 붙인다.'
      ].join('\n')
    );
  }
  if (!session_lane) {
    parts.push(lifetime);
  }
  return {
    system_prompt: parts.join('\n\n'),
    task_prompt: String(base_prompt ?? '')
  };
}
