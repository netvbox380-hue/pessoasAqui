'use strict';

/**
 * PessoasAqui — R2 Stage 30Y-E4: physical retirement GC protocol.
 *
 * Operates exclusively on immutable physical keys recorded in
 * public.r2_physical_retirement_intents / public.r2_physical_delete_jobs
 * (migration 026). Legacy message_r2_objects DELETE_QUEUED GC remains
 * completely separate and unaffected.
 *
 * Guarantees:
 * - Bounded FIFO discovery with SKIP LOCKED (no worker pileups).
 * - Dual safety fences enforced in DB + application:
 *     (1) sealed PUT window + 120s late-PUT margin;
 *     (2) retired_at + 125s distributed active-read drain margin (> 120s max
 *         streaming gateway deadline) for recipient-readable winners.
 * - DB row locks are NEVER held across R2 network I/O.
 * - Monotonic claim_generation + UUID claim_token + 90s lease prevent stale
 *   worker finalization or double-finalization.
 * - Crash after R2 DeleteObject and before DB COMMIT recovers safely via
 *   idempotent S3 DeleteObject (204) on next claim after lease expiry.
 * - Transient R2 errors schedule exponential backoff past lease_until with
 *   sanitized error codes only (no URLs, secrets or raw SDK messages).
 */
const crypto = require('node:crypto');
const { validateOpaqueObjectKey } = require('./r2CiphertextAdapter');
const { authorizePhysicalR2Delete, SAFETY_SECONDS } = require('./r2PutRetirementFence');

const MAX_BATCH = 32;
const MAX_DELETE_PER_BATCH = 8;
const MAX_DELETE_TIMEOUT_MS = 30000;
const LEASE_SECONDS = 90;
const READ_DRAIN_SECONDS = 125;
const MAX_ATTEMPTS = 20;
const MAX_DELAY_SECONDS = 3600;
const VALID_REASONS = new Set(['DELIVERED', 'EXPIRED', 'CANCELLED', 'ABANDONED']);
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function validMessageId(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(v);
}

function validGeneration(v) {
  return Number.isSafeInteger(v) && v >= 1 && v <= 5;
}

function deny(code) {
  return Object.freeze({ claimed: false, committed: false, code });
}

function requireSignalOrUndefined(signal) {
  if (signal !== undefined && (
    typeof signal.aborted !== 'boolean' ||
    typeof signal.addEventListener !== 'function' ||
    typeof signal.removeEventListener !== 'function'
  )) {
    throw new TypeError('Valid AbortSignal required');
  }
}

async function discoverRetiredPhysicalDeletes({ withTransaction, limit = 16 } = {}) {
  if (typeof withTransaction !== 'function' ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH) {
    throw new TypeError('Trusted DB transaction and bounded batch size required');
  }
  return withTransaction(async tx => {
    const found = await tx(
      `SELECT j.object_key, j.message_id, j.generation, j.reason
         FROM public.r2_physical_delete_jobs AS j
         JOIN public.r2_physical_retirement_intents AS i
           ON i.object_key = j.object_key
          AND i.message_id = j.message_id
          AND i.generation = j.generation
          AND i.reason = j.reason
         JOIN public.r2_put_capability_windows AS p
           ON p.object_key = j.object_key
        WHERE j.state IN ('PENDING','RETRY')
          AND j.completed_at IS NULL
          AND j.attempts < $2::integer
          AND j.next_attempt_at <= clock_timestamp()
          AND (j.lease_until IS NULL OR j.lease_until < clock_timestamp())
          AND p.sealed_at IS NOT NULL
          AND clock_timestamp() >= p.expires_at + ($3::integer * interval '1 second')
          AND (
            j.reason = 'ABANDONED'
            OR clock_timestamp() >= i.retired_at + ($4::integer * interval '1 second')
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.e2ee_messages m
             WHERE m.r2_winning_object_key = j.object_key
          )
        ORDER BY j.next_attempt_at ASC, j.created_at ASC, j.object_key ASC
        LIMIT $1::integer
        FOR UPDATE OF j SKIP LOCKED`,
      [limit, MAX_ATTEMPTS, SAFETY_SECONDS, READ_DRAIN_SECONDS]
    );
    if (!found || !Array.isArray(found.rows) ||
        found.rowCount !== found.rows.length || found.rows.length > limit) {
      throw new Error('R2_PHYS_GC_INVALID_CANDIDATE_RESULT');
    }
    const seen = new Set();
    const out = found.rows.map(row => {
      validateOpaqueObjectKey(row.object_key);
      const gen = Number(row.generation);
      if (!validMessageId(row.message_id) || !validGeneration(gen) ||
          !VALID_REASONS.has(row.reason) || seen.has(row.object_key)) {
        throw new Error('R2_PHYS_GC_INVALID_CANDIDATE');
      }
      seen.add(row.object_key);
      return Object.freeze({
        objectKey: row.object_key,
        messageId: row.message_id,
        generation: gen,
        reason: row.reason
      });
    });
    return Object.freeze(out);
  });
}

async function verifyPhysicalDeleteEligibility(tx, { objectKey, messageId, generation }) {
  // Lock order: parent -> attempt -> intent (SHARE) -> PUT window (UPDATE) -> job (UPDATE)
  const parent = await tx(
    `SELECT object_key, sender_identity, recipient_identity, state, r2_winner_attach_mode
       FROM public.message_r2_objects
      WHERE message_id = $1 FOR SHARE`,
    [messageId]
  );
  if (parent.rowCount !== 1 || parent.rows[0].object_key === objectKey) {
    return { error: 'R2_PHYS_GC_PARENT_INVALID' };
  }
  const attempt = await tx(
    `SELECT state FROM public.message_r2_upload_attempts
      WHERE object_key = $1 AND message_id = $2 AND generation = $3 FOR SHARE`,
    [objectKey, messageId, generation]
  );
  if (attempt.rowCount !== 1) return { error: 'R2_PHYS_GC_ATTEMPT_MISSING' };

  const intent = await tx(
    `SELECT reason, retired_at,
            (clock_timestamp() >= retired_at + ($4::integer * interval '1 second')) AS drain_elapsed
       FROM public.r2_physical_retirement_intents
      WHERE object_key = $1 AND message_id = $2 AND generation = $3 FOR SHARE`,
    [objectKey, messageId, generation, READ_DRAIN_SECONDS]
  );
  if (intent.rowCount !== 1) return { error: 'R2_PHYS_GC_INTENT_MISSING' };
  const intentRow = intent.rows[0];
  if (!VALID_REASONS.has(intentRow.reason)) return { error: 'R2_PHYS_GC_INVALID_REASON' };

  if (intentRow.reason === 'ABANDONED') {
    if (attempt.rows[0].state !== 'ABANDONED') {
      return { error: 'R2_PHYS_GC_ATTEMPT_NOT_ABANDONED' };
    }
  } else {
    if (attempt.rows[0].state !== 'VERIFIED' || parent.rows[0].r2_winner_attach_mode !== true) {
      return { error: 'R2_PHYS_GC_WINNER_STATE_INVALID' };
    }
    if (intentRow.drain_elapsed !== true) {
      return { error: 'R2_PHYS_GC_READ_DRAIN_PENDING' };
    }
    const receipt = await tx(
      `SELECT state FROM public.message_delivery_receipts WHERE message_id = $1`,
      [messageId]
    );
    if (receipt.rowCount !== 1 || receipt.rows[0].state !== intentRow.reason) {
      return { error: 'R2_PHYS_GC_RECEIPT_MISMATCH' };
    }
  }

  const envelope = await tx(
    `SELECT id FROM public.e2ee_messages WHERE r2_winning_object_key = $1`,
    [objectKey]
  );
  if (envelope.rowCount !== 0) return { error: 'R2_PHYS_GC_ENVELOPE_PRESENT' };

  const put = await authorizePhysicalR2Delete({ tx, objectKey });
  if (!put.allowed) return { error: put.code };

  return { error: null, reason: intentRow.reason };
}

async function claimRetiredPhysicalDelete({
  withTransaction, objectKey, messageId, generation,
  claimToken = crypto.randomUUID()
} = {}) {
  if (typeof withTransaction !== 'function') throw new TypeError('Transaction required');
  validateOpaqueObjectKey(objectKey);
  if (!validMessageId(messageId) || !validGeneration(generation) || !UUID_RE.test(claimToken)) {
    throw new TypeError('Invalid trusted physical GC claim');
  }
  return withTransaction(async tx => {
    const check = await verifyPhysicalDeleteEligibility(tx, { objectKey, messageId, generation });
    if (check.error) return Object.freeze({ claimed: false, code: check.error });

    const claimed = await tx(
      `UPDATE public.r2_physical_delete_jobs
          SET claim_token = $4::uuid,
              claim_generation = claim_generation + 1,
              attempts = attempts + 1,
              lease_until = clock_timestamp() + ($5::integer * interval '1 second'),
              changed_at = clock_timestamp()
        WHERE object_key = $1 AND message_id = $2 AND generation = $3
          AND state IN ('PENDING','RETRY')
          AND completed_at IS NULL
          AND next_attempt_at <= clock_timestamp()
          AND (lease_until IS NULL OR lease_until < clock_timestamp())
          AND attempts < $6::integer
        RETURNING claim_generation, lease_until, attempts, reason`,
      [objectKey, messageId, generation, claimToken, LEASE_SECONDS, MAX_ATTEMPTS]
    );
    if (claimed.rowCount !== 1) {
      return Object.freeze({ claimed: false, code: 'R2_PHYS_GC_ALREADY_CLAIMED_OR_EXHAUSTED' });
    }
    return Object.freeze({
      claimed: true,
      objectKey,
      messageId,
      generation,
      reason: claimed.rows[0].reason,
      claimToken,
      claimGeneration: Number(claimed.rows[0].claim_generation),
      leaseUntil: claimed.rows[0].lease_until,
      attempts: Number(claimed.rows[0].attempts)
    });
  });
}

async function lockActivePhysicalClaim(tx, { objectKey, messageId, generation, claimToken, claimGeneration }) {
  const check = await verifyPhysicalDeleteEligibility(tx, { objectKey, messageId, generation });
  if (check.error) return { error: check.error };

  const rowRes = await tx(
    `SELECT state, claim_token, claim_generation, attempts, lease_until, completed_at,
            (lease_until IS NOT NULL AND lease_until >= clock_timestamp()) AS lease_active
       FROM public.r2_physical_delete_jobs
      WHERE object_key = $1 AND message_id = $2 AND generation = $3
      FOR UPDATE`,
    [objectKey, messageId, generation]
  );
  const row = rowRes.rows[0];
  if (rowRes.rowCount !== 1 || row.completed_at !== null ||
      !['PENDING', 'RETRY'].includes(row.state)) {
    return { error: 'R2_PHYS_GC_JOB_NOT_PENDING' };
  }
  if (!row.claim_token ||
      String(row.claim_token).toLowerCase() !== claimToken.toLowerCase() ||
      Number(row.claim_generation) !== claimGeneration) {
    return { error: 'R2_PHYS_GC_STALE_CLAIM' };
  }
  if (row.lease_active !== true) {
    return { error: 'R2_PHYS_GC_LEASE_EXPIRED' };
  }
  return { error: null, attempts: Number(row.attempts) };
}

async function finalizeRetiredPhysicalDelete({
  withTransaction, objectKey, messageId, generation,
  claimToken, claimGeneration, trustedStorageDeleteCompleted
} = {}) {
  if (typeof withTransaction !== 'function') throw new TypeError('Transaction required');
  validateOpaqueObjectKey(objectKey);
  if (!validMessageId(messageId) || !validGeneration(generation) ||
      !UUID_RE.test(claimToken || '') ||
      !Number.isSafeInteger(claimGeneration) || claimGeneration < 1 ||
      trustedStorageDeleteCompleted !== true) {
    throw new TypeError('Trusted exact physical deletion confirmation required');
  }
  return withTransaction(async tx => {
    const active = await lockActivePhysicalClaim(tx, {
      objectKey, messageId, generation, claimToken, claimGeneration
    });
    if (active.error) return deny(active.error);

    const updated = await tx(
      `UPDATE public.r2_physical_delete_jobs
          SET state = 'DONE',
              completed_at = clock_timestamp(),
              last_error_code = NULL,
              changed_at = clock_timestamp()
        WHERE object_key = $1 AND message_id = $2 AND generation = $3
          AND claim_token = $4::uuid AND claim_generation = $5::bigint
          AND state IN ('PENDING','RETRY') AND completed_at IS NULL
          AND lease_until >= clock_timestamp()
        RETURNING object_key`,
      [objectKey, messageId, generation, claimToken, claimGeneration]
    );
    if (updated.rowCount !== 1) throw new Error('R2_PHYS_GC_FINALIZE_CONFLICT');
    return Object.freeze({ committed: true, objectKey, messageId, generation, state: 'DONE' });
  });
}

async function scheduleFailedRetiredPhysicalDelete({
  withTransaction, objectKey, messageId, generation,
  claimToken, claimGeneration,
  errorCode = 'R2_DELETE_FAILED', jitterSeconds = 0
} = {}) {
  if (typeof withTransaction !== 'function') throw new TypeError('Transaction required');
  validateOpaqueObjectKey(objectKey);
  if (!validMessageId(messageId) || !validGeneration(generation) ||
      !UUID_RE.test(claimToken || '') ||
      !Number.isSafeInteger(claimGeneration) || claimGeneration < 1 ||
      typeof errorCode !== 'string' || !/^R2_[A-Z0-9_]{1,75}$/.test(errorCode) ||
      !Number.isSafeInteger(jitterSeconds) || jitterSeconds < 0 || jitterSeconds > 30) {
    throw new TypeError('Invalid trusted physical GC retry metadata');
  }
  return withTransaction(async tx => {
    const active = await lockActivePhysicalClaim(tx, {
      objectKey, messageId, generation, claimToken, claimGeneration
    });
    if (active.error) return deny(active.error);
    if (!Number.isSafeInteger(active.attempts) || active.attempts < 1 ||
        active.attempts > MAX_ATTEMPTS) {
      throw new Error('R2_PHYS_GC_INVALID_RETRY_COUNT');
    }
    const delay = Math.min(MAX_DELAY_SECONDS, 30 * (2 ** Math.min(7, active.attempts - 1))) + jitterSeconds;
    const scheduled = await tx(
      `UPDATE public.r2_physical_delete_jobs
          SET state = 'RETRY',
              next_attempt_at = GREATEST(clock_timestamp(), lease_until) + ($6::integer * interval '1 second'),
              last_error_code = $7,
              changed_at = clock_timestamp()
        WHERE object_key = $1 AND message_id = $2 AND generation = $3
          AND claim_token = $4::uuid AND claim_generation = $5::bigint
          AND state IN ('PENDING','RETRY') AND completed_at IS NULL
        RETURNING next_attempt_at`,
      [objectKey, messageId, generation, claimToken, claimGeneration, delay, errorCode]
    );
    if (scheduled.rowCount !== 1) throw new Error('R2_PHYS_GC_RETRY_CONFLICT');
    return Object.freeze({
      committed: true,
      retry: true,
      delaySeconds: delay,
      nextAttemptAt: scheduled.rows[0].next_attempt_at
    });
  });
}

function strictDeleteResult(result, expectedKey) {
  return Boolean(result && result.deleted === true && result.objectKey === expectedKey);
}

async function processRetiredPhysicalGcBatch({
  withTransaction, deleteObject, limit = 4, deleteTimeoutMs = 15000,
  makeClaimToken = () => crypto.randomUUID(),
  makeJitterSeconds = () => crypto.randomInt(0, 31),
  signal
} = {}) {
  if (typeof withTransaction !== 'function' || typeof deleteObject !== 'function' ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DELETE_PER_BATCH ||
      !Number.isSafeInteger(deleteTimeoutMs) || deleteTimeoutMs < 100 ||
      deleteTimeoutMs > MAX_DELETE_TIMEOUT_MS ||
      typeof makeClaimToken !== 'function' || typeof makeJitterSeconds !== 'function') {
    throw new TypeError('Trusted and bounded physical GC batch dependencies required');
  }
  requireSignalOrUndefined(signal);
  if (signal?.aborted) return Object.freeze([]);

  const discovered = await discoverRetiredPhysicalDeletes({ withTransaction, limit });
  const outcomes = [];
  for (const candidate of discovered) {
    if (signal?.aborted) break;
    const claim = await claimRetiredPhysicalDelete({
      withTransaction,
      objectKey: candidate.objectKey,
      messageId: candidate.messageId,
      generation: candidate.generation,
      claimToken: makeClaimToken()
    });
    if (!claim.claimed) {
      outcomes.push(Object.freeze({
        objectKey: candidate.objectKey, state: 'NOT_CLAIMED', code: claim.code
      }));
      continue;
    }

    const controller = new AbortController();
    let timer;
    let timedOut = false;
    let shutdownAborted = false;
    let stopAbortListener = null;
    let storageSucceeded = false;
    let outcome;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(Object.assign(new Error('R2_DELETE_TIMEOUT'), { code: 'R2_DELETE_TIMEOUT' }));
        }, deleteTimeoutMs);
      });
      const stopDeadline = new Promise((_, reject) => {
        if (!signal) return;
        const abort = () => {
          shutdownAborted = true;
          controller.abort();
          reject(Object.assign(new Error('R2_GC_SHUTDOWN_ABORTED'), { code: 'R2_GC_SHUTDOWN_ABORTED' }));
        };
        stopAbortListener = abort;
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      const result = await Promise.race([
        Promise.resolve().then(() => {
          if (controller.signal.aborted) {
            throw Object.assign(new Error('R2_DELETE_ABORTED'), { code: 'R2_DELETE_ABORTED' });
          }
          return deleteObject({ objectKey: claim.objectKey, signal: controller.signal });
        }),
        deadline,
        stopDeadline
      ]);
      if (timedOut || !strictDeleteResult(result, claim.objectKey)) {
        throw new Error('R2_DELETE_UNVERIFIED_RESULT');
      }
      storageSucceeded = true;
      const finalized = await finalizeRetiredPhysicalDelete({
        withTransaction,
        objectKey: claim.objectKey,
        messageId: claim.messageId,
        generation: claim.generation,
        claimToken: claim.claimToken,
        claimGeneration: claim.claimGeneration,
        trustedStorageDeleteCompleted: true
      });
      outcome = finalized.committed
        ? { objectKey: claim.objectKey, state: 'FINALIZED', reason: claim.reason }
        : { objectKey: claim.objectKey, state: 'FINALIZE_DENIED', code: finalized.code };
    } catch (error) {
      if (storageSucceeded) throw error;
      const safeCode = shutdownAborted ? 'R2_DELETE_ABORTED'
        : timedOut ? 'R2_DELETE_TIMEOUT' : 'R2_DELETE_FAILED';
      const jitter = makeJitterSeconds();
      if (!Number.isSafeInteger(jitter) || jitter < 0 || jitter > 30) {
        throw new TypeError('Invalid trusted physical GC jitter');
      }
      const retry = await scheduleFailedRetiredPhysicalDelete({
        withTransaction,
        objectKey: claim.objectKey,
        messageId: claim.messageId,
        generation: claim.generation,
        claimToken: claim.claimToken,
        claimGeneration: claim.claimGeneration,
        errorCode: safeCode,
        jitterSeconds: jitter
      });
      outcome = {
        objectKey: claim.objectKey,
        state: retry.committed ? 'RETRY_SCHEDULED' : 'RETRY_DENIED',
        code: retry.code || safeCode
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (stopAbortListener) signal.removeEventListener('abort', stopAbortListener);
      controller.abort();
    }
    outcomes.push(Object.freeze(outcome));
  }
  return Object.freeze(outcomes);
}

module.exports = {
  MAX_BATCH,
  MAX_DELETE_PER_BATCH,
  MAX_DELETE_TIMEOUT_MS,
  LEASE_SECONDS,
  READ_DRAIN_SECONDS,
  MAX_ATTEMPTS,
  MAX_DELAY_SECONDS,
  discoverRetiredPhysicalDeletes,
  claimRetiredPhysicalDelete,
  finalizeRetiredPhysicalDelete,
  scheduleFailedRetiredPhysicalDelete,
  processRetiredPhysicalGcBatch
};
