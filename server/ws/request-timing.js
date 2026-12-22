import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

/**
 * @typedef {{request:number, kind:string, phase:string, offset_ms:number, duration_ms:number, result:string}} Timing
 * @typedef {(event:Timing) => unknown} Observer
 * @typedef {(request:number, phase:string, offset_ms:number) => ((event:Timing) => void)} PhaseObserver
 * @typedef {{request:number, kind:string, received:number, observer:Observer, observePhase?:PhaseObserver, closed:boolean}} Trace
 */

const KINDS = new Set([
  'get-session-defaults',
  'set-session-defaults',
  'get-workspace-accounts',
  'set-workspace-accounts',
  'healthz'
]);
const PHASES = new Set([
  'receive',
  'lane',
  'slot',
  'command',
  'decode',
  'address',
  'submit',
  'version-new',
  'version-join',
  'version-cache',
  'list-new',
  'list-join',
  'list-cache',
  'bd',
  'db',
  'capability',
  'records',
  'worker',
  'runtime'
]);

/** @type {AsyncLocalStorage<Trace>} */
const traces = new AsyncLocalStorage();
/** @type {Observer|null} */
let observer = null;
let sequence = 0;

/**
 * Install an in-process observer. No client can turn it on or choose a sink.
 *
 * @param {Observer} consume
 */
export function observeTimings(consume) {
  observer = consume;
  return () => {
    if (observer === consume) {
      observer = null;
    }
  };
}

export function receivedAt() {
  return observer ? performance.now() : 0;
}

/**
 * @template T
 * @param {string} kind
 * @param {number} received
 * @param {() => T} run
 * @param {PhaseObserver} [observePhase]
 * @returns {T}
 */
export function traceRequest(kind, received, run, observePhase) {
  if (!observer || !KINDS.has(kind)) {
    return run();
  }
  return traces.run(
    {
      request: ++sequence,
      kind,
      received,
      observer,
      observePhase,
      closed: false
    },
    () => {
      startPhase('receive', received)();
      return run();
    }
  );
}

/**
 * @param {string} phase
 * @param {number} [start]
 * @returns {(result?: 'ok'|'error'|'timeout') => void}
 */
export function startPhase(phase, start) {
  const trace = observer && traces.getStore();
  if (!trace || trace.closed || !PHASES.has(phase)) {
    return noop;
  }
  const began = start ?? performance.now();
  const offset_ms = began - trace.received;
  /** @type {ReturnType<PhaseObserver> | undefined} */
  let complete;
  try {
    complete = trace.observePhase?.(trace.request, phase, offset_ms);
  } catch {
    // An optional phase observer may fail before the check even starts.
  }
  return (result = 'ok') => {
    if (trace.closed || observer !== trace.observer) {
      return;
    }
    trace.closed = phase === 'submit';
    const event = {
      request: trace.request,
      kind: trace.kind,
      phase,
      offset_ms,
      duration_ms: performance.now() - began,
      result: result === 'ok' || result === 'timeout' ? result : 'error'
    };
    try {
      complete?.(event);
      Promise.resolve(trace.observer(event)).catch(noop);
    } catch {
      // A failed observer must not affect the request or release of a bd slot.
    }
  };
}

function noop() {}

/**
 * Observe completion without replacing the promise shared by probe callers.
 *
 * @template {{ok:boolean}} T
 * @param {string} phase
 * @param {Promise<T>} promise
 */
export function observeProbe(phase, promise) {
  const finish = startPhase(phase);
  if (finish !== noop) {
    void promise.then(
      (result) => finish(result.ok ? 'ok' : 'error'),
      () => finish('error')
    );
  }
}

/**
 * @param {boolean} ok
 * @param {() => void} submit
 */
export function submitResponse(ok, submit) {
  const finish = startPhase('submit');
  let sent = false;
  try {
    submit();
    sent = true;
  } finally {
    finish(ok && sent ? 'ok' : 'error');
  }
}
