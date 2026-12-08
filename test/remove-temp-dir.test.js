import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { removeTempDir } from './remove-temp-dir.js';

test('removes a temporary directory after its first removal hits ENOTEMPTY', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-remove-'));
  onTestFinished(() => {
    if (fs.existsSync(dir)) {
      fs.rmdirSync(dir);
    }
  });
  const remove = fs.rmSync;
  vi.spyOn(fs, 'rmSync').mockImplementationOnce((target, options) => {
    // Simulate a first-attempt collision at the native retry boundary.
    if (!options?.recursive || !options.maxRetries || !options.retryDelay) {
      throw Object.assign(new Error('Directory not empty'), {
        code: 'ENOTEMPTY'
      });
    }
    remove(target, options);
  });

  removeTempDir(dir);

  expect(fs.existsSync(dir)).toBe(false);
});

test('propagates a permission error from directory removal', () => {
  const error = Object.assign(new Error('Permission denied'), {
    code: 'EACCES'
  });
  vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
    throw error;
  });

  expect(() => removeTempDir('unused')).toThrow(error);
});
