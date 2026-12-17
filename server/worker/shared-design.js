/** The versioned shared_spec wire values are owned by workflow-state.yaml. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const SHARED_SPEC_VERSION = 1;
/** @typedef {{version:unknown,revision:unknown}} SharedRequest */
/** @param {SharedRequest|undefined} request
 * @param {import('./admission.js').AdmissionResult[]} results */
export function matchesSharedRequest(request, results) {
  const first = results[0]?.shared;
  if (!first) {
    return (
      !results.some((entry) => entry.shared) &&
      request?.version === undefined &&
      request?.revision === undefined
    );
  }
  if (
    request &&
    (request.version !== SHARED_SPEC_VERSION ||
      request.revision !== first.revision)
  ) {
    return false;
  }
  let previous = 0;
  for (const entry of results) {
    const shared = entry.shared;
    if (
      !shared ||
      shared.group !== first.group ||
      shared.revision !== first.revision ||
      shared.index <= previous
    ) {
      return false;
    }
    previous = shared.index;
  }
  return true;
}
export const SHA = /^[a-f0-9]{40}$/;
export const ISSUE_ID = /^([A-Za-z][A-Za-z0-9_-]*)-[a-z0-9]+$/;
const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const TOKEN = /^[0-9a-f]{32}$/u;
const TASK_FIELDS = new Set([
  'name',
  'workspace',
  'prefix',
  'repo',
  'base',
  'scope',
  'needs',
  'done',
  'verify',
  'adr',
  'split',
  'common',
  'foreign',
  'title',
  'assignee',
  'planned_execution'
]);

/** @param {string} bead_id */
export function sharedReviewPrompt(bead_id) {
  return [
    `Bead ${bead_id}의 중단된 단계에 앞서 workflow references/shared-spec.md § Stale review를 수행하라.`,
    '등록된 원본과 최신 발행 스펙·계획·선행 결과를 다시 읽고 일반 스펙과 같은 자체 리뷰 및 원본 소유자의 기록 절차를 따른다.',
    '유효한 ADR 또는 승인된 설계와 실제로 충돌할 때만 방향을 묻는다. 이미 완료된 작업과 유효한 검사 결과를 보존하고 최신 판본의 재검토 결과를 확인한 뒤 진행하라.'
  ].join('\n');
}

/** @param {any} queue
 * @param {any} attempt */
export function sharedAcceptanceBound(queue, attempt) {
  return (
    attempt?.shared_acceptance === true &&
    !!attempt.shared_review_key &&
    !!attempt.head_sha &&
    SHA.test(attempt.head_sha) &&
    queue.pr_wait.some(
      (/** @type {any} */ row) =>
        row.bead_id === attempt.bead_id &&
        row.cleanup_cursor === 'parent_close' &&
        row.merge_sha === attempt.head_sha
    )
  );
}

/** @param {any} metadata */
export function sharedMarked(metadata) {
  return (
    !!metadata &&
    [
      'shared_spec',
      'shared_source',
      'shared_registration',
      'shared_result'
    ].some((key) => Object.hasOwn(metadata, key))
  );
}

/** @param {unknown} value */
export function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** @param {unknown} condition
 * @param {string} [reason] */
export function requireShared(condition, reason = 'shared_spec_invalid') {
  if (!condition) {
    throw new Error(reason);
  }
}

/** @param {any} value
 * @param {string[]} keys */
export function exact(value, keys) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    isDeepStrictEqual(Object.keys(value).sort(), keys.sort())
  );
}

/** @param {any} value */
export function relativePath(value) {
  return (
    nonempty(value) &&
    !/^[:~]|[\p{Cc}*?[\\]/u.test(value) &&
    value
      .replace(/\/$/, '')
      .split('/')
      .every((/** @type {string} */ part) => !['', '.', '..'].includes(part))
  );
}

/** @param {any} filename */
export function documentPath(filename) {
  return (
    relativePath(filename) && /^docs\/(?:[^/]+\/)*[^/]+\.md$/u.test(filename)
  );
}

/** @param {any} issue */
export function reference(issue) {
  const raw = issue.metadata?.shared_spec;
  requireShared(raw && typeof raw === 'object' && !Array.isArray(raw));
  const { marker, ...ref } = raw;
  if (Object.hasOwn(raw, 'marker')) {
    requireShared(
      issue.id !== ref.origin && nonempty(marker) && TOKEN.test(marker)
    );
  }
  requireShared(
    issue.metadata?.route === 'spec_backed' &&
      !issue.parent &&
      !issue.metadata.parent &&
      exact(ref, ['version', 'owner', 'origin', 'task']) &&
      ref.version === SHARED_SPEC_VERSION &&
      relativePath(ref.owner) &&
      nonempty(ref.origin) &&
      ISSUE_ID.test(ref.origin) &&
      nonempty(ref.task) &&
      NAME.test(ref.task)
  );
  return ref;
}

/** @param {any} ledger
 * @param {string} name
 * @param {string} id
 * @param {string} stable */
export function validReservation(ledger, name, id, stable) {
  const item = ledger.reservations?.[name];
  if (item?.bound !== true || item.id !== id || item.stable !== stable) {
    return false;
  }
  const fields = ['id', 'stable', 'mode', 'bound'];
  if (item.mode !== 'native') {
    return (
      exact(item, fields) &&
      (item.mode === 'adopt' || (item.mode === 'create' && id === stable))
    );
  }
  const { marker, sent } = item;
  if (
    !exact(item, [...fields, 'marker', 'identity', 'prepared', 'sent']) ||
    !nonempty(marker) ||
    !TOKEN.test(marker) ||
    item.prepared !== null ||
    !Array.isArray(sent) ||
    sent.length < 1 ||
    sent.length > 2 ||
    ledger.attempts?.['issue:' + stable] !== sent.length
  ) {
    return false;
  }
  for (const [key, other] of Object.entries(ledger.reservations)) {
    if (
      key !== name &&
      (!other ||
        other.stable === stable ||
        other.id === id ||
        other.marker === marker)
    ) {
      return false;
    }
  }
  /** @type {Set<string>} */
  const tokens = new Set();
  for (const entry of sent) {
    if (
      !exact(entry, ['token', 'host', 'pid', 'started']) ||
      !Number.isInteger(entry.pid) ||
      entry.pid <= 0 ||
      entry.pid >= 2 ** 31 ||
      !nonempty(entry.host) ||
      !nonempty(entry.started) ||
      !nonempty(entry.token) ||
      !TOKEN.test(entry.token) ||
      tokens.has(entry.token)
    ) {
      return false;
    }
    tokens.add(entry.token);
  }
  return true;
}

/** @param {string} content */
export function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Match Python json.dumps(sort_keys=True, ensure_ascii=False), including separator spaces.
 *
 * @param {any} value
 * @returns {string}
 */
function canonical(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(', ') + ']';
  }
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ': ' + canonical(value[key]))
        .join(', ') +
      '}'
    );
  }
  return JSON.stringify(value);
}

/** @param {any} value */
export function digest(value) {
  return sha256(canonical(value));
}

/** @param {string} content
 * @param {string} kind */
function block(content, kind) {
  const parts = content.split('<!-- shared-' + kind + '-v');
  requireShared(parts.length === 2 && parts[1].startsWith('1\n'));
  const end = parts[1].indexOf('\n-->');
  requireShared(end > 2);
  const body = parts[1].slice(2, end);
  // JSON.parse discards duplicate keys. Count syntactic keys before relying on the result.
  const keys = body.match(/"(?:[^"\\]|\\.)*"\s*:/gu)?.length || 0;
  let count = 0;
  const record = JSON.parse(body, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      count += Object.keys(value).length;
    }
    return value;
  });
  requireShared(count === keys);
  return { record, text: parts[0] + parts[1].slice(end + 4) };
}

/** @param {string} content */
export function planBinding(content) {
  const { record, text } = block(content, 'plan');
  requireShared(
    exact(record, ['spec']) &&
      SHA.test(record.spec) &&
      nonempty(text) &&
      !/^(?:착지:|실행:|## Phase [0-9])/mu.test(text),
    'shared_spec_plan'
  );
  return { sha: record.spec, procedure: text };
}

/** Match the registrar's ADR ordinals and the text it binds to each task.
 *
 * @param {string} content */
function candidateItems(content) {
  /** @type {string[]} */
  const items = [];
  let sections = 0;
  let active = false;
  let fenced = false;
  let bullet = false;
  for (const line of content.split(/\r\n?|\n/u)) {
    if (line.trimStart().startsWith('```')) {
      fenced = !fenced;
    }
    const heading = !fenced && /^(#{1,2})\s+(.*)$/u.exec(line);
    if (heading) {
      active =
        heading[1] === '##' && heading[2].trimEnd().endsWith('결정 (ADR 후보)');
      if (active) {
        sections++;
      }
      bullet = false;
    } else if (active) {
      const start = /^-\s+(.*)$/u.exec(line);
      if (start) {
        items.push(start[1]);
        bullet = true;
      } else if (bullet && (!line || /^\s/u.test(line))) {
        items[items.length - 1] += '\n' + line.trim();
      } else {
        bullet = false;
      }
    }
  }
  requireShared(sections === 1);
  return items.filter((item) => !item.trimStart().startsWith('전제:'));
}

/** @param {string} content */
export function parseDesign(content) {
  const { record, text } = block(content, 'spec');
  requireShared(
    exact(record, ['tasks', 'original', 'plan']) &&
      Array.isArray(record.tasks) &&
      record.tasks.length > 0
  );
  const { original, plan } = record;
  requireShared(
    plan === null ||
      (exact(plan, ['path', 'reason']) &&
        documentPath(plan.path) &&
        nonempty(plan.reason)),
    'shared_spec_plan'
  );
  /** @type {Map<string,any>} */
  const tasks = new Map();
  /** @type {Set<number>} */
  const assigned = new Set();
  for (const task of record.tasks) {
    requireShared(
      task &&
        Object.keys(task).every((k) => TASK_FIELDS.has(k)) &&
        ['name', 'workspace', 'prefix', 'repo', 'base', 'done', 'verify'].every(
          (k) => nonempty(task[k])
        ) &&
        NAME.test(task.name) &&
        NAME.test(task.prefix) &&
        !tasks.has(task.name)
    );
    requireShared(
      (record.tasks.length === 1 || nonempty(task.split)) &&
        ['title', 'assignee', 'split'].every(
          (k) =>
            !Object.hasOwn(task, k) ||
            (nonempty(task[k]) && !task[k].includes('\n'))
        )
    );
    requireShared(
      Array.isArray(task.scope) &&
        task.scope.length > 0 &&
        task.scope.every(relativePath) &&
        Array.isArray(task.needs) &&
        task.needs.every(nonempty) &&
        new Set(task.needs).size === task.needs.length &&
        Array.isArray(task.adr)
    );
    for (const item of task.adr) {
      requireShared(Number.isInteger(item) && item > 0 && !assigned.has(item));
      assigned.add(item);
    }
    requireShared(
      !Object.hasOwn(task, 'foreign') ||
        (exact(task.foreign, ['workspace', 'repo', 'base']) &&
          Object.values(task.foreign).every(nonempty))
    );
    requireShared(
      !Object.hasOwn(task, 'common') ||
        (task.needs.length && nonempty(task.common))
    );
    requireShared(
      !Object.hasOwn(task, 'planned_execution') ||
        (plan && nonempty(task.planned_execution))
    );
    tasks.set(task.name, task);
  }
  requireShared(tasks.has(original));
  const candidates = candidateItems(content);
  let owners = 0;
  for (const [index, item] of candidates.entries()) {
    if (item.trimStart().startsWith('은퇴:') || /→ ADR(?! 아님)/u.test(item)) {
      requireShared(assigned.has(index + 1));
      owners++;
    }
  }
  requireShared(owners === assigned.size);
  return { original, plan, tasks, text, candidates };
}

/** @param {ReturnType<typeof parseDesign>} design
 * @param {string|null} plan */
export function impacts(design, plan) {
  const common = [
    design.text,
    design.original,
    design.plan,
    plan === null ? null : planBinding(plan).procedure
  ];
  /** @type {Map<string,string>} */
  const results = new Map();
  /** @type {Set<string>} */
  const visiting = new Set();
  /** @param {string} name
   * @returns {string} */
  function visit(name) {
    const known = results.get(name);
    if (known) {
      return known;
    }
    requireShared(!visiting.has(name) && design.tasks.has(name));
    visiting.add(name);
    const task = design.tasks.get(name);
    const impact = digest([common, task, task.needs.map(visit)]);
    visiting.delete(name);
    results.set(name, impact);
    return impact;
  }
  for (const name of design.tasks.keys()) {
    visit(name);
  }
  return results;
}

/** @param {any} md
 * @param {any} decision */
export function automaticReviews(md, decision) {
  const stages = md.plan_path
    ? ['spec_review', 'plan_review']
    : ['spec_review'];
  const origins = decision?.review_origin ?? {};
  if (
    !origins ||
    typeof origins !== 'object' ||
    Array.isArray(origins) ||
    !Object.keys(origins).every(
      (k) => stages.includes(k) && md[k]?.startsWith('self@')
    )
  ) {
    return false;
  }
  return stages.every((key) => {
    const pattern =
      key === 'spec_review'
        ? /^([A-Za-z0-9_.:+-]+)@([0-9a-f]{40})$/
        : /^([A-Za-z0-9_.:+-]+)@([0-9a-f]{12})$/;
    const current = pattern.exec(md[key]);
    if (!current || current[1] === 'skipped') {
      return false;
    }
    if (current[1] !== 'self') {
      return true;
    }
    const first = pattern.exec(origins[key]);
    const stats = /^r(\d+):b\d+\/m\d+:APPROVE@([a-f0-9]+)$/.exec(
      md[key + '_stats']
    );
    return (
      !!first &&
      !['self', 'skipped'].includes(first[1]) &&
      first[2] !== current[2] &&
      !!stats &&
      Number(stats[1]) >= 2 &&
      stats[2] === current[2]
    );
  });
}

/** @param {any} md */
export function authoringDecision(md) {
  try {
    const value = JSON.parse(md.authoring_decision_v1);
    return value?.version === 'authoring-v1' ? value : null;
  } catch {
    return null;
  }
}
