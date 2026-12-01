import { isServiceRoleToken } from "../_shared/internalAuth.ts";
// Cron: process booking_wa_reminders due → send rendered template text via WhatsApp QR gateway.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";
import { templateGreetingName } from "../_shared/whatsappPersonalization.ts";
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

function fmtParis(dateStr: string, time: string) {
  try {
    const d = new Date(`${dateStr}T${time}:00`);
    const dateFmt = new Intl.DateTimeFormat("fr-FR", {
      timeZone: "Europe/Paris",
      weekday: "long",
      day: "numeric",
      month: "long",
    }).format(d);
    return { date: dateFmt, time };
  } catch {
    return { date: dateStr, time };
  }
}

function renderVar(tpl: string, vars: Record<string, string>): string {
  if (!tpl) return "";
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const bearer = req.headers.get("Authorization")?.replace("Bearer ", "") ?? "";
  const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  let authorized = bearer.length > 0 && bearer === SERVICE_KEY;
  if (!authorized && bearer) authorized = await isServiceRoleToken(bearer);
  if (!authorized) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, SERVICE_KEY);

  const nowIso = new Date().toISOString();
  const sixHoursAgoIso = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();

  const { data: expired } = await supabase
    .from("booking_wa_reminders")
    .update({ status: "skipped", error_message: "expired (>6h late)", sent_at: nowIso })
    .eq("status", "pending")
    .lt("scheduled_at", sixHoursAgoIso)
    .select("id");

  const { data: due, error } = await supabase
    .from("booking_wa_reminders")
    .select("id, booking_id, type")
    .eq("status", "pending")
    .lte("scheduled_at", nowIso)
    .gte("scheduled_at", sixHoursAgoIso)
    .limit(50);

  if (error) {
    return new Response(JSON.stringify({ error: error.message, expired: expired?.length ?? 0 }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const results: any[] = [];

  for (const row of due ?? []) {
    try {
      const { data: booking } = await supabase
        .from("bookings")
        .select("id, name, email, phone, booking_date, time_slot, meet_link, workspace_id, owner_id, lead_id, offer_id")
        .eq("id", row.booking_id)
        .maybeSingle();
      if (!booking) {
        await supabase
          .from("booking_wa_reminders")
          .update({ status: "failed", error_message: "booking not found", sent_at: nowIso })
          .eq("id", row.id);
        results.push({ id: row.id, status: "failed" });
        continue;
      }

      if (!booking.workspace_id) {
        await supabase
          .from("booking_wa_reminders")
          .update({ status: "skipped", error_message: "no workspace", sent_at: nowIso })
          .eq("id", row.id);
        continue;
      }

      const { data: cfg } = await supabase
        .from("workspace_booking_wa_templates")
        .select("enabled, template_id, language, variables_map")
        .eq("workspace_id", booking.workspace_id)
        .eq("type", row.type)
        .maybeSingle();

      if (!cfg || !cfg.enabled || !cfg.template_id) {
        await supabase
          .from("booking_wa_reminders")
          .update({
            status: "skipped",
            error_message: cfg ? "disabled or no template" : "no config",
            sent_at: nowIso,
          })
          .eq("id", row.id);
        continue;
      }

      const phoneRaw =
        booking.phone ||
        (booking.lead_id
          ? (await supabase.from("leads").select("phone").eq("id", booking.lead_id).maybeSingle()).data?.phone
          : null);
      const phone = normalizePhone(phoneRaw);
      if (!phone) {
        await supabase
          .from("booking_wa_reminders")
          .update({ status: "skipped", error_message: "no phone", sent_at: nowIso })
          .eq("id", row.id);
        continue;
      }

      let offerName = "";
      if (booking.offer_id) {
        const { data: o } = await supabase.from("offers").select("name").eq("id", booking.offer_id).maybeSingle();
        offerName = (o as any)?.name || "";
      }

      const { data: tpl } = await supabase
        .from("whatsapp_templates")
        .select("name, language, body_text")
        .eq("id", cfg.template_id)
        .maybeSingle();
      if (!tpl) {
        await supabase
          .from("booking_wa_reminders")
          .update({ status: "failed", error_message: "template missing", sent_at: nowIso })
          .eq("id", row.id);
        continue;
      }

      const { data: waCfg } = await supabase
        .from("whatsapp_config")
        .select("instance_name, connection_status, provider, is_active")
        .eq("workspace_id", booking.workspace_id)
        .eq("is_active", true)
        .maybeSingle();
      if (!waCfg || !(waCfg as any).instance_name || (waCfg as any).connection_status !== "connected") {
        await supabase
          .from("booking_wa_reminders")
          .update({ status: "failed", error_message: "WhatsApp QR non connecté", sent_at: nowIso })
          .eq("id", row.id);
        continue;
      }

      const { date: dateStr, time: timeStr } = fmtParis(booking.booking_date, booking.time_slot);
      const contact = booking.lead_id
        ? (await supabase.from("leads").select("name, company_name").eq("id", booking.lead_id).maybeSingle()).data
        : null;
      const renderVars: Record<string, string> = {
        name: templateGreetingName(contact?.name || booking.name, contact?.company_name, tpl.body_text || ""),
        date: dateStr,
        time: timeStr,
        offer_name: offerName,
        meet_url: booking.meet_link || "",
      };

      const vmap = (cfg.variables_map ?? {}) as Record<string, string>;
      const keys = Object.keys(vmap).sort((a, b) => Number(a) - Number(b));
      const variables = keys.map((k) => renderVar(vmap[k], renderVars));
      const messageBody =
        renderTemplateBody(String((tpl as any).body_text || ""), variables) ||
        `[Modèle: ${(tpl as any).name}]${variables.length ? ` ${variables.join(" | ")}` : ""}`;

      const sent = await sendText(
        (waCfg as any).instance_name,
        phone,
        messageBody,
        null,
        (waCfg as any).provider,
      );

      if (booking.lead_id) {
        await supabase.from("whatsapp_messages").insert({
          lead_id: booking.lead_id,
          owner_id: booking.owner_id,
          workspace_id: booking.workspace_id,
          direction: "outbound",
          content: messageBody,
          message_type: "template",
          status: "sent",
          wa_message_id: sent.waMessageId,
          metadata: { booking_id: booking.id, reminder_type: row.type, source: "booking_wa_reminders" },
        } as any);
      }

      await supabase
        .from("booking_wa_reminders")
        .update({ status: "sent", sent_at: new Date().toISOString() })
        .eq("id", row.id);
      results.push({ id: row.id, status: "sent" });
    } catch (e) {
      await supabase
        .from("booking_wa_reminders")
        .update({ status: "failed", error_message: String(e).slice(0, 500), sent_at: new Date().toISOString() })
        .eq("id", row.id);
      results.push({ id: row.id, status: "failed", error: String(e) });
    }
  }

  return new Response(JSON.stringify({ processed: results.length, expired: expired?.length ?? 0, results }), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
});
