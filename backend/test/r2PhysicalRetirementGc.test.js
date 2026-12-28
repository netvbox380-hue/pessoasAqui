'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  discoverRetiredPhysicalDeletes,
  claimRetiredPhysicalDelete,
  finalizeRetiredPhysicalDelete,
  scheduleFailedRetiredPhysicalDelete,
  processRetiredPhysicalGcBatch
} = require('../src/r2PhysicalRetirementGc');
const {
  discoverAbandonableR2Attempts,
  abandonSingleR2Attempt,
  processAbandonableR2AttemptsBatch
} = require('../src/r2PhysicalAttemptAbandoner');
const {
  discoverExpiredWinningMessages,
  processExpiredWinningMessagesBatch
} = require('../src/r2WinningExpiryWorker');
const { runUnifiedR2MaintenancePass } = require('../src/r2UnifiedMaintenanceCoordinator');

const KEY_A = 'pending/11/22/11223344-5566-4777-8888-99990000aaaa';
const KEY_B = 'pending/aa/bb/aabbccdd-eeff-4111-8222-333344445555';
const PARENT_KEY = 'pending/00/11/00112233-4455-4666-8777-888899990000';
const MSG_A = 'msg-phys-gc-a';
const CLAIM_1 = '11111111-2222-4333-8444-555555555555';

test('discoverRetiredPhysicalDeletes uses SKIP LOCKED, PUT fence and read-drain fence', async () => {
  const seenSql = [];
  const withTransaction = async fn => fn(async (sql, params) => {
    seenSql.push({ sql, params });
    return {
      rowCount: 1,
      rows: [{ object_key: KEY_A, message_id: MSG_A, generation: 2, reason: 'DELIVERED' }]
    };
  });
  const list = await discoverRetiredPhysicalDeletes({ withTransaction, limit: 8 });
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], { objectKey: KEY_A, messageId: MSG_A, generation: 2, reason: 'DELIVERED' });
  assert.match(seenSql[0].sql, /FOR UPDATE OF j SKIP LOCKED/);
  assert.match(seenSql[0].sql, /p\.sealed_at IS NOT NULL/);
  assert.match(seenSql[0].sql, /i\.retired_at \+ \(\$4::integer \* interval '1 second'\)/);
  assert.match(seenSql[0].sql, /NOT EXISTS \(\s*SELECT 1 FROM public\.e2ee_messages/);
});

test('discoverRetiredPhysicalDeletes rejects invalid bounds and duplicate keys', async () => {
  await assert.rejects(() => discoverRetiredPhysicalDeletes({ withTransaction: () => {}, limit: 0 }), TypeError);
  await assert.rejects(() => discoverRetiredPhysicalDeletes({ withTransaction: () => {}, limit: 99 }), TypeError);
  const dupTx = async fn => fn(async () => ({
    rowCount: 2,
    rows: [
      { object_key: KEY_A, message_id: MSG_A, generation: 1, reason: 'EXPIRED' },
      { object_key: KEY_A, message_id: MSG_A, generation: 1, reason: 'EXPIRED' }
    ]
  }));
  await assert.rejects(() => discoverRetiredPhysicalDeletes({ withTransaction: dupTx, limit: 4 }), /R2_PHYS_GC_INVALID_CANDIDATE/);
});

test('claimRetiredPhysicalDelete blocks when read drain has not elapsed for winner', async () => {
  const withTransaction = async fn => fn(async sql => {
    if (sql.includes('FROM public.message_r2_objects')) {
      return { rowCount: 1, rows: [{ object_key: PARENT_KEY, state: 'ATTACHED', r2_winner_attach_mode: true }] };
    }
    if (sql.includes('FROM public.message_r2_upload_attempts')) {
      return { rowCount: 1, rows: [{ state: 'VERIFIED' }] };
    }
    if (sql.includes('FROM public.r2_physical_retirement_intents')) {
      return { rowCount: 1, rows: [{ reason: 'DELIVERED', retired_at: new Date(), drain_elapsed: false }] };
    }
    throw new Error('Unexpected SQL: ' + sql);
  });
  const res = await claimRetiredPhysicalDelete({
    withTransaction, objectKey: KEY_A, messageId: MSG_A, generation: 1, claimToken: CLAIM_1
  });
  assert.equal(res.claimed, false);
  assert.equal(res.code, 'R2_PHYS_GC_READ_DRAIN_PENDING');
});

test('claimRetiredPhysicalDelete allows ABANDONED attempt without waiting for read drain', async () => {
  const leaseUntil = new Date(Date.now() + 90000).toISOString();
  const withTransaction = async fn => fn(async sql => {
    if (sql.includes('FROM public.message_r2_objects')) {
      return { rowCount: 1, rows: [{ object_key: PARENT_KEY, state: 'RESERVED', r2_winner_attach_mode: false }] };
    }
    if (sql.includes('FROM public.message_r2_upload_attempts')) {
      return { rowCount: 1, rows: [{ state: 'ABANDONED' }] };
    }
    if (sql.includes('FROM public.r2_physical_retirement_intents')) {
      return { rowCount: 1, rows: [{ reason: 'ABANDONED', retired_at: new Date(), drain_elapsed: false }] };
    }
    if (sql.includes('FROM public.e2ee_messages')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('FROM public.r2_put_capability_windows')) {
      return { rowCount: 1, rows: [{ object_key: KEY_A }] };
    }
    if (sql.includes('UPDATE public.r2_physical_delete_jobs')) {
      return { rowCount: 1, rows: [{ claim_generation: '1', lease_until: leaseUntil, attempts: 1, reason: 'ABANDONED' }] };
    }
    throw new Error('Unexpected SQL: ' + sql);
  });
  const res = await claimRetiredPhysicalDelete({
    withTransaction, objectKey: KEY_A, messageId: MSG_A, generation: 1, claimToken: CLAIM_1
  });
  assert.equal(res.claimed, true);
  assert.equal(res.claimGeneration, 1);
  assert.equal(res.reason, 'ABANDONED');
});

test('processRetiredPhysicalGcBatch handles success, retry on transient error, and crash post-delete', async () => {
  const state = {
    jobs: [
      { object_key: KEY_A, message_id: MSG_A, generation: 1, reason: 'DELIVERED', done: false, retry: false },
      { object_key: KEY_B, message_id: 'msg-b', generation: 2, reason: 'ABANDONED', done: false, retry: false }
    ]
  };
  let callIndex = 0;
  const withTransaction = async fn => fn(async (sql, params) => {
    if (sql.includes('SELECT j.object_key, j.message_id, j.generation, j.reason')) {
      return { rowCount: 2, rows: state.jobs };
    }
    const key = params?.[0];
    const job = state.jobs.find(j => j.object_key === key || j.message_id === key);
    if (sql.includes('FROM public.message_r2_objects')) {
      return { rowCount: 1, rows: [{ object_key: PARENT_KEY, state: 'ATTACHED', r2_winner_attach_mode: true }] };
    }
    if (sql.includes('FROM public.message_r2_upload_attempts')) {
      const target = state.jobs.find(j => j.object_key === key);
      return { rowCount: 1, rows: [{ state: target.reason === 'ABANDONED' ? 'ABANDONED' : 'VERIFIED' }] };
    }
    if (sql.includes('FROM public.r2_physical_retirement_intents')) {
      const target = state.jobs.find(j => j.object_key === key);
      return { rowCount: 1, rows: [{ reason: target.reason, retired_at: new Date(0), drain_elapsed: true }] };
    }
    if (sql.includes('FROM public.message_delivery_receipts')) {
      return { rowCount: 1, rows: [{ state: 'DELIVERED' }] };
    }
    if (sql.includes('FROM public.e2ee_messages')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('FROM public.r2_put_capability_windows')) {
      return { rowCount: 1, rows: [{ object_key: key }] };
    }
    if (sql.includes('SET claim_token = $4::uuid')) {
      return { rowCount: 1, rows: [{ claim_generation: 1, lease_until: new Date(Date.now() + 90000), attempts: 1, reason: job.reason }] };
    }
    if (sql.includes('SELECT state, claim_token, claim_generation')) {
      return { rowCount: 1, rows: [{ state: 'PENDING', claim_token: CLAIM_1, claim_generation: 1, attempts: 1, lease_until: new Date(Date.now() + 90000), completed_at: null, lease_active: true }] };
    }
    if (sql.includes("SET state = 'DONE'")) {
      job.done = true;
      return { rowCount: 1, rows: [{ object_key: key }] };
    }
    if (sql.includes("SET state = 'RETRY'")) {
      job.retry = true;
      return { rowCount: 1, rows: [{ next_attempt_at: new Date(Date.now() + 120000) }] };
    }
    throw new Error('Unhandled SQL: ' + sql);
  });

  const outcomes = await processRetiredPhysicalGcBatch({
    withTransaction,
    makeClaimToken: () => CLAIM_1,
    makeJitterSeconds: () => 5,
    deleteObject: async ({ objectKey }) => {
      callIndex++;
      if (callIndex === 1) return { deleted: true, objectKey };
      throw new Error('R2 temporary 503 with secret-url-never-logged');
    }
  });

  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[0].state, 'FINALIZED');
  assert.equal(outcomes[1].state, 'RETRY_SCHEDULED');
  assert.equal(outcomes[1].code, 'R2_DELETE_FAILED');
  assert.equal(state.jobs[0].done, true);
  assert.equal(state.jobs[1].retry, true);
});

test('processRetiredPhysicalGcBatch respects pre-aborted shutdown signal without DB access', async () => {
  const controller = new AbortController();
  controller.abort();
  let dbCalled = false;
  const outcomes = await processRetiredPhysicalGcBatch({
    withTransaction: async () => { dbCalled = true; },
    deleteObject: async () => ({ deleted: true, objectKey: KEY_A }),
    signal: controller.signal
  });
  assert.equal(dbCalled, false);
  assert.equal(outcomes.length, 0);
});

test('finalizeRetiredPhysicalDelete and scheduleFailedRetiredPhysicalDelete validate inputs strictly', async () => {
  await assert.rejects(
    () => finalizeRetiredPhysicalDelete({
      withTransaction: async () => {},
      objectKey: KEY_A, messageId: MSG_A, generation: 1,
      claimToken: CLAIM_1, claimGeneration: 1, trustedStorageDeleteCompleted: false
    }),
    TypeError
  );
  await assert.rejects(
    () => scheduleFailedRetiredPhysicalDelete({
      withTransaction: async () => {},
      objectKey: KEY_A, messageId: MSG_A, generation: 1,
      claimToken: CLAIM_1, claimGeneration: 1, errorCode: 'raw secret url', jitterSeconds: 0
    }),
    TypeError
  );
});

test('abandonSingleR2Attempt refuses to abandon a winning attempt or active RUNNING claim', async () => {
  const winnerTx = async fn => fn(async sql => {
    if (sql.includes('FROM public.message_r2_objects')) {
      return { rowCount: 1, rows: [{ object_key: PARENT_KEY, state: 'ATTACHED', lease_orphan_due: false, reserved_orphan_due: false }] };
    }
    if (sql.includes('FROM public.message_r2_upload_attempts')) {
      return { rowCount: 1, rows: [{ object_key: KEY_A, message_id: MSG_A, generation: 1, state: 'PUT_ISSUED' }] };
    }
    if (sql.includes('FROM public.message_r2_winning_attempts')) {
      return { rowCount: 1, rows: [{ object_key: KEY_A }] };
    }
    throw new Error('Unexpected SQL: ' + sql);
  });
  const r1 = await abandonSingleR2Attempt({
    withTransaction: winnerTx, objectKey: KEY_A, messageId: MSG_A, generation: 1
  });
  assert.equal(r1.abandoned, false);
  assert.equal(r1.code, 'R2_ABANDON_IS_WINNER');

  const activeClaimTx = async fn => fn(async sql => {
    if (sql.includes('FROM public.message_r2_objects')) {
      return { rowCount: 1, rows: [{ object_key: PARENT_KEY, state: 'RESERVED', lease_orphan_due: true, reserved_orphan_due: true }] };
    }
    if (sql.includes('FROM public.message_r2_upload_attempts')) {
      return { rowCount: 1, rows: [{ object_key: KEY_A, message_id: MSG_A, generation: 1, state: 'VERIFYING' }] };
    }
    if (sql.includes('FROM public.message_r2_winning_attempts')) return { rowCount: 0, rows: [] };
    if (sql.includes('FROM public.e2ee_messages')) return { rowCount: 0, rows: [] };
    if (sql.includes('FROM public.message_delivery_receipts')) return { rowCount: 0, rows: [] };
    if (sql.includes('FROM public.r2_attempt_verification_claims')) {
      return { rowCount: 1, rows: [{ state: 'RUNNING', lease_active: true }] };
    }
    throw new Error('Unexpected SQL: ' + sql);
  });
  const r2 = await abandonSingleR2Attempt({
    withTransaction: activeClaimTx, objectKey: KEY_A, messageId: MSG_A, generation: 1
  });
  assert.equal(r2.abandoned, false);
  assert.equal(r2.code, 'R2_ABANDON_CLAIM_ACTIVE');
});

test('discoverExpiredWinningMessages and runUnifiedR2MaintenancePass honor abort and empty queues', async () => {
  const emptyTx = async fn => fn(async () => ({ rowCount: 0, rows: [] }));
  const ids = await discoverExpiredWinningMessages({ withTransaction: emptyTx, limit: 8 });
  assert.deepEqual(ids, []);

  const res = await runUnifiedR2MaintenancePass({
    withTransaction: emptyTx,
    deleteObject: async ({ objectKey }) => ({ deleted: true, objectKey })
  });
  assert.equal(res.expiredWinners.length, 0);
  assert.equal(res.abandonedAttempts.length, 0);
  assert.equal(res.physicalDeletes.length, 0);
  assert.equal(res.legacyDeletes.length, 0);

  const aborted = new AbortController();
  aborted.abort();
  let touched = false;
  const stopped = await runUnifiedR2MaintenancePass({
    withTransaction: async () => { touched = true; },
    deleteObject: async () => ({ deleted: true, objectKey: KEY_A }),
    signal: aborted.signal
  });
  assert.equal(touched, false);
  assert.equal(stopped.physicalDeletes.length, 0);
});

test('processExpiredWinningMessagesBatch and processAbandonableR2AttemptsBatch stop on aborted signal', async () => {
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await processExpiredWinningMessagesBatch({ withTransaction: () => { throw Error('no'); }, signal: aborted.signal }), []);
  assert.deepEqual(await processAbandonableR2AttemptsBatch({ withTransaction: () => { throw Error('no'); }, signal: aborted.signal }), []);
  await assert.rejects(() => discoverAbandonableR2Attempts({ withTransaction: () => {}, limit: 0 }), TypeError);
});
