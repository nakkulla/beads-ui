import nodeCrypto from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDescriptionScope } from './artifact-scope.js';

/**
 * false: this file reads a subset of the pinned `quick_fix_handoff` canon.
 * The following projection keys ship as bytes but have no reader here — no
 * reader exists means the key is inactive, not that it was overlooked:
 *
 * - `quick_fix_handoff.automatic_queue_handoff` — a session-side procedure;
 *   this repository only receives its result (queue placement) via the
 *   existing place API.
 * - `quick_fix_handoff.session_owned_pin` — no reader.
 * - `quick_fix_handoff.entry_question_worker_answer` — a session-side write
 *   order (pin before the entry question, receipt after the answer); no reader.
 * - `description_scope.writer` — `parseDescriptionScope` reads only the
 *   `section`/`item` rules.
 * - `metadata.parent_keys.worker_created_from` — already consumed as a code
 *   registry elsewhere (ADR 0012 style), not through this projection.
 * - `process_routes.quick_fix.worker_dispatch` — the behavior is already a
 *   fixed code path (ADR 0019/0031/0050).
 * - `manual_merge_continuation.auto_review_dispatch` — ADR 0019.
 * - `quick_fix_handoff.checks.provenance_edge`, `quick_fix_handoff.bead_resolution`
 *   and the `order` step `body_edges_written` — dotfiles Python checker only
 *   (dotfiles-vthk5); this module emits no `provenance_edge_missing` token and
 *   resolves Beads only in the local rig.
 *
 * `checks.user_decision_reserved.details_key` is also unread: this module
 * never emits per-line detail objects, only the `missing` token.
 *
 * `checks.adr_approval` is read for `section_heading_suffix` (the span the
 * `all_body_lines_trimmed_except_adr_candidate_section` scan skips), `key`,
 * `format_regex` and `missing_tokens`: this module emits
 * `adr_approval_missing`/`_stale` exactly as the dotfiles checker does
 * (UI-yylj), with the section digest ported from `check-adr-candidates.py`
 * (ADR UI-jlov — no runtime read of dotfiles). The whole
 * `checks.external_deploy` rule is emitted by the dotfiles Python checker
 * only; this module never emits it.
 *
 * Regex translation for `checks.user_decision_reserved.line_regex`: each
 * pattern is compiled with the `u` flag so counted quantifiers advance by
 * Unicode code point like Python `re`, not UTF-16 code unit. A pattern
 * beginning with the Python-only inline flag `(?i)` has that four-character
 * prefix stripped and is compiled with `'iu'` instead — this is the only
 * inline flag translated; any other inline flag makes `new RegExp` throw,
 * which callers treat as `supported: false` (fail-quiet, not a rewrite).
 */

const CONTRACTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'generated',
  'contracts'
);

export const QUICK_FIX_HANDOFF_PATH = path.join(
  CONTRACTS_DIR,
  'quick-fix-handoff.json'
);

export const QUICK_FIX_HANDOFF_PROVENANCE_PATH = path.join(
  CONTRACTS_DIR,
  'quick-fix-handoff.provenance.json'
);

/**
 * `## ` on a trimmed line closes a section (any h2); `###` and deeper stay body.
 */
const H2_PREFIX = '## ';

/**
 * Contract line boundaries: `\r\n` and `\n` only. U+2028, U+0085 and U+000B are
 * body characters, so nothing here may lean on `\s` or a multiline `.`.
 */
const LINE_BOUNDARY_RE = /\r\n|\n/;

/** Contract trim: ASCII space and tab only. `String.trim()` also eats NBSP. */
const TRIM_RE = /^[ \t]+|[ \t]+$/g;

const REGEX_METACHARS_RE = /[.*+?^${}()|[\]\\]/g;

const SCAN_ALL = 'all_body_lines_trimmed';
const SCAN_EXCEPT_ADR = 'all_body_lines_trimmed_except_adr_candidate_section';

/**
 * Python `str.isspace()` / Unicode `re` `\s`, written out because JS `\s` adds
 * U+FEFF and drops U+001C..U+001F and U+0085. The ADR section reader below
 * mirrors `check-adr-candidates.py`, which leans on those Python semantics.
 */
const PY_SPACE =
  '\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const PY_LSTRIP_RE = new RegExp(`^[${PY_SPACE}]+`, 'u');
/** `HEADING_RE` of `check-adr-candidates.py`; `.` there never stops at U+2028. */
const ADR_HEADING_RE = new RegExp(
  `^(#{1,6})[${PY_SPACE}]+([^\\n]*?)[${PY_SPACE}]*$`,
  'u'
);
const FENCE = '```';

/** @typedef {{ readFileSync: (path: string, encoding?: string) => Buffer|string }} QuickFixHandoffFs */
/**
 * @typedef {Object} PredecessorResolver
 * @property {(bead_id: string) => string[]|null} blocksOf IDs this Bead
 * depends on with `blocks` (its own predecessors). false: a snapshot-unresolved
 * ID returns null, never an empty array by omission.
 */
/**
 * @typedef {Object} QuickFixHandoffLoad
 * @property {number|null} schema_version
 * @property {boolean} supported
 * @property {string|null} source_commit
 * @property {Record<string, any>|null} rules
 */
/**
 * @typedef {Object} AdrApprovalState
 * @property {'approved'|'missing'|'stale'} state
 * @property {number} count `## …결정 (ADR 후보)` sections found; only 1 can
 * be approved.
 * @property {string|null} digest Current section digest, null unless
 * `count` is 1.
 * @property {string} section Heading and body of every section, as written.
 * @property {string|null} source Prefix before `@` of a value the pinned
 * `format_regex` accepts (`user` or `auto`); null when the state is `missing`.
 */
/**
 * @typedef {Object} QuickFixHandoffState
 * @property {'reviewed'|'stale'|'unreviewed'|'unknown'} state
 * @property {string[]} missing
 * @property {string|null} digest
 * @property {AdrApprovalState} [adr] Present only when the body has an ADR
 * candidate section; card chip material (UI-yylj).
 */

/** @type {QuickFixHandoffLoad|null} */
let cached = null;

/**
 * @param {Record<string, any>} [facts]
 * @returns {QuickFixHandoffLoad}
 */
function unsupported(facts = {}) {
  return {
    schema_version: null,
    supported: false,
    source_commit: null,
    rules: null,
    ...facts
  };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * The Git blob object name of these exact bytes. Recomputing it is what proves
 * the provenance names THIS artifact and not another revision of it — the byte
 * count and SHA-256 alone would still accept a provenance file copied from a
 * different pin.
 *
 * @param {Buffer} bytes
 * @returns {string}
 */
function gitBlobSha(bytes) {
  return nodeCrypto
    .createHash('sha1')
    .update(Buffer.from(`blob ${bytes.length}\0`, 'utf8'))
    .update(bytes)
    .digest('hex');
}

/**
 * @param {unknown} provenance
 * @param {Buffer} bytes
 * @param {string} digest
 * @returns {boolean}
 */
function provenanceMatches(provenance, bytes, digest) {
  return (
    isRecord(provenance) &&
    isNonEmptyString(provenance.source_repo) &&
    isNonEmptyString(provenance.source_path) &&
    isNonEmptyString(provenance.source_commit) &&
    provenance.bytes === bytes.length &&
    provenance.sha256 === digest &&
    provenance.source_blob_sha === gitBlobSha(bytes)
  );
}

/**
 * Translate a Python `re` pattern from `checks.user_decision_reserved` into a
 * Node `RegExp`. Only the head `(?i)` prefix is understood (rest); any other
 * inline flag is left for `new RegExp` to reject, which the callers treat as
 * unsupported. false: the case-insensitive projection pattern needs this.
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
function compileReservationRegex(pattern) {
  if (pattern.startsWith('(?i)')) {
    return new RegExp(pattern.slice(4), 'iu');
  }
  return new RegExp(pattern, 'u');
}

/**
 * @param {unknown} rule
 * @returns {boolean}
 */
function predecessorEdgeUsable(rule) {
  if (rule === undefined) {
    return true;
  }
  if (!isRecord(rule)) {
    return false;
  }
  const required_edge = rule.required_edge;
  const reversed_edge = rule.reversed_edge;
  const missing_tokens = rule.missing_tokens;
  return (
    Array.isArray(rule.sections) &&
    rule.sections.length > 0 &&
    rule.sections.every((name) => isNonEmptyString(name)) &&
    isNonEmptyString(rule.line_trigger) &&
    isNonEmptyString(rule.id_regex) &&
    (rule.excludes === undefined || rule.excludes === 'self_id') &&
    rule.absent_mention === 'skip_fail_quiet' &&
    rule.unresolved_candidate === 'skip_fail_quiet' &&
    isRecord(required_edge) &&
    required_edge.dependency_type === 'blocks' &&
    required_edge.side === 'issue_dependencies' &&
    isRecord(reversed_edge) &&
    reversed_edge.side === 'predecessor_dependencies_contain_issue' &&
    isRecord(missing_tokens) &&
    isNonEmptyString(missing_tokens.missing) &&
    isNonEmptyString(missing_tokens.reversed)
  );
}

/**
 * The excepting scan is defined by `adr_approval.section_heading_suffix`; a pin
 * that names the scan without that suffix is unreadable, not a full-body scan.
 *
 * @param {unknown} rule
 * @param {unknown} adr_rule
 * @returns {boolean}
 */
function userDecisionReservedUsable(rule, adr_rule) {
  if (rule === undefined) {
    return true;
  }
  if (!isRecord(rule)) {
    return false;
  }
  if (rule.scan === SCAN_EXCEPT_ADR) {
    if (
      !isRecord(adr_rule) ||
      !isNonEmptyString(adr_rule.section_heading_suffix)
    ) {
      return false;
    }
  } else if (rule.scan !== SCAN_ALL) {
    return false;
  }
  if (!Array.isArray(rule.line_regex) || rule.line_regex.length === 0) {
    return false;
  }
  if (rule.absent_match !== 'skip_fail_quiet') {
    return false;
  }
  if (
    !isNonEmptyString(rule.missing_token) ||
    !rule.missing_token.includes('<n>')
  ) {
    return false;
  }
  return rule.line_regex.every((/** @type {unknown} */ pattern) => {
    if (!isNonEmptyString(pattern)) {
      return false;
    }
    try {
      compileReservationRegex(pattern);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Every predicate the judgment reads must be present as the type it will be
 * used as, because a half-projection would otherwise reach `new RegExp` and
 * turn a contract drift into a wrong answer instead of a quiet `unknown`.
 *
 * @param {unknown} handoff
 * @param {unknown} description_scope
 * @returns {boolean}
 */
function rulesUsable(handoff, description_scope) {
  if (!isRecord(handoff) || !isRecord(description_scope)) {
    return false;
  }
  const checks = handoff.checks;
  const receipt = handoff.receipt;
  if (!isRecord(checks) || !isRecord(receipt)) {
    return false;
  }
  const sections = checks.sections;
  const scope = checks.scope;
  const baseline_red = checks.baseline_red;
  return (
    isRecord(sections) &&
    Array.isArray(sections.required) &&
    sections.required.every((name) => isNonEmptyString(name)) &&
    isNonEmptyString(sections.heading_regex) &&
    isNonEmptyString(sections.label_regex) &&
    isRecord(scope) &&
    isNonEmptyString(scope.required_state) &&
    isRecord(baseline_red) &&
    isNonEmptyString(baseline_red.section) &&
    isNonEmptyString(baseline_red.line_regex) &&
    isNonEmptyString(receipt.key) &&
    isNonEmptyString(receipt.format_regex) &&
    predecessorEdgeUsable(checks.predecessor_edge) &&
    userDecisionReservedUsable(
      checks.user_decision_reserved,
      checks.adr_approval
    )
  );
}

/**
 * Read the pinned projection once per process. Injected filesystems bypass
 * cache so tests can exercise each failure independently.
 *
 * @param {{ fs?: QuickFixHandoffFs }} [deps]
 * @returns {QuickFixHandoffLoad}
 */
export function loadQuickFixHandoff(deps = {}) {
  if (cached && !deps.fs) {
    return cached;
  }
  const fs = deps.fs || nodeFs;
  /** @type {QuickFixHandoffLoad} */
  let loaded;
  try {
    const raw = fs.readFileSync(QUICK_FIX_HANDOFF_PATH);
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const digest = nodeCrypto.createHash('sha256').update(bytes).digest('hex');
    const provenance = JSON.parse(
      String(fs.readFileSync(QUICK_FIX_HANDOFF_PROVENANCE_PATH, 'utf8'))
    );
    const artifact = JSON.parse(bytes.toString('utf8'));
    const schema_version = isRecord(artifact) ? artifact.schema_version : null;
    const source_commit = isRecord(provenance)
      ? provenance.source_commit
      : null;
    const valid =
      isRecord(artifact) &&
      schema_version === 1 &&
      rulesUsable(artifact.quick_fix_handoff, artifact.description_scope) &&
      provenanceMatches(provenance, bytes, digest);
    loaded = valid
      ? {
          schema_version,
          supported: true,
          source_commit,
          rules: {
            quick_fix_handoff: artifact.quick_fix_handoff,
            description_scope: artifact.description_scope
          }
        }
      : unsupported({
          schema_version:
            typeof schema_version === 'number' ? schema_version : null,
          source_commit:
            typeof source_commit === 'string' ? source_commit : null
        });
  } catch {
    loaded = unsupported();
  }
  if (!deps.fs) {
    cached = loaded;
  }
  return loaded;
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function splitLines(text) {
  return text.split(LINE_BOUNDARY_RE);
}

/**
 * @param {string} line
 * @returns {string}
 */
function trimAscii(line) {
  return line.replace(TRIM_RE, '');
}

/**
 * The projection ships `<name>` templates, so the required name is spliced in
 * escaped. Every template is `^`-anchored, which is what makes `test()` the
 * same judgment as the checker's `re.match`.
 *
 * @param {string} template
 * @param {string} name
 * @returns {RegExp}
 */
function namedRegex(template, name) {
  return new RegExp(
    template.replace('<name>', name.replace(REGEX_METACHARS_RE, '\\$&'))
  );
}

/**
 * Map each required name to its section lines, heading line included.
 *
 * @param {string} text
 * @param {string[]} required
 * @param {string} heading_template
 * @param {string} label_template
 * @returns {Map<string, string[]>}
 */
function findSections(text, required, heading_template, label_template) {
  /** @type {Map<string, RegExp>} */
  const headings = new Map();
  /** @type {Map<string, RegExp>} */
  const labels = new Map();
  for (const name of required) {
    headings.set(name, namedRegex(heading_template, name));
    labels.set(name, namedRegex(label_template, name));
  }
  const lines = splitLines(text);
  const trimmed = lines.map(trimAscii);

  /** @type {Map<string, number>} */
  const starts = new Map();
  for (let index = 0; index < trimmed.length; index += 1) {
    const candidate = trimmed[index];
    for (const name of required) {
      if (starts.has(name)) {
        continue;
      }
      const heading = headings.get(name);
      const label = labels.get(name);
      if (
        (heading && heading.test(candidate)) ||
        (label && label.test(candidate))
      ) {
        // 한 줄이 이름 하나를 열면 그 줄에 대한 나머지 이름 검사는 멈춘다.
        starts.set(name, index);
        break;
      }
    }
  }

  /** @type {Map<string, string[]>} */
  const sections = new Map();
  for (const [name, start] of starts) {
    let end = start + 1;
    while (end < lines.length) {
      const candidate = trimmed[end];
      if (candidate.startsWith(H2_PREFIX)) {
        break;
      }
      let is_label = false;
      for (const pattern of labels.values()) {
        if (pattern.test(candidate)) {
          is_label = true;
          break;
        }
      }
      if (is_label) {
        break;
      }
      end += 1;
    }
    sections.set(name, lines.slice(start, end));
  }
  return sections;
}

/**
 * The `## scope` declaration state, read through the one scope parser this
 * repository has (설계 §3.2) rather than a second one.
 *
 * @param {unknown} description
 * @returns {'undeclared'|'empty_declaration'|'declared_scope'}
 */
function descriptionScopeState(description) {
  const items = parseDescriptionScope(description);
  if (items === null) {
    return 'undeclared';
  }
  return items.length === 0 ? 'empty_declaration' : 'declared_scope';
}

/**
 * SHA-256 of the description string's UTF-8 bytes, first 12 hex. No trimming, no
 * newline normalization, no NFC. A non-string description has no digest at all.
 *
 * @param {unknown} description
 * @returns {string|null}
 */
function bodyDigest(description) {
  if (typeof description !== 'string') {
    return null;
  }
  return nodeCrypto
    .createHash('sha256')
    .update(Buffer.from(description, 'utf8'))
    .digest('hex')
    .slice(0, 12);
}

/**
 * @param {Record<string, any>} issue
 * @returns {unknown}
 */
function issueType(issue) {
  return Object.hasOwn(issue, 'issue_type') ? issue.issue_type : issue.type;
}

/**
 * Bead IDs the `line_trigger` line declares as predecessors, in first-seen
 * mention order with the issue's own id excluded when `excludes` says so.
 *
 * @param {Map<string, string[]>} sections
 * @param {Record<string, any>} rule
 * @param {unknown} self_id
 * @returns {string[]}
 */
function predecessorMentions(sections, rule, self_id) {
  const trigger = rule.line_trigger;
  const id_re = new RegExp(rule.id_regex, 'g');
  const excludes_self = rule.excludes === 'self_id';

  /** @type {string[]} */
  const found = [];
  for (const name of rule.sections) {
    for (const line of sections.get(name) || []) {
      if (trigger && !line.includes(trigger)) {
        continue;
      }
      for (const match of line.matchAll(id_re)) {
        const candidate = match[0];
        if (excludes_self && candidate === self_id) {
          continue;
        }
        if (!found.includes(candidate)) {
          found.push(candidate);
        }
      }
    }
  }
  return found;
}

/**
 * `missing` tokens for every declared predecessor whose edge is wrong. A
 * declared ID the resolver cannot place is skipped fail-quiet — the id
 * regex also matches ordinary hyphenated words.
 *
 * @param {Record<string, any>} issue
 * @param {Map<string, string[]>} sections
 * @param {Record<string, any>|undefined} rule
 * @param {PredecessorResolver|null|undefined} resolver
 * @returns {string[]}
 */
function predecessorState(issue, sections, rule, resolver) {
  if (!rule || !resolver) {
    return [];
  }
  const self_id = issue.id;
  const mentions = predecessorMentions(sections, rule, self_id);
  if (mentions.length === 0) {
    return [];
  }
  const declared =
    typeof self_id === 'string' ? resolver.blocksOf(self_id) : null;
  const missing_token = rule.missing_tokens.missing;
  const reversed_token = rule.missing_tokens.reversed;

  /** @type {string[]} */
  const failures = [];
  for (const candidate of mentions) {
    if (declared && declared.includes(candidate)) {
      continue;
    }
    const other = resolver.blocksOf(candidate);
    if (other === null) {
      continue;
    }
    const template =
      typeof self_id === 'string' && other.includes(self_id)
        ? reversed_token
        : missing_token;
    failures.push(template.replace('<id>', candidate));
  }
  return failures;
}

/**
 * 1-based body line numbers of every `## …결정 (ADR 후보)` section: the heading
 * line and its body up to the next h1/h2 or the first required-label line. A
 * port of `check-adr-candidates.py` `split_sections` as `check-quick-fix-handoff.py`
 * `adr_approval_state` calls it — `\r\n` joins, a lone CR becomes a space so
 * line numbers stay on `splitLines`, and a fenced line never opens a section.
 *
 * @param {string} text
 * @param {string} suffix
 * @param {RegExp[]} label_patterns
 * @returns {Set<number>}
 */
function adrCandidateSectionLines(text, suffix, label_patterns) {
  /** @type {Set<number>} */
  const excluded = new Set();
  if (!text.includes(suffix)) {
    return excluded;
  }
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, ' ').split('\n');
  let fenced = false;
  let in_section = false;
  let body_open = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.replace(PY_LSTRIP_RE, '').startsWith(FENCE)) {
      fenced = !fenced;
    }
    const match = fenced ? null : ADR_HEADING_RE.exec(line);
    if (match && match[1].length <= 2) {
      in_section = match[1].length === 2 && match[2].endsWith(suffix);
      body_open = in_section;
      if (in_section) {
        excluded.add(index + 1);
      }
      continue;
    }
    if (!in_section || !body_open) {
      continue;
    }
    const trimmed = trimAscii(line);
    if (label_patterns.some((pattern) => pattern.test(trimmed))) {
      body_open = false;
      continue;
    }
    excluded.add(index + 1);
  }
  return excluded;
}

/**
 * Every `## …<suffix>` section as `check-adr-candidates.py` `split_sections`
 * and `candidate_sections_of` read it: the heading line and its body up to the
 * next h1/h2, a fenced line never opening one. `lone_cr` is what a lone CR
 * becomes — `'\n'` in the section reader, `' '` where
 * `check-quick-fix-handoff.py` `adr_approval_state` tests presence.
 *
 * @param {string} text
 * @param {string} suffix
 * @param {string} lone_cr
 * @returns {Array<{ heading: string, body: string[] }>}
 */
function adrCandidateSections(text, suffix, lone_cr) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, lone_cr).split('\n');
  /** @type {Array<{ heading: string, body: string[] }>} */
  const sections = [];
  /** @type {{ heading: string, body: string[] }|null} */
  let current = null;
  let fenced = false;
  for (const line of lines) {
    if (line.replace(PY_LSTRIP_RE, '').startsWith(FENCE)) {
      fenced = !fenced;
    }
    const match = fenced ? null : ADR_HEADING_RE.exec(line);
    if (match && match[1].length <= 2) {
      current = null;
      if (match[1].length === 2 && match[2].endsWith(suffix)) {
        current = { heading: line, body: [] };
        sections.push(current);
      }
      continue;
    }
    if (current) {
      current.body.push(line);
    }
  }
  return sections;
}

/**
 * The `adr_approval` digest of one section body, ported from
 * `check-adr-candidates.py` `section_digest`: trailing spaces and tabs off each
 * line, outer blank lines dropped, LF-joined UTF-8, SHA-256 first 12 hex.
 *
 * @param {string[]} body
 * @returns {string}
 */
export function adrSectionDigest(body) {
  const lines = body.map((line) => line.replace(/[ \t]+$/, ''));
  while (lines.length > 0 && lines[0] === '') {
    lines.shift();
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return nodeCrypto
    .createHash('sha256')
    .update(lines.join('\n'), 'utf8')
    .digest('hex')
    .slice(0, 12);
}

const ADR_DIGEST_OF =
  'adr_candidate_section_body_rstrip_space_tab_outer_blanks_dropped_lf_joined_utf8_sha256_12_hex';

/**
 * Whether the pinned `checks.adr_approval` rule names the fields and the
 * digest recipe this module ports; false keeps the ADR state unread.
 *
 * @param {unknown} rule
 * @returns {boolean}
 */
function adrApprovalUsable(rule) {
  return (
    isRecord(rule) &&
    isNonEmptyString(rule.section_heading_suffix) &&
    isNonEmptyString(rule.key) &&
    isNonEmptyString(rule.format_regex) &&
    rule.digest_of === ADR_DIGEST_OF &&
    isRecord(rule.missing_tokens) &&
    isNonEmptyString(rule.missing_tokens.adr_approval_missing) &&
    isNonEmptyString(rule.missing_tokens.adr_approval_stale)
  );
}

/**
 * The ADR candidate section approval of one body, or null when the body has
 * no section. A port of `check-quick-fix-handoff.py` `adr_approval_state` over
 * `check-adr-candidates.py` `approval_problem`: a section count other than 1
 * or an absent/malformed value is `missing`, a digest mismatch is `stale`.
 * `source` carries who wrote an accepted value (`user@` · `auto@`).
 *
 * @param {string} text
 * @param {unknown} value
 * @param {Record<string, any>} rule
 * @returns {AdrApprovalState|null}
 */
function adrApprovalState(text, value, rule) {
  const suffix = rule.section_heading_suffix;
  if (
    !text.includes(suffix) ||
    adrCandidateSections(text, suffix, ' ').length === 0
  ) {
    return null;
  }
  const sections = adrCandidateSections(text, suffix, '\n');
  const section = sections
    .map((entry) => [entry.heading, ...entry.body].join('\n').trimEnd())
    .join('\n\n');
  if (sections.length !== 1) {
    return {
      state: 'missing',
      count: sections.length,
      digest: null,
      section,
      source: null
    };
  }
  const digest = adrSectionDigest(sections[0].body);
  // Python `$` also matches before one trailing newline.
  const approved = typeof value === 'string' ? value.replace(/\n$/, '') : null;
  if (approved === null || !new RegExp(rule.format_regex).test(approved)) {
    return { state: 'missing', count: 1, digest, section, source: null };
  }
  const state =
    approved.slice(approved.lastIndexOf('@') + 1) === digest
      ? 'approved'
      : 'stale';
  const source = approved.slice(0, approved.indexOf('@'));
  return { state, count: 1, digest, section, source };
}

/**
 * The ADR candidate section approval of one quick_fix issue against the
 * pinned rule, or null when the issue is not quick_fix, has no section, or the
 * pin cannot be read. The UI placement writer and the card chip read this.
 *
 * @param {unknown} issue
 * @param {{ fs?: QuickFixHandoffFs }} [deps]
 * @returns {(AdrApprovalState & { key: string })|null}
 */
export function judgeAdrApproval(issue, deps = {}) {
  const record = isRecord(issue) ? issue : {};
  const metadata = isRecord(record.metadata) ? record.metadata : {};
  if (metadata.route !== 'quick_fix') {
    return null;
  }
  const loaded = loadQuickFixHandoff(deps);
  const rule = loaded.rules?.quick_fix_handoff?.checks?.adr_approval;
  if (!loaded.supported || !adrApprovalUsable(rule)) {
    return null;
  }
  const text = typeof record.description === 'string' ? record.description : '';
  const adr = adrApprovalState(text, metadata[rule.key], rule);
  return adr ? { ...adr, key: rule.key } : null;
}

/**
 * `user_decision_reserved:L<n>` tokens for every trimmed body line matching
 * one of the pinned reservation regexes, resolver-independent (§4.4). Lines
 * in `excluded` are skipped: an ADR candidate section is proven by
 * `adr_approval`, not by this check.
 *
 * @param {string} text
 * @param {Record<string, any>|undefined} rule
 * @param {Set<number>} excluded
 * @returns {string[]}
 */
function reservationTokens(text, rule, excluded) {
  if (!rule) {
    return [];
  }
  const patterns = rule.line_regex.map((/** @type {string} */ pattern) =>
    compileReservationRegex(pattern)
  );
  /** @type {string[]} */
  const tokens = [];
  const lines = splitLines(text);
  for (let index = 0; index < lines.length; index += 1) {
    if (excluded.has(index + 1)) {
      continue;
    }
    const trimmed = trimAscii(lines[index]);
    if (
      patterns.some((/** @type {RegExp} */ pattern) => pattern.test(trimmed))
    ) {
      tokens.push(rule.missing_token.replace('<n>', String(index + 1)));
    }
  }
  return tokens;
}

/**
 * Judge one issue against the pinned predicates. `null`이면 판정 대상이
 * 아니고(route가 quick_fix가 아님), `state: 'unknown'`이면 투영을 못 읽어
 * 판정 자체가 불가하다.
 *
 * @param {unknown} issue
 * @param {{ fs?: QuickFixHandoffFs, predecessors?: PredecessorResolver|null }} [deps]
 * @returns {QuickFixHandoffState|null}
 */
export function judgeQuickFixHandoff(issue, deps = {}) {
  const record = isRecord(issue) ? issue : {};
  const metadata = isRecord(record.metadata) ? record.metadata : {};
  if (metadata.route !== 'quick_fix') {
    return null;
  }
  const loaded = loadQuickFixHandoff(deps);
  if (!loaded.supported || !loaded.rules) {
    return { state: 'unknown', missing: [], digest: null };
  }
  try {
    const handoff = loaded.rules.quick_fix_handoff;
    const checks = handoff.checks;
    const receipt_rules = handoff.receipt;
    const description = record.description;
    const text = typeof description === 'string' ? description : '';

    /** @type {string[]} */
    const required = checks.sections.required;
    const predecessor_rule = checks.predecessor_edge;
    const named = required.concat(
      (predecessor_rule?.sections || []).filter(
        (/** @type {string} */ name) => !required.includes(name)
      )
    );
    const sections = findSections(
      text,
      named,
      checks.sections.heading_regex,
      checks.sections.label_regex
    );

    /** @type {string[]} */
    const missing = [];
    for (const name of required) {
      if (!sections.has(name)) {
        missing.push(`section:${name}`);
      }
    }

    const scope_state = descriptionScopeState(description);
    if (scope_state !== checks.scope.required_state) {
      missing.push(`scope:${scope_state}`);
    }

    if (
      checks.baseline_red.required_when === 'issue_type_bug' &&
      issueType(record) === 'bug'
    ) {
      const section_lines = sections.get(checks.baseline_red.section) || [];
      const line_re = new RegExp(checks.baseline_red.line_regex);
      if (!section_lines.some((line) => line_re.test(line))) {
        missing.push('baseline_red');
      }
    }

    missing.push(
      ...predecessorState(record, sections, predecessor_rule, deps.predecessors)
    );
    const reservation_rule = checks.user_decision_reserved;
    const excluded =
      reservation_rule?.scan === SCAN_EXCEPT_ADR
        ? adrCandidateSectionLines(
            text,
            checks.adr_approval.section_heading_suffix,
            named.map((/** @type {string} */ name) =>
              namedRegex(checks.sections.label_regex, name)
            )
          )
        : new Set();
    const adr_rule = checks.adr_approval;
    const adr = adrApprovalUsable(adr_rule)
      ? adrApprovalState(text, metadata[adr_rule.key], adr_rule)
      : null;
    if (adr && adr.state !== 'approved') {
      missing.push(adr_rule.missing_tokens[`adr_approval_${adr.state}`]);
    }
    missing.push(...reservationTokens(text, reservation_rule, excluded));

    const digest = bodyDigest(description);
    const receipt = metadata[receipt_rules.key];
    /** @type {'reviewed'|'stale'|'unreviewed'} */
    let state;
    if (typeof receipt !== 'string' || receipt.length === 0) {
      state = 'unreviewed';
    } else if (!new RegExp(receipt_rules.format_regex).test(receipt)) {
      state = 'unreviewed';
    } else if (digest === null) {
      state = 'unreviewed';
    } else if (receipt.slice(receipt.lastIndexOf('@') + 1) === digest) {
      state = 'reviewed';
    } else {
      state = 'stale';
    }

    return adr ? { state, missing, digest, adr } : { state, missing, digest };
  } catch {
    return { state: 'unknown', missing: [], digest: null };
  }
}
