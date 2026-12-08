import fs from 'node:fs';

/** @param {import('node:fs').PathLike} dir */
export function removeTempDir(dir) {
  fs.rmSync(dir, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100
  });
}
