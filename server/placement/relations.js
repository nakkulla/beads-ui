/**
 * Pair relations and candidate states of the placement judgment (UI-izba §4.1,
 * §4.5) — a pure projection of facts the decoration already holds plus the
 * cached jev answers. No I/O, no clock: the caller passes everything in.
 *
 * Unfinished blocks edges are authoritative, direct or through beads that are
 * not compared here (UI-ua50). Other pairs keep their raw evidence so clients
 * can switch strategies without another judgment.
 *
 * @import { PlacementRelation, PlacementStatus, PlacementJevChoice, PlacementPreferChoice } from './wire.js'
 */
import { waitReader } from '../../app/utils/placement/lane-order.js';
import {
  normalizeScopePrefix,
  overlapPrefixes
} from '../../app/utils/scope-overlap.js';
import {
  PREFER_CONFIDENCE,
  orientPair,
  placementPairKey,
  projectRelation,
  projectStatus
} from './wire.js';

/**
 * A cached answer or a remembered failure for one pair, as the caller's lookup
 * returns it. Null means neither. An answer without `prefer_choice` reads as
 * no preference.
 *
 * @typedef {{ kind: 'answer', choice: PlacementJevChoice, confidence: number, prefer_choice?: PlacementPreferChoice, prefer_confidence?: number, judged_at: number }|{ kind: 'failed', reason: string }} PairJudgment
 */

/**
 * @typedef {Object} RelationsInput
 * @property {import('./wire.js').PlacementStrategy} [placement_strategy]
 * @property {string[]} candidates - Placeable candidate ids, display order.
 * @property {string[]} members - Waiting entries and lane-occupying lineages.
 * @property {Record<string, string[]>} blocked_by - Direct blocker ids by bead.
 * @property {{ blocker: string, blockee: string }[]} [waits] - Unfinished
 * prerequisites beyond the direct ones, other repositories included.
 * @property {Record<string, string[]>} scopes - Declared scope by bead; a bead
 * whose scope is unknown has no entry.
 * @property {{ blocker: string, blockee: string }[]} lane_edges - `blocks`
 * edges between members of one serial lane.
 * @property {Record<string, string|null|undefined>} digests - Material digest
 * by bead. Undefined while loading the first snapshot or spec, null for
 * confirmed missing material.
 * @property {(a: string, b: string, digest_a: string, digest_b: string) => PairJudgment|null} judgmentFor
 * @property {'unknown'|'present'|'missing'} key_state
 * @property {(item: string) => boolean} [isDirectory] - Whether a declared
 * scope item names a folder; the caller owns the filesystem reading. An item
 * ending in `/` is a folder either way, and without this function every other
 * item is a file.
 */

/**
 * @typedef {Object} RelationsOutput
 * @property {Record<string, PlacementRelation>} relations
 * @property {Record<string, PlacementStatus>} status
 * @property {Array<{ a: string, b: string, overlap?: string[] }>} jev_pairs -
 * Every non-blocking pair with both materials, in small-id orientation; `overlap` is the declared-scope prefixes the two meet
 * on, present only when they do.
 * @property {import('./wire.js').PlacementProgress} progress - Distinct pairs
 * that need jev, each counted once however many candidates share it.
 */

/**
 * The fixed `blocks` relation of a pair, or null when neither waits for the
 * other.
 *
 * @param {string} a
 * @param {string} b
 * @param {(from: string, to: string) => boolean} waitsFor
 * @returns {PlacementRelation|null}
 */
function fixedRelation(a, b, waitsFor) {
  const a_blocks_b = waitsFor(b, a);
  const b_blocks_a = waitsFor(a, b);
  if (a_blocks_b || b_blocks_a) {
    return {
      a,
      b,
      // A blocks cycle orders neither way, so the two cannot run together.
      relation:
        a_blocks_b && b_blocks_a
          ? 'conflict'
          : a_blocks_b
            ? 'a_first'
            : 'b_first',
      source: 'fixed',
      basis: 'blocks',
      confidence: null,
      jev_choice: null,
      judged_at: null
    };
  }
  return null;
}

/**
 * Whether a declared scope item names a folder.
 *
 * @param {string} item
 * @param {RelationsInput} input
 * @returns {boolean}
 */
function isFolderItem(item, input) {
  if (item.endsWith('/')) {
    return true;
  }
  return input.isDirectory ? input.isDirectory(item) : false;
}

/**
 * The FILE items both declared scopes name — equal after normalization and a
 * folder on neither side — sorted; empty when either scope is unknown.
 *
 * @param {string} a
 * @param {string} b
 * @param {RelationsInput} input
 * @returns {string[]}
 */
function sharedFiles(a, b, input) {
  const scope_a = input.scopes[a];
  const scope_b = input.scopes[b];
  if (!Array.isArray(scope_a) || !Array.isArray(scope_b)) {
    return [];
  }
  /** @type {Set<string>} */
  const files = new Set();
  for (const left of scope_a) {
    const normalized = normalizeScopePrefix(left);
    if (normalized.length === 0) {
      continue;
    }
    for (const right of scope_b) {
      if (
        normalizeScopePrefix(right) === normalized &&
        !isFolderItem(left, input) &&
        !isFolderItem(right, input)
      ) {
        files.add(normalized);
      }
    }
  }
  return [...files].sort();
}

/**
 * The relation fields an adopted preference adds (UI-unf5 §3.3): `prefer`
 * names the side better landed first in small-id orientation — the request's
 * A is the pair's `a`, as for `a_first` — and nothing below
 * {@link PREFER_CONFIDENCE} or for `no_preference`.
 *
 * @param {{ prefer_choice?: PlacementPreferChoice, prefer_confidence?: number }} judgment
 * @returns {{ prefer?: 'a'|'b', prefer_confidence?: number }}
 */
function preferFields(judgment) {
  const confidence = judgment.prefer_confidence;
  if (typeof confidence !== 'number' || confidence < PREFER_CONFIDENCE) {
    return {};
  }
  if (judgment.prefer_choice === 'a_better_first') {
    return { prefer: 'a', prefer_confidence: confidence };
  }
  if (judgment.prefer_choice === 'b_better_first') {
    return { prefer: 'b', prefer_confidence: confidence };
  }
  return {};
}

/**
 * The declared-scope prefixes two beads meet on, or an empty list when either
 * scope is unknown.
 *
 * @param {string} a
 * @param {string} b
 * @param {RelationsInput} input
 * @returns {string[]}
 */
function scopeOverlap(a, b, input) {
  const scope_a = input.scopes[a];
  const scope_b = input.scopes[b];
  return Array.isArray(scope_a) && Array.isArray(scope_b)
    ? overlapPrefixes(scope_a, scope_b)
    : [];
}

/**
 * Project the pair relations and every candidate's state.
 *
 * @param {RelationsInput} input
 * @returns {RelationsOutput}
 */
export function placementRelations(input) {
  /** @type {Record<string, PlacementRelation>} */
  const relations = {};
  /** @type {Record<string, PlacementStatus>} */
  const status = {};
  /** @type {Map<string, { a: string, b: string, overlap?: string[] }>} */
  const jev_pairs = new Map();
  /** @type {Map<string, boolean>} Pair key → settled (answered or failed). */
  const progress = new Map();
  const strategy = input.placement_strategy || 'aggressive';
  const waitsFor = waitReader([
    ...(input.waits || []),
    ...Object.entries(input.blocked_by).flatMap(([blockee, blockers]) =>
      blockers.map((blocker) => ({ blocker, blockee }))
    )
  ]);
  const candidate_set = new Set(input.candidates);
  const counterparts = [
    ...input.candidates,
    ...input.members.filter((id) => !candidate_set.has(id))
  ];

  for (const candidate of input.candidates) {
    let total = 0;
    let done = 0;
    let compared = 0;
    let material_missing = false;
    let judging = false;
    let files_pending = false;
    /** @type {{ key: string, reason: string }|null} */
    let first_failure = null;
    for (const other of counterparts) {
      if (other === candidate) {
        continue;
      }
      compared += 1;
      const [a, b] = orientPair(candidate, other);
      const key = placementPairKey(a, b);
      const blocks = fixedRelation(a, b, waitsFor);
      if (blocks) {
        relations[key] = blocks;
        continue;
      }
      const digest_a = input.digests[a];
      const digest_b = input.digests[b];
      const has_material =
        typeof digest_a === 'string' && typeof digest_b === 'string';
      const overlap = scopeOverlap(a, b, input);
      const files = overlap.length ? sharedFiles(a, b, input) : [];
      if (has_material) {
        jev_pairs.set(key, overlap.length > 0 ? { a, b, overlap } : { a, b });
      }
      const judgment = has_material
        ? input.judgmentFor(a, b, digest_a, digest_b)
        : null;
      if (judgment?.kind === 'answer') {
        total += 1;
        done += 1;
        progress.set(key, true);
        relations[key] = projectRelation(
          {
            a,
            b,
            relation: judgment.choice,
            source: 'jev',
            ...(overlap.length > 0 ? { overlap } : {}),
            ...(files.length ? { shared_files: files } : {}),
            confidence: judgment.confidence,
            jev_choice: judgment.choice,
            judged_at: judgment.judged_at,
            ...preferFields(judgment)
          },
          strategy
        );
        continue;
      }
      const reason =
        digest_a === null || digest_b === null
          ? 'material_missing'
          : judgment?.kind === 'failed'
            ? judgment.reason
            : input.key_state === 'missing'
              ? 'key_missing'
              : null;
      if (files.length) {
        relations[key] = {
          a,
          b,
          relation: 'conflict',
          source: 'fixed',
          basis: 'file',
          overlap: files,
          file_fallback: reason || 'judging',
          confidence: null,
          jev_choice: null,
          judged_at: null
        };
        if (has_material || reason === null) {
          progress.set(key, reason !== null);
        }
        if (!reason) {
          total += 1;
          files_pending = true;
        }
        continue;
      }
      total += 1;
      if (!has_material) {
        material_missing = true;
        progress.set(key, false);
        continue;
      }
      progress.set(key, reason !== null);
      if (reason === null) {
        judging = true;
      } else if (first_failure === null || key < first_failure.key) {
        first_failure = { key, reason };
      }
    }
    if (compared === 0) {
      status[candidate] = { state: 'no_counterpart' };
    } else if (total === 0) {
      status[candidate] = { state: 'fixed_only' };
    } else if (first_failure !== null) {
      status[candidate] = {
        state: 'unavailable',
        reason: first_failure.reason,
        done,
        total
      };
    } else if (material_missing || judging) {
      status[candidate] = {
        state: 'pending',
        reason: material_missing ? 'material_missing' : 'judging',
        done,
        total
      };
    } else if (files_pending) {
      status[candidate] = projectStatus(
        { state: 'pending', done, total, only_files_pending: true },
        strategy
      );
    } else {
      status[candidate] = { state: 'ready', done, total };
    }
  }

  // `blocks` order between two waiting or lane-occupying beads, in any
  // lanes (UI-blx2 §3.6): the browser needs them to tell a partner that is
  // another item's prerequisite, which it must not pull into a lane. Fixed
  // relations only — no jev pair, so the states and progress above stay put.
  // An edge inside one serial lane gets `in_lane` from the loop below.
  const members = [
    ...new Set(input.members.filter((id) => !candidate_set.has(id)))
  ];
  for (let left = 0; left < members.length; left += 1) {
    for (let right = left + 1; right < members.length; right += 1) {
      const [a, b] = orientPair(members[left], members[right]);
      const key = placementPairKey(a, b);
      const fixed = relations[key] ? null : fixedRelation(a, b, waitsFor);
      if (fixed) {
        relations[key] = fixed;
      }
    }
  }

  for (const edge of input.lane_edges) {
    if (edge.blocker === edge.blockee) {
      continue;
    }
    const [a, b] = orientPair(edge.blocker, edge.blockee);
    const key = placementPairKey(a, b);
    const existing = relations[key];
    const direction = edge.blocker === a ? 'a_first' : 'b_first';
    if (
      existing &&
      existing.source === 'fixed' &&
      existing.basis === 'blocks'
    ) {
      existing.in_lane = true;
      // Edges both ways are a blocks cycle. Keeping only one direction would
      // let the browser's ordering correct a lane the store leaves alone (a
      // cycle disables the correction), so the pair says `conflict`, which the
      // browser reads back as both edges.
      if (existing.relation !== direction) {
        existing.relation = 'conflict';
      }
      continue;
    }
    relations[key] = {
      a,
      b,
      relation: direction,
      source: 'fixed',
      basis: 'blocks',
      in_lane: true,
      confidence: null,
      jev_choice: null,
      judged_at: null
    };
  }

  return {
    relations,
    status,
    jev_pairs: [...jev_pairs.values()],
    progress: {
      done: [...progress.values()].filter(Boolean).length,
      total: progress.size
    }
  };
}
