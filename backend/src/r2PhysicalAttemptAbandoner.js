'use strict';

/**
 * PessoasAqui — R2 Stage 30Y-E4: orphan and losing physical attempt abandoner.
 *
 * Eliminates orphan objects in Cloudflare R2 arising from:
 *  (a) Losing upload attempts when another attempt has already won
 *      (message_r2_winning_attempts exists for message_id with a different key);
 *  (b) Abandoned/uncompleted upload attempts whose logical parent reservation
 *      lease expired beyond the safety horizon (lease expired > 3h AND
 *      reserved_at > 4h ago) with no winning attempt, envelope, or receipt.
 *
 * Lock order matches the rest of the R2 subsystem:
 *   message_r2_objects -> message_r2_upload_attempts ->
 *   r2_attempt_verification_claims -> r2_put_capability_windows ->
 *   r2_physical_retirement_intents (which atomically enqueues
 *   r2_physical_delete_jobs via migration 026 trigger).
 *
 * Attempts that never had a PUT capability issued (state = 'ALLOCATED' and
 * absent from r2_put_capability_windows) transition directly to 'ABANDONED'
 * without creating a pointless R2 DeleteObject job.
 */
const { validateOpaqueObjectKey } = require('./r2CiphertextAdapter');
const { sealPutKeyForRetirement } = require('./r2PutRetirementFence');

const MAX_BATCH = 32;
const DEFAULT_ORPHAN_LEASE_HOURS = 3;
const DEFAULT_ORPHAN_RESERVED_HOURS = 4;

function validMessageId(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(v);
}

function validGeneration(v) {
  return Number.isSafeInteger(v) && v >= 1 && v <= 5;
}

async function discoverAbandonableR2Attempts({
  withTransaction,
  limit = 16,
  orphanLeaseGraceHours = DEFAULT_ORPHAN_LEASE_HOURS,
  orphanReservedGraceHours = DEFAULT_ORPHAN_RESERVED_HOURS
} = {}) {
  if (typeof withTransaction !== 'function' ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH ||
      !Number.isSafeInteger(orphanLeaseGraceHours) || orphanLeaseGraceHours < 1 || orphanLeaseGraceHours > 720 ||
      !Number.isSafeInteger(orphanReservedGraceHours) || orphanReservedGraceHours < 1 || orphanReservedGraceHours > 720) {
    throw new TypeError('Trusted transaction and bounded abandonment options required');
  }
  return withTransaction(async tx => {
    const found = await tx(
      `SELECT a.object_key, a.message_id, a.generation
         FROM public.message_r2_upload_attempts AS a
         JOIN public.message_r2_objects AS p ON p.message_id = a.message_id
        WHERE a.state IN ('ALLOCATED','PUT_ISSUED','VERIFYING')
          AND NOT EXISTS (
            SELECT 1 FROM public.message_r2_winning_attempts w
             WHERE w.object_key = a.object_key
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.e2ee_messages e
             WHERE e.r2_winning_object_key = a.object_key
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.r2_attempt_verification_claims c
             WHERE c.object_key = a.object_key
               AND c.state = 'RUNNING'
               AND c.lease_expires_at >= clock_timestamp()
          )
          AND (
            -- Case 1: another attempt already won for this logical message
            EXISTS (
              SELECT 1 FROM public.message_r2_winning_attempts w2
               WHERE w2.message_id = a.message_id
                 AND w2.object_key <> a.object_key
            )
            OR (
              -- Case 2: logical reservation expired without ever producing a winner/message
              p.state = 'RESERVED'
              AND p.upload_lease_expires_at IS NOT NULL
              AND p.upload_lease_expires_at < clock_timestamp() - ($2::integer * interval '1 hour')
              AND p.reserved_at < clock_timestamp() - ($3::integer * interval '1 hour')
              AND NOT EXISTS (
                SELECT 1 FROM public.message_r2_winning_attempts w3 WHERE w3.message_id = a.message_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM public.e2ee_messages m WHERE m.id = a.message_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM public.message_delivery_receipts r WHERE r.message_id = a.message_id
              )
            )
          )
        ORDER BY a.created_at ASC, a.object_key ASC
        LIMIT $1::integer
        FOR UPDATE OF a SKIP LOCKED`,
      [limit, orphanLeaseGraceHours, orphanReservedGraceHours]
    );
    if (!found || !Array.isArray(found.rows) ||
        found.rowCount !== found.rows.length || found.rows.length > limit) {
      throw new Error('R2_ABANDON_INVALID_DISCOVERY_RESULT');
    }
    const seen = new Set();
    return Object.freeze(found.rows.map(row => {
      validateOpaqueObjectKey(row.object_key);
      const gen = Number(row.generation);
      if (!validMessageId(row.message_id) || !validGeneration(gen) || seen.has(row.object_key)) {
        throw new Error('R2_ABANDON_INVALID_CANDIDATE');
      }
      seen.add(row.object_key);
      return Object.freeze({
        objectKey: row.object_key,
        messageId: row.message_id,
        generation: gen
      });
    }));
  });
}

async function abandonSingleR2Attempt({
  withTransaction,
  objectKey,
  messageId,
  generation,
  orphanLeaseGraceHours = DEFAULT_ORPHAN_LEASE_HOURS,
  orphanReservedGraceHours = DEFAULT_ORPHAN_RESERVED_HOURS
} = {}) {
  if (typeof withTransaction !== 'function') throw new TypeError('Trusted transaction required');
  validateOpaqueObjectKey(objectKey);
  if (!validMessageId(messageId) || !validGeneration(generation) ||
      !Number.isSafeInteger(orphanLeaseGraceHours) || orphanLeaseGraceHours < 1 || orphanLeaseGraceHours > 720 ||
      !Number.isSafeInteger(orphanReservedGraceHours) || orphanReservedGraceHours < 1 || orphanReservedGraceHours > 720) {
    throw new TypeError('Valid physical attempt abandonment parameters required');
  }

  return withTransaction(async tx => {
    // 1. Parent lock first (matches allocator, PUT issuance, confirm, attach, terminalize)
    const parentRes = await tx(
      `SELECT object_key, state,
              (upload_lease_expires_at IS NOT NULL AND upload_lease_expires_at < clock_timestamp() - ($2::integer * interval '1 hour')) AS lease_orphan_due,
              (reserved_at < clock_timestamp() - ($3::integer * interval '1 hour')) AS reserved_orphan_due
         FROM public.message_r2_objects
        WHERE message_id = $1 FOR UPDATE`,
      [messageId, orphanLeaseGraceHours, orphanReservedGraceHours]
    );
    if (parentRes.rowCount !== 1) return Object.freeze({ abandoned: false, code: 'R2_ABANDON_PARENT_MISSING' });
    const parent = parentRes.rows[0];
    if (parent.object_key === objectKey) return Object.freeze({ abandoned: false, code: 'R2_ABANDON_LEGACY_KEY_FORBIDDEN' });

    // 2. Attempt lock
    const attemptRes = await tx(
      `SELECT object_key, message_id, generation, state
         FROM public.message_r2_upload_attempts
        WHERE object_key = $1 AND message_id = $2 AND generation = $3 FOR UPDATE`,
      [objectKey, messageId, generation]
    );
    if (attemptRes.rowCount !== 1) return Object.freeze({ abandoned: false, code: 'R2_ABANDON_ATTEMPT_MISSING' });
    const attempt = attemptRes.rows[0];
    if (attempt.state === 'ABANDONED') {
      return Object.freeze({ abandoned: true, duplicate: true, physicalDeleteQueued: false, objectKey });
    }
    if (attempt.state === 'VERIFIED') {
      return Object.freeze({ abandoned: false, code: 'R2_ABANDON_VERIFIED_FORBIDDEN' });
    }

    // 3. Verify either another attempt won OR parent reservation is proven orphan
    const winnerRes = await tx(
      `SELECT object_key FROM public.message_r2_winning_attempts WHERE message_id = $1`,
      [messageId]
    );
    const hasDifferentWinner = winnerRes.rowCount === 1 && winnerRes.rows[0].object_key !== objectKey;
    if (winnerRes.rowCount === 1 && winnerRes.rows[0].object_key === objectKey) {
      return Object.freeze({ abandoned: false, code: 'R2_ABANDON_IS_WINNER' });
    }
    if (!hasDifferentWinner) {
      const envRes = await tx(`SELECT 1 FROM public.e2ee_messages WHERE id = $1`, [messageId]);
      const recRes = await tx(`SELECT 1 FROM public.message_delivery_receipts WHERE message_id = $1`, [messageId]);
      if (parent.state !== 'RESERVED' || parent.lease_orphan_due !== true ||
          parent.reserved_orphan_due !== true || envRes.rowCount !== 0 || recRes.rowCount !== 0) {
        return Object.freeze({ abandoned: false, code: 'R2_ABANDON_NOT_ELIGIBLE' });
      }
    }

    // 4. Handle any verification claim: refuse active RUNNING lease; fail expired RUNNING lease
    const claimRes = await tx(
      `SELECT state, (lease_expires_at >= clock_timestamp()) AS lease_active
         FROM public.r2_attempt_verification_claims
        WHERE object_key = $1 FOR UPDATE`,
      [objectKey]
    );
    if (claimRes.rowCount === 1) {
      const c = claimRes.rows[0];
      if (c.state === 'COMPLETED') {
        return Object.freeze({ abandoned: false, code: 'R2_ABANDON_CLAIM_COMPLETED' });
      }
      if (c.state === 'RUNNING') {
        if (c.lease_active === true) {
          return Object.freeze({ abandoned: false, code: 'R2_ABANDON_CLAIM_ACTIVE' });
        }
        const failed = await tx(
          `UPDATE public.r2_attempt_verification_claims
              SET state = 'FAILED'
            WHERE object_key = $1 AND state = 'RUNNING' AND lease_expires_at < clock_timestamp()
            RETURNING object_key`,
          [objectKey]
        );
        if (failed.rowCount !== 1) throw new Error('R2_ABANDON_CLAIM_FAIL_CONFLICT');
      }
    }

    // 5. Check whether a PUT capability window was ever recorded for this attempt
    const putWindow = await tx(
      `SELECT object_key FROM public.r2_put_capability_windows WHERE object_key = $1 FOR UPDATE`,
      [objectKey]
    );
    const hadPutWindow = putWindow.rowCount === 1;
    if (!hadPutWindow && attempt.state !== 'ALLOCATED') {
      // Fail closed: PUT_ISSUED/VERIFYING without a PUT window ledger cannot be safely abandoned
      return Object.freeze({ abandoned: false, code: 'R2_ABANDON_PUT_WINDOW_UNKNOWN' });
    }
    if (hadPutWindow) {
      await sealPutKeyForRetirement({ tx, objectKey });
    }

    // 6. Transition attempt to ABANDONED
    const updated = await tx(
      `UPDATE public.message_r2_upload_attempts
          SET state = 'ABANDONED'
        WHERE object_key = $1 AND message_id = $2 AND generation = $3
          AND state IN ('ALLOCATED','PUT_ISSUED','VERIFYING')
        RETURNING object_key`,
      [objectKey, messageId, generation]
    );
    if (updated.rowCount !== 1) throw new Error('R2_ABANDON_STATE_CONFLICT');

    // 7. If a PUT capability was ever issued, insert irreversible ABANDONED retirement intent
    // (migration 026 AFTER INSERT trigger automatically enqueues r2_physical_delete_jobs)
    if (hadPutWindow) {
      const retired = await tx(
        `INSERT INTO public.r2_physical_retirement_intents (object_key, message_id, generation, reason)
         VALUES ($1, $2, $3, 'ABANDONED')
         ON CONFLICT (object_key) DO NOTHING
         RETURNING object_key`,
        [objectKey, messageId, generation]
      );
      if (retired.rowCount !== 1) throw new Error('R2_ABANDON_RETIREMENT_CONFLICT');
    }

    return Object.freeze({
      abandoned: true,
      duplicate: false,
      physicalDeleteQueued: hadPutWindow,
      objectKey,
      messageId,
      generation
    });
  });
}

async function processAbandonableR2AttemptsBatch({
  withTransaction,
  limit = 16,
  orphanLeaseGraceHours = DEFAULT_ORPHAN_LEASE_HOURS,
  orphanReservedGraceHours = DEFAULT_ORPHAN_RESERVED_HOURS,
  signal
} = {}) {
  if (signal !== undefined && typeof signal.aborted !== 'boolean') {
    throw new TypeError('Valid AbortSignal required');
  }
  if (signal?.aborted) return Object.freeze([]);
  const candidates = await discoverAbandonableR2Attempts({
    withTransaction, limit, orphanLeaseGraceHours, orphanReservedGraceHours
  });
  const outcomes = [];
  for (const c of candidates) {
    if (signal?.aborted) break;
    const res = await abandonSingleR2Attempt({
      withTransaction,
      objectKey: c.objectKey,
      messageId: c.messageId,
      generation: c.generation,
      orphanLeaseGraceHours,
      orphanReservedGraceHours
    });
    outcomes.push(res);
  }
  return Object.freeze(outcomes);
}

module.exports = {
  MAX_BATCH,
  DEFAULT_ORPHAN_LEASE_HOURS,
  DEFAULT_ORPHAN_RESERVED_HOURS,
  discoverAbandonableR2Attempts,
  abandonSingleR2Attempt,
  processAbandonableR2AttemptsBatch
};
