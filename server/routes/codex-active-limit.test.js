import { createServer, request } from 'node:http';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '../app.js';

const BODY = {
  request_id: 'b'.repeat(64),
  failed_account_id: 'a'.repeat(64),
  limit_kind: 'usage_limit_reached',
  resets_at: 1_800_000_000
};

async function localServer() {
  const recoverCodexLimit = vi.fn(async () => ({
    status: /** @type {const} */ ('already_changed'),
    reason: 'active_changed',
    target_account_id: 'c'.repeat(64)
  }));
  const app = createApp({
    host: '127.0.0.1',
    port: 0,
    app_dir: process.cwd(),
    root_dir: process.cwd(),
    frontend_mode: 'live',
    recoverCodexLimit
  });
  const server = createServer(app);
  await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(null))
  );
  onTestFinished(
    () => new Promise((resolve) => server.close(() => resolve(undefined)))
  );
  const port = /** @type {import('node:net').AddressInfo} */ (server.address())
    .port;
  /**
   * @param {string} body
   * @param {Record<string,string>} [headers]
   * @returns {Promise<{code:number|undefined,body:string}>}
   */
  function post(body, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/codex/active-limit',
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers }
        },
        (res) => {
          let text = '';
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => resolve({ code: res.statusCode, body: text }));
        }
      );
      req.on('error', reject);
      req.end(body);
    });
  }
  return { post, recoverCodexLimit };
}

test('accepts a local JSON rejection and returns only the decision and target fingerprint', async () => {
  const { post, recoverCodexLimit } = await localServer();

  const result = await post(JSON.stringify(BODY));

  expect(result.code).toBe(200);
  expect(JSON.parse(result.body)).toEqual({
    status: 'already_changed',
    reason: 'active_changed',
    target_account_id: 'c'.repeat(64)
  });
  expect(recoverCodexLimit).toHaveBeenCalledWith(BODY);
});

/** @type {Array<{headers?: Record<string, string>, body?: string, code: number}>} */
const invalid_requests = [
  { headers: { origin: 'http://localhost' }, code: 403 },
  { headers: { 'sec-fetch-mode': 'cors' }, code: 403 },
  { headers: { 'x-forwarded-for': '192.0.2.2' }, code: 403 },
  { headers: { 'content-type': 'text/plain' }, code: 400 },
  { body: '{"token":"sensitive"', code: 400 },
  { body: JSON.stringify({ ...BODY, email: 'sensitive' }), code: 400 },
  { body: JSON.stringify({ ...BODY, limit_kind: 'rate_limit' }), code: 400 },
  { body: JSON.stringify({ ...BODY, request_id: 'invalid' }), code: 400 },
  { body: JSON.stringify({ ...BODY, resets_at: -4 }), code: 400 }
];

test.each(invalid_requests)(
  'refuses invalid or browser-originated input %# without echoing it',
  async ({ body, headers, code }) => {
    const { post, recoverCodexLimit } = await localServer();

    const result = await post(body ?? JSON.stringify(BODY), headers);

    expect(result.code).toBe(code);
    expect(result.body).not.toContain('sensitive');
    expect(JSON.parse(result.body)).toEqual({
      status: 'blocked',
      reason: expect.any(String)
    });
    expect(recoverCodexLimit).not.toHaveBeenCalled();
  }
);
