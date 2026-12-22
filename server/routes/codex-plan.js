import fs from 'node:fs/promises';
import { codexAccountAuthFile } from '../worker/codex-account-home.js';

// A login record is a few kilobytes; a larger file is not one.
const MAX_LOGIN_BYTES = 1024 * 1024;

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The Codex account identity of a login's `auth.json`: the `id_token`
 * payload, decoded only for list comparison and historical display.
 * The key is `user::workspace` exactly as
 * `codex-auth list --json` prints `account_key`.
 *
 * @param {Buffer|string} bytes
 */
export function codexLoginOf(bytes) {
  /** @type {unknown} */
  let doc;
  try {
    doc = JSON.parse(String(bytes));
  } catch {
    return null;
  }
  if (!isRecord(doc) || !isRecord(doc.tokens)) {
    return null;
  }
  const id_token = nonEmptyString(doc.tokens.id_token);
  const parts = id_token ? id_token.split('.') : [];
  if (parts.length < 2) {
    return null;
  }
  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(payload)) {
    return null;
  }
  const claim = isRecord(payload['https://api.openai.com/auth'])
    ? payload['https://api.openai.com/auth']
    : {};
  const user =
    nonEmptyString(claim.chatgpt_user_id) ?? nonEmptyString(claim.user_id);
  const workspace =
    nonEmptyString(claim.chatgpt_account_id) ??
    nonEmptyString(doc.tokens.account_id);
  if (!user || !workspace) {
    return null;
  }
  return {
    identity: {
      key: `${user}::${workspace}`,
      email: nonEmptyString(payload.email)
    },
    plan:
      parts.length === 3 &&
      parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part)) &&
      (!doc.tokens.account_id || doc.tokens.account_id === workspace) &&
      Number.isSafeInteger(payload.iat) &&
      (payload.exp === undefined ||
        (Number.isSafeInteger(payload.exp) && payload.exp > payload.iat))
        ? claim.chatgpt_plan_type
        : null,
    issued: payload.iat
  };
}

/** @param {unknown} raw */
function planId(raw) {
  const value = nonEmptyString(raw)?.trim();
  return value &&
    /^[a-z][a-z0-9_-]{0,63}$/i.test(value) &&
    !/^sk-/i.test(value) &&
    value.toLowerCase() !== 'unknown'
    ? value
    : null;
}

/**
 * @param {string} root
 * @param {string} key
 * @param {number} now_ms
 */
async function lastPlanOf(root, key, now_ms) {
  try {
    const file = await fs.open(
      codexAccountAuthFile(root, key),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_LOGIN_BYTES) {
        return null;
      }
      const login = codexLoginOf(await file.readFile());
      if (!login || login.identity.key !== key) {
        return null;
      }
      const value = planId(login.plan);
      const issued = login.issued;
      if (!value || issued <= 0 || issued * 1000 > now_ms) {
        return null;
      }
      return { value, observedAt: new Date(issued * 1000).toISOString() };
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/**
 * Keep local login history out of the usage cache and account policy.
 *
 * @param {import('./codex-usage.js').UsageAccount[]} accounts
 * @param {string} root
 * @param {number} now_ms
 */
export async function displayAccounts(accounts, root, now_ms) {
  return Promise.all(
    accounts.map(async (account) => {
      const plan = planId(account.plan);
      const listed = account.plan?.trim();
      if (
        (listed && listed.toLowerCase() !== 'unknown') ||
        !/^[^:\s]+::[^:\s]+$/.test(account.key)
      ) {
        return { ...account, plan };
      }
      const last_plan = await lastPlanOf(root, account.key, now_ms);
      return {
        ...account,
        plan,
        ...(last_plan ? { lastPlan: last_plan } : {})
      };
    })
  );
}
