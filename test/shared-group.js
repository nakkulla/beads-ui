import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { onTestFinished, vi } from 'vitest';
import { removeTempDir } from './remove-temp-dir.js';

/** @param {string} root
 * @param {string[]} args
 * @param {string} [input] */
function git(root, args, input = '') {
  return execFileSync('git', args, {
    cwd: root,
    input,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: root,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null'
    }
  }).trim();
}

/** Write immutable Git objects directly, without checking out, pushing or committing work.
 *
 * @param {string} root
 * @param {string} content
 * @param {string} [parent]
 * @param {string} [plan] */
export function publish(root, content, parent = '', plan = '') {
  const files = Object.entries({
    'spec.md': content,
    ...(plan ? { 'plan.md': plan } : {})
  }).map(
    ([name, body]) =>
      '100644 blob ' +
      git(root, ['hash-object', '-w', '--stdin'], body) +
      '\t' +
      name
  );
  const docs = git(root, ['mktree'], files.join('\n') + '\n');
  const tree = git(root, ['mktree'], '040000 tree ' + docs + '\tdocs\n');
  const actor = 'Test <test@example.invalid> 1723000000 +0000\n';
  const revision = git(
    root,
    ['hash-object', '-w', '-t', 'commit', '--stdin'],
    'tree ' +
      tree +
      '\n' +
      (parent ? 'parent ' + parent + '\n' : '') +
      'author ' +
      actor +
      'committer ' +
      actor +
      '\nFixture\n'
  );
  git(root, ['update-ref', 'refs/remotes/origin/main', revision]);
  return revision;
}

/** @param {boolean} [planned] */
export function sharedFixture(planned = false) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'worker-shared-'))
  );
  vi.stubEnv('XDG_STATE_HOME', path.join(dir, 'state'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    removeTempDir(dir);
  });
  /** @param {string} alias
   * @param {string} remote */
  function repo(alias, remote) {
    const root = path.join(dir, alias);
    fs.mkdirSync(root);
    git(root, ['init', '--quiet', '-b', 'main']);
    git(root, [
      'remote',
      'add',
      'origin',
      'https://example.invalid/' + remote + '.git'
    ]);
    return root;
  }
  const source = repo('source', 'source');
  const owner = repo('owner', 'a');
  const client = repo('client', 'b');
  const tasks = ['provider', 'client'].map((name, i) => ({
    name,
    workspace: i ? 'client' : 'owner',
    prefix: i ? 'B' : 'A',
    repo: 'https://example.invalid/' + (i ? 'b' : 'a') + '.git',
    base: 'main',
    scope: ['src/'],
    needs: i ? ['provider'] : [],
    done: 'done',
    verify: 'verify',
    adr: [],
    split: 'repo'
  }));
  const design = {
    original: 'provider',
    tasks,
    plan: planned ? { path: 'docs/plan.md', reason: 'rollback' } : null
  };
  const spec =
    'Header\n<!-- shared-spec-v1\n' +
    JSON.stringify(design) +
    '\n-->\n## 결정 (ADR 후보)\n- 없음\n';
  const sha = publish(source, spec);
  const plan = planned
    ? 'Switch\n<!-- shared-plan-v1\n' +
      JSON.stringify({ spec: sha }) +
      '\n-->\n'
    : '';
  const revision = planned ? publish(source, spec, sha, plan) : sha;
  const ids = ['A-1', 'B-fa73a5cbeaf9'];
  // Reference values produced with the owner's sorted, spaced JSON and recursive SHA-256.
  const impacts = planned
    ? [
        '9ba3f97ddbadbb40123791a6f454621b82c79fa13cd29858374d8d3225ffcbce',
        '241d72aeebccbdcfae051e726cf5c62b9256ee85cdc52c021039f8a63876a3f6'
      ]
    : [
        '27257ddd7cdeb744012110800232f10b4321a9ca4becd87b2948100fc6da31ab',
        '5513ce49534ac4834c0d1d4d6cea14d259d8631dec6d5bc561d6486d8ba8ecc1'
      ];
  const source_repo = 'https://example.invalid/source.git';
  const members = Object.fromEntries(
    tasks.map((task, i) => {
      const work_root = i ? client : owner;
      const base_sha = publish(work_root, 'Unrelated document: ' + task.name);
      return [
        task.name,
        {
          id: ids[i],
          revision,
          base_sha,
          impact: impacts[i],
          repo: task.repo,
          spec_id: 'docs/spec.md',
          spec_sha: sha,
          source_repo,
          source_root: source,
          source_base: 'main',
          work_root,
          work_base: 'main',
          renew: false
        }
      ];
    })
  );
  /** @type {Record<string,any>} */
  const rows = {};
  for (const [i, task] of tasks.entries()) {
    rows[ids[i]] = {
      id: ids[i],
      status: 'open',
      spec_id: 'docs/spec.md',
      dependencies: i ? [{ dependency_type: 'blocks', id: ids[0] }] : [],
      metadata: {
        route: 'spec_backed',
        shared_spec: {
          version: 1,
          owner: 'owner',
          origin: ids[0],
          task: task.name
        },
        ...(planned ? { plan_path: 'docs/plan.md' } : {})
      }
    };
  }
  Object.assign(rows[ids[0]].metadata, {
    shared_source: {
      workspace: 'source',
      repo: source_repo,
      sha,
      base: 'main',
      ...(planned ? { plan_sha: revision } : {})
    },
    spec_review: 'codex@' + sha,
    ...(planned
      ? {
          plan_review:
            'codex@' +
            createHash('sha256').update(plan).digest('hex').slice(0, 12),
          plan_approval: 'user@' + revision
        }
      : {}),
    shared_registration: {
      members,
      holds: {},
      attempts: {},
      reservations: {
        client: { id: ids[1], stable: ids[1], mode: 'create', bound: true }
      },
      acceptance: {}
    }
  });
  const options = {
    registered: [owner, client],
    roots: [dir],
    /** @param {string} root
     * @param {string} prefix */
    checkPrefix: async (root, prefix) =>
      root === owner ? prefix === 'A' : root === client && prefix === 'B',
    /** @param {string} root
     * @param {string} id */
    read: async (root, id) => {
      if ((root === owner ? ids[0] : root === client ? ids[1] : '') !== id) {
        throw new Error('wrong rig');
      }
      return globalThis.structuredClone(rows[id]);
    },
    /** @param {string} _root
     * @param {any} row */
    edges: async (_root, row) => row.dependencies
  };
  return {
    dir,
    source,
    owner,
    client,
    options,
    ids,
    rows,
    members,
    revision,
    spec,
    plan,
    sha
  };
}
