/**
 * The read-only deploy effect query (dotfiles
 * `docs/contracts/verification-resources.md`): ask the committed deploy script
 * which commit the service runs now, without deploying anything.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runShell } from '../bd.js';

const EFFECT_PROTOCOL = 'repo-ops-deploy-effect-v1';
const EFFECT_TIMEOUT_MS = 60_000;

/**
 * @typedef {{ step: string, state: 'missing'|'unconfirmed', detail?: string }} DeployEffectWarning
 */

/**
 * Parse one answer. The commit line comes first, so failing or slow checks of
 * the remaining steps can only add warnings.
 *
 * @param {{ code: number, stdout: string }} result
 * @returns {{ commit: string, source: string, warnings: DeployEffectWarning[] }|null}
 */
function readAnswer({ code, stdout }) {
  const rows = stdout
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        const row = JSON.parse(line);
        return row && typeof row === 'object' ? row : {};
      } catch {
        return {};
      }
    });
  const first = rows[0];
  if (first?.effect !== 1 || !/^[0-9a-f]{40}$/.test(first.commit)) {
    return null;
  }
  let incomplete = '';
  if (code !== 0) {
    incomplete = code === 124 ? 'timed out' : `exit ${code}`;
  }
  /** @type {DeployEffectWarning[]} */
  const warnings = [];
  for (const { step, state, detail } of rows.slice(1)) {
    if (
      typeof step === 'string' &&
      (state === 'missing' || state === 'unconfirmed')
    ) {
      warnings.push({
        step,
        state,
        ...(typeof detail === 'string' ? { detail } : {})
      });
    } else {
      incomplete ||= 'invalid answer';
    }
  }
  if (incomplete) {
    warnings.push({
      step: 'effect-query',
      state: 'unconfirmed',
      detail: incomplete
    });
  }
  return { commit: first.commit, source: String(first.source ?? ''), warnings };
}

/**
 * Run the deploy script of a fetched remote base commit with `--effect`. A
 * script without the protocol literal may ignore the flag and deploy, so it is
 * never started.
 *
 * @param {{ repo: string, tip_sha: string, script_path: string, gitRun: (args: string[], options: { cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>, run?: typeof runShell, timeout_ms?: number }} input
 */
export async function queryDeployEffect(input) {
  const { repo, tip_sha, script_path, gitRun, run = runShell } = input;
  const shown = await gitRun(['show', `${tip_sha}:${script_path}`], {
    cwd: repo
  });
  if (shown.code !== 0 || !shown.stdout.includes(EFFECT_PROTOCOL)) {
    return null;
  }
  const operator_name = process.env.USER || os.userInfo().username;
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-ops-effect-'));
  try {
    const script = path.join(folder, 'deploy');
    fs.writeFileSync(script, shown.stdout, { mode: 0o700 });
    const result = await run(script, ['--effect'], {
      cwd: repo,
      // The same base environment a deployment gets, without its target and
      // progress channels.
      env: {
        PATH: process.env.PATH || '',
        HOME: process.env.HOME || '',
        USER: operator_name,
        LOGNAME: operator_name,
        REPO_OPS_REPO_ROOT: repo
      },
      input: '',
      timeout_ms: input.timeout_ms ?? EFFECT_TIMEOUT_MS
    });
    return readAnswer(result);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}
