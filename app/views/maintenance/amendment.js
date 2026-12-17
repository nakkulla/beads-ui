import { html, nothing } from 'lit-html';

/**
 * Match repeated lines once each so a second copy still counts as a change.
 *
 * @param {string} body
 * @param {string} other
 */
function unmatchedLines(body, other) {
  /** @type {Map<string,number>} */
  const remaining = new Map();
  for (const line of other.split(/\r?\n/)) {
    remaining.set(line, (remaining.get(line) ?? 0) + 1);
  }
  return body.split(/\r?\n/).filter((line) => {
    const count = remaining.get(line) ?? 0;
    if (count) {
      remaining.set(line, count - 1);
    }
    return !count;
  });
}

/** @param {any} row */
export function amendmentDetails(row) {
  const { revision, previous_revision, body, previous_body, missing_fields } =
    row;
  const changed =
    previous_revision &&
    typeof previous_body === 'string' &&
    typeof body === 'string';
  return html`
    <div>
      ${changed
        ? `보완됨 · 판본 ${previous_revision} → ${revision}`
        : `판본 ${revision}`}
    </div>
    ${row.amendment_error
      ? html`<div>보완 이력 확인 실패 · ${row.amendment_error}</div>`
      : nothing}
    ${Array.isArray(missing_fields) && missing_fields.length
      ? html`<div>승인 재료 부족: ${missing_fields.join(', ')}</div>`
      : nothing}
    ${changed
      ? html`
          ${unmatchedLines(previous_body, body).map(
            (line) => html`<div>− <del>${line}</del></div>`
          )}
          ${unmatchedLines(body, previous_body).map(
            (line) => html`<div>+ <ins>${line}</ins></div>`
          )}
        `
      : nothing}
    ${typeof body === 'string'
      ? html`<details>
          <summary class="op-btn">항목 원문</summary>
          <pre style="white-space: pre-wrap">${body}</pre>
        </details>`
      : nothing}
  `;
}

/** @param {any} row */
export function staleEvidence(row) {
  const proof = row.stale_evidence;
  if (
    !proof ||
    proof.item !== row.item ||
    proof.revision !== row.revision ||
    !['target_absent', 'within_budget'].includes(proof.result) ||
    !Array.isArray(proof.target) ||
    !proof.target.length ||
    !proof.repo ||
    typeof proof.base !== 'string' ||
    !/^[a-f0-9]{40}$/.test(proof.base) ||
    typeof proof.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(proof.digest)
  ) {
    return null;
  }
  return proof;
}

/** @param {any} proof */
export function evidenceDetails(proof) {
  const targets = proof.target.map((/** @type {string|string[]} */ target) =>
    Array.isArray(target) ? target.join(' · ') : target
  );
  return html`<div>
    ${proof.result === 'target_absent' ? '대상 없음' : '예산 초과 해소'} · 대상
    ${targets.join(', ')} · 저장소 ${proof.repo} · 기준 커밋
    ${proof.base.slice(0, 7)}
  </div>`;
}

/** @param {any} result */
export function amendmentResult(result) {
  if (!result || result.busy) {
    return nothing;
  }
  if (result.ok) {
    const label = result.status === 'existing' ? '기존 세션 연결' : '세션 열림';
    return `${label} · ${result.session_ref} · 판본 ${result.revision}`;
  }
  return result.conflict
    ? '충돌: ' + result.reason
    : (result.error ?? '결과 확인 못 함 · 다시 시도');
}
