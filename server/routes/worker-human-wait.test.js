import express from 'express';
import { createServer } from 'node:http';
import { Duplex } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { registerHumanWaitRoutes } from './worker-human-wait.js';

const BASE = '/api/worker/human-wait';
const ROOT = '/registered/workspace';
const REQUEST = {
  root_dir: ROOT,
  bead_id: 'UI-1',
  request_id: 'request-1',
  origin_status: 'in_progress',
  execution_generation: '42',
  attempt_id: 'attempt-1',
  kind: 'manual',
  reason: 'Waiting for consent'
};

function routes() {
  /** @type {Map<string, Function>} */
  const handlers = new Map();
  const submit = vi.fn(async () => ({
    status: 403,
    error: 'execution_owner_unconfirmed'
  }));
  const revive = vi.fn(async () => ({
    status: 200,
    record: { stage: 'revived', final_status: 'open' }
  }));
  const get = vi.fn(() => null);
  const schedule = vi.fn();
  registerHumanWaitRoutes(
    /** @type {any} */ ({
      get: (/** @type {string} */ url, /** @type {Function} */ handler) =>
        handlers.set(`GET ${url}`, handler),
      post: (/** @type {string} */ url, /** @type {Function} */ handler) =>
        handlers.set(`POST ${url}`, handler)
    }),
    {
      workspaceKey: (raw) => (raw === ROOT ? ROOT : null),
      service: () => /** @type {any} */ ({ submit, revive, get, schedule })
    }
  );

  return { handlers, submit, revive, get };
}

/**
 * @param {ReturnType<typeof routes>} fixture
 * @param {string} route
 * @param {object} request
 */
async function call(fixture, route, request) {
  const response = {
    code: 200,
    set: vi.fn().mockReturnThis(),
    /** @param {number} code */
    status(code) {
      this.code = code;
      return this;
    },
    json: vi.fn()
  };
  await fixture.handlers.get(route)?.(request, response);
  return response;
}

test('advertises human-wait version one', async () => {
  const fixture = routes();

  const response = await call(fixture, `GET ${BASE}/capabilities`, {});

  expect(response.json).toHaveBeenCalledWith({ version: 1 });
});

test.each([
  { root_dir: '/unregistered/workspace' },
  { origin_status: 'open' },
  { kind: 'automatic' },
  { expected_date: '2026-02-30' },
  { session_pid: 123 }
])('rejects invalid request fields %j', async (invalid) => {
  const fixture = routes();

  const response = await call(fixture, `POST ${BASE}`, {
    body: { ...REQUEST, ...invalid }
  });

  expect(response.code).toBe(400);
  expect(fixture.submit).not.toHaveBeenCalled();
});

test('returns the live owner refusal', async () => {
  const fixture = routes();

  const response = await call(fixture, `POST ${BASE}`, { body: REQUEST });

  expect(response.code).toBe(403);
  expect(response.json).toHaveBeenCalledWith(
    expect.objectContaining({ error: 'execution_owner_unconfirmed' })
  );
});

test('looks up requests in their registered workspace', async () => {
  const fixture = routes();

  const response = await call(fixture, `GET ${BASE}/:request_id`, {
    query: { root_dir: ROOT },
    params: { request_id: 'missing' }
  });

  expect(fixture.get).toHaveBeenCalledWith(ROOT, 'missing');
  expect(response.code).toBe(404);
});

test('returns the read-back revival status', async () => {
  const fixture = routes();

  const response = await call(fixture, `POST ${BASE}/:request_id/revive`, {
    body: { root_dir: ROOT },
    params: { request_id: REQUEST.request_id }
  });

  expect(fixture.revive).toHaveBeenCalledWith(ROOT, REQUEST.request_id);
  expect(response.json).toHaveBeenCalledWith({
    stage: 'revived',
    final_status: 'open'
  });
});

test('returns an HTML 404 when an older Express app lacks human-wait capabilities', async () => {
  const server = createServer(express());
  // Feed a raw request into Node's HTTP parser through a local stream. This
  // exercises the HTTP response and Express final handler without binding a port.
  const response = new Promise((resolve, reject) => {
    let raw = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        raw += chunk.toString();
        done();
      },
      final(done) {
        resolve(raw);
        done();
      }
    });
    socket.on('error', reject);
    server.emit('connection', socket);
    socket.push(
      `GET ${BASE}/capabilities HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`
    );
  });

  const raw = await response;

  expect(raw).toMatch(/^HTTP\/1\.1 404 /);
  expect(raw).toMatch(/\r\nContent-Type: text\/html(?:;[^\r\n]*)?\r\n/i);
  expect(raw).toContain('Cannot GET /api/worker/human-wait/capabilities');
});

test('passes automatic request evidence and a registered session to the owner check', async () => {
  const fixture = routes();
  const base = Object.fromEntries(
    Object.entries(REQUEST).filter(([key]) => key !== 'attempt_id')
  );
  const body = {
    ...base,
    kind: 'automatic',
    origin_status: 'open',
    session_ref: 'claude:session@local',
    session_pid: 23,
    session_start: '42',
    request_evidence: 'Request sent',
    wait_target: 'Consent',
    resume_verification: 'Read the signed reply',
    expected_date: '2026-12-12'
  };

  await call(fixture, `POST ${BASE}`, { body });

  expect(fixture.submit).toHaveBeenCalledWith(body);
});
