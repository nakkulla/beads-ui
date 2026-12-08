import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { FOLLOWUP_SPEC_AUTHORING_ENTRY_BLOCK } from './direction-inquiry.js';
import { SPEC_DRAFT_IDLE_LIMIT_HOURS } from './spec-authoring.js';

// Waits on a REAL python child, so wall time is process startup under the load
// the parallel suite creates, not product work.
vi.setConfig({ testTimeout: 30_000 });

/**
 * 이 파일은 게이트가 아니라 개발자 도구다. dotfiles 체크아웃·python·PyYAML이
 * 갖춰진 자리에서만 돌고, 돌 때는 계약 파일의 값을 직접 읽어 복제 상수와 비교한다.
 */
const DOTFILES_ROOT =
  process.env.DOTFILES_ROOT || path.join(os.homedir(), 'GitHub', 'dotfiles');

const CONTRACT = path.join(DOTFILES_ROOT, 'docs/contracts/workflow-state.yaml');

const READ_IDLE_LIMIT = [
  'import sys, yaml',
  'data = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))',
  'node = data["needs_human_reentry"]["conversation_auto_launch"]',
  'print(node["prerequisite_spec_authoring"]["draft_in_progress"]["idle_limit_hours"])'
].join('\n');

/**
 * PyYAML은 시스템 python3에 없을 수 있으므로 dotfiles의 repo-local venv를 먼저
 * 본다.
 *
 * @returns {string|null}
 */
function resolvePython() {
  const candidates = [
    process.env.DOTFILES_PYTHON,
    path.join(DOTFILES_ROOT, '.venv/bin/python'),
    'python3'
  ];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const probe = spawnSync(candidate, ['-c', 'import yaml'], {
      stdio: 'ignore'
    });
    if (probe.status === 0) {
      return candidate;
    }
  }
  return null;
}

const PYTHON = fs.existsSync(CONTRACT) ? resolvePython() : null;

const describeCrossRuntime = PYTHON ? describe : describe.skip;

describeCrossRuntime('dotfiles draft_in_progress contract parity', () => {
  test('matches the idle limit hours of the contract', () => {
    const run = spawnSync(
      /** @type {string} */ (PYTHON),
      ['-c', READ_IDLE_LIMIT, CONTRACT],
      { encoding: 'utf8' }
    );

    expect(run.status, run.stderr).toBe(0);
    expect(Number(run.stdout.trim())).toBe(SPEC_DRAFT_IDLE_LIMIT_HOURS);
  });
});

const FOLLOWUP_DIGEST =
  '500cd81416b0fab0a0fb97857777c3df697fa57c7fce4f677a44f27356256822';

test('pins the follow-up entry block bytes from the landed dotfiles contract', () => {
  const digest = createHash('sha256')
    .update(FOLLOWUP_SPEC_AUTHORING_ENTRY_BLOCK)
    .digest('hex');

  expect(digest).toBe(FOLLOWUP_DIGEST);
});

const HOOKS = path.join(DOTFILES_ROOT, 'src/shared/hooks');
const WORKER_VERIFIER = path.resolve(
  'server/worker/verify-authoring-placement.py'
);
const VERIFY_PLAN = String.raw`
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, sys.argv[1])
import worker_placement

verify = runpy.run_path(sys.argv[2])["verify"]

with TemporaryDirectory() as root:
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=root, text=True).strip()

    git("init", "-q", "-b", "main")
    spec, plan = Path(root) / "spec.md", Path(root) / "plan.md"
    spec.write_text("reviewed spec")
    plan.write_text("reviewed plan")
    git("add", ".")
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "reviewed")
    artifact = git("rev-parse", "HEAD")
    git("update-ref", "refs/remotes/origin/main", artifact)
    spec_review = "opus@" + artifact
    plan_review = "opus@" + hashlib.sha256(plan.read_bytes()).hexdigest()[:12]
    opening = dict(version="authoring-v1", session="open-1", root=root, target="UI-first",
                   source="other-origin", kind="prerequisite", origin="automatic")
    decision = dict(version="authoring-v1", session="open-1", root=root, target="UI-first",
                    source="other-origin", route="full_plan", artifact=artifact,
                    review=dict(spec_review=spec_review, plan_review=plan_review),
                    members=[dict(root=root, id=key, scope="Phase " + str(index))
                             for index, key in enumerate(("UI-first", "UI-second"), 1)],
                    decisions=[dict(chosen="go", alternatives=[], evidence="review")])
    metadata = dict(route="full_plan", spec_review=spec_review, plan_review=plan_review,
                    plan_path="plan.md", authoring_decision_v1=json.dumps(decision))
    beads = {key: dict(id=key, spec_id="spec.md", metadata=dict(metadata))
             for key in ("UI-first", "UI-second")}

    def check(members, placed=(), continuing=False, source=opening, base=artifact):
        return verify(dict(root=root, opening=source, members=members, placed=placed,
                           continuing=continuing, base=base))

    with patch.object(worker_placement, "placement_bead", side_effect=lambda key, *_: beads.get(key, {})), \
         patch.object(worker_placement, "shared_prerequisite_blocks", return_value=True), \
         patch.object(worker_placement, "authoring_plan_registered", return_value=True):
        first = check(["UI-first"])
        second = check(["UI-second"], ["UI-first"])
        plan.write_text("new plan")
        git("add", "plan.md")
        git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "changed")
        changed = git("rev-parse", "HEAD")
        result = {
            "first": bool(first),
            "second": second == first,
            "out_of_order": bool(check(["UI-second"])),
            "resume": check(["UI-second"], continuing=True) == first,
            "moved": bool(check(["UI-second"], continuing=True, base=changed)),
            "click": bool(check(["UI-first"], source=dict(opening, origin="click"))),
        }
        beads["UI-second"]["metadata"]["authoring_decision_v1"] += " "
        result["copied_member"] = bool(check(["UI-second"], continuing=True))
        print(json.dumps(result))
`;

describeCrossRuntime('authoring placement contract parity', () => {
  test('checks the ordered plan and reviewed bytes again when a member resumes', () => {
    const run = spawnSync(
      /** @type {string} */ (PYTHON),
      ['-B', '-c', VERIFY_PLAN, HOOKS, WORKER_VERIFIER],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null'
        }
      }
    );

    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      first: true,
      second: true,
      out_of_order: false,
      resume: true,
      moved: false,
      click: false,
      copied_member: false
    });
  });
});
