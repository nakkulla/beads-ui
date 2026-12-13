import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolloutThreadIdentity } from './codex-children/rollout.js';
import { observedModelId } from './runner/model-observation.js';

/**
 * @typedef {Record<string, any>} Row
 * @typedef {{ model: string, effort: string|null, delegated: boolean, proof: 'patch'|'command' }} Implementer
 * @typedef {{ started: number, finished: number, turn: string, proof: Implementer['proof'], targets: string[] }} Write
 * @typedef {{ at: number, paths: string[] }} GitStatus
 * @typedef {{ at: number, turn: string, action: 'started'|'interacted', thread_id: string }} Link
 * @typedef {{ writes: Write[], status: GitStatus[], links: Link[], turns: Array<{ id: string, at: number, model: string|null, effort: string|null }>, activity: Array<{ at: number, turn: string, kind: 'read'|'unknown' }>, parent: string|null }} ImplementationFacts
 */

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
function commandDirectory(value) {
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
  // A quoted Python heredoc is data to the shell. Only literal Path bindings
  // and unconditional writes in its body establish a destination.
  const python =
    /^python3? - <<['"]([A-Za-z_][\w]*)['"]\r?\n([\s\S]*?)^\1(?:\r?\n|$)/mu.exec(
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
        const literal = /^Path\((['"])([^'"\n]+)\1\)\s*$/u.exec(assignment[2]);
        if (literal) {
          bindings.set(assignment[1], literal[2]);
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

/** @param {string} cwd */
export function createImplementationFacts(cwd) {
  /** @type {ImplementationFacts} */
  const facts = {
    writes: [],
    status: [],
    links: [],
    turns: [],
    activity: [],
    parent: null
  };
  /** @type {Map<string, { turn: string, at: number, targets: string[], command: string|null, nested: boolean }>} */
  const calls = new Map();
  /** @type {Array<{ at: number, turn: string, kind: Implementer['proof'], targets: string[], command: string|null, directory: string, call_id?: string, consumed?: boolean }>} */
  const completed = [];
  /** @type {Array<{ at: number, turn: string, command: string|null }>} */
  const conflicts = [];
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
              kind: read_only ? 'read' : 'unknown'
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
        if (targets.length > 0 || call.patch !== null) {
          facts.activity.push({ at, turn, kind: 'unknown' });
        }
        return;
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
    if (write.proof === 'command') {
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
      const after = facts.status.find(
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
      delegated,
      proof: write.proof
    });
  }
  return { found, ambiguous };
}
