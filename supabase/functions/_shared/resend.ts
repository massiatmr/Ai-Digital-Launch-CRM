// Shared Resend email sender and Standard Webhooks / Svix signature verifier.
// Replaces the legacy @lovable.dev/email-js and @lovable.dev/webhooks-js packages.

export interface ResendAttachment {
  filename: string;
  content: string; // base64
  contentType?: string;
}

export interface SendResendEmailParams {
  to: string | string[];
  from?: string;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
  attachments?: ResendAttachment[];
  headers?: Record<string, string>;
  idempotencyKey?: string;
}

export class ResendApiError extends Error {
  status: number;
  retryAfterSeconds: number | null;

  constructor(message: string, status: number, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = "ResendApiError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function getDefaultFromEmail(fallbackFrom?: string): string {
  const configured = Deno.env.get("RESEND_FROM_EMAIL")?.trim().replace(/^["']|["']$/g, "");
  const configuredName = Deno.env.get("RESEND_FROM_NAME")?.trim().replace(/^["']|["']$/g, "");
  if (configured) {
    if (configured.includes("<")) return configured;
    return configuredName ? `"${configuredName}" <${configured}>` : configured;
  }
  if (fallbackFrom?.trim()) return fallbackFrom.trim();
  const name = configuredName || "Digital Launch CRM";
  return `"${name}" <noreply@go.digitallaunch-llc.com>`;
}

export function extractDomainFromAddress(address: string): string | null {
  const match = address.match(/@([a-zA-Z0-9.-]+)/);
  if (!match) return null;
  const domain = match[1].toLowerCase().replace(/\.+$/, "");
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) ? domain : null;
}

export function buildWorkspaceReplyTo(opts: {
  workspaceId?: string | null;
  leadId?: string | null;
}): string | undefined {
  const from = getDefaultFromEmail();
  const domain = extractDomainFromAddress(from);
  if (!domain || domain === "resend.dev") return undefined;

  // RFC 5321 restricts the email local-part to 64 characters max.
  // Putting both w_<uuid> and l_<uuid> reaches 83 chars and triggers Resend 422.
  // Prefer l_<leadId> (44 chars total) when available since inbound resolution
  // looks up the lead directly and already derives workspace_id from the lead.
  let tag: string | null = null;
  if (opts.leadId && /^[0-9a-f-]{36}$/i.test(opts.leadId)) {
    tag = `l_${opts.leadId.toLowerCase()}`;
  } else if (opts.workspaceId && /^[0-9a-f-]{36}$/i.test(opts.workspaceId)) {
    tag = `w_${opts.workspaceId.toLowerCase()}`;
  }
  if (!tag) return undefined;

  const localPart = `reply+${tag}`;
  if (localPart.length > 64) return undefined;
  return `${localPart}@${domain}`;
}

export function parseReplyToTags(recipients: string[]): {
  workspaceId?: string;
  leadId?: string;
} {
  let workspaceId: string | undefined;
  let leadId: string | undefined;
  for (const raw of recipients) {
    const emailMatch = String(raw || "").match(/<([^>]+)>/);
    const addr = (emailMatch ? emailMatch[1] : String(raw || "")).trim();
    const plusIdx = addr.indexOf("+");
    const atIdx = addr.indexOf("@");
    if (plusIdx === -1 || atIdx === -1 || plusIdx > atIdx) continue;
    const tagPart = addr.slice(plusIdx + 1, atIdx);
    const wMatch = tagPart.match(/w_([0-9a-f-]{36})/i);
    const lMatch = tagPart.match(/l_([0-9a-f-]{36})/i);
    if (wMatch && !workspaceId) workspaceId = wMatch[1].toLowerCase();
    if (lMatch && !leadId) leadId = lMatch[1].toLowerCase();
  }
  return { workspaceId, leadId };
}

export function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function sendViaResend(params: SendResendEmailParams): Promise<{ id: string; from: string }> {
  const apiKey = Deno.env.get("RESEND_API_KEY")?.trim();
  if (!apiKey) {
    throw new ResendApiError("RESEND_API_KEY secret is not configured", 500, null);
  }

  const from = getDefaultFromEmail(params.from);
  const toList = (Array.isArray(params.to) ? params.to : [params.to])
    .map((e) => String(e || "").trim())
    .filter(Boolean);

  if (toList.length === 0) {
    throw new ResendApiError("No valid recipient email address provided", 400, null);
  }

  const body: Record<string, unknown> = {
    from,
    to: toList,
    subject: params.subject,
  };

  if (params.html) body.html = params.html;
  body.text = params.text || (params.html ? htmlToPlainText(params.html) : params.subject);
  if (params.replyTo) body.reply_to = params.replyTo;
  if (params.headers && Object.keys(params.headers).length > 0) body.headers = params.headers;
  if (params.attachments && params.attachments.length > 0) {
    body.attachments = params.attachments.map((a) => ({
      filename: a.filename,
      content: a.content,
      ...(a.contentType ? { content_type: a.contentType } : {}),
    }));
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  if (params.idempotencyKey) {
    headers["Idempotency-Key"] = params.idempotencyKey;
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const retryAfterRaw = res.headers.get("retry-after");
    const retryAfterParsed = retryAfterRaw ? Number.parseInt(retryAfterRaw, 10) : NaN;
    const retryAfterSeconds = Number.isFinite(retryAfterParsed) ? retryAfterParsed : null;

    let errorMessage = `Resend API error (${res.status})`;
    try {
      const errJson = await res.json();
      if (errJson?.message) errorMessage = `Resend API (${res.status}): ${errJson.message}`;
    } catch {
      const errText = await res.text().catch(() => "");
      if (errText) errorMessage = `Resend API (${res.status}): ${errText.slice(0, 300)}`;
    }
    throw new ResendApiError(errorMessage, res.status, retryAfterSeconds);
  }

  const data = await res.json().catch(() => ({}));
  return { id: String(data?.id || ""), from };
}

export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

/**
 * Verifies Standard Webhooks (webhook-id/timestamp/signature, used by Supabase Auth Hooks)
 * and Svix webhooks (svix-id/timestamp/signature, used by Resend Webhooks).
 */
export async function verifyStandardWebhook(
  req: Request,
  rawBody: string,
  secret: string,
  toleranceSeconds = 300,
): Promise<void> {
  const msgId = req.headers.get("webhook-id") || req.headers.get("svix-id");
  const timestamp = req.headers.get("webhook-timestamp") || req.headers.get("svix-timestamp");
  const sigHeader = req.headers.get("webhook-signature") || req.headers.get("svix-signature");

  if (!msgId || !timestamp || !sigHeader) {
    throw new Error("missing_webhook_headers");
  }

  const tsNum = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(tsNum)) {
    throw new Error("invalid_timestamp");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > toleranceSeconds) {
    throw new Error("stale_timestamp");
  }

  const candidates = secret
    .trim()
    .replace(/^["']|["']$/g, "")
    .split(/[\r\n;]+|,(?=whsec_)/)
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);

  const signatures = sigHeader
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    let normalizedSecret = candidate;
    if (normalizedSecret.startsWith("v1,")) {
      normalizedSecret = normalizedSecret.slice(3);
    }
    const keyBytes = normalizedSecret.startsWith("whsec_")
      ? decodeBase64ToBytes(normalizedSecret.slice(6))
      : new TextEncoder().encode(normalizedSecret);

    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const signedContent = new TextEncoder().encode(`${msgId}.${timestamp}.${rawBody}`);
    const expectedBytes = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, signedContent));
    const expectedB64 = bytesToBase64(expectedBytes);

    for (const sig of signatures) {
      const [version, value] = sig.split(",", 2);
      if (version === "v1" && value && constantTimeEqual(value, expectedB64)) {
        return;
      }
    }
  }

  throw new Error("invalid_signature");
}
