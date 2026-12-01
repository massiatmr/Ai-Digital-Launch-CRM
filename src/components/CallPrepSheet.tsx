import { useEffect, useState } from 'react';
import { Loader2, Sparkles, Phone, FileText, Copy } from 'lucide-react';
import { DbLead } from '@/hooks/useLeadData';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';
import ReactMarkdown from 'react-markdown';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';

interface CallPrepSheetProps {
  lead: DbLead | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CallPrepSheet({ lead, open, onOpenChange }: CallPrepSheetProps) {
  const cacheKey = lead ? `call_prep:${lead.id}:${lead.updated_at}` : null;
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!cacheKey) { setContent(null); return; }
    try {
      setContent(sessionStorage.getItem(cacheKey));
    } catch {
      setContent(null);
    }
  }, [cacheKey]);

  const generatePrep = async (forceRefresh = false) => {
    if (!lead || loading) return;
    if (!forceRefresh && cacheKey) {
      try {
        const cached = sessionStorage.getItem(cacheKey);
        if (cached) {
          setContent(cached);
          return;
        }
      } catch {}
    }
    setLoading(true);
    setContent(null);
    try {
      const { data, error } = await supabase.functions.invoke('ai-lead-analysis', {
        body: {
          type: 'call_prep',
          lead: {
            name: lead.name,
            company_name: lead.company_name,
            email: lead.email,
            phone: lead.phone,
            message: lead.message,
            notes: lead.notes,
            status: lead.status,
            score: lead.score,
            sales_angle: lead.sales_angle,
            ai_summary: lead.ai_summary,
            next_action: lead.next_action,
          },
        },
      });
      if (error) throw error;
      const text = data?.prep || data?.answer || 'Pas de fiche générée.';
      setContent(text);
      if (cacheKey && (data?.prep || data?.answer)) {
        try { sessionStorage.setItem(cacheKey, text); } catch {}
      }
    } catch {
      toast.error("Erreur lors de la génération de la fiche");
    } finally {
      setLoading(false);
    }
  };

  const handleOpen = (isOpen: boolean) => {
    onOpenChange(isOpen);
    if (isOpen && !loading) {
      let cached: string | null = null;
      if (cacheKey) {
        try { cached = sessionStorage.getItem(cacheKey); } catch {}
      }
      if (cached) setContent(cached);
      else if (!content) void generatePrep(false);
    }
  };

  const copyToClipboard = () => {
    if (content) {
      navigator.clipboard.writeText(content);
      toast.success('Fiche copiée !');
    }
  };

  return (
    <Sheet open={open} onOpenChange={handleOpen}>
      <SheetContent side="right" className="sm:max-w-lg w-full">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2">
            <Phone className="h-4 w-4 text-primary" />
            Fiche pré-appel — {lead?.name}
          </SheetTitle>
        </SheetHeader>

        <div className="mt-4 space-y-4">
          {loading ? (
            <div className="flex flex-col items-center justify-center py-12 gap-3">
              <Loader2 className="h-6 w-6 animate-spin text-primary" />
              <p className="text-sm text-muted-foreground">Préparation de la fiche...</p>
            </div>
          ) : content ? (
            <>
              <div className="glass-card p-4 max-h-[60vh] overflow-y-auto custom-scrollbar">
                <div className="prose prose-sm prose-invert max-w-none">
                  <ReactMarkdown>{content}</ReactMarkdown>
                </div>
              </div>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={copyToClipboard} className="flex items-center gap-1.5">
                  <Copy className="h-3.5 w-3.5" /> Copier
                </Button>
                <Button variant="outline" size="sm" onClick={() => generatePrep(true)} disabled={loading} className="flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5" /> Régénérer
                </Button>
              </div>
            </>
          ) : (
            <div className="flex flex-col items-center justify-center py-12 gap-3">
              <FileText className="h-8 w-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">Cliquez pour générer la fiche</p>
              <Button onClick={() => generatePrep(false)} disabled={loading}>
                <Sparkles className="h-4 w-4 mr-1.5" /> Générer
              </Button>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
