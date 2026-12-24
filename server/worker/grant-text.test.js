import { describe, expect, test } from 'vitest';
import { withoutGrantText } from './grant-text.js';

const TEXT = 'main에 push해도 된다.\n대상은 "UI-1" 하나, 경로는 C:\\repo\\다.';
const GRANT = {
  id: 'grant-1',
  stop: 'stop-1',
  source: 'ui',
  text: TEXT,
  at: 1_798_100_000_000
};
const CONTROL = { version: 1, phase: 'work', grant: GRANT, slot: 'a' };
const LEAKS = /push해도|하나, 경로/;

/** @param {any} grant */
const facts = ({ id, stop, source, at }) => ({ id, stop, source, at });

describe('withoutGrantText', () => {
  test.each([
    ['the record of a first instruction', GRANT],
    ['a whole control record', CONTROL],
    [
      'a record with its keys sorted',
      Object.fromEntries(Object.entries(GRANT).sort())
    ],
    [
      'a record whose text comes first',
      Object.fromEntries(Object.entries(GRANT).reverse())
    ]
  ])('withholds the text of %s and keeps the rest', (_label, record) => {
    const prose = '다음 줄은 기록이다.\n' + JSON.stringify(record) + '\n끝';

    const shown = withoutGrantText(prose);

    const kept = JSON.parse(shown.split('\n')[1]);
    expect(shown).not.toMatch(LEAKS);
    expect(facts(kept.grant ?? kept)).toEqual(
      facts(/** @type {any} */ (record).grant ?? record)
    );
    expect(shown.startsWith('다음 줄은 기록이다.\n')).toBe(true);
    expect(shown.endsWith('\n끝')).toBe(true);
  });

  test.each([1, 2, 3])(
    'withholds the text of a record quoted inside %i more JSON strings',
    (depth) => {
      let quoted = JSON.stringify(CONTROL, null, 2);
      for (let i = 0; i < depth; i++) {
        quoted = JSON.stringify({ output: '앞 ' + quoted + ' 뒤' });
      }

      const shown = withoutGrantText(quoted);

      let inner = shown;
      for (let i = 0; i < depth; i++) {
        inner = JSON.parse(inner).output.slice(2, -2);
      }
      expect(shown).not.toMatch(LEAKS);
      expect(facts(JSON.parse(inner).grant)).toEqual(facts(GRANT));
    }
  );

  test('withholds the text of a printed record', () => {
    const shown = withoutGrantText(
      '$ jq . control.json\n' + JSON.stringify(CONTROL, null, 2)
    );

    expect(shown).not.toMatch(LEAKS);
    expect(shown).toContain('"stop": "stop-1"');
  });

  test.each([
    [
      'its end',
      (/** @type {string} */ raw) => raw.slice(0, raw.indexOf('하나'))
    ],
    [
      'its start',
      (/** @type {string} */ raw) => raw.slice(raw.indexOf('"source"'))
    ]
  ])('withholds the text of a record cut off at %s', (_label, cut) => {
    const shown = withoutGrantText(cut(JSON.stringify(CONTROL)));

    expect(shown).not.toMatch(LEAKS);
    expect(shown).toContain('"source":"ui"');
  });

  test('withholds a cut-off text quoted in a finished JSON string', () => {
    const raw = JSON.stringify(CONTROL);
    const quoted = JSON.stringify({
      output: raw.slice(0, raw.indexOf('하나')),
      exit: 0
    });

    const shown = withoutGrantText(quoted);

    expect(shown).not.toMatch(LEAKS);
    expect(JSON.parse(shown).exit).toBe(0);
  });

  test('withholds the text wherever an event holds the record', () => {
    const event = {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't',
            content: JSON.stringify(CONTROL)
          }
        ]
      },
      toolUseResult: { stdout: JSON.stringify(CONTROL), parsed: CONTROL }
    };

    const shown = withoutGrantText(event);

    expect(JSON.stringify(shown)).not.toMatch(LEAKS);
    expect(facts(shown.toolUseResult.parsed.grant)).toEqual(facts(GRANT));
    expect(event.toolUseResult.parsed.grant.text).toBe(TEXT);
  });

  test.each([
    ['prose', '사람이 적은 글 "text": "그대로"'],
    ['another record of the same source', '{"source":"ui","text":"그대로"}'],
    ['a record of another source', JSON.stringify({ ...GRANT, source: 'cli' })],
    ['an event without one', { type: 'assistant', message: { content: 'x' } }]
  ])('leaves %s as it is', (_label, value) => {
    expect(withoutGrantText(value)).toBe(value);
  });
});
