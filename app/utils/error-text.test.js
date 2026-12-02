import { describe, expect, test } from 'vitest';
import { errorText, refusalText } from './error-text.js';

describe('errorText', () => {
  test('reads an Error message', () => {
    const err = new Error('ws disconnected');

    const text = errorText(err);

    expect(text).toBe('ws disconnected');
  });

  test('reads the message of a server refusal object', () => {
    const err = { code: 'bad_request', message: 'impl_runtime: not allowed' };

    const text = errorText(err);

    expect(text).toBe('impl_runtime: not allowed');
  });

  test('falls back to the code of a refusal without a message', () => {
    const err = { code: 'conflict' };

    const text = errorText(err);

    expect(text).toBe('conflict');
  });

  test('stringifies any other value', () => {
    const err = 'timeout';

    const text = errorText(err);

    expect(text).toBe('timeout');
  });
});

describe('refusalText', () => {
  test('names the quick_fix lane row of a speed refusal', () => {
    const text = refusalText('quick_fix_impl_review_speed_unsupported');

    expect(text).toBe(
      'quick fix 구현 리뷰 속도 — 고른 모델이 fast를 지원하지 않습니다 (quick_fix_impl_review_speed_unsupported)'
    );
  });

  test('names the general row of a speed refusal', () => {
    const text = refusalText('orchestration_speed_unsupported');

    expect(text).toBe(
      '워커 속도 — 고른 모델이 fast를 지원하지 않습니다 (orchestration_speed_unsupported)'
    );
  });

  test('leaves other text unchanged', () => {
    const text = refusalText('payload.root_dir must be absolute');

    expect(text).toBe('payload.root_dir must be absolute');
  });

  test('translates the speed refusal inside a server refusal object', () => {
    const err = { code: 'bad_request', message: 'impl_speed_unsupported' };

    const text = errorText(err);

    expect(text).toBe(
      '구현 속도 — 고른 모델이 fast를 지원하지 않습니다 (impl_speed_unsupported)'
    );
  });
});
