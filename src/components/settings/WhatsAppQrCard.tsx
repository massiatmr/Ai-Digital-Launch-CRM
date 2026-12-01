import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import {
  CheckCircle2,
  Loader2,
  MessageCircle,
  Phone,
  PowerOff,
  QrCode,
  RefreshCw,
  Send,
  Smartphone,
  AlertTriangle,
} from "lucide-react";

export interface WhatsAppQrSession {
  id: string;
  provider?: string;
  instance_name: string | null;
  connection_status: "disconnected" | "connecting" | "connected" | string;
  qr_code: string | null;
  qr_updated_at: string | null;
  connected_phone: string | null;
  display_phone_number: string | null;
  profile_name: string | null;
  verified_name: string | null;
  last_error: string | null;
  is_active: boolean;
}

interface Props {
  workspaceId: string | null;
  onSessionChanged?: (session: WhatsAppQrSession | null) => void;
}

function normalizeQrSrc(raw: string | null | undefined): string | null {
  const s = (raw || "").trim();
  if (!s) return null;
  if (s.startsWith("data:image/")) return s;
  if (/^[A-Za-z0-9+/=\r\n]+$/.test(s) && s.length > 64) {
    return `data:image/png;base64,${s.replace(/\s+/g, "")}`;
  }
  return s;
}

export function WhatsAppQrCard({ workspaceId, onSessionChanged }: Props) {
  const qc = useQueryClient();
  const [session, setSession] = useState<WhatsAppQrSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [testTo, setTestTo] = useState("");
  const [testText, setTestText] = useState("Bonjour, ceci est un message test depuis mon CRM.");
  const [secondsElapsed, setSecondsElapsed] = useState(0);

  const [embeddedMode, setEmbeddedMode] = useState(true);

  const callEmbedded = useCallback(
    async (action: string, extra: Record<string, unknown> = {}) => {
      const { data: { session: authSession } } = await supabase.auth.getSession();
      const token = authSession?.access_token;
      if (!token) throw new Error("Session expirée — reconnectez-vous.");

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      };

      let url = "";
      let method: "GET" | "POST" = "POST";
      let body: string | undefined;

      if (action === "get_session" || action === "check_status") {
        method = "GET";
        const qs = new URLSearchParams();
        if (workspaceId) qs.set("workspace_id", workspaceId);
        if (extra.refresh) qs.set("refresh", "1");
        url = `/api/wa/session/status${qs.toString() ? `?${qs}` : ""}`;
      } else if (action === "connect" || action === "refresh_qr") {
        url = "/api/wa/session/connect";
        body = JSON.stringify({ workspace_id: workspaceId, refresh: action === "refresh_qr" });
      } else if (action === "disconnect") {
        url = "/api/wa/session/disconnect";
        body = JSON.stringify({ workspace_id: workspaceId });
      } else if (action === "test_send") {
        url = "/api/wa/session/test-send";
        body = JSON.stringify({ workspace_id: workspaceId, to: extra.to, text: extra.text });
      } else {
        throw new Error(`Action non supportée en mode intégré : ${action}`);
      }

      const resp = await fetch(url, { method, headers, ...(body ? { body } : {}) });
      const parsed = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        if (action === "get_session") {
          return { config: { id: "embedded-default", provider: "embedded", connection_status: "disconnected", qr_code: null } };
        }
        throw new Error(parsed?.error || `Erreur serveur intégré (${resp.status})`);
      }
      setEmbeddedMode(true);
      return parsed;
    },
    [workspaceId],
  );

  const invokeManage = useCallback(
    async (action: string, extra: Record<string, unknown> = {}) => {
      setEmbeddedMode(true);
      return await callEmbedded(action, extra);
    },
    [callEmbedded],
  );

  const syncSession = useCallback(
    (next: WhatsAppQrSession | null) => {
      setSession(next);
      if (next?.provider === "embedded") setEmbeddedMode(true);
      onSessionChanged?.(next);
    },
    [onSessionChanged],
  );

  const loadSession = useCallback(
    async (refresh = false) => {
      try {
        const data = await invokeManage("get_session", { refresh });
        syncSession((data?.config as WhatsAppQrSession) || null);
      } catch (err) {
        toast.error("Chargement WhatsApp impossible", {
          description: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setLoading(false);
      }
    },
    [invokeManage, syncSession],
  );

  useEffect(() => {
    setLoading(true);
    loadSession(true);
  }, [workspaceId]);

  // Realtime subscription on whatsapp_config for instant QR -> connected transition
  useEffect(() => {
    if (!workspaceId) return;
    const channel = supabase
      .channel(`wa-qr-session-${workspaceId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "whatsapp_config",
          filter: `workspace_id=eq.${workspaceId}`,
        },
        (payload) => {
          if (payload.eventType === "DELETE") {
            syncSession(null);
            return;
          }
          const row = payload.new as WhatsAppQrSession;
          if (row) {
            syncSession(row);
          }
        },
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [workspaceId, syncSession]);

  // Poll status every 3s while connecting so even without webhook push it transitions fast
  useEffect(() => {
    if (session?.connection_status !== "connecting") {
      setSecondsElapsed(0);
      return;
    }

    const pollTimer = setInterval(async () => {
      try {
        const data = await invokeManage("check_status");
        const next = (data?.config as WhatsAppQrSession) || null;
        if (next && next.connection_status !== session.connection_status) {
          syncSession(next);
          if (next.connection_status === "connected") {
            toast.success("WhatsApp connecté", {
              description: next.connected_phone || next.display_phone_number || "Session prête",
            });
          }
        }
      } catch {
        // silent background poll
      }
    }, 3000);

    const tickTimer = setInterval(() => {
      if (session?.qr_updated_at) {
        const sec = Math.max(
          0,
          Math.floor((Date.now() - new Date(session.qr_updated_at).getTime()) / 1000),
        );
        setSecondsElapsed(sec);
      } else {
        setSecondsElapsed((s) => s + 1);
      }
    }, 1000);

    return () => {
      clearInterval(pollTimer);
      clearInterval(tickTimer);
    };
  }, [session?.connection_status, session?.qr_updated_at, invokeManage, syncSession]);

  const handleConnect = async (action: "connect" | "refresh_qr" = "connect") => {
    setBusy(action);
    try {
      const data = await invokeManage(action);
      const next = (data?.config as WhatsAppQrSession) || null;
      syncSession(next);
      qc.invalidateQueries({ queryKey: ["wa-session-status"] });
      if (next?.connection_status === "connected") {
        toast.success("WhatsApp déjà connecté");
      } else if (next?.qr_code) {
        toast.info("QR code prêt — scannez-le depuis WhatsApp sur votre téléphone");
      }
    } catch (err) {
      toast.error("Connexion impossible", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(null);
    }
  };

  const handleCheckStatus = async () => {
    setBusy("check_status");
    try {
      const data = await invokeManage("check_status");
      const next = (data?.config as WhatsAppQrSession) || null;
      syncSession(next);
      qc.invalidateQueries({ queryKey: ["wa-session-status"] });
      toast.success(
        next?.connection_status === "connected"
          ? "Session WhatsApp active"
          : "Statut mis à jour",
      );
    } catch (err) {
      toast.error("Vérification échouée", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnect = async () => {
    if (!confirm("Déconnecter la session WhatsApp de cet espace de travail ?")) return;
    setBusy("disconnect");
    try {
      const data = await invokeManage("disconnect");
      syncSession((data?.config as WhatsAppQrSession) || null);
      qc.invalidateQueries({ queryKey: ["wa-session-status"] });
      toast.success("WhatsApp déconnecté");
    } catch (err) {
      toast.error("Déconnexion échouée", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(null);
    }
  };

  const handleTestSend = async () => {
    if (!testTo.trim() || !testText.trim()) return;
    setBusy("test_send");
    try {
      await invokeManage("test_send", {
        to: testTo.trim(),
        text: testText.trim(),
      });
      qc.invalidateQueries({ queryKey: ["wa-inbox"] });
      qc.invalidateQueries({ queryKey: ["wa-messages"] });
      toast.success("Message test envoyé");
    } catch (err) {
      qc.invalidateQueries({ queryKey: ["wa-session-status"] });
      toast.error("Échec de l'envoi test", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(null);
    }
  };

  const status = session?.connection_status || "disconnected";
  const qrSrc = normalizeQrSrc(session?.qr_code);
  const phoneDisplay = session?.connected_phone || session?.display_phone_number || "";
  const profileDisplay = session?.profile_name || session?.verified_name || "";

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="h-10 w-10 rounded-lg bg-[#25D366]/10 flex items-center justify-center shrink-0">
              <MessageCircle className="h-5 w-5 text-[#25D366]" />
            </div>
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2 flex-wrap">
                <span>Connexion WhatsApp par QR code</span>
                {status === "connected" && (
                  <Badge className="bg-emerald-500/15 text-emerald-500 border-emerald-500/30 hover:bg-emerald-500/15">
                    <CheckCircle2 className="h-3 w-3 mr-1" />
                    Connecté
                  </Badge>
                )}
                {status === "connecting" && (
                  <Badge variant="secondary" className="text-amber-500 border-amber-500/30">
                    <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                    En attente de scan
                  </Badge>
                )}
                {status === "disconnected" && (
                  <Badge variant="outline" className="text-muted-foreground">
                    Déconnecté
                  </Badge>
                )}
              </CardTitle>
              <CardDescription>
                Reliez directement le WhatsApp de cet espace en scannant le QR code — sans API Cloud Meta ni templates obligatoires.
                {embeddedMode ? " (Serveur intégré actif — aucun serveur externe requis.)" : ""}
              </CardDescription>
            </div>
          </div>
          {session?.instance_name && (
            <span className="text-xs font-mono text-muted-foreground">
              Instance : {session.instance_name}
            </span>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-5">
        {loading ? (
          <div className="flex items-center justify-center py-10 text-muted-foreground gap-2 text-sm">
            <Loader2 className="h-5 w-5 animate-spin" />
            Vérification de la session WhatsApp…
          </div>
        ) : (
          <>
            {session?.last_error && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{session.last_error}</span>
              </div>
            )}

            {status === "disconnected" && (
              <div className="rounded-xl border border-dashed p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 bg-muted/20">
                <div className="space-y-1.5">
                  <p className="text-sm font-medium flex items-center gap-2">
                    <Smartphone className="h-4 w-4 text-muted-foreground" />
                    Aucun appareil WhatsApp connecté
                  </p>
                  <p className="text-xs text-muted-foreground max-w-xl">
                    Ouvrez WhatsApp sur votre téléphone → Appareils connectés → Connecter un appareil, puis scannez le QR code généré.
                  </p>
                </div>
                <Button
                  onClick={() => handleConnect("connect")}
                  disabled={busy !== null}
                  className="shrink-0 whitespace-nowrap"
                >
                  {busy === "connect" ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <QrCode className="h-4 w-4" />
                  )}
                  Connecter WhatsApp
                </Button>
              </div>
            )}

            {status === "connecting" && (
              <div className="rounded-xl border p-5 bg-card/60 flex flex-col md:flex-row items-center gap-6">
                <div className="rounded-xl bg-white p-3 border shadow-sm shrink-0 flex items-center justify-center w-56 h-56">
                  {qrSrc ? (
                    <img
                      src={qrSrc}
                      alt="QR Code WhatsApp"
                      className="w-full h-full object-contain"
                    />
                  ) : (
                    <div className="flex flex-col items-center gap-2 text-slate-500 text-xs text-center px-3">
                      <Loader2 className="h-6 w-6 animate-spin" />
                      Génération du QR code…
                    </div>
                  )}
                </div>

                <div className="flex-1 space-y-4">
                  <div className="space-y-1.5">
                    <h4 className="text-sm font-semibold">Scannez ce QR code avec WhatsApp</h4>
                    <ol className="text-xs text-muted-foreground space-y-1 list-decimal list-inside">
                      <li>Ouvrez WhatsApp sur votre téléphone</li>
                      <li>Allez dans Réglages / Menu → Appareils connectés</li>
                      <li>Appuyez sur « Connecter un appareil » et visez ce code</li>
                    </ol>
                  </div>

                  <div className="text-xs text-muted-foreground tabular-nums">
                    Actualisation automatique active ({secondsElapsed}s depuis génération)
                    {secondsElapsed >= 28 ? " — pensez à rafraîchir le QR si expiré." : ""}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => handleConnect("refresh_qr")}
                      disabled={busy !== null}
                    >
                      {busy === "refresh_qr" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5" />
                      )}
                      Rafraîchir le QR
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={handleCheckStatus}
                      disabled={busy !== null}
                    >
                      {busy === "check_status" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      Vérifier le statut
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={handleDisconnect}
                      disabled={busy !== null}
                    >
                      Annuler
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {status === "connected" && (
              <div className="space-y-4">
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="h-10 w-10 rounded-full bg-emerald-500/15 flex items-center justify-center shrink-0">
                      <Phone className="h-4 w-4 text-emerald-500" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-sm">
                          {profileDisplay || "Compte WhatsApp connecté"}
                        </span>
                        {phoneDisplay && (
                          <Badge variant="outline" className="font-mono text-xs tabular-nums">
                            {phoneDisplay}
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Envoi et réception en temps réel actifs (texte libre, vocaux et pièces jointes).
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={handleCheckStatus}
                      disabled={busy !== null}
                    >
                      {busy === "check_status" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5" />
                      )}
                      Vérifier
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={handleDisconnect}
                      disabled={busy !== null}
                    >
                      {busy === "disconnect" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <PowerOff className="h-3.5 w-3.5" />
                      )}
                      Déconnecter
                    </Button>
                  </div>
                </div>

                {/* Test send (texte libre) */}
                <div className="rounded-lg border p-4 space-y-3">
                  <Label className="text-sm font-semibold">
                    Envoyer un message test {phoneDisplay ? `depuis ${phoneDisplay}` : ""}
                  </Label>
                  <div className="grid gap-2 sm:grid-cols-[220px_1fr_auto]">
                    <Input
                      placeholder="33612345678"
                      value={testTo}
                      onChange={(e) => setTestTo(e.target.value)}
                      className="font-mono text-sm"
                    />
                    <Input
                      placeholder="Message texte libre"
                      value={testText}
                      onChange={(e) => setTestText(e.target.value)}
                      className="text-sm"
                    />
                    <Button
                      onClick={handleTestSend}
                      disabled={busy !== null || !testTo.trim() || !testText.trim()}
                      className="whitespace-nowrap shrink-0"
                    >
                      {busy === "test_send" ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Send className="h-4 w-4" />
                      )}
                      Envoyer
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
