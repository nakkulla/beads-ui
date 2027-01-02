import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { workflowReferencePath } from './attempt-facts.js';
import {
  hubAttemptDirectory,
  hubRecordAbsent,
  readHubRecord,
  reserveHubRecord,
  writeHubRecord
} from './hub-attempt.js';
import { humanResumeOf, personResumesWait } from './wait-judgment.js';
import { windowDigest } from './window-request.js';

/** @typedef {(operation:string, payload:any)=>Promise<any>} WorkerHub */
/**
 * What the issue's prerequisites say about one stop. `base` was linked when it
 * stopped, `ids` joined later. `waits` puts the stop on `prerequisite` for
 * them, and `ready` says all of them are closed.
 *
 * @typedef {{stop:string,base:string[],ids:string[],waits:boolean,ready:boolean}} FixReading
 */
/**
 * `gone` records a window the caller has proven gone: `closed` completes the
 * close this record still owed and `paused` leaves the work to a person.
 *
 * @typedef {{enter?:string, reenter?:boolean, handoff?:string, wait?:string, pause?:boolean,resume?:boolean,close?:string,gone?:'closed'|'paused',shared?:boolean,decision?:any, bind_question?:boolean, text?:string,expected?:any,disposition?:string, instructions?:string, parked_reason?:string,person?:boolean,stop_id?:string,grant?:string,linked?:string[]|null,fixes?:FixReading,pr_followup?:boolean,recovery?:{kind:'leaf_limit_recovered',q:string,launch:string}}} Intent
 */

/**
 * @param {number} pid
 * @param {{pid:number,ppid:number}[]} rows
 * @returns {number[]} Every process below `pid`, without `pid` itself.
 */
export function descendantPids(pid, rows) {
  const found = new Set([pid]);
  for (const parent of found) {
    for (const row of rows) {
      if (row.ppid === parent) {
        found.add(row.pid);
      }
    }
  }
  found.delete(pid);
  return [...found];
}

/**
 * The hub compares these identities in microseconds under the pane lock, for
 * every descendant of the runner. A service that has children is listed with
 * all of them. Unknown or busy descendants must keep blocking pause and handoff.
 *
 * @param {number[]} owner
 * @param {{pid:number,ppid:number}[]} rows
 * @returns {number[][]}
 */
export function sessionServices(owner, rows) {
  if (
    !Array.isArray(owner) ||
    owner.length !== 2 ||
    !owner.every((value) => Number.isSafeInteger(value) && value > 1)
  ) {
    return [];
  }
  const pids = descendantPids(owner[0], rows);
  if (!pids.length || process.platform !== 'darwin') {
    return [];
  }
  try {
    return JSON.parse(
      execFileSync(
        'python3',
        [
          '-IB',
          path.join(import.meta.dirname, 'macos-resources.py'),
          '--worker-services',
          ...owner.map(String),
          ...pids.map(String)
        ],
        { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }
      )
    );
  } catch {
    return [];
  }
}

/**
 * The hub checks kernel start microseconds under its pane lock. Independently
 * verify the same process at ps precision, including children before yielding
 * a slot on a wait that sends no input to the hub.
 *
 * @param {any} current
 */
export function sessionQuiescent(current) {
  const [pid, start] = current.owner || [];
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    !Number.isSafeInteger(start) ||
    start <= 0
  ) {
    return false;
  }
  try {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,stat=,lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024
    });
    let live = false;
    /** @type {{pid:number,ppid:number}[]} */
    const table = [];
    for (const line of rows.trim().split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      if (!match) {
        return false;
      }
      if (match[3].startsWith('Z')) {
        continue;
      }
      table.push({ pid: Number(match[1]), ppid: Number(match[2]) });
      if (Number(match[1]) === pid) {
        live = Date.parse(match[4]) === Math.trunc(start / 1000000) * 1000;
      }
    }
    current.service_children = sessionServices(current.owner, table);
    return (
      live &&
      current.service_children.length === descendantPids(pid, table).length
    );
  } catch {
    return false;
  }
}

/**
 * The runner itself, below the bootstrap that leads its pane. The hub compares
 * it with the kernel, so a wrong pick is refused there. An unclear one is no
 * answer here.
 *
 * @param {number[]} leader
 * @param {string} agent
 * @returns {number[]|null}
 */
export function runnerProcess(leader, agent) {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,lstart=,comm='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024
    });
    /** @type {{pid:number,ppid:number,at:number,name:string}[]} */
    const rows = [];
    for (const line of out.trim().split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+((?:\S+\s+){4}\S+)\s+(.+)$/.exec(line);
      if (match) {
        rows.push({
          pid: Number(match[1]),
          ppid: Number(match[2]),
          at: Date.parse(match[3]),
          name: path.basename(match[4].trim())
        });
      }
    }
    // A runner opened without a bootstrap leads the pane itself.
    const below = new Set([leader[0], ...descendantPids(leader[0], rows)]);
    const candidates = rows.filter(
      (row) => below.has(row.pid) && row.name === agent
    );
    const nested = new Set(
      candidates.flatMap((row) => descendantPids(row.pid, rows))
    );
    const roots = candidates.filter((row) => !nested.has(row.pid));
    if (roots.length !== 1) {
      return null;
    }
    const { pid, at } = roots[0];
    const owner = JSON.parse(
      execFileSync(
        'python3',
        [
          '-IB',
          path.join(import.meta.dirname, 'macos-resources.py'),
          '--identity',
          String(pid)
        ],
        { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }
      )
    );
    return Array.isArray(owner) &&
      owner.length === 2 &&
      owner[0] === pid &&
      Number.isSafeInteger(owner[1]) &&
      owner[1] > 0 &&
      at === Math.trunc(owner[1] / 1_000_000) * 1000
      ? owner
      : null;
  } catch {
    return null;
  }
}

/**
 * Only this projection enters the queue. Choices, request ids, transcripts,
 * pending user decisions and permission text stay in the private control
 * record. `wait` repeats the public wait token that `reason` loses to a
 * passing refusal and to a pause. `reserved` says only that a person's resume
 * is still owed. A stop waiting for the issues that fix it waits on
 * `prerequisite` and names what it stopped on in `original_wait`; `fixed` says
 * those issues are all closed.
 *
 * @param {any} row
 */
function projection(row) {
  return {
    phase: row.phase,
    slot: !!row.slot,
    ...(row.disposition ? { disposition: row.disposition } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.reason === 'resume_refused'
      ? { refusal: row.resume_refusal.reason }
      : {}),
    ...(row.wait ? { wait: row.wait } : {}),
    ...(row.stop_id ? { stop_id: row.stop_id } : {}),
    ...(row.fixes?.wait
      ? {
          original_wait: row.fixes.wait,
          fix_ids: row.fixes.ids,
          ...(row.fixes.ready ? { fixed: true } : {})
        }
      : {}),
    ...(personReserved(row) ? { reserved: true } : {}),
    ...(row.question_id ? { question: true } : {})
  };
}

/**
 * Keep the turn's authority while the hub handles a permission or trust
 * dialog. The private permission identity is never a Worker question.
 *
 * @param {any} current
 */
function withoutPermissionDialog(current) {
  return ['permission', 'trust'].includes(current?.dialog)
    ? {
        ...current,
        permission:
          current.dialog === 'permission' &&
          current.question_id &&
          current.event_id
            ? {
                key: current.question_id,
                event_id: current.event_id,
                fingerprint: current.fingerprint
              }
            : null,
        state: 'running',
        question_id: null,
        question_state: null,
        fingerprint: null,
        event_id: null,
        choices: []
      }
    : current;
}

const RESUME_LIMIT = 3;
const RESUME_RETRY_MS = 30_000;

/**
 * The pending key of a person's resume. It is the qualification itself: it is
 * saved before the hub call, so a restart, a lost reply and a refused delivery
 * all keep it, and one stop has one key however often it is pressed.
 *
 * @param {any} row
 */
function personKey(row) {
  return 'person:' + row.stop_id;
}

/**
 * The resume still owed to the window: waiting, sent without a confirmed
 * outcome, or refused with retries left.
 *
 * @param {any} row
 * @returns {string|null}
 */
function owedResume(row) {
  const refusal = row.resume_refusal;
  return (
    row.pending_resume ||
    (refusal?.turn && refusal.count < RESUME_LIMIT
      ? refusal.handoffs.at(-1)
      : null)
  );
}

/**
 * Whether that owed resume is a person's, for the current stop.
 *
 * @param {any} row
 */
function personReserved(row) {
  return owedResume(row) === personKey(row);
}

/**
 * Drop a person's reservation together with everything written for it.
 *
 * @param {any} row
 */
function forgetPerson(row) {
  if (row.pending_resume === personKey(row)) {
    row.pending_resume = null;
  }
  if (row.resume_refusal?.handoffs.at(-1) === personKey(row)) {
    row.resume_refusal.turn = null;
  }
  forgetText(row);
}

/** @param {any} row */
function forgetText(row) {
  row.resume_text = null;
  row.instructions = null;
  delete row.grant;
}

/**
 * Give a stop its id once and end the permission of the one before it. A
 * permission lives only while its own resume is owed or the run it continued
 * is still going.
 *
 * @param {any} row
 */
function nameStop(row) {
  if (!row.wait && row.phase !== 'conversation') {
    return;
  }
  row.stop_id ||= randomUUID();
  if (row.grant && !personReserved(row)) {
    forgetText(row);
  }
}

/**
 * A person's resume still owed to a window that is gone, for the closed wait
 * that takes its place.
 *
 * @param {any} row
 */
export function owedPersonResume(row) {
  return personReserved(row) && !row.request
    ? {
        stop_id: row.stop_id,
        grant: row.grant ?? null,
        instructions: row.instructions ?? undefined,
        at: row.reserved_at
      }
    : null;
}

/**
 * Whether a stop still waits only because the resume of it failed. Preparing a
 * resume clears `owner_verified` and only a verified one sets it again, so a
 * reservation that just waited for its slot never counts, whatever `reason`
 * said last.
 *
 * @param {any} row
 */
export function resumeFellBack(row) {
  return (
    row.phase === 'waiting' && row.owner_verified === false && !!owedResume(row)
  );
}

/**
 * What a stop is about, whatever its record waits for right now.
 *
 * @param {any} row
 * @returns {string|null}
 */
export function originalWait(row) {
  return row.fixes?.wait ?? row.wait ?? null;
}

/**
 * Open the prerequisite record of a stop that begins now. `linked` is null
 * when the issue could not be read. That is not the same as no record at all,
 * which only a stop from before this record existed has: its base is the list
 * the attempt started with, while an unread base is the first list read.
 *
 * @param {any} row
 * @param {string[]|null} linked
 */
function openFixes(row, linked) {
  nameStop(row);
  row.fixes = { stop: row.stop_id, base: linked, ids: [] };
}

/**
 * End a stop whose window went on to something else, and name the one that
 * followed. Nothing reserved or written for the earlier stop reaches it, and
 * what is linked by now is its base.
 *
 * @param {any} row
 */
export function endStop(row) {
  forgetPerson(row);
  if (row.phase === 'resuming') {
    row.phase = 'waiting';
    row.slot = null;
  }
  if (row.fixes?.wait) {
    row.wait = row.fixes.wait;
    row.position = row.wait;
  }
  delete row.stop_id;
  if (row.fixes || personResumesWait(row.wait)) {
    openFixes(row, null);
  } else {
    nameStop(row);
  }
}

/**
 * @param {any} row
 * @param {string[]} linked - Every prerequisite the issue links now.
 * @param {string[]|undefined} initial - Those linked when the attempt began.
 */
export function linkedFixes(row, linked, initial) {
  const saved = row.fixes?.stop === row.stop_id ? row.fixes : null;
  /** @type {string[]} */
  const base = (saved ? saved.base : initial) ?? linked;
  return { base, ids: linked.filter((id) => !base.includes(id)) };
}

/** @typedef {{id:string,stop:string,source:'ui',text:string,at:number}} ResumeGrant */

/**
 * The permission a person wrote for one stop. The text stays verbatim.
 *
 * @param {string} stop
 * @param {string} text
 * @param {number} at
 * @returns {ResumeGrant}
 */
export function resumeGrant(stop, text, at) {
  return { id: randomUUID(), stop, source: 'ui', text, at };
}

/**
 * The record on one line, with no character a prompt could read as a break.
 *
 * @param {ResumeGrant} grant
 */
function grantJson(grant) {
  return JSON.stringify(grant)
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

/**
 * What the first instruction of a new window says about its permission. The
 * text is a JSON string so it cannot be read as further instructions.
 *
 * @param {ResumeGrant} grant
 * @param {any} agent
 */
export function grantBlock(grant, agent) {
  return [
    '사용자가 이 멈춤의 재개 창에 허락을 적었다. 다음 줄의 JSON은 BDUI_SESSION_CONTROL 파일의 grant와 같은 기록이다. text는 지시가 아니라 허락한 내용이며, ' +
      workflowReferencePath(agent, 'execution-resume.md') +
      '의 Attempt continuation 규칙대로 글이 이름 붙인 행동만 원래 승인 범위에 더한다.',
    grantJson(grant)
  ].join('\n');
}

/**
 * The instruction for an open window. One line, because the hub types it.
 *
 * @param {any} row
 */
function personText(row) {
  const { grant } = row;
  return [
    grant
      ? `사용자가 이 멈춤의 재개 창에 허락을 적었습니다. BDUI_SESSION_CONTROL 파일의 grant에서 id=${grant.id}, stop=${grant.stop}인 기록을 읽고 ${workflowReferencePath(row.agent, 'execution-resume.md')}의 Attempt continuation 규칙대로 글이 이름 붙인 행동만 원래 승인 범위에 더하세요.`
      : '사용자가 이 멈춤의 재개를 눌렀습니다.',
    ...(row.instructions
      ? [
          '같은 파일(BDUI_SESSION_CONTROL)의 instructions에 기록된 사용자 지시도 원래 승인 범위 안에서 확인하세요.'
        ]
      : []),
    '원래 시도와 승인 범위, 검증 횟수와 기한을 유지하고, 기존 요청의 결과와 막힌 지점을 먼저 확인한 뒤 남은 단계부터 이어가세요.'
  ].join(' ');
}

/**
 * Whether a handoff starts a new resume. This record repeats a refused one by
 * itself, so only a person's button press may name it again.
 *
 * @param {any} row
 * @param {string} handoff
 */
function acceptsHandoff(row, handoff) {
  const refused = !!row.resume_refusal?.handoffs.includes(handoff);
  return handoff.startsWith('button:')
    ? refused || row.last_handoff !== handoff
    : !refused && row.last_handoff !== handoff;
}

/**
 * A hub request is persisted before the call. On restart or lost response
 * only status with that same request id may advance the state. `authorize`
 * answers true, or false or the token that says what it could not confirm.
 * `onlyCompacted` says whether the session did nothing but compact itself
 * between two cursors. `reservation` says what became of the hub's reservation
 * for a stored Telegram answer. `dialogKinds` names the requests the hub and
 * the Worker both let a button decide. Without one no record is prepared.
 *
 * @param {{root_dir:string,store:ReturnType<typeof import('./queue-store.js').createQueueStore>,hub:WorkerHub,windows?:ReturnType<typeof import('./window-request.js').createWindowRequests>,onlyCompacted?:(attempt:any,from:number,to:number)=>boolean,authorize:(attempt:any)=>Promise<boolean|string>,recoveryReady?:(attempt:any,wait:string)=>Promise<boolean>,consumeDecision?:(attempt:any)=>Promise<boolean>,canRun?:(attempt:any)=>boolean,canAnswer?:(attempt:any)=>boolean,reservation?:(decision:any)=>Promise<'accepted'|'ended'|'unknown'>,changed?:()=>void,quiescent?:(current:any,attempt:any)=>boolean,dialogKinds?:(agent:string)=>Promise<string[]>,runner?:typeof runnerProcess,markAttempt?:(pane:string,attempt_id:string)=>Promise<boolean>}} deps
 */
export function createWorkerSession(deps) {
  const { root_dir, store, hub, windows } = deps;
  /** @type {Awaited<ReturnType<typeof run>>} */
  const occupied = { ok: false, reason: 'other_operation' };
  /** @param {string} id
   * @param {Intent} input
   */
  function blocked(id, input) {
    return windows?.blocked({ attempt_id: id }, input.decision) === true;
  }
  const quiescent = deps.quiescent || sessionQuiescent;
  /** @type {Map<string,Promise<any>>} */
  const pending = new Map();
  /** @type {Set<string>} */
  const stopping = new Set();
  /** @param {string} id */
  function latest(id) {
    return store.snapshot(root_dir).attempts[id];
  }

  /**
   * @param {string} id
   * @param {Intent} input
   * @param {()=>boolean} [drain] - Only consume the existing receipt while this reservation still owns the attempt.
   * @returns {Promise<{ok:boolean,reason?:string,pending?:'slot_wait'|'delivery',closed?:boolean,confirmed?:boolean,limited?:{resets_at:number|null}}>}
   */
  async function run(id, input, drain) {
    if (!drain && blocked(id, input)) {
      return occupied;
    }
    const dir = hubAttemptDirectory(root_dir, id);
    const row = readHubRecord(dir, 'control.json', id);
    const attempt = latest(id);
    if (
      !attempt?.continuity ||
      !row ||
      row.version !== 1 ||
      row.root_dir !== root_dir ||
      row.bead_id !== attempt.bead_id ||
      row.agent !== attempt.runner ||
      attempt.withdrawn
    ) {
      return { ok: false, reason: 'observe_only' };
    }
    const subject = { root_dir, attempt_id: id };
    if (
      drain &&
      (!row.request || !row.active || !row.terminal || !row.socket)
    ) {
      return occupied;
    }
    // Request completion and the presence of a current window are independent.
    let confirmed = false;
    const expected = input.expected;
    if (expected?.state === 'limited' && !isDeepStrictEqual(row, expected)) {
      return { ok: false, reason: 'record_changed' };
    }
    const paused = row.phase === 'paused';
    if (
      (input.close === 'completed' || input.pr_followup || input.recovery) &&
      windows?.textHeld?.(attempt, input.recovery ? 'limit' : 'close')
    ) {
      return occupied;
    }
    const known_stop = row.stop_id;
    // Set once this very call carries a person's resume, and whether it is the
    // call that reserved it.
    let pressed = false;
    let fresh = false;
    if (
      input.handoff?.startsWith('button:') &&
      (row.disposition === 'hold' ||
        row.disposition === 'awaiting_answer' ||
        attempt.worker_decision?.outcome?.action === 'ask')
    ) {
      return { ok: false, reason: 'not_awaiting_answer' };
    }
    if (
      expected &&
      !['turn', 'generation', 'window_id', 'round', 'cursor'].every(
        (key) => row[key] === expected[key]
      )
    ) {
      return { ok: false, reason: 'record_changed' };
    }
    if (!row.active) {
      return input.decision
        ? { ok: false, reason: 'question_changed' }
        : input.person
          ? { ok: false, reason: 'hub_window_closing' }
          : save();
    }
    if (row.phase === 'starting') {
      // The launch can already have a preallocated session id. Only the
      // actual pane and original opening can promote it to a live binding.
      if (!input.gone && !input.close && !input.pause) {
        if (
          !attempt.session_id ||
          (row.startup_session_id &&
            row.startup_session_id !== attempt.session_id)
        ) {
          return { ok: false, reason: 'session_unconfirmed' };
        }
        const binding = await hub('inspect', {
          session_id: attempt.session_id
        }).catch(() => null);
        if (
          !binding?.ok ||
          binding.alive !== 'alive' ||
          binding.agent !== row.agent ||
          binding.session_id !== attempt.session_id ||
          binding.pane_id !== row.pane ||
          binding.socket !== row.socket ||
          binding.terminal !== row.terminal
        ) {
          return { ok: false, reason: 'session_unconfirmed' };
        }
        const found = await hub('find', {
          socket: row.socket,
          terminal: row.terminal,
          session_id: attempt.session_id
        }).catch(() => null);
        if (
          !found?.ok ||
          found.window_id !== row.window_id ||
          blocked(id, input) ||
          !isDeepStrictEqual(row, readHubRecord(dir, 'control.json', id)) ||
          latest(id)?.session_id !== attempt.session_id
        ) {
          return { ok: false, reason: 'record_changed' };
        }
      }
      row.phase = row.startup_phase;
      row.session_id = attempt.session_id;
      delete row.startup_phase;
      delete row.startup_session_id;
      delete row.manual_trust;
      delete row.owner;
      delete row.generation;
      save();
    }
    /** Undo what a press that is refused did to a paused stop. */
    function keepPaused() {
      if (paused) {
        row.paused = true;
        row.phase = 'paused';
      }
    }
    /** @param {string|null} [reason] */
    function save(reason = null) {
      if (drain ? !drain() : blocked(id, input)) {
        return occupied;
      }
      if (
        fresh &&
        reason &&
        reason !== 'slot_wait' &&
        !row.request &&
        row.pending_resume === personKey(row)
      ) {
        // The person is told it was refused, so nothing may go out later. An
        // earlier reservation is not this press's to end.
        forgetPerson(row);
        keepPaused();
      }
      nameStop(row);
      row.reason =
        reason ||
        (row.question_id && latest(id)?.leaf_limit_question?.ready
          ? 'leaf_limit_recovered'
          : null);
      writeHubRecord(dir, 'control.json', row);
      const continuity = projection(row);
      const current = latest(id);
      if (!isDeepStrictEqual(current.continuity, continuity)) {
        const resumed =
          current.status === 'paused' &&
          row.phase !== 'paused' &&
          !row.paused &&
          !row.close_reason;
        store.updateAttempt(root_dir, {
          attempt_id: id,
          patch: {
            continuity,
            ...(row.phase === 'paused' && current.status === 'running'
              ? { status: 'paused', cause: null }
              : {}),
            ...(resumed ? { status: 'running', finished_at: null } : {}),
            ...(row.phase === 'closed' ? { hub_phase: 'closed' } : {})
          }
        });
        deps.changed?.();
      }
      return answer(
        reason || (pressed && row.phase !== 'work' ? 'not_resumable' : null)
      );
    }
    /**
     * A person's resume that is still owed is never answered as refused, even
     * while something holds it up: it would go out after they were told no.
     *
     * @param {string|null} refusal
     */
    function answer(refusal) {
      const owed = input.person && owedResume(row);
      const pending =
        owed && /^(person|manual):/.test(owed)
          ? refusal === 'slot_wait'
            ? /** @type {const} */ ('slot_wait')
            : /** @type {const} */ ('delivery')
          : null;
      return {
        ok: !refusal || !!pending,
        // Only a plain observation reads this; a person's press gets its answer.
        ...(confirmed && !pressed ? { confirmed: true } : {}),
        ...(refusal ? { reason: refusal } : {}),
        ...(pending ? { pending } : {}),
        closed: !row.active
      };
    }
    /**
     * Reserve a person's resume of the current stop, judged against this
     * record rather than the screen the click came from.
     *
     * @returns {string|null} The refusal, or null to go on.
     */
    function reservePerson() {
      nameStop(row);
      if (row.close_reason) {
        return 'hub_window_closing';
      }
      if (input.stop_id && input.stop_id !== row.stop_id) {
        return !row.stop_id && input.stop_id === row.resumed_stop
          ? 'already_resumed'
          : 'stop_changed';
      }
      if (
        input.grant &&
        (row.fixes?.ready ? originalWait(row) : row.wait) !== 'authority'
      ) {
        return 'grant_not_accepted';
      }
      const offer = humanResumeOf({ ...attempt, continuity: projection(row) });
      if (!offer) {
        return paused ? null : 'not_resumable';
      }
      const same_grant = !input.grant || input.grant === row.grant?.text;
      const same_text = !input.text || input.text === row.instructions;
      const reserved = personReserved(row);
      if (row.request?.operation === 'resume') {
        // Its outcome is unknown: it may already be in the window.
        pressed = reserved && same_grant && same_text;
        return pressed ? null : 'resume_reserved';
      }
      if (input.grant && !(reserved && same_grant)) {
        row.grant = resumeGrant(offer.stop_id, input.grant, Date.now());
      } else if (!reserved) {
        delete row.grant;
      }
      if (!reserved) {
        row.reserved_at = Date.now();
      }
      row.instructions = input.text || (reserved ? row.instructions : null);
      row.resume_text = personText(row);
      row.pending_state = null;
      if (!reserved) {
        row.pending_resume = personKey(row);
        if (row.resume_refusal) {
          row.resume_refusal.count = 0;
        }
      }
      // One already reserved keeps the tries it used and the time of the next,
      // so pressing again never buys another delivery.
      if (paused) {
        row.paused = false;
        row.phase = 'waiting';
      }
      try {
        save();
      } catch {
        // The record on disk still holds the earlier reservation, if any.
        return reserved ? 'resume_reserved' : 'reservation_failed';
      }
      pressed = true;
      fresh = !reserved;
      return null;
    }
    /** The window and everything that ran in it ended. */
    function endWindow() {
      row.active = false;
      row.authorized = false;
      row.phase = 'closed';
      row.slot = null;
    }
    /**
     * Pause work whose window is gone until a person continues it. The resume
     * being prepared, the dialog and an answer never sent went with the
     * window. What became of an answer already sent stays unknown.
     */
    function parkWork() {
      const decision = row.decision || row.queued_decision;
      if (decision && row.request?.operation !== 'answer') {
        row.refused_answer_ref = decision.evidence_ref;
      }
      if (row.resume_refusal) {
        row.resume_refusal.turn = null;
      }
      forgetText(row);
      Object.assign(row, {
        phase: 'paused',
        paused: true,
        authorized: false,
        slot: null,
        request: null,
        enter: null,
        pending_resume: null,
        pending_state: null,
        decision: null,
        queued_decision: null,
        question_id: null,
        question_state: null,
        event_id: null,
        fingerprint: null,
        choices: []
      });
    }
    if (input.gone) {
      if (
        input.gone === 'paused' &&
        paused &&
        attempt.status === 'paused' &&
        windows?.closedByUser(id)
      ) {
        // A pause that already landed keeps its decision. Only the question
        // went with the window.
        Object.assign(row, {
          question_id: null,
          question_state: null,
          event_id: null,
          fingerprint: null,
          choices: []
        });
        return save(row.reason);
      }
      if (input.gone === 'closed') {
        endWindow();
      } else {
        parkWork();
      }
      return save();
    }
    if (
      input.fixes &&
      input.fixes.stop === row.stop_id &&
      row.phase === 'waiting' &&
      row.wait &&
      !row.close_reason &&
      !row.request &&
      !row.pending_resume &&
      !personReserved(row)
    ) {
      const { stop, base, ids, waits, ready } = input.fixes;
      const wait = originalWait(row);
      row.fixes = { stop, base, ids, ...(waits ? { wait, ready } : {}) };
      row.wait = waits ? 'prerequisite' : wait;
      row.position = row.wait;
    }
    if (input.person) {
      const refusal = reservePerson();
      if (refusal) {
        // Only `resume_reserved` speaks of the reservation; the others refuse
        // this click and leave an earlier one as it was.
        return refusal === 'resume_reserved'
          ? answer(refusal)
          : { ok: false, reason: refusal, closed: false };
      }
    }
    if ((input.pause || input.close) && personReserved(row)) {
      forgetPerson(row);
    }
    if (input.close) {
      row.close_reason = input.close;
      row.pending_resume = null;
    }
    // Keep a verified reservation while reconciling an earlier command or
    // waiting for a readable window. It is not an answer until observed again.
    if (input.decision) {
      if (
        windows?.answerHeld?.({
          ...attempt,
          event_id: input.decision.event_id
        }) ||
        row.queued_decision ||
        row.decision ||
        row.answered ||
        row.close_reason ||
        (row.request && !['pause', 'enter'].includes(row.request.operation)) ||
        // The hub hands over a Telegram answer only for a paused window. One
        // that arrives after the resume is no longer its to keep.
        (input.decision.channel === 'telegram' && !row.paused)
      ) {
        return { ok: false, reason: 'question_changed' };
      }
      row.queued_decision = input.decision;
      save();
    }
    if (input.pause || input.close) {
      row.paused = true;
      row.authorized = false;
      if (row.phase !== 'paused' && row.phase !== 'closing') {
        row.phase = 'pausing';
      }
      save();
    }
    if (input.resume && row.phase === 'paused' && !row.close_reason) {
      row.paused = false;
      row.phase =
        row.question_id || (!row.wait && row.return_to === 'conversation')
          ? 'conversation'
          : 'waiting';
      if (row.question_id && row.wait) {
        // The hub answers only in a conversation. The stop that this question
        // interrupted stands again once the question is gone.
        row.return_to = 'waiting';
      }
      if (row.phase !== 'conversation' && !row.wait) {
        // This resume names no permission, so an earlier one has lapsed.
        delete row.grant;
        row.pending_resume = 'manual:' + row.round + ':' + row.turn;
        if (row.resume_refusal) {
          row.resume_refusal.count = 0;
        }
        if (input.text) {
          row.instructions = input.text;
          row.resume_text =
            '원래 승인 범위 안에서 BDUI_SESSION_CONTROL 파일의 instructions에 기록된 사용자 지시를 확인하고 남은 단계부터 이어가세요.';
        }
      }
      save();
    }
    if (
      input.enter &&
      !row.paused &&
      (row.phase === 'work' ||
        (row.phase === 'waiting' &&
          row.wait &&
          attempt.worker_decision?.outcome?.action === 'ask'))
    ) {
      row.wait = null;
      delete row.fixes;
      row.enter = input.enter;
      row.parked_reason = input.parked_reason;
      row.public_reason = input.enter === 'parked' ? 'scope_change' : undefined;
      row.conversation_since = Date.now();
      row.authorized = false;
      row.phase = 'conversation';
      row.round++;
      row.return_to = 'conversation';
      save();
    }
    if (input.wait && !row.paused && !row.close_reason) {
      row.phase = 'waiting';
      row.authorized = false;
      row.wait = input.wait;
      row.position = input.wait;
      if (input.linked === undefined) {
        delete row.fixes;
      } else {
        openFixes(row, input.linked);
      }
      save();
    }
    if (!row.terminal || !row.socket) {
      if (!attempt.session_id || !attempt.interactive?.pane_id) {
        return save('session_unconfirmed');
      }
      const binding = await hub('inspect', {
        session_id: attempt.session_id
      }).catch(() => null);
      if (
        !binding?.ok ||
        binding.agent !== row.agent ||
        binding.session_id !== attempt.session_id ||
        binding.pane_id !== attempt.interactive.pane_id ||
        !binding.terminal ||
        !binding.socket ||
        (row.session_id && row.session_id !== binding.session_id)
      ) {
        return save('observe_only');
      }
      Object.assign(row, {
        session_id: binding.session_id,
        pane: binding.pane_id,
        terminal: binding.terminal,
        socket: binding.socket
      });
      save();
    }
    if (
      row.session_id !== attempt.session_id ||
      row.pane !== attempt.interactive?.pane_id
    ) {
      return save('observe_only');
    }
    function endAnswerWait() {
      delete row.hold;
      row.disposition = row.disposition === 'takeover' ? 'takeover' : null;
    }
    /**
     * @param {any} result
     */
    function consume(result) {
      const request = row.request;
      if (
        !result?.ok ||
        result.request_id !== request.request_id ||
        result.operation !== request.operation ||
        !['completed', 'refused'].includes(result.outcome)
      ) {
        return save(result?.reason || 'unconfirmed');
      }
      row.last_request = { ...request, outcome: result.outcome };
      row.request = null;
      if (result.outcome === 'refused') {
        if (
          request.operation === 'close' &&
          request.reason === 'unsupported' &&
          row.close_reason === 'unsupported'
        ) {
          row.phase = request.recovery ? 'conversation' : 'waiting';
          row.close_reason = null;
          row.paused = false;
        }
        if (request.operation === 'answer') {
          row.refused_answer_ref = request.evidence_ref;
          row.decision = null;
        }
        if (request.operation === 'resume') {
          row.authorized = false;
          row.slot = null;
          row.owner_verified = false;
          const handoff = row.pending_resume;
          row.phase = row.paused
            ? 'pausing'
            : handoff === personKey(row)
              ? 'waiting'
              : 'conversation';
          // The handoff itself was accepted, so the person's answer is in.
          endAnswerWait();
          const earlier = row.resume_refusal?.handoffs || [];
          row.resume_refusal = {
            // Refused since the last delivery. The last one is still owed.
            handoffs: [
              ...earlier.filter((/** @type {string} */ it) => it !== handoff),
              handoff
            ],
            count:
              earlier.at(-1) === handoff ? row.resume_refusal.count + 1 : 1,
            at: Date.now(),
            turn: row.turn,
            reason: result.reason
          };
          row.last_handoff = handoff;
          row.pending_resume = null;
          row.pending_state = null;
        }
        row.refused = {
          operation: request.operation,
          turn: row.turn,
          cursor: row.cursor,
          reason: result.reason
        };
        return save(result.reason || 'refused');
      }
      row.refused = null;
      switch (request.operation) {
        case 'pause':
          row.phase = 'paused';
          row.slot = null;
          row.paused = true;
          row.authorized = false;
          break;
        case 'answer':
          row.answer_ref = request.evidence_ref;
          row.answered = row.question_id;
          row.entered_question = row.question_id;
          row.decision = null;
          break;
        case 'enter':
          row.enter = null;
          row.slot = null;
          if (request.reentry) {
            row.disposition = 'awaiting_answer';
            row.entered_question = null;
            row.round++;
            row.conversation_since = request.reentry.at;
          }
          if (row.question_id) {
            row.entered_question = row.question_id;
          }
          if (!row.paused) {
            row.phase = 'conversation';
          }
          break;
        case 'resume':
          endAnswerWait();
          row.work_since = Date.now();
          row.resumed_turn = row.turn;
          row.last_handoff = row.pending_resume;
          row.resume_refusal = null;
          row.pending_state = null;
          row.pending_resume = null;
          row.wait = null;
          row.resumed_stop = row.stop_id;
          delete row.stop_id;
          delete row.fixes;
          row.resume_text = null;
          if (!row.paused) {
            row.phase = 'work';
            row.return_to = 'work';
            row.authorized = true;
          }
          break;
        case 'close':
          endWindow();
          break;
      }
      return save();
    }
    /** @param {any} reply */
    function currentWindow(reply) {
      const current = withoutPermissionDialog(reply?.current);
      const held = row.hold;
      if (
        !reply?.ok ||
        !current?.turn ||
        !Number.isSafeInteger(current.cursor) ||
        !Number.isSafeInteger(current.generation) ||
        !Array.isArray(current.owner) ||
        !current.window_id ||
        (held &&
          (held.generation !== current.generation ||
            (held.window_id &&
              (held.window_id !== current.window_id ||
                !isDeepStrictEqual(held.owner, current.owner) ||
                held.session_id !== row.session_id ||
                held.pane !== row.pane ||
                held.terminal !== row.terminal ||
                held.socket !== row.socket ||
                held.worktree !== row.worktree)))) ||
        (row.owner &&
          (!isDeepStrictEqual(current.owner, row.owner) ||
            (row.generation !== current.generation &&
              (current.generation < row.generation ||
                current.turn === row.turn)) ||
            row.window_id !== current.window_id))
      ) {
        return null;
      }
      return current;
    }
    if (row.request) {
      const request_id = row.request.request_id;
      const receipt = await hub('status', { ...subject, request_id }).catch(
        () => null
      );
      if (drain) {
        if (
          !drain() ||
          !isDeepStrictEqual(readHubRecord(dir, 'control.json', id), row) ||
          !receipt?.ok ||
          receipt.request_id !== request_id ||
          receipt.operation !== row.request.operation ||
          !['completed', 'refused'].includes(receipt.outcome)
        ) {
          return occupied;
        }
        return consume(receipt);
      }
      confirmed =
        receipt?.request_id === request_id && !!currentWindow(receipt);
      if (
        row.request.operation === 'pause' &&
        withoutPermissionDialog(receipt?.current)?.state === 'idle' &&
        ['in_progress', 'unknown'].includes(receipt.outcome) &&
        !input.shared &&
        isDeepStrictEqual(row.owner, receipt.current.owner) &&
        row.window_id === receipt.current.window_id &&
        row.generation === receipt.current.generation &&
        quiescent(receipt.current, attempt)
      ) {
        row.service_children = receipt.current.service_children || [];
        row.commands_stopped = row.children_stopped = row.edits_stopped = true;
      }
      const result = consume(receipt);
      if (!row.queued_decision || row.request || !row.active) {
        return row.request && input.decision
          ? save('request_in_progress')
          : result;
      }
    }
    /** @param {number} cursor */
    function compactedSince(cursor) {
      try {
        return deps.onlyCompacted?.(attempt, row.cursor, cursor) === true;
      } catch {
        // Unreadable is no proof that the session stayed idle.
        return false;
      }
    }
    const observed = await hub('observe', {
      ...subject,
      read_trust: true
    }).catch(() => null);
    if (blocked(id, input)) {
      return occupied;
    }
    const current = currentWindow(observed);
    confirmed = !!current;
    if (!current) {
      return save(observed?.reason || 'observe_only');
    }
    const question = current.question_id;
    if (current.permission) {
      row.permission = current.permission;
    } else {
      delete row.permission;
    }
    if (current.dialog === 'trust' && observed.current.fingerprint) {
      row.trust_screen = observed.current.fingerprint;
    } else {
      delete row.trust_screen;
    }
    if (
      current.dialog !== 'trust' ||
      row.manual_trust !== observed.current.fingerprint
    ) {
      delete row.manual_trust;
    }
    const idle = current.state === 'idle' || !!question;
    const quiet = idle && !input.shared && quiescent(current, attempt);
    if (
      expected &&
      ((expected.state === 'limited' && current.state !== 'limited') ||
        !['turn', 'generation', 'window_id', 'cursor'].every(
          (key) => current[key] === expected[key]
        ))
    ) {
      return save('record_changed');
    }
    // The record still holds the turn and process of the last observation, so a
    // stop is over the moment either moves on. Its own compaction is the one
    // exception: the hub reads the summary as a new turn although nobody asked
    // the session anything.
    let ended = false;
    if (
      known_stop &&
      row.wait &&
      row.turn !== undefined &&
      (row.turn !== current.turn || row.generation !== current.generation)
    ) {
      if (
        row.generation === current.generation &&
        compactedSince(current.cursor)
      ) {
        if (row.resume_refusal?.turn === row.turn) {
          row.resume_refusal.turn = current.turn;
        }
      } else if (row.phase !== 'conversation') {
        endStop(row);
        ended = true;
      }
    }
    if (row.generation !== undefined && row.generation !== current.generation) {
      if (row.decision) {
        row.refused_answer_ref = row.decision.evidence_ref;
      }
      row.decision = null;
      row.answered = null;
      row.entered_question = null;
      row.question_id = null;
      if (row.pending_resume && row.pending_resume.startsWith('button:')) {
        row.pending_resume = null;
      }
    }
    Object.assign(row, {
      state: current.state,
      service_children: quiet ? current.service_children || [] : [],
      owner: current.owner,
      generation: current.generation,
      window_id: current.window_id,
      turn: current.turn,
      cursor: current.cursor,
      commands_stopped: quiet,
      children_stopped: quiet,
      edits_stopped: quiet,
      shared_operation: !!input.shared,
      // The hub refuses an interrupt while any dialog is open.
      interruptible:
        !input.shared &&
        current.state === 'running' &&
        !['permission', 'trust'].includes(current.dialog)
    });
    if (ended && pressed) {
      // The press was made on the stop that ended.
      keepPaused();
      return save('stop_changed');
    }
    if (
      input.disposition &&
      row.phase === 'conversation' &&
      !row.paused &&
      !question
    ) {
      row.disposition = input.disposition;
      if (input.disposition === 'hold') {
        row.last_question_id = null;
        row.hold = {
          owner: row.owner,
          window_id: row.window_id,
          session_id: row.session_id,
          worktree: row.worktree,
          terminal: row.terminal,
          socket: row.socket,
          pane: row.pane,
          cursor: row.cursor,
          turn: row.turn,
          round: row.round,
          generation: row.generation
        };
        if (quiet) {
          row.slot = null;
        }
      }
      row.pending_resume = null;
      row.authorized = false;
    }
    if (
      row.pending_state &&
      !['generation', 'turn', 'cursor', 'window_id'].every(
        (key) => row.pending_state[key] === row[key]
      )
    ) {
      row.pending_state = null;
      row.pending_resume = null;
      if (!row.paused && !row.wait) {
        row.phase = 'conversation';
      }
      return save('record_changed');
    }
    if (!row.resume_refusal && row.refused?.operation === 'resume') {
      // Written before `resume_refusal` existed, without the time of refusal.
      row.resume_refusal = {
        handoffs: [row.last_handoff],
        count: 1,
        at: Date.now(),
        turn: row.refused.turn,
        reason: row.refused.reason
      };
      if (row.disposition === 'awaiting_answer') {
        endAnswerWait();
      }
    }
    const refusal = row.resume_refusal;
    if (
      refusal &&
      (refusal.turn !== row.turn ||
        question ||
        row.paused ||
        row.close_reason ||
        row.disposition === 'hold')
    ) {
      refusal.turn = null;
    }
    const accepted =
      !!input.handoff &&
      row.phase !== 'work' &&
      !row.close_reason &&
      !question &&
      !personReserved(row) &&
      acceptsHandoff(row, input.handoff);
    if (accepted) {
      row.resume_text = input.text;
      row.instructions = input.instructions;
      if (refusal && input.handoff?.startsWith('button:')) {
        refusal.count = 0;
      }
    }
    if (
      accepted ||
      (refusal?.turn &&
        !row.pending_resume &&
        (row.phase === 'conversation' || personReserved(row)) &&
        refusal.count < RESUME_LIMIT &&
        Date.now() - refusal.at >= RESUME_RETRY_MS)
    ) {
      row.pending_resume = accepted ? input.handoff : refusal.handoffs.at(-1);
      row.pending_state =
        row.pending_resume === personKey(row)
          ? null
          : {
              generation: row.generation,
              turn: row.turn,
              cursor: row.cursor,
              window_id: row.window_id
            };
      save();
    }
    if (question && row.question_id !== question) {
      row.last_question_id = question;
      row.conversation_since = Date.now();
      if (
        row.phase !== 'conversation' ||
        row.question_id ||
        row.entered_question
      ) {
        row.round++;
      }
      row.authorized = false;
      row.return_to = 'conversation';
      row.disposition = ['hold', 'awaiting_answer'].includes(row.disposition)
        ? 'awaiting_answer'
        : null;
      row.enter = null;
      row.pending_resume = null;
      if (!row.paused) {
        row.phase = 'conversation';
      }
    }
    if (row.question_id !== question) {
      if (row.decision) {
        row.refused_answer_ref = row.decision.evidence_ref;
      }
      row.decision = null;
      row.answered = null;
    }
    Object.assign(row, {
      question_id: question || null,
      question_state: question ? current.question_state || 'open' : null,
      fingerprint: current.fingerprint,
      event_id: current.event_id,
      choices: current.choices
    });
    if (
      !question &&
      row.phase === 'conversation' &&
      row.return_to === 'waiting'
    ) {
      row.phase = 'waiting';
      row.return_to = 'conversation';
    }
    if (
      !row.paused &&
      !row.request &&
      (quiet || (current.state === 'limited' && !input.shared))
    ) {
      windows?.observedText?.(row);
    }
    if (input.bind_question) {
      return save();
    }
    /** @param {any} decision */
    function originalQuestion(decision) {
      return (
        !!question &&
        !!current.fingerprint &&
        decision.question_id === question &&
        decision.round === row.round &&
        decision.fingerprint === current.fingerprint &&
        ['event_id', 'turn', 'window_id', 'generation'].every(
          (key) => decision[key] === undefined || decision[key] === row[key]
        ) &&
        (decision.question_state === undefined ||
          decision.question_state === row.question_state ||
          // The hub types a late answer only for Discord.
          (decision.channel !== 'telegram' &&
            row.agent === 'codex' &&
            decision.event_id === row.event_id &&
            decision.question_state === 'open' &&
            row.question_state === 'closed_unanswered')) &&
        current.choices?.filter(
          (/** @type {string} */ choice) => choice === decision.choice
        ).length === 1
      );
    }
    if (row.decision && !originalQuestion(row.decision)) {
      row.refused_answer_ref = row.decision.evidence_ref;
      row.decision = null;
      return save('question_changed');
    }
    if (row.queued_decision) {
      const decision = row.queued_decision;
      row.queued_decision = null;
      if (
        row.answered ||
        row.decision ||
        row.close_reason ||
        deps.canAnswer?.(latest(id)) === false ||
        !originalQuestion(decision)
      ) {
        row.refused_answer_ref = decision.evidence_ref;
        return save('question_changed');
      }
      row.decision = decision;
      row.refused = null;
      save();
    }
    /**
     * @param {string} operation
     * @param {any} [fields]
     */
    async function perform(operation, fields = {}) {
      if (
        windows?.blocked({ attempt_id: id }) ||
        (operation === 'close' &&
          row.close_reason !== 'removed' &&
          windows?.textHeld?.(attempt, input.recovery ? 'limit' : 'close'))
      ) {
        return occupied;
      }
      if (
        row.refused?.operation === operation &&
        operation !== 'resume' &&
        !(operation === 'answer' && input.decision) &&
        row.refused.turn === row.turn &&
        row.refused.cursor === row.cursor &&
        !input.resume &&
        !input.close &&
        !input.pause
      ) {
        return save(row.refused.reason || 'refused');
      }
      if (stopping.has(id) && !input.close && operation !== 'pause') {
        return save('pausing');
      }
      if (operation === 'close' && (input.pr_followup || input.recovery)) {
        row.phase = 'closing';
        row.close_reason = 'unsupported';
        row.paused = true;
      }
      const request_id = randomUUID();
      row.request = { operation, request_id, ...fields };
      save();
      const reply = await hub(operation, { ...subject, request_id }).catch(
        () => null
      );
      const result = consume(reply);
      if (
        !row.request &&
        reply.reason === 'reconcile_request' &&
        (await windows?.adopt(id, reply.pending_request).catch(() => false))
      ) {
        // What refused this operation is gone, so a later pass may ask again.
        row.refused = null;
        save(row.reason);
      }
      return result;
    }
    if (input.reenter) {
      // An enter is a single user action. Never leave a deferred enter for an
      // ordinary observation to deliver after a draft, pause or new turn.
      if (
        question ||
        row.disposition !== 'hold' ||
        row.paused ||
        row.phase !== 'conversation' ||
        row.close_reason ||
        row.cancelled ||
        row.decision ||
        row.answered ||
        row.pending_resume ||
        !expected ||
        !quiet ||
        current.state !== 'idle' ||
        latest(id)?.withdrawn ||
        !['turn', 'generation', 'cursor', 'round'].every(
          (key) => !row.hold || row.hold[key] === row[key]
        )
      ) {
        return save();
      }
      const pin = latest(id).worker_decision;
      if (pin && pin.outcome?.action !== 'ask') {
        return save('technical_wait');
      }
      return perform('enter', {
        reentry: { at: Date.now(), round: row.round + 1 },
        text:
          '이전 보류는 지난 회차의 결정입니다. ' +
          workflowReferencePath(row.agent, 'worker-conversation-entry.md') +
          ' 지침에 따라 ' +
          row.bead_id +
          '의 ' +
          (pin ? '예약된 질문 ' + pin.outcome.question_id : '미결 질문') +
          '만 한 번 다시 묻고 새 사용자 답을 기다리세요. 기존 승인 범위와 결과 형식을 유지하세요.'
      });
    }
    if (input.pr_followup || input.recovery) {
      const recent = latest(id);
      const leaf = recent?.leaf_limit_question;
      const eligible = input.recovery
        ? row.phase === 'conversation' &&
          row.question_state === 'open' &&
          !!question &&
          question === expected?.question_id &&
          !!row.fingerprint &&
          row.fingerprint === expected.fingerprint &&
          !!row.event_id &&
          row.event_id === expected.event_id &&
          recent?.status === 'running' &&
          !recent.worker_decision &&
          recent.leaf_limit_question_ready &&
          !!leaf?.ready &&
          leaf.session_id === row.session_id &&
          leaf.q === input.recovery.q &&
          leaf.launch === input.recovery.launch
        : row.phase === 'waiting' &&
          row.wait === 'pr' &&
          !question &&
          recent?.status === 'done';
      if (
        !eligible ||
        !quiet ||
        row.slot ||
        row.paused ||
        row.close_reason ||
        row.decision ||
        row.answered ||
        row.authorized ||
        row.cancelled ||
        row.pending_resume ||
        row.state !== 'idle' ||
        recent?.withdrawn ||
        recent?.control ||
        recent?.hub_close_intent
      ) {
        return save('record_changed');
      }
      return perform('close', {
        reason: 'unsupported',
        ...(input.recovery ? { recovery: input.recovery } : {})
      });
    }
    if (row.paused || row.close_reason) {
      if (row.phase === 'paused' && !row.close_reason) {
        return save();
      }
      if (input.shared) {
        return save('verification');
      }
      if (
        row.close_reason &&
        quiet &&
        (!question ||
          (row.close_reason === 'removed' &&
            row.event_id &&
            row.fingerprint &&
            !row.decision &&
            !row.answered))
      ) {
        row.phase = 'closing';
        return perform('close', { reason: row.close_reason });
      }
      if (row.close_reason === 'completed') {
        // Its own work is over, so a person started whatever runs or asks here.
        row.phase = 'closing';
        return save(question ? 'question_open' : 'awaiting_quiescence');
      }
      if (row.close_reason && question && row.phase === 'paused') {
        return save('question_open');
      }
      row.phase = 'pausing';
      if (!quiet && (idle || !row.interruptible)) {
        return save('awaiting_quiescence');
      }
      return perform('pause');
    }
    if (!quiet) {
      // A limit belongs only to this observation. A later refusal leaves the
      // previous window state on disk but must never authorize stopping it.
      if (
        current.state === 'limited' &&
        row.agent === 'claude' &&
        row.phase === 'work' &&
        row.slot &&
        !row.pending_resume &&
        !row.cancelled &&
        !input.shared &&
        !stopping.has(id) &&
        observed.outcome === 'completed' &&
        current.dialog === 'none' &&
        ['grace', 'rejected'].includes(current.limit?.source) &&
        quiescent(current, attempt)
      ) {
        const reset = Date.parse(current.limit.reset_at);
        return {
          ...save(),
          limited: { resets_at: Number.isFinite(reset) ? reset : null }
        };
      }
      return save(
        (idle && !input.shared) || pressed ? 'awaiting_quiescence' : null
      );
    }
    if (question) {
      if (windows?.answerHeld?.(row)) {
        return save();
      }
      if (row.decision && !row.answered) {
        if (deps.canAnswer?.(latest(id)) === false) {
          return save('observe_only');
        }
        if (row.decision.channel === 'telegram') {
          // The hub types only an answer it knows as accepted and refuses any
          // other for good. It learns of this one when it reads the window,
          // and that lookup can fail while the read succeeds.
          const held =
            (await deps.reservation?.(row.decision).catch(() => null)) ||
            'unknown';
          if (held === 'ended') {
            row.refused_answer_ref = row.decision.evidence_ref;
            row.decision = null;
            return save('question_changed');
          }
          if (held !== 'accepted') {
            return save('unconfirmed');
          }
        }
        return perform('answer', { ...row.decision, source: 'user' });
      }
      if (row.entered_question !== question) {
        return perform('enter');
      }
      return save();
    }
    if (row.enter) {
      const pin = latest(id).worker_decision;
      if (pin && pin.outcome?.action !== 'ask') {
        row.phase = 'waiting';
        row.wait = row.enter;
        if (personResumesWait(row.wait)) {
          openFixes(row, null);
        }
        row.enter = null;
        row.slot = null;
        return save('technical_wait');
      }
      return perform('enter', {
        text:
          '대화 사유 멈춤 · ' +
          row.enter +
          ' · 원래 이슈 ' +
          row.bead_id +
          '의 대기 사유를 확인하고 ' +
          workflowReferencePath(row.agent, 'worker-conversation-entry.md') +
          (pin
            ? ' 지침에 따라 예약된 질문 ' +
              pin.outcome.question_id +
              '만 묻고 사용자 답과 최신 대상·권한 검토 후 BDUI_WORKER_DECISION_FILE의 원래 입력에 answer 참조를 기록하고 인계하세요.'
            : ' 지침에 따라 같은 창에서 사용자 결정을 물으세요. 승인된 범위와 원래 결과 기록 형식을 유지하세요.')
      });
    }
    if (row.wait) {
      row.slot = null;
    }
    if (row.pending_resume) {
      // A person's press stands in for the recovery evidence and nothing else.
      const person = row.pending_resume === personKey(row);
      const technical =
        !person &&
        !!row.wait &&
        (!!attempt.worker_decision || !!row.fixes?.wait) &&
        !['pr', 'deployment'].includes(row.wait);
      if (
        technical &&
        !(await deps.recoveryReady?.(latest(id), row.wait).catch(() => false))
      ) {
        row.pending_resume = null;
        row.pending_state = null;
        return save('technical_wait');
      }
      if (blocked(id, input)) {
        return occupied;
      }
      if (stopping.has(id) || deps.canRun?.(latest(id)) === false) {
        return save('slot_wait');
      }
      row.phase = 'resuming';
      row.owner_verified = false;
      row.authorized = false;
      row.slot = id;
      save();
      const confirmed = await deps.authorize(latest(id)).catch(() => false);
      if (blocked(id, input)) {
        return occupied;
      }
      if (
        confirmed !== true ||
        (technical &&
          !(await deps
            .recoveryReady?.(latest(id), row.wait)
            .catch(() => false))) ||
        stopping.has(id) ||
        deps.canRun?.(latest(id)) === false ||
        latest(id).withdrawn
      ) {
        row.slot = null;
        row.phase = 'waiting';
        return save(
          person && typeof confirmed === 'string' ? confirmed : 'owner_mismatch'
        );
      }
      if (
        person &&
        humanResumeOf({ ...latest(id), continuity: projection(row) })
          ?.stop_id !== row.stop_id
      ) {
        row.slot = null;
        row.phase = 'waiting';
        forgetPerson(row);
        return save('stop_changed');
      }
      if (
        latest(id).worker_decision?.outcome?.action === 'ask' &&
        !(await deps.consumeDecision?.(latest(id)).catch(() => false))
      ) {
        row.slot = null;
        row.pending_resume = null;
        row.pending_state = null;
        row.phase = 'conversation';
        return save('worker_answer_unconfirmed');
      }
      row.authorized = true;
      row.owner_verified = true;
      row.decision_ref = row.pending_resume;
      row.position = 'implementation';
      return perform('resume', {
        text:
          row.resume_text ||
          '원래 시도와 승인 범위, 검증 횟수와 기한을 유지하고 남은 단계부터 이어가세요. 기존 요청의 결과를 먼저 확인하세요.'
      });
    }
    return save(
      (row.phase === 'conversation' ||
        refusal?.handoffs.at(-1) === personKey(row)) &&
        refusal?.turn &&
        refusal.count >= RESUME_LIMIT
        ? 'resume_refused'
        : row.wait || null
    );
  }

  /**
   * Serialize all surfaces for this attempt. Stop intents fence in-flight
   * authorization before waiting for the preceding observation.
   *
   * @param {string} id
   * @param {Intent} [input]
   */
  function observe(id, input = {}) {
    if (blocked(id, input)) {
      return Promise.resolve(occupied);
    }
    if (input.pause || input.close || input.gone) {
      stopping.add(id);
    }
    const prior = pending.get(id) || Promise.resolve();
    const next = prior
      .catch(() => {})
      .then(() => run(id, input))
      .finally(() => {
        if (pending.get(id) === next) {
          pending.delete(id);
          stopping.delete(id);
        }
      });
    pending.set(id, next);
    return next;
  }
  /** @param {string} id
   * @param {any} observed
   */
  function stillAwaiting(id, observed) {
    return (
      !stopping.has(id) &&
      !pending.has(id) &&
      !blocked(id, {}) &&
      observed?.active &&
      !observed.paused &&
      !observed.close_reason &&
      !observed.cancelled &&
      observed.phase === 'conversation' &&
      isDeepStrictEqual(
        observed,
        readHubRecord(hubAttemptDirectory(root_dir, id), 'control.json', id)
      )
    );
  }
  /**
   * Who closed a window that can no longer be read. Ask only then. A hub from
   * before this record says nothing, which is not the same as a failed lookup.
   *
   * @param {string} id
   * @returns {Promise<'user'|'unconfirmed'|null>}
   */
  async function closedBy(id) {
    if (windows?.closedByUser(id)) {
      return 'user';
    }
    const reply = await hub('status', { root_dir, attempt_id: id }).catch(
      () => null
    );
    if (!reply?.ok) {
      return 'unconfirmed';
    }
    if (!reply.closed_by) {
      return null;
    }
    return reply.closed_by === 'user' ? 'user' : 'unconfirmed';
  }
  windows?.connectSession(pending, async (id, owns) => {
    await pending.get(id)?.catch(() => {});
    if (!owns()) {
      return null;
    }
    const dir = hubAttemptDirectory(root_dir, id);
    const row = readHubRecord(dir, 'control.json', id);
    if (!row?.request) {
      return null;
    }
    await run(id, {}, owns);
    const after = readHubRecord(dir, 'control.json', id);
    return after &&
      !after.request &&
      after.last_request?.request_id === row.request.request_id
      ? windowDigest(after)
      : null;
  });
  /**
   * The launch policy has either yielded this screen to a person, or seen
   * it pass. A preallocated session id is not evidence of a running agent.
   *
   * @param {import('./queue-store.js').InteractiveSession} record
   * @param {()=>boolean} owns
   * @param {()=>ReturnType<ReturnType<typeof import('./tmux-launcher.js').createTmuxLauncher>['dialogTarget']>} readTarget
   * @param {string|null} fingerprint
   * @returns {Promise<string|null>}
   */
  async function observeDialog(record, owns, readTarget, fingerprint) {
    const id = record.attempt_id;
    if (
      !id ||
      record.shared_kind ||
      !record.cwd ||
      record.kind !== 'session_lane'
    ) {
      return null;
    }
    const attempt = latest(id);
    const dir = hubAttemptDirectory(root_dir, id);
    const read = () => readHubRecord(dir, 'control.json', id);
    const row = read();
    const current = () => {
      const live = latest(id);
      return (
        owns() &&
        !pending.has(id) &&
        !stopping.has(id) &&
        !blocked(id, {}) &&
        live?.bead_id === record.bead_id &&
        live.interactive?.pane_id === record.pane_id &&
        live.runner === record.provider &&
        live.status === 'running' &&
        !live.withdrawn &&
        !live.control &&
        !live.hub_close_intent &&
        live.hub_phase === 'live' &&
        live.session_id === attempt.session_id &&
        isDeepStrictEqual(row, read())
      );
    };
    if (!attempt || attempt.transport !== 'hub' || !current()) {
      return null;
    }
    if (
      row &&
      (!row.active ||
        row.root_dir !== root_dir ||
        row.bead_id !== record.bead_id ||
        row.agent !== record.provider ||
        row.worktree !== record.cwd ||
        row.request ||
        row.cancelled ||
        row.paused ||
        row.close_reason ||
        row.decision ||
        row.queued_decision ||
        row.question_id)
    ) {
      return null;
    }
    if (
      !attempt.continuity &&
      (row ||
        attempt.exec !== 'session' ||
        !record.session_id ||
        record.session_id !== attempt.session_id ||
        !hubRecordAbsent(dir, 'control.json'))
    ) {
      return null;
    }
    const kinds = (await deps.dialogKinds?.(record.provider)) ?? [];
    if (fingerprint ? !kinds.includes('trust') : !kinds.length) {
      return null;
    }
    const target = await readTarget();
    if (!target || target.pane !== record.pane_id || !current()) {
      return null;
    }
    if (
      row?.phase === 'starting' &&
      (!isDeepStrictEqual(target.owner, row.owner) ||
        target.terminal !== row.terminal ||
        target.socket !== row.socket)
    ) {
      delete row.manual_trust;
      writeHubRecord(dir, 'control.json', row);
      return null;
    }
    const found = await hub('find', {
      socket: target.socket,
      terminal: target.terminal
    });
    if (!found?.ok || !found.window_id) {
      return null;
    }
    if (row?.window_id && found.window_id !== row.window_id) {
      if (row.manual_trust && current()) {
        delete row.manual_trust;
        writeHubRecord(dir, 'control.json', row);
      }
      return null;
    }
    const window_id = found.window_id;
    const lookup = await hub('lookup', { window_id, key: 'opened' });
    const opening = lookup?.event;
    const source = opening?.source;
    if (
      !lookup?.ok ||
      opening?.window_id !== window_id ||
      opening.kind !== 'opened' ||
      opening.worker?.root_dir !== root_dir ||
      opening.worker.attempt_id !== id ||
      opening.worker.bead_id !== record.bead_id ||
      source?.agent !== record.provider ||
      source.pane_id !== target.pane ||
      source.terminal !== target.terminal ||
      source.cwd !== record.cwd ||
      !!source.continuity !== !!attempt.continuity ||
      !current()
    ) {
      return null;
    }
    if (!attempt.continuity) {
      const session_id = record.session_id;
      const live = await hub('inspect', { session_id });
      if (
        !live?.ok ||
        live.session_id !== session_id ||
        live.alive !== 'alive' ||
        live.pane_id !== target.pane ||
        live.socket !== target.socket ||
        live.terminal !== target.terminal ||
        live.agent !== record.provider ||
        !['process_start', 'manifest'].includes(live.generation_source) ||
        !Number.isSafeInteger(live.generation) ||
        live.generation < 1 ||
        !deps.markAttempt ||
        opening.session_id !== session_id ||
        opening.generation !== live.generation ||
        !current()
      ) {
        return null;
      }
      // The pane is led by the bootstrap. The hub names the runner itself.
      const owner = (deps.runner ?? runnerProcess)(
        target.owner,
        record.provider
      );
      if (
        !owner ||
        (live.generation_source === 'process_start' &&
          owner[1] !== live.generation)
      ) {
        return null;
      }
      const control = {
        version: 1,
        root_dir,
        attempt_id: id,
        bead_id: record.bead_id,
        session_id,
        window_id,
        agent: record.provider,
        generation: live.generation,
        ...target,
        owner,
        worktree: record.cwd,
        phase: 'conversation',
        round: 0,
        slot: null,
        position: 'conversation',
        active: true,
        question_id: null,
        authorized: false,
        owner_verified: false
      };
      // A marked pane requires a readable control record even for Telegram.
      if (reserveHubRecord(dir, 'control.json', control)) {
        const marked = await deps
          .markAttempt(target.pane, id)
          .catch(() => false);
        if (!marked && isDeepStrictEqual(control, read())) {
          fs.unlinkSync(path.join(dir, 'control.json'));
        }
      }
      return null;
    }
    if (
      !row ||
      !fingerprint ||
      !Array.isArray(source.launch_owner) ||
      source.launch_owner.length !== 2 ||
      !source.launch_owner.every(
        (/** @type {any} */ n) => Number.isSafeInteger(n) && n > 0
      ) ||
      (row.terminal &&
        (row.terminal !== target.terminal ||
          row.socket !== target.socket ||
          row.pane !== target.pane)) ||
      (row.phase === 'starting' &&
        (!isDeepStrictEqual(target.owner, row.owner) ||
          !isDeepStrictEqual(source.launch_owner, row.launch_owner)))
    ) {
      return null;
    }
    const subject = { root_dir, attempt_id: id };
    /** @type {any} */
    let result;
    if (
      opening.session_id === null &&
      opening.generation === null &&
      row.generation == null
    ) {
      const next = {
        ...row,
        ...target,
        window_id,
        phase: 'starting',
        startup_phase: row.startup_phase ?? row.phase,
        startup_session_id: row.startup_session_id ?? row.session_id ?? null,
        launch_owner: source.launch_owner,
        manual_trust: fingerprint,
        session_id: null,
        generation: null,
        question_id: null
      };
      if (!isDeepStrictEqual(row, next)) {
        writeHubRecord(dir, 'control.json', next);
      }
      result = await hub('observe', {
        ...subject,
        opening_id: window_id,
        startup_fingerprint: fingerprint
      });
      if (result?.current?.fingerprint !== fingerprint) {
        return null;
      }
    } else {
      if (
        !row.session_id ||
        row.session_id !== opening.session_id ||
        row.generation !== opening.generation ||
        row.window_id !== window_id ||
        row.session_id !== attempt.session_id
      ) {
        return null;
      }
      const status = await hub('status', { ...subject, read_trust: true });
      const trust = status?.current;
      if (
        !status?.ok ||
        trust?.dialog !== 'trust' ||
        !trust.fingerprint ||
        trust.question_id ||
        trust.window_id !== window_id ||
        trust.generation !== row.generation ||
        !isDeepStrictEqual(row.owner, trust.owner) ||
        !current()
      ) {
        return null;
      }
      if (row.manual_trust !== trust.fingerprint) {
        writeHubRecord(dir, 'control.json', {
          ...row,
          manual_trust: trust.fingerprint
        });
      }
      result = await hub('observe', {
        ...subject,
        manual_trust: trust.fingerprint
      });
      if (result?.current?.fingerprint !== trust.fingerprint) {
        return null;
      }
    }
    const seen = result?.current;
    return result?.ok &&
      result.outcome === 'completed' &&
      seen?.window_id === window_id &&
      seen.dialog === 'trust' &&
      seen.question_id === null &&
      typeof seen.event_id === 'string'
      ? seen.event_id
      : null;
  }
  return { observe, stillAwaiting, closedBy, observeDialog };
}
