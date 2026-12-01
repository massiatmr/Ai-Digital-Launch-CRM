// Sends an email reply to a lead from the CRM Conversations view,
// using workspace custom SMTP if enabled, or Resend directly (RESEND_API_KEY),
// and records the message in email_send_log + lead_activities + lead_conversation_state.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";
import { escapeHtml, maskEmail } from "../_shared/internalAuth.ts";
import { buildWorkspaceReplyTo, getDefaultFromEmail, sendViaResend } from "../_shared/resend.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return json({ error: "Unauthorized" }, 401);
    }

    const admin = createClient(SUPABASE_URL, SERVICE_KEY);
    const { data: { user }, error: authErr } = await admin.auth.getUser(token);
    if (authErr || !user) {
      return json({ error: "Unauthorized" }, 401);
    }

    const body = await req.json().catch(() => ({}));
    const leadId = typeof body.lead_id === "string" ? body.lead_id.trim() : "";
    const message = typeof body.message === "string" ? body.message.trim() : "";
    const rawSubject = typeof body.subject === "string" ? body.subject.trim() : "";

    if (!leadId || !message) {
      return json({ error: "lead_id et message requis" }, 400);
    }

    const { data: lead, error: leadErr } = await admin
      .from("leads")
      .select("id, name, email, owner_id, workspace_id")
      .eq("id", leadId)
      .is("deleted_at", null)
      .maybeSingle();

    if (leadErr || !lead) return json({ error: "Lead introuvable" }, 404);
    const recipientEmail = typeof lead.email === "string" ? lead.email.trim() : "";
    if (!recipientEmail) return json({ error: "Ce lead n'a pas d'adresse email" }, 400);

    // Verify caller has access to this lead (owner, workspace member, or admin)
    let allowed = lead.owner_id === user.id;
    if (!allowed && lead.workspace_id) {
      const { data: isMember } = await admin.rpc("is_workspace_member", {
        _workspace_id: lead.workspace_id,
        _user_id: user.id,
      });
      if (isMember === true) allowed = true;
    }
    if (!allowed) {
      const { data: isAdmin } = await admin.rpc("has_role", { _user_id: user.id, _role: "admin" });
      if (isAdmin === true) allowed = true;
    }
    if (!allowed) return json({ error: "Forbidden" }, 403);

    let workspaceName = "Digital Launch CRM";
    if (lead.workspace_id) {
      const { data: ws } = await admin
        .from("workspaces")
        .select("company_name")
        .eq("id", lead.workspace_id)
        .maybeSingle();
      if (ws?.company_name) workspaceName = ws.company_name;
    }

    const subject = (rawSubject || `Message de ${workspaceName}`).replace(/[\r\n]+/g, " ");
    const safeHtmlBody = escapeHtml(message).replace(/\n/g, "<br/>");
    const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#ffffff;font-family:'Plus Jakarta Sans',Arial,sans-serif;color:#111827;">
  <div style="max-width:560px;margin:0 auto;padding:24px;font-size:15px;line-height:1.6;">
    ${safeHtmlBody}
    <p style="margin:28px 0 0;font-size:12px;color:#6b7280;">— ${escapeHtml(workspaceName)}</p>
  </div>
</body></html>`;

    const replyTo = buildWorkspaceReplyTo({ workspaceId: lead.workspace_id, leadId: lead.id });
    const messageId = `conv-email-${lead.id}-${Date.now()}`;

    // Check if workspace has custom SMTP enabled
    let useWorkspaceSmtp = false;
    if (lead.workspace_id) {
      const { data: smtpCfg } = await admin
        .from("workspace_smtp_settings")
        .select("enabled, host, username, password")
        .eq("workspace_id", lead.workspace_id)
        .maybeSingle();
      const c = smtpCfg as Record<string, unknown> | null;
      useWorkspaceSmtp = !!(c?.enabled && c.host && c.username && c.password);
    }

    let resendId: string | null = null;
    let sendErrorMessage: string | null = null;

    if (!useWorkspaceSmtp && Deno.env.get("RESEND_API_KEY")) {
      try {
        const res = await sendViaResend({
          to: [recipientEmail],
          from: getDefaultFromEmail(),
          subject,
          html,
          text: message,
          replyTo,
        });
        resendId = res.id || null;
      } catch (e) {
        sendErrorMessage = e instanceof Error ? e.message : String(e);
      }
    } else {
      const { data: sendData, error: sendErr } = await admin.functions.invoke("send-smtp-email", {
        body: {
          to: [recipientEmail],
          subject,
          html,
          text: message,
          replyTo,
          workspaceId: lead.workspace_id ?? null,
          leadId: lead.id,
        },
        headers: { Authorization: `Bearer ${SERVICE_KEY}` },
      });

      if (sendErr || (sendData as any)?.error) {
        let detail = (sendData as any)?.error || sendErr?.message || "Erreur envoi email";
        try {
          const ctx = (sendErr as any)?.context;
          if (ctx && typeof ctx.json === "function") {
            const parsed = await ctx.json();
            if (parsed?.error) detail = parsed.error;
          }
        } catch {
          // ignore
        }
        sendErrorMessage = String(detail);
      } else {
        resendId = (sendData as any)?.id || null;
      }
    }

    if (sendErrorMessage) {
      try {
        await admin.from("email_send_log").insert({
          message_id: messageId,
          template_name: "conversation-email",
          recipient_email: recipientEmail,
          status: "failed",
          error_message: sendErrorMessage.slice(0, 1000),
          metadata: { direction: "outbound", lead_id: lead.id, workspace_id: lead.workspace_id, subject },
        });
      } catch {
        // ignore log insert error
      }
      return json({ error: sendErrorMessage }, 502);
    }

    const nowIso = new Date().toISOString();

    try {
      await admin.from("email_send_log").insert({
        message_id: messageId,
        template_name: "conversation-email",
        recipient_email: recipientEmail,
        status: "sent",
        metadata: {
          direction: "outbound",
          resend_id: resendId,
          lead_id: lead.id,
          workspace_id: lead.workspace_id,
          subject: subject.slice(0, 140),
        },
      });
    } catch (e) {
      console.error("email_send_log insert failed:", e);
    }

    try {
      await admin.from("lead_activities").insert({
        lead_id: lead.id,
        owner_id: user.id,
        workspace_id: lead.workspace_id,
        activity_type: "email",
        description: `📤 ${subject}\n\n${message}`.slice(0, 4000),
      });
    } catch (e) {
      console.error("lead_activities insert failed:", e);
    }

    try {
      const { data: convState } = await admin
        .from("lead_conversation_state")
        .select("state")
        .eq("lead_id", lead.id)
        .maybeSingle();

      if (convState) {
        await admin
          .from("lead_conversation_state")
          .update({ last_outbound_at: nowIso })
          .eq("lead_id", lead.id);
      } else {
        await admin.from("lead_conversation_state").insert({
          lead_id: lead.id,
          owner_id: lead.owner_id,
          workspace_id: lead.workspace_id,
          last_outbound_at: nowIso,
          state: "CONTACTED",
        });
      }
    } catch (e) {
      console.error("lead_conversation_state update failed:", e);
    }

    console.log("Conversation email sent", { lead_id: lead.id, to: maskEmail(recipientEmail), resendId });
    return json({ ok: true, id: resendId });
  } catch (e) {
    console.error("[send-lead-email] unexpected error:", e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
