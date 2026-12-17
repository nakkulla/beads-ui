/** Read-only consumer of shared_spec.registration.comparisons in workflow-state.yaml. */
import { isDeepStrictEqual } from 'node:util';
import {
  SHA,
  digest,
  exact,
  nonempty,
  planBinding,
  requireShared,
  sha256
} from './shared-design.js';
import { readGit } from './shared-repository.js';

/** @typedef {{revision:string, spec_sha:string, content:string, plan:string|null, design:ReturnType<typeof import('./shared-design.js').parseDesign>, impacts:Map<string,string>}} Version */

export const APPROVAL_INPUTS = [
  'spec_review',
  'plan_review',
  'plan_approval',
  'authoring_decision_v1'
];

/** @param {Version} version */
function hashes(version) {
  return {
    spec_hash: sha256(version.content),
    plan_hash: version.plan === null ? null : sha256(version.plan)
  };
}

/** @param {Version} approved
 * @param {string} name */
function closure(approved, name) {
  const names = new Set([name]);
  for (const key of names) {
    for (const dep of approved.design.tasks.get(key).needs) {
      names.add(dep);
    }
  }
  return names;
}

/** An unaffected judgment cannot override a changed task, edge, procedure or owned ADR.
 *
 * @param {Version} approved
 * @param {Version} other
 * @param {string} name */
function sameStructure(approved, other, name) {
  const a = approved.design;
  const b = other.design;
  if (
    a.original !== b.original ||
    !isDeepStrictEqual(a.plan, b.plan) ||
    (approved.plan !== null &&
      (other.plan === null ||
        planBinding(approved.plan).procedure !==
          planBinding(other.plan).procedure))
  ) {
    return false;
  }
  for (const key of closure(approved, name)) {
    const task = a.tasks.get(key);
    if (
      !isDeepStrictEqual(task, b.tasks.get(key)) ||
      task.adr.some(
        (/** @type {number} */ i) => a.candidates[i - 1] !== b.candidates[i - 1]
      )
    ) {
      return false;
    }
  }
  return true;
}

/** Git supplies the zero-context boundaries. Verify both the patch and the
 * unchanged spans against the complete blobs, including the final newline.
 *
 * @param {string} root
 * @param {string} path
 * @param {string} old_sha
 * @param {string} old_text
 * @param {string} new_sha
 * @param {string} new_text */
async function hunks(root, path, old_sha, old_text, new_sha, new_text) {
  if (old_text === new_text) {
    return [];
  }
  const patch = await readGit(root, [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--text',
    '--diff-algorithm=myers',
    '--no-indent-heuristic',
    '--unified=0',
    '--inter-hunk-context=0',
    old_sha + ':' + path,
    new_sha + ':' + path
  ]);
  const headers = [
    ...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[^\n]*\n/gmu)
  ];
  const before = old_text.match(/[^\n]*\n|[^\n]+$/gu) || [];
  const after = new_text.match(/[^\n]*\n|[^\n]+$/gu) || [];
  const reason = 'shared_spec_unavailable';
  requireShared(headers.length && patch.endsWith('\n'), reason);
  let left = 0;
  let right = 0;
  const result = headers.map((header, i) => {
    const size = Number(header[2] ?? 1);
    const count = Number(header[4] ?? 1);
    const a = Number(header[1]) - Number(size > 0);
    const b = Number(header[3]) - Number(count > 0);
    requireShared(
      (size || count) &&
        left <= a &&
        a + size <= before.length &&
        right <= b &&
        b + count <= after.length &&
        isDeepStrictEqual(before.slice(left, a), after.slice(right, b)),
      reason
    );
    left = a + size;
    right = b + count;
    const removed = before.slice(a, left);
    const added = after.slice(b, right);
    const lines = patch
      .slice(header.index + header[0].length, headers[i + 1]?.index)
      .split('\n')
      .filter((line) => /^[-+]/u.test(line));
    requireShared(
      isDeepStrictEqual(lines, [
        ...removed.map((line) => '-' + line.replace(/\n$/u, '')),
        ...added.map((line) => '+' + line.replace(/\n$/u, ''))
      ]),
      reason
    );
    return {
      path,
      before: [a, size],
      after: [b, count],
      sha256: digest([removed.join(''), added.join('')])
    };
  });
  requireShared(
    isDeepStrictEqual(before.slice(left), after.slice(right)),
    reason
  );
  return result;
}

/** @param {any} value
 * @param {Set<string>} targets
 * @param {string[]} edges */
function judged(value, targets, edges) {
  return (
    exact(value, [
      'verdict',
      'tasks',
      'common',
      'decisions',
      'task',
      'providers'
    ]) &&
    value.verdict === 'unaffected' &&
    [value.common, value.decisions, value.task].every(nonempty) &&
    Array.isArray(value.tasks) &&
    value.tasks.length > 0 &&
    value.tasks.length === new Set(value.tasks).size &&
    value.tasks.every((/** @type {string} */ name) => targets.has(name)) &&
    exact(value.providers, edges) &&
    Object.values(value.providers).every(nonempty)
  );
}

/** Bound to a single group read. Different tasks can share Git reads, never judgments.
 *
 * @param {{ref:any, md:any, spec_id:string, source:{root:string,tip:string},
 * approved:Version, published:Version, registration:(name:string)=>any,
 * documents:(member:any)=>Promise<Version>, readDocument:(sha:string,path:string)=>Promise<string>}} input */
export function comparisonReader(input) {
  const {
    ref,
    md,
    spec_id,
    source,
    approved,
    published,
    registration,
    documents,
    readDocument
  } = input;
  const { workspace, repo, base } = md.shared_source;
  const ledger = md.shared_registration;
  const plan_path = approved.design.plan?.path ?? null;

  /** @param {string} name */
  function changed(name) {
    // The consumer fingerprint already contains its transitive providers.
    const impact = approved.impacts.get(name);
    return (
      ledger.members[name]?.impact !== impact ||
      impact !== published.impacts.get(name)
    );
  }

  /** @param {string|null} from_revision
   * @param {Version} old
   * @param {Version} next */
  async function compare(from_revision, old, next) {
    const sections = await hunks(
      source.root,
      spec_id,
      old.spec_sha,
      old.content,
      next.spec_sha,
      next.content
    );
    if (plan_path && old.plan !== null && next.plan !== null) {
      sections.push(
        ...(await hunks(
          source.root,
          plan_path,
          old.revision,
          old.plan,
          next.revision,
          next.plan
        ))
      );
    }
    return sections.map((section) => ({ ...section, from_revision }));
  }
  /** @type {Map<string|null, ReturnType<typeof compare>>} */
  const diffs = new Map();
  /** @param {string|null} from_revision
   * @param {Version} old
   * @param {Version} next */
  function changes(from_revision, old, next) {
    const result =
      diffs.get(from_revision) || compare(from_revision, old, next);
    diffs.set(from_revision, result);
    return result;
  }

  /** @param {string} name */
  async function covered(name) {
    if (!Array.isArray(ledger.comparisons)) {
      return false;
    }
    const latest = hashes(published);
    const inputs = APPROVAL_INPUTS.map((key) => md[key] ?? null);
    const approval = {
      revision: approved.revision,
      spec_sha: approved.spec_sha,
      ...hashes(approved),
      approval_hash: digest(inputs)
    };
    const hashes_allowed = new Set([
      approval.approval_hash,
      ...[null, 'standard', 'fast_track'].map((mode) =>
        digest([...inputs.slice(0, 3), mode, inputs[3]])
      )
    ]);
    const records = ledger.comparisons.filter(
      (/** @type {any} */ row) =>
        row?.task === name &&
        hashes_allowed.has(row.approved?.approval_hash) &&
        row.published?.spec_hash === latest.spec_hash &&
        row.published.plan_hash === latest.plan_hash
    );
    if (!records.length || !sameStructure(approved, published, name)) {
      return false;
    }
    /** @type {Record<string,any>} */
    const registered = {};
    /** @type {Map<string,Version>} */
    const versions = new Map();
    /** @type {string[]} */
    const edges = [];
    for (const key of closure(approved, name)) {
      const member = registration(key);
      const prior = await documents(member);
      const { id, impact, revision, spec_sha } = member;
      if (
        prior.impacts.get(key) !== impact ||
        !sameStructure(approved, prior, key)
      ) {
        return false;
      }
      registered[key] = { id, impact, revision, spec_sha, ...hashes(prior) };
      versions.set(revision, prior);
      for (const dep of approved.design.tasks.get(key).needs) {
        edges.push(key + '>' + dep);
      }
    }
    const targets = new Set([
      ...approved.design.tasks.keys(),
      ...published.design.tasks.keys()
    ]);
    /** @type {Awaited<ReturnType<typeof compare>>} */
    const sections = [];
    for (const revision of [...versions.keys()].sort()) {
      const prior = /** @type {Version} */ (versions.get(revision));
      for (const target of prior.design.tasks.keys()) {
        targets.add(target);
      }
      sections.push(...(await changes(revision, prior, approved)));
    }
    sections.push(...(await changes(null, approved, published)));
    for (const row of records.reverse()) {
      const { tip } = row.published;
      if (
        !nonempty(tip) ||
        !SHA.test(tip) ||
        !sections.length ||
        !Array.isArray(row.changes) ||
        row.changes.length !== sections.length ||
        !row.changes.every((/** @type {any} */ entry) =>
          judged(entry?.judgment, targets, edges)
        )
      ) {
        continue;
      }
      const expected = {
        owner: ref.owner,
        origin: ref.origin,
        source: { workspace, repo, base, spec_id, plan_path },
        task: name,
        id: registered[name].id,
        registered,
        approved: { ...approval, approval_hash: row.approved.approval_hash },
        published: { tip, ...latest },
        changes: sections.map((section, i) => ({
          ...section,
          judgment: row.changes[i].judgment
        }))
      };
      if (!isDeepStrictEqual(row, expected)) {
        continue;
      }
      if (tip !== source.tip) {
        try {
          if (
            (await readDocument(tip, spec_id)) !== published.content ||
            (plan_path &&
              (await readDocument(tip, plan_path)) !== published.plan)
          ) {
            continue;
          }
        } catch {
          // A stale or unreachable historical tip cannot vouch for this publication.
          continue;
        }
      }
      return true;
    }
    return false;
  }
  return { changed, covered };
}
