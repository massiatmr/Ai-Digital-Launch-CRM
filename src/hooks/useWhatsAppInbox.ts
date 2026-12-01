import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, useCallback } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';
import { useCurrentWorkspaceId } from './useWorkspaces';
import { parseEmailActivity } from '@/lib/emailThreading';

const inboxRealtimeRegistry = new Map<
  string,
  { count: number; channel: RealtimeChannel }
>();

function retainInboxRealtime(wsId: string, qc: QueryClient) {
  const existing = inboxRealtimeRegistry.get(wsId);
  if (existing) {
    existing.count += 1;
    return () => releaseInboxRealtime(wsId);
  }
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['wa-inbox', wsId] });
  };
  const channel = supabase
    .channel(`wa-inbox-${wsId}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'whatsapp_messages', filter: `workspace_id=eq.${wsId}` },
      invalidate,
    )
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'lead_activities', filter: `workspace_id=eq.${wsId}` },
      invalidate,
    )
    .subscribe();

  inboxRealtimeRegistry.set(wsId, { count: 1, channel });
  return () => releaseInboxRealtime(wsId);
}

function releaseInboxRealtime(wsId: string) {
  const entry = inboxRealtimeRegistry.get(wsId);
  if (!entry) return;
  entry.count -= 1;
  if (entry.count <= 0) {
    inboxRealtimeRegistry.delete(wsId);
    supabase.removeChannel(entry.channel);
  }
}

const LS_KEY = 'wa-inbox-lastSeen';

function readSeen(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch { return {}; }
}
function writeSeen(map: Record<string, number>) {
  localStorage.setItem(LS_KEY, JSON.stringify(map));
}

export type ConversationChannel = 'whatsapp' | 'messenger' | 'instagram' | 'email';

export type InboxItem = {
  lead_id: string;
  lead_name: string;
  lead_phone: string | null;
  lead_email: string | null;
  last_message: string;
  last_at: string;
  last_direction: 'inbound' | 'outbound';
  unread: boolean;
  channel: ConversationChannel;
  channels: ConversationChannel[];
};

export function useWhatsAppInbox() {
  const qc = useQueryClient();
  const [seenVersion, setSeenVersion] = useState(0);
  const wsId = useCurrentWorkspaceId();

  // Realtime: single shared ref-counted channel per workspace across all mounted consumers
  useEffect(() => {
    if (!wsId) return;
    return retainInboxRealtime(wsId, qc);
  }, [qc, wsId]);

  const query = useQuery({
    queryKey: ['wa-inbox', wsId],
    enabled: !!wsId,
    queryFn: async (): Promise<InboxItem[]> => {
      let q: any = supabase
        .from('whatsapp_messages')
        .select('id, lead_id, content, sent_at, direction, workspace_id, channel');
      if (wsId) q = q.eq('workspace_id', wsId);

      let emailQ: any = supabase
        .from('lead_activities')
        .select('id, lead_id, description, lead_response, created_at')
        .eq('activity_type', 'email');
      if (wsId) emailQ = emailQ.eq('workspace_id', wsId);

      const [{ data: msgs, error }, { data: emailActs }] = await Promise.all([
        q.order('sent_at', { ascending: false }).limit(500),
        emailQ.order('created_at', { ascending: false }).limit(150),
      ]);
      if (error) throw error;

      const byLead = new Map<
        string,
        {
          content: string;
          sent_at: string;
          direction: 'inbound' | 'outbound';
          channel: ConversationChannel;
          channels: Set<ConversationChannel>;
        }
      >();
      for (const m of msgs ?? []) {
        const ch = (m.channel ?? 'whatsapp') as ConversationChannel;
        const existing = byLead.get(m.lead_id);
        if (!existing) {
          byLead.set(m.lead_id, {
            content: m.content,
            sent_at: m.sent_at,
            direction: m.direction,
            channel: ch,
            channels: new Set([ch]),
          });
        } else {
          existing.channels.add(ch);
        }
      }

      for (const ea of emailActs ?? []) {
        const desc = String(ea.description || '');
        const isInbound = desc.startsWith('📩') || !!ea.lead_response;
        const parsed = parseEmailActivity(desc, ea.lead_response);
        const preview = parsed.mainBody.split('\n').map((s) => s.trim()).find(Boolean) || parsed.subject || 'Email';
        const ts = new Date(ea.created_at).getTime();
        const existing = byLead.get(ea.lead_id);
        if (!existing) {
          byLead.set(ea.lead_id, {
            content: preview,
            sent_at: ea.created_at,
            direction: isInbound ? 'inbound' : 'outbound',
            channel: 'email',
            channels: new Set(['email']),
          });
        } else {
          existing.channels.add('email');
          if (ts > new Date(existing.sent_at).getTime()) {
            existing.content = preview;
            existing.sent_at = ea.created_at;
            existing.direction = isInbound ? 'inbound' : 'outbound';
            existing.channel = 'email';
          }
        }
      }

      const leadIds = Array.from(byLead.keys());
      if (leadIds.length === 0) return [];

      const leadMap = new Map<string, any>();
      for (let i = 0; i < leadIds.length; i += 150) {
        const chunk = leadIds.slice(i, i + 150);
        const { data: leads } = await supabase
          .from('leads')
          .select('id, name, phone, email')
          .in('id', chunk)
          .is('deleted_at', null);
        for (const l of leads ?? []) {
          leadMap.set((l as any).id, l);
        }
      }
      const visibleLeadIds = leadIds.filter((id) => leadMap.has(id));

      const seen = readSeen();
      const items: InboxItem[] = visibleLeadIds.map((id) => {
        const m = byLead.get(id)!;
        const l: any = leadMap.get(id) ?? { name: 'Lead inconnu', phone: null, email: null };
        const lastTs = new Date(m.sent_at).getTime();
        const seenTs = seen[id] || 0;
        return {
          lead_id: id,
          lead_name: l.name,
          lead_phone: l.phone,
          lead_email: l.email ?? null,
          last_message: m.content,
          last_at: m.sent_at,
          last_direction: m.direction,
          unread: m.direction === 'inbound' && lastTs > seenTs,
          channel: m.channel,
          channels: Array.from(m.channels),
        };
      });
      items.sort((a, b) => new Date(b.last_at).getTime() - new Date(a.last_at).getTime());
      return items;
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const items = useMemo(() => {
    if (!query.data) return [];
    const seen = readSeen();
    return query.data.map((it) => ({
      ...it,
      unread: it.last_direction === 'inbound' && new Date(it.last_at).getTime() > (seen[it.lead_id] || 0),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data, seenVersion]);

  const markSeen = useCallback((leadId: string) => {
    const seen = readSeen();
    seen[leadId] = Date.now();
    writeSeen(seen);
    setSeenVersion((v) => v + 1);
  }, []);

  const markAllSeen = useCallback(() => {
    const seen = readSeen();
    const now = Date.now();
    for (const it of query.data || []) {
      seen[it.lead_id] = now;
    }
    writeSeen(seen);
    setSeenVersion((v) => v + 1);
  }, [query.data]);

  const unreadCount = items.filter((i) => i.unread).length;

  return { items, isLoading: query.isLoading, markSeen, markAllSeen, unreadCount };
}
