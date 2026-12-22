import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { stateRootDir } from '../worker/state-paths.js';
import { observeTimings } from '../ws/request-timing.js';
import { appendDiagnostic, diagnosticQueue } from './journal.js';

/**
 * @typedef {ReturnType<typeof startHealthDiagnostics>} HealthDiagnostics
 * @typedef {{at_ms:number, mono_ms:number}} Instant
 * @typedef {{once(event:'finish'|'close', listener:()=>void):unknown}} ResponseEvents
 * @typedef {{phase:string, start_ms:number, end_ms:number|null, result:string|null}} Span
 */

const INTERVAL_MS = 250;
const WINDOW_MS = 15000;
const HEADER = 'x-bdui-health-id';

function instant() {
  return { at_ms: Date.now(), mono_ms: Math.round(performance.now()) };
}

function trafficWindow() {
  return {
    received: 0,
    finished: 0,
    closed: 0,
    max_ms: /** @type {number|null} */ (null),
    settings: /** @type {Record<string,{count:number,max_ms:number}>} */ ({})
  };
}

/**
 * @param {{clock?:() => Instant, write?:(line:string)=>Promise<void>}} [options]
 */
export function startHealthDiagnostics(options = {}) {
  const clock = options.clock ?? instant;
  const queue = diagnosticQueue(
    options.write ?? ((line) => appendDiagnostic(stateRootDir(), line))
  );
  const instance = randomUUID();
  let sequence = 0;
  let epoch = 0;
  let last = clock();
  let tick = last;
  let window_start = last;
  let window_epoch = epoch;
  let traffic = trafficWindow();
  /** @type {Set<Instant>} */
  const active = new Set();
  /** @type {Map<string,number>} */
  const links = new Map();

  function now() {
    /** @type {Instant} */
    let time;
    try {
      time = clock();
    } catch {
      epoch++;
      return null;
    }
    const wall = time.at_ms - last.at_ms;
    const elapsed = time.mono_ms - last.mono_ms;
    if (elapsed < 0 || wall < 0 || Math.abs(wall - elapsed) > 5) {
      epoch++;
    }
    last = time;
    return time;
  }

  /**
   * @param {string} event
   * @param {Record<string,unknown>} fields
   * @param {Instant|null} [time]
   */
  function record(event, fields, time = now()) {
    if (!time) {
      return;
    }
    queue.enqueue({
      event,
      instance,
      seq: ++sequence,
      at_ms: time.at_ms,
      mono_ms: time.mono_ms,
      epoch,
      clock_changed: epoch !== window_epoch,
      ...fields
    });
  }

  function sample() {
    const current = now();
    if (!current) {
      return;
    }
    const late_ms = current.mono_ms - tick.mono_ms - INTERVAL_MS;
    if (late_ms >= 1000) {
      record('gap', { due_ms: tick.at_ms + INTERVAL_MS, late_ms }, current);
    }
    tick = current;
    if (current.mono_ms - window_start.mono_ms >= WINDOW_MS) {
      const oldest = active.values().next().value;
      record(
        'traffic',
        {
          start_ms: window_start.at_ms,
          ...traffic,
          active: active.size,
          oldest_ms: oldest ? current.mono_ms - oldest.mono_ms : null
        },
        current
      );
      traffic = trafficWindow();
      window_start = current;
      window_epoch = epoch;
    }
  }

  /** @param {ResponseEvents} response */
  function http(response) {
    const start = now();
    if (!start) {
      return;
    }
    active.add(start);
    traffic.received++;
    response.once('finish', () => {
      if (active.delete(start)) {
        traffic.finished++;
        const end = now();
        if (end && end.mono_ms >= start.mono_ms) {
          traffic.max_ms = Math.max(
            traffic.max_ms ?? 0,
            end.mono_ms - start.mono_ms
          );
        }
      }
    });
    response.once('close', () => {
      if (active.delete(start)) {
        traffic.closed++;
      }
    });
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {number} request
   */
  function correlation(req, request) {
    const values = req.headersDistinct[HEADER];
    if (!values || values.length !== 1 || !/^[0-9a-f]{32}$/.test(values[0])) {
      return { link: null };
    }
    const digest = createHash('sha256').update(values[0]).digest('hex');
    if (links.has(digest)) {
      return { link: null, duplicate_of: links.get(digest) };
    }
    // Bound duplicate detection even for callers unrelated to the watch.
    if (links.size >= 8192) {
      const oldest = links.keys().next();
      if (!oldest.done) {
        links.delete(oldest.value);
      }
    }
    links.set(digest, request);
    return { link: digest };
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {ResponseEvents} res
   * @returns {import('../ws/request-timing.js').PhaseObserver}
   */
  function health(req, res) {
    /** @type {Span[]} */
    const phases = [];
    /** @type {string|null} */
    let link = null;
    let ended = false;
    let after_close = false;
    return (request, phase, offset_ms) => {
      if (phase === 'receive') {
        const match = correlation(req, request);
        link = match.link;
        record('receive', { request, ...match });
        res.once('finish', () => {
          if (!ended) {
            ended = true;
            record('finish', { request, link });
          }
        });
        res.once('close', () => {
          if (!ended) {
            after_close = ended = true;
            record('close', {
              request,
              link,
              phases: phases.map((span) => ({ ...span }))
            });
          }
        });
        return () => {};
      }
      /** @type {Span} */
      const span = {
        phase,
        start_ms: Math.round(offset_ms),
        end_ms: null,
        result: null
      };
      phases.push(span);
      return (event) => {
        span.end_ms = Math.round(event.offset_ms + event.duration_ms);
        span.result = event.result;
        if (phase === 'submit') {
          record('submit', {
            request,
            link,
            result: event.result,
            after_close,
            phases
          });
        }
      };
    };
  }

  const timer = setInterval(sample, INTERVAL_MS);
  timer.unref();
  const detach = observeTimings((event) => {
    if (event.phase !== 'submit' || !event.kind.startsWith('get-')) {
      return;
    }
    const bucket = (traffic.settings[event.kind] ??= { count: 0, max_ms: 0 });
    bucket.count++;
    bucket.max_ms = Math.max(
      bucket.max_ms,
      Math.round(event.offset_ms + event.duration_ms)
    );
  });
  return {
    http,
    health,
    idle: queue.idle,
    stop() {
      clearInterval(timer);
      detach();
    }
  };
}
