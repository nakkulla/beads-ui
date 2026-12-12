/**
 * A coordinator-confirmed PR subject of a verify operation. The same operation
 * can be adopted by multiple PRs whose inputs yield the same candidate tree.
 *
 * @typedef {{ pr_number: number, pr_url: string, head_sha: string, at: number, reason: string, base_changed: boolean }} PrVerificationDisplay
 */

/**
 * @param {Record<string, import('./queue-store.js').RepoOperation>} operations
 * @param {any} candidate
 * @param {string} operation_id
 * @param {{ tree_sha: string, script_blob_sha: string, script_mode: string }} identity
 * @param {boolean} retry
 * @returns {PrVerificationDisplay|null}
 */
export function describePrVerification(
  operations,
  candidate,
  operation_id,
  identity,
  retry
) {
  if (
    candidate.final_sha !== undefined ||
    candidate.base_only ||
    !candidate.pr_url ||
    !Number.isInteger(candidate.pr_number)
  ) {
    return null;
  }
  const previous = Object.entries(operations)
    .flatMap(([id, operation]) => {
      const binding = operation.pr_verifications?.[candidate.bead_id];
      return id !== operation_id &&
        binding &&
        binding.pr_url === candidate.pr_url &&
        binding.pr_number === candidate.pr_number &&
        operation.repo_id === candidate.repo &&
        operation.target_base === candidate.target_base &&
        operation.started_at !== null &&
        binding.at <= candidate.display_requested_at
        ? [{ operation, binding }]
        : [];
    })
    .sort((left, right) => right.binding.at - left.binding.at)[0];
  const base_changed =
    !!previous && previous.operation.effective_base_sha !== candidate.base_sha;
  const head_changed =
    !!previous && previous.binding.head_sha !== candidate.head_sha;
  const updated_by_server =
    candidate.base_update_head_sha === candidate.head_sha;
  const inputs_changed =
    previous &&
    (previous.operation.target_tree !== identity.tree_sha ||
      previous.operation.script_blob_sha !== identity.script_blob_sha ||
      previous.operation.script_mode !== identity.script_mode);
  const reason =
    retry && !head_changed && !base_changed
      ? 'retry'
      : base_changed && (!head_changed || updated_by_server)
        ? 'base_changed'
        : head_changed
          ? 'head_changed'
          : inputs_changed
            ? 'changed'
            : 'initial';
  return {
    pr_number: candidate.pr_number,
    pr_url: candidate.pr_url,
    head_sha: candidate.head_sha,
    at: candidate.display_requested_at,
    reason,
    base_changed
  };
}

/**
 * @param {unknown} raw_operations
 * @param {string} bead_id
 * @param {any} observation
 * @param {string|null} repo_id
 * @param {string|null} base_sha
 */
export function currentPrVerification(
  raw_operations,
  bead_id,
  observation,
  repo_id,
  base_sha
) {
  const pr = observation?.pr;
  if (
    !raw_operations ||
    typeof raw_operations !== 'object' ||
    pr?.state !== 'OPEN' ||
    !repo_id ||
    !base_sha
  ) {
    return null;
  }
  const matches = Object.entries(
    /** @type {Record<string, import('./queue-store.js').RepoOperation>} */ (
      raw_operations
    )
  )
    .flatMap(([operation_id, operation]) => {
      const binding = operation?.pr_verifications?.[bead_id];
      if (
        operation?.kind !== 'verify' ||
        operation.target === 'base_only' ||
        operation.superseded_by ||
        operation.repo_id !== repo_id ||
        operation.target_base !== pr.base_ref ||
        operation.effective_base_sha !== base_sha ||
        !binding ||
        binding.pr_number !== pr.number ||
        binding.pr_url !== pr.url ||
        binding.head_sha !== pr.head_sha
      ) {
        return [];
      }
      return [{ operation_id, operation, binding }];
    })
    .sort((left, right) => right.binding.at - left.binding.at);
  const current = matches[0];
  if (
    !current ||
    matches[1]?.binding.at === current.binding.at ||
    (!['queued', 'running', 'retry_pending'].includes(
      current.operation.state
    ) &&
      !(
        current.operation.state === 'failed' &&
        observation.verify?.operation_id === current.operation_id
      ))
  ) {
    return null;
  }
  return {
    operation_id: current.operation_id,
    pr_number: current.binding.pr_number,
    head_sha: current.binding.head_sha,
    target_base: current.operation.target_base,
    base_sha,
    repo_id,
    reason: current.binding.reason,
    base_changed: current.binding.base_changed
  };
}
