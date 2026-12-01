-- Ensure private 'wa-media' storage bucket and owner/workspace RLS policies exist
INSERT INTO storage.buckets (id, name, public)
VALUES ('wa-media', 'wa-media', false)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "wa_media owner read" ON storage.objects;
CREATE POLICY "wa_media owner read" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'wa-media'
    AND (
      auth.uid()::text = (storage.foldername(name))[1]
      OR EXISTS (
        SELECT 1 FROM public.whatsapp_messages wm
        WHERE wm.media_storage_path = name
          AND (
            wm.owner_id = auth.uid()
            OR (wm.workspace_id IS NOT NULL AND public.is_workspace_member(wm.workspace_id, auth.uid()))
          )
      )
    )
  );

DROP POLICY IF EXISTS "wa_media owner write" ON storage.objects;
CREATE POLICY "wa_media owner write" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'wa-media'
    AND auth.uid()::text = (storage.foldername(name))[1]
  );

DROP POLICY IF EXISTS "wa_media owner update" ON storage.objects;
CREATE POLICY "wa_media owner update" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'wa-media'
    AND auth.uid()::text = (storage.foldername(name))[1]
  );

DROP POLICY IF EXISTS "wa_media owner delete" ON storage.objects;
CREATE POLICY "wa_media owner delete" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'wa-media'
    AND auth.uid()::text = (storage.foldername(name))[1]
  );
