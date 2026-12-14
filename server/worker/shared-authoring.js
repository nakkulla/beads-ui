import { isDeepStrictEqual } from 'node:util';
import { queryForeignBlockerStatus } from './foreign-blocker-status.js';
import {
  authoringDecision,
  automaticReviews,
  nonempty,
  sha256
} from './shared-design.js';
import { hasEdge, readSharedGroup, readSharedIssue } from './shared-spec.js';

/**
 * Validate the automatic window, provenance, decisions and exact approved prefix.
 *
 * @param {string} root
 * @param {import('./authoring-evidence.js').AuthoringOpening} opening
 * @param {import('./authoring-evidence.js').AuthoringVerification} proof
 * @param {string[]} members
 * @param {{placed?:string[], continuing?:boolean}} context
 */
export async function verifySharedAuthoring(
  root,
  opening,
  proof,
  members,
  context
) {
  try {
    const row = await readSharedIssue(root, proof.target);
    const group = await readSharedGroup(row);
    const md = row.metadata;
    const decision = authoringDecision(md);
    if (
      group.owner !== root ||
      group.ref.origin !== proof.target ||
      group.revision !== proof.artifact ||
      decision?.target !== proof.target ||
      decision.root !== root ||
      decision.source !== opening.source ||
      decision.route !== 'spec_backed' ||
      decision.session !== proof.session ||
      decision.artifact !== proof.artifact ||
      sha256(md.authoring_decision_v1) !== proof.decision_sha256 ||
      !automaticReviews(md, decision)
    ) {
      return false;
    }
    const reviews = group.plan
      ? { spec_review: md.spec_review, plan_review: md.plan_review }
      : md.spec_review;
    if (
      !isDeepStrictEqual(decision.review, reviews) ||
      !Array.isArray(decision.decisions)
    ) {
      return false;
    }
    for (const entry of decision.decisions) {
      if (
        !nonempty(entry.chosen) ||
        ['보류', '중단', '종료', 'hold', 'stop'].includes(
          entry.chosen.trim().toLowerCase()
        ) ||
        !nonempty(entry.evidence) ||
        !Array.isArray(entry.alternatives)
      ) {
        return false;
      }
    }
    if (opening.kind === 'prerequisite') {
      const source = await readSharedIssue(root, opening.source).catch(
        async () => {
          const foreign = await queryForeignBlockerStatus(opening.source, root);
          return foreign.ok
            ? readSharedIssue(foreign.owner_root, opening.source)
            : null;
        }
      );
      if (!hasEdge(source?.dependencies, opening.source, 'blocks', row.id)) {
        return false;
      }
    } else if (
      !hasEdge(row.dependencies, row.id, 'discovered-from', opening.source)
    ) {
      return false;
    }
    /** @type {Array<{root:string,id:string,scope:string}>} */
    const ordered = [];
    for (const [name, task] of group.design.tasks) {
      const member = group.registration(name);
      if ((await group.locations.rig(task.workspace, task.prefix)) !== root) {
        return false;
      }
      ordered.push({ root, id: member.id, scope: name });
    }
    if (!isDeepStrictEqual(decision.members, ordered)) {
      return false;
    }
    const ids = ordered.map((entry) => entry.id);
    const placed = context.placed || [];
    const prefix = ids.filter((id) => placed.includes(id));
    const added = members.filter((id) => !placed.includes(id));
    if (
      !context.continuing &&
      (!added.length ||
        !isDeepStrictEqual(
          [...prefix, ...added],
          ids.slice(0, prefix.length + added.length)
        ) ||
        !isDeepStrictEqual(
          members,
          ids.filter((id) => members.includes(id))
        ))
    ) {
      return false;
    }
    for (const id of members) {
      if (!ids.includes(id)) {
        return false;
      }
      await group.check(root, await readSharedIssue(root, id), true);
    }
    return true;
  } catch {
    return false;
  }
}
