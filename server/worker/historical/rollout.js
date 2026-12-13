import fs from 'node:fs';
import {
  HEAD_BYTES,
  discoverCodexChildFiles,
  readDiscoveredCodexChildRecords
} from '../codex-children/reader.js';
import { rolloutHeadIdentity } from '../codex-children/rollout.js';
import { projectBoundedCodexAttempt } from '../session-observation.js';

/**
 * @typedef {ReturnType<typeof rolloutHeadIdentity>} Identity
 * @typedef {{ file: string, version: string, identity: Identity }} Candidate
 * @typedef {{ linked: Array<[string, string, string]>, candidates: Candidate[] }} Evidence
 * @typedef {{ value: Record<string, any>|null, evidence: Evidence }} HistoricalRollout
 * @typedef {{ sessions_root: string, attempt: any, cached?: HistoricalRollout, candidate_headers?: Candidate[] }} HistoricalInput
 */

/**
 * Verify the selected root and linked files against the current discovery.
 * Unrelated candidate changes need only read their bounded session header.
 *
 * @param {HistoricalInput} input
 * @param {typeof fs} [file_system]
 */
export function readHistoricalRollout(input, file_system = fs) {
  const { attempt, sessions_root, cached } = input;
  const now = Date.now();
  let body_reads = 0;
  let head_reads = 0;

  /** @param {Candidate[]} previous */
  function inspect(previous) {
    const previous_by_file = new Map(previous.map((row) => [row.file, row]));
    /** @type {Map<string, {version: string, mtime: number}>} */
    const versions = new Map();
    /** @type {Candidate[]} */
    const candidates = [];
    let failed = false;

    /** @param {string} file */
    function metadata(file) {
      const earlier = versions.get(file);
      if (earlier) {
        return earlier;
      }
      try {
        const stat = file_system.statSync(file, { bigint: true });
        const version = [
          stat.dev,
          stat.ino,
          stat.size,
          stat.mtimeNs,
          stat.ctimeNs
        ].join(':');
        const mtime =
          Number(stat.mtimeNs / 1_000_000n) +
          Number(stat.mtimeNs % 1_000_000n) / 1e6;
        const entry = { version, mtime };
        versions.set(file, entry);
        return entry;
      } catch (err) {
        failed = true;
        throw err;
      }
    }

    const discovery = discoverCodexChildFiles(
      {
        root_thread_id: attempt.session_id,
        sessions_root,
        started_at: attempt.started_at,
        ended_at: attempt.finished_at,
        now: () => now
      },
      {
        listDirectory(dir) {
          try {
            return file_system.readdirSync(dir);
          } catch (err) {
            if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
              failed = true;
            }
            return [];
          }
        },
        candidateMtime(file) {
          return metadata(file).mtime;
        },
        readIdentity(file) {
          const { version } = metadata(file);
          const earlier = previous_by_file.get(file);
          if (earlier?.version === version) {
            candidates.push(earlier);
            return earlier.identity;
          }
          head_reads += 1;
          const fd = file_system.openSync(file, 'r');
          try {
            const buffer = Buffer.alloc(HEAD_BYTES);
            const size = file_system.readSync(fd, buffer, 0, buffer.length, 0);
            const identity = rolloutHeadIdentity(
              buffer.subarray(0, size).toString('utf8')
            );
            candidates.push({ file, version, identity });
            return identity;
          } finally {
            file_system.closeSync(fd);
          }
        }
      }
    );
    if (failed) {
      throw new Error('Incomplete rollout discovery');
    }
    /** @type {Evidence['linked']} */
    const linked =
      discovery.root_file === null
        ? []
        : [
            { thread_id: attempt.session_id, file: discovery.root_file },
            ...discovery.linked
          ].map(({ thread_id, file }) => [
            thread_id,
            file,
            metadata(file).version
          ]);
    return { discovery, evidence: { linked, candidates } };
  }

  try {
    const before = inspect(
      cached?.evidence.candidates ?? input.candidate_headers ?? []
    );
    const value =
      cached &&
      JSON.stringify(cached.evidence.linked) ===
        JSON.stringify(before.evidence.linked)
        ? cached.value
        : projectBoundedCodexAttempt(
            attempt,
            readDiscoveredCodexChildRecords(
              before.discovery,
              attempt.session_id,
              (file) => {
                body_reads += 1;
                return file_system.readFileSync(file, 'utf8');
              }
            )
          );
    const after = inspect(before.evidence.candidates);
    if (JSON.stringify(before.evidence) === JSON.stringify(after.evidence)) {
      return {
        result: { value, evidence: after.evidence },
        body_reads,
        head_reads
      };
    }
  } catch {
    // An incomplete or changing read cannot establish absence or a reusable result.
  }
  return { result: null, body_reads, head_reads };
}
