import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** @typedef {{channel:string,id:string}} MessageRef */
const run = promisify(execFile);
/** @param {unknown} value */
export function discordId(value) {
  return typeof value === 'string' && /^[1-9]\d{16,19}$/.test(value);
}
/**
 * Keep a mention written inside a post from ringing anyone. A title or a cause
 * can carry `@everyone` or `<@id>`, and the `discord` command without a mention
 * of its own lets Discord parse them, so the text itself is defused.
 *
 * @param {string} text
 */
export function muteMentions(text) {
  return text
    .replace(/@(?=everyone|here)/gi, '@\u200b')
    .replace(/<(?=@)/g, '<\u200b');
}

const LIMITS = {
  timeout: 3000,
  maxBuffer: 4096,
  encoding: /** @type {const} */ ('utf8')
};

/** Use the installed discord CLI's config loader without reading the token. */
async function readConfig() {
  const { stdout } = await run(
    'bash',
    [
      '-c',
      'source "$HOME/.config/dotfiles/config-loader.sh" && load_dotfiles_config && printf "%s %s" "$DISCORD_CHANNEL_WORKER_ID" "$DISCORD_USER_ID"'
    ],
    LIMITS
  );
  const [channel, user] = stdout.split(' ');
  return { channel, user };
}

async function readToken() {
  const { stdout } = await run('secrets-get', ['discord/bot-token'], LIMITS);
  return stdout.trim();
}

/**
 * @param {{config?: typeof readConfig, lookup?: typeof readToken, request?:(url:string, options: RequestInit)=>Promise<Response>}} [deps]
 */
export function createDiscordProgress({
  config = readConfig,
  lookup = readToken,
  request = fetch
} = {}) {
  /**
   * @param {string} text
   * @param {MessageRef|null} edit
   * @param {()=>boolean} enabled
   * @param {boolean} [mention] - Whether a new post rings the configured user.
   * An edit never does.
   * @returns {Promise<MessageRef|null>}
   */
  return async function deliver(text, edit, enabled, mention = true) {
    try {
      const content = muteMentions(text);
      const { channel, user } = await config();
      if (
        !discordId(channel) ||
        !discordId(user) ||
        (edit && (edit.channel !== channel || !discordId(edit.id))) ||
        !enabled()
      ) {
        return null;
      }
      const token = await lookup();
      if (!token || !enabled()) {
        return null;
      }
      const url = `https://discord.com/api/v10/channels/${channel}/messages`;
      const response = await request(edit ? url + '/' + edit.id : url, {
        method: edit ? 'PATCH' : 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: 'Bot ' + token,
          'Content-Type': 'application/json',
          'User-Agent': 'DiscordBot (https://github.com/nakkulla/beads-ui, 1.0)'
        },
        body: JSON.stringify(
          edit || !mention
            ? { content, allowed_mentions: { parse: [] } }
            : {
                content: content + '\n<@' + user + '>',
                allowed_mentions: { users: [user] }
              }
        )
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const result = await response.json();
      return result.channel_id === channel &&
        discordId(result.id) &&
        (!edit || edit.id === result.id)
        ? { channel, id: result.id }
        : null;
    } catch {
      // The POST may already have arrived. Never replay or log a response body.
      return null;
    }
  };
}
