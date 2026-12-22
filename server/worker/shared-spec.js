/** A fresh read per transition. Never persist resolved paths or authority on a queue row. */
import { isDeepStrictEqual } from 'node:util';
import { runBdJsonProjected } from '../bd.js';
import { APPROVAL_INPUTS, comparisonReader } from './shared-comparison.js';
import {
  ISSUE_ID,
  SHA,
  authoringDecision,
  automaticReviews,
  digest,
  impacts,
  nonempty,
  parseDesign,
  planBinding,
  reference,
  requireShared,
  sha256,
  validReservation
} from './shared-design.js';
import {
  contained,
  documentReader,
  repositories
} from './shared-repository.js';

/** @param {string} root
 * @param {string} id */
export async function readSharedIssue(root, id) {
  requireShared(ISSUE_ID.test(id));
  const result = await runBdJsonProjected('show', ['show', id, '--json'], {
    cwd: root,
    expected_id: id
  });
  if (!result.ok || result.data.id !== id) {
    throw new Error('shared_spec_unavailable');
  }
  return result.data;
}

/** @param {string} root
 * @param {any} row */
async function readEdges(root, row) {
  const result = await runBdJsonProjected(
    'dep',
    ['dep', 'list', row.id, '--json'],
    { cwd: root }
  );
  if (!result.ok) {
    throw new Error('shared_spec_unavailable');
  }
  return result.data;
}

/** @param {any[]} edges
 * @param {string} source
 * @param {string} type
 * @param {string} id */
export function hasEdge(edges, source, type, id) {
  return (
    Array.isArray(edges) &&
    edges.some(
      (edge) =>
        (edge.dependency_type || edge.type) === type &&
        (edge.issue_id == null || edge.issue_id === source) &&
        (edge.depends_on_id || edge.id) === id
    )
  );
}

/** @param {unknown} error */
export function sharedFailure(error) {
  return error instanceof Error && /^shared_spec_[a-z_]+$/u.test(error.message)
    ? error.message
    : 'shared_spec_unavailable';
}

/** @param {any} md
 * @param {string} revision */
export function validRenewal(md, revision) {
  const result = md.shared_result;
  return (
    result?.revision === revision &&
    result.verified === true &&
    nonempty(result.verify) &&
    result.review === md.impl_review &&
    /^[A-Za-z0-9_.:+-]+@[a-f0-9]{40}$/u.test(md.impl_review)
  );
}

/** @param {any} row */
export function cancelled(row) {
  return /cancel|취소|duplicate|refuted|no-delta/iu.test(
    row.close_reason || ''
  );
}

/** Check the registered result before proving its landing in the work repository.
 *
 * @param {any} row
 * @param {any} member
 * @param {any} task */
export function completedResult(row, member, task) {
  const proof = row.metadata.shared_result;
  return (
    row.status === 'closed' &&
    !cancelled(row) &&
    proof?.revision === member.revision &&
    (!member.renew || validRenewal(row.metadata, member.revision)) &&
    nonempty(proof.landing) &&
    SHA.test(proof.landing) &&
    nonempty(proof.verify) &&
    nonempty(proof.deploy) &&
    proof.verified === true &&
    proof.deployed === true &&
    (!task.common || proof.common === true)
  );
}

/** @typedef {import('./shared-repository.js').Locations & {read?:typeof readSharedIssue, edges?:typeof readEdges, locations?: Awaited<ReturnType<typeof repositories>>}} SharedInputs */

/** @param {any} issue
 * @param {SharedInputs & {for_snapshot?: boolean}} [options] */
export async function readSharedGroup(issue, options = {}) {
  const ref = reference(issue);
  const locations = options.locations || (await repositories(options));
  const read = options.read || readSharedIssue;
  const owner = await locations.rig(
    ref.owner,
    ref.origin.slice(0, ref.origin.lastIndexOf('-'))
  );
  const original = await read(owner, ref.origin);
  const md = original.metadata;
  const pin = md.shared_source;
  requireShared(
    original.id === ref.origin &&
      pin &&
      typeof pin.sha === 'string' &&
      SHA.test(pin.sha) &&
      nonempty(md.spec_review) &&
      /^([A-Za-z0-9_.:+-]+)@([a-f0-9]{40})$/u.exec(md.spec_review)?.[2] ===
        pin.sha,
    'shared_spec_review'
  );
  const source = await locations.repository(pin);
  const readDocument = documentReader(source, options.for_snapshot);
  const spec_id = original.spec_id;
  const content = await readDocument(pin.sha, spec_id);
  const design = parseDesign(content);
  requireShared(
    isDeepStrictEqual(reference(original), { ...ref, task: design.original }) &&
      design.tasks.has(ref.task) &&
      (await locations.local(design.tasks.get(design.original).workspace)) ===
        owner &&
      ref.origin.startsWith(design.tasks.get(design.original).prefix + '-')
  );
  const ledger = md.shared_registration;
  requireShared(
    ledger?.members &&
      typeof ledger.members === 'object' &&
      !Array.isArray(ledger.members),
    'shared_spec_unregistered'
  );
  const ids = Object.values(ledger.members).map(
    (member) => /** @type {any} */ (member)?.id
  );
  requireShared(
    ['members', 'reservations', 'attempts', 'holds', 'acceptance'].every(
      (key) =>
        !Object.hasOwn(ledger, key) ||
        (ledger[key] &&
          typeof ledger[key] === 'object' &&
          !Array.isArray(ledger[key]))
    ) &&
      ids.every((id) => nonempty(id) && ISSUE_ID.test(id)) &&
      new Set(ids).size === ids.length
  );
  const plan_path = design.plan?.path ?? null;
  requireShared((md.plan_path ?? null) === plan_path, 'shared_spec_plan');
  /** @type {string|null} */
  let plan = null;
  if (plan_path) {
    requireShared(
      nonempty(pin.plan_sha) && SHA.test(pin.plan_sha),
      'shared_spec_plan'
    );
    plan = await readDocument(pin.plan_sha, plan_path);
    const decision = authoringDecision(md);
    const automatic =
      decision?.artifact === pin.plan_sha &&
      decision.root === owner &&
      decision.target === ref.origin &&
      isDeepStrictEqual(decision.review, {
        spec_review: md.spec_review,
        plan_review: md.plan_review
      }) &&
      automaticReviews(md, decision);
    requireShared(
      planBinding(plan).sha === pin.sha &&
        /^(?:codex|astra|opus|fable|neon|self|skipped)@[a-f0-9]{12}$/u.test(
          md.plan_review
        ) &&
        md.plan_review.endsWith('@' + sha256(plan).slice(0, 12)) &&
        (md.plan_approval === 'user@' + pin.plan_sha ||
          (md.plan_approval == null &&
            (md.workflow_mode === 'fast_track' || automatic))),
      'shared_spec_plan'
    );
  } else {
    requireShared(
      !Object.hasOwn(pin, 'plan_sha') &&
        !Object.hasOwn(md, 'plan_review') &&
        !Object.hasOwn(md, 'plan_approval'),
      'shared_spec_plan'
    );
  }
  const revision = plan_path ? pin.plan_sha : pin.sha;
  const latest =
    source.tip === pin.sha ? content : await readDocument(source.tip, spec_id);
  const latest_design = latest === content ? design : parseDesign(latest);
  const latest_path = latest_design.plan?.path;
  const latest_plan = latest_path
    ? await readDocument(source.tip, latest_path)
    : null;
  if (latest_plan !== null) {
    const linked = planBinding(latest_plan).sha;
    requireShared(
      (await readDocument(linked, spec_id)) === latest,
      'shared_spec_plan'
    );
  }
  const approved = impacts(design, plan);
  const pending = latest !== content || latest_plan !== plan;
  const published = pending ? impacts(latest_design, latest_plan) : approved;
  const current = {
    revision,
    spec_sha: pin.sha,
    content,
    plan,
    design,
    impacts: approved
  };
  const history = new Map([[revision, current]]);

  async function currentSource() {
    const [fresh, location] = await Promise.all([
      read(owner, ref.origin),
      locations.repository(pin, true)
    ]);
    const fields = [
      'route',
      'shared_spec',
      'shared_source',
      'shared_registration',
      'plan_path',
      ...APPROVAL_INPUTS
    ];
    if (plan_path && md.plan_approval == null) {
      fields.push('workflow_mode');
    }
    return (
      fresh.id === ref.origin &&
      fresh.spec_id === spec_id &&
      fields.every((key) => isDeepStrictEqual(fresh.metadata[key], md[key])) &&
      isDeepStrictEqual(location, source)
    );
  }

  /** @param {any} member */
  async function documents(member) {
    requireShared(
      member.source_repo === pin.repo &&
        member.source_base === pin.base &&
        member.source_root === source.root &&
        member.spec_id === spec_id &&
        SHA.test(member.revision) &&
        SHA.test(member.spec_sha)
    );
    let previous = history.get(member.revision);
    if (!previous) {
      const spec = await readDocument(member.spec_sha, spec_id);
      const old = parseDesign(spec);
      const procedure = old.plan
        ? await readDocument(member.revision, old.plan.path)
        : null;
      requireShared(
        procedure !== null
          ? planBinding(procedure).sha === member.spec_sha
          : member.revision === member.spec_sha
      );
      previous = {
        revision: member.revision,
        spec_sha: member.spec_sha,
        content: spec,
        plan: procedure,
        design: old,
        impacts: impacts(old, procedure)
      };
      history.set(member.revision, previous);
    }
    requireShared(previous.spec_sha === member.spec_sha);
    return previous;
  }

  /** @param {string} name */
  function registration(name) {
    const task = design.tasks.get(name);
    const member = ledger.members[name];
    requireShared(
      task &&
        Object.hasOwn(ledger.members, name) &&
        (!Object.hasOwn(ledger.holds || {}, name) ||
          ledger.holds[name]?.reason === 'shared_spec: revision needs review'),
      'shared_spec_unregistered'
    );
    requireShared(
      ISSUE_ID.exec(member.id)?.[1] === task.prefix &&
        (member.id === ref.origin) === (name === design.original) &&
        member.repo === task.repo &&
        typeof member.renew === 'boolean' &&
        member.source_repo === pin.repo &&
        member.source_base === pin.base &&
        member.source_root === source.root &&
        member.spec_id === spec_id &&
        [member.base_sha, member.spec_sha, member.revision].every(
          (value) => nonempty(value) && SHA.test(value)
        )
    );
    if (name !== design.original) {
      const stable =
        task.prefix +
        '-' +
        digest([ref.owner, ref.origin, task.repo, name]).slice(0, 12);
      requireShared(
        validReservation(ledger, name, member.id, stable),
        'shared_spec_unregistered'
      );
    }
    return member;
  }

  const { changed, covered } = comparisonReader({
    ref,
    md,
    spec_id,
    source,
    approved: current,
    published: {
      revision: source.tip,
      spec_sha: source.tip,
      content: latest,
      plan: latest_plan,
      design: latest_design,
      impacts: published
    },
    registration,
    documents,
    readDocument
  });

  /** @param {string} name
   * @param {string} root
   * @param {any} row */
  function validateRow(name, root, row) {
    const meta = row.metadata;
    const reservation = ledger.reservations?.[name];
    requireShared(
      row.id === ledger.members[name].id &&
        isDeepStrictEqual(reference(row), { ...ref, task: name }) &&
        row.spec_id === spec_id &&
        (!meta.spec_id || meta.spec_id === spec_id)
    );
    if (reservation?.mode === 'native') {
      requireShared(
        name !== design.original &&
          isDeepStrictEqual(reservation.identity, {
            owner: ref.owner,
            origin: ref.origin,
            repo: design.tasks.get(name).repo,
            name,
            owner_root: owner,
            target_root: root,
            source_root: source.root,
            source_repo: pin.repo,
            source_base: pin.base,
            spec_id
          }),
        'shared_spec_unregistered'
      );
    }
    requireShared(meta.shared_spec.marker === reservation?.marker);
    if (name === design.original) {
      requireShared(
        ['shared_source', 'shared_registration', ...APPROVAL_INPUTS].every(
          (key) => isDeepStrictEqual(meta[key], md[key])
        ),
        'shared_spec_changed'
      );
    } else {
      requireShared(
        ![
          'shared_source',
          'shared_registration',
          'spec_review',
          'plan_review',
          'plan_approval'
        ].some((key) => Object.hasOwn(meta, key))
      );
    }
  }

  /** @param {string} root
   * @param {any} subject
   * @param {boolean} [implementation] */
  async function check(root, subject, implementation = false) {
    const chosen = reference(subject);
    const needs_comparison = changed(chosen.task);
    const rereview =
      (needs_comparison && !(await covered(chosen.task))) ||
      ledger.holds?.[chosen.task]?.reason ===
        'shared_spec: revision needs review';
    requireShared(
      latest_design.original === design.original,
      'shared_spec_location'
    );
    const active_design = rereview ? latest_design : design;
    /** @type {any[]} */
    const consumed = [];
    /** @type {Map<string, any>} */
    const checked = new Map();
    /** @param {string} name
     * @returns {Promise<any>} */
    async function inspect(name) {
      if (checked.has(name)) {
        return checked.get(name);
      }
      const published_task = latest_design.tasks.get(name);
      requireShared(published_task, 'shared_spec_task_removed');
      if (
        rereview &&
        name !== chosen.task &&
        (!design.tasks.has(name) || !Object.hasOwn(ledger.members, name))
      ) {
        return { ready: false, status: 'unregistered' };
      }
      const member = registration(name);
      const task = design.tasks.get(name);
      const target = await locations.target(task);
      requireShared(
        (name !== design.original || target.root === owner) &&
          member.work_root === target.work.root &&
          member.work_base === (task.foreign || task).base
      );
      const row = await read(target.root, member.id);
      const closed = row.status === 'closed';
      const prior = await documents(member);
      const reviewed = prior.design.tasks.get(name);
      requireShared(reviewed && prior.impacts.get(name) === member.impact);
      requireShared(
        ['workspace', 'repo', 'base', 'prefix', 'foreign'].every(
          (key) =>
            isDeepStrictEqual(reviewed[key], task[key]) &&
            isDeepStrictEqual(published_task[key], task[key])
        ),
        'shared_spec_location'
      );
      /** @param {any} issue_row */
      function validate(issue_row) {
        const meta = issue_row.metadata;
        validateRow(name, target.root, issue_row);
        const historical =
          (meta.plan_path ?? null) ===
            (name !== design.original
              ? (prior.design.plan?.path ?? null)
              : plan_path) &&
          (meta.planned_execution ?? null) ===
            (reviewed.planned_execution ?? null);
        const approved_fields =
          (meta.plan_path ?? null) === plan_path &&
          (meta.planned_execution ?? null) === (task.planned_execution ?? null);
        requireShared(
          closed ? historical : approved_fields || (rereview && historical),
          'shared_spec_plan'
        );
        requireShared(
          (meta.foreign_base ?? null) === (task.foreign?.base ?? null) &&
            (meta.foreign_repo ?? null) === (task.foreign?.repo ?? null) &&
            (meta.foreign_path ?? null) ===
              (task.foreign ? target.work.root : null)
        );
      }
      validate(row);
      if (name === ref.task && issue !== subject) {
        validateRow(name, target.root, issue);
      }
      if (chosen.task === name) {
        requireShared((await locations.canonical(root)) === target.root);
        validate(subject);
      }
      if (
        !rereview &&
        member.renew &&
        !(implementation && chosen.task === name)
      ) {
        requireShared(
          validRenewal(row.metadata, member.revision),
          'shared_spec_renew'
        );
      }
      await contained(target.work.root, member.base_sha, target.work.tip);
      let ready = true;
      if (
        name !== chosen.task &&
        closed &&
        (needs_comparison || changed(name))
      ) {
        if (rereview && !completedResult(row, member, task)) {
          ready = false;
        } else {
          requireShared(
            completedResult(row, member, task),
            'shared_spec_changed'
          );
          await contained(
            target.work.root,
            row.metadata.shared_result.landing,
            target.work.tip
          );
        }
      }
      const active = active_design.tasks.get(name);
      if (active.needs.length) {
        const edges = rereview
          ? []
          : await (options.edges || readEdges)(target.root, row);
        for (const dep of active.needs) {
          const provider = await inspect(dep);
          requireShared(
            rereview || hasEdge(edges, member.id, 'blocks', provider.id),
            'shared_spec_edge'
          );
          if (
            provider.status !== 'closed' ||
            !provider.ready ||
            cancelled(provider.row)
          ) {
            ready = false;
          }
        }
      }
      consumed.push([
        name,
        member.id,
        member.revision,
        member.impact,
        row.metadata.shared_result ?? null
      ]);
      const review_task = rereview && name === chosen.task;
      const result = {
        id: member.id,
        root: target.root,
        work: target.work.root,
        tip: target.work.tip,
        status: row.status,
        row,
        ready: !review_task && ready,
        ...(review_task
          ? {
              action: 'rereview',
              dependencies_ready: ready,
              review_key: digest([
                ref.owner,
                ref.origin,
                chosen.task,
                pin,
                spec_id,
                published.get(name),
                consumed,
                APPROVAL_INPUTS.map((key) => md[key] ?? null)
              ])
            }
          : {}),
        scope: active.scope,
        base_sha: member.base_sha,
        revision: member.revision,
        comparison: [member.revision, pending ? source.tip : revision],
        spec: needs_comparison && name === chosen.task ? latest : prior.content,
        plan:
          needs_comparison && name === chosen.task ? latest_plan : prior.plan,
        index: [...design.tasks.keys()].indexOf(name) + 1,
        group: digest([ref.owner, ref.origin, pin, spec_id, revision])
      };
      checked.set(name, result);
      return result;
    }
    const result = await inspect(chosen.task);
    if (rereview && !implementation) {
      throw new Error('shared_spec_changed');
    }
    return result;
  }
  return {
    ref,
    owner,
    original,
    pin,
    source,
    spec_id,
    plan_path,
    revision,
    design,
    ledger,
    approved,
    published,
    pending,
    changed,
    covered,
    registration,
    validateRow,
    currentSource,
    check,
    locations,
    read,
    content,
    plan
  };
}

/** @param {string} root
 * @param {any} issue
 * @param {boolean} [implementation]
 * @param {SharedInputs} [options] */
export async function resolveSharedSpec(
  root,
  issue,
  implementation = false,
  options = {}
) {
  let subject = issue;
  for (let attempt = 0; attempt < 2; attempt++) {
    const group = await readSharedGroup(subject, options);
    let checked;
    try {
      checked = await group.check(root, subject, implementation);
    } catch (error) {
      const stale_entry =
        issue.id === group.ref.origin &&
        ['shared_source', 'shared_registration', ...APPROVAL_INPUTS].some(
          (key) =>
            !isDeepStrictEqual(
              subject.metadata[key],
              group.original.metadata[key]
            )
        );
      if (
        attempt ||
        ((await group.currentSource()) &&
          !(sharedFailure(error) === 'shared_spec_changed' && stale_entry))
      ) {
        throw error;
      }
    }
    if (checked && (await group.currentSource())) {
      return checked;
    }
    if (attempt) {
      break;
    }
    subject = await group.read(root, issue.id);
    requireShared(
      isDeepStrictEqual(reference(subject), reference(issue)) &&
        subject.spec_id === issue.spec_id &&
        subject.id === issue.id &&
        subject.metadata.shared_spec.marker ===
          issue.metadata.shared_spec.marker,
      'shared_spec_location'
    );
  }
  throw new Error('shared_spec_unavailable');
}
