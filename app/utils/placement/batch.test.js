import { expect, test } from 'vitest';
import { placementSkippedNotice } from '../../views/worker/placement.js';
import { itemProgress } from './batch.js';

test('labels a timed out admission read', () => {
  const line = itemProgress({
    id: 'A',
    state: 'rejected',
    reason: 'check_timeout'
  });

  expect(line).toBe('A · 등록 불가 · 자격 확인 시간 초과');
});

test('labels the reason a rejected item inherits from another bead', () => {
  const line = itemProgress({
    id: 'C',
    state: 'rejected',
    reason: 'A · check_timeout'
  });

  expect(line).toBe('C · 등록 불가 · A · 자격 확인 시간 초과');
});

test('labels a refusal with the same words in both tabs', () => {
  const reason = 'plan_missing';

  const monitor = itemProgress({ id: 'B', state: 'rejected', reason });
  const worker = placementSkippedNotice({
    placed: [],
    skipped: [{ id: 'B', reason }],
    stopped: null
  });

  expect(monitor).toBe('B · 등록 불가 · 계획 문서 없음');
  expect(worker).toBe('B 못 넣음: 계획 문서 없음');
});
