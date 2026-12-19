import { installation } from './difficulty.js';

// Quoted values have a known boundary. For an unquoted passphrase, take the
// entire line and any indented continuation. An unclosed quote consumes EOF.
const SECRET_LABEL =
  /(?:(?<![\w.-])(?:[\w.-]*(?:password|passwd|secret|token|api[_ -]?key|authorization|access[_-]?key|private[_-]?key|cookie|credential|otp)|pass|pwd)|(?:관리자[ \t]*)?(?:암호|비밀\s*번호|인증\s*(?:키|번호|코드)|토큰))["'`]?\s*[:：=＝]\s*/u;
const SECRET_VALUE =
  /(?:(```|"""|'''|["'`])(?:\\[\s\S]|(?!\1)[^\\])*(?:\1|\\?$)|[^\n]*(?:\n+[ \t]+[^\n]*)*)/u;
const SECRET_ASSIGNMENT = new RegExp(
  SECRET_LABEL.source + SECRET_VALUE.source,
  'giu'
);

// Remove whole values before splitting the source into sections or truncating
// it. A block can only end at its own matching delimiter.
const PRIVATE = [
  /-----BEGIN ([^-\n]*(?:PRIVATE KEY|SECRET)(?: BLOCK)?)[\s\S]*?(?:-----END \1-----|$)/giu,
  // A credential in a URL may have several query parameters or path segments.
  /(?<![\w+.-])[\w+.-]+:\/\/[^\s"'`]*?(?:@|[?&#](?:[\w.-]*(?:token|password|secret|signature|api[_-]?key)|key|auth|sig|code|credential|x-amz-credential)=)[^\s"'`]*/giu,
  /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/[^\s"'`]+|https?:\/\/hooks\.slack\.com\/services\/[^\s"'`]+|op:\/\/[^\s"'`]*/giu,
  SECRET_ASSIGNMENT,
  /(?:주민등록번호|주민번호|여권번호|운전면허번호|연락처|전화번호|전화|휴대폰|이메일|e-?mail|phone|passport|ssn)\s*[:：=＝]\s*[^\n]+/giu,
  /--(?:password|passwd|secret|token|api[-_]key)\s+[^\n]+/giu,
  /\bbearer\s+\S*|\bbasic\s+[\w+/]{12,}=*|\b(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ops_)[\w-]+\S*|ASIA[A-Z0-9]{16}|sk-(?:ant-[\w-]{8,}|[\w-]{20,})\S*/giu,
  /(?:[MNO][\w-]{22,27}\.[\w-]{6,7}|eyJ[\w-]+\.[\w-]+)\.[\w-]+/gu,
  /(?:\/(?:Users|home)\/|(?:~|\$HOME)\/|[a-z]:[\\/]Users[\\/])(?:\\ |\S)*/giu,
  /(?<!\S)\S+@\S+\.\S+/gu,
  /(?<!\d)(?:\d{6}[- ]?[1-8]\d{6}|\d{3}-\d{2}-\d{4}|(?:\+\d{1,3}[ .-]?)?\(?\d{2,4}\)?[ .-]\d{3,4}[ .-]\d{4}|01[016789]\d{7,8}|\+\d{10,15})(?!\d)/gu
];

/** @param {unknown} source */
function redact(source) {
  if (typeof source !== 'string') {
    return '';
  }
  let text = source
    .replace(/\r\n?|\p{Zl}|\p{Zp}/gu, '\n')
    .replace(/[\p{C}\p{Zs}]/gu, (character) =>
      character === '\n' || character === '\t'
        ? character
        : /\p{Zs}/u.test(character)
          ? ' '
          : ''
    );
  // A removed URL can itself be a credential value. Keep its place until
  // assignment matching finishes so the next sentence stays independent.
  for (const pattern of PRIVATE) {
    text = text.replace(pattern, '[redacted]');
  }
  return text.replaceAll('[redacted]', ' ');
}

const SECTIONS = {
  summary:
    /^(?:요청(?: 사항| 내용)?|목표|변경(?: 사항| 내용)?|작업(?: 요약| 내용)?|요약|요구사항|기대 효과|request|goals?|summary|changes?)$/iu,
  verification:
    /^(?:검증(?: 조건| 방법| 기준| bundle)?|완료 조건|테스트|verification|validation|tests?|acceptance criteria)$/iu,
  risks: /^(?:위험(?: 신호| 요소| 요인)?|리스크|주의 사항|risks?)$/iu
};

/** @param {string} value */
function sectionOf(value) {
  return Object.entries(SECTIONS).find(([, pattern]) =>
    pattern.test(value)
  )?.[0];
}

/** @param {string} value */
function meaningful(value) {
  const text = value.replace(/\s+/gu, ' ').trim();
  const content = text
    .replace(
      /(?:작업|산출물|검증 조건|위험|내용|제목)?\s*(?:미상|미확인|없음|미정|가림|삭제됨)|\b(?:redacted(?::[\w-]+)?|masked|unknown|n\/a|tbd|todo)\b/giu,
      ''
    )
    .replace(/^#+\s*|[:：]$/gu, '')
    .trim();
  if (
    !/[\p{L}\p{N}]/u.test(content) ||
    /^(?:제목|scope)$/iu.test(content) ||
    sectionOf(content)
  ) {
    return '';
  }
  return text;
}

/** @param {unknown} source */
function extract(source) {
  /** @type {Record<string,string[]>} */
  const sections = { summary: [], verification: [], risks: [], free: [] };
  let section = 'free';
  const lines = redact(source).split(
    /\n|\s+(?=(?:검증(?: 조건)?|위험(?: 신호)?|verification|risks?)\s*[:：])/iu
  );
  for (const raw of lines) {
    const line = raw
      .trim()
      .replace(/^(?:[-*+] |\d+[.)] )/u, '')
      .trim();
    const heading = /^#+\s*/u.test(line);
    const label = line.replace(/^#+\s*/u, '').replaceAll('**', '');
    const [name, ...rest] = label.split(/[:：]/u);
    const key = sectionOf(name.trim());
    if (key) {
      section = key;
    } else if (heading) {
      section = 'free';
      continue;
    }
    const content = meaningful(key ? rest.join(':') : line);
    if (content) {
      sections[section].push(content);
    }
  }
  return {
    summary: (sections.summary.length ? sections.summary : sections.free).join(
      ' '
    ),
    verification: sections.verification.join(' '),
    risks: sections.risks.join(' ')
  };
}

/** @param {string} value
 * @param {number} limit */
function clip(value, limit) {
  return Array.from(value).slice(0, limit).join('').trim();
}

/** @param {any} issue
 * @param {any} input */
export function difficultyEvidence(issue, input) {
  const title = meaningful(redact(issue.title));
  if (input.protected || input.transmission_allowed === false) {
    return {
      title,
      fields: null,
      exclusion: input.protected ? 'protected_change' : 'transmission_denied'
    };
  }
  const limits = installation?.contract.request.fields;
  const body = extract(issue.description);
  const c = input.classification;
  const work = [...new Set(c?.work)].join(', ');
  if (!limits || !(title || body.summary || work)) {
    return { title, fields: null, exclusion: 'insufficient_evidence' };
  }
  const classification = [work, c?.deliverable].filter(Boolean).join(' · ');
  const suffix =
    classification && (title || body.summary)
      ? ' · ' + classification
      : classification;
  const budget =
    limits.summary -
    Array.from(suffix).length -
    (title && body.summary ? 3 : 0);
  const title_part = clip(
    title,
    budget - Math.min(Math.floor(budget / 2), Array.from(body.summary).length)
  );
  const summary =
    [title_part, clip(body.summary, budget - Array.from(title_part).length)]
      .filter(Boolean)
      .join(' · ') + suffix;
  const fields = {
    summary,
    verification: clip(
      c?.verification || body.verification || '검증 조건 미상',
      limits.verification
    ),
    risks: clip(c?.risks?.join(', ') || body.risks || '위험 미상', limits.risks)
  };
  // Joining lines and clipping can create a new unsafe sequence. Check the
  // exact single-line text again before exposing it as sendable.
  if (
    Object.values(fields).some((value) => !value || redact(value) !== value)
  ) {
    return { title, fields: null, exclusion: 'unsafe_or_invalid_text' };
  }
  return { title, fields };
}
