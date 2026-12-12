/**
 * A model reported for one execution turn. The execution id binds a child
 * response to its existing role evidence, and stays on the server.
 *
 * @typedef {{ provider: string, source: 'response'|'turn_context'|'usage', turn_id: string, model: string|null, execution_id?: string }} ModelObservation
 */

/** @param {unknown} value */
export function observedModelId(value) {
  return typeof value === 'string' &&
    /^[a-z\d][a-z\d._:/-]*$/i.test(value) &&
    /\d/.test(value) &&
    !/^(?:opus|sonnet|fable|haiku|astra|sol|terra|luna)[-_.:]\d/i.test(
      value.replace(/^(?:claude|codex|agy):/, '')
    ) &&
    !/^(?:unknown|synthetic|default)(?:[-_:]|$)/i.test(value)
    ? value
    : null;
}

/**
 * Keep one fact per turn at its strongest source. A conflict at that source
 * stays unresolved even after repeated reads of one side.
 *
 * @param {unknown} input
 * @returns {ModelObservation[]}
 */
export function normalizeModelObservations(input) {
  if (!Array.isArray(input)) {
    return [];
  }
  const rank = { usage: 0, turn_context: 1, response: 2 };
  /** @type {Map<string, ModelObservation>} */
  const turns = new Map();
  for (const value of input) {
    if (
      !value ||
      typeof value !== 'object' ||
      typeof value.provider !== 'string' ||
      !Object.hasOwn(rank, value.source) ||
      typeof value.turn_id !== 'string' ||
      value.turn_id.length === 0
    ) {
      continue;
    }
    const model = observedModelId(value.model);
    if (model === null && value.model !== null) {
      continue;
    }
    const execution_id =
      typeof value.execution_id === 'string' && value.execution_id
        ? value.execution_id
        : null;
    /** @type {ModelObservation} */
    const next = {
      provider: value.provider,
      source: value.source,
      turn_id: value.turn_id,
      model,
      ...(execution_id ? { execution_id } : {})
    };
    const key = JSON.stringify([next.provider, execution_id, next.turn_id]);
    const prior = turns.get(key);
    if (!prior || rank[next.source] > rank[prior.source]) {
      turns.set(key, next);
    } else if (
      rank[next.source] === rank[prior.source] &&
      prior.model !== model
    ) {
      turns.set(key, { ...prior, model: null });
    }
  }
  return [...turns.values()];
}

/**
 * Lift evidence from provider responses or the Codex turn record. The caller
 * proves attempt boundaries and child linkage before persisting the result.
 *
 * @param {string} provider
 * @param {any} record
 * @returns {ModelObservation|null}
 */
export function liftModelObservation(provider, record) {
  if (!record || typeof record !== 'object') {
    return null;
  }
  let model = null;
  let turn_id = null;
  let execution_id = null;
  /** @type {ModelObservation['source']} */
  let source = 'response';
  if (provider === 'claude' && record.type === 'assistant') {
    execution_id =
      typeof record.parent_tool_use_id === 'string'
        ? record.parent_tool_use_id
        : null;
    if (record.isSidechain === true && !execution_id) {
      return null;
    }
    model = observedModelId(record.message?.model);
    turn_id = record.message?.id;
  } else if (provider === 'codex') {
    if (record.type === 'turn_context') {
      source = 'turn_context';
      model = observedModelId(record.payload?.model);
      turn_id = record.payload?.turn_id;
    } else if (record.type === 'token_usage_record') {
      model = observedModelId(
        record.payload?.response?.model ?? record.payload?.response_model
      );
      turn_id = record.payload?.turn_id;
    }
  } else if (provider === 'agy') {
    if (
      record.type === 'PLANNER_RESPONSE' &&
      record.source === 'MODEL' &&
      record.status === 'DONE' &&
      Number.isInteger(record.step_index)
    ) {
      model = observedModelId(record.model);
      turn_id = `step:${record.step_index}`;
    } else if (
      record.event === 'result' &&
      record.result?.status === 'SUCCESS'
    ) {
      model = observedModelId(
        record.result.actual_model ?? record.result.model
      );
      turn_id = 'result';
    } else if (record.actual_model && record.process_started === true) {
      model = observedModelId(record.actual_model);
      turn_id = 'result';
    }
  }
  if (model === null || typeof turn_id !== 'string' || turn_id.length === 0) {
    return null;
  }
  return {
    provider,
    source,
    turn_id,
    model,
    ...(execution_id ? { execution_id } : {})
  };
}

/**
 * Read the model option the command will actually deliver. Walk only the
 * flags preceding the positional prompt and skip options with opaque values.
 *
 * @param {string} runner
 * @param {string[]} args
 * @returns {string|null}
 */
export function requestedModelFromArgv(runner, args) {
  const flags = runner === 'codex' ? ['-m', '--model'] : ['--model'];
  const opaque_flags = new Set([
    '-c',
    '--config',
    '--append-system-prompt',
    '--system-prompt',
    '--settings',
    '--permission-mode',
    '--output-format',
    '--session-id',
    '--resume',
    '--conversation',
    '--effort',
    '--sandbox',
    '--ask-for-approval',
    '--cd',
    '--add-dir',
    '--profile'
  ]);
  const start =
    runner === 'claude' &&
    args[0] === 'run' &&
    args[2] === '--share-history' &&
    args[3] === '--'
      ? 4
      : 0;
  for (let index = start; index < args.length; index += 1) {
    const arg = args[index];
    if (flags.includes(arg)) {
      const id = args[index + 1];
      return typeof id === 'string' && id.length > 0 ? id : null;
    }
    if (arg.startsWith('--model=')) {
      return arg.slice('--model='.length) || null;
    }
    if (runner === 'codex' && ['resume', 'fork'].includes(arg)) {
      if (args[index + 1] && !args[index + 1].startsWith('-')) {
        index += 1;
      }
    } else if (
      opaque_flags.has(arg) ||
      (runner === 'agy' && ['-i', '-p'].includes(arg))
    ) {
      index += 1;
    } else if (arg === '--' || (!arg.startsWith('-') && arg !== 'exec')) {
      break;
    }
  }
  return null;
}

/**
 * A runner can refuse a requested model after accepting the command. Infer
 * unavailability only from an error record or stderr naming the request.
 *
 * @param {string} id
 * @param {any[]} records
 * @param {string|null} stderr
 */
export function modelRequestUnavailable(id, records, stderr) {
  const exact_id = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names_request = new RegExp(
    `(?:^|[^a-z\\d._:/-])${exact_id}(?=$|[^a-z\\d._:/-]|\\.(?![a-z\\d]))`,
    'i'
  );
  const temporary =
    /\b(?:rate[ _-]?limit|quota|temporar(?:y|ily)|overload(?:ed)?|retry[ _-]?after|try again (?:later|soon|shortly|in)|right now|capacity)\b/i;
  /** @param {string} message */
  function refusalText(message) {
    return message.split(/\b(?:instead|alternatively|try using)\b/i)[0];
  }
  /** @param {string} text */
  function namesOtherModel(text) {
    return (
      text.match(/\b(?:claude|gpt|gemini)-[a-z0-9.-]*[a-z0-9]/gi) || []
    ).some((model) => model.toLowerCase() !== id.toLowerCase());
  }
  /**
   * @param {unknown} value
   */
  function refusesRequest(value) {
    if (typeof value !== 'string' || temporary.test(value)) {
      return false;
    }
    const text = refusalText(value);
    return (
      names_request.test(text) &&
      !namesOtherModel(text) &&
      /\bmodel\b/i.test(text) &&
      /\b(?:not (?:found|available|supported|allowed|accessible|exist|have access)|does not exist|unsupported|invalid)\b/i.test(
        text
      )
    );
  }
  if ((stderr || '').split(/\r?\n/).some(refusesRequest)) {
    return true;
  }
  /** @param {any} error */
  function targetsOtherModel(error) {
    return [error?.requested_model, error?.model_id, error?.model].some(
      (target) => typeof target === 'string' && target !== id
    );
  }
  /** @param {any} error */
  function isModelRefusal(error) {
    if (typeof error === 'string') {
      return refusesRequest(error);
    }
    if (!error || typeof error !== 'object') {
      return false;
    }
    const message = error.message ?? error.diagnostics ?? error.error_message;
    const code = String(error.code ?? error.error_code ?? '').toLowerCase();
    if (
      targetsOtherModel(error) ||
      temporary.test(code.replaceAll('_', ' ')) ||
      (typeof message === 'string' &&
        (temporary.test(message) || namesOtherModel(refusalText(message)))) ||
      Number(error.status ?? error.status_code) === 429
    ) {
      return false;
    }
    return (
      [
        'model_not_found',
        'model_unavailable',
        'unsupported_model',
        'invalid_model'
      ].includes(code) || refusesRequest(message)
    );
  }
  return records.some((record) => {
    if (
      record?.isSidechain ||
      record?.parent_tool_use_id ||
      targetsOtherModel(record)
    ) {
      return false;
    }
    if (record?.type === 'result' && record.is_error === true) {
      return (
        isModelRefusal(
          record.error && typeof record.error === 'object'
            ? { ...record, ...record.error }
            : record
        ) ||
        isModelRefusal(record.result) ||
        (Array.isArray(record.errors) && record.errors.some(isModelRefusal))
      );
    }
    if (record?.event === 'result' && record.result?.status !== 'SUCCESS') {
      const result = record.result;
      return (
        !targetsOtherModel(result) &&
        isModelRefusal(
          result?.error && typeof result.error === 'object'
            ? { ...result, ...result.error }
            : result
        )
      );
    }
    return (
      (record?.type === 'error' ||
        record?.type === 'turn.failed' ||
        record?.event === 'error') &&
      isModelRefusal(
        record.error && typeof record.error === 'object'
          ? { ...record, ...record.error }
          : (record.error ?? record)
      )
    );
  });
}
