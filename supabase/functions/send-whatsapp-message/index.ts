// Envoie un message WhatsApp texte libre à un lead via la passerelle QR (Evolution / WAHA)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { renderTemplateBody, sendText } from "../_shared/waGateway.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let p = raw.replace(/[^\d+]/g, "");
  if (p.startsWith("00")) p = "+" + p.slice(2);
  if (p.startsWith("0") && p.length === 10) p = "+33" + p.slice(1);
  if (!p.startsWith("+")) p = "+" + p;
  return p.replace(/^\+/, "");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { lead_id, message, reply_to_wa_id, template } = await req.json();
    if (!lead_id || (!template && !message?.trim())) {
      return new Response(JSON.stringify({ error: "Missing lead_id or message/template" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: lead } = await supabase.from("leads").select("*").eq("id", lead_id).maybeSingle();
    if (!lead) {
      return new Response(JSON.stringify({ error: "Lead not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let settings: any = null;
    if (lead.workspace_id) {
      const { data } = await admin
        .from("followup_automation_settings")
        .select("dry_run")
        .eq("workspace_id", lead.workspace_id)
        .maybeSingle();
      settings = data;
    }
    if (!settings) {
      const { data } = await admin
        .from("followup_automation_settings")
        .select("dry_run")
        .eq("owner_id", user.id)
        .is("workspace_id", null)
        .maybeSingle();
      settings = data;
    }
    const dryRun = settings?.dry_run !== false;

    // Resolve local template text if template payload is provided (mode QR = envoi texte libre)
    let textToSend = String(message || "");
    let storedType = "text";
    let templateMeta: any = null;
    if (template) {
      storedType = "template";
      const vars = Array.isArray(template.variables) ? template.variables : [];
      let rendered = "";
      try {
        let tplQuery = admin
          .from("whatsapp_templates")
          .select("body_text")
          .eq("name", template.name)
          .eq("language", template.language || "fr");
        if (lead.workspace_id) tplQuery = tplQuery.eq("workspace_id", lead.workspace_id);
        let { data: tpl } = await tplQuery.limit(1).maybeSingle();
        if (!tpl?.body_text) {
          const { data: anyTpl } = await admin
            .from("whatsapp_templates")
            .select("body_text")
            .eq("name", template.name)
            .limit(1)
            .maybeSingle();
          tpl = anyTpl as any;
        }
        if (tpl?.body_text) {
          rendered = renderTemplateBody(tpl.body_text, vars);
        }
      } catch { /* ignore */ }
      textToSend = rendered || String(message || "") || (vars.length ? vars.join(" ") : `[Modèle: ${template.name}]`);
      templateMeta = { name: template.name, language: template.language || "fr", variables: vars };
    }

    let waMessageId: string | null = null;
    let errorMessage: string | null = null;
    let logStatus = dryRun ? "dry_run" : "sent";

    if (!dryRun) {
      let configQuery = admin.from("whatsapp_config").select("*").eq("is_active", true);
      if (lead.workspace_id) {
        configQuery = configQuery.eq("workspace_id", lead.workspace_id);
      } else {
        configQuery = configQuery.eq("owner_id", lead.owner_id).is("workspace_id", null);
      }
      const { data: config } = await configQuery.maybeSingle();

      if (!config || !(config as any).instance_name || (config as any).connection_status !== "connected") {
        errorMessage = "WhatsApp QR non connecté (scannez le QR code dans Paramètres > Intégrations)";
        logStatus = "failed";
      } else {
        const phone = normalizePhone(lead.phone);
        if (!phone) {
          errorMessage = "Téléphone du lead invalide";
          logStatus = "failed";
        } else {
          try {
            const sent = await sendText(
              (config as any).instance_name,
              phone,
              textToSend,
              reply_to_wa_id || null,
              (config as any).provider,
            );
            waMessageId = sent.waMessageId;
            logStatus = "sent";
          } catch (err) {
            errorMessage = err instanceof Error ? err.message : String(err);
            logStatus = "failed";
          }
        }
      }
    }

    let replySnapshot: any = null;
    if (reply_to_wa_id) {
      const { data: orig } = await admin
        .from("whatsapp_messages")
        .select("content, direction, message_type")
        .eq("wa_message_id", reply_to_wa_id)
        .maybeSingle();
      if (orig) {
        replySnapshot = {
          wa_id: reply_to_wa_id,
          direction: (orig as any).direction,
          excerpt: ((orig as any).content || "").slice(0, 120),
          type: (orig as any).message_type,
        };
      }
    }

    await admin.from("whatsapp_messages").insert({
      lead_id,
      owner_id: user.id,
      workspace_id: lead.workspace_id ?? null,
      direction: "outbound",
      content: textToSend,
      message_type: storedType,
      status: logStatus,
      wa_message_id: waMessageId,
      error_message: errorMessage,
      reply_to_wa_id: reply_to_wa_id ?? null,
      reply_to_snapshot: replySnapshot,
      metadata: { sent_by_user: true, ...(templateMeta ? { template: templateMeta } : {}) },
    } as any);

    if (logStatus === "dry_run" && lead.status === "new") {
      await admin
        .from("leads")
        .update({ status: "contacted", last_contacted_at: new Date().toISOString() } as any)
        .eq("id", lead_id);
    }

    if (logStatus === "sent") {
      const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
      const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
      fetch(`${SUPABASE_URL}/functions/v1/detect-booking-from-conversation`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SRK}` },
        body: JSON.stringify({ lead_id }),
      }).catch((e) => console.error("detect-booking invoke failed:", e));
    }

    return new Response(
      JSON.stringify({
        success: logStatus !== "failed",
        dry_run: dryRun,
        status: logStatus,
        error: errorMessage,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (e) {
    console.error("send-whatsapp-message error", e);
    return new Response(
      JSON.stringify({ error: e instanceof Error ? e.message : "Unknown error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
