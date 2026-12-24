import { isDeepStrictEqual } from 'node:util';
import { requireBdJsonCapabilityForWorkspace } from '../bd-effect-gate.js';
import { runBd } from '../bd.js';
import { acquireDeployLock } from './deploy-lock.js';
import { provenSuccess } from './force/forced-links.js';
import { isFailureSkip, stopped } from './pr-failure-skip.js';
import { APPROVAL_INPUTS } from './shared-comparison.js';
import { SHA, nonempty, requireShared } from './shared-design.js';
import { contained } from './shared-repository.js';
import {
  cancelled,
  completedResult,
  readSharedGroup,
  readSharedIssue,
  validRenewal
} from './shared-spec.js';

/** @typedef {{landing:string,verify:string,deploy:string}} LandingEvidence */

/**
 * A session that merged directly may have finished the shared_result first;
 * its record stands as the evidence for the same landing.
 *
 * @param {Record<string, any>|null|undefined} metadata
 * @param {string|null|undefined} landing
 * @returns {LandingEvidence|null}
 */
export function completedSharedEvidence(metadata, landing) {
  const previous = metadata?.shared_result;
  if (
    typeof landing !== 'string' ||
    !SHA.test(landing) ||
    previous?.landing !== landing ||
    previous.verified !== true ||
    previous.deployed !== true ||
    !nonempty(previous.verify) ||
    !nonempty(previous.deploy)
  ) {
    return null;
  }
  return { landing, verify: previous.verify, deploy: previous.deploy };
}

/**
 * A reused verification can name the pre-merge head. Its tree and script
 * must still be the exact ones selected by the merge's first parent.
 *
 * Only real runs count: a result a person forced finishes the Bead, never the
 * shared acceptance (worker-force-api §3). `covering` judges a landing that
 * was finished on such a result again, and there a later verification of a
 * commit containing the landing speaks for it too.
 *
 * @param {{work:string,base:string,landing:string,bead_id:string,foreign:boolean,pr_url?:string|null,target_sha?:string|null,head_sha?:string|null,queue:import('./queue-store.js').Queue,gitRun:Function,resolveRepoOps:Function,operations:any,covering?:boolean}} input
 * @returns {Promise<LandingEvidence>}
 */
export async function sharedLandingEvidence(input) {
  const {
    work,
    base,
    landing,
    bead_id,
    foreign,
    queue,
    gitRun,
    resolveRepoOps,
    operations
  } = input;
  requireShared(SHA.test(landing), 'shared_spec_result');
  /** @param {string} expression */
  async function resolve(expression) {
    const result = await gitRun(['rev-parse', '--verify', expression], {
      cwd: work
    });
    const sha = result.stdout.trim();
    requireShared(result.code === 0 && SHA.test(sha), 'shared_spec_result');
    return sha;
  }
  /** @param {string} sha */
  async function declaration(sha) {
    const policy = await resolveRepoOps({ repo: work, sha, gitRun });
    requireShared(
      policy &&
        policy.ok !== false &&
        Object.hasOwn(policy, 'verify') &&
        Object.hasOwn(policy, 'deploy'),
      'shared_spec_result'
    );
    return policy;
  }
  /** @param {string} kind
   * @param {string} sha
   * @param {any} policy */
  async function exemption(kind, sha, policy) {
    if (policy[kind] === null) {
      return sha + ':repo-ops/config.toml#' + kind + '-absent';
    }
    if (!foreign && operations) {
      const effective = await operations.hasConfig(sha);
      if (effective.ok && effective[kind + '_opted_out'] === true) {
        return sha + ':worker-opt-out#' + kind;
      }
    }
    return null;
  }
  /** @param {import('./queue-store.js').RepoOperation} operation
   * @param {any} policy */
  function matches(operation, policy) {
    return (
      operation?.repo_id === work &&
      operation.target_base === base &&
      !operation.execution_hold &&
      operation.script_path === policy?.script &&
      operation.script_blob_sha === policy?.blob_sha &&
      operation.script_mode === policy?.mode &&
      operation.script_object_type === policy?.object_type
    );
  }
  const parent = await resolve(landing + '^1');
  const before = await declaration(parent);
  let verify = await exemption('verify', parent, before);
  if (!verify) {
    const tree = await resolve(landing + '^{tree}');
    const head = input.head_sha;
    const verified = Object.entries(queue.repo_operations).find(
      ([, op]) =>
        op.kind === 'verify' &&
        provenSuccess(op) &&
        matches(op, before.verify) &&
        op.effective_base_sha === parent &&
        op.target_tree === tree &&
        (!head || op.verify_head_shas.includes(head)) &&
        op.subjects.some(
          (subject) =>
            subject.bead_id === bead_id &&
            (subject.merged_sha === landing ||
              (head && subject.merged_sha === head))
        )
    );
    const proof =
      verified?.[0] ?? (input.covering ? await coveringVerify() : null);
    if (!proof) {
      throw new Error('shared_spec_result');
    }
    verify = 'repo-op:' + proof;
  }
  /** A verification of the base itself that ran on a tree holding the landing. */
  async function coveringVerify() {
    for (const [operation_id, op] of Object.entries(queue.repo_operations)) {
      if (
        op.kind === 'verify' &&
        provenSuccess(op) &&
        op.target_sha &&
        (op.verify_stage === 'post_merge' || op.target === 'base_only') &&
        (await contains(op.target_sha)) &&
        matches(op, (await declaration(op.effective_base_sha)).verify)
      ) {
        return operation_id;
      }
    }
    return null;
  }
  /** @param {string} target_sha */
  async function contains(target_sha) {
    return (
      (
        await gitRun(['merge-base', '--is-ancestor', landing, target_sha], {
          cwd: work
        })
      ).code === 0
    );
  }
  const subject = {
    target_base: base,
    merged_sha: landing,
    bead_id,
    proven_only: true
  };
  const exact =
    !foreign && operations
      ? await operations.findExactDeployOperation(subject)
      : null;
  const selected = exact?.operation_id
    ? queue.repo_operations[exact.operation_id]?.target_sha
    : input.target_sha;
  if (!selected || !SHA.test(selected)) {
    throw new Error('shared_spec_result');
  }
  if (selected !== landing) {
    requireShared(
      (
        await gitRun(['merge-base', '--is-ancestor', landing, selected], {
          cwd: work
        })
      ).code === 0,
      'shared_spec_result'
    );
  }
  const target = await declaration(selected);
  let deploy = await exemption('deploy', selected, target);
  if (!deploy) {
    requireShared(!foreign && exact?.operation_id, 'shared_spec_result');
    const evidence = await operations.deploymentEvidence(
      exact.operation_id,
      subject
    );
    const op = queue.repo_operations[evidence?.operation_id];
    if (
      !op ||
      op.kind !== 'deploy' ||
      !op.target_sha ||
      !SHA.test(op.target_sha)
    ) {
      throw new Error('shared_spec_result');
    }
    if (op.target_sha !== selected) {
      requireShared(
        (
          await gitRun(
            ['merge-base', '--is-ancestor', landing, op.target_sha],
            { cwd: work }
          )
        ).code === 0,
        'shared_spec_result'
      );
    }
    const policy =
      op.target_sha === selected ? target : await declaration(op.target_sha);
    requireShared(
      matches(op, policy.deploy) && op.effective_base_sha === op.target_sha,
      'shared_spec_result'
    );
    if (evidence.state === 'succeeded' && op.state === 'succeeded') {
      deploy = 'repo-op:' + evidence.operation_id;
    } else {
      // A covering run can prove success, but a skip belongs only to its PR and
      // run. One a person forced proves nothing to the shared design: its
      // acceptance waits for a real run (ADR UI-lwxx-2).
      const pin = op.pr_skips?.[bead_id];
      requireShared(
        !op.forced_subjects?.[bead_id] &&
          evidence.state === 'failed' &&
          evidence.operation_id === exact.operation_id &&
          stopped(op) &&
          isFailureSkip(pin) &&
          Number.isFinite(pin.at) &&
          pin.stage === 'deploy' &&
          pin.operation_id === exact.operation_id &&
          pin.bead_id === bead_id &&
          pin.pr_url === input.pr_url &&
          pin.target_base === base &&
          pin.base_sha === op.effective_base_sha &&
          pin.target_sha === input.target_sha &&
          pin.target_sha === op.target_sha &&
          pin.head_sha === input.head_sha &&
          pin.merge_sha === landing &&
          op.subjects.some(
            (entry) => entry.bead_id === bead_id && entry.merged_sha === landing
          ),
        'shared_spec_result'
      );
      deploy = 'pr-skip:deploy:' + exact.operation_id;
    }
  }
  return { landing, verify, deploy };
}

/** @param {string} root
 * @param {string} id
 * @param {string} key
 * @param {any} value */
async function write(root, id, key, value) {
  requireShared(
    (await requireBdJsonCapabilityForWorkspace('write', root)).ok,
    'shared_spec_write'
  );
  await runBd(
    [
      'update',
      id,
      '--set-metadata-json',
      key + '=' + JSON.stringify(value),
      '--json'
    ],
    { cwd: root }
  );
}

/** Only reached after containment, required verification, deployment and closure.
 * The same flock and approval-SHA key serialize direct-session and Worker acceptance.
 *
 * @param {string} root
 * @param {any} issue
 * @param {LandingEvidence|((work:string,base:string,foreign:boolean)=>Promise<LandingEvidence>)} source
 * @param {import('./shared-spec.js').SharedInputs & {write?:typeof write, onRereview?:(key:string)=>void}} [options] */
export async function finishSharedSpec(root, issue, source, options = {}) {
  const read = options.read || readSharedIssue;
  const save = options.write || write;
  const before = await readSharedGroup(issue, options);
  const lock = await acquireDeployLock({
    repo: before.owner,
    shared_spec: true,
    timeout_ms: 10000
  });
  if (!lock.ok) {
    throw new Error('shared_spec_write');
  }
  try {
    const group = await readSharedGroup(await read(root, issue.id), options);
    requireShared(
      group.owner === before.owner &&
        group.revision === before.revision &&
        isDeepStrictEqual(group.ref, before.ref),
      'shared_spec_changed'
    );
    const { owner, ref, ledger, design, revision } = group;
    /** @param {string} target
     * @param {string} id
     * @param {string} key
     * @param {any} value */
    async function confirm(target, id, key, value) {
      requireShared(
        lock.ok &&
          lock.child.exitCode === null &&
          lock.child.signalCode === null,
        'shared_spec_write'
      );
      try {
        await save(target, id, key, value);
      } catch {
        /* An interrupted write needs a readback too. */
      }
      const current = await read(target, id);
      requireShared(
        isDeepStrictEqual(current.metadata[key], value),
        'shared_spec_write'
      );
      return current;
    }
    const subject = await read(root, issue.id);
    const current = await group.check(root, subject, !!options.onRereview);
    const member = group.registration(ref.task);
    if (current.action === 'rereview' && options.onRereview) {
      requireShared(
        current.status === 'closed' && !cancelled(current.row),
        'shared_spec_result'
      );
      options.onRereview(current.review_key);
      return false;
    }
    if (member.renew) {
      requireShared(
        validRenewal(current.row.metadata, current.revision),
        'shared_spec_renew'
      );
    }
    requireShared(current.ready, 'shared_spec_result');
    const evidence =
      typeof source === 'function'
        ? await source(
            current.work,
            member.work_base,
            !!design.tasks.get(ref.task).foreign
          )
        : source;
    requireShared(
      current.status === 'closed' &&
        !cancelled(current.row) &&
        SHA.test(evidence.landing) &&
        nonempty(evidence.verify) &&
        nonempty(evidence.deploy),
      'shared_spec_result'
    );
    await contained(current.work, evidence.landing, current.tip);
    const previous = current.row.metadata.shared_result;
    const completed =
      previous?.landing === evidence.landing &&
      previous.verified === true &&
      previous.deployed === true &&
      nonempty(previous.verify) &&
      nonempty(previous.deploy);
    requireShared(
      previous === undefined ||
        (previous?.revision === current.revision &&
          (!Object.hasOwn(previous, 'landing') ||
            previous.landing === evidence.landing) &&
          (!Object.hasOwn(previous, 'deployed') ||
            previous.deployed === true) &&
          (!Object.hasOwn(previous, 'verified') ||
            previous.verified === true) &&
          (!Object.hasOwn(previous, 'deploy') ||
            completed ||
            previous.deploy === evidence.deploy) &&
          (!Object.hasOwn(previous, 'review') ||
            validRenewal(current.row.metadata, current.revision)) &&
          (!Object.hasOwn(previous, 'verify') ||
            completed ||
            previous.verify === evidence.verify ||
            (member.renew &&
              validRenewal(current.row.metadata, current.revision)))),
      'shared_spec_result'
    );
    const latest = await read(current.root, issue.id);
    requireShared(
      latest.status === 'closed' &&
        !cancelled(latest) &&
        ['shared_result', 'shared_spec', 'impl_review'].every((key) =>
          isDeepStrictEqual(latest.metadata[key], current.row.metadata[key])
        ),
      'shared_spec_result'
    );
    const result = {
      ...previous,
      revision: current.revision,
      landing: evidence.landing,
      verify: previous?.verify || evidence.verify,
      verified: true,
      deploy: previous?.deploy || evidence.deploy,
      deployed: true
    };
    if (!isDeepStrictEqual(previous, result)) {
      await confirm(current.root, issue.id, 'shared_result', result);
    }
    /** @type {Record<string,any>} */
    const results = Object.create(null);
    for (const [name, task] of design.tasks) {
      if (
        !Object.hasOwn(ledger.members, name) ||
        (Object.hasOwn(ledger.holds || {}, name) &&
          ledger.holds[name].reason !== 'shared_spec: revision needs review')
      ) {
        return false;
      }
      const member = ledger.members[name];
      const target = await group.locations.rig(task.workspace, task.prefix);
      const row = await read(target, member.id);
      if (group.changed(name) && !(await group.covered(name))) {
        if (row.status === 'closed' && !cancelled(row) && options.onRereview) {
          const review = await group.check(target, row, true);
          if (review.action === 'rereview') {
            options.onRereview(review.review_key);
          }
        }
        return false;
      }
      const proof = row.metadata.shared_result;
      if (
        !completedResult(row, member, task) ||
        (Object.hasOwn(proof, 'review') &&
          !validRenewal(row.metadata, member.revision))
      ) {
        return false;
      }
      const checked = await group.check(target, row);
      await contained(checked.work, proof.landing, checked.tip);
      results[name] = { id: member.id, result: proof };
    }
    if (group.pending) {
      return false;
    }
    requireShared(await group.currentSource(), 'shared_spec_changed');
    const acceptance = { ...(ledger.acceptance || {}) };
    const records = { ...results };
    if (Object.hasOwn(acceptance, revision)) {
      requireShared(
        isDeepStrictEqual(acceptance[revision], records),
        'shared_spec_result'
      );
      return true;
    }
    const fresh = await read(owner, ref.origin);
    requireShared(
      fresh.spec_id === group.spec_id &&
        [
          'shared_registration',
          'shared_source',
          'plan_path',
          ...APPROVAL_INPUTS
        ].every((key) =>
          isDeepStrictEqual(fresh.metadata[key], group.original.metadata[key])
        ),
      'shared_spec_changed'
    );
    acceptance[revision] = records;
    const confirmed = await confirm(owner, ref.origin, 'shared_registration', {
      ...ledger,
      acceptance
    });
    requireShared(
      isDeepStrictEqual(confirmed.metadata.shared_source, group.pin),
      'shared_spec_changed'
    );
    return true;
  } finally {
    await lock.release();
  }
}
