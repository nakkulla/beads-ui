/**
 * @import { ChildProcess } from 'node:child_process'
 * @import { Duplex } from 'node:stream'
 */
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createVerificationQueue } from './verification-queue.js';

/**
 * The host binds all reports, including the two optional batches after the
 * file run, to this process. Only fd 3 carries progress. The Vitest controller
 * uses a separate duplex pipe on fd 4 which its forks do not inherit.
 */
export class VerificationSeats {
  /** @type {Set<string>} */
  pending = new Set();
  /** @type {Set<string>} */
  running = new Set();
  /** @type {Map<string,(file:string)=>void>} */
  waiting = new Map();
  /** @type {Duplex | undefined} */
  channel;
  /** @type {NodeJS.Timeout|undefined} */
  timer;
  seq = 0;
  lost = false;
  stopped = false;
  fixed = false;
  dirty = false;
  tail = Promise.resolve();

  /**
   * @param {(body:string,timeout:number)=>Promise<any>} exchange
   * @param {number} grant
   * @param {number} [deadline]
   */
  constructor(exchange, grant, deadline = Infinity) {
    this.exchange = exchange;
    this.grant = grant;
    this.deadline = deadline;
  }

  get active() {
    return this.seq > 0 && !this.fixed && !this.stopped;
  }

  /** @param {string[]} files */
  open(files) {
    this.pending = new Set(files);
    this.sample();
  }

  /**
   * @param {string} file
   * @param {(file:string)=>void} start
   */
  take(file, start) {
    if (!this.pending.has(file) || this.waiting.has(file)) {
      this.fail();
      return;
    }
    this.waiting.set(file, start);
    this.schedule();
  }

  /** @param {string} file */
  release(file) {
    if (this.running.delete(file) || this.pending.delete(file)) {
      this.waiting.delete(file);
      this.sample();
    }
  }

  sample() {
    this.dirty = true;
    this.schedule();
  }

  // A signal or the idle watchdog stops the whole group. The host reclaims
  // those seats when the group exits, without a speculative completion.
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.waiting.clear();
  }

  fail() {
    if (!this.lost && !this.stopped) {
      this.lost = true;
      console.error('verification-resources: allocation unconfirmed');
      this.channel?.end();
    }
  }

  async report() {
    const seq = ++this.seq;
    const body = JSON.stringify({
      version: 1,
      seq,
      running: [...this.running],
      pending: [...this.pending]
    });
    const until = Math.min(Date.now() + 15000, this.deadline);
    let refused = 0;
    let uncertain = false;
    let backoff = 100;
    while (Date.now() < until && !this.lost && !this.stopped) {
      try {
        const reply = await this.exchange(
          body,
          Math.max(1, until - Date.now())
        );
        if (Date.now() >= until || this.stopped) {
          break;
        }
        if (reply === null && seq === 1 && !uncertain) {
          if (++refused === 2) {
            this.fixed = true;
            return;
          }
        } else if (
          reply?.version === 1 &&
          reply.seq === seq &&
          Number.isSafeInteger(reply.granted) &&
          Number.isSafeInteger(reply.issue_granted) &&
          reply.granted >= 1 &&
          reply.granted <= reply.issue_granted
        ) {
          this.grant = reply.granted;
          return;
        } else {
          uncertain = true;
        }
      } catch {
        uncertain = true;
      }
      await delay(Math.min(backoff, Math.max(0, until - Date.now())));
      backoff = Math.min(1000, backoff * 2);
    }
    this.fail();
  }

  schedule() {
    this.tail = this.tail
      .then(async () => {
        while (!this.lost && !this.stopped) {
          if (this.dirty) {
            this.dirty = false;
            if (!this.fixed) {
              await this.report();
              this.timer?.refresh();
            }
            // A stop during the exchange must be acknowledged before we
            // spend the returned grant on another file.
            continue;
          }
          for (const [file, start] of this.waiting) {
            if (this.running.size >= this.grant) {
              break;
            }
            this.waiting.delete(file);
            this.pending.delete(file);
            this.running.add(file);
            start(file);
            this.dirty = true;
          }
          if (!this.dirty) {
            break;
          }
        }
      })
      .catch(() => this.fail());
  }

  flush() {
    return this.tail;
  }

  /**
   * @param {ChildProcess} child
   * @param {boolean} whole
   * @param {boolean} recheck
   */
  attach(child, whole, recheck) {
    const channel = /** @type {Duplex} */ (child.stdio[4]);
    this.channel = channel;
    const lines = createInterface({ input: channel });
    lines.on('error', () => this.fail());
    lines.on('line', (line) => {
      try {
        const message = JSON.parse(line);
        if (Array.isArray(message.files) && !this.seq && !this.dirty) {
          this.open([
            ...message.files,
            ...(whole ? ['alone'] : []),
            ...(recheck ? ['recheck'] : [])
          ]);
          this.timer = setInterval(() => {
            if (this.pending.size && !this.fixed && !this.lost) {
              this.sample();
            }
          }, 5000);
        } else if (typeof message.take === 'string') {
          this.take(message.take, (file) =>
            channel.write(JSON.stringify(file) + '\n')
          );
        } else if (typeof message.done === 'string') {
          this.release(message.done);
        } else {
          this.fail();
        }
      } catch {
        this.fail();
      }
    });
    channel.on('error', () => this.fail());
  }

  async finishFiles() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.waiting.clear();
    this.channel = undefined;
    if (this.stopped) {
      return;
    }
    if (this.running.size) {
      this.fail();
    }
    for (const file of this.pending) {
      if (file !== 'alone' && file !== 'recheck') {
        this.release(file);
      }
    }
    await this.flush();
  }

  /** @param {'alone'|'recheck'} name */
  async begin(name) {
    if (this.active && !this.running.has(name)) {
      this.take(name, () => {});
      await this.flush();
    }
    return !this.lost && !this.stopped;
  }

  /** @param {'alone'|'recheck'} name */
  async finish(name) {
    if (this.active) {
      this.release(name);
      await this.flush();
    }
  }
}

/**
 * @param {string[]} command
 * @param {number} requested
 */
export async function createSeats(command, requested) {
  const env = process.env;
  const grant = Number(env.VERIFICATION_GRANTED);
  const end = command.indexOf('--');
  if (
    env.VERIFICATION_MODE !== 'auto' ||
    !env.VERIFICATION_GENERATION ||
    !env.VERIFICATION_PARENT ||
    !Number.isSafeInteger(requested) ||
    requested < 2 ||
    !Number.isSafeInteger(grant) ||
    grant < 1 ||
    command[0] !== 'vitest' ||
    command[1] !== 'run' ||
    command
      .slice(2, end < 0 ? undefined : end)
      .some((arg) => ['--watch', '--watch=true', '-w'].includes(arg))
  ) {
    return null;
  }
  const host = createVerificationQueue();
  // Without an answer this run keeps the seats it was started with.
  if (!(await host.supports('seats').catch(() => false))) {
    return null;
  }
  return new VerificationSeats(
    host.allocation,
    grant,
    Number(env.VERIFICATION_DEADLINE_MS ?? Infinity)
  );
}
