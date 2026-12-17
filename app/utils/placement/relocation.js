/**
 * @typedef {{bead_id:string, from:'waiting', lane:string,index:number} |
 * {bead_id:string, from:'running', lane:string,attempt_id:string} |
 * {bead_id:string, from:'new'}} RelocationMember
 * @typedef {{root_dir:string,expected_revision:number,lane:string,members:RelocationMember[],index?:number,shared_spec_version?:number,shared_spec_revision?:string}} Relocation
 * @typedef {{bead_id:string,serial_lane_id?:string|null}} Holder
 * @typedef {{id:string,entries:{bead_id:string}[]}[]} Lanes
 */

/**
 * A live seat may still have a physical row. Only the remaining rows
 * participate in the indices exposed to the caller.
 *
 * @param {Lanes} lanes
 * @param {Holder[]} holders
 */
export function waitingOrders(lanes, holders) {
  const live = new Set(holders.map((h) => h.bead_id));
  return new Map(
    lanes.map(
      ({ id, entries }) =>
        /** @type {const} */ ([
          id,
          entries.map((e) => e.bead_id).filter((key) => !live.has(key))
        ])
    )
  );
}

/** @typedef {{revision:number, lanes:Lanes, running:Holder[], pr_wait:Holder[], attempts:Array<{bead_id:string, attempt_id:string, status:string,kind?:string|null}>}} QueueView */

/** @param {string} root_dir
 * @returns {Promise<QueueView>} */
export async function readRelocationQueue(root_dir) {
  const response = await fetch(
    '/api/worker/queue?' + new URLSearchParams({ root_dir }),
    { cache: 'no-store', signal: AbortSignal.timeout(10000) }
  );
  const snapshot = await response.json();
  if (
    !response.ok ||
    !snapshot.ok ||
    !Number.isSafeInteger(snapshot.revision) ||
    !Array.isArray(snapshot.lanes) ||
    !Array.isArray(snapshot.running) ||
    !Array.isArray(snapshot.pr_wait) ||
    !Array.isArray(snapshot.attempts)
  ) {
    throw new Error('queue_unavailable');
  }
  return snapshot;
}

/** @param {QueueView} snapshot */
export function relocationSources(snapshot) {
  const orders = waitingOrders(snapshot.lanes, [
    ...snapshot.running,
    ...snapshot.pr_wait
  ]);
  /** @type {Map<string, RelocationMember>} */
  const sources = new Map();
  for (const { bead_id, serial_lane_id } of snapshot.running) {
    const active = snapshot.attempts.filter(
      (a) =>
        a.bead_id === bead_id &&
        a.status === 'running' &&
        (a.kind ?? 'implementation') === 'implementation'
    );
    if (
      active.length === 1 &&
      active[0].attempt_id &&
      !snapshot.pr_wait.some((p) => p.bead_id === bead_id)
    ) {
      sources.set(bead_id, {
        bead_id,
        from: 'running',
        lane: serial_lane_id ?? 'parallel',
        attempt_id: active[0].attempt_id
      });
    }
  }
  for (const [lane, ids] of orders) {
    ids.forEach((bead_id, index) =>
      sources.set(bead_id, { bead_id, from: 'waiting', lane, index })
    );
  }
  return { orders, sources };
}

/** A read after an ambiguous POST can establish seats, never authorship.
 *
 * @param {Relocation} request */
export async function sendRelocation(request) {
  let reason = '';
  /** @type {string[]} */
  let related = [];
  let applied = false;
  let unchanged = false;
  let revision = request.expected_revision;
  try {
    const response = await fetch('/api/worker/queue/relocate', {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request)
    });
    if ([404, 405, 501].includes(response.status)) {
      reason = 'unsupported';
    } else {
      const result = await response.json();
      if (Number.isSafeInteger(result.revision)) {
        revision = Math.max(revision, result.revision);
      }
      if (
        !response.ok ||
        result.conflict ||
        result.ok === false ||
        (result.applied === false && !result.unchanged)
      ) {
        reason = result.reason || 'rejected';
        related = Array.isArray(result.bead_ids) ? result.bead_ids : [];
      } else {
        applied = result.applied === true;
        unchanged = result.unchanged === true;
      }
    }
  } catch {
    // No second submission, even after a timeout or a lost response.
  }
  const latest = await readRelocationQueue(request.root_dir).catch(() => null);
  const actual = latest ? relocationSources(latest).sources : null;
  const observed =
    latest &&
    latest.revision >= revision &&
    Object.entries(relocationPlacements(request)).every(([id, expected]) => {
      const seat = actual?.get(id);
      return (
        seat &&
        seat.from !== 'new' &&
        seat.from === expected.state &&
        seat.lane === expected.lane &&
        (seat.from === 'running'
          ? seat.attempt_id === expected.attempt_id
          : seat.index === expected.index)
      );
    });
  return { reason, related, latest, observed, applied, unchanged };
}

/** @param {Relocation} request
 * @returns {Record<string,{state:string,lane:string,index?:number,attempt_id?:string}>} */
export function relocationPlacements(request) {
  let index = request.index ?? 0;
  return Object.fromEntries(
    request.members.map((member) => [
      member.bead_id,
      member.from === 'running'
        ? {
            state: 'running',
            lane: request.lane,
            attempt_id: member.attempt_id
          }
        : { state: 'waiting', lane: request.lane, index: index++ }
    ])
  );
}
