/** @vitest-environment node */
import { expect, test } from 'vitest';
import { reviewFixture } from '../../test/review-selection-fixture.js';
import { reviewSelections } from './review-selection.js';

test.each(['spec', 'plan', 'implementation'])(
  'distinguishes a %s selection from a verdict and substitution',
  (gate) => {
    const { metadata, step, anchor } = reviewFixture(gate);

    const pending = reviewSelections({ metadata });
    metadata[step + '_review_stats'] = 'r1:b0/m0:APPROVE@' + anchor;
    metadata[step + '_review'] = 'neon@' + anchor;
    const complete = reviewSelections({ metadata });

    expect(pending).toMatchObject([
      { gate, model_token: 'opus', verdict: null }
    ]);
    expect(complete).toMatchObject([
      { gate, model_token: 'opus', verdict: 'APPROVE', reviewer: 'neon' }
    ]);
  }
);

test('compares published plans using the linked draft only', () => {
  const { metadata, revision } = reviewFixture('plan');
  const publication = 'c'.repeat(40);
  metadata.plan_review_stats = 'r1:b0/m0:APPROVE@' + publication;

  const missing = reviewSelections({ metadata });
  Object.assign(revision, { publication });

  expect(missing).toEqual([]);
  expect(reviewSelections({ metadata })).toMatchObject([
    { verdict: 'APPROVE' }
  ]);
});

test.each([
  ['REVISE', 2],
  ['APPROVE', 1]
])('derives the next selection after %s', (verdict, round) => {
  const { metadata, revision, record } = reviewFixture('spec');
  const previous = 'c'.repeat(40);
  metadata.review_authorship.spec.unshift({ ...revision, anchor: previous });
  Object.assign(revision, { previous });
  Object.assign(record, { round });
  metadata.spec_review_stats = 'r1:b1/m0:' + verdict + '@' + previous;

  const result = reviewSelections({ metadata });

  expect(result).toMatchObject([{ round, verdict: null }]);
});

test.each([
  { gate: 'spec' },
  { anchor: 'd'.repeat(40) },
  { round: 2 },
  { version: 2 },
  { model_id: 'account@example.com' },
  { quota: 'raw' },
  { sources: { model: 'free text' } },
  { risk: [] },
  { excluded_runtimes: [] }
])('rejects stale or malformed selections %j', (patch) => {
  const { metadata, record } = reviewFixture();
  Object.assign(record, patch);

  expect(reviewSelections({ metadata })).toEqual([]);
});

test('rejects a selection with a newer verdict in the same review', () => {
  const { metadata, anchor } = reviewFixture();
  metadata.impl_review_stats = 'r2:b0/m0:APPROVE@' + anchor;

  expect(reviewSelections({ metadata })).toEqual([]);
});

test('hides an earlier selection after an inconsistent round comment', () => {
  const { metadata, anchor } = reviewFixture();
  const comments = [
    {
      text:
        '## 🔎 리뷰 결과 · impl · r2\nVERDICT: APPROVE\nanchor: ' +
        anchor +
        '\n'
    }
  ];

  expect(reviewSelections({ metadata, comments })).toEqual([]);
});

/** @param {number} round
 * @param {string} anchor
 * @param {string} findings */
function reviewComment(round, anchor, findings) {
  return {
    text:
      '## 🔎 리뷰 결과 · impl · r' +
      round +
      '\nVERDICT: ' +
      (round === 3 ? 'APPROVE' : 'REVISE') +
      '\nanchor: ' +
      anchor +
      '\n\n' +
      findings
  };
}

test('requires an unbroken review history before showing a third round', () => {
  const { metadata, record, anchor } = reviewFixture();
  record.round = 3;
  metadata.impl_review_stats = 'r3:b0/m0:APPROVE@' + anchor;
  const finding = '1. blocking | file | problem | fix';
  const first = reviewComment(1, anchor, finding);
  const last = reviewComment(3, anchor, '- 지적 없음');
  const middle = reviewComment(2, anchor, finding);

  expect(reviewSelections({ metadata })).toEqual([]);
  expect(reviewSelections({ metadata, comments: [first, last] })).toEqual([]);
  expect(
    reviewSelections({ metadata, comments: [first, middle, last] })
  ).toMatchObject([{ round: 3, verdict: 'APPROVE' }]);
});

test.each(['- 지적 없음', '1. severity(minor) | file | problem | fix'])(
  'rejects round findings inconsistent with blocking counts %s',
  (findings) => {
    const { metadata, anchor } = reviewFixture();
    metadata.impl_review_stats = 'r1:b1/m0:REVISE@' + anchor;
    const comments = [reviewComment(1, anchor, findings)];

    expect(reviewSelections({ metadata, comments })).toEqual([]);
  }
);

test('checks an independently identified implementation head', () => {
  const { metadata } = reviewFixture();

  expect(reviewSelections({ metadata }, { impl_head: 'c'.repeat(40) })).toEqual(
    []
  );
});

test('rejects a broken writing chain before showing a choice', () => {
  const { metadata, revision } = reviewFixture('spec');
  Object.assign(revision, { previous: 'c'.repeat(40) });

  expect(reviewSelections({ metadata })).toEqual([]);
});

test('keeps a fixed effort and omits the automatic risk explanation', () => {
  const { metadata, record } = reviewFixture();
  Object.assign(record, {
    effort: 'low',
    effort_source: 'workspace_kv',
    risk: [],
    quota: 'unknown'
  });

  expect(reviewSelections({ metadata })).toMatchObject([
    { model_token: 'opus', effort: 'low', risk: [] }
  ]);
});

test('accepts automatic effort alone on a fixed Neon reviewer', () => {
  const { metadata, record } = reviewFixture();
  Object.assign(record, {
    runtime: 'agy',
    model_token: 'neon',
    model_id: 'gemini-4-neon-high',
    model_source: 'bead_metadata',
    quota: 'not_checked',
    excluded_runtimes: []
  });

  expect(reviewSelections({ metadata })).toMatchObject([
    { model_token: 'neon', effort: 'high' }
  ]);
});
