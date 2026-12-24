/**
 * The mark of a window a person watches (worker-force-api spec §6): a 해결
 * 대화, a 스펙 작성 대화 and a 문의 대화 start with it. The force command does
 * not run inside a Worker attempt that lacks it, so an unattended run cannot
 * reach the force API by following its own procedure.
 *
 * It keeps the caller in the history true. It is no security boundary: a
 * process of the same account can set any variable.
 */
export const FORCE_CALLER_ENV = 'BDUI_FORCE_CALLER';

/** @type {Readonly<Record<string, string>>} */
export const CONVERSATION_FORCE_ENV = Object.freeze({
  [FORCE_CALLER_ENV]: 'conversation'
});
