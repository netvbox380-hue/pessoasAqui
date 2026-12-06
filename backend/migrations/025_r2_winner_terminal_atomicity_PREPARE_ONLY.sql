-- 30Y-E3: enforce atomic winner terminalization at transaction boundary.
-- PREPARE ONLY. Isolated PostgreSQL after 001-024; no production activation.
BEGIN;
-- Do not allow legacy flag updates to silently strand a physical winner.
CREATE FUNCTION public.pessoasaqui_guard_winner_envelope_update()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF OLD.r2_winning_object_key IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'R2 winner envelope immutable; use terminal transaction' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $fn$;
CREATE TRIGGER pessoasaqui_winner_envelope_update_trg
BEFORE UPDATE ON public.e2ee_messages
FOR EACH ROW EXECUTE FUNCTION public.pessoasaqui_guard_winner_envelope_update();

-- Deferred check allows receipt -> envelope removal -> intent -> revocation
-- within one transaction, but rejects a partial legacy deletion at COMMIT.
CREATE FUNCTION public.pessoasaqui_check_winner_envelope_delete()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF OLD.r2_winning_object_key IS NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.r2_physical_retirement_intents i
    JOIN public.message_delivery_receipts d ON d.message_id=i.message_id AND d.state=i.reason
    WHERE i.message_id=OLD.id AND i.object_key=OLD.r2_winning_object_key
      AND i.reason IN ('DELIVERED','EXPIRED','CANCELLED')
      AND d.sender_identity=OLD.sender_identity AND d.recipient_identity=OLD.recipient_identity
      AND ((i.reason='EXPIRED' AND OLD.expires_at<=d.terminal_at)
        OR (i.reason IN ('DELIVERED','CANCELLED') AND OLD.expires_at>d.terminal_at))
  ) OR EXISTS (SELECT 1 FROM public.e2ee_messages m WHERE m.id=OLD.id)
  THEN
    RAISE EXCEPTION 'R2 winner deletion requires matching terminal receipt and intent' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $fn$;
CREATE CONSTRAINT TRIGGER pessoasaqui_winner_envelope_delete_trg
AFTER DELETE ON public.e2ee_messages DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD.r2_winning_object_key IS NOT NULL)
EXECUTE FUNCTION public.pessoasaqui_check_winner_envelope_delete();

-- Receipt alone cannot commit for a winner. Legacy receipts are unchanged.
CREATE FUNCTION public.pessoasaqui_check_winner_terminal_receipt()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM public.message_r2_objects p
    WHERE p.message_id=NEW.message_id AND p.r2_winner_attach_mode IS TRUE)
  AND (NOT EXISTS (
    SELECT 1 FROM public.r2_physical_retirement_intents i
    JOIN public.message_r2_winning_attempts w ON w.message_id=i.message_id
      AND w.object_key=i.object_key AND w.generation=i.generation
    WHERE i.message_id=NEW.message_id AND i.reason=NEW.state
      AND w.sender_identity=NEW.sender_identity AND w.recipient_identity=NEW.recipient_identity
  ) OR EXISTS (SELECT 1 FROM public.e2ee_messages m WHERE m.id=NEW.message_id))
  THEN
    RAISE EXCEPTION 'R2 winner receipt requires atomic physical retirement' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $fn$;
CREATE CONSTRAINT TRIGGER pessoasaqui_winner_terminal_receipt_trg
AFTER INSERT ON public.message_delivery_receipts DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.pessoasaqui_check_winner_terminal_receipt();
COMMIT;
-- This enforces relational atomicity, not actor authorization or distributed
-- stream drain. Pair revocation integration, role isolation and physical GC
-- remain mandatory blockers. No storage operation is authorized.
