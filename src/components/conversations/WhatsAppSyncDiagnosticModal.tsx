import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import { supabase } from '@/integrations/supabase/client';
import { useCurrentWorkspaceId } from '@/hooks/useWorkspaces';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  History,
  Info,
  Loader2,
  MessageSquare,
  Phone,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  UserCheck,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { toast } from 'sonner';

export interface SyncLogEntry {
  id: string;
  ts: string;
  level: 'info' | 'warn' | 'error' | 'success';
  category: 'socket' | 'history' | 'inbound' | 'outbound' | 'lid' | 'lead' | 'storage';
  message: string;
  details?: Record<string, unknown>;
}

export interface SyncStats {
  historyMessagesReceived: number;
  historyContactsReceived: number;
  historyChatsReceived: number;
  liveMessagesReceived: number;
  messagesSaved: number;
  leadsCreated: number;
  duplicatesSkipped: number;
  pendingLidCount: number;
  unresolvedLidDropped: number;
  knownLidMappingsCount?: number;
  lastEventAt: string | null;
}

export interface SessionInfo {
  instanceName: string;
  status: 'connected' | 'connecting' | 'disconnected' | string;
  socketReady: boolean;
  connectedPhone: string | null;
  profileName: string | null;
  lastError: string | null;
  pendingLidCount: number;
  knownLidMappingsCount: number;
}

interface WhatsAppSyncDiagnosticModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function WhatsAppSyncDiagnosticModal({ open, onOpenChange }: WhatsAppSyncDiagnosticModalProps) {
  const wsId = useCurrentWorkspaceId();
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [stats, setStats] = useState<SyncStats | null>(null);
  const [logs, setLogs] = useState<SyncLogEntry[]>([]);
  const [search, setSearch] = useState('');
  const [levelFilter, setLevelFilter] = useState<'all' | 'error' | 'warn' | 'success' | 'info'>('all');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);

  const fetchDiagnostics = useCallback(async (quiet = false) => {
    if (!open) return;
    if (!quiet) setLoading(true);
    try {
      const {
        data: { session: authSession },
      } = await supabase.auth.getSession();
      const token = authSession?.access_token;
      if (!token) return;

      const qs = wsId ? `?workspace_id=${encodeURIComponent(wsId)}` : '';
      const resp = await fetch(`/api/wa/diagnostics${qs}`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }

      const data = await resp.json();
      if (data.ok) {
        setSession(data.session || null);
        setStats(data.stats || null);
        setLogs(Array.isArray(data.logs) ? data.logs : []);
      }
    } catch (err) {
      if (!quiet) {
        console.error('[WhatsAppSyncDiagnostic] Fetch error:', err);
      }
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [open, wsId]);

  useEffect(() => {
    if (open) {
      fetchDiagnostics();
    }
  }, [open, fetchDiagnostics]);

  // Auto-refresh poll every 3 seconds while open
  useEffect(() => {
    if (!open || !autoRefresh) return;
    const interval = setInterval(() => {
      fetchDiagnostics(true);
    }, 3000);
    return () => clearInterval(interval);
  }, [open, autoRefresh, fetchDiagnostics]);

  const handleClearLogs = async () => {
    setActionBusy('clear');
    try {
      const {
        data: { session: authSession },
      } = await supabase.auth.getSession();
      const token = authSession?.access_token;
      if (!token) throw new Error('Session expirée');

      const resp = await fetch('/api/wa/diagnostics/clear', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ workspace_id: wsId }),
      });
      if (!resp.ok) throw new Error('Échec réinitialisation');
      toast.success('Journal vidé');
      fetchDiagnostics(true);
    } catch (e: any) {
      toast.error('Erreur', { description: e?.message });
    } finally {
      setActionBusy(null);
    }
  };

  const handleReconnect = async () => {
    setActionBusy('reconnect');
    try {
      const {
        data: { session: authSession },
      } = await supabase.auth.getSession();
      const token = authSession?.access_token;
      if (!token) throw new Error('Session expirée');

      const resp = await fetch('/api/wa/diagnostics/reconnect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ workspace_id: wsId }),
      });
      if (!resp.ok) throw new Error('Échec reconnexion');
      toast.success('Reconnexion initiée');
      fetchDiagnostics(true);
    } catch (e: any) {
      toast.error('Erreur de reconnexion', { description: e?.message });
    } finally {
      setActionBusy(null);
    }
  };

  const filteredLogs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((entry) => {
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
      if (q) {
        const text = `${entry.message} ${entry.category} ${entry.level}`.toLowerCase();
        if (!text.includes(q)) return false;
      }
      return true;
    });
  }, [logs, search, levelFilter]);

  const getCategoryBadge = (cat: SyncLogEntry['category']) => {
    switch (cat) {
      case 'socket':
        return <Badge variant="outline" className="border-purple-500/30 text-purple-400 bg-purple-500/10 text-[10px]">Socket / QR</Badge>;
      case 'history':
        return <Badge variant="outline" className="border-cyan-500/30 text-cyan-400 bg-cyan-500/10 text-[10px]">Historique</Badge>;
      case 'inbound':
        return <Badge variant="outline" className="border-emerald-500/30 text-emerald-400 bg-emerald-500/10 text-[10px]">Message entrant</Badge>;
      case 'outbound':
        return <Badge variant="outline" className="border-blue-500/30 text-blue-400 bg-blue-500/10 text-[10px]">Message sortant</Badge>;
      case 'lid':
        return <Badge variant="outline" className="border-amber-500/30 text-amber-400 bg-amber-500/10 text-[10px]">Résolution @LID</Badge>;
      case 'lead':
        return <Badge variant="outline" className="border-green-500/30 text-green-400 bg-green-500/10 text-[10px]">Fiche Lead</Badge>;
      case 'storage':
        return <Badge variant="outline" className="border-indigo-500/30 text-indigo-400 bg-indigo-500/10 text-[10px]">Base CRM</Badge>;
      default:
        return <Badge variant="outline" className="text-[10px]">Général</Badge>;
    }
  };

  const getLevelIcon = (lvl: SyncLogEntry['level']) => {
    switch (lvl) {
      case 'error':
        return <AlertCircle className="h-3.5 w-3.5 text-destructive shrink-0 mt-0.5" />;
      case 'warn':
        return <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />;
      case 'success':
        return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0 mt-0.5" />;
      case 'info':
      default:
        return <Info className="h-3.5 w-3.5 text-muted-foreground shrink-0 mt-0.5" />;
    }
  };

  const isConnected = session?.status === 'connected';
  const isConnecting = session?.status === 'connecting';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] flex flex-col p-0 gap-0 overflow-hidden bg-card border-border">
        {/* Header */}
        <DialogHeader className="p-4 sm:p-5 border-b border-border bg-card/60">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-lg bg-primary/10 text-primary">
                <Activity className="h-5 w-5" />
              </div>
              <div>
                <DialogTitle className="text-base sm:text-lg font-semibold flex items-center gap-2">
                  Diagnostic WhatsApp & Synchronisation
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground">
                  Surveillance en temps réel de la connexion WebSocket, de l&apos;historique et de la réception des messages.
                </DialogDescription>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                variant={autoRefresh ? 'secondary' : 'outline'}
                size="sm"
                onClick={() => setAutoRefresh(!autoRefresh)}
                className="h-8 text-xs gap-1.5"
                title={autoRefresh ? 'Désactiver le rafraîchissement auto' : 'Activer le rafraîchissement auto (3s)'}
              >
                <span className={`h-2 w-2 rounded-full ${autoRefresh ? 'bg-emerald-500 animate-pulse' : 'bg-muted-foreground'}`} />
                <span className="hidden sm:inline">{autoRefresh ? 'Direct (3s)' : 'En pause'}</span>
              </Button>
              <Button
                variant="outline"
                size="icon"
                onClick={() => fetchDiagnostics()}
                disabled={loading}
                className="h-8 w-8"
                title="Actualiser immédiatement"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              </Button>
            </div>
          </div>
        </DialogHeader>

        {/* Content Area */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs sm:text-sm">
          {/* Status summary banner */}
          <Card className="border border-border/80 bg-background/50">
            <CardContent className="p-3 sm:p-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center">
                <div className="flex items-center gap-3">
                  <div
                    className={`h-10 w-10 rounded-full flex items-center justify-center shrink-0 ${
                      isConnected
                        ? 'bg-emerald-500/15 text-emerald-500'
                        : isConnecting
                        ? 'bg-amber-500/15 text-amber-500 animate-pulse'
                        : 'bg-destructive/15 text-destructive'
                    }`}
                  >
                    {isConnected ? (
                      <Wifi className="h-5 w-5" />
                    ) : isConnecting ? (
                      <RefreshCw className="h-5 w-5 animate-spin" />
                    ) : (
                      <WifiOff className="h-5 w-5" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="text-[11px] text-muted-foreground">État WebSocket Baileys</div>
                    <div className="font-semibold flex items-center gap-1.5 truncate">
                      {isConnected ? (
                        <>
                          <span className="h-2 w-2 rounded-full bg-emerald-500 shrink-0" />
                          <span>Connecté & Prêt</span>
                        </>
                      ) : isConnecting ? (
                        <>
                          <span className="h-2 w-2 rounded-full bg-amber-500 shrink-0" />
                          <span>Connexion / Scan QR</span>
                        </>
                      ) : (
                        <>
                          <span className="h-2 w-2 rounded-full bg-destructive shrink-0" />
                          <span>Déconnecté</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2.5 sm:border-l sm:border-border sm:pl-3">
                  <Phone className="h-4 w-4 text-muted-foreground shrink-0" />
                  <div className="min-w-0">
                    <div className="text-[11px] text-muted-foreground">Numéro connecté</div>
                    <div className="font-mono font-medium truncate">
                      {session?.connectedPhone || 'Aucun numéro jumelé'}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between sm:border-l sm:border-border sm:pl-3">
                  <div className="min-w-0">
                    <div className="text-[11px] text-muted-foreground">Profil WhatsApp</div>
                    <div className="font-medium truncate">
                      {session?.profileName || 'Compte personnel / Business'}
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleReconnect}
                    disabled={actionBusy === 'reconnect'}
                    className="h-7 text-xs ml-2 shrink-0"
                  >
                    {actionBusy === 'reconnect' ? (
                      <Loader2 className="h-3 w-3 animate-spin mr-1" />
                    ) : (
                      <RefreshCw className="h-3 w-3 mr-1" />
                    )}
                    Re-sync
                  </Button>
                </div>
              </div>

              {session?.lastError && (
                <div className="mt-3 p-2.5 rounded-lg bg-destructive/10 border border-destructive/30 text-destructive text-xs flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span className="truncate">Dernière erreur enregistrée : {session.lastError}</span>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Sync Stats Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div className="p-2.5 rounded-lg border border-border bg-card/60 flex flex-col justify-between">
              <span className="text-[11px] text-muted-foreground flex items-center gap-1">
                <Database className="h-3 w-3 text-emerald-400" />
                Messages importés
              </span>
              <span className="text-lg font-semibold text-emerald-400 mt-1">
                {stats?.messagesSaved ?? 0}
              </span>
            </div>

            <div className="p-2.5 rounded-lg border border-border bg-card/60 flex flex-col justify-between">
              <span className="text-[11px] text-muted-foreground flex items-center gap-1">
                <UserCheck className="h-3 w-3 text-cyan-400" />
                Leads créés auto
              </span>
              <span className="text-lg font-semibold text-cyan-400 mt-1">
                {stats?.leadsCreated ?? 0}
              </span>
            </div>

            <div className="p-2.5 rounded-lg border border-border bg-card/60 flex flex-col justify-between">
              <span className="text-[11px] text-muted-foreground flex items-center gap-1">
                <History className="h-3 w-3 text-purple-400" />
                Reçus (Historique)
              </span>
              <span className="text-lg font-semibold text-purple-400 mt-1">
                {stats?.historyMessagesReceived ?? 0}
              </span>
            </div>

            <div className="p-2.5 rounded-lg border border-border bg-card/60 flex flex-col justify-between">
              <span className="text-[11px] text-muted-foreground flex items-center gap-1">
                <MessageSquare className="h-3 w-3 text-blue-400" />
                Reçus en direct
              </span>
              <span className="text-lg font-semibold text-blue-400 mt-1">
                {stats?.liveMessagesReceived ?? 0}
              </span>
            </div>
          </div>

          {/* Secondary stats row: Pending @Lid & Duplicates */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
            <div className="flex items-center gap-3">
              <span>
                En attente @LID :{' '}
                <strong className={session?.pendingLidCount ? 'text-amber-400 font-semibold' : 'text-foreground'}>
                  {session?.pendingLidCount ?? 0}
                </strong>
              </span>
              <span>·</span>
              <span>
                Correspondances @LID connues :{' '}
                <strong className="text-foreground">{session?.knownLidMappingsCount ?? 0}</strong>
              </span>
              <span>·</span>
              <span>
                Doublons ignorés :{' '}
                <strong className="text-foreground">{stats?.duplicatesSkipped ?? 0}</strong>
              </span>
            </div>

            <button
              onClick={() => setShowHelp(!showHelp)}
              className="text-primary hover:underline flex items-center gap-1 text-[11px]"
            >
              <Sparkles className="h-3 w-3" />
              Pourquoi mes messages ne remontent pas ?
            </button>
          </div>

          {/* Collapsible Explanations */}
          {showHelp && (
            <Card className="border border-primary/20 bg-primary/5 text-xs p-3.5 space-y-2 text-muted-foreground">
              <div className="font-semibold text-primary flex items-center gap-1.5">
                <Info className="h-4 w-4" /> Comprendre la synchronisation WhatsApp Business
              </div>
              <ul className="list-disc list-inside space-y-1">
                <li>
                  <strong className="text-foreground">Synchronisation initiale de l&apos;historique :</strong> Lors de la première connexion QR, WhatsApp Business sur votre téléphone affiche une synchronisation active. Les messages et contacts sont envoyés par paquets successifs.
                </li>
                <li>
                  <strong className="text-foreground">Conversations existantes :</strong> Dès qu&apos;un message d&apos;une conversation existante est reçu (qu&apos;il vienne du contact ou qu&apos;il ait été envoyé par vous), le CRM crée automatiquement la fiche Lead et affiche la discussion dans la vue Conversations.
                </li>
                <li>
                  <strong className="text-foreground">Identifiants temporaires (@lid) :</strong> WhatsApp chiffre parfois le numéro sous un identifiant interne masqué (@lid). Dès que votre téléphone échange les coordonnées complètes, les messages en attente sont immédiatement traités et importés.
                </li>
              </ul>
            </Card>
          )}

          {/* Logs Section */}
          <div className="space-y-2">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-medium text-xs text-muted-foreground">Filtre niveau :</span>
                {(['all', 'error', 'warn', 'success', 'info'] as const).map((lvl) => (
                  <Button
                    key={lvl}
                    variant={levelFilter === lvl ? 'secondary' : 'ghost'}
                    size="sm"
                    onClick={() => setLevelFilter(lvl)}
                    className="h-6 text-[11px] px-2 py-0"
                  >
                    {lvl === 'all' && 'Tous'}
                    {lvl === 'error' && 'Erreurs'}
                    {lvl === 'warn' && 'Alertes'}
                    {lvl === 'success' && 'Succès'}
                    {lvl === 'info' && 'Info'}
                  </Button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <div className="relative">
                  <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-muted-foreground" />
                  <Input
                    placeholder="Filtrer les événements…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="h-7 pl-7 text-xs w-44"
                  />
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleClearLogs}
                  disabled={actionBusy === 'clear' || logs.length === 0}
                  className="h-7 text-xs text-muted-foreground hover:text-destructive gap-1"
                >
                  <Trash2 className="h-3 w-3" />
                  <span className="hidden sm:inline">Vider</span>
                </Button>
              </div>
            </div>

            {/* Log Stream Box */}
            <div className="rounded-lg border border-border bg-black/40 font-mono text-[11px] p-2 h-64 overflow-y-auto space-y-1.5 select-text">
              {filteredLogs.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-muted-foreground text-xs py-8 gap-1">
                  <Activity className="h-5 w-5 opacity-40" />
                  <span>Aucun événement enregistré pour l&apos;instant</span>
                  <span className="text-[10px] opacity-70">
                    Les nouveaux événements (connexion, messages reçus, résolution @lid) apparaîtront ici en direct.
                  </span>
                </div>
              ) : (
                filteredLogs.map((entry) => {
                  const isExpanded = expandedLogId === entry.id;
                  const time = new Date(entry.ts).toLocaleTimeString();
                  return (
                    <div
                      key={entry.id}
                      className={`p-1.5 rounded transition-colors ${
                        entry.level === 'error'
                          ? 'bg-destructive/10 border-l-2 border-destructive'
                          : entry.level === 'warn'
                          ? 'bg-amber-500/10 border-l-2 border-amber-500'
                          : entry.level === 'success'
                          ? 'bg-emerald-500/5 border-l-2 border-emerald-500'
                          : 'hover:bg-white/5 border-l-2 border-transparent'
                      }`}
                    >
                      <div className="flex items-start gap-2">
                        {getLevelIcon(entry.level)}
                        <span className="text-muted-foreground shrink-0 text-[10px] mt-0.5">{time}</span>
                        {getCategoryBadge(entry.category)}
                        <span className="flex-1 break-words leading-tight">{entry.message}</span>
                        {entry.details && (
                          <button
                            onClick={() => setExpandedLogId(isExpanded ? null : entry.id)}
                            className="text-muted-foreground hover:text-foreground text-[10px] shrink-0"
                          >
                            {isExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                          </button>
                        )}
                      </div>
                      {isExpanded && entry.details && (
                        <pre className="mt-1.5 p-2 rounded bg-black/60 text-[10px] text-muted-foreground overflow-x-auto">
                          {JSON.stringify(entry.details, null, 2)}
                        </pre>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="p-3 sm:p-4 border-t border-border bg-card/60 flex items-center justify-between text-xs">
          <span className="text-muted-foreground">
            {logs.length} événement(s) en mémoire
          </span>
          <Button variant="default" size="sm" onClick={() => onOpenChange(false)}>
            Fermer
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
