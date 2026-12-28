-- PessoasAqui 30Y-E4: physical retirement GC ledger, cross-registry key
-- disjointness, late-PUT and distributed read-drain fences.
-- PREPARE ONLY. Apply ONLY to disposable/isolated PG after 001-025.
-- Preserves legacy 004-016 GC and 018-025 immutable provenance intact.
BEGIN;

-- 1. Cross-registry key disjointness: physical attempt keys and legacy
-- logical keys MUST NEVER collide across message_r2_objects and
-- message_r2_upload_attempts, even across different message_ids.
CREATE OR REPLACE FUNCTION public.pessoasaqui_guard_r2_cross_registry_attempt_key()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.message_r2_objects WHERE object_key = NEW.object_key
  ) THEN
    RAISE EXCEPTION 'R2 attempt key collides with legacy object registry'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS pessoasaqui_r2_cross_registry_attempt_trg
  ON public.message_r2_upload_attempts;
CREATE TRIGGER pessoasaqui_r2_cross_registry_attempt_trg
BEFORE INSERT ON public.message_r2_upload_attempts
FOR EACH ROW EXECUTE FUNCTION public.pessoasaqui_guard_r2_cross_registry_attempt_key();

CREATE OR REPLACE FUNCTION public.pessoasaqui_guard_r2_cross_registry_legacy_key()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.message_r2_upload_attempts WHERE object_key = NEW.object_key
  ) THEN
    RAISE EXCEPTION 'R2 legacy key collides with physical attempt registry'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS pessoasaqui_r2_cross_registry_legacy_trg
  ON public.message_r2_objects;
CREATE TRIGGER pessoasaqui_r2_cross_registry_legacy_trg
BEFORE INSERT ON public.message_r2_objects
FOR EACH ROW EXECUTE FUNCTION public.pessoasaqui_guard_r2_cross_registry_legacy_key();

-- 2. Composite unique reference on retirement intents for exact GC job binding.
ALTER TABLE public.r2_physical_retirement_intents
  ADD CONSTRAINT r2_retirement_intent_exact_ref
  UNIQUE (object_key, message_id, generation, reason);

-- 3. Durable physical deletion execution ledger for retired immutable keys.
-- Covers BOTH terminal winners (DELIVERED/EXPIRED/CANCELLED) and ABANDONED
-- upload attempts without mutating immutable parent/attempt/winner tables.
CREATE TABLE IF NOT EXISTS public.r2_physical_delete_jobs (
  object_key text PRIMARY KEY,
  message_id varchar(256) NOT NULL,
  generation integer NOT NULL CHECK (generation BETWEEN 1 AND 5),
  reason text NOT NULL CHECK (reason IN ('DELIVERED','EXPIRED','CANCELLED','ABANDONED')),
  state varchar(16) NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING','RETRY','DONE')),
  claim_token uuid,
  claim_generation bigint NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= 1000000),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_error_code varchar(80),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT r2_phys_del_intent_fk
    FOREIGN KEY (object_key, message_id, generation, reason)
    REFERENCES public.r2_physical_retirement_intents (object_key, message_id, generation, reason)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT r2_phys_del_put_window_fk
    FOREIGN KEY (object_key)
    REFERENCES public.r2_put_capability_windows (object_key)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT r2_phys_del_done_fields_chk CHECK (
    (state = 'DONE' AND completed_at IS NOT NULL AND claim_token IS NOT NULL AND claim_generation >= 1)
    OR (state IN ('PENDING','RETRY') AND completed_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS r2_physical_delete_jobs_due_idx
  ON public.r2_physical_delete_jobs (next_attempt_at ASC, created_at ASC, object_key ASC)
  WHERE state IN ('PENDING','RETRY');

CREATE INDEX IF NOT EXISTS r2_physical_delete_jobs_message_idx
  ON public.r2_physical_delete_jobs (message_id);

ALTER TABLE public.r2_physical_delete_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.r2_physical_delete_jobs FROM PUBLIC;
DO $roles$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON public.r2_physical_delete_jobs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    REVOKE ALL ON public.r2_physical_delete_jobs FROM authenticated;
  END IF;
END $roles$;

-- 4. Atomic enqueue: every committed retirement intent automatically creates
-- its physical GC job in the SAME transaction, pre-scheduled after both the
-- late-PUT fence (expires_at + 120s) and, for readable winners, the
-- distributed active-read drain window (retired_at + 125s > 120s max stream).
CREATE OR REPLACE FUNCTION public.pessoasaqui_enqueue_physical_delete_job()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
DECLARE
  put_expires timestamptz;
  earliest_at timestamptz;
BEGIN
  SELECT expires_at INTO put_expires
    FROM public.r2_put_capability_windows
   WHERE object_key = NEW.object_key AND sealed_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'R2 physical delete job requires sealed PUT window'
      USING ERRCODE='23514';
  END IF;
  earliest_at := put_expires + interval '120 seconds';
  IF NEW.reason <> 'ABANDONED' THEN
    earliest_at := GREATEST(earliest_at, NEW.retired_at + interval '125 seconds');
  END IF;
  INSERT INTO public.r2_physical_delete_jobs
    (object_key, message_id, generation, reason, state, next_attempt_at)
  VALUES
    (NEW.object_key, NEW.message_id, NEW.generation, NEW.reason, 'PENDING', earliest_at);
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS pessoasaqui_enqueue_physical_delete_job_trg
  ON public.r2_physical_retirement_intents;
CREATE TRIGGER pessoasaqui_enqueue_physical_delete_job_trg
AFTER INSERT ON public.r2_physical_retirement_intents
FOR EACH ROW EXECUTE FUNCTION public.pessoasaqui_enqueue_physical_delete_job();

-- 5. Strict state machine, tombstone immutability, late-PUT fence and
-- distributed read-drain enforcement at the database boundary.
CREATE OR REPLACE FUNCTION public.pessoasaqui_guard_physical_delete_job()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
DECLARE
  intent_row public.r2_physical_retirement_intents%ROWTYPE;
  put_row public.r2_put_capability_windows%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'R2 physical delete job tombstones cannot be deleted'
      USING ERRCODE='23514';
  END IF;
  IF OLD.state = 'DONE' OR OLD.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'R2 completed physical delete job is permanently immutable'
      USING ERRCODE='23514';
  END IF;
  IF NEW.object_key IS DISTINCT FROM OLD.object_key
     OR NEW.message_id IS DISTINCT FROM OLD.message_id
     OR NEW.generation IS DISTINCT FROM OLD.generation
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.claim_generation < OLD.claim_generation
     OR NEW.attempts < OLD.attempts
  THEN
    RAISE EXCEPTION 'R2 physical delete job immutable fields or monotonicity violated'
      USING ERRCODE='23514';
  END IF;

  IF NEW.state = 'DONE' THEN
    SELECT * INTO intent_row
      FROM public.r2_physical_retirement_intents
     WHERE object_key = NEW.object_key
       AND message_id = NEW.message_id
       AND generation = NEW.generation
       AND reason = NEW.reason;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'R2 physical delete finalization requires matching intent'
        USING ERRCODE='23514';
    END IF;
    SELECT * INTO put_row
      FROM public.r2_put_capability_windows
     WHERE object_key = NEW.object_key;
    IF NOT FOUND OR put_row.sealed_at IS NULL
       OR clock_timestamp() < put_row.expires_at + interval '120 seconds'
    THEN
      RAISE EXCEPTION 'R2 physical delete blocked by active or unsealed PUT fence'
        USING ERRCODE='23514';
    END IF;
    IF NEW.reason <> 'ABANDONED'
       AND clock_timestamp() < intent_row.retired_at + interval '125 seconds'
    THEN
      RAISE EXCEPTION 'R2 physical delete blocked pending distributed read drain'
        USING ERRCODE='23514';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.e2ee_messages WHERE r2_winning_object_key = NEW.object_key
    ) THEN
      RAISE EXCEPTION 'R2 physical delete blocked while E2EE envelope exists'
        USING ERRCODE='23514';
    END IF;
    IF NEW.claim_token IS NULL OR OLD.claim_token IS NULL
       OR NEW.claim_token IS DISTINCT FROM OLD.claim_token
       OR NEW.claim_generation < 1 OR NEW.claim_generation IS DISTINCT FROM OLD.claim_generation
       OR OLD.lease_until IS NULL OR OLD.lease_until < clock_timestamp()
    THEN
      RAISE EXCEPTION 'R2 physical delete finalization requires active matching claim lease'
        USING ERRCODE='23514';
    END IF;
  END IF;

  NEW.changed_at := clock_timestamp();
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS pessoasaqui_guard_physical_delete_job_trg
  ON public.r2_physical_delete_jobs;
CREATE TRIGGER pessoasaqui_guard_physical_delete_job_trg
BEFORE UPDATE OR DELETE ON public.r2_physical_delete_jobs
FOR EACH ROW EXECUTE FUNCTION public.pessoasaqui_guard_physical_delete_job();

COMMIT;
