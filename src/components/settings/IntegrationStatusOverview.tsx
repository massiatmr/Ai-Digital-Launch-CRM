import { useEffect, useState } from "react";
import { CheckCircle2, XCircle, AlertTriangle, Loader2, Facebook, Instagram, MessageCircle, ChevronDown, ChevronUp, Save } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

type StepState = "ok" | "ko" | "warn" | "pending";

interface Step {
  label: string;
  state: StepState;
  hint?: string;
}

interface ChannelBlock {
  key: string;
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  steps: Step[];
  extra?: React.ReactNode;
}

import type { WhatsAppQrSession } from "@/components/settings/WhatsAppQrCard";

interface Props {
  workspaceId: string | null;
  pages: Array<{
    id: string;
    page_id: string;
    page_name: string;
    subscribed: boolean;
    is_active: boolean;
    forms: Array<{ id: string; name: string }>;
    token_valid?: boolean;
  }>;
  formMappings: Array<{ form_id: string }>;
  waSession: WhatsAppQrSession | null;
  loading: boolean;
}

interface IgIdentity {
  page_id: string;
  instagram_business_account_id: string | null;
  instagram_username: string | null;
  is_subscribed_instagram: boolean;
  is_subscribed_messages: boolean;
  instagram_access_token: string | null;
}

function IgTokenInput({ pageId, initial }: { pageId: string; initial: string | null }) {
  const [value, setValue] = useState(initial ?? "");
  const [saving, setSaving] = useState(false);
  const hasToken = !!initial;
  const save = async () => {
    setSaving(true);
    const { error } = await supabase
      .from("meta_channel_identities")
      .update({ instagram_access_token: value.trim() || null } as any)
      .eq("page_id", pageId);
    setSaving(false);
    if (error) toast.error("Erreur : " + error.message);
    else toast.success(value.trim() ? "Token Instagram enregistré" : "Token Instagram supprimé");
  };
  return (
    <div className="mt-2 space-y-1.5 rounded-md border border-border/40 bg-background/40 p-2">
      <Label className="text-[11px] text-muted-foreground">
        Token d'accès Instagram dédié {hasToken && <span className="text-green-500">· enregistré</span>}
      </Label>
      <div className="flex gap-1.5">
        <Input
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={hasToken ? "•••••••• (laisser vide pour utiliser le page token)" : "Colle ici le token IG fourni par Meta"}
          className="h-8 text-xs"
        />
        <Button size="sm" variant="outline" className="h-8" onClick={save} disabled={saving}>
          {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
        </Button>
      </div>
      <p className="text-[10px] text-muted-foreground">
        Si Meta t'a fourni un token séparé pour Instagram, colle-le ici. Sinon le token de la Page sera utilisé.
      </p>
    </div>
  );
}

function StateIcon({ state }: { state: StepState }) {
  if (state === "ok") return <CheckCircle2 className="h-4 w-4 text-green-500 shrink-0" />;
  if (state === "ko") return <XCircle className="h-4 w-4 text-destructive shrink-0" />;
  if (state === "warn") return <AlertTriangle className="h-4 w-4 text-yellow-500 shrink-0" />;
  return <Loader2 className="h-4 w-4 animate-spin text-muted-foreground shrink-0" />;
}

function ChannelCard({ block, defaultOpen = false }: { block: ChannelBlock; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const okCount = block.steps.filter((s) => s.state === "ok").length;
  const total = block.steps.length;
  const allOk = okCount === total && total > 0;
  const hasKo = block.steps.some((s) => s.state === "ko");

  return (
    <div
      className={cn(
        "rounded-lg border bg-card/50",
        allOk && "border-green-500/30 bg-green-500/5",
        hasKo && "border-destructive/40 bg-destructive/5",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-3 p-3 text-left"
      >
        <div className="shrink-0">{block.icon}</div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-semibold text-sm">{block.title}</span>
            <Badge
              variant="outline"
              className={cn(
                "text-[10px]",
                allOk && "border-green-500/40 text-green-500",
                hasKo && "border-destructive/40 text-destructive",
              )}
            >
              {okCount}/{total} étapes
            </Badge>
          </div>
          {block.subtitle && (
            <p className="text-xs text-muted-foreground truncate">{block.subtitle}</p>
          )}
        </div>
        {open ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
      </button>
      {open && (
        <div className="px-3 pb-3 pt-0 space-y-1.5 border-t border-border/40">
          {block.steps.map((s, i) => (
            <div key={i} className="flex items-start gap-2 text-xs pt-2">
              <StateIcon state={s.state} />
              <div className="min-w-0 flex-1">
                <div className={cn("font-medium", s.state === "ko" && "text-destructive")}>{s.label}</div>
                {s.hint && <div className="text-muted-foreground text-[11px] mt-0.5">{s.hint}</div>}
              </div>
            </div>
          ))}
          {block.extra}
        </div>
      )}
    </div>
  );
}

export function IntegrationStatusOverview({ workspaceId, pages, formMappings, waSession, loading }: Props) {
  const [identities, setIdentities] = useState<IgIdentity[]>([]);
  const [igLoading, setIgLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setIgLoading(true);
      let q = supabase
        .from("meta_channel_identities")
        .select("page_id, instagram_business_account_id, instagram_username, is_subscribed_instagram, is_subscribed_messages, instagram_access_token");
      if (workspaceId) q = q.eq("workspace_id", workspaceId);
      const { data } = await q;
      if (!cancelled) {
        setIdentities((data as IgIdentity[]) || []);
        setIgLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId, pages.length]);

  const blocks: ChannelBlock[] = [];

  // ---- Meta OAuth global ----
  const metaConnected = pages.length > 0;
  blocks.push({
    key: "meta",
    icon: <div className="h-9 w-9 rounded-lg bg-[#1877F2]/10 flex items-center justify-center"><Facebook className="h-4 w-4 text-[#1877F2]" /></div>,
    title: "Connexion Meta (OAuth)",
    subtitle: metaConnected ? "Compte Meta autorisé" : "Aucun compte Meta lié à cet espace",
    steps: [
      {
        label: "Compte Meta autorisé",
        state: loading ? "pending" : metaConnected ? "ok" : "ko",
        hint: metaConnected ? undefined : "Ouvre « Facebook / Meta » puis clique sur « Connecter mon compte Meta ».",
      },
      {
        label: `${pages.length} page(s) Facebook détectée(s)`,
        state: loading ? "pending" : pages.length > 0 ? "ok" : "warn",
        hint: pages.length === 0 ? "Aucune page accessible avec ce compte Meta." : undefined,
      },
    ],
  });

  // ---- Per Facebook page (Messenger + Lead Ads + Instagram) ----
  for (const p of pages) {
    const ig = identities.find((i) => i.page_id === p.page_id);
    const formsCount = p.forms?.length ?? 0;
    const mappedForms = (p.forms ?? []).filter((f) => formMappings.some((m) => m.form_id === f.id)).length;

    // Facebook page block (Messenger + Lead Ads)
    blocks.push({
      key: `fb-${p.page_id}`,
      icon: <div className="h-9 w-9 rounded-lg bg-[#1877F2]/10 flex items-center justify-center"><Facebook className="h-4 w-4 text-[#1877F2]" /></div>,
      title: p.page_name || p.page_id,
      subtitle: "Page Facebook · Messenger + Lead Ads",
      steps: [
        {
          label: "Page liée à l'espace",
          state: "ok",
        },
        {
          label: "Token d'accès valide",
          state: p.token_valid === false ? "ko" : "ok",
          hint: p.token_valid === false ? "Reconnecte ton compte Meta pour rafraîchir le token." : undefined,
        },
        {
          label: "Page activée",
          state: p.is_active ? "ok" : "warn",
          hint: p.is_active ? undefined : "Réactive la page pour recevoir leads et messages.",
        },
        {
          label: "Abonnée aux Lead Ads (formulaires)",
          state: p.subscribed ? "ok" : "ko",
          hint: p.subscribed ? undefined : "Clique sur « S'abonner » dans la liste des pages.",
        },
        {
          label: "Messenger : webhook configuré",
          state: ig?.is_subscribed_messages ? "ok" : igLoading ? "pending" : "warn",
          hint: ig?.is_subscribed_messages
            ? undefined
            : "Reconnecte Meta puis vérifie l'abonnement webhook (champ « messages »).",
        },
        formsCount > 0
          ? {
              label: `${formsCount} formulaire(s) Lead Ads détecté(s)`,
              state: "ok" as StepState,
            }
          : {
              label: "Aucun formulaire Lead Ads",
              state: p.subscribed ? ("warn" as StepState) : ("pending" as StepState),
              hint: "Crée des formulaires dans Meta Ads Manager ou clique sur « Formulaires » pour rafraîchir.",
            },
        formsCount > 0
          ? {
              label: `${mappedForms}/${formsCount} formulaire(s) associés à une offre`,
              state: mappedForms === formsCount ? ("ok" as StepState) : ("warn" as StepState),
              hint: mappedForms < formsCount ? "Associe chaque formulaire à une offre pour le routage." : undefined,
            }
          : null,
      ].filter(Boolean) as Step[],
    });

    // Instagram block (only if linked or expected)
    blocks.push({
      key: `ig-${p.page_id}`,
      icon: <div className="h-9 w-9 rounded-lg bg-gradient-to-br from-[#F58529] via-[#DD2A7B] to-[#8134AF]/80 flex items-center justify-center"><Instagram className="h-4 w-4 text-white" /></div>,
      title: ig?.instagram_username ? `@${ig.instagram_username}` : `Instagram (page ${p.page_name})`,
      subtitle: "DM Instagram via Meta",
      steps: [
        {
          label: "Compte Instagram Business lié à la page",
          state: igLoading ? "pending" : ig?.instagram_business_account_id ? "ok" : "ko",
          hint: ig?.instagram_business_account_id
            ? undefined
            : "Va dans Meta Business Suite → Paramètres → Comptes Instagram et lie ton IG à cette page Facebook, puis reconnecte Meta ici.",
        },
        {
          label: "Webhook Instagram abonné",
          state: igLoading ? "pending" : ig?.is_subscribed_instagram ? "ok" : "ko",
          hint: ig?.is_subscribed_instagram
            ? undefined
            : "Sur developers.facebook.com → ton app → Webhooks → Instagram, abonne le champ « messages » avec le verify token.",
        },
        {
          label: "Permissions IG accordées (instagram_manage_messages)",
          state: ig?.instagram_business_account_id ? "ok" : igLoading ? "pending" : "warn",
          hint: ig?.instagram_business_account_id
            ? undefined
            : "Lors de la reconnexion Meta, accepte bien les permissions Instagram Messaging.",
        },
      ],
      extra: ig ? <IgTokenInput pageId={p.page_id} initial={ig.instagram_access_token} /> : null,
    });
  }

  // ---- WhatsApp QR Session ----
  const waStatus = waSession?.connection_status || "disconnected";
  const waPhone = waSession?.connected_phone || waSession?.display_phone_number;
  blocks.push({
    key: "wa-qr",
    icon: <div className="h-9 w-9 rounded-lg bg-[#25D366]/10 flex items-center justify-center"><MessageCircle className="h-4 w-4 text-[#25D366]" /></div>,
    title: waSession?.profile_name || "WhatsApp (QR Code)",
    subtitle:
      waStatus === "connected"
        ? `Connecté · ${waPhone || "session active"}`
        : waStatus === "connecting"
        ? "QR code prêt — en attente de scan"
        : "Aucun téléphone connecté",
    steps: [
      {
        label:
          waStatus === "connected"
            ? `Session WhatsApp active${waPhone ? ` (${waPhone})` : ""}`
            : waStatus === "connecting"
            ? "Scan du QR code requis"
            : "Session WhatsApp non connectée",
        state: loading ? "pending" : waStatus === "connected" ? "ok" : waStatus === "connecting" ? "warn" : "ko",
        hint:
          waStatus === "connected"
            ? undefined
            : "Ouvre « WhatsApp (QR Code) » ci-dessous et scanne le QR code depuis ton téléphone.",
      },
      {
        label: "Réception & envoi temps réel",
        state: loading ? "pending" : waStatus === "connected" && waSession?.is_active ? "ok" : "warn",
      },
    ],
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">État de tes intégrations</CardTitle>
        <CardDescription>
          Vue d'ensemble étape par étape. Si quelque chose ne fonctionne pas, regarde les blocs en rouge.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {blocks.map((b) => (
          <ChannelCard
            key={b.key}
            block={b}
            defaultOpen={b.steps.some((s) => s.state === "ko")}
          />
        ))}
      </CardContent>
    </Card>
  );
}
