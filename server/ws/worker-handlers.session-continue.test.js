import { expect, test, vi } from 'vitest';
import { hubReply } from '../../test/session-hub.js';
import { directCapabilities } from './direct-session.js';
import {
  SESSION_FINISH_BLOCK,
  createSessionContinue,
  createSessionFinish
} from './worker-handlers.session-finish.js';

const SID = '0b8e2f7a-1111-4222-8333-444455556666';
const ROOT = '/repo';
const BEAD = 'UI-1';
const CWD = ROOT + '/.worktrees/' + BEAD;

test('W4 selects only the original open wait without submitting a finish', async () => {
  const record = {
    agent: 'codex',
    original_session_id: SID,
    state: 'waiting',
    round: 1
  };
  const env = setup('codex', {
    queue: {
      queue: [{ bead_id: BEAD }],
      direct_prerequisites: { [BEAD]: record }
    }
  });
  env.bead.status = 'open';

  const result = await env.resume(env.request);
  const denied = await env.finish(env.request);

  expect(result.outcome).toBe('completed');
  expect(denied.outcome).toBe('refused');
  expect(env.actions()).toHaveLength(1);
  expect(record.state).toBe('waiting');
});
const DIRECT = {
  version: 1,
  operations: ['continue', 'finish', 'status'],
  agents: ['claude', 'codex', 'agy'],
  finish_text_sha256:
    '2a325fa4af7503e6df38cb71af98cd838a81c601d3f0f9c112d9c1852a622741'
};

test('shares one probe across snapshots and concurrent capability reads', async () => {
  const runHub = vi.fn(async () =>
    hubReply({ operations: ['direct'], direct_session: DIRECT })
  );
  const support = directCapabilities(runHub, SESSION_FINISH_BLOCK);

  await Promise.all([support.read(), support.read()]);
  await support.read();

  expect(support.peek()).toEqual({
    continue: DIRECT.agents,
    finish: DIRECT.agents
  });
  expect(runHub).toHaveBeenCalledTimes(1);
});

/**
 * @param {string} [agent]
 * @param {Record<string,any>} [options]
 */
function setup(agent = 'claude', options = {}) {
  const bead = {
    status: 'in_progress',
    metadata: {
      session_ref: 'claude:earlier@host; ' + agent + ':' + SID + '@host'
    }
  };
  const queue = { attempts: {}, interactive_sessions: {}, ...options.queue };
  const request = {
    bead_id: BEAD,
    root_dir: ROOT,
    request_id: 'first',
    session: { provider: agent, session_id: SID }
  };
  const target = options.live
    ? { terminal: 'terminal-1', generation: 7, pane_id: '%1' }
    : { terminal: null, generation: 7, pane_id: null };
  const runHub = vi.fn(
    async (/** @type {string[]} */ args, /** @type {any} */ opts) => {
      switch (args[0]) {
        case 'capabilities':
          return (
            options.capabilities ??
            hubReply({ operations: ['direct'], direct_session: DIRECT })
          );
        case 'state':
          return hubReply({ session_id: SID, agent, cwd: CWD });
        case 'inspect':
          return hubReply({
            session_id: SID,
            agent,
            ...target,
            alive: options.live ? 'alive' : 'dead'
          });
        case 'direct': {
          const input = JSON.parse(opts.input);
          if (args[1] !== 'status' && options.first) {
            return options.first;
          }
          return hubReply({
            ...input,
            operation: args[1] === 'status' ? 'finish' : args[1],
            outcome: 'completed',
            code: null,
            window: {
              state: options.live ? 'existing' : 'restored',
              selected: args[1] === 'continue'
            },
            delivery: { state: args[1] === 'continue' ? 'none' : 'sent' },
            ...options.result
          });
        }
        default:
          throw new Error('unexpected hub operation');
      }
    }
  );
  const deps = {
    runHub,
    in_flight: new Set(),
    readBead: async () => bead,
    snapshot: () => queue,
    ownership: () => ({
      attempts: Object.values(queue.attempts),
      interactive_sessions: queue.interactive_sessions
    }),
    realpath: (/** @type {string} */ dir) => dir,
    locate: () => ({
      locality: /** @type {const} */ ('missing'),
      file: null,
      last_event_at: null
    })
  };
  const actions = () =>
    runHub.mock.calls
      .filter(([args]) => ['direct', 'send'].includes(args[0]))
      .map(([args, opts]) => [args.join(' '), JSON.parse(opts.input)]);
  return {
    request,
    bead,
    queue,
    runHub,
    actions,
    resume: createSessionContinue(deps),
    finish: createSessionFinish(deps)
  };
}

test.each(DIRECT.agents)(
  'restores only the current %s conversation without writing or sending',
  async (provider) => {
    const { request, resume, actions, bead, queue } = setup(provider);
    const before = structuredClone({ bead, queue });

    const reply = await resume(request);

    expect(reply).toMatchObject({
      outcome: 'completed',
      selected: true,
      window: 'restored',
      reason: null
    });
    expect(actions()).toEqual([
      [
        'direct continue',
        {
          version: 1,
          request_id: 'first',
          root_dir: ROOT,
          cwd: CWD,
          bead_id: BEAD,
          agent: provider,
          session_id: SID,
          target: null
        }
      ]
    ]);
    expect({ bead, queue }).toEqual(before);
  }
);

test.each(DIRECT.agents)(
  'finishes the restored %s conversation once',
  async (provider) => {
    const { request, finish, actions } = setup(provider);

    const reply = await finish(request);

    expect(reply).toMatchObject({
      sent: true,
      delivery: 'resumed',
      window: 'restored'
    });
    expect(actions()).toEqual([
      [
        'direct finish',
        expect.objectContaining({ agent: provider, bead_id: BEAD })
      ]
    ]);
  }
);

test('binds the target to the inspected terminal', async () => {
  const { request, resume, actions } = setup('codex', { live: true });

  await resume(request);

  expect(actions()[0][1].target).toEqual({
    terminal: 'terminal-1',
    generation: 7,
    pane_id: '%1'
  });
});

test('refuses a finish when the Bead changes during inspection', async () => {
  const { request, bead, runHub, finish, actions } = setup();
  const original = runHub.getMockImplementation();
  runHub.mockImplementation(async (args, opts) => {
    const result = await original?.(args, opts);
    if (args[0] === 'inspect') {
      bead.metadata.session_ref = 'claude:replacement@host';
    }
    return result;
  });

  const reply = await finish(request);

  expect(reply.reason).toBe('session_changed');
  expect(actions()).toEqual([]);
});

test('refuses the older session even when it remains in session_ref', async () => {
  const { request, resume, actions } = setup();
  request.session.session_id = 'earlier';

  const reply = await resume(request);

  expect(reply.reason).toBe('session_changed');
  expect(actions()).toEqual([]);
});

test.each(['', 'x'.repeat(257), 'two words'])(
  'rejects an invalid request ID %s',
  async (request_id) => {
    const { request, resume, runHub } = setup();

    const reply = await resume({ ...request, request_id });

    expect(reply.reason).toBe('invalid_request_id');
    expect(runHub).not.toHaveBeenCalled();
  }
);

test.each([
  [{ session_handoffs: { [BEAD]: { steps: [] } } }, 'handoff_pending'],
  [{ attempts: { other: { session_id: SID } } }, 'session_mismatch'],
  [{ queue: [{ bead_id: BEAD }] }, 'not_session_tile']
])(
  'refuses the new owner %j before opening a window',
  async (queue, reason) => {
    const { request, resume, actions } = setup('agy', { queue });

    const reply = await resume(request);

    expect(reply.reason).toBe(reason);
    expect(actions()).toEqual([]);
  }
);

test('serializes different issues sharing one conversation', async () => {
  const { request, finish, resume, actions } = setup();

  const [, second] = await Promise.all([
    resume(request),
    finish({ ...request, bead_id: 'UI-2', request_id: 'second' })
  ]);

  expect(second.reason).toBe('in_flight');
  expect(actions()).toHaveLength(1);
});

test.each([
  hubReply({ ok: false }, 124),
  { code: 0, stdout: '{', stderr: '' },
  hubReply({ outcome: 'unknown', code: 'not_confirmed' }, 1)
])('queries only the original finish after a lost result %j', async (first) => {
  const { request, finish, actions } = setup('claude', { first });

  const reply = await finish(request);

  expect(reply).toMatchObject({ sent: true, delivery: 'resumed' });
  expect(actions()).toEqual([
    ['direct finish', expect.anything()],
    ['direct status', expect.objectContaining({ request_id: 'first' })]
  ]);
});

test.each(['session_starting', 'reconcile_request'])(
  'checks the pending request for %s',
  async (code) => {
    const { request, finish, actions } = setup('claude', {
      first: hubReply({
        outcome: 'in_progress',
        code,
        pending_request: 'prior'
      })
    });

    const reply = await finish(request);

    expect(reply.pending_request).toBe('prior');
    expect(actions()).toEqual([
      ['direct finish', expect.anything()],
      ['direct status', expect.objectContaining({ request_id: 'prior' })]
    ]);
  }
);

test.each([
  ['sent', 'typed'],
  ['queued', 'queued']
])('reports %s on the original window', async (state, delivery) => {
  const { request, finish } = setup('codex', {
    live: true,
    result: { delivery: { state } }
  });

  const reply = await finish(request);

  expect(reply).toMatchObject({ sent: true, window: 'existing', delivery });
});

test('keeps a restored window visible when delivery remains unknown', async () => {
  const { request, finish, actions } = setup('claude', {
    result: {
      outcome: 'unknown',
      code: 'not_confirmed',
      delivery: { state: 'unknown' }
    }
  });

  const reply = await finish(request);

  expect(reply).toMatchObject({
    sent: false,
    window: 'restored',
    outcome: 'unknown'
  });
  expect(actions().map(([op]) => op)).toEqual([
    'direct finish',
    'direct status'
  ]);
});

test('reports the hub resend guard after a restart without recording a new delivery', async () => {
  const { request, finish, actions } = setup('claude', {
    first: hubReply(
      {
        outcome: 'refused',
        code: 'already_attempted',
        delivery: { state: 'not_sent' }
      },
      2
    )
  });

  const reply = await finish(request);

  expect(reply).toMatchObject({ sent: false, reason: 'already_attempted' });
  expect(actions()).toHaveLength(1);
});

test.each([
  hubReply({ ok: false }, 1),
  hubReply({}),
  hubReply({ operations: ['direct'], direct_session: DIRECT }, 1)
])('never downgrades an unverified hub %j to send', async (capabilities) => {
  const { request, finish, actions } = setup('claude', { capabilities });

  const reply = await finish(request);

  expect(reply.sent).toBe(false);
  expect(actions()).toEqual([]);
});

test('keeps the old Claude finish while the hub carries another finish text', async () => {
  const runHub = vi.fn(async () =>
    hubReply({
      operations: ['direct', 'send'],
      direct_session: { ...DIRECT, finish_text_sha256: 'other' }
    })
  );

  const read = await directCapabilities(runHub, SESSION_FINISH_BLOCK).read();

  expect(read).toEqual({
    legacy: true,
    support: { continue: DIRECT.agents, finish: ['claude'] }
  });
});

test('asks the hub for a new screen only once the server started', async () => {
  const runHub = vi.fn(async () =>
    hubReply({ operations: ['direct', 'send'], direct_session: DIRECT })
  );
  const support = directCapabilities(runHub, SESSION_FINISH_BLOCK);

  await support.refresh(vi.fn());
  const before = runHub.mock.calls.length;
  await support.start();

  expect(before).toBe(0);
  expect(runHub).toHaveBeenCalledTimes(1);
});

test('redraws a screen only when the hub answers something else', async () => {
  let direct_session = DIRECT;
  const runHub = vi.fn(async () =>
    hubReply({ operations: ['direct', 'send'], direct_session })
  );
  const support = directCapabilities(runHub, SESSION_FINISH_BLOCK);
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const changed = vi.fn();
  await support.start();

  now.mockReturnValue(62_000);
  await support.refresh(changed);
  const unchanged = changed.mock.calls.length;
  direct_session = { ...DIRECT, agents: ['claude'] };
  now.mockReturnValue(123_000);
  await support.refresh(changed);

  expect(runHub).toHaveBeenCalledTimes(3);
  expect(unchanged).toBe(0);
  expect(changed).toHaveBeenCalledTimes(1);
});

test('settles a replayed unfinished request from its own status', async () => {
  const { request, finish, actions } = setup('claude', {
    first: hubReply({
      operation: 'finish',
      outcome: 'in_progress',
      code: 'startup_screen',
      window: { state: 'restored' },
      delivery: { state: 'not_sent' }
    })
  });

  const reply = await finish(request);

  expect(reply).toMatchObject({ sent: true, delivery: 'resumed' });
  expect(actions()).toEqual([
    ['direct finish', expect.objectContaining({ request_id: 'first' })],
    ['direct status', expect.objectContaining({ request_id: 'first' })]
  ]);
});
