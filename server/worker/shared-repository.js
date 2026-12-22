import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runBdJsonProjected, runShell } from '../bd.js';
import { getConfig } from '../config.js';
import { getAvailableWorkspaces } from '../registry-watcher.js';
import {
  SHA,
  documentPath,
  nonempty,
  relativePath,
  requireShared
} from './shared-design.js';
import { readDeclaredBase } from './target-base.js';

const MAX_SNAPSHOT_DOCUMENTS = 128;
const MAX_DOCUMENT_BYTES = 128 * 1024;
/** @type {Map<string, string>} */
const snapshot_documents = new Map();

/** @param {string} root
 * @param {string[]} args */
export async function readGit(root, args) {
  const result = await runShell(
    'git',
    ['--no-replace-objects', '--literal-pathspecs', ...args],
    {
      cwd: root,
      timeout_ms: 10000,
      env: {
        ...process.env,
        GIT_DIR: undefined,
        GIT_COMMON_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_OBJECT_DIRECTORY: undefined,
        GIT_NO_LAZY_FETCH: '1'
      }
    }
  );
  requireShared(result.code === 0, 'shared_spec_unavailable');
  return result.stdout;
}

/** @param {string} root
 * @param {string} ancestor
 * @param {string} tip */
export async function contained(root, ancestor, tip) {
  requireShared(SHA.test(ancestor) && SHA.test(tip));
  await readGit(root, ['merge-base', '--is-ancestor', ancestor, tip]);
}

/** @param {{root:string,tip:string}} repo
 * @param {string} revision
 * @param {string} filename
 * @param {boolean} [for_snapshot] */
export async function blob(repo, revision, filename, for_snapshot = false) {
  requireShared(documentPath(filename) && SHA.test(revision));
  if (revision !== repo.tip) {
    await contained(repo.root, revision, repo.tip);
  }
  // Only the verified bytes at an immutable commit survive a projection.
  // The source and reachability proof above belong to the current read.
  const key = for_snapshot
    ? JSON.stringify([repo.root, revision, filename])
    : null;
  if (key !== null) {
    const cached = snapshot_documents.get(key);
    if (cached !== undefined) {
      return cached;
    }
  }
  const entry = await readGit(repo.root, [
    'ls-tree',
    '-z',
    revision,
    '--',
    filename
  ]);
  requireShared(
    /^100(?:644|755) blob [a-f0-9]{40}\t/u.test(entry) &&
      entry.endsWith('\t' + filename + '\0'),
    'shared_spec_unavailable'
  );
  const content = await readGit(repo.root, [
    'cat-file',
    'blob',
    revision + ':' + filename
  ]);
  // A truncated or invalid UTF-8 read must never become comparison evidence.
  const oid = createHash('sha1')
    .update('blob ' + Buffer.byteLength(content) + '\0')
    .update(content)
    .digest('hex');
  requireShared(
    entry.split('\t')[0].endsWith(' ' + oid),
    'shared_spec_unavailable'
  );
  if (key !== null && Buffer.byteLength(content) <= MAX_DOCUMENT_BYTES) {
    snapshot_documents.set(key, content);
    if (snapshot_documents.size > MAX_SNAPSHOT_DOCUMENTS) {
      const [oldest] = snapshot_documents.keys();
      snapshot_documents.delete(oldest);
    }
  }
  return content;
}

/** One immutable source per group resolution. Never cache a failed proof.
 *
 * @param {{root:string,tip:string}} source
 * @param {boolean} [for_snapshot] */
export function documentReader(source, for_snapshot = false) {
  const repo = { ...source };
  /** @type {Map<string,Promise<string>>} */
  const documents = new Map();
  /** @param {string} revision
   * @param {string} filename */
  return (revision, filename) => {
    const key = JSON.stringify([revision, filename]);
    const pending = documents.get(key);
    if (pending) {
      return pending;
    }
    const result = blob(repo, revision, filename, for_snapshot).catch(
      (error) => {
        documents.delete(key);
        throw error;
      }
    );
    documents.set(key, result);
    return result;
  };
}

async function searchRoots() {
  const home = os.homedir();
  const config =
    process.env.SESSION_HUB_CONFIG ||
    path.join(
      process.env.XDG_CONFIG_HOME || path.join(home, '.config'),
      'session-hub/config.json'
    );
  let dirs = ['~/GitHub', '~/tmp'];
  try {
    const data = JSON.parse(await fs.readFile(config, 'utf8'));
    if (Object.hasOwn(data, 'allowed_roots')) {
      requireShared(
        Array.isArray(data.allowed_roots) && data.allowed_roots.every(nonempty),
        'shared_spec_location'
      );
      dirs = data.allowed_roots;
    }
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
      throw error;
    }
  }
  const { workspaces, scan_roots } = getConfig().workspace_config;
  return [
    ...workspaces,
    ...scan_roots,
    ...dirs.map((dir) => dir.replace(/^~(?=\/|$)/u, home))
  ].filter((dir) => path.isAbsolute(dir));
}

/** @param {string} root
 * @param {string[]} allowed */
function allowedPath(root, allowed) {
  return allowed.some((dir) => root === dir || root.startsWith(dir + path.sep));
}

/**
 * Disappearing roots are optional, access denial must not choose an alternative.
 *
 * @param {string} value
 */
async function existing(value) {
  try {
    return await fs.realpath(value);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(/** @type {any} */ (error).code)) {
      return null;
    }
    throw new Error('shared_spec_location');
  }
}

/**
 * Only trust the Git common directory of a worktree inside configured roots.
 *
 * @param {string} candidate
 * @param {string[]} allowed
 */
async function gitRoot(candidate, allowed) {
  const real = await existing(candidate);
  if (
    !real ||
    !allowedPath(real, allowed) ||
    !(await existing(path.join(real, '.git')))
  ) {
    return null;
  }
  const pointer = path.join(real, '.git');
  const info = await fs.lstat(pointer);
  if (info.isFile()) {
    const data = (await fs.readFile(pointer, 'utf8')).trimEnd();
    const linked = data.startsWith('gitdir: ')
      ? await existing(path.resolve(real, data.slice(8)))
      : null;
    requireShared(
      linked && allowedPath(linked, allowed),
      'shared_spec_location'
    );
  } else {
    requireShared(info.isDirectory(), 'shared_spec_location');
  }
  const [top, common] = (
    await readGit(real, [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir'
    ])
  )
    .trimEnd()
    .split('\n');
  const git_dir = await fs.realpath(common);
  const root = path.dirname(git_dir);
  requireShared(
    top === real &&
      allowedPath(root, allowed) &&
      path.basename(git_dir) === '.git' &&
      (await fs.lstat(git_dir)).isDirectory(),
    'shared_spec_location'
  );
  if (real !== root) {
    const listed = await readGit(root, [
      'worktree',
      'list',
      '--porcelain',
      '-z'
    ]);
    requireShared(
      listed.split('\0').includes('worktree ' + real),
      'shared_spec_location'
    );
  }
  return root;
}

/** @typedef {{registered?:string[], roots?:string[], checkPrefix?:(root:string,prefix:string)=>Promise<boolean>}} Locations */

/** @param {Locations} [options] */
export async function repositories(options = {}) {
  const registered =
    options.registered ||
    getAvailableWorkspaces().map((entry) => path.resolve(entry.path));
  const search = options.roots || (await searchRoots());
  const paths = await Promise.all([...registered, ...search].map(existing));
  const allowed = [...new Set(paths.filter((item) => item !== null))];
  /** @type {Map<string,Promise<string|null>>} */
  const roots = new Map();
  /** @type {Map<string,Promise<string>>} */
  const aliases = new Map();
  /** @type {Map<string,Promise<{root:string,tip:string}>>} */
  const resolved = new Map();
  /** @type {Map<string,Promise<boolean>>} */
  const rigs = new Map();

  /** @param {string} candidate */
  function canonical(candidate) {
    const promise = roots.get(candidate) || gitRoot(candidate, allowed);
    roots.set(candidate, promise);
    return promise;
  }
  /** @param {string} alias */
  async function locate(alias) {
    requireShared(
      relativePath(alias) && !alias.endsWith('/'),
      'shared_spec_location'
    );
    const candidates = new Set(
      registered.filter((root) => root.endsWith('/' + alias))
    );
    for (const root of [...search, ...registered]) {
      if (root.endsWith('/' + alias)) {
        candidates.add(root);
      }
      if (search.includes(root)) {
        candidates.add(path.join(root, alias));
      }
    }
    const found = new Set(
      (await Promise.all([...candidates].map(canonical))).filter(Boolean)
    );
    if (!found.size && !alias.includes('/')) {
      for (const dir of search) {
        const root = await existing(dir);
        if (!root || (await existing(path.join(root, '.git')))) {
          continue;
        }
        for (const entry of await fs.readdir(root, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) {
            continue;
          }
          const candidate = await canonical(path.join(root, entry.name, alias));
          if (candidate) {
            found.add(candidate);
          }
        }
      }
    }
    requireShared(found.size === 1, 'shared_spec_location');
    return /** @type {string} */ ([...found][0]);
  }
  /** @param {string} alias */
  function local(alias) {
    const promise = aliases.get(alias) || locate(alias);
    aliases.set(alias, promise);
    return promise;
  }
  /** @param {string} root */
  async function registeredPath(root) {
    for (const entry of registered) {
      if (entry === root || (await existing(entry)) === root) {
        return entry;
      }
    }
    for (const entry of registered) {
      const info = await fs.lstat(path.join(entry, '.git')).catch(() => null);
      if (info?.isFile() && (await canonical(entry)) === root) {
        return entry;
      }
    }
    return null;
  }
  /** @param {string} root
   * @param {string} prefix */
  async function checkPrefix(root, prefix) {
    const result = await runBdJsonProjected(
      'config',
      ['config', 'list', '--json'],
      { cwd: root }
    );
    return result.ok && result.data.issue_prefix === prefix;
  }
  /** @param {string} alias
   * @param {string} prefix */
  async function rig(alias, prefix) {
    const root = await local(alias);
    requireShared(await registeredPath(root), 'shared_spec_unregistered');
    const key = root + ':' + prefix;
    const matches =
      rigs.get(key) || (options.checkPrefix || checkPrefix)(root, prefix);
    rigs.set(key, matches);
    requireShared(await matches, 'shared_spec_unregistered');
    return root;
  }
  /** @param {any} pin */
  async function resolve(pin) {
    const root = await local(pin.workspace);
    requireShared(
      nonempty(pin.repo) && relativePath(pin.base) && !pin.base.startsWith('-')
    );
    const names = (await readGit(root, ['remote'])).trimEnd().split('\n');
    /** @type {string[]} */
    const matches = [];
    for (const name of names) {
      requireShared(
        nonempty(name) && !name.startsWith('-'),
        'shared_spec_location'
      );
      const urls = await Promise.all(
        [[], ['--push']].map(async (mode) =>
          (await readGit(root, ['remote', 'get-url', ...mode, '--all', name]))
            .trimEnd()
            .split('\n')
        )
      );
      if (urls.some((lines) => lines.includes(pin.repo))) {
        requireShared(
          urls.every((lines) => lines.length === 1 && lines[0] === pin.repo),
          'shared_spec_location'
        );
        matches.push(name);
      }
    }
    requireShared(matches.length === 1, 'shared_spec_location');
    await readGit(root, ['check-ref-format', 'refs/heads/' + pin.base]);
    const tip = (
      await readGit(root, [
        'rev-parse',
        '--verify',
        'refs/remotes/' + matches[0] + '/' + pin.base + '^{commit}'
      ])
    ).trim();
    requireShared(SHA.test(tip));
    return { root, tip };
  }
  /** @param {any} pin
   * @param {boolean} [refresh] */
  function repository(pin, refresh = false) {
    const key = JSON.stringify([pin.workspace, pin.repo, pin.base]);
    const promise = (!refresh && resolved.get(key)) || resolve(pin);
    resolved.set(key, promise);
    return promise;
  }
  /** @param {any} task */
  async function target(task) {
    const root = await rig(task.workspace, task.prefix);
    const own = await repository(task);
    requireShared(
      own.root === root && readDeclaredBase(root) === task.base,
      'shared_spec_location'
    );
    const work = task.foreign ? await repository(task.foreign) : own;
    return { root, work };
  }
  return { local, canonical, registeredPath, repository, target, rig };
}
