-- ============================================================================
-- SaaS Cost & Performance Optimization Migration
-- 1. Purge email_send_log & followup_automation_events > 30 days
-- 2. Strip heavy HTML/text/event-array payloads from email_send_log.metadata
-- 3. Add functional index on email_send_log (metadata->>'resend_id')
-- 4. Skip noisy 'sequence_skip' rows in log_followup_automation_event
-- 5. Schedule nightly pg_cron cleanup (30-day rolling retention)
-- 6. Ensure 'workspace-logos' storage bucket exists (zero base64 in Postgres)
-- ============================================================================

-- 1A. Purge email_send_log > 30 days
DELETE FROM public.email_send_log
WHERE created_at < now() - interval '30 days';

-- 1B. Strip redundant body_html / html / text / events / raw fields from recent metadata
UPDATE public.email_send_log
SET metadata = (
  metadata
  - 'body_html'
  - 'html'
  - 'text'
  - 'events'
  - 'headers'
  - 'raw'
)
WHERE metadata IS NOT NULL
  AND (
    metadata ? 'body_html'
    OR metadata ? 'html'
    OR metadata ? 'text'
    OR metadata ? 'events'
    OR metadata ? 'headers'
    OR metadata ? 'raw'
  );

-- 1C. Functional index for tracking webhook lookups by resend_id (avoids seq scan)
CREATE INDEX IF NOT EXISTS idx_email_send_log_resend_id
  ON public.email_send_log ((metadata->>'resend_id'))
  WHERE metadata->>'resend_id' IS NOT NULL;

-- 2A. Purge followup_automation_events > 30 days and old noisy skips/claims > 7 days
DELETE FROM public.followup_automation_events
WHERE created_at < now() - interval '30 days'
   OR (event_type IN ('sequence_skip', 'task_claimed') AND created_at < now() - interval '7 days');

-- 2B. Ignore 'sequence_skip' noise in log_followup_automation_event
CREATE OR REPLACE FUNCTION public.log_followup_automation_event(
  p_lead_id uuid,
  p_task_id uuid,
  p_owner_id uuid,
  p_workspace_id uuid,
  p_event_type text,
  p_level text,
  p_message text,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF p_event_type IN ('sequence_skip', 'task_claimed') THEN
    RETURN;
  END IF;

  INSERT INTO public.followup_automation_events (
    lead_id, task_id, owner_id, workspace_id, event_type, level, message, metadata
  ) VALUES (
    p_lead_id,
    p_task_id,
    p_owner_id,
    p_workspace_id,
    p_event_type,
    COALESCE(p_level, 'info'),
    left(COALESCE(p_message, ''), 500),
    COALESCE(p_metadata, '{}'::jsonb)
  );
EXCEPTION WHEN OTHERS THEN
  NULL;
END;
$$;

-- 3. Nightly pg_cron cleanup (03:00 UTC)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'cleanup-old-crm-logs') THEN
      PERFORM cron.unschedule('cleanup-old-crm-logs');
    END IF;

    PERFORM cron.schedule(
      'cleanup-old-crm-logs',
      '0 3 * * *',
      $cron$
        DELETE FROM public.email_send_log WHERE created_at < now() - interval '30 days';
        DELETE FROM public.followup_automation_events WHERE created_at < now() - interval '30 days';
        DELETE FROM public.push_delivery_logs WHERE created_at < now() - interval '30 days';
      $cron$
    );
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- 4. Ensure 'workspace-logos' storage bucket exists with public read & authenticated upload
INSERT INTO storage.buckets (id, name, public)
VALUES ('workspace-logos', 'workspace-logos', true)
ON CONFLICT (id) DO NOTHING;

DO $$ BEGIN
  CREATE POLICY "Public read workspace logos"
    ON storage.objects FOR SELECT
    USING (bucket_id = 'workspace-logos');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "Authenticated upload workspace logos"
    ON storage.objects FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'workspace-logos');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "Authenticated update workspace logos"
    ON storage.objects FOR UPDATE TO authenticated
    USING (bucket_id = 'workspace-logos');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ============================================================================
-- NOTE: Pour récupérer immédiatement les ~58 MB de Disk Usage après exécution,
-- lancez ces commandes séparément dans Supabase SQL Editor (hors transaction) :
--   VACUUM FULL public.email_send_log;
--   VACUUM FULL public.followup_automation_events;
-- ============================================================================
