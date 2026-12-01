import { useState } from 'react';
import { useLeadActivities, useAddActivity, type DbActivity } from '@/hooks/useLeadData';
import { Phone, MessageCircle, Mail, StickyNote, RefreshCw, Users, Plus, Loader2, Send, ChevronUp, MoreHorizontal } from 'lucide-react';
import { parseEmailActivity } from '@/lib/emailThreading';
import { formatDistanceToNow } from 'date-fns';
import { fr } from 'date-fns/locale';
import { cn } from '@/lib/utils';
import { motion, AnimatePresence } from 'framer-motion';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import { CallRecorderButton, CallRecordingDialog, UploadCallFileButton, useCallRecordings } from '@/components/CallRecorder';
import { PlayCircle, Trash2 } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { useQueryClient } from '@tanstack/react-query';
import { useSopTemplates } from '@/components/sop/SopQuickActions';
import { toWhatsAppUrl } from '@/lib/phone';

const ACTIVITY_CONFIG: Record<DbActivity['activity_type'], { icon: typeof Phone; label: string; color: string }> = {
  call: { icon: Phone, label: 'Appel', color: 'text-blue-400 bg-blue-400/10 border-blue-400/20' },
  whatsapp: { icon: MessageCircle, label: 'WhatsApp', color: 'text-emerald-400 bg-emerald-400/10 border-emerald-400/20' },
  email: { icon: Mail, label: 'Email', color: 'text-purple-400 bg-purple-400/10 border-purple-400/20' },
  note: { icon: StickyNote, label: 'Note', color: 'text-amber-400 bg-amber-400/10 border-amber-400/20' },
  relance: { icon: RefreshCw, label: 'Relance', color: 'text-cyan-400 bg-cyan-400/10 border-cyan-400/20' },
  meeting: { icon: Users, label: 'RDV', color: 'text-pink-400 bg-pink-400/10 border-pink-400/20' },
};

function AddActivityForm({ leadId, lead, onClose }: { leadId: string; lead?: any; onClose: () => void }) {
  const sop = useSopTemplates(lead ?? { id: leadId });
  const [tplKey, setTplKey] = useState<string | null>(null);
  const [type, setType] = useState<DbActivity['activity_type']>('note');
  const [description, setDescription] = useState('');
  const [leadResponse, setLeadResponse] = useState('');
  const addActivity = useAddActivity();
  const [recBusy, setRecBusy] = useState(false);

  const sendWhatsApp = async () => {
    if (!description.trim() || !sop) return;
    if (/\{[^{}]+\}/.test(description) && !confirm('Il reste des champs entre {accolades} à remplir. Envoyer quand même ?')) return;
    if (lead?.phone) window.open(`${toWhatsAppUrl(lead.phone, sop.cc)}?text=${encodeURIComponent(description.trim())}`, '_blank');
    const tpl = sop.messages.find((m) => m.key === tplKey);
    const resp = leadResponse.trim();
    await sop.log('whatsapp', `${tpl ? `Message ${tpl.label}` : 'Message'} envoyé (WhatsApp perso) :\n${description.trim()}${resp ? `\n\nRéponse : ${resp}` : ''}`);
    toast.success('WhatsApp noté dans l\'historique');
    onClose();
  };

  const handleSubmit = () => {
    if (!description.trim()) return;
    if (type === 'whatsapp' && lead && sop) { sendWhatsApp(); return; }
    addActivity.mutate(
      { leadId, activityType: type, description: description.trim(), leadResponse: leadResponse.trim() || undefined },
      {
        onSuccess: () => {
          toast.success('Activité ajoutée');
          onClose();
        },
        onError: () => toast.error('Erreur lors de l\'ajout'),
      }
    );
  };

  return (
    <motion.div
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: 'auto' }}
      exit={{ opacity: 0, height: 0 }}
      className="overflow-hidden"
    >
      <div className="rounded-xl border border-border/50 bg-card/80 backdrop-blur-sm p-4 space-y-3">
        <Select disabled={recBusy} value={type} onValueChange={(v) => setType(v as DbActivity['activity_type'])}>
          <SelectTrigger className="w-full bg-background/50">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(ACTIVITY_CONFIG).filter(([k]) => k !== 'relance' && k !== 'meeting').map(([key, cfg]) => (
              <SelectItem key={key} value={key}>
                <span className="flex items-center gap-2">
                  <cfg.icon className="h-3.5 w-3.5" />
                  {cfg.label}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {type === 'call' && (
          <div className="rounded-lg border border-border/50 bg-background/40 p-3 space-y-2">
            <p className="text-xs text-muted-foreground">Option 1 : enregistre l'appel en direct (micro ou PC).</p>
            <CallRecorderButton leadId={leadId} onBusyChange={setRecBusy} />
            <div className="pt-2 border-t border-border/30">
              <p className="text-xs text-muted-foreground mb-1.5">Option 2 : importe un fichier audio enregistré depuis ton téléphone ou PC.</p>
              <UploadCallFileButton leadId={leadId} />
            </div>
            {recBusy && <p className="text-xs font-medium text-amber-400">Termine l'enregistrement avant d'ajouter ou d'annuler.</p>}
          </div>
        )}

        {type === 'whatsapp' && sop && sop.messages.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">Choisis un modèle (modifiable) ou écris ton message :</p>
            <div className="flex flex-wrap gap-1.5">
              {sop.messages.map((m) => (
                <button key={m.key} type="button" title={m.when}
                  onClick={() => { setTplKey(m.key); setDescription(sop.render(m)); }}
                  className={cn('rounded-full border px-2.5 py-1 text-xs transition-colors', tplKey === m.key ? 'border-primary bg-primary/15 text-foreground' : 'border-border/60 text-muted-foreground hover:text-foreground')}>
                  {m.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <Textarea
          rows={type === 'whatsapp' ? 7 : undefined}
          placeholder={type === 'whatsapp' ? 'Message WhatsApp...' : type === 'call' ? "Notes sur l'appel..." : "Ce que j'ai fait..."}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="min-h-[60px] bg-background/50 resize-none"
        />

        <Textarea
          placeholder="Réponse du lead (optionnel)"
          value={leadResponse}
          onChange={(e) => setLeadResponse(e.target.value)}
          className="min-h-[50px] bg-background/50 resize-none"
        />

        <div className="flex items-center gap-2 justify-end">
          <button onClick={onClose} disabled={recBusy} className="px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50">
            Annuler
          </button>
          <button
            onClick={handleSubmit}
            disabled={!description.trim() || addActivity.isPending || recBusy}
            className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
          >
            {addActivity.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
            {type === 'whatsapp' && lead && sop ? (lead.phone ? 'Ouvrir WhatsApp' : 'Marquer envoyé') : 'Ajouter'}
          </button>
        </div>
      </div>
    </motion.div>
  );
}

function ActivityEmailContent({ description, leadResponse }: { description: string; leadResponse?: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const parsed = parseEmailActivity(description, leadResponse);
  return (
    <div className="space-y-1 mt-0.5">
      {parsed.subject && (
        <div className="flex items-center gap-1.5 pb-1 mb-1 border-b border-border/40 text-[11px] font-medium text-muted-foreground">
          <Mail className="h-3 w-3 shrink-0" />
          <span className="truncate">{parsed.subject}</span>
        </div>
      )}
      <p className="text-sm text-muted-foreground whitespace-pre-line break-words">{parsed.mainBody}</p>
      {parsed.quotedHistory && (
        <div className="pt-1">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground bg-muted/40 hover:bg-muted/70 transition-colors"
          >
            {expanded ? (
              <>
                <ChevronUp className="h-3 w-3" /> Masquer l&apos;historique
              </>
            ) : (
              <>
                <MoreHorizontal className="h-3 w-3" /> Historique
              </>
            )}
          </button>
          {expanded && (
            <div className="mt-1.5 border-l-2 border-border/60 pl-2.5 text-xs text-muted-foreground whitespace-pre-line break-words">
              {parsed.quotedHistory}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function LeadActivityTimeline({ leadId, lead }: { leadId: string; lead?: any }) {
  const { data: activities = [], isLoading } = useLeadActivities(leadId);
  const [showForm, setShowForm] = useState(false);
  const { data: recordings = [] } = useCallRecordings(leadId);
  const [openRec, setOpenRec] = useState<any | null>(null);
  const qc = useQueryClient();
  async function deleteActivity(activityId: string) {
    if (!confirm('Supprimer cette interaction ?')) return;
    const rec: any = recByActivity.get(activityId);
    if (rec) {
      if (rec.storage_path) await supabase.storage.from('call-recordings').remove([rec.storage_path]);
      await supabase.from('call_recordings').delete().eq('id', rec.id);
    }
    const { data, error } = await supabase.from('lead_activities').delete().eq('id', activityId).select('id');
    if (error || !data?.length) { toast.error("Suppression impossible : tu n'as pas le droit de supprimer cette interaction"); return; }
    toast.success('Interaction supprimée');
    qc.invalidateQueries({ queryKey: ['activities'] });
    qc.invalidateQueries({ queryKey: ['call_recordings', leadId] });
  }
  const recByActivity = new Map(recordings.filter((r) => r.activity_id).map((r) => [r.activity_id, r]));

  return (
    <div className="rounded-xl border border-border/50 bg-card/80 backdrop-blur-sm p-5 space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="font-heading text-base flex items-center gap-2">
          <span className="inline-block h-2 w-2 rounded-full bg-accent animate-pulse" />
          Historique d'interactions
        </h3>
        <button
          onClick={() => setShowForm(!showForm)}
          className="flex items-center gap-1.5 rounded-lg border border-border/50 bg-background/50 px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:border-primary/30 transition-all"
        >
          <Plus className="h-3.5 w-3.5" />
          Ajouter
        </button>
      </div>

      <CallRecordingDialog rec={openRec ? recordings.find((r) => r.id === openRec.id) ?? openRec : null} leadId={leadId} onClose={() => setOpenRec(null)} />

      <AnimatePresence>
        {showForm && <AddActivityForm leadId={leadId} lead={lead} onClose={() => setShowForm(false)} />}
      </AnimatePresence>

      {isLoading ? (
        <div className="flex justify-center py-6">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      ) : activities.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-4">Aucune interaction enregistrée.</p>
      ) : (
        <div className="relative space-y-0">
          {/* Timeline line */}
          <div className="absolute left-[15px] top-2 bottom-2 w-px bg-border/50" />

          {activities.map((activity, i) => {
            const config = ACTIVITY_CONFIG[activity.activity_type];
            const Icon = config.icon;

            return (
              <motion.div
                key={activity.id}
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: i * 0.05 }}
                className="relative flex gap-3 pb-4 last:pb-0"
              >
                {/* Icon dot */}
                <div className={cn('relative z-10 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border', config.color)}>
                  <Icon className="h-3.5 w-3.5" />
                </div>

                <div className="min-w-0 flex-1 pt-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-medium text-foreground">{config.label}</span>
                    <span className="text-[10px] text-muted-foreground font-mono">
                      {formatDistanceToNow(new Date(activity.created_at), { addSuffix: true, locale: fr })}
                    </span>
                    <button onClick={() => deleteActivity(activity.id)} aria-label="Supprimer l'interaction"
                      className="ml-auto p-1 text-muted-foreground hover:text-destructive">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  {activity.activity_type === 'email' ? (
                    <ActivityEmailContent description={activity.description} leadResponse={activity.lead_response} />
                  ) : (
                    <p className="mt-0.5 text-sm text-muted-foreground whitespace-pre-line break-words">{activity.description}</p>
                  )}
                  {recByActivity.has(activity.id) && (
                    <button onClick={() => setOpenRec(recByActivity.get(activity.id))}
                      className="mt-1.5 inline-flex items-center gap-1.5 rounded-lg border border-primary/30 bg-primary/10 px-3 py-1.5 text-xs font-medium text-primary hover:bg-primary/20">
                      <PlayCircle className="h-4 w-4" /> Écouter & transcription
                    </button>
                  )}
                  {activity.activity_type !== 'email' && activity.lead_response && (
                    <div className="mt-1.5 rounded-lg border border-accent/20 bg-accent/5 px-3 py-2">
                      <span className="text-[10px] font-medium text-accent uppercase tracking-wider">Réponse du lead</span>
                      <p className="mt-0.5 text-sm text-foreground">{activity.lead_response}</p>
                    </div>
                  )}
                </div>
              </motion.div>
            );
          })}
        </div>
      )}
    </div>
  );
}
