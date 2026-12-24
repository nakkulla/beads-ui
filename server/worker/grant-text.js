/**
 * The permission a person wrote when resuming a stopped Worker (UI-npf7 §3)
 * stays in the attempt's private control record. The session itself has to read
 * it, so the provider's transcript holds the whole record: in the first
 * instruction, and again wherever the session printed its control file. Every
 * copy the server makes for a log, a stored prompt or a screen passes here.
 */

const WITHHELD = '(제어 기록에만 보관)';

/**
 * The member only this record carries. The leading backslashes say how deep the
 * record is quoted inside other JSON strings: none, one, three, seven.
 */
const SOURCE = /(\\*)"source\1"\s*:\s*\1"ui\1"/g;

/** Blanks between two tokens; a quoted record has its line breaks escaped. */
const BLANK = /(?:\s|\\+[nrt])*/y;
const SCALAR = /[-+.\w]+/y;

/** @typedef {{ start: number, end: number }} Span */

/**
 * @param {RegExp} pattern - A sticky one.
 * @param {string} text
 * @param {number} at
 * @returns {number} Where the match ends, or `at` when there is none.
 */
function skip(pattern, text, at) {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}

/**
 * The string that opens at `at`, `depth` backslashes deep. It ends at its own
 * closing quote, at the closing quote of a string around it, or with the text:
 * a printed record can be cut off anywhere.
 *
 * @param {string} text
 * @param {number} at
 * @param {number} depth
 * @returns {(Span & { next: number, closed: boolean })|null}
 */
function readString(text, at, depth) {
  if (!text.startsWith('\\'.repeat(depth) + '"', at)) {
    return null;
  }
  const start = at + depth + 1;
  for (
    let quote = text.indexOf('"', start);
    quote >= 0;
    quote = text.indexOf('"', quote + 1)
  ) {
    let run = 0;
    while (quote - run > start && text[quote - run - 1] === '\\') {
      run += 1;
    }
    // Take one level of quoting off at a time. An even run left at a level is
    // escaped backslashes alone, so the quote closes the string of that level.
    for (
      let own = 0, left = run;
      own <= depth;
      own = own * 2 + 1, left = (left - 1) / 2
    ) {
      if (left % 2 === 0) {
        return {
          start,
          end: quote - own,
          next: quote + 1,
          closed: own === depth
        };
      }
    }
  }
  return { start, end: text.length, next: text.length, closed: false };
}

/**
 * The flat members from `at` on, up to the first value that is no string or
 * scalar, the end of the object, or where the text breaks off.
 *
 * @param {string} text
 * @param {number} at
 * @param {number} depth
 * @returns {Map<string, Span>}
 */
function readMembers(text, at, depth) {
  /** @type {Map<string, Span>} */
  const members = new Map();
  for (;;) {
    const key = readString(text, skip(BLANK, text, at), depth);
    if (!key?.closed) {
      return members;
    }
    const colon = skip(BLANK, text, key.next);
    if (text[colon] !== ':') {
      return members;
    }
    const from = skip(BLANK, text, colon + 1);
    const string = readString(text, from, depth);
    const end = string ? string.end : skip(SCALAR, text, from);
    if (!string && end === from) {
      return members;
    }
    members.set(text.slice(key.start, key.end), {
      start: string ? string.start : from,
      end
    });
    if (string && !string.closed) {
      return members;
    }
    const comma = skip(BLANK, text, string ? string.next : end);
    if (text[comma] !== ',') {
      return members;
    }
    at = comma + 1;
  }
}

/**
 * @param {string} text
 * @returns {string}
 */
function withoutTextIn(text) {
  if (!text.includes('source')) {
    return text;
  }
  const marks = [...text.matchAll(SOURCE)];
  /** @type {Span[]} */
  const found = [];
  for (const depth of new Set(marks.map((mark) => mark[1].length))) {
    /** @type {Set<number>} */
    const judged = new Set();
    for (let at = text.indexOf('{'); at >= 0; at = text.indexOf('{', at + 1)) {
      const members = readMembers(text, at + 1, depth);
      const source = members.get('source');
      const written = members.get('text');
      if (source && text.slice(source.start, source.end) === 'ui') {
        judged.add(source.start);
        if (written && members.has('id') && members.has('stop')) {
          found.push(written);
        }
      }
    }
    for (const mark of marks) {
      // A record whose head was cut off has no brace to start from.
      const members =
        mark[1].length === depth ? readMembers(text, mark.index, depth) : null;
      const source = members?.get('source');
      const written = members?.get('text');
      if (source && written && !judged.has(source.start)) {
        found.push(written);
      }
    }
  }
  let shown = '';
  let at = 0;
  for (const { start, end } of found.sort((a, b) => a.start - b.start)) {
    if (start >= at) {
      shown += text.slice(at, start) + WITHHELD;
      at = end;
    }
  }
  return at === 0 ? text : shown + text.slice(at);
}

/**
 * The same value with the text of every such permission left out, however deep
 * it is quoted. The id, the stop and everything around it stay. A value that
 * holds none is returned as it is.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function withoutGrantText(value) {
  if (typeof value === 'string') {
    return /** @type {any} */ (withoutTextIn(value));
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const record = /** @type {Record<string, any>} */ (value);
  /** @type {Record<string, any>|null} */
  let copy = null;
  for (const [key, item] of Object.entries(record)) {
    const shown =
      key === 'text' &&
      record.source === 'ui' &&
      typeof record.stop === 'string' &&
      typeof item === 'string'
        ? WITHHELD
        : withoutGrantText(item);
    if (shown !== item) {
      copy ??= Array.isArray(value) ? [...value] : { ...record };
      copy[key] = shown;
    }
  }
  return /** @type {T} */ (copy ?? value);
}
