'use strict';

/**
 * PessoasAqui — R2 Stage 30Y-E4: unified bounded maintenance coordinator.
 *
 * Runs one crash-safe, AbortSignal-respecting maintenance pass covering BOTH
 * the immutable physical-attempt lifecycle (30X/30Y-A..E4) AND legacy
 * message_r2_objects DELETE_QUEUED GC (30G), without cross-contamination:
 *   1. Expire overdue 48h pending winner messages (r2WinningExpiryWorker)
 *   2. Abandon losing / expired-orphan upload attempts (r2PhysicalAttemptAbandoner)
 *   3. Physically delete eligible retired immutable keys (r2PhysicalRetirementGc)
 *   4. Optionally drain legacy DELETE_QUEUED objects (r2StagedGcBatch)
 *
 * Compatible with createStagedR2GcScheduler ({ runBatch, canRun }) and
 * createStagedR2S3DeleteClient ({ deleteObject }). Performs zero network I/O
 * or DB access on import; never self-starts.
 */
const { processExpiredWinningMessagesBatch } = require('./r2WinningExpiryWorker');
const { processAbandonableR2AttemptsBatch } = require('./r2PhysicalAttemptAbandoner');
const { processRetiredPhysicalGcBatch } = require('./r2PhysicalRetirementGc');
const { processStagedR2GcBatch } = require('./r2StagedGcBatch');

async function runUnifiedR2MaintenancePass({
  withTransaction,
  deleteObject,
  expiryLimit = 8,
  abandonLimit = 8,
  physicalGcLimit = 4,
  legacyGcLimit = 4,
  includeLegacyGc = true,
  deleteTimeoutMs = 15000,
  signal
} = {}) {
  if (typeof withTransaction !== 'function' || typeof deleteObject !== 'function') {
    throw new TypeError('Trusted withTransaction and deleteObject required');
  }
  if (signal !== undefined && (
    typeof signal.aborted !== 'boolean' ||
    typeof signal.addEventListener !== 'function' ||
    typeof signal.removeEventListener !== 'function'
  )) {
    throw new TypeError('Valid AbortSignal required');
  }
  if (signal?.aborted) {
    return Object.freeze({
      expiredWinners: Object.freeze([]),
      abandonedAttempts: Object.freeze([]),
      physicalDeletes: Object.freeze([]),
      legacyDeletes: Object.freeze([])
    });
  }

  const expiredWinners = await processExpiredWinningMessagesBatch({
    withTransaction, limit: expiryLimit, signal
  });
  if (signal?.aborted) {
    return Object.freeze({
      expiredWinners,
      abandonedAttempts: Object.freeze([]),
      physicalDeletes: Object.freeze([]),
      legacyDeletes: Object.freeze([])
    });
  }

  const abandonedAttempts = await processAbandonableR2AttemptsBatch({
    withTransaction, limit: abandonLimit, signal
  });
  if (signal?.aborted) {
    return Object.freeze({
      expiredWinners,
      abandonedAttempts,
      physicalDeletes: Object.freeze([]),
      legacyDeletes: Object.freeze([])
    });
  }

  const physicalDeletes = await processRetiredPhysicalGcBatch({
    withTransaction, deleteObject, limit: physicalGcLimit, deleteTimeoutMs, signal
  });
  if (signal?.aborted || includeLegacyGc !== true) {
    return Object.freeze({
      expiredWinners,
      abandonedAttempts,
      physicalDeletes,
      legacyDeletes: Object.freeze([])
    });
  }

  const legacyDeletes = await processStagedR2GcBatch({
    withTransaction, deleteObject, limit: legacyGcLimit, deleteTimeoutMs, signal
  });

  return Object.freeze({
    expiredWinners,
    abandonedAttempts,
    physicalDeletes,
    legacyDeletes
  });
}

module.exports = { runUnifiedR2MaintenancePass };
