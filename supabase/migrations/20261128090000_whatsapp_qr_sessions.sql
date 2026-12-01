-- Migration: Switch WhatsApp integration from Meta Cloud API to QR-code session gateway (Evolution API v2 / WAHA)

ALTER TABLE public.whatsapp_config
  ALTER COLUMN phone_number_id DROP NOT NULL,
  ALTER COLUMN business_account_id DROP NOT NULL,
  ALTER COLUMN access_token DROP NOT NULL;

ALTER TABLE public.whatsapp_config
  ALTER COLUMN connection_mode SET DEFAULT 'qr';

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'evolution',
  ADD COLUMN IF NOT EXISTS instance_name text,
  ADD COLUMN IF NOT EXISTS connection_status text NOT NULL DEFAULT 'disconnected',
  ADD COLUMN IF NOT EXISTS qr_code text,
  ADD COLUMN IF NOT EXISTS qr_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS connected_phone text,
  ADD COLUMN IF NOT EXISTS profile_name text,
  ADD COLUMN IF NOT EXISTS last_error text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'whatsapp_config_connection_status_check'
  ) THEN
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_connection_status_check
      CHECK (connection_status IN ('disconnected', 'connecting', 'connected'));
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'whatsapp_config_instance_name_unique'
  ) THEN
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_instance_name_unique
      UNIQUE (instance_name);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_whatsapp_config_workspace_status
  ON public.whatsapp_config (workspace_id, connection_status);

CREATE INDEX IF NOT EXISTS idx_whatsapp_config_instance_name
  ON public.whatsapp_config (instance_name)
  WHERE instance_name IS NOT NULL;

-- Ensure Realtime is enabled on whatsapp_config for live QR & connection state transitions
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.whatsapp_config;
EXCEPTION
  WHEN duplicate_object THEN NULL;
  WHEN undefined_object THEN NULL;
END $$;
