import fs from 'node:fs';
import path from 'node:path';

// Preserve argument boundaries even when the body spans several lines.
export const RECORD_DISCORD = `python3 -I -c 'import json, sys; print(json.dumps(sys.argv[1:]))' "$@" >> "$HOME/discord.jsonl"`;

/**
 * @param {string} home
 * @returns {string[][]}
 */
export function opsCalls(home) {
  const file = path.join(home, 'discord.jsonl');
  if (!fs.existsSync(file)) {
    return [];
  }
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      /** @type {string[]} */
      const args = JSON.parse(line);
      if (
        args[0] !== '--channel' ||
        args[1] !== 'ops' ||
        args[2] !== '--severity' ||
        !['warning', 'info', 'failure', 'outage', 'recovery'].includes(
          args[3]
        ) ||
        args.lastIndexOf('--severity') !== 2
      ) {
        throw new Error('Expected one valid --severity for ops');
      }
      return args;
    });
}
