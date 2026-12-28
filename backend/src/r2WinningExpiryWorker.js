'use strict';

/**
 * PessoasAqui — R2 Stage 30Y-E4: bounded batch expiry worker for pending
 * winning R2 media messages at the DB-authoritative 48h boundary.
 *
 * Discovers expired pending winner envelopes (SKIP LOCKED) and delegates each
 * message to expireWinningR2Media(), which atomically creates the EXPIRED
 * receipt + content-free expiration notice, deletes the e2ee_messages row,
 * inserts the immutable EXPIRED physical retirement intent (triggering GC job
 * enqueue in migration 026), and emits a committed revocation event.
 */
const { expireWinningR2Media } = require('./r2StagedWinningMediaTerminalizer');

const MAX_BATCH = 32;

function validMessageId(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(v);
}

async function discoverExpiredWinningMessages({ withTransaction, limit = 16 } = {}) {
  if (typeof withTransaction !== 'function' ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH) {
    throw new TypeError('Trusted transaction and bounded batch size required');
  }
  return withTransaction(async tx => {
    const found = await tx(
      `SELECT m.id AS message_id
         FROM public.e2ee_messages AS m
         JOIN public.message_r2_objects AS p ON p.message_id = m.id
        WHERE m.r2_winning_object_key IS NOT NULL
          AND m.delivery_state = 'PENDING'
          AND m.is_delivered IS FALSE
          AND m.is_cancelled IS NOT TRUE
          AND m.expires_at <= clock_timestamp()
          AND p.r2_winner_attach_mode IS TRUE
          AND p.state = 'ATTACHED'
        ORDER BY m.expires_at ASC, m.id ASC
        LIMIT $1::integer
        FOR UPDATE OF m SKIP LOCKED`,
      [limit]
    );
    if (!found || !Array.isArray(found.rows) ||
        found.rowCount !== found.rows.length || found.rows.length > limit) {
      throw new Error('R2_EXPIRY_INVALID_DISCOVERY_RESULT');
    }
    const seen = new Set();
    return Object.freeze(found.rows.map(row => {
      if (!validMessageId(row.message_id) || seen.has(row.message_id)) {
        throw new Error('R2_EXPIRY_INVALID_CANDIDATE');
      }
      seen.add(row.message_id);
      return row.message_id;
    }));
  });
}

async function processExpiredWinningMessagesBatch({
  withTransaction, limit = 16, signal
} = {}) {
  if (signal !== undefined && typeof signal.aborted !== 'boolean') {
    throw new TypeError('Valid AbortSignal required');
  }
  if (signal?.aborted) return Object.freeze([]);
  const ids = await discoverExpiredWinningMessages({ withTransaction, limit });
  const outcomes = [];
  for (const messageId of ids) {
    if (signal?.aborted) break;
    const res = await expireWinningR2Media({ withTransaction, messageId });
    outcomes.push(Object.freeze({
      messageId,
      success: res?.success === true,
      state: res?.state || null,
      code: res?.code || null,
      duplicate: res?.duplicate === true
    }));
  }
  return Object.freeze(outcomes);
}

module.exports = {
  MAX_BATCH,
  discoverExpiredWinningMessages,
  processExpiredWinningMessagesBatch
};
