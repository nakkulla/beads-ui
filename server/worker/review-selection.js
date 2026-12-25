/** @import {ReviewSelection} from '../../types/review-selection.js' */
import { isDeepStrictEqual } from 'node:util';
import { parseImplReviewFirst, parseReviewStats } from '../workflow-enrich.js';
import {
  loadExecutionDefaults,
  reviewAutoSupport
} from './execution-defaults.js';

const SELECTION_FIELDS = [
  'version',
  'gate',
  'anchor',
  'round',
  'runtime',
  'model_token',
  'model_id',
  'effort',
  'sources',
  'model_source',
  'effort_source',
  'excluded_runtimes',
  'exhausted_runtimes',
  'quota',
  'risk'
];
const GATES = /** @type {const} */ (['spec', 'plan', 'implementation']);
// The dotfiles contract check looks for each consumed key spelled out in full.
const SELECTION_KEYS = {
  spec: 'spec_review_selection',
  plan: 'plan_review_selection',
  implementation: 'impl_review_selection'
};
const COMMIT = /^[a-f0-9]{40}$/u;
const DRAFT = /^[a-f0-9]{12}$/u;
const RUNTIMES = ['agy', 'claude', 'codex'];
const RISKS = ['complex', 'protected', 'protection_unknown'];
const SOURCES = [
  'current_user',
  'bead_metadata',
  'workspace_kv',
  'session_start_input',
  'harness_default',
  'execution_recommendation',
  'self_improvement_protected'
];

/** @param {unknown} value
 * @returns {value is Record<string,any>} */
function object(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} names */
function runtimes(names) {
  return (
    Array.isArray(names) &&
    isDeepStrictEqual(
      names,
      RUNTIMES.filter((name) => names.includes(name))
    )
  );
}

/** @param {Record<string,any>} values */
function union(values) {
  return [...new Set(Object.values(values).flat())].sort();
}

/** Validate one gate independently. A bad plan never suppresses implementation.
 *
 * @param {string} gate
 * @param {any} revisions */
function validHistory(gate, revisions) {
  if (!Array.isArray(revisions) || !revisions.length) {
    return false;
  }
  /** @type {string|null} */
  let previous = null;
  /** @type {Set<string>} */
  const seen = new Set();
  for (const row of revisions) {
    if (
      !object(row) ||
      row.gate !== gate ||
      typeof row.base !== 'string' ||
      !COMMIT.test(row.base) ||
      row.base !== revisions[0].base ||
      typeof row.anchor !== 'string' ||
      seen.has(row.anchor) ||
      row.previous !== previous ||
      !(
        (gate !== 'plan' && COMMIT.test(row.anchor)) ||
        (gate !== 'implementation' && DRAFT.test(row.anchor))
      ) ||
      !object(row.units) ||
      !Object.keys(row.units).length ||
      !Object.entries(row.units).every(
        ([key, names]) =>
          /^[\p{L}\p{N}_.-]+$/u.test(key) && runtimes(names) && names.length
      ) ||
      !isDeepStrictEqual(row.runtimes, union(row.units))
    ) {
      return false;
    }
    if (Object.hasOwn(row, 'publication')) {
      if (
        gate !== 'plan' ||
        typeof row.publication !== 'string' ||
        !COMMIT.test(row.publication) ||
        seen.has(row.publication)
      ) {
        return false;
      }
      seen.add(row.publication);
    }
    if (gate === 'implementation') {
      if (
        !object(row.execution) ||
        Object.keys(row.execution).length !== Object.keys(row.units).length
      ) {
        return false;
      }
      for (const [unit, roles] of Object.entries(row.execution)) {
        if (
          !object(roles) ||
          !Object.entries(roles).every(
            ([role, names]) =>
              ['main', 'delegated'].includes(role) &&
              runtimes(names) &&
              names.length
          ) ||
          !isDeepStrictEqual(union(roles), row.units[unit])
        ) {
          return false;
        }
      }
    }
    seen.add(row.anchor);
    previous = row.anchor;
  }
  return true;
}

/** @param {any} selection
 * @param {any[]} revisions
 * @param {any} defaults */
function validChoice(selection, revisions, defaults) {
  const {
    gate,
    runtime,
    model_token,
    model_id,
    effort,
    sources,
    model_source,
    effort_source,
    excluded_runtimes,
    exhausted_runtimes,
    quota,
    risk
  } = selection;
  const model_auto = model_source === 'auto';
  const effort_auto = effort_source === 'auto';
  if (
    !object(sources) ||
    Object.keys(sources).length !== 3 ||
    !['model', 'effort', 'speed'].every((axis) => {
      const source = sources[axis];
      return (
        typeof source === 'string' &&
        (SOURCES.includes(source) ||
          (gate !== 'implementation' &&
            RUNTIMES.some(
              (name) =>
                source ===
                'workspace_kv:' + name + '_' + gate + '_review_' + axis
            )))
      );
    }) ||
    (!model_auto && !effort_auto) ||
    (!model_auto && model_source !== sources.model) ||
    (!effort_auto && effort_source !== sources.effort)
  ) {
    return false;
  }
  const { review, implementation } = defaults;
  if (
    !RUNTIMES.includes(runtime) ||
    !Object.hasOwn(review.reviewers, model_token) ||
    typeof model_token !== 'string' ||
    typeof model_id !== 'string' ||
    !['low', 'medium', 'high', 'xhigh'].includes(effort) ||
    !implementation.effort_catalog[runtime].includes(effort)
  ) {
    return false;
  }
  const family = review.reviewers[model_token].model;
  const models = implementation.model_catalog[runtime];
  if (!(models.families || models).includes(family)) {
    return false;
  }
  if (
    runtime === 'codex'
      ? !/^gpt-[0-9]+(?:\.[0-9]+)*-(?:astra|sol)$/u.test(model_id) ||
        !model_id.endsWith('-' + family)
      : model_id !==
        (runtime === 'claude' ? family : 'gemini-4-' + family + '-' + effort)
  ) {
    return false;
  }
  if (
    !runtimes(excluded_runtimes) ||
    !runtimes(exhausted_runtimes) ||
    [...excluded_runtimes, ...exhausted_runtimes].includes(runtime) ||
    excluded_runtimes.some((/** @type {string} */ name) =>
      exhausted_runtimes.includes(name)
    )
  ) {
    return false;
  }
  if (model_auto) {
    const authors = [
      ...new Set(revisions.flatMap((row) => row.runtimes))
    ].sort();
    if (
      !isDeepStrictEqual(authors, excluded_runtimes) ||
      !review.auto.order.includes(model_token) ||
      !['available', 'unknown'].includes(quota)
    ) {
      return false;
    }
  } else if (
    excluded_runtimes.length ||
    exhausted_runtimes.length ||
    quota !== 'not_checked'
  ) {
    return false;
  }
  if (
    !Array.isArray(risk) ||
    !isDeepStrictEqual(
      risk,
      RISKS.filter((code) => risk.includes(code))
    ) ||
    (risk.includes('protected') && risk.includes('protection_unknown'))
  ) {
    return false;
  }
  return effort_auto
    ? effort === review.auto.effort[risk.length ? 'risk' : 'normal']
    : !risk.length;
}

/** @param {string} body */
function findingCounts(body) {
  if (body === '- 지적 없음') {
    return { blocking: 0, minor: 0 };
  }
  let blocking = 0;
  const lines = body.split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const finding =
      /^([1-9]\d*)\. (?:severity\()?(blocking|minor)\)? \| /u.exec(line);
    if (
      !finding ||
      Number(finding[1]) !== index + 1 ||
      line.split(' | ').length < 4
    ) {
      return null;
    }
    if (finding[2] === 'blocking') {
      blocking++;
    }
  }
  return { blocking, minor: lines.length - blocking };
}

/** @param {any} issue
 * @param {ReviewSelection['gate']} gate
 * @param {any} defaults
 * @param {{impl_head?:string|null,spec_stale?:boolean}} targets
 * @param {boolean} [resume]
 * @returns {ReviewSelection|null} */
function selectionFor(issue, gate, defaults, targets, resume = false) {
  const md = issue.metadata;
  const step = gate === 'implementation' ? 'impl' : gate;
  const key = step + '_review';
  const choice = md[SELECTION_KEYS[gate]];
  const history = md.review_authorship[gate];
  if (
    !object(choice) ||
    Object.keys(choice).length !== SELECTION_FIELDS.length ||
    !SELECTION_FIELDS.every((key) => Object.hasOwn(choice, key)) ||
    choice.version !== 1 ||
    choice.gate !== gate ||
    !Number.isSafeInteger(choice.round) ||
    choice.round < 1 ||
    !validHistory(gate, history)
  ) {
    return null;
  }
  // A repair can advance authorship before the verdict is recorded. Only
  // resume may inspect the earlier request after validating the full chain.
  const revisions = resume
    ? history.slice(
        0,
        history.findIndex(
          (/** @type {any} */ row) => row.anchor === choice.anchor
        ) + 1
      )
    : history;
  if (
    !revisions.length ||
    choice.anchor !== revisions.at(-1).anchor ||
    !(gate === 'plan' ? DRAFT : COMMIT).test(choice.anchor) ||
    (gate === 'spec' && targets.spec_stale) ||
    (gate === 'implementation' &&
      targets.impl_head &&
      targets.impl_head !== choice.anchor) ||
    !validChoice(choice, revisions, defaults)
  ) {
    return null;
  }
  // A published plan commit has no meaningful prefix in common with its draft.
  /** @param {string} anchor */
  const draftOf = (anchor) =>
    gate === 'plan' && COMMIT.test(anchor)
      ? revisions.find((/** @type {any} */ row) => row.publication === anchor)
          ?.anchor
      : anchor;
  const raw = md[key + '_stats'];
  const stats = parseReviewStats(step, raw);
  const target = stats && draftOf(stats.anchor);
  if (
    raw !== undefined &&
    (!stats ||
      !Number.isSafeInteger(stats.round) ||
      stats.round < 1 ||
      !revisions.some((/** @type {any} */ row) => row.anchor === target))
  ) {
    return null;
  }
  const same =
    stats !== null && target === choice.anchor && choice.round === stats.round;
  const next = stats?.verdict === 'REVISE' ? stats.round + 1 : 1;
  if (
    !same &&
    (choice.round !== next ||
      (target === choice.anchor && stats && stats.round > choice.round))
  ) {
    return null;
  }
  const verdict = same ? stats.verdict : null;
  const comments = Array.isArray(issue.comments) ? issue.comments : [];
  const order = /** @type {string[]} */ (
    revisions.map((/** @type {any} */ row) => row.anchor)
  );
  /** @type {Map<string,{anchor:string,round:number,verdict:string,blocking:number,minor:number}>} */
  const rounds = new Map();
  if (stats) {
    rounds.set(target + ':' + stats.round, { ...stats, anchor: target });
  }
  for (const comment of comments) {
    const text = typeof comment === 'string' ? comment : comment?.text;
    if (
      typeof text !== 'string' ||
      !text.startsWith('## 🔎 리뷰 결과 · ' + step + ' · r')
    ) {
      continue;
    }
    const match =
      /^## 🔎 리뷰 결과 · (spec|plan|impl) · r([1-9]\d*)\r?\nVERDICT: (APPROVE|REVISE)\r?\nanchor: ([0-9a-f]+)\r?\n\r?\n([\s\S]+)$/u.exec(
        text
      );
    if (!match) {
      return null;
    }
    const counts = findingCounts(match[5].trim());
    const anchor = draftOf(match[4]);
    const number = Number(match[2]);
    if (
      !counts ||
      !order.includes(anchor) ||
      !Number.isSafeInteger(number) ||
      (!stats && anchor !== choice.anchor) ||
      (anchor === choice.anchor && number > choice.round)
    ) {
      return null;
    }
    const identity = anchor + ':' + number;
    const row = { anchor, round: number, verdict: match[3], ...counts };
    const existing = rounds.get(identity);
    if (existing && !isDeepStrictEqual(existing, row)) {
      return null;
    }
    rounds.set(identity, row);
  }
  // Comments may arrive in either order, and a revision can span several rounds.
  const sequence = [...rounds.values()].sort(
    (a, b) =>
      order.indexOf(a.anchor) - order.indexOf(b.anchor) || a.round - b.round
  );
  let expected = 1;
  for (const row of sequence) {
    if (row.round !== expected) {
      return null;
    }
    expected = row.verdict === 'REVISE' ? row.round + 1 : 1;
  }
  const last = sequence.at(-1);
  if (
    last &&
    !(last.anchor === choice.anchor && last.round === choice.round) &&
    (last.anchor !== target ||
      last.round !== stats?.round ||
      expected !== choice.round)
  ) {
    return null;
  }
  let reviewer = null;
  const receipt =
    typeof md[key] === 'string'
      ? /^([a-z]+)@([0-9a-f]+)$/u.exec(md[key])
      : null;
  if (
    md[key] !== undefined &&
    (!receipt ||
      !revisions.some(
        (/** @type {any} */ row) => row.anchor === draftOf(receipt[2])
      ))
  ) {
    return null;
  }
  if (
    gate === 'spec' &&
    issue.spec_id &&
    receipt &&
    receipt[2] !== choice.anchor &&
    !(target === receipt[2] && stats?.verdict === 'APPROVE')
  ) {
    return null;
  }
  if (receipt && draftOf(receipt[2]) === choice.anchor) {
    if (
      verdict !== 'APPROVE' ||
      !Object.hasOwn(defaults.review.reviewers, receipt[1])
    ) {
      return null;
    }
    reviewer = receipt[1];
  } else if (md[key] && verdict === 'APPROVE') {
    return null;
  }
  if (step === 'impl' && choice.round === 1) {
    const first = parseImplReviewFirst(md.impl_review_first);
    if (first && first.anchor === choice.anchor) {
      if (
        !verdict ||
        first.verdict !== verdict ||
        first.blocking !== stats?.blocking ||
        first.minor !== stats?.minor ||
        (reviewer && reviewer !== first.reviewer) ||
        !Object.hasOwn(defaults.review.reviewers, first.reviewer)
      ) {
        return null;
      }
      reviewer = first.reviewer;
    }
  }
  // The complete set of contract fields was checked before spreading.
  return /** @type {ReviewSelection} */ ({ ...choice, verdict, reviewer });
}

/** @param {any} issue
 * @param {{impl_head?:string|null,spec_stale?:boolean}} targets
 * @param {boolean} resume
 * @returns {ReviewSelection[]} */
function readSelections(issue, targets, resume) {
  if (
    issue?.metadata?.review_authorship?.version !== 1 ||
    !reviewAutoSupport().selection
  ) {
    return [];
  }
  return GATES.flatMap((gate) => {
    if (resume && gate !== 'implementation') {
      return [];
    }
    try {
      const entry = selectionFor(
        issue,
        gate,
        loadExecutionDefaults().session,
        targets,
        resume
      );
      return entry ? [entry] : [];
    } catch {
      return [];
    }
  });
}

/** @param {any} issue */
export function implementationReviewForResume(issue) {
  return readSelections(issue, {}, true)[0] ?? null;
}

/** @param {any} issue
 * @param {{impl_head?:string|null,spec_stale?:boolean}} [targets]
 * @returns {ReviewSelection[]} */
export function reviewSelections(issue, targets = {}) {
  return readSelections(issue, targets, false);
}
