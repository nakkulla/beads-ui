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
