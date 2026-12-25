const GUARDED = new Set([
  'worker-queue-place',
  'worker-queue-reorder',
  'worker-queue-remove',
  'worker-queue-toggle',
  'worker-automation-toggle',
  'worker-queue-set-slots',
  'worker-queue-set-serial-lane-count',
  'worker-queue-set-placement-strategy',
  'worker-queue-set-orchestration-defaults',
  'worker-queue-set-repo-ops-auto-resolve',
  'worker-queue-set-spec-authoring-auto-open',
  'worker-repo-ops-opt-out-toggle',
  'worker-provider-limit-policy-set',
  'worker-merge-auto-toggle',
  'worker-merge-queue-add',
  'worker-merge-queue-add-all',
  'worker-merge-queue-remove',
  'worker-merge-shelve',
  'worker-attempt-resume',
  'worker-attempt-pause',
  'worker-attempt-withdraw',
  'worker-attempt-retry-now',
  'worker-queue-start-now',
  'worker-discard',
  'worker-discard-abandon',
  'worker-cleanup-retry',
  'worker-revise-approve',
  'worker-revise-fix',
  'worker-conversation-handoff',
  'worker-pr-wait-settle'
]);

/**
 * Bind each click to the revision of the workspace the person was looking at.
 * Old servers only understand the original fields. A direct merge already
 * carries its complete PR pin and never permits a retry.
 *
 * @param {((type:string,payload?:any)=>Promise<any>)|undefined} send
 * @param {(root_dir:string)=>any} queueOf
 * @param {(message:string)=>void} report
 */
export function queueActionTransport(send, queueOf, report) {
  if (!send) {
    return undefined;
  }
  /** @param {string} type
   * @param {any} [payload] */
  return (type, payload) => {
    if (
      !GUARDED.has(type) ||
      payload?.auto_position ||
      payload?.append_preview
    ) {
      return send(type, payload);
    }
    const queue = queueOf(payload?.root_dir || '');
    if (queue?.queue_actions !== 1) {
      return send(type, payload);
    }
    const request = {
      expected_revision: queue.revision,
      ...payload,
      queue_actions: 1
    };
    if (type === 'worker-merge-queue-remove' && payload.all) {
      request.targets = (queue.merge_queue || []).map(
        (/** @type {any} */ row) => row.bead_id
      );
    }
    return send(type, request).then((reply) => {
      if (reply?.conflict) {
        const id =
          payload.bead_id ||
          payload.attempt_id ||
          payload.root_dir ||
          '대기열 설정';
        report(
          id +
            ' · 대상이나 설정이 바뀌어 적용하지 않았습니다. 최신 상태에서 다시 선택하세요.'
        );
        return { ...reply, guarded: true };
      }
      return reply;
    });
  };
}

/**
 * The shared resume dialog supports legacy conflict retries. Keep its
 * terminal answer for the duration of this click. A forced resume already has
 * its result line, so the dialog is not given a reason to repeat.
 *
 * @param {(payload:Record<string,unknown>)=>Promise<any>} send
 */
export function resumeSelection(send) {
  /** @type {any} */
  let stopped;
  /** @param {Record<string,unknown>} payload */
  return async (payload) => {
    const result = stopped || (await send(payload));
    if (result?.guarded) {
      stopped = result;
    }
    return result?.force ? { ...result, reason: null } : result;
  };
}
