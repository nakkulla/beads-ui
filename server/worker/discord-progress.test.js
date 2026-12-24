import { expect, test, vi } from 'vitest';
import { createDiscordProgress } from './discord-progress.js';

test('pins silent edits to the channel and message returned by the start push', async () => {
  let channel = '111111111111111111';
  const lookup = vi.fn(async () => 'fake-token');
  const request = vi.fn(
    /** @type {(url:string,options:RequestInit)=>Promise<Response>} */ (
      async () =>
        Response.json({ channel_id: channel, id: '333333333333333333' })
    )
  );
  const deliver = createDiscordProgress({
    config: async () => ({ channel, user: '222222222222222222' }),
    lookup,
    request
  });

  const target = await deliver('시작', null, () => true);
  await deliver('진행', target, () => true);
  channel = '444444444444444444';
  await deliver('뒤늦은 진행', target, () => true);

  expect(target).toEqual({
    channel: '111111111111111111',
    id: '333333333333333333'
  });
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(
    request.mock.calls.map(([url, options]) => [
      url,
      options.method,
      JSON.parse(String(options.body))
    ])
  ).toEqual([
    [
      'https://discord.com/api/v10/channels/111111111111111111/messages',
      'POST',
      {
        content: '시작\n<@222222222222222222>',
        allowed_mentions: { users: ['222222222222222222'] }
      }
    ],
    [
      'https://discord.com/api/v10/channels/111111111111111111/messages/333333333333333333',
      'PATCH',
      { content: '진행', allowed_mentions: { parse: [] } }
    ]
  ]);
});

test('sends a quiet post that rings nobody and edits it by its number', async () => {
  const channel = '111111111111111111';
  const message = { channel, id: '333333333333333333' };
  const request = vi.fn(
    /** @type {(url:string,options:RequestInit)=>Promise<Response>} */ (
      async () => Response.json({ channel_id: channel, id: message.id })
    )
  );
  const deliver = createDiscordProgress({
    config: async () => ({ channel, user: '222222222222222222' }),
    lookup: async () => 'fake-token',
    request
  });

  const target = await deliver('공급자 대기', null, () => true, false);
  await deliver('공급자 대기 · 두 건', target, () => true, false);

  expect(target).toEqual(message);
  expect(
    request.mock.calls.map(([url, options]) => [
      options.method,
      url.endsWith('/' + message.id),
      JSON.parse(String(options.body))
    ])
  ).toEqual([
    [
      'POST',
      false,
      { content: '공급자 대기', allowed_mentions: { parse: [] } }
    ],
    [
      'PATCH',
      true,
      { content: '공급자 대기 · 두 건', allowed_mentions: { parse: [] } }
    ]
  ]);
});
