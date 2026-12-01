export type WaProvider = "evolution" | "waha";
export type WaConnectionStatus = "disconnected" | "connecting" | "connected";

export interface WaGatewayConfig {
  provider: WaProvider;
  apiUrl: string;
  apiKey: string;
  webhookSecret: string;
}

export interface WaSessionState {
  status: WaConnectionStatus;
  qrCode: string | null;
  phone: string | null;
  profileName: string | null;
  rawState?: string | null;
}

export interface WaSendResult {
  waMessageId: string | null;
  raw?: unknown;
}

export function getGatewayConfig(providerOverride?: string | null): WaGatewayConfig {
  const rawProvider = (providerOverride || Deno.env.get("WA_PROVIDER") || "evolution").trim().toLowerCase();
  const provider: WaProvider = rawProvider === "waha" ? "waha" : "evolution";
  const apiUrl = (Deno.env.get("WA_API_URL") || "").trim().replace(/\/+$/, "");
  const apiKey = (Deno.env.get("WA_API_KEY") || "").trim();
  const webhookSecret = (Deno.env.get("WA_WEBHOOK_SECRET") || "").trim();

  if (!apiUrl) {
    throw new Error("WA_API_URL non configuré dans les secrets Supabase Edge Functions.");
  }
  if (!apiKey && provider === "evolution") {
    throw new Error("WA_API_KEY non configuré dans les secrets Supabase Edge Functions.");
  }

  return { provider, apiUrl, apiKey, webhookSecret };
}

export function buildWorkspaceInstanceName(workspaceId: string): string {
  const compact = String(workspaceId || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 16);
  return `ws_${compact || "default"}`;
}

export function cleanPhoneDigits(raw: string | null | undefined): string {
  return String(raw || "").replace(/\D/g, "");
}

export function formatE164(raw: string | null | undefined): string | null {
  const digits = cleanPhoneDigits(raw);
  if (!digits || digits.length < 6) return null;
  return `+${digits}`;
}

export function toJid(phoneOrJid: string): string {
  const trimmed = String(phoneOrJid || "").trim();
  if (trimmed.includes("@")) return trimmed;
  return `${cleanPhoneDigits(trimmed)}@s.whatsapp.net`;
}

export function isIgnoredJid(jid: string | null | undefined): boolean {
  const s = String(jid || "").toLowerCase();
  return !s || s.endsWith("@g.us") || s.endsWith("@newsletter") || s === "status@broadcast" || s.includes("broadcast");
}

export function extractPhoneFromJid(jid: string | null | undefined, altJid?: string | null): string | null {
  const primary = String(jid || "").trim();
  const alt = String(altJid || "").trim();
  if (isIgnoredJid(primary)) return null;

  const candidate = primary.toLowerCase().endsWith("@lid") && alt && !alt.toLowerCase().endsWith("@lid")
    ? alt
    : primary;

  if (candidate.toLowerCase().endsWith("@lid")) {
    return null;
  }

  const beforeAt = candidate.split("@")[0] || "";
  const withoutDevice = beforeAt.split(":")[0] || "";
  const digits = cleanPhoneDigits(withoutDevice);
  return digits.length >= 6 ? digits : null;
}

export function normalizeQrDataUri(raw: string | null | undefined): string | null {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (value.startsWith("data:image/")) return value;
  if (/^[A-Za-z0-9+/=\r\n]+$/.test(value) && value.length > 64) {
    return `data:image/png;base64,${value.replace(/\s+/g, "")}`;
  }
  return value;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export function verifyWebhookSecret(req: Request, expectedSecret?: string): boolean {
  const secret = (expectedSecret ?? Deno.env.get("WA_WEBHOOK_SECRET") ?? "").trim();
  if (!secret) return true;

  const url = new URL(req.url);
  const querySecret = (url.searchParams.get("secret") || "").trim();
  const headerSecret = (
    req.headers.get("x-webhook-secret") ||
    req.headers.get("x-api-key") ||
    req.headers.get("apikey") ||
    ""
  ).trim();
  const authHeader = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();

  return (
    (headerSecret.length > 0 && constantTimeEqual(headerSecret, secret)) ||
    (querySecret.length > 0 && constantTimeEqual(querySecret, secret)) ||
    (authHeader.length > 0 && constantTimeEqual(authHeader, secret))
  );
}

export function renderTemplateBody(
  bodyText: string,
  variables?: Array<string | null | undefined> | Record<string, string | null | undefined> | null
): string {
  let out = String(bodyText || "");
  if (!variables) return out;

  if (Array.isArray(variables)) {
    variables.forEach((val, idx) => {
      const placeholder = `{{${idx + 1}}}`;
      out = out.split(placeholder).join(String(val ?? "").trim());
    });
    return out;
  }

  for (const [k, v] of Object.entries(variables)) {
    const cleanKey = k.replace(/[{}]/g, "");
    out = out.split(`{{${cleanKey}}}`).join(String(v ?? "").trim());
  }
  return out;
}

function mapEvolutionState(rawState: string | null | undefined): WaConnectionStatus {
  const s = String(rawState || "").toLowerCase();
  if (s === "open" || s === "connected") return "connected";
  if (s === "connecting" || s === "pairing" || s === "qrcode") return "connecting";
  return "disconnected";
}

function mapWahaState(rawState: string | null | undefined): WaConnectionStatus {
  const s = String(rawState || "").toUpperCase();
  if (s === "WORKING" || s === "CONNECTED") return "connected";
  if (s === "SCAN_QR_CODE" || s === "STARTING") return "connecting";
  return "disconnected";
}

async function gwFetch(
  cfg: WaGatewayConfig,
  path: string,
  init: RequestInit = {},
  timeoutMs = 20000
): Promise<{ ok: boolean; status: number; data: any; text: string }> {
  const headers = new Headers(init.headers || {});
  if (!headers.has("Content-Type") && init.body && typeof init.body === "string") {
    headers.set("Content-Type", "application/json");
  }
  if (cfg.apiKey) {
    if (cfg.provider === "waha") {
      headers.set("X-Api-Key", cfg.apiKey);
    } else {
      headers.set("apikey", cfg.apiKey);
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${cfg.apiUrl}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    return { ok: res.ok, status: res.status, data, text };
  } finally {
    clearTimeout(timer);
  }
}

function extractMessageId(data: any): string | null {
  return (
    data?.key?.id ||
    data?.id?.id ||
    data?.id?._serialized ||
    (typeof data?.id === "string" ? data.id : null) ||
    data?.message?.key?.id ||
    data?.data?.key?.id ||
    null
  );
}

export async function ensureAndConnectSession(
  instanceName: string,
  webhookUrl: string,
  providerOverride?: string | null
): Promise<WaSessionState> {
  const cfg = getGatewayConfig(providerOverride);
  const webhookHeaders: Record<string, string> = {};
  if (cfg.webhookSecret) {
    webhookHeaders["x-webhook-secret"] = cfg.webhookSecret;
  }

  if (cfg.provider === "waha") {
    await gwFetch(cfg, "/api/sessions/start", {
      method: "POST",
      body: JSON.stringify({
        name: instanceName,
        config: {
          webhooks: [
            {
              url: webhookUrl,
              events: ["message", "message.ack", "session.status"],
              ...(cfg.webhookSecret ? { hmac: { key: cfg.webhookSecret } } : {}),
            },
          ],
        },
      }),
    });

    const statusRes = await getSessionStatus(instanceName, cfg.provider);
    if (statusRes.status === "connected") return statusRes;

    const qrRes = await gwFetch(cfg, `/api/${encodeURIComponent(instanceName)}/auth/qr?format=image`, {
      method: "GET",
    });
    const qrRaw = qrRes.data?.data || qrRes.data?.value || qrRes.data?.qr || null;
    return {
      ...statusRes,
      status: statusRes.status === "disconnected" && qrRaw ? "connecting" : statusRes.status,
      qrCode: normalizeQrDataUri(qrRaw) || statusRes.qrCode,
    };
  }

  // Evolution API v2
  const webhookPayload = {
    url: webhookUrl,
    byEvents: false,
    base64: true,
    headers: webhookHeaders,
    events: [
      "QRCODE_UPDATED",
      "CONNECTION_UPDATE",
      "MESSAGES_UPSERT",
      "MESSAGES_UPDATE",
      "SEND_MESSAGE",
    ],
  };

  const createRes = await gwFetch(cfg, "/instance/create", {
    method: "POST",
    body: JSON.stringify({
      instanceName,
      integration: "WHATSAPP-BAILEYS",
      qrcode: true,
      webhook: webhookPayload,
    }),
  });

  if (createRes.ok) {
    const qr = normalizeQrDataUri(
      createRes.data?.qrcode?.base64 ||
      createRes.data?.base64 ||
      createRes.data?.qrcode?.code
    );
    const rawState = createRes.data?.instance?.status || createRes.data?.instance?.state;
    const mapped = mapEvolutionState(rawState);
    return {
      status: mapped === "disconnected" && qr ? "connecting" : mapped,
      qrCode: qr,
      phone: formatE164(extractPhoneFromJid(createRes.data?.instance?.ownerJid)),
      profileName: createRes.data?.instance?.profileName || null,
      rawState: rawState || null,
    };
  }

  // Instance may already exist (403/409). Ensure webhook is set and fetch connect QR.
  const current = await getSessionStatus(instanceName, cfg.provider);
  await gwFetch(cfg, `/webhook/set/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    body: JSON.stringify({
      webhook: {
        enabled: true,
        ...webhookPayload,
      },
    }),
  }).catch(() => null);

  if (current.status === "connected") {
    return current;
  }

  const connectRes = await gwFetch(cfg, `/instance/connect/${encodeURIComponent(instanceName)}`, {
    method: "GET",
  });

  if (!connectRes.ok && !createRes.ok && current.status === "disconnected") {
    const errMsg =
      connectRes.data?.response?.message?.[0] ||
      connectRes.data?.message ||
      createRes.data?.response?.message?.[0] ||
      createRes.data?.message ||
      `Evolution API HTTP ${connectRes.status}`;
    throw new Error(String(errMsg));
  }

  const qr = normalizeQrDataUri(
    connectRes.data?.base64 ||
    connectRes.data?.qrcode?.base64 ||
    connectRes.data?.code
  );
  const mapped = mapEvolutionState(connectRes.data?.instance?.state || current.rawState);
  return {
    status: qr ? "connecting" : mapped,
    qrCode: qr,
    phone: current.phone,
    profileName: current.profileName,
    rawState: connectRes.data?.instance?.state || current.rawState || null,
  };
}

export async function getSessionStatus(
  instanceName: string,
  providerOverride?: string | null
): Promise<WaSessionState> {
  const cfg = getGatewayConfig(providerOverride);

  if (cfg.provider === "waha") {
    const res = await gwFetch(cfg, `/api/sessions/${encodeURIComponent(instanceName)}`, { method: "GET" });
    if (!res.ok) {
      return { status: "disconnected", qrCode: null, phone: null, profileName: null, rawState: null };
    }
    const status = mapWahaState(res.data?.status);
    const meId = res.data?.me?.id || null;
    return {
      status,
      qrCode: null,
      phone: formatE164(extractPhoneFromJid(meId)),
      profileName: res.data?.me?.pushName || null,
      rawState: res.data?.status || null,
    };
  }

  const stateRes = await gwFetch(
    cfg,
    `/instance/connectionState/${encodeURIComponent(instanceName)}`,
    { method: "GET" }
  );
  if (!stateRes.ok) {
    return { status: "disconnected", qrCode: null, phone: null, profileName: null, rawState: null };
  }

  const rawState = stateRes.data?.instance?.state || stateRes.data?.state || null;
  const status = mapEvolutionState(rawState);

  let phone: string | null = null;
  let profileName: string | null = null;
  if (status === "connected") {
    const infoRes = await gwFetch(
      cfg,
      `/instance/fetchInstances?instanceName=${encodeURIComponent(instanceName)}`,
      { method: "GET" }
    ).catch(() => null);
    const list = Array.isArray(infoRes?.data)
      ? infoRes.data
      : infoRes?.data
      ? [infoRes.data]
      : [];
    const match =
      list.find((it: any) => (it?.name || it?.instance?.instanceName) === instanceName) || list[0];
    const ownerJid = match?.ownerJid || match?.instance?.owner || match?.owner || null;
    phone = formatE164(extractPhoneFromJid(ownerJid));
    profileName = match?.profileName || match?.instance?.profileName || null;
  }

  return {
    status,
    qrCode: null,
    phone,
    profileName,
    rawState,
  };
}

export async function disconnectSession(
  instanceName: string,
  deleteInstance = false,
  providerOverride?: string | null
): Promise<void> {
  const cfg = getGatewayConfig(providerOverride);
  if (cfg.provider === "waha") {
    await gwFetch(cfg, `/api/sessions/${encodeURIComponent(instanceName)}/logout`, { method: "POST" }).catch(() => null);
    if (deleteInstance) {
      await gwFetch(cfg, `/api/sessions/${encodeURIComponent(instanceName)}`, { method: "DELETE" }).catch(() => null);
    }
    return;
  }

  await gwFetch(cfg, `/instance/logout/${encodeURIComponent(instanceName)}`, { method: "DELETE" }).catch(() => null);
  if (deleteInstance) {
    await gwFetch(cfg, `/instance/delete/${encodeURIComponent(instanceName)}`, { method: "DELETE" }).catch(() => null);
  }
}

export async function sendText(
  instanceName: string,
  toPhone: string,
  text: string,
  quotedWaId?: string | null,
  providerOverride?: string | null
): Promise<WaSendResult> {
  const cfg = getGatewayConfig(providerOverride);
  const number = cleanPhoneDigits(toPhone);
  if (!number) throw new Error("Numéro destinataire invalide");

  if (cfg.provider === "waha") {
    const res = await gwFetch(cfg, "/api/sendText", {
      method: "POST",
      body: JSON.stringify({
        session: instanceName,
        chatId: toJid(number),
        text,
        ...(quotedWaId ? { reply_to: quotedWaId } : {}),
      }),
    });
    if (!res.ok) {
      throw new Error(res.data?.message || `Erreur WAHA (${res.status})`);
    }
    return { waMessageId: extractMessageId(res.data), raw: res.data };
  }

  const payload: Record<string, unknown> = {
    number,
    text,
    delay: 800,
  };
  if (quotedWaId) {
    payload.quoted = {
      key: { id: quotedWaId },
    };
  }

  const res = await gwFetch(cfg, `/message/sendText/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(
      res.data?.response?.message?.[0] || res.data?.message || `Erreur Evolution API (${res.status})`
    );
  }
  return { waMessageId: extractMessageId(res.data), raw: res.data };
}

export async function sendAudio(
  instanceName: string,
  toPhone: string,
  audioUrlOrBase64: string,
  providerOverride?: string | null
): Promise<WaSendResult> {
  const cfg = getGatewayConfig(providerOverride);
  const number = cleanPhoneDigits(toPhone);
  if (!number) throw new Error("Numéro destinataire invalide");

  if (cfg.provider === "waha") {
    const res = await gwFetch(cfg, "/api/sendVoice", {
      method: "POST",
      body: JSON.stringify({
        session: instanceName,
        chatId: toJid(number),
        file: { url: audioUrlOrBase64 },
      }),
    });
    if (!res.ok) throw new Error(res.data?.message || `Erreur WAHA audio (${res.status})`);
    return { waMessageId: extractMessageId(res.data), raw: res.data };
  }

  const cleanAudio = audioUrlOrBase64.startsWith("data:")
    ? audioUrlOrBase64.split(",")[1] || audioUrlOrBase64
    : audioUrlOrBase64;

  const res = await gwFetch(cfg, `/message/sendWhatsAppAudio/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    body: JSON.stringify({
      number,
      audio: cleanAudio,
      encoding: true,
    }),
  });
  if (!res.ok) {
    throw new Error(
      res.data?.response?.message?.[0] || res.data?.message || `Erreur Evolution audio (${res.status})`
    );
  }
  return { waMessageId: extractMessageId(res.data), raw: res.data };
}

export async function sendMedia(
  instanceName: string,
  toPhone: string,
  opts: {
    mediatype: "image" | "video" | "document";
    mimetype: string;
    mediaUrlOrBase64: string;
    caption?: string;
    fileName?: string;
  },
  providerOverride?: string | null
): Promise<WaSendResult> {
  const cfg = getGatewayConfig(providerOverride);
  const number = cleanPhoneDigits(toPhone);
  if (!number) throw new Error("Numéro destinataire invalide");

  if (cfg.provider === "waha") {
    const endpoint = opts.mediatype === "image" ? "/api/sendImage" : "/api/sendFile";
    const res = await gwFetch(cfg, endpoint, {
      method: "POST",
      body: JSON.stringify({
        session: instanceName,
        chatId: toJid(number),
        caption: opts.caption || undefined,
        file: {
          mimetype: opts.mimetype,
          filename: opts.fileName || "file",
          url: opts.mediaUrlOrBase64,
        },
      }),
    });
    if (!res.ok) throw new Error(res.data?.message || `Erreur WAHA media (${res.status})`);
    return { waMessageId: extractMessageId(res.data), raw: res.data };
  }

  const cleanMedia = opts.mediaUrlOrBase64.startsWith("data:")
    ? opts.mediaUrlOrBase64.split(",")[1] || opts.mediaUrlOrBase64
    : opts.mediaUrlOrBase64;

  const res = await gwFetch(cfg, `/message/sendMedia/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    body: JSON.stringify({
      number,
      mediatype: opts.mediatype,
      mimetype: opts.mimetype,
      caption: opts.caption || "",
      media: cleanMedia,
      fileName: opts.fileName || "fichier",
    }),
  });
  if (!res.ok) {
    throw new Error(
      res.data?.response?.message?.[0] || res.data?.message || `Erreur Evolution media (${res.status})`
    );
  }
  return { waMessageId: extractMessageId(res.data), raw: res.data };
}

export async function sendReaction(
  instanceName: string,
  toPhone: string,
  targetWaId: string,
  emoji: string,
  fromMe = false,
  providerOverride?: string | null
): Promise<WaSendResult> {
  const cfg = getGatewayConfig(providerOverride);
  const number = cleanPhoneDigits(toPhone);
  if (!number) throw new Error("Numéro destinataire invalide");

  if (cfg.provider === "waha") {
    const res = await gwFetch(cfg, "/api/reaction", {
      method: "PUT",
      body: JSON.stringify({
        session: instanceName,
        messageId: targetWaId,
        reaction: emoji,
      }),
    });
    if (!res.ok) throw new Error(res.data?.message || `Erreur WAHA reaction (${res.status})`);
    return { waMessageId: extractMessageId(res.data), raw: res.data };
  }

  const res = await gwFetch(cfg, `/message/sendReaction/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    body: JSON.stringify({
      key: {
        remoteJid: toJid(number),
        fromMe,
        id: targetWaId,
      },
      reaction: emoji,
    }),
  });
  if (!res.ok) {
    throw new Error(
      res.data?.response?.message?.[0] || res.data?.message || `Erreur Evolution reaction (${res.status})`
    );
  }
  return { waMessageId: extractMessageId(res.data), raw: res.data };
}

export async function markRead(
  instanceName: string,
  toPhone: string,
  messageId: string,
  providerOverride?: string | null
): Promise<boolean> {
  const cfg = getGatewayConfig(providerOverride);
  const number = cleanPhoneDigits(toPhone);
  if (!number || !messageId) return false;

  if (cfg.provider === "waha") {
    const res = await gwFetch(cfg, "/api/sendSeen", {
      method: "POST",
      body: JSON.stringify({
        session: instanceName,
        chatId: toJid(number),
        messageId,
      }),
    }).catch(() => null);
    return !!res?.ok;
  }

  const res = await gwFetch(cfg, `/chat/markMessageAsRead/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    body: JSON.stringify({
      readMessages: [
        {
          remoteJid: toJid(number),
          fromMe: false,
          id: messageId,
        },
      ],
    }),
  }).catch(() => null);
  return !!res?.ok;
}

export async function downloadMediaBase64(
  instanceName: string,
  rawKey: Record<string, unknown>,
  providerOverride?: string | null
): Promise<{ base64: string; mimetype?: string } | null> {
  const cfg = getGatewayConfig(providerOverride);
  if (cfg.provider === "waha") return null;

  const res = await gwFetch(cfg, `/chat/getBase64FromMediaMessage/${encodeURIComponent(instanceName)}`, {
    method: "POST",
    body: JSON.stringify({
      message: { key: rawKey },
      convertToMp4: false,
    }),
  }).catch(() => null);

  if (!res?.ok || !res.data?.base64) return null;
  return {
    base64: String(res.data.base64),
    mimetype: res.data?.mimetype ? String(res.data.mimetype) : undefined,
  };
}
