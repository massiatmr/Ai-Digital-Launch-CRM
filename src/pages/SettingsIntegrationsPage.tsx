import { useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import {
  Facebook,
  Loader2,
  Trash2,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  MessageCircle,
  CreditCard,
  ChevronLeft,
  KeyRound,
  Target,
  Mail,
  Settings2,
} from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MetaCapiSection } from "@/components/settings/MetaCapiSection";
import { LandingApiKeysSection } from "@/components/settings/LandingApiKeysSection";
import { WorkspaceSmtpSection } from "@/components/settings/WorkspaceSmtpSection";
import { IntegrationStatusOverview } from "@/components/settings/IntegrationStatusOverview";
import { MetaOAuthPicker } from "@/components/settings/MetaOAuthPicker";
import { WhatsAppQrCard, type WhatsAppQrSession } from "@/components/settings/WhatsAppQrCard";
import { useCurrentWorkspaceId, useWorkspaces } from "@/hooks/useWorkspaces";

interface MetaPage {
  id: string;
  page_id: string;
  page_name: string;
  is_active: boolean;
  subscribed: boolean;
  forms: Array<{ id: string; name: string; status?: string }>;
  created_at: string;
  token_valid?: boolean;
}

interface MetaAdAccount {
  id: string;
  ad_account_id: string;
  account_id: string | null;
  account_name: string;
  currency: string | null;
  business_name: string | null;
  is_active: boolean;
  created_at: string;
}

interface FormOfferMapping {
  form_id: string;
  offer_id: string;
  page_id: string;
}

interface IgnoredForm {
  form_id: string;
  page_id: string;
}


interface OfferLite {
  id: string;
  name: string;
}

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string;
const WEBHOOK_URL = `${SUPABASE_URL}/functions/v1/facebook-webhook`;

export default function SettingsIntegrationsPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { sub } = useParams<{ sub?: string }>();
  const workspaceId = useCurrentWorkspaceId();
  const { currentWorkspace } = useWorkspaces();
  const [pages, setPages] = useState<MetaPage[]>([]);
  const [adAccounts, setAdAccounts] = useState<MetaAdAccount[]>([]);
  const [formOfferMappings, setFormOfferMappings] = useState<FormOfferMapping[]>([]);
  const [ignoredForms, setIgnoredForms] = useState<IgnoredForm[]>([]);
  const [offers, setOffers] = useState<OfferLite[]>([]);

  const [loading, setLoading] = useState(true);
  const [adLoading, setAdLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [adBusy, setAdBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  // WhatsApp QR session state
  const [waSession, setWaSession] = useState<WhatsAppQrSession | null>(null);
  const [waLoading, setWaLoading] = useState(true);
  const [pickerSession, setPickerSession] = useState<string | null>(null);

  const loadPages = async () => {
    setLoading(true);
    const { data, error } = await supabase.functions.invoke("facebook-pages-manage", {
      body: { action: "list", workspace_id: workspaceId },
    });
    if (error) {
      toast.error("Erreur de chargement", { description: error.message });
    } else {
      setPages(data?.pages || []);
      setFormOfferMappings(data?.form_offer_mappings || []);
      setIgnoredForms(data?.ignored_forms || []);
    }
    setLoading(false);
  };

  const loadAdAccounts = async () => {
    setAdLoading(true);
    const { data, error } = await supabase.functions.invoke("facebook-pages-manage", {
      body: { action: "list_ad_accounts", workspace_id: workspaceId },
    });
    if (error || data?.error) {
      toast.error("Erreur comptes publicitaires", { description: data?.error || error?.message });
    } else {
      setAdAccounts(data?.ad_accounts || []);
    }
    setAdLoading(false);
  };

  const toggleIgnoreForm = async (form_id: string, form_name: string, page_id: string, ignored: boolean) => {
    setBusy(`ignore:${form_id}`);
    const { error } = await supabase.functions.invoke("facebook-pages-manage", {
      body: {
        action: "toggle_ignore_form",
        workspace_id: workspaceId,
        form_id,
        form_name,
        page_id,
        ignored,
      },
    });
    setBusy(null);
    if (error) {
      toast.error("Échec", { description: error.message });
      return;
    }
    toast.success(ignored ? "Formulaire ignoré — aucun lead ne sera collecté" : "Collecte réactivée pour ce formulaire");
    setIgnoredForms((prev) => {
      const filtered = prev.filter((m) => m.form_id !== form_id);
      return ignored ? [...filtered, { form_id, page_id }] : filtered;
    });

    setLoading(false);
  };

  const loadOffers = async () => {
    let q = supabase.from("offers").select("id, name").is("deleted_at", null).order("name");
    if (workspaceId) q = q.eq("workspace_id", workspaceId);
    const { data } = await q;
    setOffers((data as OfferLite[]) || []);
  };

  const setFormOffer = async (form_id: string, form_name: string, page_id: string, offer_id: string | null) => {
    setBusy(`map:${form_id}`);
    const { error } = await supabase.functions.invoke("facebook-pages-manage", {
      body: {
        action: "set_form_offer",
        workspace_id: workspaceId,
        form_id,
        form_name,
        page_id,
        offer_id,
      },
    });
    setBusy(null);
    if (error) {
      toast.error("Échec mappage", { description: error.message });
      return;
    }
    toast.success(offer_id ? "Formulaire associé à l'offre" : "Association supprimée");
    setFormOfferMappings((prev) => {
      const filtered = prev.filter((m) => m.form_id !== form_id);
      return offer_id ? [...filtered, { form_id, offer_id, page_id }] : filtered;
    });
  };

  const loadWaSession = async () => {
    setWaLoading(true);
    try {
      const { data: authSession } = await supabase.auth.getSession();
      const token = authSession?.session?.access_token;
      if (token) {
        const qs = new URLSearchParams();
        if (workspaceId) qs.set("workspace_id", workspaceId);
        const resp = await fetch(`/api/wa/session/status?${qs}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const parsed = await resp.json().catch(() => ({}));
        if (resp.ok && parsed?.config) {
          setWaSession(parsed.config);
          setWaLoading(false);
          return;
        }
      }
      const { data, error } = await supabase.functions.invoke("whatsapp-config-manage", {
        body: { action: "get_session", workspace_id: workspaceId },
      });
      if (!error && data?.config) {
        setWaSession((data.config as WhatsAppQrSession) || null);
      }
    } catch {
      // ignore
    }
    setWaLoading(false);
  };

  useEffect(() => {
    loadPages();
    loadAdAccounts();
    loadOffers();
    loadWaSession();
    const fb = params.get("fb");
    if (fb) navigate("/settings/integrations/facebook", { replace: true });
    if (fb === "pick") {
      const session = params.get("session");
      if (session) {
        setPickerSession(session);
        toast.info("Choisis quoi connecter", {
          description: `${params.get("pages") || 0} page(s) · ${params.get("ads") || 0} compte(s) pub détectés.`,
        });
      }
      setParams({}, { replace: true });
    } else if (fb === "connected") {
      // Legacy callback fallback
      toast.success("Meta connecté");
      setParams({}, { replace: true });
    } else if (fb === "error") {
      toast.error("Connexion Meta échouée", { description: params.get("reason") || "Erreur inconnue" });
      setParams({}, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  useEffect(() => {
    const allowedOrigins = new Set([window.location.origin, new URL(SUPABASE_URL).origin]);
    const onMessage = (event: MessageEvent) => {
      if (!allowedOrigins.has(event.origin) || event.data?.type !== "meta-oauth-result") return;

      const payload = event.data as Record<string, string>;
      if (payload.fb === "pick" && payload.session) {
        navigate("/settings/integrations/facebook");
        setPickerSession(payload.session);
        toast.info("Choisis quoi connecter", {
          description: `${payload.pages || 0} page(s) · ${payload.ads || 0} compte(s) pub détectés.`,
        });
      } else if (payload.fb === "connected") {
        toast.success("Meta connecté");
        loadPages();
        loadAdAccounts();
      } else if (payload.fb === "error") {
        toast.error("Connexion Meta échouée", { description: payload.reason || "Erreur inconnue" });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connectMeta = async () => {
    setConnecting(true);
    const { data, error } = await supabase.functions.invoke("facebook-auth-init", {
      body: { workspace_id: workspaceId, return_origin: window.location.origin },
    });
    setConnecting(false);
    if (error || !data?.url) {
      toast.error("Impossible de démarrer la connexion", { description: error?.message });
      return;
    }
    // Ouvrir dans une popup centrée plutôt que rediriger toute la page
    const w = 600;
    const h = 750;
    const y = window.top!.outerHeight / 2 + window.top!.screenY - h / 2;
    const x = window.top!.outerWidth / 2 + window.top!.screenX - w / 2;
    const popup = window.open(
      data.url,
      "meta-oauth",
      `width=${w},height=${h},left=${x},top=${y}`,
    );
    if (!popup) {
      toast.error("Popup bloquée", { description: "Autorisez les popups pour ce site puis réessayez." });
      return;
    }
    let picked = false;
    const timer = setInterval(() => {
      try {
        if (popup.closed) {
          clearInterval(timer);
          loadPages();
          if (!picked) {
            // Le postMessage a pu être perdu : on récupère la dernière session en attente
            setTimeout(async () => {
              const { data } = await supabase.functions.invoke("meta-oauth-finalize", {
                body: { action: "latest" },
              });
              if (data?.session_id) {
                setPickerSession(data.session_id);
                toast.info("Choisis quoi connecter");
              }
            }, 400);
          }
          return;
        }

        // Une fois le callback redirige sur notre origine, on peut lire l'URL
        const href = popup.location.href;
        if (href.includes(window.location.origin) && href.includes("fb=")) {
          const url = new URL(href);
          clearInterval(timer);
          popup.close();
          const fb = url.searchParams.get("fb");
          if (fb === "pick") {
            const session = url.searchParams.get("session");
            if (session) {
              picked = true;
              setPickerSession(session);

              toast.info("Choisis quoi connecter", {
                description: `${url.searchParams.get("pages") || 0} page(s) · ${url.searchParams.get("ads") || 0} compte(s) pub détectés.`,
              });
            }
          } else if (fb === "connected") {
            toast.success("Meta connecté");
            loadPages();
            loadAdAccounts();
          } else if (fb === "error") {
            toast.error("Connexion Meta échouée", { description: url.searchParams.get("reason") || "Erreur inconnue" });
          }
        }
      } catch {
        // cross-origin pendant l'auth Meta : on ignore
      }
    }, 500);
  };

  const callAction = async (action: string, page_id: string, successMsg?: string) => {
    setBusy(`${action}:${page_id}`);
    const { data, error } = await supabase.functions.invoke("facebook-pages-manage", {
      body: { action, page_id, workspace_id: workspaceId },
    });
    setBusy(null);
    if (error) {
      toast.error("Échec", { description: error.message });
      return null;
    }
    if (action === "subscribe") {
      if (data?.subscribed) {
        toast.success(successMsg || "Abonnement effectué");
      } else {
        toast.error("Abonnement Meta non confirmé", {
          description: "La page est visible mais l’app Meta n’est pas encore abonnée aux lead forms.",
        });
      }
    } else if (action === "unsubscribe") {
      if (data?.subscribed === false) {
        toast.success(successMsg || "Désabonné");
      } else {
        toast.error("Désabonnement non confirmé");
      }
    } else if (successMsg) {
      toast.success(successMsg);
    }
    await loadPages();
    return data;
  };

  const callAdAccount = async (action: string, ad_account_id: string, successMsg?: string) => {
    setAdBusy(`${action}:${ad_account_id}`);
    const { data, error } = await supabase.functions.invoke("facebook-pages-manage", {
      body: { action, ad_account_id, workspace_id: workspaceId },
    });
    setAdBusy(null);
    if (error || data?.error) {
      toast.error("Échec compte publicitaire", { description: data?.error || error?.message });
      return null;
    }
    if (successMsg) toast.success(successMsg);
    await loadAdAccounts();
    return data;
  };

  const copyText = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    toast.success(`${label} copié`);
  };


  const view = sub || null;
  const go = (key: string | null) =>
    navigate(key ? `/settings/integrations/${key}` : "/settings/integrations");

  const TILES: Array<{
    key: string;
    label: string;
    description: string;
    icon: any;
    color: string;
    status: () => { text: string; ok: boolean };
  }> = [
    {
      key: "facebook",
      label: "Facebook / Meta",
      description: "Pages, formulaires de leads, comptes publicitaires",
      icon: Facebook,
      color: "#1877F2",
      status: () =>
        pages.length > 0
          ? { text: `${pages.length} page(s) connectée(s)`, ok: true }
          : { text: "Non connecté", ok: false },
    },
    {
      key: "whatsapp",
      label: "WhatsApp (QR Code)",
      description: "Connexion directe par scan QR, envoi libre et temps réel",
      icon: MessageCircle,
      color: "#25D366",
      status: () => {
        if (waSession?.connection_status === "connected") {
          const num = waSession.connected_phone || waSession.display_phone_number;
          return { text: num ? `Connecté : ${num}` : "Connecté", ok: true };
        }
        if (waSession?.connection_status === "connecting") {
          return { text: "En attente de scan QR", ok: false };
        }
        return { text: "Non connecté", ok: false };
      },
    },
    {
      key: "capi",
      label: "Conversions API",
      description: "Renvoyer les conversions vers Meta",
      icon: Target,
      color: "#7C3AED",
      status: () => ({ text: "Suivi des conversions", ok: true }),
    },
    {
      key: "email",
      label: "Expéditeur email",
      description: "Adresse d'envoi propre à cet espace",
      icon: Mail,
      color: "#0EA5E9",
      status: () => ({ text: "SMTP de l'espace", ok: true }),
    },
    {
      key: "api-keys",
      label: "Clés API site web",
      description: "Envoi de leads et prise de RDV depuis un site externe",
      icon: KeyRound,
      color: "#F59E0B",
      status: () => ({ text: "Clés & documentation", ok: true }),
    },
    {
      key: "advanced",
      label: "Avancé",
      description: "Références webhook Facebook",
      icon: Settings2,
      color: "#64748B",
      status: () => ({ text: "Réservé aux experts", ok: true }),
    },
  ];

  const current = TILES.find((t) => t.key === view) || null;

  return (
    <div className="container mx-auto p-3 sm:p-6 max-w-5xl space-y-5">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        {current ? (
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="h-10 w-10 rounded-lg flex items-center justify-center shrink-0"
              style={{ backgroundColor: `${current.color}1A` }}
            >
              <current.icon className="h-5 w-5" style={{ color: current.color }} />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-semibold truncate">{current.label}</h2>
              <p className="text-xs text-muted-foreground truncate">{current.description}</p>
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Choisis une intégration à configurer — une seule à la fois, rien d'autre à l'écran.
          </p>
        )}
        {currentWorkspace && (
          <div className="inline-flex items-center gap-2 rounded-md border border-border bg-card px-3 py-1.5 text-xs">
            <span className="text-muted-foreground">Espace :</span>
            <span className="font-semibold">{currentWorkspace.company_name}</span>
          </div>
        )}
      </div>

      {!current && (
        <>
                <IntegrationStatusOverview
                  workspaceId={workspaceId}
                  pages={pages}
                  formMappings={formOfferMappings}
                  waSession={waSession}
                  loading={loading || waLoading}
                />

          <div className="grid gap-3 sm:grid-cols-2">
            {TILES.map((t) => {
              const st = t.status();
              const TIcon = t.icon;
              return (
                <button
                  key={t.key}
                  onClick={() => go(t.key)}
                  className="text-left rounded-xl border border-white/5 bg-card/50 backdrop-blur p-4 transition-all hover:border-primary/40 hover:shadow-[0_0_24px_-8px_hsl(var(--primary))]"
                >
                  <div className="flex items-start gap-3">
                    <div
                      className="h-10 w-10 rounded-lg flex items-center justify-center shrink-0"
                      style={{ backgroundColor: `${t.color}1A` }}
                    >
                      <TIcon className="h-5 w-5" style={{ color: t.color }} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold truncate">{t.label}</p>
                      <p className="text-xs text-muted-foreground mt-0.5">{t.description}</p>
                      <div className="mt-2 flex items-center gap-1.5 text-xs">
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${st.ok ? "bg-emerald-400" : "bg-muted-foreground/50"}`}
                        />
                        <span className={st.ok ? "text-emerald-400" : "text-muted-foreground"}>{st.text}</span>
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </>
      )}

      {current && (
        <div className="space-y-5">
          <button
            onClick={() => go(null)}
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
          >
            <ChevronLeft className="h-4 w-4" /> Toutes les intégrations
          </button>

          {view === "facebook" && (
            <>
                    {/* ============== META / FACEBOOK (one-click) ============== */}
                    <Card>
                      <CardHeader>
                        <div className="flex items-center gap-3">
                          <div className="h-10 w-10 rounded-lg bg-[#1877F2]/10 flex items-center justify-center">
                            <Facebook className="h-5 w-5 text-[#1877F2]" />
                          </div>
                          <div className="flex-1">
                            <CardTitle>Connexion Meta (Facebook & Instagram)</CardTitle>
                            <CardDescription>
                              1 seul clic : pages Facebook Lead Ads, Messenger, Instagram et comptes publicitaires.
                              Aucune App Meta à créer.
                            </CardDescription>
                          </div>
                        </div>
                      </CardHeader>
                      <CardContent className="space-y-4">
                        <Button onClick={connectMeta} disabled={connecting} size="lg">
                          {connecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Facebook className="h-4 w-4" />}
                          Connecter mon compte Meta
                        </Button>

                        <p className="text-xs text-muted-foreground">
                          Tu seras redirigé vers Facebook pour autoriser l'accès à tes pages et comptes publicitaires.
                          Tout est stocké uniquement pour cet espace de travail.
                        </p>

                        {/* Pages list */}
                        <div className="space-y-2 pt-2">
                          <h3 className="text-sm font-semibold text-muted-foreground">
                            Pages Facebook connectées ({pages.length})
                          </h3>
                          {loading ? (
                            <div className="flex items-center justify-center py-8 text-muted-foreground">
                              <Loader2 className="h-5 w-5 animate-spin" />
                            </div>
                          ) : pages.length === 0 ? (
                            <div className="text-sm text-muted-foreground text-center py-8 border border-dashed rounded-lg">
                              Aucune page connectée pour le moment.
                            </div>
                          ) : (
                            pages.map((p) => (
                              <div key={p.id} className="border rounded-lg p-4 space-y-3 bg-card/50">
                                <div className="flex items-start justify-between gap-3 flex-wrap">
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="font-semibold">{p.page_name || p.page_id}</span>
                                      <Badge variant={p.subscribed ? "default" : "secondary"}>
                                        {p.subscribed ? "Abonnée aux leads" : "Non abonnée"}
                                      </Badge>
                                      {!p.is_active && <Badge variant="outline">Désactivée</Badge>}
                                      {p.token_valid === false && (
                                        <Badge variant="destructive" className="gap-1">
                                          <AlertTriangle className="h-3 w-3" />
                                          Token expiré · Reconnecter Meta
                                        </Badge>
                                      )}
                                    </div>
                                    <p className="text-xs text-muted-foreground mt-1 font-mono">ID: {p.page_id}</p>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-2">
                                    {!p.subscribed ? (
                                      <Button
                                        size="sm"
                                        variant="default"
                                        disabled={busy === `subscribe:${p.page_id}`}
                                        onClick={() => callAction("subscribe", p.page_id, "Abonnement effectué")}
                                      >
                                        {busy === `subscribe:${p.page_id}` && <Loader2 className="h-3 w-3 animate-spin" />}
                                        S'abonner
                                      </Button>
                                    ) : (
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={busy === `unsubscribe:${p.page_id}`}
                                        onClick={() => callAction("unsubscribe", p.page_id, "Désabonné")}
                                      >
                                        Se désabonner
                                      </Button>
                                    )}
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={busy === `toggle_active:${p.page_id}`}
                                      onClick={() => callAction("toggle_active", p.page_id)}
                                    >
                                      {p.is_active ? "Désactiver" : "Activer"}
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={busy === `fetch_forms:${p.page_id}`}
                                      onClick={() => {
                                        callAction("fetch_forms", p.page_id, "Formulaires actualisés");
                                        setExpanded((s) => ({ ...s, [p.id]: true }));
                                      }}
                                    >
                                      {busy === `fetch_forms:${p.page_id}` ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      ) : (
                                        <RefreshCw className="h-3 w-3" />
                                      )}
                                      Formulaires
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="destructive"
                                      disabled={busy === `delete:${p.page_id}`}
                                      onClick={() => {
                                        if (confirm(`Supprimer la page "${p.page_name}" ?`)) {
                                          callAction("delete", p.page_id, "Page supprimée");
                                        }
                                      }}
                                    >
                                      <Trash2 className="h-3 w-3" />
                                    </Button>
                                  </div>
                                </div>

                                {p.forms && p.forms.length > 0 && (
                                  <div>
                                    <button
                                      className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1"
                                      onClick={() => setExpanded((s) => ({ ...s, [p.id]: !s[p.id] }))}
                                    >
                                      {expanded[p.id] ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                                      {p.forms.length} formulaire(s) — associer une offre
                                    </button>
                                    {expanded[p.id] && (
                                      <div className="mt-3 space-y-2">
                                        {p.forms.map((f) => {
                                          const mapping = formOfferMappings.find((m) => m.form_id === f.id);
                                          const currentOfferId = mapping?.offer_id || "";
                                          const isIgnored = ignoredForms.some((m) => m.form_id === f.id);
                                          return (
                                            <div
                                              key={f.id}
                                              className={`flex flex-wrap items-center gap-2 p-2 rounded-md border ${isIgnored ? "bg-destructive/5 border-destructive/30 opacity-75" : "bg-muted/30"}`}
                                            >
                                              <div className="min-w-0 flex-1">
                                                <div className={`text-sm font-medium truncate ${isIgnored ? "line-through text-muted-foreground" : ""}`}>
                                                  {f.name}
                                                </div>
                                                <div className="text-[10px] font-mono text-muted-foreground flex items-center gap-2">
                                                  {f.id}
                                                  {f.status && (
                                                    <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                                                      {f.status}
                                                    </Badge>
                                                  )}
                                                  {isIgnored && (
                                                    <Badge variant="destructive" className="text-[10px] px-1.5 py-0">
                                                      Ignoré
                                                    </Badge>
                                                  )}
                                                </div>
                                              </div>
                                              <div className="flex items-center gap-2 shrink-0">
                                                <Select
                                                  value={currentOfferId || "__none__"}
                                                  onValueChange={(v) =>
                                                    setFormOffer(f.id, f.name, p.page_id, v === "__none__" ? null : v)
                                                  }
                                                  disabled={busy === `map:${f.id}` || isIgnored}
                                                >
                                                  <SelectTrigger className="w-[200px] h-8 text-xs">
                                                    <SelectValue placeholder="Aucune offre" />
                                                  </SelectTrigger>
                                                  <SelectContent>
                                                    <SelectItem value="__none__">— Aucune —</SelectItem>
                                                    {offers.map((o) => (
                                                      <SelectItem key={o.id} value={o.id}>
                                                        {o.name}
                                                      </SelectItem>
                                                    ))}
                                                  </SelectContent>
                                                </Select>
                                                <Button
                                                  size="sm"
                                                  variant={isIgnored ? "outline" : "ghost"}
                                                  className="h-8 text-xs"
                                                  disabled={busy === `ignore:${f.id}`}
                                                  onClick={() => toggleIgnoreForm(f.id, f.name, p.page_id, !isIgnored)}
                                                >
                                                  {busy === `ignore:${f.id}` ? (
                                                    <Loader2 className="h-3 w-3 animate-spin" />
                                                  ) : isIgnored ? (
                                                    "Réactiver"
                                                  ) : (
                                                    "Ignorer"
                                                  )}
                                                </Button>
                                                {busy === `map:${f.id}` && (
                                                  <Loader2 className="h-3 w-3 animate-spin" />
                                                )}
                                              </div>
                                            </div>
                                          );
                                        })}

                                        {offers.length === 0 && (
                                          <p className="text-xs text-muted-foreground">
                                            Aucune offre dans cet espace. Créez d'abord des offres dans la section Offres.
                                          </p>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            ))
                          )}
                        </div>

                        <div className="space-y-2 pt-2">
                          <h3 className="text-sm font-semibold text-muted-foreground flex items-center gap-2">
                            <CreditCard className="h-4 w-4" />
                            Comptes publicitaires Meta ({adAccounts.length})
                          </h3>
                          {adLoading ? (
                            <div className="flex items-center justify-center py-6 text-muted-foreground">
                              <Loader2 className="h-5 w-5 animate-spin" />
                            </div>
                          ) : adAccounts.length === 0 ? (
                            <div className="text-sm text-muted-foreground text-center py-6 border border-dashed rounded-lg">
                              Aucun compte publicitaire attaché à cet espace.
                            </div>
                          ) : (
                            <div className="space-y-2">
                              {adAccounts.map((a) => (
                                <div key={a.id} className="border rounded-lg p-4 bg-card/50">
                                  <div className="flex items-start justify-between gap-3 flex-wrap">
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-2 flex-wrap">
                                        <span className="font-semibold">{a.account_name || a.account_id || a.ad_account_id}</span>
                                        <Badge variant={a.is_active ? "default" : "outline"}>
                                          {a.is_active ? "Actif" : "Désactivé"}
                                        </Badge>
                                        {a.currency && <Badge variant="secondary">{a.currency}</Badge>}
                                      </div>
                                      <p className="text-xs text-muted-foreground mt-1 font-mono truncate">
                                        {a.ad_account_id}{a.business_name ? ` · ${a.business_name}` : ""}
                                      </p>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={adBusy === `toggle_ad_account:${a.ad_account_id}`}
                                        onClick={() => callAdAccount("toggle_ad_account", a.ad_account_id)}
                                      >
                                        {a.is_active ? "Désactiver" : "Activer"}
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="destructive"
                                        disabled={adBusy === `delete_ad_account:${a.ad_account_id}`}
                                        onClick={() => {
                                          if (confirm(`Supprimer le compte publicitaire "${a.account_name}" de cet espace ?`)) {
                                            callAdAccount("delete_ad_account", a.ad_account_id, "Compte publicitaire supprimé");
                                          }
                                        }}
                                      >
                                        <Trash2 className="h-3 w-3" />
                                      </Button>
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </CardContent>
                    </Card>
            </>
          )}

          {view === "whatsapp" && (
            <WhatsAppQrCard
              workspaceId={workspaceId}
              onSessionChanged={(next) => setWaSession(next)}
            />
          )}

          {view === "capi" && <MetaCapiSection />}
          {view === "email" && <WorkspaceSmtpSection />}
          {view === "api-keys" && <LandingApiKeysSection />}

          {view === "advanced" && (
            <>
                    {/* ============== ADMIN WEBHOOK REFERENCE ============== */}
                    <Card>
                      <CardHeader>
                        <CardTitle className="text-base">Référence webhook Facebook (avancé)</CardTitle>
                      </CardHeader>
                      <CardContent className="space-y-3">
                        <div className="space-y-2">
                          <Label className="text-xs">Callback URL</Label>
                          <div className="flex gap-2">
                            <Input value={WEBHOOK_URL} readOnly className="font-mono text-xs" />
                            <Button size="icon" variant="outline" onClick={() => copyText(WEBHOOK_URL, "URL")}>
                              <Copy className="h-3 w-3" />
                            </Button>
                          </div>
                        </div>
                        <a
                          href="https://developers.facebook.com/apps/"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                        >
                          Ouvrir Meta for Developers <ExternalLink className="h-3 w-3" />
                        </a>
                      </CardContent>
                    </Card>
            </>
          )}
        </div>
      )}

              <MetaOAuthPicker
                sessionId={pickerSession}
                workspaceName={currentWorkspace?.company_name}
                onClose={() => setPickerSession(null)}
                onAttached={() => {
                  setPickerSession(null);
                  loadPages();
                  loadAdAccounts();
                }}
              />
    </div>
  );
}
