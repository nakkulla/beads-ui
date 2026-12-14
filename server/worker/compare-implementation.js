import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolloutThreadIdentity } from './codex-children/rollout.js';
import { observedModelId } from './runner/model-observation.js';

/**
 * @typedef {Record<string, any>} Row
 * @typedef {{ model: string, effort: string|null, delegated: boolean, proof: 'patch'|'command'|'edit'|'write', turn?:string, at?:number, execution?:string }} Implementer
 * @typedef {{ started: number, finished: number, turn: string, proof: Implementer['proof'], targets: string[], delegated?:boolean, matched?:boolean }} Write
 * @typedef {{ at: number, paths: string[] }} GitStatus
 * @typedef {{ at: number, turn: string, action: 'started'|'interacted', thread_id: string }} Link
 * @typedef {{ writes: Write[], status: GitStatus[], links: Link[], turns: Array<{ id: string, at: number, model: string|null, effort: string|null }>, activity: Array<{ at: number, turn: string, kind: 'read'|'verify'|'unknown'|'missing' }>, parent: string|null, changes:GitStatus[], commits:Array<GitStatus & {sha:string}>, commands:Write[] }} ImplementationFacts
 */

/**
 * A retry names the first attempt. Only the unique previous rung in the same
 * execution lineage can provide evidence. A fork also names its parent session.
 *
 * @param {Row} current
 * @param {Row[]} attempts
 * @param {(current:Row, previous:Row)=>boolean} [ownsReceipt]
 */
export function predecessors(current, attempts, ownsReceipt) {
  const seen = new Set([current.attempt_id]);
  /** @type {Row[]} */
  const chain = [];
  while (true) {
    const origin = current.retry?.origin_attempt_id;
    const retry = origin && origin !== current.attempt_id;
    const fork = current.forked_from_session_id;
    if (!current.resumed_from && !retry && !fork) {
      return chain;
    }
    const candidates = attempts.filter((item) => {
      if (
        item.bead_id !== current.bead_id ||
        item.attempt_id === current.attempt_id ||
        item.direct_sha
      ) {
        return false;
      }
      if (current.resumed_from) {
        return item.attempt_id === current.resumed_from;
      }
      if (fork && item.session_id !== fork) {
        return false;
      }
      if (retry) {
        return (
          (item.attempt_id === origin ||
            item.retry?.origin_attempt_id === origin) &&
          Number.isFinite(item.finished_at) &&
          item.finished_at <= current.started_at
        );
      }
      return item.session_id === fork;
    });
    if (retry && !current.resumed_from && candidates.length > 1) {
      candidates.sort((a, b) => b.finished_at - a.finished_at);
      if (
        candidates.some(
          (item, i) => i > 0 && item.finished_at > candidates[i - 1].started_at
        )
      ) {
        return null;
      }
      candidates.length = 1;
    }
    const previous = candidates[0];
    if (
      candidates.length !== 1 ||
      seen.has(previous.attempt_id) ||
      (previous.kind ?? 'implementation') !== 'implementation' ||
      !previous.session_id ||
      !current.session_id ||
      previous.runner !== current.runner ||
      ['codex_account', 'claude_account', 'agy_slot_key'].some(
        (key) =>
          (current[key] ?? null) !== (previous[key] ?? null) &&
          !(
            key === current.runner + '_account' &&
            current.auto_resume_kind === 'account_switch' &&
            current.account_switched_from &&
            current.account_switched_from === previous[key] &&
            current.resumed_from === previous.attempt_id &&
            current.session_id === previous.session_id &&
            previous.status === 'paused' &&
            ownsReceipt?.(current, previous)
          )
      ) ||
      (fork && fork !== previous.session_id) ||
      (retry &&
        previous.attempt_id !== origin &&
        previous.retry?.origin_attempt_id !== origin) ||
      (previous.session_id !== current.session_id &&
        !fork &&
        (!/^[a-f0-9]{40}$/u.test(previous.head_oid) ||
          previous.head_oid !== current.base_oid)) ||
      !Number.isFinite(previous.finished_at) ||
      !Number.isFinite(previous.started_at) ||
      previous.started_at >= previous.finished_at ||
      !Number.isFinite(current.started_at) ||
      previous.finished_at > current.started_at
    ) {
      return null;
    }
    const sibling = attempts.some(
      (item) =>
        item.attempt_id !== current.attempt_id &&
        item.attempt_id !== previous.attempt_id &&
        item.bead_id === current.bead_id &&
        (item.kind ?? 'implementation') === 'implementation' &&
        !item.direct_sha &&
        (item.resumed_from === previous.attempt_id ||
          item.forked_from_session_id === previous.session_id ||
          ([current.session_id, previous.session_id].includes(
            item.session_id
          ) &&
            item.started_at < current.finished_at &&
            item.finished_at > previous.started_at))
    );
    if (sibling) {
      return null;
    }
    chain.push(previous);
    seen.add(previous.attempt_id);
    current = previous;
  }
}
/** @param {unknown} value */
function parse(value) {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** @param {string} command */
function commandId(command) {
  return createHash('sha256').update(command).digest('hex');
}

/** @param {unknown} value */
export function commandDirectory(value) {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    const directory = value.startsWith('file:') ? fileURLToPath(value) : value;
    return path.isAbsolute(directory) ? directory : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} command
 * @param {string} output
 * @param {string} cwd
 * @returns {string[]|null}
 */
function gitStatusPaths(command, output, cwd) {
  if (!/^(?:git (?:status|rev-parse|diff)\b|pwd\b)/u.test(command)) {
    return null;
  }
  const commands = command.trim().split(/\s*&&\s*|\r?\n/u);
  const output_lines = output.trimEnd().split(/\r?\n/u);
  let cursor = 0;
  const status = commands.findIndex((line) =>
    /^git status (?:--short|--porcelain(?:=v1)?|-s)$/u.test(line)
  );
  if (status < 0) {
    return null;
  }
  for (const line of commands.slice(0, status)) {
    if (/^(?:pwd|git rev-parse --show-toplevel(?: HEAD)?)$/u.test(line)) {
      if (output_lines[cursor++] !== cwd) {
        return null;
      }
      if (
        line.endsWith(' HEAD') &&
        !/^[a-f0-9]{40,64}$/u.test(output_lines[cursor++])
      ) {
        return null;
      }
    } else if (!/^git diff (?:--cached )?--check$/u.test(line)) {
      return null;
    }
  }
  const trailing = commands.slice(status + 1);
  if (trailing.some((line) => !/^cat ~?[\w./-]+$/u.test(line))) {
    return null;
  }
  /** @type {string[]} */
  const targets = [];
  for (const line of output_lines.slice(cursor)) {
    const entry = /^(?:[ MADRCUT][ MADRCUT]|\?\?|!!) (.+)$/u.exec(line);
    if (!entry || line.startsWith('   ')) {
      if (line === '' || trailing.length) {
        break;
      }
      return null;
    }
    const literal = entry[1].split(' -> ').at(-1);
    const target =
      literal && !literal.includes('"') && sourcePath(literal, cwd);
    if (target) {
      if (trailing.length) {
        return null;
      }
      targets.push(commandId(target));
    }
  }
  return targets;
}

/**
 * @param {string} target
 * @param {string} cwd
 */
function sourcePath(target, cwd) {
  const parent = path.dirname(cwd);
  const container = path.basename(parent);
  if (container === '.worktrees.nosync' && path.isAbsolute(target)) {
    const logical = path.join(
      path.dirname(parent),
      '.worktrees',
      path.basename(cwd)
    );
    if (target.startsWith(logical + path.sep)) {
      target = path.join(cwd, path.relative(logical, target));
    }
  }
  const relative = path.relative(cwd, path.resolve(cwd, target));
  return relative &&
    !path.isAbsolute(relative) &&
    !relative
      .split(path.sep)
      .some((part) =>
        ['..', '.git', '.beads', '.worktrees', 'tmp', 'node_modules'].includes(
          part
        )
      ) &&
    !/(?:^|\/)(?:\.DS_Store|\.tmp[^/]*|__pycache__)(?:\/|$)|\.(?:log|tmp|pyc)$/u.test(
      relative
    )
    ? relative
    : null;
}

/** @param {string} patch */
function patchTargets(patch) {
  if (
    !patch.startsWith('*** Begin Patch\n') ||
    !patch.trimEnd().endsWith('\n*** End Patch')
  ) {
    return [];
  }
  return [
    ...patch.matchAll(/^\*\*\* (?:Add|Delete|Update) File: (.+)$/gmu)
  ].map((match) => match[1]);
}

/** @param {string} command */
function commandTargets(command) {
  command = command
    .replace(/^(?:export [A-Z_]+=[^\n;&|]+(?:;|\n)\s*)+/u, '')
    .replace(/^\.venv\/bin\/python\b/u, 'python');
  // A quoted Python heredoc is data to the shell. Only literal Path bindings
  // and unconditional writes in its body establish a destination.
  const python =
    /^python3? (?:-B )?- <<['"]([A-Za-z_][\w]*)['"]\r?\n([\s\S]*?)^\1(?:\r?\n|$)/mu.exec(
      command
    );
  if (python && python.index === 0) {
    const body = python[2];
    /** @type {Map<string, string>} */
    const bindings = new Map();
    const targets = new Set();
    /** @type {string|null} */
    let multiline = null;
    for (const line of body.split('\n')) {
      const starts_in_string = multiline !== null;
      let code = line;
      if (multiline !== null) {
        const closing = line.indexOf(multiline);
        if (closing < 0 || line[closing - 1] === '\\') {
          continue;
        }
        code = line.slice(closing + multiline.length);
        multiline = null;
      }
      for (const token of code.matchAll(
        /"""[^\n]*?"""|'''[^\n]*?'''|"""|'''|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|#.*|["']/gu
      )) {
        if (token[0] === '"""' || token[0] === "'''") {
          multiline = token[0];
          break;
        } else if (
          (token[0] === '"' || token[0] === "'") &&
          line.endsWith('\\')
        ) {
          multiline = token[0];
          break;
        } else if (token[0].startsWith('#')) {
          break;
        }
      }
      if (starts_in_string) {
        continue;
      }
      if (/^(?:raise\b|(?:sys\.)?exit\s*\(|quit\s*\()/u.test(line)) {
        break;
      }
      const assignment = /^([A-Za-z_]\w*)\s*=\s*(.*)$/u.exec(line);
      if (assignment) {
        const literal =
          /^(?:Path\((['"])([^'"\n]+)\1\)|(['"])([^'"\n]+)\3)\s*$/u.exec(
            assignment[2]
          );
        if (literal) {
          bindings.set(assignment[1], literal[2] ?? literal[4]);
        } else {
          bindings.delete(assignment[1]);
        }
      }
      const write =
        /^(?:([A-Za-z_]\w*)|Path\((['"])([^'"\n]+)\2\))\.(?:write_text|write_bytes)\(/u.exec(
          line
        );
      const target = write && (write[3] ?? bindings.get(write[1]));
      if (target) {
        targets.add(target);
      }
      const opened =
        /^(?:with\s+)?open\(\s*(?:(\w+)|(['"])([^'"\n]+)\2)\s*,\s*(['"])[wax]b?\4\s*(?:,\s*encoding=['"][\w-]+['"])?\s*\)(?:\.write\(|\s+as\s+\w+\s*:)/u.exec(
          line
        );
      const file = opened && (opened[3] ?? bindings.get(opened[1]));
      if (file) {
        targets.add(file);
      }
    }
    return [...targets];
  }
  const redirect =
    /^(?:cat|printf)\s*>>?\s*(['"]?)([\w./-]+)\1\s*<<['"]([A-Za-z_]\w*)['"]\r?\n[\s\S]*?^\3\s*$/mu.exec(
      command
    );
  if (redirect?.index === 0) {
    return [redirect[2]];
  }
  const edit =
    /^(?:sed\s+-i(?:\s+''|\.bak)?\s+'s\/[^'\r\n]*'|printf\s+'[^'\r\n]*'\s*>>?)\s+(['"]?)([\w./-]+)\1\s*$/u.exec(
      command
    );
  return edit ? [edit[2]] : [];
}

/**
 * @param {string} command
 * @param {unknown} output
 */
function verifiedCleanup(command, output) {
  return (
    /^(?:npm (?:run (?:tsc|lint|build)|test)|npx vitest|git diff (?:--cached )?--check)\b[^\n;&|<>]*$/u.test(
      command
    ) ||
    (/^git commit\b[^\n;&|<>]*$/u.test(command) &&
      typeof output === 'string' &&
      /^\[[^\]\n]+ [a-f0-9]{7,40}\] /mu.test(output))
  );
}

/**
 * A provider's own before/after diff belongs to a single Bash result.
 * Do not attribute changes from concurrent tools or unrelated files.
 *
 * @param {Row} result
 * @param {string} cwd
 * @param {string[]} targets
 */
function matchedBashChange(result, cwd, targets) {
  const diff = result.bashEditDiff;
  if (
    !diff ||
    diff.shared ||
    result.shared ||
    !Array.isArray(diff.files) ||
    !Array.isArray(diff.changedFiles)
  ) {
    return false;
  }
  return diff.files.some((/** @type {Row} */ file) => {
    if (
      file?.shared ||
      typeof file?.filePath !== 'string' ||
      !path.isAbsolute(file.filePath) ||
      !diff.changedFiles.includes(file.filePath)
    ) {
      return false;
    }
    const target = sourcePath(file.filePath, cwd);
    return (
      target &&
      targets.includes(commandId(target)) &&
      Array.isArray(file.hunks) &&
      file.hunks.some((/** @type {Row} */ hunk) => {
        if (
          !hunk ||
          ![hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines].every(
            (n) => Number.isInteger(n) && n >= 0
          ) ||
          !Array.isArray(hunk.lines)
        ) {
          return false;
        }
        const removed = hunk.lines
          .filter(
            (/** @type {unknown} */ line) =>
              typeof line === 'string' && line.startsWith('-')
          )
          .map((/** @type {string} */ line) => line.slice(1));
        const added = hunk.lines
          .filter(
            (/** @type {unknown} */ line) =>
              typeof line === 'string' && line.startsWith('+')
          )
          .map((/** @type {string} */ line) => line.slice(1));
        return (
          removed.length <= hunk.oldLines &&
          added.length <= hunk.newLines &&
          JSON.stringify(removed) !== JSON.stringify(added)
        );
      })
    );
  });
}

/**
 * For a provider-confirmed patch, a leading in-place editor may also be
 * followed by verification commands. Only its literal operands qualify.
 *
 * @param {string} command
 */
function bashTargets(command) {
  const editor =
    /^(?:sed\s+-i(?:\s+''|\.bak)?|perl\s+-[ip]+e?)\s+(?:-e\s+)?'[^'\n]+'\s+(?:--\s+)?([^\n;&|<>]+)/u.exec(
      command
    );
  if (editor) {
    return editor[1]
      .trim()
      .split(/\s+/u)
      .flatMap((arg) => /^(['"]?)([\w./-]+)\1$/u.exec(arg)?.[2] ?? []);
  }
  return commandTargets(command);
}

/** @param {unknown} output */
function outputBlocks(output) {
  if (typeof output === 'string') {
    return [output];
  }
  return Array.isArray(output)
    ? output.flatMap((part) =>
        typeof part?.text === 'string' ? [part.text] : []
      )
    : [];
}

/** @param {Row} payload */
function invocation(payload) {
  if (payload.type === 'function_call' && payload.name === 'exec_command') {
    const args = parse(payload.arguments);
    return args &&
      typeof args === 'object' &&
      'cmd' in args &&
      typeof args.cmd === 'string'
      ? { command: args.cmd, patch: null }
      : null;
  }
  if (
    payload.type !== 'custom_tool_call' ||
    typeof payload.input !== 'string'
  ) {
    return null;
  }
  if (payload.name === 'apply_patch') {
    return { command: null, patch: payload.input };
  }
  if (payload.name !== 'exec') {
    return null;
  }
  const patch =
    /^\s*text\(await tools\.apply_patch\(("(?:[^"\\]|\\.)*")\)\)\s*;?\s*$/su.exec(
      payload.input
    );
  if (patch) {
    const value = parse(patch[1]);
    return typeof value === 'string' ? { command: null, patch: value } : null;
  }
  const command =
    /^\s*text\(await tools\.exec_command\(\{\s*cmd\s*:\s*("(?:[^"\\]|\\.)*"|`(?:[^`\\$]|\\.|\$(?!\{))*`)(?:\s*,\s*\w+\s*:\s*(?:"(?:[^"\\]|\\.)*"|\d+|true|false))*\s*\}\)\)\s*;?\s*$/su.exec(
      payload.input
    );
  if (!command) {
    return null;
  }
  const value = command[1].startsWith('`')
    ? command[1].slice(1, -1).replace(/\\([`\\$])/gu, '$1')
    : parse(command[1]);
  return typeof value === 'string' ? { command: value, patch: null } : null;
}

/**
 * Join structured provider results to their actual model response. Only
 * destination digests and roles survive transcript reduction.
 *
 * @param {string} cwd
 * @param {string} provider
 */
export function createEditFacts(cwd, provider) {
  const { facts } = createImplementationFacts(cwd);
  /** @type {Map<string,Row>} */
  const pending = new Map();
  const used = new Set();
  const agents = new Set();
  return {
    facts,
    /**
     * @param {Row} row
     * @param {number|null} at
     */
    apply(row, at) {
      if (at === null) {
        return;
      }
      const claude = provider === 'claude';
      const response = claude
        ? row.type === 'assistant'
        : row.type === 'PLANNER_RESPONSE' &&
          row.source === 'MODEL' &&
          row.status === 'DONE' &&
          Number.isInteger(row.step_index);
      const contents = claude
        ? row.message?.content
        : response
          ? row.tool_calls
          : [row];
      if (!Array.isArray(contents)) {
        return;
      }
      const owner = row.parent_tool_use_id;
      if (owner && !agents.has(owner)) {
        return;
      }
      for (const item of contents) {
        if (!item) {
          continue;
        }
        if (response && (!claude || item.type === 'tool_use')) {
          const id = item.id;
          const turn = claude ? row.message?.id : 'step:' + row.step_index;
          if (
            typeof id !== 'string' ||
            !id ||
            typeof turn !== 'string' ||
            !turn
          ) {
            if (
              !claude &&
              typeof turn === 'string' &&
              ['edit_file', 'write_file', 'run_command'].includes(item.name)
            ) {
              facts.activity.push({ at, turn, kind: 'missing' });
            }
            continue;
          }
          if (used.has(id)) {
            pending.delete(id);
            continue;
          }
          used.add(id);
          const args = item.input ?? item.args ?? {};
          const name = item.name;
          if (
            ['Agent', 'Task'].includes(name) &&
            !/review|advisor|consult|plan|spec/iu.test(args.subagent_type ?? '')
          ) {
            agents.add(id);
          }
          const model = observedModelId(claude ? row.message.model : row.model);
          const effort = row.perTurnEffort ?? row.effort ?? row.message?.effort;
          facts.turns.push({
            id: turn,
            at,
            model,
            effort: typeof effort === 'string' ? effort : null
          });
          const activity =
            /** @type {ImplementationFacts['activity'][number]} */ ({
              at,
              turn,
              kind: 'unknown'
            });
          if (
            [
              'Bash',
              'run_command',
              'Edit',
              'Write',
              'edit_file',
              'write_file',
              'replace_file_content',
              'multi_replace_file_content',
              'write_to_file'
            ].includes(name)
          ) {
            facts.activity.push(activity);
          }
          pending.set(id, { name, turn, at, args, owner, activity });
          continue;
        }
        if (
          claude
            ? row.type !== 'user' || item.type !== 'tool_result'
            : row.status !== 'DONE' || row.type === 'PLANNER_RESPONSE'
        ) {
          continue;
        }
        const id = claude ? item.tool_use_id : row.tool_call_id;
        const call = pending.get(id);
        pending.delete(id);
        if (!call || call.owner !== owner || call.at > at) {
          continue;
        }
        const { turn, name, args } = call;
        const result =
          (claude ? (row.toolUseResult ?? row.tool_use_result) : row.content) ??
          {};
        if (
          item.is_error === true ||
          result.interrupted ||
          result.error ||
          result.userModified === true
        ) {
          facts.activity.push({ turn, at, kind: 'unknown' });
          continue;
        }
        if (agents.has(id)) {
          if (
            result.status === 'completed' &&
            typeof result.agentId === 'string' &&
            /^[a-z0-9_-]+$/iu.test(result.agentId) &&
            !/review|advisor|consult|plan|spec/iu.test(result.agentType ?? '')
          ) {
            facts.links.push({
              at: call.at,
              turn,
              action: 'started',
              thread_id: result.agentId
            });
          }
          continue;
        }
        const command = args.command ?? args.CommandLine;
        if (
          ['Bash', 'run_command'].includes(name) &&
          typeof command === 'string'
        ) {
          const exit = result.exitCode ?? result.exit_code;
          const ok =
            exit === 0 ||
            (claude &&
              exit == null &&
              item.is_error === false &&
              result.interrupted === false &&
              typeof result.stdout === 'string' &&
              typeof result.stderr === 'string');
          const status =
            ok && typeof result.stdout === 'string'
              ? gitStatusPaths(command, result.stdout, cwd)
              : null;
          if (
            ok &&
            typeof result.stdout === 'string' &&
            /(?:^|[\n;&]\s*)git diff(?: |$)/u.test(command)
          ) {
            const paths = [
              ...result.stdout.matchAll(
                /^diff --git a\/(.+) b\/\1\r?\n(?:(?!diff --git)[^\n]*\n){0,8}@@ /gmu
              )
            ].flatMap((match) => {
              const file = sourcePath(match[1], cwd);
              return file ? [commandId(file)] : [];
            });
            if (paths.length) {
              facts.changes.push({ at, paths });
            }
          }
          if (status) {
            facts.status.push({ at, paths: status });
          }
          const targets = (
            claude && result.bashEditDiff
              ? bashTargets(command)
              : commandTargets(command)
          ).flatMap((value) => {
            const relative = sourcePath(value, cwd);
            return relative ? [commandId(relative)] : [];
          });
          if (ok && targets.length > 0 && (args.Cwd ?? cwd) === cwd) {
            const matched = claude && matchedBashChange(result, cwd, targets);
            if (claude && result.bashEditDiff && !matched) {
              continue;
            }
            facts.writes.push({
              started: call.at,
              finished: at,
              turn,
              proof: 'command',
              matched,
              targets,
              delegated: Boolean(owner)
            });
          }
          call.activity.kind = 'read';
          facts.activity.push({
            turn,
            at,
            kind:
              ok && verifiedCleanup(command, result.stdout)
                ? 'verify'
                : ok &&
                    (status ||
                      /^(?:git (?:status|diff|show|commit|add)|npm run (?:tsc|lint|build)|npx vitest)\b[^\n;&|<>]*$/u.test(
                        command
                      ))
                  ? 'read'
                  : 'unknown'
          });
          continue;
        }
        const edit = [
          'Edit',
          'edit_file',
          'replace_file_content',
          'multi_replace_file_content'
        ].includes(name);
        const write = ['Write', 'write_to_file', 'write_file'].includes(name);
        if (!edit && !write) {
          continue;
        }
        facts.activity.push({ turn, at, kind: 'unknown' });
        const file = args.file_path ?? args.TargetFile ?? args.Path;
        const target = typeof file === 'string' && sourcePath(file, cwd);
        if (!target) {
          continue;
        }
        const destination =
          result.filePath ?? result.target_file ?? result.TargetFile;
        const patch =
          Array.isArray(result.structuredPatch) &&
          result.structuredPatch.some((/** @type {Row} */ part) =>
            part?.lines?.some((/** @type {string} */ line) =>
              /^[-+]/u.test(line)
            )
          );
        const old = args.old_string ?? args.TargetContent ?? args.Target;
        const next =
          args.new_string ?? args.ReplacementContent ?? args.Replacement;
        const content = args.content ?? args.CodeContent ?? args.Content;
        const changed = edit
          ? (typeof old === 'string' &&
              typeof next === 'string' &&
              old !== next &&
              (!claude ||
                (result.oldString === old && result.newString === next))) ||
            (name === 'multi_replace_file_content' &&
              Array.isArray(args.ReplacementChunks) &&
              args.ReplacementChunks.some(
                (/** @type {Row} */ part) =>
                  typeof part.TargetContent === 'string' &&
                  typeof part.ReplacementContent === 'string' &&
                  part.TargetContent !== part.ReplacementContent
              ))
          : typeof content === 'string' &&
            content !== result.originalFile &&
            (!claude || result.content === content);
        const structured =
          destination === file &&
          changed &&
          (claude
            ? patch || (write && result.type === 'create')
            : result.changed === true ||
              (typeof result.diff === 'string' &&
                /^[-+][^-+]/mu.test(result.diff)));
        const message = typeof item.content === 'string' ? item.content : '';
        const confirmed =
          claude &&
          row.isSidechain === true &&
          !row.toolUseResult &&
          ((edit &&
            typeof old === 'string' &&
            typeof next === 'string' &&
            old !== next &&
            message.startsWith(
              'The file ' + file + ' has been updated successfully.'
            )) ||
            (write &&
              typeof content === 'string' &&
              message.trim() === 'File created successfully at: ' + file));
        if (structured || confirmed) {
          facts.writes.push({
            started: call.at,
            finished: at,
            turn,
            proof: edit ? 'edit' : 'write',
            targets: [commandId(target)],
            delegated: Boolean(owner)
          });
        }
      }
    }
  };
}
/** @param {string} cwd */
export function createImplementationFacts(cwd) {
  /** @type {ImplementationFacts} */
  const facts = {
    writes: [],
    status: [],
    links: [],
    turns: [],
    activity: [],
    parent: null,
    changes: [],
    commits: [],
    commands: []
  };
  /** @type {Map<string, { turn: string, at: number, targets: string[], command: string|null, nested: boolean }>} */
  const calls = new Map();
  /** @type {Array<{ at: number, turn: string, kind: Implementer['proof'], targets: string[], command: string|null, directory: string, call_id?: string, consumed?: boolean }>} */
  const completed = [];
  /** @type {Array<{ at: number, turn: string, command: string|null }>} */
  const conflicts = [];
  /** @type {Map<string,Row>} */
  const outer = new Map();
  let has_identity = false;
  return {
    /**
     * @param {Row} row
     * @param {number|null} at
     * @param {string|null} turn
     */
    apply(row, at, turn) {
      const payload = row.payload;
      if (row.type === 'session_meta') {
        const identity = rolloutThreadIdentity(row);
        if (identity) {
          facts.parent = identity.parent_thread_id;
          has_identity = true;
        }
      }
      if (!has_identity || !turn || at === null || !payload) {
        return;
      }
      if (
        (typeof payload.turn_id === 'string' && payload.turn_id !== turn) ||
        (typeof payload.item?.turn_id === 'string' &&
          payload.item.turn_id !== turn)
      ) {
        facts.activity.push({ at, turn, kind: 'unknown' });
        if (row.type === 'event_msg' && payload.type === 'item_completed') {
          if (payload.item?.type === 'FileChange') {
            conflicts.push({ at, turn, command: null });
          } else if (
            payload.item?.type === 'CommandExecution' &&
            Array.isArray(payload.item.command)
          ) {
            const command = payload.item.command.at(-1);
            if (typeof command === 'string') {
              conflicts.push({ at, turn, command: commandId(command) });
            }
          }
        }
        return;
      }
      if (row.type === 'turn_context') {
        facts.turns.push({
          id: turn,
          at,
          model: observedModelId(payload.model),
          effort: typeof payload.effort === 'string' ? payload.effort : null
        });
        return;
      }
      if (
        row.type === 'event_msg' &&
        ['item_completed', 'patch_apply_end', 'exec_command_end'].includes(
          payload.type
        )
      ) {
        const item = payload.type === 'item_completed' ? payload.item : payload;
        if (
          item?.type === 'SubAgentActivity' &&
          typeof item.agent_thread_id === 'string' &&
          (item.kind === 'started' || item.kind === 'interacted')
        ) {
          facts.links.push({
            at,
            turn,
            action: item.kind,
            thread_id: item.agent_thread_id
          });
        }
        if (
          ((item?.type === 'FileChange' && item.status === 'completed') ||
            (item?.type === 'patch_apply_end' && item.success === true)) &&
          item.changes &&
          typeof item.changes === 'object'
        ) {
          facts.activity.push({ at, turn, kind: 'unknown' });
          const targets = Object.entries(item.changes).flatMap(
            ([target, change]) => {
              const safe = sourcePath(target, cwd);
              return safe &&
                change &&
                typeof change === 'object' &&
                'type' in change &&
                ((change.type === 'update' &&
                  'unified_diff' in change &&
                  typeof change.unified_diff === 'string' &&
                  change.unified_diff.length > 0) ||
                  ((change.type === 'add' || change.type === 'delete') &&
                    'content' in change &&
                    typeof change.content === 'string'))
                ? [safe]
                : [];
            }
          );
          if (targets.length > 0) {
            completed.push({
              at,
              turn,
              kind: 'patch',
              targets,
              command: null,
              directory: cwd,
              ...(typeof item.call_id === 'string'
                ? { call_id: item.call_id }
                : {})
            });
          }
        }
        if (
          ((item?.type === 'CommandExecution' && item.status === 'completed') ||
            item?.type === 'exec_command_end') &&
          item.exit_code === 0 &&
          Array.isArray(item.command)
        ) {
          const directory = commandDirectory(item.cwd);
          const command = item.command.at(-1);
          if (typeof command !== 'string' || directory === null) {
            facts.activity.push({ at, turn, kind: 'unknown' });
            return;
          }
          if (directory === cwd && typeof item.aggregated_output === 'string') {
            const output = /** @type {string} */ (item.aggregated_output);
            if (/\bgit (?:status|diff)\b/u.test(command)) {
              const changed = [
                ...output.matchAll(
                  /^(?:[ MAD][ MAD] (.+)|diff --git a\/(.+) b\/\2)$/gmu
                )
              ].flatMap((match) => {
                const target = sourcePath(match[1] ?? match[2], cwd);
                return target ? [commandId(target)] : [];
              });
              if (changed.length) {
                facts.changes.push({ at, paths: changed });
              }
            }
            const add = /(?:^|[\n;&]\s*)git add -- ([^\n;&|]+)/u.exec(command);
            const commit = /^\[[^\]\n ]+ ([a-f0-9]{7,40})\] /mu.exec(output);
            if (add && commit && /(?:^|[\n;&]\s*)git commit\b/u.test(command)) {
              const sha = output
                .match(/\b[a-f0-9]{40}\b/gu)
                ?.find((value) => value.startsWith(commit[1]));
              const paths = add[1].split(/\s+/u).flatMap((name) => {
                const target = sourcePath(
                  name.replace(/^['"]|['"]$/gu, ''),
                  cwd
                );
                return target ? [commandId(target)] : [];
              });
              if (sha && paths.length) {
                facts.commits.push({ at, sha, paths });
              }
            }
          }
          const status =
            directory === cwd && typeof item.aggregated_output === 'string'
              ? gitStatusPaths(command, item.aggregated_output, cwd)
              : null;
          if (status !== null) {
            facts.status.push({ at, paths: status });
            facts.activity.push({ at, turn, kind: 'read' });
            return;
          }
          const targets = commandTargets(command).flatMap(
            (target) => sourcePath(path.resolve(directory, target), cwd) ?? []
          );
          if (targets.length > 0) {
            const holders = [...outer.values()].filter(
              (call) =>
                call.turn === turn &&
                call.at <= at &&
                ((call.process !== null &&
                  call.process === String(item.process_id)) ||
                  (call.process === null &&
                    call.input.includes('write_text(') &&
                    targets.some((target) => call.input.includes(target))))
            );
            if (holders.length === 1) {
              holders[0].writes.push({
                started: holders[0].at,
                finished: at,
                turn,
                proof: 'command',
                targets: targets.map(commandId)
              });
            }
            facts.activity.push({ at, turn, kind: 'unknown' });
            completed.push({
              at,
              turn,
              kind: 'command',
              command: commandId(command),
              directory,
              targets,
              ...(typeof item.call_id === 'string'
                ? { call_id: item.call_id }
                : {})
            });
          } else {
            const read_only =
              /^(?:(?:git\s+(?:status|diff|log|show|rev-parse|add|commit|push)|(?:rg|ls|cat|head|tail)\b|sed\s+-n\b|(?:npm|npx)\s+(?:run\s+(?:tsc|lint|build)|vitest\b))[^\n;&|<>]*)(?:\s*)$/u.test(
                command
              );
            facts.activity.push({
              at,
              turn,
              kind: verifiedCleanup(command, item.aggregated_output)
                ? 'verify'
                : read_only
                  ? 'read'
                  : 'unknown'
            });
          }
        }
        if (
          [
            'FileChange',
            'CommandExecution',
            'patch_apply_end',
            'exec_command_end'
          ].includes(item?.type) &&
          (item.status === 'failed' ||
            item.success === false ||
            (typeof item.exit_code === 'number' && item.exit_code !== 0))
        ) {
          facts.activity.push({ at, turn, kind: 'unknown' });
        }
      }
      if (row.type !== 'response_item' || typeof payload.call_id !== 'string') {
        return;
      }
      if (
        payload.type === 'custom_tool_call' &&
        payload.name === 'exec' &&
        typeof payload.input === 'string'
      ) {
        const process =
          /await\s+tools\.write_stdin\(\{\s*session_id\s*:\s*["']?(\d+)/u.exec(
            payload.input
          )?.[1] ?? null;
        outer.set(payload.call_id, {
          process,
          turn,
          input: payload.input,
          at,
          writes: []
        });
      }
      if (payload.type === 'custom_tool_call_output') {
        const call = outer.get(payload.call_id);
        outer.delete(payload.call_id);
        if (call?.turn === turn && call.writes.length === 1) {
          const blocks = outputBlocks(payload.output);
          const last = blocks.at(-1) ?? '';
          const result = /** @type {Row|null} */ (parse(last));
          if (
            blocks[0]?.startsWith('Script completed\n') &&
            (last === '' || result?.exit_code === 0)
          ) {
            facts.commands.push(call.writes[0]);
          }
        }
      }
      const call = invocation(payload);
      if (call) {
        const targets =
          call.patch === null
            ? commandTargets(call.command)
            : patchTargets(call.patch);
        if (targets.length > 0) {
          calls.set(payload.call_id, {
            at,
            turn,
            targets,
            command: call.command === null ? null : commandId(call.command),
            nested: payload.name === 'exec'
          });
        }
        if (
          targets.length > 0 ||
          call.patch !== null ||
          (call.command &&
            /(?:write_text|write_bytes|apply_patch|\bsed\s+-i|\bopen\(.+['"]w)/u.test(
              call.command
            ))
        ) {
          facts.activity.push({ at, turn, kind: 'unknown' });
        }
        return;
      }
      if (
        payload.type === 'custom_tool_call' &&
        payload.name === 'exec' &&
        typeof payload.input === 'string' &&
        /(?:tools\.apply_patch|\.write_(?:text|bytes)\(|\bsed\s+-i)/u.test(
          payload.input
        )
      ) {
        facts.activity.push({ at, turn, kind: 'unknown' });
      }
      if (
        !['function_call_output', 'custom_tool_call_output'].includes(
          payload.type
        )
      ) {
        return;
      }
      const pending = calls.get(payload.call_id);
      calls.delete(payload.call_id);
      if (!pending || pending.turn !== turn) {
        return;
      }
      const blocks = outputBlocks(payload.output);
      const header = blocks[0] ?? '';
      const output = blocks.at(-1) ?? '';
      const result = parse(output);
      const command = pending.command;
      if (
        conflicts.some(
          (item) =>
            item.turn === turn &&
            item.at >= pending.at &&
            item.at <= at &&
            item.command === command
        )
      ) {
        return;
      }
      const success =
        command === null
          ? pending.nested
            ? header.startsWith('Script completed\n') &&
              result &&
              typeof result === 'object' &&
              Object.keys(result).length === 0
            : /(?:^|\n)Success\. Updated/u.test(output)
          : pending.nested
            ? header.startsWith('Script completed\n') &&
              result &&
              typeof result === 'object' &&
              'exit_code' in result &&
              result.exit_code === 0
            : /(?:^|\n)Process exited with code 0(?:\r?\n|$)/u.test(output);
      if (!success) {
        facts.activity.push({ at, turn, kind: 'unknown' });
        return;
      }
      const matches = completed.flatMap((item) =>
        !item.consumed &&
        item.turn === turn &&
        item.at >= pending.at &&
        item.at <= at &&
        (item.call_id === undefined ||
          pending.nested ||
          item.call_id === payload.call_id) &&
        item.command === command
          ? [
              {
                item,
                targets: item.targets.filter((target) =>
                  pending.targets.some(
                    (raw) =>
                      sourcePath(path.resolve(item.directory, raw), cwd) ===
                      target
                  )
                )
              }
            ]
          : []
      );
      if (matches.length === 1 && matches[0].targets.length > 0) {
        matches[0].item.consumed = true;
        facts.writes.push({
          started: pending.at,
          finished: at,
          turn,
          proof: matches[0].item.kind,
          targets: matches[0].targets.map(commandId)
        });
      } else {
        facts.activity.push({ at, turn, kind: 'unknown' });
      }
    },
    facts
  };
}

/**
 * @param {ImplementationFacts} facts
 * @param {number} start
 * @param {number} end
 * @param {boolean} delegated
 * @param {Set<string|null>|null} [owned]
 */
export function implementationIn(facts, start, end, delegated, owned = null) {
  /** @type {Implementer[]} */
  const found = [];
  let ambiguous = false;
  for (const write of facts.writes) {
    if (
      write.started < start ||
      write.finished >= end ||
      (owned && !owned.has(write.turn))
    ) {
      continue;
    }
    if (write.proof === 'command' && !write.matched) {
      /** @type {GitStatus|null} */
      let before = null;
      for (const status of facts.status) {
        if (
          status.at >= start &&
          status.at < write.started &&
          (!before || status.at > before.at)
        ) {
          before = status;
        }
      }
      const after = [...facts.status, ...facts.changes].find(
        ({ at }) => at > write.finished && at < end
      );
      if (
        !before ||
        !after ||
        !write.targets.some(
          (target) =>
            !before.paths.includes(target) &&
            after.paths.includes(target) &&
            !facts.writes.some(
              (other) =>
                other.turn !== write.turn &&
                other.started > before.at &&
                other.finished < after.at &&
                other.targets.includes(target)
            )
        )
      ) {
        ambiguous = true;
        continue;
      }
    }
    const turns = facts.turns.filter(({ id }) => id === write.turn);
    const unique = new Map(
      turns.map(({ model, effort }) => [
        JSON.stringify([model, effort]),
        { model, effort }
      ])
    );
    const turn =
      unique.size === 1 && turns.some(({ at }) => at <= write.started)
        ? [...unique.values()][0]
        : null;
    if (!turn?.model) {
      ambiguous = true;
      continue;
    }
    found.push({
      model: turn.model,
      effort: turn.effort,
      delegated: delegated || write.delegated === true,
      turn: write.turn,
      at: write.finished,
      proof: write.proof
    });
  }
  return { found, ambiguous };
}
