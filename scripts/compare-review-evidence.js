import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { WebSocket } from 'ws';
import { getConfig } from '../server/config.js';
import { getAvailableWorkspaces } from '../server/registry-watcher.js';
import {
  HISTORICAL_REVIEW_RANGE,
  historicalReviewKey,
  historicalReviewerName,
  parseHistoricalReviewRow
} from '../server/worker/compare-review-evidence.js';
import { historicalReviewEvidencePath } from '../server/worker/state-paths.js';
import { discoverWorkspaces } from '../server/workspace-discovery.js';

const RESEARCH_PROFILE = {
  hashes: {
    'audit-44.md':
      '00abf06fc7554104ae9b4bd7422f0d48a8ca988ff28e6643d0d95bd4ad93d390',
    'evidence-44.json':
      'aebb95be7ad2b002b03ba72a72cbd2beff52fdc47dc24d1e9174f4a41acc7061',
    'compare-670.json':
      '20faf5d097291d18efb5c999a2b0c3f8000fcbcc13befceb3df79f4b310cb6fb'
  },
  tasks: 670,
  rows: 44,
  recent: 267
};
const EXCLUSIONS = new Set([
  'current_reviewer',
  'attempts_changed',
  'stats_changed',
  'receipt_changed',
  'task_outside_scope'
]);

/** @param {Buffer} contents */
function digest(contents) {
  return createHash('sha256').update(contents).digest('hex');
}

/** @param {string} filename */
function privateStat(filename) {
  const stat = fs.lstatSync(filename);
  if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error(`research permissions: ${path.basename(filename)}`);
  }
  return stat;
}

/**
 * @param {string} directory
 * @param {string} name
 * @param {string} expected
 */
function readPinned(directory, name, expected) {
  try {
    const filename = path.join(directory, name);
    if (!privateStat(filename).isFile()) {
      throw new Error('invalid_file');
    }
    const bytes = fs.readFileSync(filename);
    if (digest(bytes) !== expected) {
      throw new Error('digest_mismatch');
    }
    return bytes.toString('utf8');
  } catch (error) {
    throw new Error(`${name}: ${publicReason(error)}`);
  }
}

/** @param {unknown} error */
function publicReason(error) {
  if (!(error instanceof Error)) {
    return 'unexpected_error';
  }
  const code = /** @type {NodeJS.ErrnoException} */ (error).code;
  if (code) {
    return code;
  }
  return error instanceof SyntaxError ? 'invalid_json' : error.message;
}

/**
 * Verify all sources before deriving any installed state.
 *
 * @param {string} directory
 * @param {typeof RESEARCH_PROFILE} [profile]
 */
export function validateHistoricalReviewResearch(
  directory,
  profile = RESEARCH_PROFILE
) {
  if (!privateStat(directory).isDirectory()) {
    throw new Error('invalid_research_directory');
  }
  const audit = readPinned(
    directory,
    'audit-44.md',
    profile.hashes['audit-44.md']
  )
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .slice(2)
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim().replace(/^`(.*)`$/, '$1'))
    );
  const evidence = JSON.parse(
    readPinned(
      directory,
      'evidence-44.json',
      profile.hashes['evidence-44.json']
    )
  );
  const reference = JSON.parse(
    readPinned(
      directory,
      'compare-670.json',
      profile.hashes['compare-670.json']
    )
  );
  if (
    evidence?.version !== 1 ||
    reference?.version !== 1 ||
    evidence.as_of !== HISTORICAL_REVIEW_RANGE.until ||
    !isDeepStrictEqual(reference.range, HISTORICAL_REVIEW_RANGE) ||
    reference.recent_since !== 1796310000000 ||
    !Array.isArray(evidence.rows) ||
    !Array.isArray(reference.tasks) ||
    evidence.rows.length !== profile.rows ||
    audit.length !== profile.rows ||
    reference.tasks.length !== profile.tasks ||
    reference.tasks.filter(
      (/** @type {any} */ task) => task.started_at >= reference.recent_since
    ).length !== profile.recent
  ) {
    throw new Error('research scope or row counts differ');
  }
  /** @type {Map<string, any>} */
  const unknown = new Map();
  /** @type {Set<string>} */
  const keys = new Set();
  for (const task of reference.tasks) {
    const key = historicalReviewKey(task.root_dir, task.id);
    if (
      keys.has(key) ||
      typeof task.finished_at !== 'number' ||
      !(
        HISTORICAL_REVIEW_RANGE.since <= task.finished_at &&
        task.finished_at < HISTORICAL_REVIEW_RANGE.until
      ) ||
      !HISTORICAL_REVIEW_RANGE.routes.includes(task.route)
    ) {
      throw new Error('reference contains a duplicate or out-of-scope task');
    }
    keys.add(key);
    if (task.reviewer === '리뷰어 미확인') {
      unknown.set(key, task);
    }
  }
  if (unknown.size !== profile.rows) {
    throw new Error('reference unknown reviewers count differs');
  }
  return evidence.rows.map(
    (/** @type {any} */ row, /** @type {number} */ index) => {
      const {
        root,
        id,
        first_anchor,
        first_verdict,
        reviewer,
        first_comment,
        work_report,
        attempt_ids,
        stats,
        receipt
      } = row;
      const installed = {
        bead_id: id,
        reviewer,
        anchor: first_anchor,
        verdict: first_verdict,
        attempt_ids,
        stats,
        receipt
      };
      const parsed = parseHistoricalReviewRow(installed);
      if (!parsed || typeof root !== 'string' || !path.isAbsolute(root)) {
        throw new Error(`invalid evidence row ${index + 1}`);
      }
      const key = historicalReviewKey(root, id);
      const reference_row = unknown.get(key);
      if (
        !isDeepStrictEqual(audit[index].slice(0, 6), [
          id,
          reviewer,
          first_verdict,
          first_anchor,
          first_comment,
          work_report
        ]) ||
        !reference_row ||
        !isDeepStrictEqual(
          parsed.attempt_ids,
          [...reference_row.attempt_ids].sort()
        ) ||
        !isDeepStrictEqual(parsed.stats, reference_row.review)
      ) {
        throw new Error(`research sources disagree at row ${index + 1}`);
      }
      unknown.delete(key);
      return { root, key, reviewer: historicalReviewerName(parsed), installed };
    }
  );
}

/**
 * @param {ReturnType<typeof validateHistoricalReviewResearch>} rows
 * @param {typeof historicalReviewEvidencePath} evidencePath
 */
function historicalReviewDocuments(rows, evidencePath) {
  /** @type {Map<string, Array<(typeof rows)[number]['installed']>>} */
  const by_root = new Map();
  for (const { root, installed } of rows) {
    const members = by_root.get(root) ?? [];
    members.push(installed);
    by_root.set(root, members);
  }
  return [...by_root].map(([root, members]) => {
    const contents = Buffer.from(
      `${JSON.stringify({ version: 1, rows: members })}\n`
    );
    return {
      root,
      filename: evidencePath(root),
      contents,
      sha: digest(contents)
    };
  });
}

/** @param {ReturnType<typeof historicalReviewDocuments>} documents */
function verifyInstalledHistoricalReviewResearch(documents) {
  for (const { filename, sha } of documents) {
    const info = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (
      !info?.isFile() ||
      (info.mode & 0o077) !== 0 ||
      digest(fs.readFileSync(filename)) !== sha
    ) {
      throw new Error('installed evidence digest or permissions differ');
    }
  }
}

/**
 * @param {ReturnType<typeof validateHistoricalReviewResearch>} rows
 * @param {Iterable<string>} roots
 * @param {typeof historicalReviewEvidencePath} [evidencePath]
 */
export function installHistoricalReviewResearch(
  rows,
  roots,
  evidencePath = historicalReviewEvidencePath
) {
  const registered = new Set(roots);
  const documents = historicalReviewDocuments(rows, evidencePath);
  if (documents.some(({ root }) => !registered.has(root))) {
    throw new Error('research workspace is unregistered');
  }
  /** @type {Array<{filename: string, temp: string}>} */
  const pending = [];
  try {
    for (const { filename, contents, sha } of documents) {
      const prior = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (
        prior?.isFile() &&
        (prior.mode & 0o077) === 0 &&
        digest(fs.readFileSync(filename)) === sha
      ) {
        continue;
      }
      fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
      const temp = `${filename}.tmp-${randomUUID()}`;
      pending.push({ filename, temp });
      fs.writeFileSync(temp, contents, { flag: 'wx', mode: 0o600 });
      if (digest(fs.readFileSync(temp)) !== sha) {
        throw new Error('staged evidence digest differs');
      }
    }
    for (const { filename, temp } of pending) {
      fs.renameSync(temp, filename);
    }
    verifyInstalledHistoricalReviewResearch(documents);
    return pending.length;
  } finally {
    for (const { temp } of pending) {
      fs.rmSync(temp, { force: true });
    }
  }
}

/** @typedef {{idle_ms: number, deadline: number, advance: () => void}} AuditProgress */

function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

/** @param {AuditProgress} progress */
function remaining(progress) {
  const ms = progress.deadline - monotonicMs();
  if (ms <= 0) {
    throw new DOMException('comparison readback timed out', 'TimeoutError');
  }
  return ms;
}

/** @param {AuditProgress} progress */
function advanceAudit(progress) {
  remaining(progress);
  progress.deadline = monotonicMs() + progress.idle_ms;
  progress.advance();
}

/**
 * @param {string} health_url
 * @param {AuditProgress} [progress]
 */
export async function requestCompareAudit(health_url, progress) {
  const url = new URL('/ws', health_url);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new Promise((resolve, reject) => {
    const id = 'deployment-historical-review';
    const timeout_ms = progress ? remaining(progress) : 90_000;
    // In progress mode the idle timer also covers the handshake. A second
    // timer would turn that same expiry into an ordinary connection failure.
    const socket = new WebSocket(
      url,
      progress ? {} : { handshakeTimeout: 5000 }
    );
    let settled = false;
    let completed = 0;
    const expire = () => {
      const message = 'comparison readback timed out';
      finish(
        progress
          ? new DOMException(message, 'TimeoutError')
          : new Error(message)
      );
    };
    let timer = setTimeout(expire, timeout_ms);

    /**
     * @param {Error|null} error
     * @param {any} [value]
     */
    function finish(error, value) {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.terminate();
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    }

    socket.on('error', () => finish(new Error('comparison connection failed')));
    socket.on('close', () =>
      finish(new Error('comparison connection closed before reply'))
    );
    socket.on('open', () =>
      socket.send(
        JSON.stringify({
          id,
          type: 'get-compare',
          payload: {
            ...HISTORICAL_REVIEW_RANGE,
            historical_review_audit: true,
            ...(progress ? { historical_review_progress: true } : {})
          }
        })
      )
    );
    socket.on('message', (data) => {
      let reply;
      try {
        reply = JSON.parse(data.toString());
      } catch {
        finish(new Error('comparison replied with invalid JSON'));
        return;
      }
      if (settled || reply?.id !== id) {
        return;
      }
      if (progress && monotonicMs() >= progress.deadline) {
        expire();
        return;
      }
      if (progress && reply.ok === true && reply.type === 'compare-progress') {
        if (reply.payload?.completed === completed + 1) {
          try {
            advanceAudit(progress);
            completed++;
            clearTimeout(timer);
            timer = setTimeout(expire, remaining(progress));
          } catch (error) {
            finish(/** @type {Error} */ (error));
          }
        }
        return;
      }
      if (reply.ok !== true || reply.type !== 'compare-snapshot') {
        finish(new Error('comparison did not return a snapshot'));
      } else {
        finish(null, reply.payload);
      }
    });
  });
}

/**
 * @param {ReturnType<typeof validateHistoricalReviewResearch>} rows
 * @param {any} snapshot
 */
export function verifyHistoricalReviewResponse(rows, snapshot) {
  const audit = snapshot?.historical_review_audit;
  if (
    !Array.isArray(snapshot?.tasks) ||
    !Array.isArray(snapshot.warnings) ||
    audit?.preserved !== true ||
    !Array.isArray(audit.rows) ||
    audit.rows.length !== rows.length
  ) {
    throw new Error(
      'comparison audit missing, incomplete or changed preserved fields'
    );
  }
  const results = new Map(
    audit.rows.map((/** @type {any} */ row) => [row.key, row.result])
  );
  const restored = new Map(
    snapshot.tasks
      .filter(
        (/** @type {any} */ task) =>
          task.reviewer_source === 'historical_evidence'
      )
      .map((/** @type {any} */ task) => [
        historicalReviewKey(task.root_dir, task.bead_id),
        task.reviewer
      ])
  );
  let applied = 0;
  /** @type {Array<{row: number, reason: string}>} */
  const exclusions = [];
  for (const [index, row] of rows.entries()) {
    const result = results.get(row.key);
    if (result === 'applied' && restored.get(row.key) === row.reviewer) {
      restored.delete(row.key);
      applied += 1;
    } else if (
      typeof result === 'string' &&
      EXCLUSIONS.has(result) &&
      !restored.has(row.key)
    ) {
      exclusions.push({ row: index + 1, reason: result });
    } else {
      throw new Error(`comparison disagrees with evidence row ${index + 1}`);
    }
  }
  if (restored.size !== 0) {
    throw new Error('comparison restored reviewers outside the evidence');
  }
  return { applied, exclusions };
}

/** @param {string[]} args */
async function main([
  action,
  directory,
  health_url,
  instance,
  idle,
  deadline,
  sequence
]) {
  const rows = validateHistoricalReviewResearch(directory);
  if (action === 'validate') {
    console.log(`review evidence validated: ${rows.length} rows`);
  } else if (action === 'install') {
    let roots;
    try {
      roots = [
        ...getAvailableWorkspaces({ strict: true }),
        ...discoverWorkspaces(getConfig())
      ].map((workspace) => path.resolve(workspace.path));
    } catch {
      throw new Error('workspace registry unreadable');
    }
    console.log(
      `review evidence applied: ${rows.length} rows; changed workspaces=${installHistoricalReviewResearch(rows, roots)}`
    );
  } else if (action === 'check-installed') {
    verifyInstalledHistoricalReviewResearch(
      historicalReviewDocuments(rows, historicalReviewEvidencePath)
    );
  } else if (action === 'readback') {
    let seq = Number(sequence);
    const progress = idle
      ? {
          idle_ms: Number(idle),
          deadline: Number(deadline),
          advance() {
            fs.writeSync(3, `${++seq}\n`);
          }
        }
      : undefined;
    verifyInstalledHistoricalReviewResearch(
      historicalReviewDocuments(rows, historicalReviewEvidencePath)
    );
    const result = verifyHistoricalReviewResponse(
      rows,
      await requestCompareAudit(health_url, progress)
    );
    if (progress) {
      advanceAudit(progress);
    }
    const health = await fetch(health_url, {
      signal: AbortSignal.timeout(progress ? remaining(progress) : 2000)
    }).then((response) => (response.ok ? response.json() : null));
    if (progress) {
      remaining(progress);
    }
    if (health?.runtime?.instance_id !== instance) {
      throw new Error('runtime identity changed during comparison readback');
    }
    const report = progress ? console.error : console.log;
    for (const { row, reason } of result.exclusions) {
      report(`review evidence row ${row} excluded: ${reason}`);
    }
    report(
      `review evidence readback: applied=${result.applied}, excluded=${result.exclusions.length}`
    );
    if (progress) {
      console.log(seq);
    }
  } else {
    throw new Error('unknown evidence action');
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main(process.argv.slice(2)).catch((error) => {
    if (
      process.argv[2] === 'readback' &&
      process.argv[6] &&
      error?.name === 'TimeoutError'
    ) {
      console.error('review evidence: comparison readback timed out');
      process.exitCode = 124;
      return;
    }
    console.error(`review evidence: ${publicReason(error)}`);
    process.exitCode = 1;
  });
}
