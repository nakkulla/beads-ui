import { sessionDefaultEnums, validateExecSpeeds } from './exec-enums.js';
import { reviewAutoSupport } from './execution-defaults.js';

/** A manual open paused before launch. */
export class SessionReviewReply extends Error {
  /** @param {Record<string, unknown>} payload */
  constructor(payload) {
    super('session_review');
    this.payload = payload;
  }
}

/**
 * @param {Record<string, any>} request
 * @param {string} workspace
 * @param {string} action
 * @param {() => number} revisionOf
 * @param {() => Promise<import('../bd.js').KvGetResult>} readDefaults
 */
export function manualReviewGate(
  request,
  workspace,
  action,
  revisionOf,
  readDefaults
) {
  /**
   * @param {string|null} runtime
   * @param {string} mode
   * @param {string|null} [session_id]
   * @returns {Promise<Record<string,string>>}
   */
  return async (runtime, mode, session_id = null) => {
    const target = {
      workspace,
      bead_id: request.bead_id,
      action,
      mode,
      runtime,
      session_id,
      revision: revisionOf()
    };
    const seen = request.review_target;
    const matches =
      seen &&
      Object.entries(target).every(([key, value]) => seen[key] === value);
    if (
      request.review_answers !== undefined &&
      (!request.review_answers ||
        typeof request.review_answers !== 'object' ||
        Array.isArray(request.review_answers) ||
        Object.keys(request.review_answers).some(
          (stage) => stage !== 'spec' && stage !== 'plan'
        ))
    ) {
      throw new SessionReviewReply({
        review_error: '세션 리뷰 단계를 확인하세요.'
      });
    }
    const enums = sessionDefaultEnums();
    /** @type {Record<string,string>} */
    const stages = {};
    /** @type {Record<string,unknown>} */
    const envelope = { runtime };
    if (runtime) {
      const read = await readDefaults();
      if (!read.ok || read.warning) {
        throw new SessionReviewReply({
          review_error: '저장소의 세션 리뷰 설정을 읽지 못했습니다.'
        });
      }
      for (const stage of ['spec', 'plan']) {
        const prefix = `${runtime}_${stage}_review_`;
        const model = read.value?.[prefix + 'model'];
        if (
          typeof model === 'string' &&
          enums[prefix + 'model'].includes(model)
        ) {
          // A valid stored model takes priority over any session-start answer.
          if (
            !['self', 'skip'].includes(model) &&
            read.value?.[prefix + 'effort'] === 'auto' &&
            !enums[prefix + 'effort'].includes('auto')
          ) {
            throw new SessionReviewReply({
              review_error:
                (stage === 'spec' ? '사양' : '계획') +
                ' 리뷰에 저장한 자동 추론 강도를 현재 설치에서 지원하지 않습니다.'
            });
          }
          continue;
        }
        stages[stage] =
          model == null || model === ''
            ? ''
            : '저장된 모델이 이 단계에서 지원되지 않습니다.';
        const answer = request.review_answers?.[stage];
        if (answer === undefined || !matches) {
          continue;
        }
        if (
          !answer ||
          typeof answer !== 'object' ||
          !Object.hasOwn(answer, 'model') ||
          (['self', 'skip'].includes(answer.model) &&
            (Object.hasOwn(answer, 'effort') ||
              Object.hasOwn(answer, 'speed'))) ||
          (answer.speed === 'fast' &&
            !validateExecSpeeds({
              [prefix + 'model']: answer.model,
              [prefix + 'speed']: answer.speed
            }).ok) ||
          Object.entries(answer).some(
            ([field, value]) =>
              !['model', 'effort', 'speed'].includes(field) ||
              typeof value !== 'string' ||
              !enums[prefix + field].includes(value)
          )
        ) {
          throw new SessionReviewReply({
            review_error: '세션 리뷰 선택값을 확인하세요.'
          });
        }
        envelope[stage] = answer;
      }
    }
    if (target.revision !== revisionOf()) {
      throw new SessionReviewReply({ conflict: true });
    }
    if (
      request.precheck === true ||
      (Object.hasOwn(request, 'review_target') && !matches) ||
      Object.keys(stages).some((stage) => !Object.hasOwn(envelope, stage))
    ) {
      throw new SessionReviewReply({
        review_target: target,
        review_stages: stages,
        ...(Object.keys(stages).length
          ? {
              review_auto: reviewAutoSupport(),
              review_fast_models: enums.impl_review_model.filter(
                (model) =>
                  validateExecSpeeds({
                    [runtime + '_spec_review_model']: model,
                    [runtime + '_spec_review_speed']: 'fast'
                  }).ok
              )
            }
          : {})
      });
    }
    return Object.keys(envelope).length > 1
      ? { WORKFLOW_SESSION_REVIEW: JSON.stringify(envelope) }
      : {};
  };
}
