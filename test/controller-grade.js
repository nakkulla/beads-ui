import { Buffer } from 'node:buffer';

/** @param {Record<string,unknown>} [payload]
 * @param {boolean} [read_only] */
export async function gradeRequest(payload, read_only = false) {
  const { handleMessage } = await import('../server/ws/connection.js');
  /** @type {any} */
  let reply;
  const socket = {
    read_only,
    /** @param {string} frame */
    send(frame) {
      reply = JSON.parse(frame);
    }
  };
  const type = payload
    ? 'controller-grade-table-set'
    : 'controller-grade-table-get';
  await handleMessage(
    /** @type {any} */ (socket),
    Buffer.from(JSON.stringify({ id: 'test', type, payload }))
  );
  return reply;
}

/** @param {any} snapshot
 * @param {any} rows */
export function gradeEdit(snapshot, rows) {
  return {
    version: 1,
    expected_revision: snapshot.revision,
    contract_digest: snapshot.capabilities.contract_digest,
    rows
  };
}
