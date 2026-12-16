const WINDOW_MS = 300_000;
const GAP_MS = 15_000;

/** @type {Array<{at:number,idle:number}>} */
const samples = [];
/** @type {Set<()=>void>} */
const waiters = new Set();
/** @type {ReturnType<typeof setTimeout>|undefined} */
let expiry;

function reset() {
  clearTimeout(expiry);
  samples.length = 0;
  for (const wake of [...waiters]) {
    wake();
  }
}

/** @param {number} at */
function busy(at) {
  const latest = samples.at(-1);
  if (
    !latest ||
    at < latest.at ||
    at - latest.at >= GAP_MS ||
    latest.at - samples[0].at < WINDOW_MS
  ) {
    return false;
  }
  // The first point proves continuity at the left boundary. Each later
  // idle value measures the interval ending at that sample.
  return (
    samples.slice(1).reduce((sum, point) => sum + point.idle, 0) <
    15 * (samples.length - 1)
  );
}

/**
 * @param {number} at
 * @param {number|null} idle
 */
function sample(at, idle) {
  const last = samples.at(-1);
  if (idle === null || !Number.isFinite(idle) || !Number.isFinite(at)) {
    reset();
    return;
  }
  if (last && (at <= last.at || at - last.at >= GAP_MS)) {
    reset();
  }
  samples.push({ at, idle });
  while (samples.length > 1 && samples[1].at <= at - WINDOW_MS) {
    samples.shift();
  }
  clearTimeout(expiry);
  if (busy(at)) {
    expiry = setTimeout(reset, GAP_MS);
    expiry.unref();
  } else if (waiters.size) {
    for (const wake of [...waiters]) {
      wake();
    }
  }
}

export const cpuStart = { sample, busy, waiters };
