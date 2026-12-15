/**
 * @typedef {Object} Activity
 * @property {number|null} [at]
 * @property {string} [kind]
 * @property {string} [text]
 * @property {string} [tool]
 * @property {string} [command]
 * @property {string} [path]
 * @property {string} [result]
 * @property {boolean} [delegated]
 * @property {'claude'} [delegated_runtime]
 * @property {boolean} [is_error]
 * @property {string} [state]
 * @property {number} [exit_code]
 */

/** @type {Record<string, string>} */
const COMMAND_LABELS = {
  rg: '검색',
  grep: '검색',
  cat: '파일 읽기',
  head: '파일 읽기',
  tail: '파일 읽기',
  nl: '파일 읽기',
  ls: '목록 확인',
  find: '목록 확인',
  vitest: '테스트',
  tsc: '타입 검사',
  lint: '린트',
  python3: '스크립트 실행',
  node: '스크립트 실행',
  curl: '네트워크 요청'
};

/** @type {Record<string, string>} */
const GIT_LABELS = {
  log: '커밋 기록 확인',
  show: '커밋 확인',
  diff: '변경 비교',
  status: '상태 확인',
  commit: '커밋',
  push: '푸시',
  fetch: '원격 변경 확인',
  add: '변경 준비',
  merge: '병합',
  rebase: '커밋 재배치'
};

/** @type {Record<string, string>} */
const PARSED_LABELS = {
  read: '파일 읽기',
  list_files: '목록 확인',
  search: '검색',
  unknown: '명령 실행'
};

/**
 * Decode shell words for display only, without evaluating any shell syntax.
 *
 * @param {string} command
 * @returns {string[]}
 */
function shellWords(command) {
  /** @type {string[]} */
  const words = [];
  let word = '';
  let quote = '';
  let started = false;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (char === '\\' && quote !== "'") {
      const next = command[i + 1];
      if (next === undefined) {
        return [];
      }
      if (!quote || /["\\$`\n]/.test(next)) {
        word += next;
        i += 1;
      } else {
        word += char;
      }
      started = true;
    } else if (char === quote) {
      quote = '';
    } else if (!quote && (char === "'" || char === '"')) {
      quote = char;
      started = true;
    } else if (!quote && /\s/.test(char)) {
      if (started) {
        words.push(word);
        word = '';
        started = false;
      }
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) {
    return [];
  }
  if (started) {
    words.push(word);
  }
  return words;
}

/**
 * @param {string} command
 * @returns {string}
 */
function unwrapShell(command) {
  const words = shellWords(command);
  const executable = (words[0] || '').split('/').pop() || '';
  if (
    words.length === 3 &&
    /^(?:zsh|bash|sh)$/.test(executable) &&
    /^-[a-z]*c[a-z]*$/.test(words[1])
  ) {
    return words[2];
  }
  return command;
}

/** @type {Record<string,string>} */
const TOOLS = {
  Read: '파일 읽기',
  view_file: '파일 읽기',
  read_file: '파일 읽기',
  Grep: '검색',
  grep_search: '검색',
  Glob: '목록 확인',
  list_dir: '목록 확인',
  find_by_name: '목록 확인',
  Edit: '파일 변경',
  Write: '파일 변경',
  MultiEdit: '파일 변경',
  apply_patch: '파일 변경',
  file_change: '파일 변경',
  write_to_file: '파일 변경',
  write_file: '파일 변경',
  edit_file: '파일 변경',
  replace_file_content: '파일 변경',
  multi_replace_file_content: '파일 변경',
  WebSearch: '웹 검색',
  web_search: '웹 검색',
  search_web: '웹 검색',
  WebFetch: '웹 조회',
  Agent: '작업 위임',
  Task: '작업 위임',
  spawn_agent: '작업 위임',
  invoke_subagent: '작업 위임',
  wait_agent: '위임 결과 확인',
  wait: '위임 결과 확인',
  send_message: '메시지 전달',
  mcp_tool_call: 'MCP 호출',
  mcp_call: 'MCP 호출',
  plan: '계획',
  update_plan: '계획',
  write_stdin: '실행 결과 확인',
  request_user_input: '질문',
  AskUserQuestion: '질문',
  ask_question: '질문'
};
const LABELS = new Set([
  ...Object.values(TOOLS),
  ...Object.values(COMMAND_LABELS),
  ...Object.values(GIT_LABELS),
  ...Object.values(PARSED_LABELS),
  'Bead 조회',
  'Bead 갱신',
  'git',
  'npm',
  'npx',
  '도구 사용'
]);

/** @param {unknown} value */
function safeTarget(value) {
  if (
    typeof value !== 'string' ||
    value.length > 512 ||
    /secret|credential|token|password|private[_-]?key|^-/i.test(value)
  ) {
    return '';
  }
  const relative = value.replace(/^\.\//, '');
  const name = relative.startsWith('/')
    ? relative.split('/').pop() || ''
    : relative;
  if (
    !/^(?:[\w-][\w.-]{0,39}\/)*[\w-][\w.-]{0,48}\.(?:[cm]?[jt]sx?|py|rs|go|css|html|md|toml|json|ya?ml|sh|sql|vue|java|rb|tsx|c|cpp|h)$/i.test(
      name
    ) &&
    !/^(?:app|src|server|docs|test|tests|scripts|lib)$/.test(name)
  ) {
    return '';
  }
  return name.length > 64 ? name.split('/').pop() || '' : name;
}

/** Decode only a literal command. Never evaluate JS or interpolate a template.
 *
 * @param {string} raw
 */
function shellIntent(raw) {
  const wrapped =
    /(?:^|\b)tools\.exec_command\(\{\s*["']?cmd["']?\s*:\s*("(?:[^"\\]|\\.)*"|'[^'\\]*'|\x60[^\x60\\$]*\x60)\s*[,}]/u.exec(
      raw
    );
  if (wrapped) {
    try {
      raw =
        wrapped[1][0] === '"'
          ? JSON.parse(wrapped[1])
          : wrapped[1].slice(1, -1);
    } catch {
      return { tool: '명령 실행' };
    }
  } else if (/\btools\.apply_patch\(/.test(raw)) {
    return { tool: '파일 변경' };
  }
  const words = shellWords(unwrapShell(raw.trim()));
  const executable = (words[0] || '').split('/').pop() || '';
  const arg = words[1];
  if (executable === 'git') {
    return { tool: Object.hasOwn(GIT_LABELS, arg) ? GIT_LABELS[arg] : 'git' };
  }
  if (executable === 'npm' || executable === 'npx') {
    const task = arg === 'run' ? words[2] : arg;
    return {
      tool:
        task === 'test'
          ? '테스트'
          : Object.hasOwn(COMMAND_LABELS, task)
            ? COMMAND_LABELS[task]
            : executable
    };
  }
  if (executable === 'bd') {
    const writes =
      ['create', 'update', 'close'].includes(arg) ||
      (arg === 'dep' &&
        ['add', 'remove', 'rm', 'delete', 'del'].includes(words[2]));
    return { tool: writes ? 'Bead 갱신' : 'Bead 조회' };
  }
  if (executable === 'sed' && arg === '-n') {
    return { tool: '파일 읽기', path: safeTarget(words[3]) };
  }
  const tool = Object.hasOwn(COMMAND_LABELS, executable)
    ? COMMAND_LABELS[executable]
    : '명령 실행';
  let target = '';
  if (['목록 확인', '파일 읽기', '스크립트 실행'].includes(tool)) {
    target = safeTarget(arg);
  } else if (tool === '검색' && arg && !arg.startsWith('-')) {
    target = safeTarget(words[2]);
  }
  return { tool, path: target };
}

/** Project tool data before it crosses the queue boundary.
 *
 * @param {string} name
 * @param {unknown} [command]
 * @param {unknown} [file]
 */
export function toolIntent(name, command, file) {
  const shell = [
    '',
    'shell',
    'Bash',
    'run_command',
    'exec_command',
    'command_execution',
    'exec'
  ].includes(name);
  const intent = shell
    ? shellIntent(typeof command === 'string' ? command : '')
    : {
        tool: Object.hasOwn(TOOLS, name)
          ? TOOLS[name]
          : LABELS.has(name)
            ? name
            : '도구 사용'
      };
  const target = safeTarget(file) || intent.path;
  return { tool: intent.tool, ...(target ? { path: target } : {}) };
}

/** @param {Activity|null|undefined} activity
 * @returns {{ label: string, detail: string, tone: 'muted'|'warn'|'error', title: string }}
 */
export function activityLabel(activity) {
  const text =
    activity?.kind === 'thinking' || activity?.kind === 'reasoning'
      ? ''
      : activity?.text || '';
  let label = text;
  let detail = '';
  let warning = activity?.is_error === true;
  if (activity?.kind === 'tool' && (activity.tool || activity.command)) {
    const result = activity.result || '';
    const parsed = activity.delegated
      ? /^(read|list_files|search|unknown)(?: ([^ ]+))?/.exec(result)
      : null;
    const name = (activity.tool || '').replace(/ · (완료|실패)$/, '');
    const intent = toolIntent(
      parsed ? PARSED_LABELS[parsed[1]] : name,
      activity.command,
      activity.path || parsed?.[2]
    );
    const exit = /(?:^| · )exit (-?\d+)(?= · |$)/.exec(result);
    const code = activity.exit_code ?? (exit ? Number(exit[1]) : null);
    warning ||=
      (code !== null && code !== 0) ||
      activity.state === 'failed' ||
      activity.tool?.endsWith(' · 실패') === true;
    const state =
      code !== null && code !== 0
        ? '종료 코드 ' + code
        : warning
          ? '실패'
          : activity.state === 'started'
            ? '시작'
            : activity.state === 'completed' ||
                result ||
                activity.tool?.endsWith(' · 완료')
              ? '완료'
              : '';
    label = (activity.delegated ? '↳ 위임 · ' : '') + intent.tool;
    detail = [intent.path, state].filter(Boolean).join(' · ');
  }
  return {
    label,
    detail,
    tone: activity?.kind === 'error' ? 'error' : warning ? 'warn' : 'muted',
    title: [label, detail].filter(Boolean).join(' · ')
  };
}
