// Email sender: uses a workspace's own custom SMTP when enabled,
// otherwise sends via Resend (RESEND_API_KEY) with optional SMTP env fallback.
import nodemailer from "npm:nodemailer@6.9.16";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.99.1";
import { isServiceRoleRequest } from "../_shared/internalAuth.ts";
import { getDefaultFromEmail, sendViaResend } from "../_shared/resend.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface Attachment {
  filename: string;
  content: string; // base64
  contentType?: string;
}

interface Payload {
  to: string | string[];
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
  attachments?: Attachment[];
  /** When set, the workspace's own SMTP settings are used if enabled & complete. */
  workspaceId?: string | null;
  /** Optional lead ID to tag Reply-To so client replies route straight to that lead/workspace. */
  leadId?: string | null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  // Require service role — this endpoint is internal-only
  if (!(await isServiceRoleRequest(req))) {
    return new Response(JSON.stringify({ error: "Forbidden" }), {
      status: 403,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  let payload: Payload;
  try {
    payload = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "invalid json" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const { to, subject, html, text, replyTo, attachments, workspaceId, leadId } = payload;

  if (!to || !subject || (!html && !text)) {
    return new Response(JSON.stringify({ error: "to, subject and html/text required" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // ---- 1. Check workspace-specific custom SMTP override first
  let SMTP_HOST = Deno.env.get("SMTP_HOST");
  let SMTP_PORT = Number(Deno.env.get("SMTP_PORT") || "587");
  let SMTP_USER = Deno.env.get("SMTP_USER");
  let SMTP_PASSWORD = Deno.env.get("SMTP_PASSWORD");
  let SMTP_FROM_EMAIL = Deno.env.get("SMTP_FROM") || SMTP_USER;
  let SMTP_FROM_NAME = Deno.env.get("SMTP_FROM_NAME") || "Digital Launch Agency";
  let usedWorkspaceSmtp = false;

  if (workspaceId) {
    try {
      const admin = createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      );
      const { data: cfg } = await admin
        .from("workspace_smtp_settings")
        .select("enabled, host, port, username, password, from_email, from_name")
        .eq("workspace_id", workspaceId)
        .maybeSingle();
      const c = cfg as Record<string, unknown> | null;
      if (c?.enabled && c.host && c.username && c.password) {
        SMTP_HOST = String(c.host);
        SMTP_PORT = Number(c.port || 587);
        SMTP_USER = String(c.username);
        SMTP_PASSWORD = String(c.password);
        SMTP_FROM_EMAIL = String(c.from_email || c.username);
        SMTP_FROM_NAME = String(c.from_name || SMTP_FROM_NAME);
        usedWorkspaceSmtp = true;
      }
    } catch (e) {
      console.error("workspace smtp lookup failed, falling back to default:", e);
    }
  }

  // ---- 2. If no workspace SMTP override, prefer Resend API
  if (!usedWorkspaceSmtp && Deno.env.get("RESEND_API_KEY")) {
    try {
      const { buildWorkspaceReplyTo } = await import("../_shared/resend.ts");
      const sender = getDefaultFromEmail();
      const effectiveReplyTo = replyTo || buildWorkspaceReplyTo({ workspaceId, leadId });
      const res = await sendViaResend({
        to,
        from: sender,
        subject,
        html,
        text,
        replyTo: effectiveReplyTo,
        attachments,
      });
      return new Response(
        JSON.stringify({ ok: true, id: res.id, sender: res.from, provider: "resend", workspaceSmtp: false }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    } catch (e) {
      console.error("Resend send failed:", e);
      return new Response(
        JSON.stringify({ error: e instanceof Error ? e.message : String(e) }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
  }

  // ---- 3. Use workspace SMTP (or legacy global SMTP env if RESEND_API_KEY is unset)
  const SMTP_FROM = SMTP_FROM_EMAIL?.includes("<")
    ? SMTP_FROM_EMAIL
    : `"${SMTP_FROM_NAME}" <${SMTP_FROM_EMAIL}>`;

  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASSWORD) {
    return new Response(
      JSON.stringify({ error: "Email provider not configured (set RESEND_API_KEY secret)" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  const useTls = SMTP_PORT === 465;

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: useTls,
    auth: { user: SMTP_USER, pass: SMTP_PASSWORD },
  });

  try {
    const plainText =
      text ||
      (html
        ? html
            .replace(/<style[\s\S]*?<\/style>/gi, "")
            .replace(/<[^>]+>/g, "")
            .replace(/\s+/g, " ")
            .trim()
        : "");

    await transporter.sendMail({
      from: SMTP_FROM!,
      to,
      replyTo,
      subject,
      text: plainText,
      html,
      encoding: "base64",
      textEncoding: "base64",
      attachments: attachments?.map((a) => ({
        filename: a.filename,
        content: a.content,
        encoding: "base64",
        contentType: a.contentType,
      })),
    });

    return new Response(
      JSON.stringify({ ok: true, sender: SMTP_FROM, provider: "smtp", workspaceSmtp: usedWorkspaceSmtp }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (e) {
    console.error("SMTP send failed:", e);
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
