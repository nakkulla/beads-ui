import { createHash } from 'node:crypto';
import { publish } from '../../../test/shared-group.js';

/** @param {string} text */
function hash(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** The registrar hashes arrays of strings with a space between entries.
 *
 * @param {(string|null)[]} values */
function arrayHash(values) {
  return hash(
    '[' + values.map((value) => JSON.stringify(value)).join(', ') + ']'
  );
}

/** Publish two separate edits, optionally advancing the approval too.
 * The offsets refer to the literal lines in sharedFixture.
 *
 * @param {ReturnType<typeof import('../../../test/shared-group.js').sharedFixture>} f
 * @param {{approve?:boolean, parent?:string, title?:string}} [options] */
export function publishComparison(f, options = {}) {
  const title = options.title || 'CPU 집계';
  const spec = f.spec
    .replace('Header', title)
    .replace('## 결정', 'Memory\n## 결정');
  const sha = publish(f.source, spec, options.parent || f.revision);
  const plan = f.plan.replace(f.sha, sha);
  const tip = plan ? publish(f.source, spec, sha, plan) : sha;
  const md = f.rows[f.ids[0]].metadata;
  const ledger = md.shared_registration;
  if (options.approve) {
    md.shared_source.sha = sha;
    md.spec_review = 'astra@' + sha;
    if (plan) {
      md.shared_source.plan_sha = tip;
      md.plan_review = 'astra@' + hash(plan).slice(0, 12);
      md.plan_approval = 'user@' + tip;
    }
  }
  const prior = {
    spec_hash: hash(f.spec),
    plan_hash: f.plan ? hash(f.plan) : null
  };
  const latest = { spec_hash: hash(spec), plan_hash: plan ? hash(plan) : null };
  /** @param {'client'|'provider'} task */
  function record(task) {
    const registered = Object.fromEntries(
      (task === 'provider' ? ['provider'] : ['provider', 'client']).map(
        (key) => {
          const { id, impact, revision, spec_sha } = f.members[key];
          return [key, { id, impact, revision, spec_sha, ...prior }];
        }
      )
    );
    /** @param {string} path
     * @param {number} offset
     * @param {string} removed
     * @param {string} added */
    function edit(path, offset, removed, added) {
      return {
        from_revision: options.approve ? f.revision : null,
        path,
        before: [offset, removed ? 1 : 0],
        after: [offset, 1],
        sha256: arrayHash([removed, added]),
        judgment: {
          verdict: 'unaffected',
          tasks: ['provider'],
          common: 'Same host budget',
          decisions: 'Same user choices',
          task: 'Only the queue indicator is consumed',
          providers:
            task === 'provider'
              ? {}
              : { 'client>provider': 'Queue state is unchanged' }
        }
      };
    }
    const changes = [
      edit('docs/spec.md', 0, 'Header\n', title + '\n'),
      edit('docs/spec.md', 4, '', 'Memory\n')
    ];
    if (plan) {
      changes.push(
        edit(
          'docs/plan.md',
          2,
          f.plan.split('\n')[2] + '\n',
          plan.split('\n')[2] + '\n'
        )
      );
    }
    const comparison = {
      owner: 'owner',
      origin: f.ids[0],
      source: {
        workspace: 'source',
        repo: f.members.provider.source_repo,
        base: 'main',
        spec_id: 'docs/spec.md',
        plan_path: plan ? 'docs/plan.md' : null
      },
      task,
      id: f.members[task].id,
      registered,
      approved: {
        revision: options.approve ? tip : f.revision,
        spec_sha: md.shared_source.sha,
        ...(options.approve ? latest : prior),
        approval_hash: arrayHash([
          md.spec_review,
          md.plan_review ?? null,
          md.plan_approval ?? null,
          null,
          null
        ])
      },
      published: { tip, ...latest },
      changes
    };
    ledger.comparisons ||= [];
    ledger.comparisons.push(comparison);
    return comparison;
  }
  return { spec, tip, ledger, record };
}

/** @param {ReturnType<typeof import('../../../test/shared-group.js').sharedFixture>} f */
export function completeProvider(f) {
  const row = f.rows[f.ids[0]];
  row.status = 'closed';
  row.metadata.shared_result = {
    revision: f.revision,
    landing: f.members.provider.base_sha,
    verify: 'tests',
    verified: true,
    deploy: 'installed',
    deployed: true
  };
  return row;
}
