import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeWASocket,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import QRCode from 'qrcode';
import pino from 'pino';

// Load local .env if variables are not already present in process.env
function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.warn('[server] Failed to parse .env:', err);
  }
}

function parsePort(): number {
  for (let i = 0; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--port' || arg === '-p') {
      const next = process.argv[i + 1];
      if (next && !isNaN(Number(next))) return Number(next);
    }
    if (arg.startsWith('--port=')) {
      const val = arg.split('=')[1];
      if (val && !isNaN(Number(val))) return Number(val);
    }
  }
  if (process.env.NODE_ENV === 'production' && process.env.PORT) {
    const p = Number(process.env.PORT);
    if (!isNaN(p)) return p;
  }
  return 3000;
}

loadDotEnv();

const PORT = parsePort();
const SUPABASE_URL = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_ANON_KEY = (
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  ''
).trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const WA_API_KEY = (process.env.WA_API_KEY || '').trim();
const WA_WEBHOOK_SECRET = (process.env.WA_WEBHOOK_SECRET || '').trim();
const SESSIONS_ROOT = path.resolve(process.cwd(), '.wa-sessions');
const WA_BACKUP_BUCKETS = ['wa-media', 'wa-audio'] as const;
const ensuredBuckets = new Set<string>();
const missingBackupBucketLogged = new Set<string>();
const SAFE_INSTANCE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_SESSION_FILENAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;

function getSafeSessionDir(instanceName: string): string {
  if (!SAFE_INSTANCE_RE.test(instanceName)) {
    throw new Error('Nom d’instance invalide');
  }
  const resolved = path.resolve(SESSIONS_ROOT, instanceName);
  if (!resolved.startsWith(SESSIONS_ROOT + path.sep)) {
    throw new Error('Chemin de session invalide');
  }
  return resolved;
}

type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';

interface SessionMeta {
  workspaceId: string | null;
  ownerId: string | null;
}

interface SessionRuntime {
  instanceName: string;
  workspaceId: string | null;
  ownerId: string | null;
  status: ConnectionStatus;
  qrCode: string | null;
  qrUpdatedAt: string | null;
  connectedPhone: string | null;
  profileName: string | null;
  lastError: string | null;
  sock: WASocket | null;
  connectingPromise: Promise<void> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  userJwt: string | null;
  lidMap: Map<string, string>;
  pendingLidMsgs: Map<string, Array<{ msg: WAMessage; receivedAt: number }>>;
  backupTimer: ReturnType<typeof setTimeout> | null;
  restorePromise: Promise<boolean> | null;
}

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
  lastEventAt: string | null;
}

const syncLogsByWorkspace = new Map<string, SyncLogEntry[]>();
const syncStatsByWorkspace = new Map<string, SyncStats>();

function getSyncStats(workspaceId: string): SyncStats {
  let stats = syncStatsByWorkspace.get(workspaceId);
  if (!stats) {
    stats = {
      historyMessagesReceived: 0,
      historyContactsReceived: 0,
      historyChatsReceived: 0,
      liveMessagesReceived: 0,
      messagesSaved: 0,
      leadsCreated: 0,
      duplicatesSkipped: 0,
      pendingLidCount: 0,
      unresolvedLidDropped: 0,
      lastEventAt: null,
    };
    syncStatsByWorkspace.set(workspaceId, stats);
  }
  return stats;
}

function logSyncEvent(
  workspaceId: string | null | undefined,
  level: 'info' | 'warn' | 'error' | 'success',
  category: SyncLogEntry['category'],
  message: string,
  details?: Record<string, unknown>,
) {
  const wsKey = workspaceId || 'global';
  const list = syncLogsByWorkspace.get(wsKey) || [];
  const entry: SyncLogEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: new Date().toISOString(),
    level,
    category,
    message,
    details,
  };
  list.unshift(entry);
  if (list.length > 100) list.pop();
  syncLogsByWorkspace.set(wsKey, list);

  if (workspaceId) {
    const stats = getSyncStats(workspaceId);
    stats.lastEventAt = entry.ts;
  }
  console.log(`[wa-sync:${wsKey}] [${level.toUpperCase()}] [${category}] ${message}`);
}

interface AuthContext {
  userId: string;
  jwt: string;
  workspaceId?: string | null;
  updatedAt: number;
}

let lastKnownAuth: AuthContext | null = null;
const LAST_AUTH_PATH = path.join(SESSIONS_ROOT, 'last_auth.json');

function saveLastAuth(auth: { userId: string; jwt: string; workspaceId?: string | null }) {
  lastKnownAuth = {
    userId: auth.userId,
    jwt: auth.jwt,
    workspaceId: auth.workspaceId || lastKnownAuth?.workspaceId || null,
    updatedAt: Date.now(),
  };
  try {
    fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
    fs.writeFileSync(LAST_AUTH_PATH, JSON.stringify(lastKnownAuth, null, 2), 'utf8');
  } catch (e) {
    console.warn('[server] Failed to persist last_auth.json:', e);
  }
}

function loadLastAuth(): AuthContext | null {
  if (lastKnownAuth) return lastKnownAuth;
  try {
    if (fs.existsSync(LAST_AUTH_PATH)) {
      const data = JSON.parse(fs.readFileSync(LAST_AUTH_PATH, 'utf8'));
      if (data?.jwt && data?.userId) {
        lastKnownAuth = data;
        return lastKnownAuth;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

const sessions = new Map<string, SessionRuntime>();

function buildInstanceName(workspaceId?: string | null): string {
  const compact = String(workspaceId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
  return `ws_${compact || 'default'}`;
}

function cleanPhoneDigits(raw: string | null | undefined): string {
  return String(raw || '').replace(/\D/g, '');
}

function formatE164(raw: string | null | undefined): string | null {
  const digits = cleanPhoneDigits(raw);
  if (!digits || digits.length < 6) return null;
  return `+${digits}`;
}

async function resolveJidForPhone(sock: WASocket | null, phoneOrJid: string): Promise<string> {
  const s = String(phoneOrJid || '').trim();
  if (s.includes('@')) return s;

  let rawDigits = cleanPhoneDigits(s);
  if (!rawDigits) throw new Error('Numéro de téléphone vide');

  // Strip international 00
  if (rawDigits.startsWith('00') && rawDigits.length > 10) {
    rawDigits = rawDigits.slice(2);
  }

  // Fix common double-prefix mistakes: +213 05... -> 2135... or +33 06... -> 336...
  if (rawDigits.startsWith('2130') && rawDigits.length === 13) {
    rawDigits = `213${rawDigits.slice(4)}`;
  } else if (rawDigits.startsWith('330') && rawDigits.length === 12) {
    rawDigits = `33${rawDigits.slice(3)}`;
  }

  const candidateDigits = new Set<string>();

  if (rawDigits.startsWith('213') && (rawDigits.length === 11 || rawDigits.length === 12)) {
    // Already in international Algerian format (e.g. 213559489424)
    candidateDigits.add(rawDigits);
  } else if (rawDigits.startsWith('33') && rawDigits.length === 11) {
    // Starts with 33. Notice: if user typed 335... (Algerian 05 prefixed with 33 by mistake), also try 2135...
    candidateDigits.add(rawDigits);
    if (rawDigits.startsWith('335')) {
      candidateDigits.add(`213${rawDigits.slice(2)}`);
    }
  } else if (rawDigits.startsWith('0') && rawDigits.length === 10) {
    const without0 = rawDigits.slice(1);
    if (rawDigits.startsWith('05')) {
      // In Algeria, 05 is mobile (Ooredoo). In France, 05 is landline (rarely on WhatsApp).
      // Test Algeria first!
      candidateDigits.add(`213${without0}`);
      candidateDigits.add(`33${without0}`);
    } else if (rawDigits.startsWith('06') || rawDigits.startsWith('07')) {
      // Mobile in both France and Algeria (06 Mobilis, 07 Djezzy)
      candidateDigits.add(`213${without0}`);
      candidateDigits.add(`33${without0}`);
    } else {
      candidateDigits.add(`33${without0}`);
      candidateDigits.add(`213${without0}`);
    }
    candidateDigits.add(`212${without0}`); // Morocco
    candidateDigits.add(`216${without0}`); // Tunisia
  } else if (rawDigits.length === 9) {
    // 9 digits without leading 0
    if (rawDigits.startsWith('5')) {
      candidateDigits.add(`213${rawDigits}`);
      candidateDigits.add(`33${rawDigits}`);
    } else if (rawDigits.startsWith('6') || rawDigits.startsWith('7')) {
      candidateDigits.add(`213${rawDigits}`);
      candidateDigits.add(`33${rawDigits}`);
    } else {
      candidateDigits.add(`33${rawDigits}`);
      candidateDigits.add(`213${rawDigits}`);
    }
  } else {
    candidateDigits.add(rawDigits);
  }

  const candidateJids = Array.from(candidateDigits).map((d) => `${d}@s.whatsapp.net`);

  if (sock) {
    try {
      const checkResults = await Promise.race([
        sock.onWhatsApp(...candidateJids),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000)),
      ]);

      if (Array.isArray(checkResults)) {
        const found = checkResults.find((c) => Boolean(c?.exists));
        if (found?.jid) {
          console.log(`[server] resolveJidForPhone verified on WhatsApp: ${phoneOrJid} -> ${found.jid}`);
          return found.jid;
        }
      }
    } catch (err) {
      console.warn('[server] onWhatsApp check skipped/timed out:', err instanceof Error ? err.message : err);
    }
  }

  const fallbackJid = candidateJids[0] || `${rawDigits}@s.whatsapp.net`;
  console.log(`[server] resolveJidForPhone fallback: ${phoneOrJid} -> ${fallbackJid}`);
  return fallbackJid;
}

function toJid(phoneOrJid: string): string {
  const s = String(phoneOrJid || '').trim();
  if (s.includes('@')) return s;
  const digits = cleanPhoneDigits(s);
  return `${digits}@s.whatsapp.net`;
}

function isIgnoredJid(jid: string | null | undefined): boolean {
  const s = String(jid || '').toLowerCase();
  return !s || s.endsWith('@g.us') || s.endsWith('@newsletter') || s === 'status@broadcast' || s.includes('broadcast');
}

function normalizeLidUser(jidOrLid: string | null | undefined): string | null {
  const s = String(jidOrLid || '').trim();
  if (!s.toLowerCase().endsWith('@lid')) return null;
  const user = (s.split('@')[0] || '').split(':')[0] || '';
  const clean = cleanPhoneDigits(user);
  return clean || user || null;
}

function extractDirectPhoneDigits(jidOrNumber: string | null | undefined): string | null {
  const s = String(jidOrNumber || '').trim();
  if (!s || isIgnoredJid(s) || s.toLowerCase().endsWith('@lid')) return null;
  const beforeAt = s.split('@')[0] || '';
  const withoutDevice = beforeAt.split(':')[0] || '';
  const digits = cleanPhoneDigits(withoutDevice);
  return digits.length >= 6 ? digits : null;
}

function extractPhoneFromJid(
  jid: string | null | undefined,
  altJid?: string | null,
  rt?: SessionRuntime | null,
  extraKey?: Record<string, unknown> | null,
): string | null {
  const primary = String(jid || '').trim();
  if (isIgnoredJid(primary)) return null;

  const direct = extractDirectPhoneDigits(primary);
  if (direct) return direct;

  const candidateAlts = [
    altJid,
    typeof extraKey?.remoteJidAlt === 'string' ? extraKey.remoteJidAlt : null,
    typeof extraKey?.senderPn === 'string' ? extraKey.senderPn : null,
    typeof extraKey?.participantPn === 'string' ? extraKey.participantPn : null,
  ];
  for (const c of candidateAlts) {
    const d = extractDirectPhoneDigits(c);
    if (d) return d;
  }

  const lidUser = normalizeLidUser(primary);
  if (lidUser && rt) {
    const mapped = rt.lidMap.get(lidUser);
    if (mapped) return mapped;

    const meLid = normalizeLidUser((rt.sock?.user as { lid?: string } | undefined)?.lid);
    if (meLid && meLid === lidUser) {
      const meDigits = cleanPhoneDigits(rt.connectedPhone);
      if (meDigits.length >= 6) return meDigits;
    }
  }

  return null;
}

function phoneVariants(rawPhone: string): string[] {
  const digits = cleanPhoneDigits(rawPhone);
  const set = new Set<string>();
  if (!digits) return [];

  set.add(digits);
  set.add(`+${digits}`);

  // Algeria (213 + 9 digits starting with 5, 6, 7)
  if (digits.startsWith('213') && digits.length >= 11) {
    const local = `0${digits.slice(3)}`;
    set.add(local);
    set.add(digits.slice(3));
    set.add(`00${digits}`);
    if (local.length === 10) {
      set.add(`${local.slice(0, 2)} ${local.slice(2, 4)} ${local.slice(4, 6)} ${local.slice(6, 8)} ${local.slice(8)}`);
      set.add(`${local.slice(0, 4)} ${local.slice(4, 6)} ${local.slice(6, 8)} ${local.slice(8)}`);
      set.add(`+213 ${digits.slice(3, 5)} ${digits.slice(5, 7)} ${digits.slice(7, 9)} ${digits.slice(9)}`);
      set.add(`+213 ${digits.slice(3, 6)} ${digits.slice(6, 8)} ${digits.slice(8, 10)} ${digits.slice(10)}`);
    }
  }

  // France (33 + 9 digits)
  if (digits.startsWith('33') && digits.length >= 11) {
    const local = `0${digits.slice(2)}`;
    set.add(local);
    set.add(digits.slice(2));
    set.add(`00${digits}`);
    if (local.length === 10) {
      set.add(`${local.slice(0, 2)} ${local.slice(2, 4)} ${local.slice(4, 6)} ${local.slice(6, 8)} ${local.slice(8)}`);
      set.add(`+33 ${digits.slice(2, 3)} ${digits.slice(3, 5)} ${digits.slice(5, 7)} ${digits.slice(7, 9)} ${digits.slice(9)}`);
    }
  }

  // Morocco (212 + 9 digits)
  if (digits.startsWith('212') && digits.length >= 11) {
    set.add(`0${digits.slice(3)}`);
    set.add(digits.slice(3));
  }

  // Tunisia (216 + 8 digits)
  if (digits.startsWith('216') && digits.length >= 10) {
    set.add(digits.slice(3));
  }

  // Local 10-digit format starting with 0
  if (digits.startsWith('0') && digits.length === 10) {
    const core = digits.slice(1);
    set.add(core);
    set.add(`213${core}`);
    set.add(`+213${core}`);
    set.add(`33${core}`);
    set.add(`+33${core}`);
    set.add(`212${core}`);
    set.add(`+212${core}`);
    set.add(`${digits.slice(0, 2)} ${digits.slice(2, 4)} ${digits.slice(4, 6)} ${digits.slice(6, 8)} ${digits.slice(8)}`);
  }

  return Array.from(set);
}

function createSupabaseForJwt(jwt?: string | null): SupabaseClient | null {
  if (!SUPABASE_URL) return null;
  if (SUPABASE_SERVICE_ROLE_KEY && !jwt) {
    return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  if (jwt && SUPABASE_ANON_KEY) {
    return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: `Bearer ${jwt}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  if (SUPABASE_SERVICE_ROLE_KEY) {
    return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return null;
}

function getBearerToken(req: Request): string {
  const auth = req.headers.authorization || '';
  return auth.replace(/^Bearer\s+/i, '').trim();
}

async function authenticateUser(req: Request): Promise<{
  userId: string;
  jwt: string;
  client: SupabaseClient;
} | null> {
  const jwt = getBearerToken(req);
  if (!jwt || !SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
  const client = createSupabaseForJwt(jwt);
  if (!client) return null;
  const { data, error } = await client.auth.getUser(jwt);
  if (error || !data?.user) return null;

  const workspaceId =
    (typeof req.body?.workspace_id === 'string' && req.body.workspace_id) ||
    (typeof req.query?.workspace_id === 'string' && req.query.workspace_id) ||
    null;

  saveLastAuth({ userId: data.user.id, jwt, workspaceId });
  for (const rt of sessions.values()) {
    if (!rt.userJwt) rt.userJwt = jwt;
  }

  return { userId: data.user.id, jwt, client };
}

async function authorizeEvolutionCall(req: Request): Promise<boolean> {
  const apiKey = String(req.headers['apikey'] || req.headers['x-api-key'] || '').trim();
  const bearer = getBearerToken(req);
  if (WA_API_KEY) {
    return apiKey === WA_API_KEY || bearer === WA_API_KEY;
  }
  const user = await authenticateUser(req);
  return !!user;
}

async function verifyWorkspaceAccess(
  client: SupabaseClient,
  userId: string,
  workspaceId: string | null,
): Promise<boolean> {
  if (!workspaceId) return true;
  try {
    const { data: isMember, error: rpcErr } = await client.rpc('is_workspace_member', {
      _workspace_id: workspaceId,
      _user_id: userId,
    });
    if (!rpcErr && typeof isMember === 'boolean') return isMember;
  } catch {
    // fallback below
  }

  const { data: ws } = await client
    .from('workspaces')
    .select('id, owner_id')
    .eq('id', workspaceId)
    .maybeSingle();
  if (ws?.owner_id === userId) return true;

  const { data: mem } = await client
    .from('workspace_members')
    .select('user_id')
    .eq('workspace_id', workspaceId)
    .eq('user_id', userId)
    .maybeSingle();
  return Boolean(mem);
}

function loadLidMapFromDisk(instanceName: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const lidPath = path.join(getSafeSessionDir(instanceName), 'lid-map.json');
    if (fs.existsSync(lidPath)) {
      const raw = JSON.parse(fs.readFileSync(lidPath, 'utf8')) as Record<string, string>;
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          if (k && typeof v === 'string' && v.length >= 6) {
            map.set(k, v);
          }
        }
      }
    }
  } catch {
    // ignore
  }
  return map;
}

function saveLidMapToDisk(rt: SessionRuntime) {
  try {
    const dir = getSafeSessionDir(rt.instanceName);
    fs.mkdirSync(dir, { recursive: true });
    const obj = Object.fromEntries(rt.lidMap.entries());
    fs.writeFileSync(path.join(dir, 'lid-map.json'), JSON.stringify(obj, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

function getOrCreateRuntime(instanceName: string, workspaceId: string | null, ownerId: string | null): SessionRuntime {
  if (!SAFE_INSTANCE_RE.test(instanceName)) {
    throw new Error('Nom d’instance invalide');
  }
  const existing = sessions.get(instanceName);
  if (existing) {
    if (workspaceId && !existing.workspaceId) existing.workspaceId = workspaceId;
    if (ownerId && !existing.ownerId) existing.ownerId = ownerId;
    return existing;
  }
  const rt: SessionRuntime = {
    instanceName,
    workspaceId,
    ownerId,
    status: 'disconnected',
    qrCode: null,
    qrUpdatedAt: null,
    connectedPhone: null,
    profileName: null,
    lastError: null,
    sock: null,
    connectingPromise: null,
    reconnectTimer: null,
    userJwt: null,
    lidMap: loadLidMapFromDisk(instanceName),
    pendingLidMsgs: new Map(),
    backupTimer: null,
    restorePromise: null,
  };
  sessions.set(instanceName, rt);
  return rt;
}

function getConnectedRuntime(preferredWorkspaceId?: string | null): SessionRuntime {
  const preferredName = buildInstanceName(preferredWorkspaceId);
  const preferred = sessions.get(preferredName);
  if (preferredWorkspaceId) {
    return preferred || getOrCreateRuntime(preferredName, preferredWorkspaceId, null);
  }
  if (preferred && preferred.status === 'connected' && preferred.sock) {
    return preferred;
  }
  for (const rt of sessions.values()) {
    if (rt.status === 'connected' && rt.sock) {
      return rt;
    }
  }
  return preferred || getOrCreateRuntime(preferredName, null, null);
}

function saveSessionMeta(instanceName: string, meta: SessionMeta) {
  const dir = getSafeSessionDir(instanceName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
}

function readSessionMeta(instanceName: string): SessionMeta | null {
  try {
    const metaPath = path.join(getSafeSessionDir(instanceName), 'meta.json');
    if (!fs.existsSync(metaPath)) return null;
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as SessionMeta;
  } catch {
    return null;
  }
}

function hasRegisteredCreds(sessionDir: string): boolean {
  try {
    const credsPath = path.join(sessionDir, 'creds.json');
    if (!fs.existsSync(credsPath)) return false;
    const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8')) as {
      registered?: boolean;
      me?: { id?: string };
    };
    return Boolean(creds?.registered || creds?.me?.id);
  } catch {
    return false;
  }
}

function getBackupObjectPath(userId: string, instanceName: string): string | null {
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(userId) || !SAFE_INSTANCE_RE.test(instanceName)) {
    return null;
  }
  return `${userId}/wa-qr-sessions/${instanceName}.json`;
}

async function ensurePrivateBucket(bucketName: string): Promise<boolean> {
  if (ensuredBuckets.has(bucketName)) return true;
  if (!SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_URL) return false;
  const admin = createSupabaseForJwt();
  if (!admin) return false;
  try {
    const { data: existing, error: getErr } = await admin.storage.getBucket(bucketName);
    if (existing && !getErr) {
      ensuredBuckets.add(bucketName);
      return true;
    }
    const { error: createErr } = await admin.storage.createBucket(bucketName, { public: false });
    if (!createErr || /already exists/i.test(createErr.message)) {
      ensuredBuckets.add(bucketName);
      return true;
    }
  } catch {
    // non-fatal
  }
  return false;
}

async function backupSessionToSupabase(
  rt: SessionRuntime,
  explicitClient?: SupabaseClient | null,
  explicitUserId?: string | null,
): Promise<void> {
  try {
    const sessionDir = getSafeSessionDir(rt.instanceName);
    if (!hasRegisteredCreds(sessionDir)) return;

    const authCtx = loadLastAuth();
    let userId = explicitUserId || rt.ownerId || authCtx?.userId || null;
    const client = explicitClient || createSupabaseForJwt() || createSupabaseForJwt(rt.userJwt || authCtx?.jwt);
    if (!client) return;
    if (!userId && rt.workspaceId) {
      try {
        const { data: ws } = await client.from('workspaces').select('created_by').eq('id', rt.workspaceId).maybeSingle();
        if (ws?.created_by) userId = ws.created_by;
      } catch {}
    }
    if (!userId) return;

    const objPath = getBackupObjectPath(userId, rt.instanceName);
    if (!objPath) return;

    const entries = fs.readdirSync(sessionDir, { withFileTypes: true });
    const files: Record<string, string> = {};
    let totalBytes = 0;

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fname = entry.name;
      if (!SAFE_SESSION_FILENAME_RE.test(fname) || !fname.endsWith('.json')) continue;
      const full = path.join(sessionDir, fname);
      const stat = fs.statSync(full);
      if (stat.size > 512 * 1024) continue;
      totalBytes += stat.size;
      if (totalBytes > 4 * 1024 * 1024) break;
      files[fname] = fs.readFileSync(full, 'utf8');
    }

    if (!files['creds.json']) return;

    const payload = JSON.stringify({
      version: 1,
      instanceName: rt.instanceName,
      workspaceId: rt.workspaceId,
      ownerId: userId,
      updatedAt: new Date().toISOString(),
      files,
    });
    const body = Buffer.from(payload, 'utf8');

    let lastErrorMessage = '';
    let onlyMissingBuckets = true;

    for (const bucket of WA_BACKUP_BUCKETS) {
      let { error } = await client.storage.from(bucket).upload(objPath, body, {
        contentType: 'application/json',
        upsert: true,
      });

      if (error && /bucket not found/i.test(error.message) && (await ensurePrivateBucket(bucket))) {
        const retry = await client.storage.from(bucket).upload(objPath, body, {
          contentType: 'application/json',
          upsert: true,
        });
        error = retry.error;
      }

      if (!error) {
        missingBackupBucketLogged.delete(rt.instanceName);
        console.log(`[baileys] Session backed up to Supabase (${rt.instanceName} -> ${bucket}, ${Object.keys(files).length} files)`);
        return;
      }

      lastErrorMessage = error.message;
      if (!/bucket not found/i.test(error.message)) {
        onlyMissingBuckets = false;
      }
    }

    if (onlyMissingBuckets) {
      if (!missingBackupBucketLogged.has(rt.instanceName)) {
        missingBackupBucketLogged.add(rt.instanceName);
        console.info(
          `[baileys] Remote backup skipped (${rt.instanceName}): storage bucket 'wa-media' not provisioned yet; session remains persisted locally.`,
        );
      }
    } else {
      console.warn(`[baileys] Backup to Supabase failed (${rt.instanceName}):`, lastErrorMessage);
    }
  } catch (err) {
    console.warn('[baileys] backupSessionToSupabase error:', err instanceof Error ? err.message : err);
  }
}

function scheduleSessionBackup(rt: SessionRuntime) {
  if (rt.backupTimer) clearTimeout(rt.backupTimer);
  rt.backupTimer = setTimeout(() => {
    rt.backupTimer = null;
    backupSessionToSupabase(rt).catch(() => undefined);
  }, 1500);
}

async function deleteSessionBackupFromSupabase(
  rt: SessionRuntime,
  explicitClient?: SupabaseClient | null,
  explicitUserId?: string | null,
): Promise<void> {
  if (rt.backupTimer) {
    clearTimeout(rt.backupTimer);
    rt.backupTimer = null;
  }
  try {
    const authCtx = loadLastAuth();
    let userId = explicitUserId || rt.ownerId || authCtx?.userId || null;
    const client = explicitClient || createSupabaseForJwt() || createSupabaseForJwt(rt.userJwt || authCtx?.jwt);
    if (!client) return;
    if (!userId && rt.workspaceId) {
      try {
        const { data: ws } = await client.from('workspaces').select('created_by').eq('id', rt.workspaceId).maybeSingle();
        if (ws?.created_by) userId = ws.created_by;
      } catch {}
    }
    if (!userId) return;
    const objPath = getBackupObjectPath(userId, rt.instanceName);
    if (!objPath) return;
    await Promise.all(
      WA_BACKUP_BUCKETS.map((bucket) => client.storage.from(bucket).remove([objPath]).catch(() => undefined)),
    );
  } catch {
    // non-fatal
  }
}

async function restoreSessionFromSupabase(
  rt: SessionRuntime,
  client: SupabaseClient,
  userId: string,
): Promise<boolean> {
  const sessionDir = getSafeSessionDir(rt.instanceName);
  if (hasRegisteredCreds(sessionDir)) return false;
  if (rt.restorePromise) return rt.restorePromise;

  rt.restorePromise = (async () => {
    try {
      const objPath = getBackupObjectPath(userId, rt.instanceName);
      if (!objPath) return false;

      let text: string | null = null;
      for (const bucket of WA_BACKUP_BUCKETS) {
        const { data, error } = await client.storage.from(bucket).download(objPath);
        if (!error && data) {
          text = await data.text();
          break;
        }
      }
      if (!text) return false;
      const parsed = JSON.parse(text) as {
        version?: number;
        workspaceId?: string | null;
        ownerId?: string | null;
        files?: Record<string, string>;
      };

      const files = parsed?.files;
      if (!files || typeof files !== 'object' || typeof files['creds.json'] !== 'string') {
        return false;
      }

      fs.mkdirSync(sessionDir, { recursive: true });
      for (const [fname, content] of Object.entries(files)) {
        if (
          typeof content !== 'string' ||
          !SAFE_SESSION_FILENAME_RE.test(fname) ||
          !fname.endsWith('.json') ||
          path.basename(fname) !== fname ||
          fname.includes('..')
        ) {
          continue;
        }
        const targetPath = path.resolve(sessionDir, fname);
        if (!targetPath.startsWith(sessionDir + path.sep)) continue;
        fs.writeFileSync(targetPath, content, 'utf8');
      }

      if (!hasRegisteredCreds(sessionDir)) return false;

      if (parsed.workspaceId && !rt.workspaceId) rt.workspaceId = parsed.workspaceId;
      if (parsed.ownerId && !rt.ownerId) rt.ownerId = parsed.ownerId;

      const restoredLidMap = loadLidMapFromDisk(rt.instanceName);
      for (const [k, v] of restoredLidMap.entries()) {
        rt.lidMap.set(k, v);
      }

      console.log(`[baileys] Restored QR session from Supabase (${rt.instanceName})`);
      return true;
    } catch (err) {
      console.warn(`[baileys] Failed to restore session from Supabase (${rt.instanceName}):`, err instanceof Error ? err.message : err);
      return false;
    } finally {
      rt.restorePromise = null;
    }
  })();

  return rt.restorePromise;
}

async function ensureRuntimeReady(
  rt: SessionRuntime,
  client: SupabaseClient | null,
  userId: string | null,
  waitMs = 4500,
): Promise<void> {
  if (rt.status === 'connected' && rt.sock) return;

  const sessionDir = getSafeSessionDir(rt.instanceName);
  if (!hasRegisteredCreds(sessionDir) && client && userId) {
    await restoreSessionFromSupabase(rt, client, userId);
  }

  if (!rt.sock && hasRegisteredCreds(sessionDir)) {
    await ensureBaileysSocket(rt);
    await waitForQrOrOpen(rt, waitMs);
  }
}

function serializeSessionConfig(rt: SessionRuntime) {
  return {
    id: `embedded-${rt.instanceName}`,
    provider: 'embedded',
    instance_name: rt.instanceName,
    connection_status: rt.status,
    qr_code: rt.qrCode,
    qr_updated_at: rt.qrUpdatedAt,
    connected_phone: rt.connectedPhone,
    display_phone_number: rt.connectedPhone || '',
    profile_name: rt.profileName,
    verified_name: rt.profileName || '',
    last_error: rt.lastError,
    is_active: rt.status === 'connected',
  };
}

async function syncWhatsappConfigToSupabase(rt: SessionRuntime, explicitClient?: SupabaseClient | null) {
  const client = explicitClient || createSupabaseForJwt() || createSupabaseForJwt(rt.userJwt);
  if (!client || !rt.workspaceId) return;

  const patch = {
    provider: 'embedded',
    instance_name: rt.instanceName,
    connection_status: rt.status,
    qr_code: rt.qrCode,
    qr_updated_at: rt.qrUpdatedAt,
    connected_phone: rt.connectedPhone,
    display_phone_number: rt.connectedPhone || '',
    profile_name: rt.profileName,
    verified_name: rt.profileName || '',
    last_error: rt.lastError,
    is_active: rt.status === 'connected',
    updated_at: new Date().toISOString(),
  };

  try {
    const { data: existing } = await client
      .from('whatsapp_config')
      .select('id')
      .eq('workspace_id', rt.workspaceId)
      .maybeSingle();

    if (existing?.id) {
      await client.from('whatsapp_config').update(patch).eq('id', existing.id);
    } else if (rt.ownerId) {
      await client.from('whatsapp_config').insert({
        owner_id: rt.ownerId,
        workspace_id: rt.workspaceId,
        ...patch,
      });
    }
  } catch {
    // Non-fatal if migration columns haven't been pushed yet
  }
}

function extractMessageContent(msg: WAMessage): {
  text: string;
  mediaType: 'image' | 'audio' | 'video' | 'document' | null;
  mimeType: string | null;
  filename: string | null;
} {
  let m: any = msg.message;
  if (!m) return { text: '', mediaType: null, mimeType: null, filename: null };

  // Unwrap common WhatsApp containers (ephemeral, view-once, wrapped documents)
  if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
  if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
  if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
  if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;

  const text =
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    m.templateButtonReplyMessage?.selectedDisplayText ||
    '';

  if (m.audioMessage) {
    return {
      text: text || '[Vocal]',
      mediaType: 'audio',
      mimeType: m.audioMessage.mimetype || 'audio/ogg; codecs=opus',
      filename: 'audio.ogg',
    };
  }
  if (m.imageMessage) {
    return {
      text: text || '[Photo]',
      mediaType: 'image',
      mimeType: m.imageMessage.mimetype || 'image/jpeg',
      filename: 'image.jpg',
    };
  }
  if (m.videoMessage) {
    return {
      text: text || '[Vidéo]',
      mediaType: 'video',
      mimeType: m.videoMessage.mimetype || 'video/mp4',
      filename: 'video.mp4',
    };
  }
  if (m.documentMessage) {
    return {
      text: text || m.documentMessage.fileName || '[Document]',
      mediaType: 'document',
      mimeType: m.documentMessage.mimetype || 'application/octet-stream',
      filename: m.documentMessage.fileName || 'document',
    };
  }
  return { text, mediaType: null, mimeType: null, filename: null };
}

function registerLidMapping(
  rt: SessionRuntime,
  lidJid: string | null | undefined,
  phoneJidOrNumber: string | null | undefined,
) {
  const lidUser = normalizeLidUser(lidJid);
  const phoneDigits = extractDirectPhoneDigits(phoneJidOrNumber);
  if (!lidUser || !phoneDigits) return;

  if (rt.lidMap.get(lidUser) !== phoneDigits) {
    rt.lidMap.set(lidUser, phoneDigits);
    saveLidMapToDisk(rt);
    scheduleSessionBackup(rt);
    logSyncEvent(
      rt.workspaceId,
      'info',
      'lid',
      `Correspondance @lid résolue : ${lidUser} -> +${phoneDigits}`,
      { lidUser, phoneDigits },
    );
    console.log(`[baileys] Mapped @lid ${lidUser} -> ${phoneDigits}`);
  }

  const pending = rt.pendingLidMsgs.get(lidUser);
  if (pending && pending.length > 0) {
    rt.pendingLidMsgs.delete(lidUser);
    const now = Date.now();
    logSyncEvent(
      rt.workspaceId,
      'info',
      'lid',
      `Traitement de ${pending.length} message(s) @lid en attente pour +${phoneDigits}`,
    );
    for (const item of pending) {
      if (now - item.receivedAt <= 120_000) {
        handleInboundMessage(rt, item.msg).catch((err) => {
          console.warn('[baileys] Pending @lid flush failed:', err);
        });
      }
    }
  }
}

async function resolvePhoneFromMessage(rt: SessionRuntime, msg: WAMessage): Promise<string | null> {
  const key = msg.key as unknown as Record<string, unknown>;
  const remoteJid = typeof key?.remoteJid === 'string' ? key.remoteJid : '';
  const altJid = typeof key?.remoteJidAlt === 'string' ? key.remoteJidAlt : undefined;

  const syncResolved = extractPhoneFromJid(remoteJid, altJid, rt, key);
  if (syncResolved) return syncResolved;

  const participant = typeof key?.participant === 'string' ? key.participant : (typeof (msg as any).participant === 'string' ? (msg as any).participant : null);
  if (participant) {
    const partResolved = extractPhoneFromJid(participant, undefined, rt, key);
    if (partResolved) return partResolved;
  }

  const lidUser = normalizeLidUser(remoteJid);
  if (!lidUser) return null;

  // Inspect Baileys internal lid-mapping auth key store if present
  try {
    const keysApi = rt.sock?.authState?.keys as unknown as {
      get?: (type: string, ids: string[]) => Promise<Record<string, unknown>>;
    };
    if (keysApi && typeof keysApi.get === 'function') {
      const res = await keysApi.get('lid-mapping', [lidUser, `${lidUser}_reverse`]);
      const candidate = res?.[lidUser] || res?.[`${lidUser}_reverse`];
      if (typeof candidate === 'string') {
        const digits = extractDirectPhoneDigits(candidate);
        if (digits) {
          registerLidMapping(rt, remoteJid, digits);
          return digits;
        }
      }
    }
  } catch {
    // ignore
  }

  return null;
}

async function findMatchingLead(
  client: SupabaseClient,
  workspaceId: string,
  phoneDigits: string,
): Promise<{ id: string; owner_id: string; phone: string | null; name: string | null } | null> {
  const variants = phoneVariants(phoneDigits);
  const { data: exactLeads } = await client
    .from('leads')
    .select('id, owner_id, phone, name')
    .eq('workspace_id', workspaceId)
    .is('deleted_at', null)
    .in('phone', variants)
    .limit(1);

  if (exactLeads?.[0]) return exactLeads[0];

  if (phoneDigits.length >= 8) {
    const coreDigits = phoneDigits.slice(-8);
    const { data: candidateLeads } = await client
      .from('leads')
      .select('id, owner_id, phone, name')
      .eq('workspace_id', workspaceId)
      .is('deleted_at', null)
      .ilike('phone', `%${coreDigits}%`)
      .limit(10);

    if (candidateLeads && candidateLeads.length > 0) {
      return (
        candidateLeads.find((c) => {
          const cd = cleanPhoneDigits(c.phone);
          return cd.endsWith(coreDigits) || variants.some((v) => cleanPhoneDigits(v) === cd);
        }) || candidateLeads[0]
      );
    }
  }
  return null;
}

async function handleInboundMessage(rt: SessionRuntime, msg: WAMessage) {
  const key = msg.key;
  if (!key?.remoteJid || isIgnoredJid(key.remoteJid)) return;

  const { text, mediaType, mimeType, filename } = extractMessageContent(msg);
  if (!text && !mediaType) return;

  const phoneDigits = await resolvePhoneFromMessage(rt, msg);
  if (!phoneDigits) {
    const lidUser = normalizeLidUser(key.remoteJid);
    if (lidUser) {
      const queue = rt.pendingLidMsgs.get(lidUser) || [];
      if (queue.length < 50) {
        queue.push({ msg, receivedAt: Date.now() });
        rt.pendingLidMsgs.set(lidUser, queue);
      }
      const stats = rt.workspaceId ? getSyncStats(rt.workspaceId) : null;
      if (stats) stats.pendingLidCount = rt.pendingLidMsgs.size;
      logSyncEvent(
        rt.workspaceId,
        'warn',
        'lid',
        `Message @lid non résolu (${lidUser}) mis en file d'attente (en attente du numéro, queue: ${queue.length})`,
        { remoteJid: key.remoteJid },
      );
    } else {
      const stats = rt.workspaceId ? getSyncStats(rt.workspaceId) : null;
      if (stats) stats.unresolvedLidDropped += 1;
      logSyncEvent(
        rt.workspaceId,
        'warn',
        'inbound',
        `Message ignoré : impossible d'extraire le numéro de téléphone pour JID ${key.remoteJid}`,
      );
    }
    return;
  }

  const serviceClient = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
    : null;

  const authCtx = loadLastAuth();
  const effectiveJwt = rt.userJwt || authCtx?.jwt || null;
  const client = serviceClient || createSupabaseForJwt(effectiveJwt);
  const effectiveWorkspaceId = rt.workspaceId || authCtx?.workspaceId || null;

  if (!client || !effectiveWorkspaceId) {
    logSyncEvent(
      effectiveWorkspaceId,
      'error',
      'storage',
      'Message ignoré : client Supabase ou workspace_id introuvable',
      { hasClient: Boolean(client), effectiveWorkspaceId },
    );
    console.warn('[server] Inbound message dropped: no Supabase client or workspaceId', {
      hasClient: Boolean(client),
      hasJwt: Boolean(effectiveJwt),
      effectiveWorkspaceId,
    });
    return;
  }

  const e164 = formatE164(phoneDigits) || `+${phoneDigits}`;
  const direction = key.fromMe ? 'outbound' : 'inbound';
  const connectedDigits = cleanPhoneDigits(rt.connectedPhone);
  const isSelfTest = Boolean(connectedDigits && phoneDigits === connectedDigits);

  try {
    if (key.id) {
      const { data: dup } = await client
        .from('whatsapp_messages')
        .select('id')
        .eq('wa_message_id', key.id)
        .maybeSingle();
      if (dup?.id) {
        const stats = getSyncStats(effectiveWorkspaceId);
        stats.duplicatesSkipped += 1;
        return;
      }
    }

    let lead = await findMatchingLead(client, effectiveWorkspaceId, phoneDigits);
    let authUid = authCtx?.userId || rt.ownerId || lead?.owner_id || null;

    if (!authUid && effectiveWorkspaceId) {
      try {
        const { data: ws } = await client
          .from('workspaces')
          .select('created_by')
          .eq('id', effectiveWorkspaceId)
          .maybeSingle();
        if (ws?.created_by) {
          authUid = ws.created_by;
          rt.ownerId = rt.ownerId || ws.created_by;
        }
      } catch {}
    }

    // Auto-create lead for ANY synchronized message (inbound or outbound from existing conversations)
    if (!lead && authUid) {
      const contactName = isSelfTest
        ? (rt.profileName || `Note perso (${e164})`)
        : (msg.pushName || `Contact WhatsApp ${e164}`);
      const { data: created, error: crErr } = await client
        .from('leads')
        .insert({
          name: contactName,
          phone: e164,
          source: 'whatsapp',
          status: 'new',
          owner_id: authUid,
          workspace_id: effectiveWorkspaceId,
        })
        .select('id, owner_id, phone, name')
        .maybeSingle();

      if (crErr) {
        logSyncEvent(
          effectiveWorkspaceId,
          'error',
          'lead',
          `Erreur création automatique du lead pour ${e164} : ${crErr.message}`,
        );
        console.warn('[server] Auto-create lead warning:', crErr);
      } else {
        const stats = getSyncStats(effectiveWorkspaceId);
        stats.leadsCreated += 1;
        logSyncEvent(
          effectiveWorkspaceId,
          'success',
          'lead',
          `Nouveau lead créé automatiquement : ${contactName} (${e164})`,
        );
        lead = created || null;
      }
    }

    if (!lead) {
      logSyncEvent(
        effectiveWorkspaceId,
        'warn',
        'lead',
        `Message ignoré : aucun lead trouvé ni créé pour ${e164} (authUid=${authUid ? 'défini' : 'manquant'})`,
      );
      console.warn(`[server] No lead found or created for phoneDigits=${phoneDigits} (direction=${direction})`);
      return;
    }

    // Optional inbound media download + upload to private storage under authUid
    let mediaStoragePath: string | null = null;
    if (mediaType && rt.sock && authUid) {
      try {
        const buffer = await downloadMediaMessage(
          msg,
          'buffer',
          {},
          { logger: pino({ level: 'silent' }), reuploadRequest: rt.sock.updateMediaMessage },
        );
        if (Buffer.isBuffer(buffer) && buffer.length > 0 && buffer.length <= 16 * 1024 * 1024) {
          const cleanMime = (mimeType || 'application/octet-stream').split(';')[0];
          if (mediaType === 'audio') {
            const ext = cleanMime.includes('mpeg') ? 'mp3' : cleanMime.includes('wav') ? 'wav' : 'ogg';
            const candidate = `inbound/${authUid}/${key.id || Date.now()}.${ext}`;
            const { error: upErr } = await client.storage.from('wa-audio').upload(candidate, buffer, {
              contentType: cleanMime,
              upsert: true,
            });
            if (!upErr) mediaStoragePath = candidate;
          } else {
            const safeName = (filename || 'media').replace(/[^a-zA-Z0-9._-]/g, '_');
            const candidate = `${authUid}/${lead.id}/inbound-${Date.now()}-${safeName}`;
            const { error: upErr } = await client.storage.from('wa-media').upload(candidate, buffer, {
              contentType: cleanMime,
              upsert: true,
            });
            if (!upErr) mediaStoragePath = candidate;
          }
        }
      } catch {
        // Non-fatal media download failure
      }
    }

    const rawTs = Number(msg.messageTimestamp || 0);
    const sentAtIso = rawTs > 0
      ? new Date(rawTs > 1e12 ? rawTs : rawTs * 1000).toISOString()
      : new Date().toISOString();

    const { error: insErr } = await client.from('whatsapp_messages').insert({
      lead_id: lead.id,
      owner_id: authUid || lead.owner_id,
      workspace_id: effectiveWorkspaceId,
      direction,
      channel: 'whatsapp',
      content: text,
      wa_message_id: key.id || null,
      status: direction === 'outbound' ? 'sent' : 'received',
      media_storage_path: mediaStoragePath,
      media_type: mimeType,
      media_filename: filename,
      sent_at: sentAtIso,
    });

    if (insErr) {
      logSyncEvent(
        effectiveWorkspaceId,
        'error',
        'storage',
        `Erreur insertion message (${direction}) pour ${lead.name} : ${insErr.message}`,
      );
      console.error('[server] Error inserting whatsapp_messages:', insErr);
    } else {
      const stats = getSyncStats(effectiveWorkspaceId);
      stats.messagesSaved += 1;
      logSyncEvent(
        effectiveWorkspaceId,
        'success',
        direction === 'inbound' ? 'inbound' : 'outbound',
        `Message ${direction} enregistré pour ${lead.name} (${e164}) : "${(text || mediaType || '').slice(0, 45)}"`,
        { leadId: lead.id, leadName: lead.name, direction, textPreview: (text || '').slice(0, 100) },
      );
      console.log(`[server] Saved ${direction} message for lead ${lead.id} (${lead.name}): ${text.slice(0, 50)}`);
    }

    try {
      const nowIso = new Date().toISOString();
      const patch: Record<string, unknown> = {
        lead_id: lead.id,
        owner_id: authUid || lead.owner_id,
        workspace_id: effectiveWorkspaceId,
        updated_at: nowIso,
      };
      if (direction === 'inbound') {
        patch.last_inbound_at = nowIso;
        patch.state = 'QUALIFIED';
      } else {
        patch.last_outbound_at = nowIso;
      }
      await client.from('lead_conversation_state').upsert(patch, { onConflict: 'lead_id' });
    } catch {
      // non-fatal
    }
  } catch (err) {
    logSyncEvent(
      effectiveWorkspaceId,
      'error',
      'storage',
      `Exception lors du traitement du message : ${err instanceof Error ? err.message : String(err)}`,
    );
    console.warn('[server] handleInboundMessage failed:', err);
  }
}

async function ensureBaileysSocket(rt: SessionRuntime): Promise<void> {
  if (rt.sock && rt.status === 'connected') return;
  if (rt.connectingPromise) return rt.connectingPromise;

  rt.connectingPromise = (async () => {
    try {
      if (rt.reconnectTimer) {
        clearTimeout(rt.reconnectTimer);
        rt.reconnectTimer = null;
      }

      const sessionDir = getSafeSessionDir(rt.instanceName);
      fs.mkdirSync(sessionDir, { recursive: true });
      saveSessionMeta(rt.instanceName, {
        workspaceId: rt.workspaceId,
        ownerId: rt.ownerId,
      });

      const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

      let version: [number, number, number] | undefined;
      try {
        const fetched = await fetchLatestBaileysVersion();
        version = fetched.version;
      } catch {
        version = undefined;
      }

      if (rt.sock) {
        try {
          rt.sock.ev.removeAllListeners('connection.update');
          rt.sock.ev.removeAllListeners('creds.update');
          rt.sock.ev.removeAllListeners('messages.upsert');
          rt.sock.ev.removeAllListeners('chats.phoneNumberShare');
          rt.sock.ev.removeAllListeners('contacts.upsert');
          rt.sock.ev.removeAllListeners('contacts.update');
          rt.sock.end(undefined);
        } catch {
          // ignore
        }
        rt.sock = null;
      }

      rt.status = 'connecting';
      rt.lastError = null;

      const sock = makeWASocket({
        auth: state,
        ...(version ? { version } : {}),
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu('CRM'),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        printQRInTerminal: false,
      });

      rt.sock = sock;

      sock.ev.on('creds.update', () => {
        saveCreds()
          .then(() => {
            if (hasRegisteredCreds(sessionDir)) {
              scheduleSessionBackup(rt);
            }
          })
          .catch((e) => console.warn('[baileys] saveCreds failed:', e));
      });

      sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => {
        registerLidMapping(rt, lid, jid);
      });

      sock.ev.on('contacts.upsert', (contacts) => {
        for (const c of contacts) {
          const rec = c as unknown as { id?: string; lid?: string; phoneNumber?: string };
          if (rec.lid && (rec.phoneNumber || (rec.id && !rec.id.endsWith('@lid')))) {
            registerLidMapping(rt, rec.lid, rec.phoneNumber || rec.id);
          } else if (rec.id?.endsWith('@lid') && rec.phoneNumber) {
            registerLidMapping(rt, rec.id, rec.phoneNumber);
          }
        }
      });

      sock.ev.on('contacts.update', (updates) => {
        for (const c of updates) {
          const rec = c as unknown as { id?: string; lid?: string; phoneNumber?: string };
          if (rec.lid && (rec.phoneNumber || (rec.id && !rec.id.endsWith('@lid')))) {
            registerLidMapping(rt, rec.lid, rec.phoneNumber || rec.id);
          } else if (rec.id?.endsWith('@lid') && rec.phoneNumber) {
            registerLidMapping(rt, rec.id, rec.phoneNumber);
          }
        }
      });

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            rt.qrCode = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
            rt.qrUpdatedAt = new Date().toISOString();
            rt.status = 'connecting';
            rt.lastError = null;
            logSyncEvent(rt.workspaceId, 'info', 'socket', 'Nouveau QR Code WhatsApp généré — prêt pour scan');
            await syncWhatsappConfigToSupabase(rt);
          } catch (e) {
            console.error('[baileys] QR encode failed:', e);
          }
        }

        if (connection === 'open') {
          const rawJid = sock.user?.id || '';
          const phoneDigits = rawJid.split('@')[0]?.split(':')[0] || '';
          rt.status = 'connected';
          rt.qrCode = null;
          rt.qrUpdatedAt = null;
          rt.connectedPhone = formatE164(phoneDigits) || phoneDigits || null;
          rt.profileName = sock.user?.name || rt.profileName;
          rt.lastError = null;

          const meLid = (sock.user as { lid?: string } | undefined)?.lid;
          if (meLid && phoneDigits) {
            registerLidMapping(rt, meLid, phoneDigits);
          }

          logSyncEvent(
            rt.workspaceId,
            'success',
            'socket',
            `Connexion WhatsApp active (${rt.connectedPhone || 'N/A'}${rt.profileName ? ` - ${rt.profileName}` : ''})`,
          );

          await backupSessionToSupabase(rt);
          await syncWhatsappConfigToSupabase(rt);
        }

        if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
          rt.sock = null;

          logSyncEvent(
            rt.workspaceId,
            loggedOut ? 'error' : 'warn',
            'socket',
            `Connexion fermée (${loggedOut ? 'Session expirée / Déjumelée' : 'Déconnexion temporaire - Reconnexion en cours...'}, code: ${statusCode || 'N/A'})`,
          );

          if (loggedOut) {
            rt.status = 'disconnected';
            rt.qrCode = null;
            rt.qrUpdatedAt = null;
            rt.connectedPhone = null;
            rt.profileName = null;
            rt.lastError = null;
            try {
              fs.rmSync(sessionDir, { recursive: true, force: true });
            } catch {
              // ignore
            }
            await deleteSessionBackupFromSupabase(rt);
            await syncWhatsappConfigToSupabase(rt);
          } else {
            rt.status = 'connecting';
            rt.reconnectTimer = setTimeout(() => {
              ensureBaileysSocket(rt).catch((err) => {
                rt.lastError = err instanceof Error ? err.message : String(err);
                logSyncEvent(
                  rt.workspaceId,
                  'error',
                  'socket',
                  `Échec de reconnexion automatique : ${rt.lastError}`,
                );
              });
            }, 1500);
          }
        }
      });

      sock.ev.on('messaging-history.set', async ({ chats, contacts, messages, isLatest }: any) => {
        const msgList = messages || [];
        const contactList = contacts || [];
        const chatList = chats || [];

        const stats = rt.workspaceId ? getSyncStats(rt.workspaceId) : null;
        if (stats) {
          stats.historyMessagesReceived += msgList.length;
          stats.historyContactsReceived += contactList.length;
          stats.historyChatsReceived += chatList.length;
        }

        logSyncEvent(
          rt.workspaceId,
          'info',
          'history',
          `Synchronisation d'historique reçue du téléphone : ${msgList.length} messages, ${contactList.length} contacts, ${chatList.length} conversations (complet: ${Boolean(isLatest)})`,
          { msgCount: msgList.length, contactCount: contactList.length, chatCount: chatList.length },
        );

        // Pre-register any contact LID mappings from history sync to resolve phones ahead of message processing
        if (Array.isArray(contactList)) {
          for (const c of contactList) {
            const rec = c as { id?: string; lid?: string; phoneNumber?: string };
            if (rec.lid && (rec.phoneNumber || (rec.id && !rec.id.endsWith('@lid')))) {
              registerLidMapping(rt, rec.lid, rec.phoneNumber || rec.id);
            } else if (rec.id?.endsWith('@lid') && rec.phoneNumber) {
              registerLidMapping(rt, rec.id, rec.phoneNumber);
            }
          }
        }

        for (const msg of msgList) {
          await handleInboundMessage(rt, msg);
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }: any) => {
        const msgList = messages || [];
        const stats = rt.workspaceId ? getSyncStats(rt.workspaceId) : null;
        if (stats) {
          stats.liveMessagesReceived += msgList.length;
        }

        logSyncEvent(
          rt.workspaceId,
          'info',
          'inbound',
          `Événement direct WhatsApp (${type || 'upsert'}) : ${msgList.length} message(s) reçu(s)`,
        );

        for (const msg of msgList) {
          await handleInboundMessage(rt, msg);
        }
      });
    } finally {
      rt.connectingPromise = null;
    }
  })();

  return rt.connectingPromise;
}

async function waitForQrOrOpen(rt: SessionRuntime, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (rt.status === 'connected' || rt.qrCode || rt.lastError) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function disconnectSession(rt: SessionRuntime, explicitClient?: SupabaseClient | null, explicitUserId?: string | null) {
  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }
  if (rt.sock) {
    try {
      await rt.sock.logout();
    } catch {
      try {
        rt.sock.end(undefined);
      } catch {
        // ignore
      }
    }
    rt.sock = null;
  }
  const sessionDir = getSafeSessionDir(rt.instanceName);
  try {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  rt.lidMap.clear();
  rt.pendingLidMsgs.clear();
  rt.status = 'disconnected';
  rt.qrCode = null;
  rt.qrUpdatedAt = null;
  rt.connectedPhone = null;
  rt.profileName = null;
  rt.lastError = null;
  await deleteSessionBackupFromSupabase(rt, explicitClient, explicitUserId);
  await syncWhatsappConfigToSupabase(rt, explicitClient);
}

async function restorePersistedSessionsOnBoot() {
  let restoredCount = 0;
  if (fs.existsSync(SESSIONS_ROOT)) {
    try {
      const entries = fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const instanceName = entry.name;
        if (!SAFE_INSTANCE_RE.test(instanceName)) continue;
        const sessionDir = getSafeSessionDir(instanceName);
        if (!hasRegisteredCreds(sessionDir)) continue;
        const meta = readSessionMeta(instanceName);
        const rt = getOrCreateRuntime(instanceName, meta?.workspaceId ?? null, meta?.ownerId ?? null);
        restoredCount++;
        ensureBaileysSocket(rt).catch((err) => {
          console.warn(`[baileys] Failed to restore ${instanceName}:`, err);
        });
      }
    } catch (err) {
      console.warn('[baileys] restorePersistedSessionsOnBoot failed:', err);
    }
  }

  // If local disk had no registered session (e.g. container reset), try restoring via last_auth.json
  const authCtx = loadLastAuth();
  if (restoredCount === 0 && authCtx?.jwt && authCtx?.userId && authCtx?.workspaceId) {
    try {
      const client = createSupabaseForJwt(authCtx.jwt);
      if (client) {
        const instanceName = buildInstanceName(authCtx.workspaceId);
        const rt = getOrCreateRuntime(instanceName, authCtx.workspaceId, authCtx.userId);
        rt.userJwt = authCtx.jwt;
        const ok = await restoreSessionFromSupabase(rt, client, authCtx.userId);
        if (ok) {
          ensureBaileysSocket(rt).catch((err) => {
            console.warn(`[baileys] Failed to start Supabase-restored ${instanceName}:`, err);
          });
        }
      }
    } catch {
      // ignore if JWT expired — browser /api/wa/session/status will restore with fresh JWT
    }
  }
}

async function sendDirectViaRuntime(
  rt: SessionRuntime,
  toPhone: string,
  payload:
    | { kind: 'text'; text: string }
    | { kind: 'audio'; buffer: Buffer; mimeType: string }
    | { kind: 'media'; buffer: Buffer; mimeType: string; filename: string; caption?: string },
): Promise<string | null> {
  const activeRt = (rt.status === 'connected' && rt.sock) ? rt : getConnectedRuntime(rt.workspaceId);
  if (!activeRt.sock || activeRt.status !== 'connected') {
    const err = new Error('WhatsApp QR non connecté. Scannez d’abord le QR code dans Paramètres → Intégrations.') as Error & { code?: string };
    err.code = 'WA_NOT_CONNECTED';
    throw err;
  }
  const jid = await resolveJidForPhone(activeRt.sock, toPhone);
  let sent: WAMessage | undefined;

  if (payload.kind === 'text') {
    sent = await activeRt.sock.sendMessage(jid, { text: payload.text });
  } else if (payload.kind === 'audio') {
    sent = await activeRt.sock.sendMessage(jid, {
      audio: payload.buffer,
      mimetype: payload.mimeType || 'audio/mpeg',
      ptt: true,
    });
  } else if (payload.mimeType.startsWith('image/')) {
    sent = await activeRt.sock.sendMessage(jid, {
      image: payload.buffer,
      mimetype: payload.mimeType,
      caption: payload.caption || undefined,
    });
  } else if (payload.mimeType.startsWith('video/')) {
    sent = await activeRt.sock.sendMessage(jid, {
      video: payload.buffer,
      mimetype: payload.mimeType,
      caption: payload.caption || undefined,
    });
  } else {
    sent = await activeRt.sock.sendMessage(jid, {
      document: payload.buffer,
      mimetype: payload.mimeType || 'application/octet-stream',
      fileName: payload.filename || 'document',
      caption: payload.caption || undefined,
    });
  }

  return sent?.key?.id || null;
}

async function bootstrap() {
  const app = express();
  app.use(express.json({ limit: '25mb' }));

  // Keep references used for media download typing intact
  void downloadMediaMessage;

  // ---- Health check ----
  app.get('/api/wa/health', (_req: Request, res: Response) => {
    res.json({ ok: true, mode: 'embedded' });
  });

  // ---- Same-origin browser routes (authenticated via Supabase user JWT) ----
  app.post('/api/wa/session/connect', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const workspaceId = typeof req.body?.workspace_id === 'string' ? req.body.workspace_id : null;
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, workspaceId))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const instanceName = buildInstanceName(workspaceId);
    const rt = getOrCreateRuntime(instanceName, workspaceId, auth.userId);
    rt.userJwt = auth.jwt;
    rt.ownerId = rt.ownerId || auth.userId;

    if (req.body?.refresh && rt.status !== 'connected') {
      if (rt.sock) {
        try {
          rt.sock.end(undefined);
        } catch {
          // ignore
        }
        rt.sock = null;
      }
      rt.qrCode = null;
    }

    await ensureBaileysSocket(rt);
    await waitForQrOrOpen(rt, 8500);
    await syncWhatsappConfigToSupabase(rt, auth.client);
    return res.json({ ok: true, config: serializeSessionConfig(rt) });
  });

  app.get('/api/wa/session/status', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const workspaceId = typeof req.query.workspace_id === 'string' ? req.query.workspace_id : null;
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, workspaceId))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const instanceName = buildInstanceName(workspaceId);
    const meta = readSessionMeta(instanceName);
    const rt = getOrCreateRuntime(instanceName, workspaceId ?? meta?.workspaceId ?? null, auth.userId);
    rt.userJwt = auth.jwt;
    rt.ownerId = rt.ownerId || auth.userId;

    await ensureRuntimeReady(rt, auth.client, auth.userId, 4500);
    await syncWhatsappConfigToSupabase(rt, auth.client);
    return res.json({ ok: true, config: serializeSessionConfig(rt) });
  });

  app.get('/api/wa/diagnostics', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const workspaceId = typeof req.query.workspace_id === 'string' ? req.query.workspace_id : null;
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, workspaceId))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const instanceName = buildInstanceName(workspaceId);
    const rt = sessions.get(instanceName) || null;
    const wsKey = workspaceId || 'global';
    const logs = syncLogsByWorkspace.get(wsKey) || [];
    const stats = workspaceId ? getSyncStats(workspaceId) : null;

    return res.json({
      ok: true,
      session: rt
        ? {
            instanceName: rt.instanceName,
            status: rt.status,
            socketReady: Boolean(rt.sock && rt.status === 'connected'),
            connectedPhone: rt.connectedPhone,
            profileName: rt.profileName,
            lastError: rt.lastError,
            pendingLidCount: rt.pendingLidMsgs?.size || 0,
            knownLidMappingsCount: rt.lidMap?.size || 0,
          }
        : null,
      stats: stats
        ? {
            ...stats,
            pendingLidCount: rt?.pendingLidMsgs?.size || 0,
            knownLidMappingsCount: rt?.lidMap?.size || 0,
          }
        : null,
      logs,
    });
  });

  app.post('/api/wa/diagnostics/clear', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const workspaceId = typeof req.body?.workspace_id === 'string' ? req.body?.workspace_id : null;
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, workspaceId))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const wsKey = workspaceId || 'global';
    syncLogsByWorkspace.set(wsKey, []);
    logSyncEvent(workspaceId, 'info', 'socket', 'Journal de diagnostic réinitialisé par l’utilisateur');
    return res.json({ ok: true });
  });

  app.post('/api/wa/diagnostics/reconnect', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const workspaceId = typeof req.body?.workspace_id === 'string' ? req.body?.workspace_id : null;
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, workspaceId))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const instanceName = buildInstanceName(workspaceId);
    const rt = getOrCreateRuntime(instanceName, workspaceId, auth.userId);
    rt.userJwt = auth.jwt;
    rt.ownerId = rt.ownerId || auth.userId;
    logSyncEvent(workspaceId, 'info', 'socket', 'Reconnexion manuelle WhatsApp demandée depuis le diagnostic');

    if (rt.sock && rt.status !== 'connected') {
      try {
        rt.sock.end(undefined);
      } catch {
        // ignore
      }
      rt.sock = null;
    }
    await ensureBaileysSocket(rt);
    await waitForQrOrOpen(rt, 4000);
    return res.json({ ok: true, session: serializeSessionConfig(rt) });
  });

  app.post('/api/wa/session/disconnect', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const workspaceId = typeof req.body?.workspace_id === 'string' ? req.body.workspace_id : null;
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, workspaceId))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const instanceName = buildInstanceName(workspaceId);
    const rt = getOrCreateRuntime(instanceName, workspaceId, auth.userId);
    rt.userJwt = auth.jwt;

    await disconnectSession(rt, auth.client, auth.userId);
    return res.json({ ok: true, config: serializeSessionConfig(rt) });
  });

  app.post('/api/wa/session/test-send', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const workspaceId = typeof req.body?.workspace_id === 'string' ? req.body.workspace_id : null;
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, workspaceId))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const to = String(req.body?.to || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!to || !text) return res.status(400).json({ error: 'Numéro et message requis' });

    const rt = getOrCreateRuntime(buildInstanceName(workspaceId), workspaceId, auth.userId);
    rt.userJwt = auth.jwt;
    rt.ownerId = rt.ownerId || auth.userId;

    await ensureRuntimeReady(rt, auth.client, auth.userId, 5000);

    try {
      const waMessageId = await sendDirectViaRuntime(rt, to, { kind: 'text', text });

      // Sync test message into Conversations if a matching lead exists (or self-test)
      if (workspaceId) {
        const digits = cleanPhoneDigits(to);
        if (digits.length >= 6) {
          let lead = await findMatchingLead(auth.client, workspaceId, digits);
          const connectedDigits = cleanPhoneDigits(rt.connectedPhone);
          const isSelf = Boolean(connectedDigits && digits === connectedDigits);
          if (!lead && isSelf) {
            const e164 = formatE164(digits) || `+${digits}`;
            const { data: created } = await auth.client
              .from('leads')
              .insert({
                name: rt.profileName || `Test WhatsApp (${e164})`,
                phone: e164,
                source: 'whatsapp',
                status: 'new',
                owner_id: auth.userId,
                workspace_id: workspaceId,
              })
              .select('id, owner_id, phone, name')
              .maybeSingle();
            lead = created || null;
          }
          if (lead) {
            let alreadySaved = false;
            if (waMessageId) {
              const { data: dup } = await auth.client
                .from('whatsapp_messages')
                .select('id')
                .eq('wa_message_id', waMessageId)
                .maybeSingle();
              alreadySaved = Boolean(dup?.id);
            }
            if (!alreadySaved) {
              const nowIso = new Date().toISOString();
              await auth.client.from('whatsapp_messages').insert({
                lead_id: lead.id,
                owner_id: auth.userId,
                workspace_id: workspaceId,
                direction: 'outbound',
                channel: 'whatsapp',
                content: text,
                wa_message_id: waMessageId,
                status: 'sent',
                sent_at: nowIso,
              });
            }
          }
        }
      }

      return res.json({ ok: true, wa_message_id: waMessageId });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      return res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      });
    }
  });

  app.post('/api/wa/send-text', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const leadId = String(req.body?.lead_id || '').trim();
    const message = String(req.body?.message || '').trim();
    if (!leadId || !message) return res.status(400).json({ error: 'lead_id et message requis' });

    const { data: lead, error: leadErr } = await auth.client
      .from('leads')
      .select('id, phone, owner_id, workspace_id')
      .eq('id', leadId)
      .maybeSingle();
    if (leadErr || !lead) return res.status(404).json({ error: 'Lead introuvable' });
    if (!lead.phone) return res.status(400).json({ error: 'Ce lead n’a pas de numéro de téléphone' });
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, lead.workspace_id))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const rt = getOrCreateRuntime(buildInstanceName(lead.workspace_id), lead.workspace_id, auth.userId);
    rt.userJwt = auth.jwt;
    rt.ownerId = rt.ownerId || auth.userId;

    await ensureRuntimeReady(rt, auth.client, auth.userId, 5000);

    try {
      const waMessageId = await sendDirectViaRuntime(rt, lead.phone, { kind: 'text', text: message });
      const nowIso = new Date().toISOString();
      await auth.client.from('whatsapp_messages').insert({
        lead_id: lead.id,
        owner_id: auth.userId,
        workspace_id: lead.workspace_id,
        direction: 'outbound',
        channel: 'whatsapp',
        content: message,
        wa_message_id: waMessageId,
        status: 'sent',
        sent_at: nowIso,
      });

      try {
        await auth.client.from('lead_conversation_state').upsert({
          lead_id: lead.id,
          owner_id: auth.userId,
          workspace_id: lead.workspace_id,
          last_outbound_at: nowIso,
          updated_at: nowIso,
        }, { onConflict: 'lead_id' });
      } catch {
        // non-fatal
      }

      return res.json({ ok: true, success: true, wa_message_id: waMessageId });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      return res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      });
    }
  });

  app.post('/api/wa/send-audio', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const leadId = String(req.body?.lead_id || '').trim();
    const audioBase64 = String(req.body?.audio_base64 || '').trim();
    const mimeType = String(req.body?.mime_type || 'audio/mpeg').trim();
    if (!leadId || !audioBase64) return res.status(400).json({ error: 'lead_id et audio_base64 requis' });

    const { data: lead, error: leadErr } = await auth.client
      .from('leads')
      .select('id, phone, owner_id, workspace_id')
      .eq('id', leadId)
      .maybeSingle();
    if (leadErr || !lead) return res.status(404).json({ error: 'Lead introuvable' });
    if (!lead.phone) return res.status(400).json({ error: 'Ce lead n’a pas de numéro de téléphone' });
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, lead.workspace_id))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const rt = getOrCreateRuntime(buildInstanceName(lead.workspace_id), lead.workspace_id, auth.userId);
    rt.userJwt = auth.jwt;
    rt.ownerId = rt.ownerId || auth.userId;

    await ensureRuntimeReady(rt, auth.client, auth.userId, 5000);

    try {
      const cleanB64 = audioBase64.includes(',') ? audioBase64.split(',')[1] || '' : audioBase64;
      const buffer = Buffer.from(cleanB64, 'base64');
      const waMessageId = await sendDirectViaRuntime(rt, lead.phone, { kind: 'audio', buffer, mimeType });

      let storagePath: string | null = null;
      const ext = mimeType.includes('ogg') ? 'ogg' : 'mp3';
      const candidatePath = `${auth.userId}/${lead.id}/${Date.now()}.${ext}`;
      const { error: upErr } = await auth.client.storage.from('wa-audio').upload(candidatePath, buffer, {
        contentType: mimeType,
      });
      if (!upErr) storagePath = candidatePath;

      const nowIso = new Date().toISOString();
      await auth.client.from('whatsapp_messages').insert({
        lead_id: lead.id,
        owner_id: auth.userId,
        workspace_id: lead.workspace_id,
        direction: 'outbound',
        channel: 'whatsapp',
        content: '[Vocal]',
        wa_message_id: waMessageId,
        status: 'sent',
        media_storage_path: storagePath,
        media_type: mimeType,
        sent_at: nowIso,
      });

      try {
        await auth.client.from('lead_conversation_state').upsert({
          lead_id: lead.id,
          owner_id: auth.userId,
          workspace_id: lead.workspace_id,
          last_outbound_at: nowIso,
          updated_at: nowIso,
        }, { onConflict: 'lead_id' });
      } catch {
        // non-fatal
      }

      return res.json({ ok: true, success: true, wa_message_id: waMessageId });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      return res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      });
    }
  });

  app.post('/api/wa/send-media', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const leadId = String(req.body?.lead_id || '').trim();
    const mediaBase64 = String(req.body?.media_base64 || '').trim();
    const mimeType = String(req.body?.mime_type || 'application/octet-stream').trim();
    const filename = String(req.body?.filename || 'fichier').trim();
    const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim() : undefined;
    if (!leadId || !mediaBase64) return res.status(400).json({ error: 'lead_id et media_base64 requis' });

    const { data: lead, error: leadErr } = await auth.client
      .from('leads')
      .select('id, phone, owner_id, workspace_id')
      .eq('id', leadId)
      .maybeSingle();
    if (leadErr || !lead) return res.status(404).json({ error: 'Lead introuvable' });
    if (!lead.phone) return res.status(400).json({ error: 'Ce lead n’a pas de numéro de téléphone' });
    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, lead.workspace_id))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const rt = getOrCreateRuntime(buildInstanceName(lead.workspace_id), lead.workspace_id, auth.userId);
    rt.userJwt = auth.jwt;
    rt.ownerId = rt.ownerId || auth.userId;

    await ensureRuntimeReady(rt, auth.client, auth.userId, 5000);

    try {
      const cleanB64 = mediaBase64.includes(',') ? mediaBase64.split(',')[1] || '' : mediaBase64;
      const buffer = Buffer.from(cleanB64, 'base64');
      const waMessageId = await sendDirectViaRuntime(rt, lead.phone, {
        kind: 'media',
        buffer,
        mimeType,
        filename,
        caption,
      });

      let storagePath: string | null = null;
      const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
      const candidatePath = `${auth.userId}/${lead.id}/${Date.now()}-${safeName}`;
      const { error: upErr } = await auth.client.storage.from('wa-media').upload(candidatePath, buffer, {
        contentType: mimeType,
      });
      if (!upErr) storagePath = candidatePath;

      const label = caption || (mimeType.startsWith('image/') ? '[Photo]' : mimeType.startsWith('video/') ? '[Vidéo]' : '[Document]');
      const nowIso = new Date().toISOString();
      await auth.client.from('whatsapp_messages').insert({
        lead_id: lead.id,
        owner_id: auth.userId,
        workspace_id: lead.workspace_id,
        direction: 'outbound',
        channel: 'whatsapp',
        content: label,
        wa_message_id: waMessageId,
        status: 'sent',
        media_storage_path: storagePath,
        media_type: mimeType,
        media_filename: filename,
        sent_at: nowIso,
      });

      try {
        await auth.client.from('lead_conversation_state').upsert({
          lead_id: lead.id,
          owner_id: auth.userId,
          workspace_id: lead.workspace_id,
          last_outbound_at: nowIso,
          updated_at: nowIso,
        }, { onConflict: 'lead_id' });
      } catch {
        // non-fatal
      }

      return res.json({ ok: true, success: true, wa_message_id: waMessageId });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      return res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      });
    }
  });

  // ---- Google Calendar live status & management ----
  app.get('/api/google-calendar/status', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const workspaceId = typeof req.query.workspace_id === 'string' ? req.query.workspace_id.trim() : '';
    if (!workspaceId) return res.status(400).json({ error: 'workspace_id requis' });

    if (!(await verifyWorkspaceAccess(auth.client, auth.userId, workspaceId))) {
      return res.status(403).json({ error: 'Accès refusé à cet espace de travail' });
    }

    const verify = req.query.verify !== '0';

    const serviceClient = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
      ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
      : null;

    let canManage = false;
    try {
      const [{ data: isOwner }, { data: isAdmin }] = await Promise.all([
        auth.client.rpc('is_workspace_owner', { _workspace_id: workspaceId, _user_id: auth.userId }),
        auth.client.rpc('has_role', { _user_id: auth.userId, _role: 'admin' }),
      ]);
      canManage = Boolean(isOwner || isAdmin);
    } catch {
      // ignore
    }

    const fetchRow = async () => {
      const { data: userRow } = await auth.client
        .from('calendar_accounts')
        .select('*')
        .eq('workspace_id', workspaceId)
        .eq('provider', 'google')
        .order('is_primary', { ascending: false })
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (userRow) return userRow;

      if (serviceClient) {
        const { data: srvRow } = await serviceClient
          .from('calendar_accounts')
          .select('*')
          .eq('workspace_id', workspaceId)
          .eq('provider', 'google')
          .order('is_primary', { ascending: false })
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        return srvRow;
      }
      return null;
    };

    let row = await fetchRow();
    if (!row) {
      return res.json({
        ok: true,
        connected: false,
        liveStatus: 'disconnected',
        liveMessage: 'Aucun compte Google Calendar connecté sur cet espace de travail.',
        checkedAt: new Date().toISOString(),
        canManage,
        account: null,
        googleCalendarInfo: null,
      });
    }

    let liveStatus: 'verified' | 'error' | 'unknown' = 'unknown';
    let liveMessage = 'Compte présent en base de données.';
    let googleCalendarInfo: {
      id: string;
      summary: string;
      timeZone?: string;
      accessRole?: string;
    } | null = null;
    let edgeFreeBusySynced: boolean | null = null;

    const isTokenExpired = (r: { access_token?: string | null; expires_at?: string | null } | null) =>
      !r?.access_token || !r?.expires_at || new Date(r.expires_at).getTime() <= Date.now() + 30_000;

    if (verify) {
      // If token is expired, try triggering Supabase Edge Function refresh via weekly-availability
      if (isTokenExpired(row)) {
        try {
          const todayYmd = new Date().toISOString().slice(0, 10);
          const { data: weeklyData } = await auth.client.functions.invoke('weekly-availability', {
            body: { date_from: todayYmd, workspace_id: workspaceId },
          });
          if (weeklyData && typeof weeklyData.synced === 'boolean') {
            edgeFreeBusySynced = weeklyData.synced;
          }
          const refreshedRow = await fetchRow();
          if (refreshedRow) row = refreshedRow;
        } catch {
          // ignore and report below
        }
      }

      if (row.access_token && !isTokenExpired(row)) {
        try {
          const calId = encodeURIComponent(row.calendar_id || 'primary');
          const gRes = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calId}`, {
            headers: { Authorization: `Bearer ${row.access_token}` },
          });
          if (gRes.ok) {
            const gJson = (await gRes.json()) as {
              id?: string;
              summary?: string;
              timeZone?: string;
              accessRole?: string;
            };
            liveStatus = 'verified';
            liveMessage = 'Connexion réelle vérifiée avec Google Calendar.';
            googleCalendarInfo = {
              id: gJson.id || row.calendar_id || 'primary',
              summary: gJson.summary || gJson.id || 'Google Calendar',
              timeZone: gJson.timeZone,
              accessRole: gJson.accessRole,
            };
          } else {
            const errBody = await gRes.text().catch(() => '');
            liveStatus = 'error';
            liveMessage = `Google a refusé l'accès (${gRes.status}). Reconnexion nécessaire${errBody ? '' : '.'}`;
          }
        } catch (err) {
          liveStatus = 'error';
          liveMessage = `Impossible de contacter Google Calendar : ${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        liveStatus = 'error';
        liveMessage = row.refresh_token
          ? "Le jeton d'accès est expiré et son renouvellement automatique a échoué (vérifiez les identifiants OAuth ou reconnectez Google Calendar)."
          : "Le jeton d'accès est expiré et aucun jeton de renouvellement (refresh_token) n'est enregistré. Veuillez reconnecter Google Calendar.";
      }
    }

    const creds = (row.credentials && typeof row.credentials === 'object' ? row.credentials : {}) as Record<string, unknown>;

    return res.json({
      ok: true,
      connected: true,
      liveStatus,
      liveMessage,
      edgeFreeBusySynced,
      checkedAt: new Date().toISOString(),
      canManage,
      googleCalendarInfo,
      account: {
        id: row.id,
        displayName: row.display_name,
        calendarId: row.calendar_id || 'primary',
        isPrimary: Boolean(row.is_primary),
        syncFreebusy: Boolean(row.sync_freebusy),
        expiresAt: row.expires_at,
        lastSyncedAt: row.last_synced_at,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
        hasRefreshToken: Boolean(row.refresh_token),
        scopes: typeof creds.scope === 'string' ? creds.scope : null,
        source: typeof creds.source === 'string' ? creds.source : null,
      },
    });
  });

  app.post('/api/google-calendar/disconnect', async (req: Request, res: Response) => {
    const auth = await authenticateUser(req);
    if (!auth) return res.status(401).json({ error: 'Non authentifié' });

    const workspaceId = typeof req.body?.workspace_id === 'string' ? req.body.workspace_id.trim() : '';
    if (!workspaceId) return res.status(400).json({ error: 'workspace_id requis' });

    const [{ data: isOwner }, { data: isAdmin }] = await Promise.all([
      auth.client.rpc('is_workspace_owner', { _workspace_id: workspaceId, _user_id: auth.userId }),
      auth.client.rpc('has_role', { _user_id: auth.userId, _role: 'admin' }),
    ]);

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'Seul le propriétaire du workspace peut déconnecter Google Calendar' });
    }

    const { error } = await auth.client
      .from('calendar_accounts')
      .delete()
      .eq('workspace_id', workspaceId)
      .eq('provider', 'google');

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    return res.json({ ok: true });
  });

  // ---- Evolution-v2 compatible endpoints (for Edge Functions when published & WA_API_URL points here) ----
  app.post('/api/wa/instance/create', async (req: Request, res: Response) => {
    if (!(await authorizeEvolutionCall(req))) return res.status(401).json({ error: 'Unauthorized' });
    const instanceName = String(req.body?.instanceName || '').trim();
    if (!instanceName || !SAFE_INSTANCE_RE.test(instanceName)) return res.status(400).json({ error: 'instanceName invalid' });
    const rt = getOrCreateRuntime(instanceName, null, null);
    await ensureBaileysSocket(rt);
    await waitForQrOrOpen(rt, 8000);
    return res.json({
      instance: { instanceName, status: rt.status === 'connected' ? 'open' : 'connecting' },
      qrcode: rt.qrCode ? { base64: rt.qrCode } : undefined,
    });
  });

  app.get('/api/wa/instance/connect/:instance', async (req: Request, res: Response) => {
    if (!(await authorizeEvolutionCall(req))) return res.status(401).json({ error: 'Unauthorized' });
    const instanceName = String(req.params.instance || '').trim();
    if (!instanceName || !SAFE_INSTANCE_RE.test(instanceName)) return res.status(400).json({ error: 'instanceName invalid' });
    const rt = getOrCreateRuntime(instanceName, null, null);
    await ensureBaileysSocket(rt);
    await waitForQrOrOpen(rt, 8000);
    return res.json({ base64: rt.qrCode, code: rt.qrCode });
  });

  app.get('/api/wa/instance/connectionState/:instance', async (req: Request, res: Response) => {
    if (!(await authorizeEvolutionCall(req))) return res.status(401).json({ error: 'Unauthorized' });
    const instanceName = String(req.params.instance || '').trim();
    const rt = sessions.get(instanceName);
    const state = rt?.status === 'connected' ? 'open' : rt?.status === 'connecting' ? 'connecting' : 'close';
    return res.json({ instance: { instanceName, state } });
  });

  app.get('/api/wa/instance/fetchInstances', async (req: Request, res: Response) => {
    if (!(await authorizeEvolutionCall(req))) return res.status(401).json({ error: 'Unauthorized' });
    const list = Array.from(sessions.values()).map((rt) => ({
      name: rt.instanceName,
      connectionStatus: rt.status === 'connected' ? 'open' : rt.status === 'connecting' ? 'connecting' : 'close',
      ownerJid: rt.connectedPhone ? `${cleanPhoneDigits(rt.connectedPhone)}@s.whatsapp.net` : null,
      profileName: rt.profileName,
    }));
    return res.json(list);
  });

  app.delete('/api/wa/instance/logout/:instance', async (req: Request, res: Response) => {
    if (!(await authorizeEvolutionCall(req))) return res.status(401).json({ error: 'Unauthorized' });
    const instanceName = String(req.params.instance || '').trim();
    const rt = sessions.get(instanceName);
    if (rt) await disconnectSession(rt);
    return res.json({ ok: true });
  });

  app.delete('/api/wa/instance/delete/:instance', async (req: Request, res: Response) => {
    if (!(await authorizeEvolutionCall(req))) return res.status(401).json({ error: 'Unauthorized' });
    const instanceName = String(req.params.instance || '').trim();
    const rt = sessions.get(instanceName);
    if (rt) {
      await disconnectSession(rt);
      sessions.delete(instanceName);
    }
    return res.json({ ok: true });
  });

  app.post('/api/wa/message/sendText/:instance', async (req: Request, res: Response) => {
    if (!(await authorizeEvolutionCall(req))) return res.status(401).json({ error: 'Unauthorized' });
    const instanceName = String(req.params.instance || '').trim();
    const rt = sessions.get(instanceName);
    if (!rt) return res.status(404).json({ error: 'Instance not found' });
    try {
      const id = await sendDirectViaRuntime(rt, String(req.body?.number || ''), {
        kind: 'text',
        text: String(req.body?.text || ''),
      });
      return res.json({ key: { id } });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/wa/message/sendWhatsAppAudio/:instance', async (req: Request, res: Response) => {
    if (!(await authorizeEvolutionCall(req))) return res.status(401).json({ error: 'Unauthorized' });
    const instanceName = String(req.params.instance || '').trim();
    const rt = sessions.get(instanceName);
    if (!rt) return res.status(404).json({ error: 'Instance not found' });
    try {
      const audio = String(req.body?.audio || '');
      const clean = audio.includes(',') ? audio.split(',')[1] || '' : audio;
      const id = await sendDirectViaRuntime(rt, String(req.body?.number || ''), {
        kind: 'audio',
        buffer: Buffer.from(clean, 'base64'),
        mimeType: 'audio/mpeg',
      });
      return res.json({ key: { id } });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/wa/message/sendMedia/:instance', async (req: Request, res: Response) => {
    if (!(await authorizeEvolutionCall(req))) return res.status(401).json({ error: 'Unauthorized' });
    const instanceName = String(req.params.instance || '').trim();
    const rt = sessions.get(instanceName);
    if (!rt) return res.status(404).json({ error: 'Instance not found' });
    try {
      const media = String(req.body?.media || '');
      const clean = media.includes(',') ? media.split(',')[1] || '' : media;
      const id = await sendDirectViaRuntime(rt, String(req.body?.number || ''), {
        kind: 'media',
        buffer: Buffer.from(clean, 'base64'),
        mimeType: String(req.body?.mimetype || 'application/octet-stream'),
        filename: String(req.body?.fileName || 'fichier'),
        caption: typeof req.body?.caption === 'string' ? req.body.caption : undefined,
      });
      return res.json({ key: { id } });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Vite dev middleware or static dist serving ----
  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('/{*path}', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[server] CRM + WhatsApp QR server listening on port ${PORT}`);
    restorePersistedSessionsOnBoot().catch((err) => {
      console.warn('[server] restorePersistedSessionsOnBoot error:', err);
    });
  });

  server.on('error', (err: any) => {
    console.error(`[server] Server error on port ${PORT}:`, err);
  });
}

bootstrap().catch((err) => {
  console.error('[server] Fatal startup error:', err);
  process.exit(1);
});
