import { useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  AlertCircle,
  AlertTriangle,
  CalendarCheck,
  CheckCircle2,
  Clock,
  Globe,
  KeyRound,
  Loader2,
  Mail,
  RefreshCw,
  ShieldCheck,
  Unlink,
} from 'lucide-react';
import { format } from 'date-fns';
import { fr } from 'date-fns/locale';

export interface GoogleCalendarStatusData {
  ok: boolean;
  connected: boolean;
  liveStatus: 'verified' | 'error' | 'unknown' | 'disconnected';
  liveMessage: string;
  edgeFreeBusySynced?: boolean | null;
  checkedAt?: string;
  canManage: boolean;
  googleCalendarInfo?: {
    id: string;
    summary: string;
    timeZone?: string;
    accessRole?: string;
  } | null;
  account?: {
    id: string;
    displayName: string | null;
    calendarId: string;
    isPrimary: boolean;
    syncFreebusy: boolean;
    expiresAt: string | null;
    lastSyncedAt: string | null;
    updatedAt: string | null;
    createdAt: string | null;
    hasRefreshToken: boolean;
    scopes: string | null;
    source: string | null;
  } | null;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: GoogleCalendarStatusData | null;
  checking: boolean;
  onVerifyNow: () => Promise<void>;
  onReconnect: () => Promise<void>;
  onDisconnect: () => Promise<void>;
}

function formatDateTimeFr(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return format(d, "dd MMM yyyy 'à' HH:mm", { locale: fr });
}

export function GoogleCalendarStatusDialog({
  open,
  onOpenChange,
  status,
  checking,
  onVerifyNow,
  onReconnect,
  onDisconnect,
}: Props) {
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [busyAction, setBusyAction] = useState<'verify' | 'reconnect' | 'disconnect' | null>(null);

  const handleVerify = async () => {
    setBusyAction('verify');
    try {
      await onVerifyNow();
    } finally {
      setBusyAction(null);
    }
  };

  const handleReconnect = async () => {
    setBusyAction('reconnect');
    try {
      await onReconnect();
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisconnect = async () => {
    setBusyAction('disconnect');
    try {
      await onDisconnect();
      setConfirmDisconnect(false);
      onOpenChange(false);
    } finally {
      setBusyAction(null);
    }
  };

  const isVerified = status?.connected && status?.liveStatus === 'verified';
  const isError = status?.connected && status?.liveStatus === 'error';
  const isDisconnected = !status?.connected;

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) setConfirmDisconnect(false);
        onOpenChange(v);
      }}
    >
      <DialogContent className="max-w-lg p-0 overflow-hidden bg-card border-border">
        <DialogHeader className="p-4 sm:p-5 border-b border-border bg-card/60">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div
                className={`p-2 rounded-lg ${
                  isVerified
                    ? 'bg-green-500/15 text-green-400'
                    : isError
                    ? 'bg-amber-500/15 text-amber-400'
                    : 'bg-primary/10 text-primary'
                }`}
              >
                <CalendarCheck className="h-5 w-5" />
              </div>
              <div>
                <DialogTitle className="text-base font-semibold">
                  État Google Calendar
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground">
                  Vérification en direct de la liaison avec votre agenda Google.
                </DialogDescription>
              </div>
            </div>

            <Button
              variant="outline"
              size="sm"
              onClick={handleVerify}
              disabled={checking || busyAction !== null}
              className="h-8 text-xs gap-1.5 shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${checking || busyAction === 'verify' ? 'animate-spin' : ''}`} />
              Tester
            </Button>
          </div>
        </DialogHeader>

        <div className="p-4 sm:p-5 space-y-4 text-xs sm:text-sm">
          {/* Live verification status banner */}
          <Card
            className={`border ${
              isVerified
                ? 'border-green-500/30 bg-green-500/10'
                : isError
                ? 'border-amber-500/40 bg-amber-500/10'
                : 'border-border bg-background/40'
            }`}
          >
            <CardContent className="p-3.5 flex items-start gap-3">
              {checking && !status ? (
                <Loader2 className="h-5 w-5 animate-spin text-primary shrink-0 mt-0.5" />
              ) : isVerified ? (
                <CheckCircle2 className="h-5 w-5 text-green-400 shrink-0 mt-0.5" />
              ) : isError ? (
                <AlertTriangle className="h-5 w-5 text-amber-400 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="h-5 w-5 text-muted-foreground shrink-0 mt-0.5" />
              )}

              <div className="space-y-1 min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-semibold text-foreground">
                    {checking && !status
                      ? 'Vérification en cours…'
                      : isVerified
                      ? 'Connecté et opérationnel'
                      : isError
                      ? 'Liaison en erreur / à reconnecter'
                      : 'Non connecté'}
                  </span>
                  {isVerified && (
                    <Badge className="bg-green-500/20 text-green-300 border-green-500/30 text-[10px]">
                      API Google OK
                    </Badge>
                  )}
                  {isError && (
                    <Badge className="bg-amber-500/20 text-amber-300 border-amber-500/30 text-[10px]">
                      Action requise
                    </Badge>
                  )}
                </div>

                <p className="text-xs text-muted-foreground leading-relaxed">
                  {status?.liveMessage ||
                    'Cliquez sur Tester pour vérifier la réponse en direct de Google Calendar.'}
                </p>

                {status?.checkedAt && (
                  <p className="text-[11px] text-muted-foreground/75">
                    Dernier test : {formatDateTimeFr(status.checkedAt)}
                  </p>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Details when an account row exists */}
          {status?.connected && status.account && (
            <div className="rounded-lg border border-border bg-background/40 divide-y divide-border/60 text-xs">
              {status.googleCalendarInfo && (
                <>
                  <div className="p-3 flex items-center justify-between gap-3">
                    <span className="text-muted-foreground flex items-center gap-1.5">
                      <Mail className="h-3.5 w-3.5 text-green-400" />
                      Compte Google vérifié
                    </span>
                    <span className="font-medium text-foreground truncate max-w-[240px]" title={status.googleCalendarInfo.id}>
                      {status.googleCalendarInfo.id}
                    </span>
                  </div>
                  {status.googleCalendarInfo.summary &&
                    status.googleCalendarInfo.summary !== status.googleCalendarInfo.id && (
                      <div className="p-3 flex items-center justify-between gap-3">
                        <span className="text-muted-foreground flex items-center gap-1.5">
                          <CalendarCheck className="h-3.5 w-3.5" />
                          Nom du calendrier
                        </span>
                        <span className="font-medium text-foreground truncate max-w-[240px]">
                          {status.googleCalendarInfo.summary}
                        </span>
                      </div>
                    )}
                  {status.googleCalendarInfo.timeZone && (
                    <div className="p-3 flex items-center justify-between gap-3">
                      <span className="text-muted-foreground flex items-center gap-1.5">
                        <Globe className="h-3.5 w-3.5" />
                        Fuseau horaire Google
                      </span>
                      <span className="font-mono text-foreground">{status.googleCalendarInfo.timeZone}</span>
                    </div>
                  )}
                </>
              )}

              <div className="p-3 flex items-center justify-between gap-3">
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Synchro disponibilités (Free/Busy)
                </span>
                <Badge variant="outline" className="text-[11px]">
                  {status.account.syncFreebusy ? 'Activée' : 'Désactivée'}
                </Badge>
              </div>

              <div className="p-3 flex items-center justify-between gap-3">
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5" />
                  Jeton de renouvellement
                </span>
                <span className={status.account.hasRefreshToken ? 'text-green-400 font-medium' : 'text-amber-400 font-medium'}>
                  {status.account.hasRefreshToken ? 'Présent (renouvellement auto)' : 'Absent'}
                </span>
              </div>

              <div className="p-3 flex items-center justify-between gap-3">
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5" />
                  Expiration du jeton actuel
                </span>
                <span className="font-mono text-foreground text-[11px]">
                  {formatDateTimeFr(status.account.expiresAt)}
                </span>
              </div>

              <div className="p-3 flex items-center justify-between gap-3">
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5" />
                  Dernière mise à jour en base
                </span>
                <span className="text-muted-foreground text-[11px]">
                  {formatDateTimeFr(status.account.updatedAt || status.account.createdAt)}
                </span>
              </div>
            </div>
          )}

          {/* Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {status?.canManage !== false && !isDisconnected && (
              confirmDisconnect ? (
                <div className="flex items-center gap-2 bg-destructive/10 border border-destructive/30 rounded-md px-2.5 py-1.5 w-full sm:w-auto justify-between">
                  <span className="text-xs text-destructive font-medium">Confirmer la déconnexion ?</span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={() => setConfirmDisconnect(false)}
                      disabled={busyAction !== null}
                    >
                      Annuler
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={handleDisconnect}
                      disabled={busyAction !== null}
                    >
                      {busyAction === 'disconnect' && <Loader2 className="h-3 w-3 animate-spin mr-1" />}
                      Oui, déconnecter
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive hover:bg-destructive/10 text-xs gap-1.5"
                  onClick={() => setConfirmDisconnect(true)}
                  disabled={busyAction !== null}
                >
                  <Unlink className="h-3.5 w-3.5" />
                  Déconnecter
                </Button>
              )
            )}

            <div className="flex items-center gap-2 ml-auto">
              <Button
                variant={isError || isDisconnected ? 'default' : 'outline'}
                size="sm"
                onClick={handleReconnect}
                disabled={busyAction !== null}
                className="text-xs gap-1.5"
              >
                {busyAction === 'reconnect' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CalendarCheck className="h-3.5 w-3.5" />
                )}
                {isDisconnected ? 'Connecter Google Calendar' : 'Reconnecter mon compte'}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
