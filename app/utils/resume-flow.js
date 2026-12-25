import { resolveContinuationMismatch } from './continuation-dialog.js';
import { resumeRefusalSentence } from './failure-sentences.js';
import { requestResumeInstructions } from './resume-instructions-dialog.js';
import { showToast } from './toast.js';

/** @param {string|undefined} kind */
export function resumeButtonKind(kind) {
  return kind === 'settlement' || kind === 'restart' ? kind : 'session';
}

/**
 * Run the whole manual resume flow once (UI-6g3t §5.1): ask for instructions,
 * send, adopt, retry ONE conflict, cross a provider boundary if the server
 * reports one, and surface a refusal as a toast.
 *
 * Two ownerships live here rather than in the three screens that used to copy
 * this. First, the base payload: every send of the flow — first, conflict
 * retry, continuation resend, `refresh` resend — carries the same
 * `instructions`, so an answer typed once cannot be dropped by one branch.
 * `human_resume` is the stop the person saw as the dialog opened (UI-npf7):
 * every send names it, whatever stop the screen has moved on to, and its text
 * goes as `grant` when the server says text for that stop is a permission.
 * Second, the one-shot conflict retry: the mismatch path does NOT add its own,
 * because `resolveContinuationMismatch`'s `refresh` loop already reopens the
 * dialog with fresh facts.
 *
 * `transport` is one send with no retry of its own; it adds `attempt_id` and an
 * `expected_revision` read at call time, so adopting each reply's queue first
 * is what makes the next send's revision current.
 *
 * @param {{
 *   context: { bead_id?: string, kind?: 'session'|'settlement'|'restart', tuple?: string, human_resume?: { stop_id: string, grant: boolean }|null },
 *   transport: (payload: Record<string, unknown>) => Promise<any>,
 *   adopt?: (res: any) => void
 * }} options
 * @returns {Promise<any|null>} null = 사용자가 취소
 */
export async function runResumeFlow(options) {
  const { context, transport, adopt } = options;
  const { bead_id, kind, tuple } = context;
  const stop = context.human_resume;
  const text =
    kind === 'restart'
      ? ''
      : await requestResumeInstructions({
          bead_id,
          kind,
          tuple,
          grant: stop?.grant === true
        });
  if (text === null) {
    return null;
  }
  /** @type {Record<string, unknown>} */
  const base = {
    ...(kind === 'restart' ? { restart: true } : {}),
    ...(stop ? { stop_id: stop.stop_id } : {}),
    ...(text === ''
      ? {}
      : stop?.grant === true
        ? { grant: text }
        : { instructions: text })
  };
  let res = await transport({ ...base });
  adopt?.(res);
  if (res && res.conflict) {
    res = await transport({ ...base });
    adopt?.(res);
  }
  res = await resolveContinuationMismatch(
    res,
    (continuation, decision_token) =>
      transport({ ...base, continuation, decision_token }),
    { onResult: adopt, refresh: () => transport({ ...base }) }
  );
  if (res && res.resumed === false && !res.conflict && res.reason) {
    const label =
      kind === 'settlement'
        ? '정리 재시도'
        : kind === 'restart'
          ? '처음부터 시작'
          : '작업 재개';
    showToast(
      resumeRefusalSentence(res.reason, label, res.route_change),
      'error',
      3600
    );
  } else if (res && res.resumed === true && res.pending) {
    const unsent = res.reason === 'resume_reserved' && text !== '';
    showToast(
      unsent
        ? '앞서 예약한 재개를 그대로 둡니다 — 이번에 적은 글은 전달하지 않습니다'
        : res.pending === 'slot_wait'
          ? '재개를 예약했습니다 — 자리가 나면 이어집니다'
          : '재개를 예약했습니다 — 확인되면 이어집니다',
      unsent ? 'warning' : 'info',
      3600
    );
  }
  return res;
}
