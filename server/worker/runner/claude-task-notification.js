/**
 * @param {string} prompt
 * @param {'tool-use-id'|'task-id'|'status'} tag
 */
function notificationTag(prompt, tag) {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(prompt);
  return match?.[1].trim() || null;
}

/**
 * Claude delivers the same event as a queued attachment during work or
 * a user message after stopping. User-authored XML has no provider origin.
 *
 * @param {any} raw
 * @param {boolean} [include_result]
 */
export function claudeTaskNotification(raw, include_result = false) {
  if (raw.type === 'system' && raw.subtype === 'task_notification') {
    return {
      task_id: raw.task_id,
      launch_id: raw.tool_use_id,
      status: raw.status,
      ...(include_result ? { result: undefined } : {})
    };
  }
  let prompt = null;
  if (
    raw.type === 'attachment' &&
    raw.attachment?.type === 'queued_command' &&
    raw.attachment.commandMode === 'task-notification'
  ) {
    prompt = raw.attachment.prompt;
  } else if (raw.type === 'user' && raw.origin?.kind === 'task-notification') {
    prompt = raw.message?.content;
  } else if (raw.type === 'queue-operation' && raw.operation === 'enqueue') {
    prompt = raw.content;
  }
  if (
    typeof prompt !== 'string' ||
    !prompt.trimStart().startsWith('<task-notification>')
  ) {
    return null;
  }
  return {
    task_id: notificationTag(prompt, 'task-id'),
    launch_id: notificationTag(prompt, 'tool-use-id'),
    status: notificationTag(prompt, 'status'),
    ...(include_result
      ? { result: /<result>([\s\S]*)<\/result>/.exec(prompt)?.[1] }
      : {})
  };
}
