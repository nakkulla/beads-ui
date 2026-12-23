import { expect, test, vi } from 'vitest';
import { adviseSize, adviseWording } from './advisory-check.js';

test('prints one advisory line instead of failing past a size limit', () => {
  const print = vi.fn();

  adviseSize('guard contract size', 1234, 1200, print);

  expect(print.mock.calls).toEqual([
    ['warning: advisory: guard contract size — 1234 is not under 1200']
  ]);
});

test('prints one advisory line instead of failing on changed wording', () => {
  const print = vi.fn();

  adviseWording(
    'prompt wording',
    () => {
      throw new Error('expected A to be B\n\n- B\n+ A');
    },
    print
  );

  expect(print.mock.calls).toEqual([
    ['warning: advisory: prompt wording — expected A to be B']
  ]);
});

test('prints nothing while size and wording hold', () => {
  const print = vi.fn();

  adviseSize('guard contract size', 1199, 1200, print);
  adviseWording('prompt wording', () => {}, print);

  expect(print).not.toHaveBeenCalled();
});
