import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const REVIEW_RUN = '9061fc1b-cfbf-424d-934b-6ccfce9a6a63';
export const REVIEW_LAUNCH = 'B1-impl-review-r1';
export const REVIEW_MODEL = 'gemini-4-neon-high';
export const REVIEW_KEY = 'a'.repeat(64);
export const REVIEW_BASE = 'b'.repeat(40);
export const REVIEW_HEAD = 'c'.repeat(40);

/**
 * @param {string} command
 * @param {string|object} output
 */
export function codexCommand(command, output) {
  return {
    type: 'item.completed',
    item: {
      id: command,
      type: 'command_execution',
      command,
      aggregated_output:
        typeof output === 'string' ? output : JSON.stringify(output),
      exit_code: 0,
      status: 'completed'
    }
  };
}

/** @param {string|object} output */
function functionsOutput(output) {
  return `Script completed\nWall time 1.0 seconds\nOutput:\n${
    typeof output === 'string' ? output : JSON.stringify(output)
  }`;
}

/**
 * @param {string} root
 * @param {string} attempt_id
 * @param {string} receipt_dir
 * @param {{launch?:string, run_id?:string, repo?:string, result?:Record<string, unknown>}} [options]
 */
export function codexAgyReviewFixture(
  root,
  attempt_id,
  receipt_dir,
  options = {}
) {
  const {
    launch = REVIEW_LAUNCH,
    run_id = REVIEW_RUN,
    repo = '/repo',
    result = {}
  } = options;
  const cwd = `${repo}/.worktrees/.review/${launch}`;
  const run_dir = path.join(root, 'runs', run_id);
  fs.mkdirSync(path.dirname(run_dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(run_dir, { mode: 0o700 });
  const stat = fs.statSync(receipt_dir);
  const packet = `Agy-Packet: mode=review launch-id=${launch}\nReview in ${cwd}. Target git diff ${REVIEW_BASE}..${REVIEW_HEAD} only.\n`;
  const binding = {
    cwd,
    launch_id: launch,
    mode: 'review',
    model: REVIEW_MODEL,
    packet_sha256: createHash('sha256').update(packet).digest('hex'),
    schema_sha256: 'a'.repeat(64),
    timeout_seconds: 900
  };
  const request = {
    ...binding,
    request_hash: createHash('sha256')
      .update(JSON.stringify(binding))
      .digest('hex'),
    receipt_binding: {
      attempt_id,
      directory: receipt_dir,
      device: stat.dev,
      inode: stat.ino,
      uid: stat.uid
    }
  };
  const manifest = {
    transport: 'agy_runner',
    launch_id: launch,
    mode: 'review',
    requested_model: REVIEW_MODEL,
    account_key: REVIEW_KEY,
    error_code: 'usage_limit',
    limit_kind: 'gemini-individual',
    reset_time: '2026-12-13T15:00:00Z',
    process_started: true,
    exit_code: 1,
    conversation_id: null,
    ...result
  };
  const envelope = {
    outer_transport: 'agy_runner_outer',
    protocol_version: 1,
    run_id,
    launch_id: launch,
    state: 'live',
    terminal: false,
    live: true,
    bridge_result: null,
    status_path: path.join(run_dir, 'state.json'),
    stdout_path: path.join(run_dir, 'stdout.log'),
    stderr_path: path.join(run_dir, 'stderr.log')
  };
  fs.writeFileSync(path.join(run_dir, 'packet.txt'), packet, { mode: 0o600 });
  fs.writeFileSync(
    path.join(run_dir, 'request.json'),
    JSON.stringify(request),
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(run_dir, 'result.json'),
    JSON.stringify(manifest),
    { mode: 0o600 }
  );
  const wait_command = `python3 /tools/outer_lifecycle.py wait --run-id ${run_id} --max-wait-seconds 1500 | jq .`;
  /** @type {any[]} */
  const raw = [
    codexCommand(
      `store('prefix',load('prefix')+'pin=${REVIEW_HEAD}; launch=${launch}; ')\nawait eval(load('shell'))(\`python3 "$r/scripts/review-worktree.py" create --repo "$PWD" --launch-id "$launch" --sha "$pin" > "$d/checkout" && cat "$d/checkout"\`)`,
      functionsOutput(cwd)
    ),
    codexCommand(
      'python3 /tools/outer_lifecycle.py start --request-file /temp/request.json',
      functionsOutput(envelope)
    ),
    codexCommand(
      wait_command,
      functionsOutput({
        chunk_id: 'wait',
        output: '',
        session_id: 61587,
        wall_time_seconds: 1,
        original_token_count: 0
      })
    ),
    codexCommand('poll 61587', {
      chunk_id: 'poll',
      output: JSON.stringify({
        state: 'result_ready',
        terminal: true,
        bridge_result: { error_code: 'usage_limit', diagnostics: '429' }
      }),
      exit_code: 0,
      wall_time_seconds: 1,
      original_token_count: 10
    }),
    {
      type: 'item.completed',
      item: {
        id: 'terminal',
        type: 'agent_message',
        text: '대기 · recovery:provider'
      }
    },
    { type: 'turn.completed' }
  ];
  return {
    raw,
    request,
    manifest,
    run_dir,
    packet,
    envelope,
    source: { root, attempt_id, receipt_dir }
  };
}

/**
 * Codex rollout files for a root thread and its linked subagent threads.
 *
 * @param {string} sessions_root
 * @param {{root: string, at: number, children: Record<string, {at?: number, parent?: string, events: any[]}>}} tree
 */
export function writeCodexRollouts(sessions_root, tree) {
  const day = new Date(tree.at);
  const dir = path.join(
    sessions_root,
    String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, '0'),
    String(day.getDate()).padStart(2, '0')
  );
  fs.mkdirSync(dir, { recursive: true });
  const threads = { [tree.root]: { events: [] }, ...tree.children };
  for (const [thread_id, thread] of Object.entries(threads)) {
    const {
      at = tree.at,
      parent = tree.root,
      events
    } = /** @type {{at?: number, parent?: string, events: any[]}} */ (thread);
    const root = thread_id === tree.root;
    const timestamp = new Date(at).toISOString();
    const records = [
      {
        timestamp,
        type: 'session_meta',
        payload: {
          id: thread_id,
          ...(root
            ? {}
            : {
                parent_thread_id: parent,
                thread_source: 'subagent',
                agent_path: '/root/relay_agy_review'
              })
        }
      },
      ...events.flatMap(({ item }, index) => [
        {
          timestamp,
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'exec',
            call_id: `call-${index}`,
            input: `const r = await tools.exec_command({cmd:${JSON.stringify(item.command)}}); text(r);`
          }
        },
        {
          timestamp,
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            call_id: `call-${index}`,
            output: item.aggregated_output
          }
        }
      ])
    ];
    fs.writeFileSync(
      path.join(dir, `rollout-${thread_id}.jsonl`),
      records.map((record) => JSON.stringify(record)).join('\n') + '\n'
    );
  }
}
