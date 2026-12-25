/**
 * @import { PoolOptions, PoolWorker, TestSpecification, Vitest } from 'vitest/node'
 * @typedef {Parameters<PoolWorker['send']>[0]} Request
 */
import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { ForksPoolWorker } from 'vitest/node';

/**
 * @param {string} project
 * @param {string} file
 */
function item(project, file) {
  return JSON.stringify([project, path.relative(process.cwd(), file)]);
}

class Channel {
  /** @type {Map<string,(allowed:boolean)=>void>} */
  waiting = new Map();
  closed = false;
  constructor() {
    this.socket = new Socket({ fd: 4, readable: true, writable: true });
    this.socket.unref();
    const lines = createInterface({ input: this.socket });
    lines.on('line', (line) => {
      const file = JSON.parse(line);
      this.waiting.get(file)?.(true);
      this.waiting.delete(file);
      if (!this.waiting.size) {
        this.socket.unref();
      }
    });
    lines.on('close', () => {
      this.closed = true;
      for (const resolve of this.waiting.values()) {
        resolve(false);
      }
      this.waiting.clear();
      this.socket.unref();
    });
    lines.on('error', () => lines.close());
  }

  /** @param {Record<string,unknown>} message */
  send(message) {
    if (!this.closed) {
      this.socket.write(JSON.stringify(message) + '\n');
    }
  }

  /**
   * @param {string} file
   * @returns {Promise<boolean>}
   */
  take(file) {
    return new Promise((resolve) => {
      if (this.closed) {
        resolve(false);
        return;
      }
      this.socket.ref();
      this.waiting.set(file, resolve);
      this.send({ take: file });
    });
  }

  /** @param {string} file */
  done(file) {
    this.waiting.get(file)?.(false);
    this.waiting.delete(file);
    if (!this.waiting.size) {
      this.socket.unref();
    }
    this.send({ done: file });
  }
}

/**
 * Vitest times out starting a pool worker. A seat wait belongs to the run
 * request, before starting the real fork and its own startup clock.
 *
 * @implements {PoolWorker}
 */
class DeferredFork extends EventEmitter {
  name = 'forks';
  cacheFs = true;
  file = '';
  started = false;
  exited = false;
  stopping = false;
  finished = false;
  /** @type {Extract<Request,{type:'start'}>|undefined} */
  setup;
  /** @type {NodeJS.Timeout|undefined} */
  timeout;
  /** @type {Promise<void>|undefined} */
  starting;

  /**
   * @param {PoolOptions} options
   * @param {Channel} channel
   */
  constructor(options, channel) {
    super();
    this.options = options;
    this.channel = channel;
    this.real = new ForksPoolWorker(options);
    this.offCancel = options.project.vitest.onCancel(() => {
      if (!this.started) {
        this.finish();
      }
    });
  }

  async start() {}

  /** @param {unknown} data */
  deserialize(data) {
    return this.real.deserialize(data);
  }

  /**
   * @param {string} type
   * @param {unknown} [error]
   */
  respond(type, error) {
    this.emit('message', { __vitest_worker_response__: true, type, error });
  }

  /** @param {unknown} [error] */
  finish(error) {
    if (!this.finished) {
      this.finished = true;
      this.respond('testfileFinished', error);
    }
  }

  /** @param {Request} message */
  send(message) {
    if (message.__vitest_worker_request__) {
      if (message.type === 'start') {
        this.setup = message;
        this.respond('started');
        return;
      }
      if (message.type === 'run' || message.type === 'collect') {
        void this.launch(message).catch((error) => this.finish(error));
        return;
      }
      if (message.type === 'stop') {
        this.stopping = true;
        if (!this.started || this.exited || this.timeout) {
          this.respond('stopped');
          return;
        }
      }
    }
    if (this.started && !this.exited) {
      this.real.send(message);
    }
  }

  /** @param {Extract<Request,{type:'run'|'collect'}>} message */
  async launch(message) {
    const { project } = this.options;
    this.file = item(project.name, message.context.files[0].filepath);
    if (
      !(await this.channel.take(this.file)) ||
      this.stopping ||
      this.finished
    ) {
      this.finish();
      return;
    }
    // The fork already runs before this settles. A stop meanwhile waits for it,
    // so that its seat never returns first.
    this.starting = this.real.start();
    await this.starting;
    this.started = true;
    if (this.stopping || this.finished) {
      return;
    }
    this.real.on('exit', () => {
      this.exited = true;
      if (this.stopping) {
        this.respond('stopped');
      } else {
        this.finish(new Error('Worker exited unexpectedly'));
      }
    });
    this.real.on('error', (error) => this.finish(error));
    this.real.on('message', (response) => {
      if (response?.__vitest_worker_response__) {
        if (response.type === 'started') {
          clearTimeout(this.timeout);
          this.timeout = undefined;
          if (response.error) {
            this.finish(response.error);
          } else if (!this.stopping && !this.finished) {
            this.real.send(message);
          }
          return;
        }
        if (response.type === 'testfileFinished') {
          this.finished = true;
        }
      }
      this.emit('message', response);
    });
    this.timeout = setTimeout(
      () => this.finish(new Error('Timeout starting forks runner')),
      60000
    );
    if (this.setup) {
      this.real.send(this.setup);
    }
  }

  async stop() {
    this.stopping = true;
    this.offCancel();
    clearTimeout(this.timeout);
    await this.starting?.catch(() => {});
    if (this.started && !this.exited) {
      await this.real.stop();
    }
    if (this.file) {
      this.channel.done(this.file);
    }
  }
}

/**
 * @param {Vitest} vitest
 * @param {number} requested
 */
export function installSeatPool(vitest, requested) {
  if (
    vitest.config.watch ||
    vitest.projects.some(
      ({ config }) =>
        config.pool !== 'forks' ||
        !config.isolate ||
        config.browser.enabled ||
        config.typecheck.enabled ||
        ('fileParallelism' in config && config.fileParallelism === false)
    )
  ) {
    return;
  }
  const channel = new Channel();
  const pool = {
    name: 'verification-forks',
    /** @param {PoolOptions} options */
    createPoolWorker(options) {
      return new DeferredFork(options, channel);
    }
  };
  for (const { config } of vitest.projects) {
    config.pool = pool.name;
    config.poolRunner = pool;
    config.maxWorkers = requested;
  }
  /** @param {ReadonlyArray<TestSpecification>} specifications */
  return (specifications) =>
    channel.send({
      files: specifications.map((spec) =>
        item(spec.project.name, spec.moduleId)
      )
    });
}
