import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { observedModelId } from './runner/model-observation.js';

/** @typedef {Record<string,any>} Row */

/** @param {unknown} value */
export function evidenceKey(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * @param {string} file
 * @param {unknown} data
 * @param {boolean} [exclusive]
 */
export async function writePrivateJson(file, data, exclusive = false) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(data) + '\n', {
    mode: 0o600,
    flag: 'wx'
  });
  try {
    if (exclusive) {
      await link(tmp, file);
    } else {
      await rename(tmp, file);
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

/** @param {Row} attempt */
export function executionKey(attempt) {
  return evidenceKey([
    attempt.runner,
    attempt.codex_account ?? null,
    attempt.claude_account ?? null,
    attempt.agy_slot_key ?? null,
    attempt.session_id
  ]);
}

/** @param {Row} receipt */
export function receiptKey(receipt) {
  return evidenceKey([
    receipt?.kind,
    receipt?.actor,
    receipt?.effort,
    receipt?.sha
  ]);
}

/** @type {Map<string,Promise<void>>} */
const writers = new Map();

/**
 * Serialize a late supplement with the original interval. Only an unchanged
 * owner may add evidence, and a shorter transcript cannot remove observations.
 *
 * @param {string} file
 * @param {Row} record
 */
async function persistInterval(file, record) {
  const previous = writers.get(file) ?? Promise.resolve();
  const save = previous
    .catch(() => {})
    .then(async () => {
      const prior = await readFile(file, 'utf8')
        .then((text) => JSON.parse(text))
        .catch((error) => {
          if (error.code !== 'ENOENT') {
            throw error;
          }
          return null;
        });
      if (!prior) {
        await writePrivateJson(file, record, true);
        return;
      }
      if (
        [
          'version',
          'bead_id',
          'attempt_id',
          'execution',
          'receipt',
          'commit',
          'started_at',
          'runner'
        ].some((key) => prior[key] !== record[key]) ||
        prior.finished_at > record.finished_at
      ) {
        return;
      }
      /**
       * @param {Row[]} older
       * @param {Row[]} newer
       */
      function combine(older, newer) {
        return [
          ...new Map(
            [...older, ...newer].map((item) => [JSON.stringify(item), item])
          ).values()
        ];
      }
      const executors = combine(
        prior.implementation.executors,
        record.implementation.executors
      );
      const merged = {
        ...prior,
        finished_at: record.finished_at,
        landed: prior.landed || record.landed,
        responses: combine(prior.responses, record.responses),
        effort: prior.effort ?? record.effort,
        implementation: {
          ...prior.implementation,
          executors,
          efforts: knownEfforts([
            ...(prior.implementation.efforts ?? []),
            ...record.implementation.efforts
          ])
            .map(strength)
            .filter(Boolean),
          reason: executors.length ? null : prior.implementation.reason,
          non_implementation:
            !executors.length &&
            (prior.implementation.non_implementation ||
              record.implementation.non_implementation)
        }
      };
      if (!isDeepStrictEqual(merged, prior)) {
        await writePrivateJson(file, merged);
      }
    });
  writers.set(file, save);
  try {
    await save;
  } finally {
    if (writers.get(file) === save) {
      writers.delete(file);
    }
  }
}

/** @param {unknown} value */
function strength(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,24}$/u.test(value)
    ? value
    : null;
}

/** @param {unknown[]} values */
export function knownEfforts(values) {
  return [
    ...new Set(
      values
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter(Boolean)
    )
  ];
}

/** @param {Row} attempt */
export function roleEvidence(attempt) {
  const implementation = attempt.implementation;
  const execution = executionKey(attempt);
  const executors = (implementation?.executors ?? []).flatMap(
    (/** @type {Row} */ item) => {
      const model = observedModelId(item.model);
      if (
        !model ||
        !['patch', 'command', 'edit', 'write'].includes(item.proof)
      ) {
        return [];
      }
      return [
        {
          model,
          effort: strength(item.effort),
          delegated: item.delegated === true,
          proof: item.proof,
          ...(item.turn ? { turn: evidenceKey(item.turn) } : {}),
          ...(item.execution ? { execution: evidenceKey(item.execution) } : {}),
          ...(Number.isFinite(item.at) ? { at: item.at } : {})
        }
      ];
    }
  );
  return {
    version: 1,
    execution,
    requested_model:
      observedModelId(attempt.requested_model_id) ??
      strength(attempt.requested_model_id),
    requested_effort: attempt.direct_sha ? null : strength(attempt.effort),
    roles: (attempt.usage_legs ?? []).flatMap((/** @type {Row} */ leg) => {
      const role =
        leg.role === 'implementation' || /^impl-/u.test(leg.agent_type ?? '')
          ? 'implementation'
          : leg.role === 'review-consult' &&
              !/spec|plan/iu.test(leg.receipt_id ?? '')
            ? 'implementation_review'
            : null;
      return role
        ? [
            {
              role,
              model: observedModelId(leg.model),
              effort: strength(leg.effort),
              source: 'observation',
              execution: evidenceKey([
                leg.provider,
                leg.receipt_id ?? leg.turn_id ?? null
              ])
            }
          ]
        : [];
    }),
    implementation: {
      executors,
      non_implementation: implementation?.non_implementation === true,
      commands: implementation?.commands ?? [],
      changes: implementation?.commands?.length ? implementation.changes : [],
      commits: implementation?.commits ?? [],
      reason: implementation?.reason ?? null,
      efforts: knownEfforts(implementation?.efforts ?? [])
        .map(strength)
        .filter(Boolean)
    },
    responses: [
      ...(implementation?.responses ?? []),
      ...(attempt.model_observations ?? [])
    ].flatMap((/** @type {Row} */ fact) => {
      const model = observedModelId(fact.model);
      if (!model || !fact.turn_id) {
        return [];
      }
      return [
        {
          model,
          turn: evidenceKey(fact.turn_id),
          role: fact.execution_id ? 'child' : 'orchestrator',
          execution: fact.execution_id
            ? evidenceKey(fact.execution_id)
            : execution,
          source:
            fact.source === 'turn_context'
              ? 'turn_context'
              : fact.source === 'usage'
                ? 'usage'
                : 'response',
          effort: strength(fact.effort),
          at: Number.isFinite(fact.at) ? fact.at : null
        }
      ];
    })
  };
}

/** @param {string} directory */
export function directEvidenceStore(directory) {
  const floor_file = path.join(directory, 'compare-direct-start.json');
  /** @param {string} bead */
  function location(bead) {
    if (!/^[\w.-]+$/u.test(bead) || bead === '.' || bead === '..') {
      throw new Error('invalid_bead');
    }
    return path.join(directory, 'beads', bead, 'direct-observations');
  }
  async function floor() {
    const record = JSON.parse(await readFile(floor_file, 'utf8'));
    if (
      record.version !== 1 ||
      !Number.isSafeInteger(record.start) ||
      record.start < 0
    ) {
      throw new Error('direct_boundary_invalid');
    }
    return record.start;
  }
  return {
    /** @param {number} start */
    async activate(start) {
      if (!Number.isSafeInteger(start) || start < 0) {
        throw new Error('direct_boundary_invalid');
      }
      try {
        return await floor();
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
          throw error;
        }
      }
      try {
        await writePrivateJson(floor_file, { version: 1, start }, true);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') {
          throw error;
        }
      }
      return floor();
    },
    /** @param {Row} attempt */
    async save(attempt) {
      if (!Number.isFinite(attempt.finished_at)) {
        return 'direct_completion_unknown';
      }
      if (
        !Number.isFinite(attempt.started_at) ||
        attempt.started_at >= attempt.finished_at ||
        !attempt.direct_sha ||
        !attempt.session_id
      ) {
        return 'direct_link_missing';
      }
      if (attempt.finished_at < (await floor())) {
        return null;
      }
      const { bead_id, attempt_id, started_at, finished_at, runner } = attempt;
      const file = path.join(
        location(bead_id),
        evidenceKey(attempt_id) + '.json'
      );
      const record = {
        ...roleEvidence(attempt),
        bead_id,
        attempt_id,
        started_at,
        finished_at,
        runner,
        receipt: receiptKey(attempt.receipt_check?.checks?.exec_receipt),
        commit: evidenceKey(attempt.direct_sha),
        effort: strength(attempt.effort),
        landed: attempt.direct_outcome?.kind === 'landed',
        direct: attempt.receipt_check?.checks?.exec_receipt?.kind === 'main'
      };
      await persistInterval(file, record);
      return null;
    },
    /** @param {string} bead */
    async read(bead) {
      const dir = location(bead);
      const names = await readdir(dir).catch((error) => {
        if (error.code === 'ENOENT') {
          return [];
        }
        throw error;
      });
      /** @type {Row[]} */
      const records = [];
      for (const name of names) {
        if (!/^[a-f0-9]{64}\.json$/u.test(name)) {
          continue;
        }
        const record = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
        if (
          record.version === 1 &&
          record.bead_id === bead &&
          name === evidenceKey(record.attempt_id) + '.json'
        ) {
          records.push(record);
        }
      }
      return records;
    }
  };
}
