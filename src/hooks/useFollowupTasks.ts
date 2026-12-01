import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useCurrentWorkspaceId } from '@/hooks/useWorkspaces';
import { toast } from 'sonner';

export interface WaSessionStatus {
  connection_status: 'disconnected' | 'connecting' | 'connected';
  connected_phone: string | null;
  profile_name: string | null;
  instance_name: string | null;
  last_error: string | null;
  is_active: boolean;
}

export function useWhatsAppSessionStatus(enabled = true) {
  const wsId = useCurrentWorkspaceId();
  return useQuery<WaSessionStatus>({
    queryKey: ['wa-session-status', wsId],
    enabled,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    staleTime: 30_000,
    queryFn: async () => {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) {
        return {
          connection_status: 'disconnected',
          connected_phone: null,
          profile_name: null,
          instance_name: null,
          last_error: null,
          is_active: false,
        };
      }
      const qs = new URLSearchParams();
      if (wsId) qs.set('workspace_id', wsId);
      const resp = await fetch(`/api/wa/session/status${qs.toString() ? `?${qs}` : ''}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await resp.json().catch(() => ({}));
      if (!resp.ok || !parsed?.config) {
        return {
          connection_status: 'disconnected',
          connected_phone: null,
          profile_name: null,
          instance_name: null,
          last_error: parsed?.error || null,
          is_active: false,
        };
      }
      return parsed.config as WaSessionStatus;
    },
  });
}

async function callEmbeddedWa(path: string, payload: Record<string, unknown>) {
  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token;
  if (!token) throw new Error('Non authentifié');
  const resp = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  const parsed = await resp.json().catch(() => ({}));
  if (!resp.ok || parsed?.error) {
    const err = new Error(parsed?.error || `Erreur envoi (${resp.status})`) as Error & { code?: string };
    err.code = parsed?.code;
    throw err;
  }
  return parsed;
}

function handleWaSendError(e: any, fallbackLabel: string) {
  const msg = String(e?.message || fallbackLabel);
  if (e?.code === 'WA_NOT_CONNECTED' || /non connecté|QR code/i.test(msg)) {
    toast.error('WhatsApp QR non connecté', {
      description: 'Scannez le QR code dans Paramètres → Intégrations pour envoyer des messages.',
    });
    return;
  }
  toast.error(msg);
}

export function useSendWhatsAppMessage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ leadId, message }: { leadId: string; message: string }) => {
      return await callEmbeddedWa('/api/wa/send-text', { lead_id: leadId, message });
    },
    onSuccess: (data: any) => {
      if (data?.dry_run) toast.success('Message simulé (dry-run actif)');
      else toast.success('Message envoyé');
      qc.invalidateQueries({ queryKey: ['wa-messages'] });
      qc.invalidateQueries({ queryKey: ['conv-state'] });
      qc.invalidateQueries({ queryKey: ['wa-inbox'] });
    },
    onError: (e: any) => {
      qc.invalidateQueries({ queryKey: ['wa-session-status'] });
      handleWaSendError(e, 'Erreur envoi');
    },
  });
}

export function useSendWhatsAppAudio() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ leadId, audioBase64, mimeType }: { leadId: string; audioBase64: string; mimeType: string }) => {
      return await callEmbeddedWa('/api/wa/send-audio', {
        lead_id: leadId,
        audio_base64: audioBase64,
        mime_type: mimeType,
      });
    },
    onSuccess: (data: any) => {
      if (data?.dry_run) toast.success('Vocal simulé (dry-run actif)');
      else toast.success('Vocal envoyé');
      qc.invalidateQueries({ queryKey: ['wa-messages'] });
      qc.invalidateQueries({ queryKey: ['wa-inbox'] });
    },
    onError: (e: any) => {
      qc.invalidateQueries({ queryKey: ['wa-session-status'] });
      handleWaSendError(e, 'Erreur envoi vocal');
    },
  });
}

export function useWhatsAppRealtime(leadId?: string) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!leadId) return;
    const channel = supabase
      .channel(`wa-msgs-${leadId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'whatsapp_messages', filter: `lead_id=eq.${leadId}` }, () => {
        qc.invalidateQueries({ queryKey: ['wa-messages'] });
        qc.invalidateQueries({ queryKey: ['conv-state'] });
        qc.invalidateQueries({ queryKey: ['followup-tasks'] });
      })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [leadId, qc]);
}

const FOLLOWUP_TASK_COLS =
  'id, lead_id, workspace_id, step_order, task_type, status, scheduled_at, executed_at, error_message, created_at';

const WA_MSG_COLS =
  'id, lead_id, workspace_id, direction, channel, content, status, sent_at, created_at, media_storage_path, media_type, media_filename, transcript, wa_message_id, error_message, duration_seconds';

const CONV_STATE_COLS =
  'lead_id, workspace_id, state, last_inbound_at, last_outbound_at, automation_paused_at, snoozed_until, resolved_at, updated_at';

const FOLLOWUP_SETTINGS_COLS =
  'id, owner_id, workspace_id, is_enabled, dry_run, ai_instructions, ai_examples, ai_model, trigger_sources, trigger_only_new_status, inactivity_threshold_hours, enable_call_escalation, enable_ab_test, auto_stop_on_not_interested, max_sentences, max_questions, max_emojis, allow_repeated_greeting, allow_signature, niche_strict, forbidden_words, anti_repetition, history_scan_count, never_reask_fields, interest_threshold_closing, prompt_qualification, prompt_objection, prompt_closing, prompt_reactivation, prompt_slot_confirmation, qualify_system_prompt, qualify_model, suggest_replies_system_prompt, suggest_replies_model, propose_meeting_dedup_minutes, slot_confirmation_dedup_minutes, call_escalation_min_followups, call_escalation_required_score, created_at, updated_at';

export function useFollowupTasks(leadId?: string) {
  const wsId = useCurrentWorkspaceId();
  return useQuery({
    queryKey: ['followup-tasks', wsId, leadId],
    queryFn: async () => {
      if (!leadId) return [];
      const { data, error } = await supabase
        .from('lead_followup_tasks')
        .select(FOLLOWUP_TASK_COLS)
        .eq('lead_id', leadId)
        .order('step_order', { ascending: true })
        .limit(50);
      if (error) throw error;
      return data ?? [];
    },
    enabled: !!leadId,
  });
}

export function useWhatsAppMessages(leadId?: string) {
  const wsId = useCurrentWorkspaceId();
  return useQuery({
    queryKey: ['wa-messages', wsId, leadId],
    queryFn: async () => {
      if (!leadId) return [];
      const { data, error } = await supabase
        .from('whatsapp_messages')
        .select(WA_MSG_COLS)
        .eq('lead_id', leadId)
        .order('sent_at', { ascending: false })
        .limit(80);
      if (error) throw error;
      return (data ?? []).slice().reverse();
    },
    enabled: !!leadId,
  });
}

export function useConversationState(leadId?: string) {
  const wsId = useCurrentWorkspaceId();
  return useQuery({
    queryKey: ['conv-state', wsId, leadId],
    queryFn: async () => {
      if (!leadId) return null;
      const { data } = await supabase
        .from('lead_conversation_state')
        .select(CONV_STATE_COLS)
        .eq('lead_id', leadId)
        .maybeSingle();
      return data;
    },
    enabled: !!leadId,
  });
}

export function useSendNow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ taskId, customMessage }: { taskId: string; customMessage?: string }) => {
      const { data, error } = await supabase.functions.invoke('execute-followup-task', {
        body: { task_id: taskId, custom_message: customMessage },
      });
      if (error) throw error;
      if ((data as any)?.error) throw new Error((data as any).error);
      return data;
    },
    onSuccess: (_, vars) => {
      toast.success('Message envoyé');
      qc.invalidateQueries({ queryKey: ['followup-tasks'] });
      qc.invalidateQueries({ queryKey: ['wa-messages'] });
    },
    onError: (e: any) => toast.error(e.message || 'Erreur envoi'),
  });
}

export function useGenerateMessage() {
  return useMutation({
    mutationFn: async ({ leadId, taskType }: { leadId: string; taskType: string }) => {
      const { data, error } = await supabase.functions.invoke('generate-followup-message', {
        body: { lead_id: leadId, task_type: taskType },
      });
      if (error) throw error;
      if ((data as any)?.error) throw new Error((data as any).error);
      return (data as any).message as string;
    },
    onError: (e: any) => toast.error(e.message || 'Erreur génération'),
  });
}

export function useCancelTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (taskId: string) => {
      const { error } = await (supabase.from('lead_followup_tasks').update({ status: 'cancelled' } as any)).eq('id', taskId);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('Tâche annulée');
      qc.invalidateQueries({ queryKey: ['followup-tasks'] });
    },
    onError: (e: any) => toast.error(e.message || 'Erreur'),
  });
}

export function useMarkLeadReplied() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ leadId, content }: { leadId: string; content: string }) => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Non authentifié');
      const { error } = await supabase.from('whatsapp_messages').insert({
        lead_id: leadId,
        owner_id: user.id,
        direction: 'inbound',
        content,
        status: 'manual',
      } as any);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('Réponse enregistrée — relances annulées');
      qc.invalidateQueries({ queryKey: ['followup-tasks'] });
      qc.invalidateQueries({ queryKey: ['wa-messages'] });
      qc.invalidateQueries({ queryKey: ['conv-state'] });
    },
    onError: (e: any) => toast.error(e.message || 'Erreur'),
  });
}

export function useFollowupSettings() {
  const workspaceId = useCurrentWorkspaceId();
  return useQuery({
    queryKey: ['followup-settings', workspaceId],
    queryFn: async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return null;
      // Try workspace-scoped first
      if (workspaceId) {
        const { data } = await supabase
          .from('followup_automation_settings').select(FOLLOWUP_SETTINGS_COLS).eq('workspace_id', workspaceId).maybeSingle();
        if (data) return data;
        const { data: created } = await supabase
          .from('followup_automation_settings')
          .insert({ owner_id: user.id, workspace_id: workspaceId } as any).select(FOLLOWUP_SETTINGS_COLS).maybeSingle();
        return created;
      }
      // Legacy : owner-only
      const { data } = await supabase
        .from('followup_automation_settings').select(FOLLOWUP_SETTINGS_COLS).eq('owner_id', user.id).is('workspace_id', null).maybeSingle();
      if (data) return data;
      const { data: created } = await supabase
        .from('followup_automation_settings')
        .insert({ owner_id: user.id } as any).select(FOLLOWUP_SETTINGS_COLS).maybeSingle();
      return created;
    },
  });
}

export function useUpdateFollowupSettings() {
  const qc = useQueryClient();
  const workspaceId = useCurrentWorkspaceId();
  return useMutation({
    mutationFn: async (patch: Record<string, any>) => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Non authentifié');
      const q = supabase.from('followup_automation_settings').update(patch as any);
      if (workspaceId) {
        const { error } = await q.eq('workspace_id', workspaceId);
        if (error) throw error;
      } else {
        const { error } = await q.eq('owner_id', user.id).is('workspace_id', null);
        if (error) throw error;
      }
    },
    onSuccess: () => {
      toast.success('Réglages sauvegardés');
      qc.invalidateQueries({ queryKey: ['followup-settings'] });
    },
    onError: (e: any) => toast.error(e.message || 'Erreur'),
  });
}
