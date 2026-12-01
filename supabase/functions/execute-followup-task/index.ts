// Exécute une tâche de suivi WhatsApp (passerelle QR) ou Messenger/Instagram (Meta Graph)
import { createClient } from "npm:@supabase/supabase-js@2.45.0";
import { trySwitchToWorkPhone, requeueTask } from "../_shared/workPhoneFallback.ts";
import { greetingInstructions, normalizeTemplateNameVariables } from "../_shared/whatsappPersonalization.ts";
import { LITE_TEXT_MODEL, generateWithGemini, parseJsonFromGemini } from "../_shared/gemini.ts";
import { renderTemplateBody, sendText } from "../_shared/waGateway.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const GRAPH = "https://graph.facebook.com/v21.0";

function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let p = raw.replace(/[^\d+]/g, "");
  if (p.startsWith("00")) p = "+" + p.slice(2);
  if (p.startsWith("0") && p.length === 10) p = "+33" + p.slice(1);
  if (!p.startsWith("+")) p = "+" + p;
  return p.replace(/^\+/, "");
}

function templateKey(taskType: string): string | null {
  switch (taskType) {
    case "initial_message": return "template_initial_id";
    case "followup_1": return "template_followup_1_id";
    case "followup_2": return "template_followup_2_id";
    case "last_followup": return "template_last_followup_id";
    case "template_24h": return "template_reactivation_id";
    default: return null;
  }
}

function intervalMs(value: number | null | undefined, unit: string | null | undefined): number {
  const safeValue = Math.max(1, Number(value || 1));
  switch (unit) {
    case "minutes": return safeValue * 60 * 1000;
    case "days": return safeValue * 24 * 60 * 60 * 1000;
    case "hours":
    default:
      return safeValue * 60 * 60 * 1000;
  }
}

// Tâches qui ne déclenchent PAS d'envoi auto (action humaine requise)
const HUMAN_TASK_TYPES = new Set(["manual_call"]);

async function logAutomationEvent(admin: any, payload: {
  lead_id?: string | null;
  task_id?: string | null;
  owner_id?: string | null;
  workspace_id?: string | null;
  event_type: string;
  level?: string;
  message: string;
  metadata?: Record<string, unknown>;
}) {
  try {
    await admin.from("followup_automation_events").insert({
      lead_id: payload.lead_id ?? null,
      task_id: payload.task_id ?? null,
      owner_id: payload.owner_id,
      workspace_id: payload.workspace_id ?? null,
      event_type: payload.event_type,
      level: payload.level ?? "info",
      message: payload.message,
      metadata: payload.metadata ?? {},
    } as any);
  } catch (e) {
    console.warn("followup automation event log failed", e);
  }
}

async function createManualFallbackTask(admin: any, task: any, lead: any, reason: string) {
  try {
    const scheduledAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    await admin.from("lead_followup_tasks").insert({
      lead_id: task.lead_id,
      owner_id: task.owner_id,
      workspace_id: lead?.workspace_id ?? task.workspace_id ?? null,
      task_type: "manual_call",
      status: "pending",
      scheduled_at: scheduledAt,
      step_order: 98,
      error_message: `Fallback manuel: ${reason}`,
    } as any);
  } catch (e) {
    console.warn("manual fallback task create failed", e);
  }
}

async function generateVariablesWithAI(template: any, lead: any): Promise<string[]> {
  if (template.variables_count === 0) return [];
  const prompt = `Tu génères les variables d'un template WhatsApp.

Template: "${template.body_text}"
Nombre de variables à générer: ${template.variables_count}

Lead:
- Nom: ${lead.name}
- Entreprise: ${lead.company_name || "-"}
- Message initial: ${lead.message || "-"}
- Notes: ${lead.notes || "-"}

Réponds UNIQUEMENT avec un JSON: {"variables": ["valeur1", "valeur2", ...]}
${greetingInstructions(lead.name, lead.company_name)}
Les valeurs doivent être courtes (1-3 mots), naturelles. L'écriture du nom autorisé doit rester inchangée, même en arabe.`;

  const raw = await generateWithGemini({
    model: LITE_TEXT_MODEL,
    contents: prompt,
    jsonMode: true,
    maxOutputTokens: 150,
    thinkingLevel: "minimal",
  });
  const parsed = parseJsonFromGemini<{ variables?: string[] }>(raw, { variables: [] });
  return normalizeTemplateNameVariables(template.body_text, parsed.variables || [], lead.name, lead.company_name);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    const bearer = authHeader?.replace("Bearer ", "") ?? "";
    const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const isServiceRole = bearer.length > 0 && bearer === SERVICE_KEY;
    const isInternalCron = isServiceRole && req.headers.get("x-internal-cron") === "1";
    if (!isServiceRole && !bearer) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });


    // Service-role client (used for cron + reading settings) and a per-user client (when invoked from UI)
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const supabase = isInternalCron
      ? admin
      : createClient(
          Deno.env.get("SUPABASE_URL")!,
          Deno.env.get("SUPABASE_ANON_KEY")!,
          { global: { headers: { Authorization: authHeader! } } }
        );

    const { task_id, custom_message, owner_id: bodyOwnerId } = await req.json();
    if (!task_id) return new Response(JSON.stringify({ error: "Missing task_id" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

    let ownerId: string | null = null;
    if (!isInternalCron) {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      ownerId = user.id;
    }

    // === LOCK ANTI-DOUBLON ATOMIQUE ===
    // On claim la tâche en la passant à 'processing' uniquement si elle est encore 'scheduled' ou 'pending'.
    // Si une autre exécution concurrente l'a déjà claim, l'UPDATE retourne 0 ligne → on abort proprement.
    const { data: claimed, error: claimErr } = await admin
      .from("lead_followup_tasks")
      .update({ status: "processing", updated_at: new Date().toISOString() } as any)
      .eq("id", task_id)
      .in("status", ["scheduled", "pending"])
      .select("id, lead_id, owner_id, workspace_id, task_type, step_order, message_variant, message_content, status")
      .maybeSingle();

    if (claimErr) {
      return new Response(JSON.stringify({ error: "Claim failed", details: claimErr.message }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (!claimed) {
      // Soit la tâche n'existe pas, soit elle a déjà été claim (sent/cancelled/processing/failed)
      const { data: existing } = await admin.from("lead_followup_tasks").select("status").eq("id", task_id).maybeSingle();
      if (!existing) return new Response(JSON.stringify({ error: "Task not found" }), { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: `already_${existing.status}` }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const task = claimed;

    if (isInternalCron) ownerId = task.owner_id;
    else if (task.owner_id !== ownerId) {
      // Rollback du lock si forbidden
      await admin.from("lead_followup_tasks").update({ status: "scheduled" } as any).eq("id", task_id);
      return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Tâches manuelles (appel) : ne rien envoyer, marquer 'pending' (à faire par l'humain dans le CRM)
    if (HUMAN_TASK_TYPES.has(task.task_type)) {
      await admin.from("lead_followup_tasks").update({ status: "pending" } as any).eq("id", task_id);
      return new Response(JSON.stringify({
        ok: true,
        skipped: true,
        reason: "Tâche humaine — aucun envoi automatique. Action requise dans le CRM.",
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Charger lead pour variables/contexte (avant settings → on a besoin de workspace_id)
    const { data: lead } = await supabase
      .from("leads")
      .select("id, name, phone, email, company_name, message, notes, status, source, owner_id, workspace_id, offer_id, meta_page_id")
      .eq("id", task.lead_id)
      .maybeSingle();
    if (!lead) {
      await admin.from("lead_followup_tasks").update({
        status: "failed",
        error_message: "Lead not found",
        updated_at: new Date().toISOString(),
      } as any).eq("id", task_id);
      await logAutomationEvent(admin, {
        lead_id: task.lead_id,
        task_id,
        owner_id: task.owner_id,
        workspace_id: task.workspace_id,
        event_type: "task_failed",
        level: "error",
        message: "Lead introuvable pendant l’exécution de la tâche",
      });
      return new Response(JSON.stringify({ error: "Lead not found" }), { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const [{ data: conversationState }, { data: activeBooking }] = await Promise.all([
      admin.from("lead_conversation_state").select("state, automation_paused_at, snoozed_until, resolved_at").eq("lead_id", task.lead_id).maybeSingle(),
      admin
        .from("bookings")
        .select("id")
        .eq("lead_id", task.lead_id)
        .neq("status", "cancelled")
        .is("deleted_at", null)
        .limit(1)
        .maybeSingle(),
    ]);
    if (conversationState?.state === "BOOKED" || activeBooking) {
      await admin.from("lead_followup_tasks").update({
        status: "cancelled",
        error_message: activeBooking ? `Skipped: booking already exists (${activeBooking.id})` : "Skipped: conversation already booked",
        updated_at: new Date().toISOString(),
      } as any).eq("id", task_id);
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: "already_booked" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Filet de sécurité : automation manuellement pausée, conv snoozée ou résolue → skip
    const nowMs = Date.now();
    const isSnoozed = conversationState?.snoozed_until && new Date(conversationState.snoozed_until).getTime() > nowMs;
    const isPaused = !!conversationState?.automation_paused_at;
    const isResolved = !!conversationState?.resolved_at;
    if (isPaused || isSnoozed || isResolved) {
      const reason = isPaused ? "automation_paused" : isSnoozed ? "snoozed" : "resolved";
      // On garde la tâche en scheduled si snoozée (elle pourra repartir après), sinon cancel
      if (isSnoozed) {
        const newDate = new Date(new Date(conversationState!.snoozed_until!).getTime() + 5 * 60 * 1000).toISOString();
        await admin.from("lead_followup_tasks").update({
          scheduled_at: newDate,
          updated_at: new Date().toISOString(),
        } as any).eq("id", task_id);
      } else {
        await admin.from("lead_followup_tasks").update({
          status: "cancelled",
          error_message: `Skipped: ${reason}`,
          updated_at: new Date().toISOString(),
        } as any).eq("id", task_id);
      }
      return new Response(JSON.stringify({ ok: true, skipped: true, reason }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Charger settings (dry_run + mapping templates) — par workspace si possible, fallback owner legacy
    const EXEC_SETTINGS_COLS = "is_enabled, dry_run, trigger_sources, enable_ab_test, auto_stop_on_not_interested, template_initial_id, template_followup_1_id, template_followup_2_id, template_last_followup_id, template_reactivation_id, ai_model";
    let settings: any = null;
    if (lead.workspace_id) {
      const { data } = await admin
        .from("followup_automation_settings").select(EXEC_SETTINGS_COLS).eq("workspace_id", lead.workspace_id).maybeSingle();
      settings = data;
    }
    if (!settings) {
      const { data } = await admin
        .from("followup_automation_settings").select(EXEC_SETTINGS_COLS).eq("owner_id", ownerId).is("workspace_id", null).maybeSingle();
      settings = data;
    }
    const dryRun = settings?.dry_run !== false; // default true (sécurité)

    // 0. Kill switch : si l'automatisation est désactivée pour ce workspace/owner,
    // on annule la tâche sans envoyer aucun message (protège contre les tâches
    // créées automatiquement par les triggers SQL après une réponse inbound).
    if (settings && settings.is_enabled === false) {
      await admin.from("lead_followup_tasks").update({
        status: "cancelled",
        error_message: "Skipped: automation disabled (is_enabled=false)",
        updated_at: new Date().toISOString(),
      } as any).eq("id", task_id);
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: "automation_disabled" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // === STOP INTELLIGENT ===
    // 1. Skip si lead lost/won
    if (lead.status === "lost" || lead.status === "won") {
      await admin.from("lead_followup_tasks").update({
        status: "cancelled",
        error_message: `Skipped: lead status=${lead.status}`,
      } as any).eq("id", task_id);
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: `lead ${lead.status}` }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 2. Check qualification : reporter si "pas le bon moment" récent
    const { data: qualif } = await admin
      .from("lead_qualification").select("objections, last_qualified_at, intent").eq("lead_id", task.lead_id).maybeSingle();
    if (qualif) {
      const objs: string[] = qualif.objections ?? [];
      const hasBadTiming = objs.some((o) => /pas le bon moment|trop tôt|plus tard|recontacter/i.test(o));
      if (hasBadTiming && qualif.last_qualified_at) {
        const daysSince = (Date.now() - new Date(qualif.last_qualified_at).getTime()) / (1000 * 60 * 60 * 24);
        if (daysSince < 7) {
          const newDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
          await admin.from("lead_followup_tasks").update({
            scheduled_at: newDate,
            error_message: "Reporté +14j (objection 'mauvais moment' < 7j)",
          } as any).eq("id", task_id);
          return new Response(JSON.stringify({ ok: true, deferred: true, new_date: newDate }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }
      // Si auto-stop activé et lead détecté pas intéressé → annule
      if (settings?.auto_stop_on_not_interested !== false &&
          (qualif.intent === "not_interested" || qualif.intent === "wrong_person")) {
        await admin.from("lead_followup_tasks").update({
          status: "cancelled",
          error_message: `Auto-stop: intent=${qualif.intent}`,
        } as any).eq("id", task_id);
        return new Response(JSON.stringify({ ok: true, skipped: true, reason: qualif.intent }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // 3. Escalade : 3+ relances sent consécutives sans aucun inbound après → pause + alerte
    const { count: outboundCount } = await admin
      .from("lead_followup_tasks").select("id", { count: "exact", head: true })
      .eq("lead_id", task.lead_id).eq("status", "sent")
      .in("task_type", ["followup_1", "followup_2", "last_followup", "reactivation"]);
    const { count: inboundCount } = await admin
      .from("whatsapp_messages").select("id", { count: "exact", head: true })
      .eq("lead_id", task.lead_id).eq("direction", "inbound");
    if ((outboundCount ?? 0) >= 3 && (inboundCount ?? 0) === 0) {
      await admin.from("lead_followup_tasks").update({
        status: "cancelled",
        error_message: "Pause auto : 3 relances sans aucune réponse",
      } as any).eq("id", task_id);
      // Annule aussi les tâches futures non-manuelles
      await admin.from("lead_followup_tasks").update({ status: "cancelled" } as any)
        .eq("lead_id", task.lead_id).in("status", ["pending", "scheduled"])
        .neq("task_type", "manual_call");
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: "auto_pause_3_no_reply" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 4. Anti-flood : si un outbound a été envoyé dans les 60 dernières secondes pour ce lead
    // (par une autre tâche), on annule celle-ci pour éviter les doublons. Cas typique :
    // webhook Meta retry → 2 qualify-conversation → 2 propose_meeting tasks créées en race.
    // IMPORTANT : on ne considère que les outbounds POSTÉRIEURS au dernier inbound. Sinon
    // une réponse rapide du lead (<60s après notre message) serait ignorée par l'IA.
    const sixtySecAgo = new Date(Date.now() - 60 * 1000).toISOString();
    const { data: lastInboundRow } = await admin
      .from("whatsapp_messages")
      .select("sent_at")
      .eq("lead_id", task.lead_id)
      .eq("direction", "inbound")
      .order("sent_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const cutoff = lastInboundRow?.sent_at && lastInboundRow.sent_at > sixtySecAgo
      ? lastInboundRow.sent_at
      : sixtySecAgo;
    const { data: recentOutbound } = await admin
      .from("whatsapp_messages")
      .select("id, task_id, sent_at")
      .eq("lead_id", task.lead_id)
      .eq("direction", "outbound")
      .gt("sent_at", cutoff)
      .neq("task_id", task_id)
      .neq("status", "failed") // un envoi échoué ne doit pas bloquer le renvoi (Work Phone)
      .limit(1);
    if (recentOutbound && recentOutbound.length > 0) {
      await admin.from("lead_followup_tasks").update({
        status: "cancelled",
        error_message: "Skipped: outbound récent (<60s) pour ce lead (anti-doublon)",
        updated_at: new Date().toISOString(),
      } as any).eq("id", task_id);
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: "recent_outbound_cooldown" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Helper : récupère la config WhatsApp ACTIVE scopée au workspace du lead
    // (sinon fallback sur l'owner_id si lead sans workspace — legacy)
    const getActiveWaConfig = async () => {
      if (lead.workspace_id) {
        const { data } = await admin
          .from("whatsapp_config")
          .select("*")
          .eq("workspace_id", lead.workspace_id)
          .eq("is_active", true)
          .maybeSingle();
        return data;
      }
      const { data } = await admin
        .from("whatsapp_config")
        .select("*")
        .eq("owner_id", ownerId)
        .is("workspace_id", null)
        .maybeSingle();
      return data;
    };

    // === Détection du canal du lead (whatsapp / messenger / instagram) ===
    // PRIORITÉ : on regarde le canal du dernier message échangé avec ce lead.
    // Un lead peut être créé depuis un form Facebook (source=facebook) puis basculer
    // sur Messenger/Instagram — on doit alors répondre sur le canal où la conv vit,
    // pas sur WhatsApp par défaut. Fallback : lead.source.
    let leadChannel: "whatsapp" | "messenger" | "instagram" = "whatsapp";
    const { data: lastChanRow } = await admin
      .from("whatsapp_messages")
      .select("channel")
      .eq("lead_id", task.lead_id)
      .not("channel", "is", null)
      .order("sent_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const lastChannel = (lastChanRow as any)?.channel as string | undefined;
    if (lastChannel === "messenger" || lastChannel === "instagram" || lastChannel === "whatsapp") {
      leadChannel = lastChannel;
    } else if (lead.source === "messenger") {
      leadChannel = "messenger";
    } else if (lead.source === "instagram") {
      leadChannel = "instagram";
    }
    const isMetaChannel = leadChannel !== "whatsapp";

    // === IA Messenger / Instagram ===
    // Autorisée seulement si le canal est coché dans les sources de l'automation ET
    // (le lead a écrit sur ce canal il y a < 24h OU l'utilisateur a cliqué "Relancer avec Lia"
    // il y a < 1h). Les anciennes conversations ne sont donc jamais relancées seules.
    if (isMetaChannel) {
      const sources: string[] = Array.isArray(settings?.trigger_sources) ? settings.trigger_sources : [];
      let reason: string | null = null;
      if (!sources.includes(leadChannel)) reason = "meta_channel_not_enabled";
      else {
        const since24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const { data: recentIn } = await admin.from("whatsapp_messages").select("id")
          .eq("lead_id", task.lead_id).eq("channel", leadChannel).eq("direction", "inbound")
          .gte("sent_at", since24h).limit(1);
        if (!recentIn?.length) {
          const since1h = new Date(Date.now() - 3600 * 1000).toISOString();
          const { data: relaunch } = await admin.from("lead_activities").select("id")
            .eq("lead_id", task.lead_id).eq("activity_type", "relance").eq("description", "Conversation relancée manuellement avec Lia")
            .gte("created_at", since1h).limit(1);
          if (!relaunch?.length) reason = "meta_conversation_too_old";
        }
      }
      if (reason) {
        await admin
          .from("lead_followup_tasks")
          .update({ status: "cancelled", updated_at: new Date().toISOString(), error_message: `IA Messenger/Instagram: ${reason}` } as any)
          .eq("id", task.id);
        return new Response(JSON.stringify({ skipped: true, reason, channel: leadChannel }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // Helper : envoi via Messenger/IG Graph en utilisant meta_channel_identities du lead
    const sendViaMetaChannel = async (text: string): Promise<{ ok: boolean; messageId: string | null; error: string | null }> => {
      // Récup dernier thread du canal
      const { data: lastMsg } = await admin
        .from("whatsapp_messages")
        .select("external_thread_id")
        .eq("lead_id", task.lead_id)
        .eq("channel", leadChannel)
        .not("external_thread_id", "is", null)
        .order("sent_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const externalThreadId = (lastMsg as any)?.external_thread_id as string | undefined;
      if (!externalThreadId) return { ok: false, messageId: null, error: "No conversation thread for this channel" };

      const { data: identity } = await admin
        .from("meta_channel_identities")
        .select("page_id, page_access_token, instagram_business_account_id, instagram_access_token")
        .eq("page_id", (lead as any).meta_page_id)
        .maybeSingle();
      if (!identity) return { ok: false, messageId: null, error: "No Meta identity for this lead" };

      const igToken = (identity as any).instagram_access_token as string | null;
      const tokens: string[] = leadChannel === "instagram"
        ? ([igToken, identity.page_access_token].filter(Boolean) as string[])
        : [identity.page_access_token].filter(Boolean) as string[];
      const endpoint = leadChannel === "instagram" && (identity as any).instagram_business_account_id
        ? `${GRAPH}/${(identity as any).instagram_business_account_id}/messages`
        : `${GRAPH}/me/messages`;

      let lastErr: any = null;
      for (const tok of tokens) {
        try {
          const r = await fetch(`${endpoint}?access_token=${tok}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ recipient: { id: externalThreadId }, messaging_type: "RESPONSE", message: { text } }),
          });
          const j = await r.json().catch(() => ({}));
          if (r.ok) return { ok: true, messageId: j?.message_id ?? null, error: null };
          lastErr = j?.error ?? j;
        } catch (e) {
          lastErr = { message: e instanceof Error ? e.message : String(e) };
        }
      }
      return { ok: false, messageId: null, error: JSON.stringify(lastErr).slice(0, 500) };
    };

    // Sur canaux Meta : pas de templates WA — on bascule toujours sur IA texte libre
    // (le filtrage fenêtre 24h se fait via la politique Meta côté Graph API).

    // Déterminer si un template est mappé pour ce type de tâche
    // PRIORITÉ 1 : followup_sequence_steps (séquence dynamique configurée par l'owner)
    // PRIORITÉ 2 : followup_automation_settings.template_xxx_id (legacy)
    let tplId: string | null = null;

    // Scope offre : si l'owner a configuré une séquence spécifique à l'offre du lead,
    // on l'utilise en priorité (templates inclus). Sinon on retombe sur la séquence par défaut (offer_id IS NULL).
    const leadOfferId: string | null = (lead as any)?.offer_id ?? null;
    const scopeOwner = (q: any) =>
      lead.workspace_id
        ? q.eq("workspace_id", lead.workspace_id)
        : q.eq("owner_id", ownerId).is("workspace_id", null);

    let useOfferSpecific = false;
    if (leadOfferId) {
      const { data: offerSteps } = await scopeOwner(
        admin.from("followup_sequence_steps").select("id").eq("is_enabled", true).eq("offer_id", leadOfferId)
      ).limit(1);
      useOfferSpecific = Array.isArray(offerSteps) && offerSteps.length > 0;
    }
    const scopeOffer = (q: any) => (useOfferSpecific ? q.eq("offer_id", leadOfferId) : q.is("offer_id", null));

    // Lookup séquence dynamique : par workspace si dispo, sinon par owner, dans le bon scope d'offre
    const { data: stepRows } = await scopeOffer(
      scopeOwner(
        admin
          .from("followup_sequence_steps")
          .select("template_id")
          .eq("task_type", task.task_type)
          .eq("step_order", task.step_order)
          .eq("is_enabled", true)
      )
    ).limit(1);
    const stepRow = stepRows?.[0];
    if (stepRow?.template_id) {
      tplId = stepRow.template_id;
    } else {
      // Fallback : même task_type dans le même scope, peu importe le step_order
      const { data: fbRows } = await scopeOffer(
        scopeOwner(
          admin
            .from("followup_sequence_steps")
            .select("template_id")
            .eq("task_type", task.task_type)
            .eq("is_enabled", true)
        )
      ).order("step_order", { ascending: true }).limit(1);
      if (fbRows?.[0]?.template_id) tplId = fbRows[0].template_id;
    }


    // Fallback final : champs legacy dans followup_automation_settings
    if (!tplId) {
      const tplField = templateKey(task.task_type);
      tplId = tplField && settings ? (settings as any)[tplField] : null;
    }

    let template: any = null;
    if (tplId) {
      const { data: tpl } = await admin
        .from("whatsapp_templates").select("id, body_text, variables_count").eq("id", tplId).maybeSingle();
      template = tpl;
    }

    // Si le lead a déjà initié/répondu sur WhatsApp (conversation ouverte),
    // on ignore le template et on envoie un message texte libre généré par IA
    // (fenêtre 24h Meta ouverte, plus pertinent et plus humain qu'un template).
    if (template && (inboundCount ?? 0) > 0) {
      template = null;
    }
    // Sur Messenger/Instagram, les templates WA ne s'appliquent pas → toujours IA texte libre
    if (isMetaChannel) {
      template = null;
    }

    let messageContent = custom_message || task.message_content;
    let aiGenerated = false;
    let logStatus = dryRun ? "dry_run" : "sent";
    let waMessageId: string | null = null;
    let errorMessage: string | null = null;

    // Mode édition manuelle (custom_message fourni) → on envoie texte libre
    // Sinon : si template mappé, on envoie template. Sinon, on génère via IA.
    // === Garde-fou anti-course non bloquant ===
    // Avant, chaque tâche attendait 30s ici. Le cron backend timeoutait avant la
    // fin du batch, donc les tâches restaient en scheduled/processing et le
    // problème revenait. On garde la protection, mais sans bloquer le worker.
    if (!dryRun) {
      const since = new Date(Date.now() - 20 * 1000).toISOString();
      const { data: recentMsgs } = await admin
        .from("whatsapp_messages")
        .select("id, direction, task_id, sent_at, status")
        .eq("lead_id", task.lead_id)
        .gt("sent_at", since)
        .order("sent_at", { ascending: false })
        .limit(5);
      const hasInbound = (recentMsgs ?? []).some((m: any) => m.direction === "inbound");
      // Un message échoué (ex. mauvais numéro avant bascule Work Phone) n'est pas un doublon.
      const hasOtherOutbound = (recentMsgs ?? []).some(
        (m: any) => m.direction === "outbound" && m.task_id !== task_id && m.status !== "failed",
      );
      if (hasInbound || hasOtherOutbound) {
        await admin.from("lead_followup_tasks").update({
          status: "cancelled",
          error_message: hasInbound
            ? "Annulée : réponse récente du lead détectée avant envoi"
            : "Annulée : un autre message vient déjà d’être envoyé",
          updated_at: new Date().toISOString(),
        } as any).eq("id", task_id);
        return new Response(JSON.stringify({ ok: true, skipped: true, reason: hasInbound ? "inbound_during_safety_delay" : "concurrent_outbound_during_safety_delay" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    const sendViaWhatsAppQr = async (textToSend: string): Promise<void> => {
      const config = await getActiveWaConfig();
      if (!config || !(config as any).instance_name || (config as any).connection_status !== "connected") {
        errorMessage = "WhatsApp QR non connecté";
        logStatus = "failed";
        return;
      }
      const phone = normalizePhone(lead.phone);
      if (!phone) {
        errorMessage = "Téléphone du lead invalide";
        logStatus = "failed";
        return;
      }
      try {
        const sent = await sendText(
          (config as any).instance_name,
          phone,
          textToSend,
          null,
          (config as any).provider,
        );
        waMessageId = sent.waMessageId;
        logStatus = "sent";
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
        logStatus = "failed";
      }
    };

    if (custom_message) {
      messageContent = custom_message;
      if (!dryRun) {
        if (isMetaChannel) {
          const sendRes = await sendViaMetaChannel(messageContent);
          if (!sendRes.ok) { errorMessage = sendRes.error; logStatus = "failed"; }
          else { waMessageId = sendRes.messageId; logStatus = "sent"; }
        } else {
          await sendViaWhatsAppQr(messageContent);
        }
      }
    } else if (template) {
      // Construire le message rempli localement et l'envoyer en texte libre via QR
      const variables = await generateVariablesWithAI(template, lead);
      const preview = renderTemplateBody(template.body_text, variables);
      messageContent = preview;
      aiGenerated = template.variables_count > 0;

      if (!dryRun) {
        await sendViaWhatsAppQr(preview);
      }
    } else {
      const genResp = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/generate-followup-message`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: isInternalCron ? `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` : authHeader!,
          ...(isInternalCron ? { "x-internal-cron": "1", "x-owner-id": ownerId! } : {}),
        },
        body: JSON.stringify({ lead_id: task.lead_id, task_type: task.task_type, variant: task.message_variant ?? (settings?.enable_ab_test ? (Math.random() < 0.5 ? "A" : "B") : undefined) }),
      });
      if (!genResp.ok) {
        const errBody = await genResp.text();
        await admin.from("lead_followup_tasks").update({ status: 'failed', error_message: errBody, updated_at: new Date().toISOString() } as any).eq("id", task_id);
        await createManualFallbackTask(admin, task, lead, "génération IA impossible");
        await logAutomationEvent(admin, {
          lead_id: task.lead_id,
          task_id,
          owner_id: task.owner_id,
          workspace_id: lead.workspace_id ?? null,
          event_type: "task_failed",
          level: "error",
          message: "Génération du message impossible, fallback manuel créé",
          metadata: { error: errBody.slice(0, 200), task_type: task.task_type },
        });
        return new Response(JSON.stringify({ error: "Failed to generate message", details: errBody }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const genData = await genResp.json();
      messageContent = genData.message;
      aiGenerated = true;

      if (!dryRun) {
        if (isMetaChannel) {
          // Messenger / Instagram : respect de la fenêtre 24h Meta
          const { data: lastInbound } = await admin
            .from("whatsapp_messages")
            .select("sent_at")
            .eq("lead_id", task.lead_id)
            .eq("direction", "inbound")
            .order("sent_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          const windowOpen = lastInbound && (Date.now() - new Date(lastInbound.sent_at).getTime() < 24 * 60 * 60 * 1000);
          if (!windowOpen) {
            logStatus = "skipped_no_template";
            errorMessage = "Fenêtre 24h Messenger/Instagram fermée.";
          } else {
            const sendRes = await sendViaMetaChannel(messageContent);
            if (!sendRes.ok) { errorMessage = sendRes.error; logStatus = "failed"; }
            else { waMessageId = sendRes.messageId; logStatus = "sent"; }
          }
        } else {
          // WhatsApp QR : aucune restriction de fenêtre 24h, envoi texte libre direct
          await sendViaWhatsAppQr(messageContent);
        }
      }
    }

    const { error: insertErr } = await admin.from("whatsapp_messages").insert({
      lead_id: task.lead_id,
      owner_id: ownerId,
      workspace_id: lead.workspace_id ?? null,
      direction: 'outbound',
      content: messageContent,
      task_id: task_id,
      status: logStatus,
      wa_message_id: waMessageId,
      error_message: errorMessage,
      channel: leadChannel as any,
    } as any);

    // Anti-doublon : si l'index unique whatsapp_messages_unique_outbound_task rejette l'insert,
    // c'est qu'un message a déjà été envoyé pour cette tâche (race condition).
    // On marque la tâche 'sent' (pour éviter qu'elle reste en 'processing') et on stoppe ici.
    if (insertErr && (insertErr as any).code === "23505") {
      await admin.from("lead_followup_tasks").update({
        status: "sent",
        executed_at: new Date().toISOString(),
        error_message: "Skipped: message already sent for this task (DB unique constraint)",
        updated_at: new Date().toISOString(),
      } as any).eq("id", task_id);
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: "duplicate_message_blocked" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (insertErr) {
      console.error("whatsapp_messages insert error", insertErr);
    }

    const newStatus = logStatus === "failed" ? "failed" : (logStatus === "skipped_no_template" ? "skipped" : "sent");
    await admin.from("lead_followup_tasks").update({
      status: newStatus,
      executed_at: new Date().toISOString(),
      message_content: messageContent,
      ai_generated: aiGenerated,
      error_message: errorMessage,
    } as any).eq("id", task_id);

    if (newStatus === "failed" && waMessageId === null && errorMessage && errorMessage.startsWith("{") && leadChannel === "whatsapp") {
      const newPhone = await trySwitchToWorkPhone(admin, task.lead_id, errorMessage);
      if (newPhone && await requeueTask(admin, task_id)) {
        await logAutomationEvent(admin, {
          lead_id: task.lead_id, task_id, owner_id: ownerId, workspace_id: lead.workspace_id ?? null,
          event_type: "work_phone_fallback", level: "warning",
          message: "Échec WhatsApp sur le numéro principal, nouvel essai sur le Work Phone",
        } as any);
        return new Response(JSON.stringify({ ok: false, requeued_on_work_phone: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    if (newStatus === "failed" || newStatus === "skipped") {
      const reason = errorMessage || `status=${logStatus}`;
      await createManualFallbackTask(admin, task, lead, reason);
      await logAutomationEvent(admin, {
        lead_id: task.lead_id,
        task_id,
        owner_id: ownerId,
        workspace_id: lead.workspace_id ?? null,
        event_type: newStatus === "failed" ? "task_failed" : "task_skipped",
        level: newStatus === "failed" ? "error" : "warn",
        message: "Envoi automatique non effectué, fallback manuel créé",
        metadata: { logStatus, errorMessage: errorMessage ? errorMessage.slice(0, 200) : null, task_type: task.task_type, channel: leadChannel },
      });
    } else {
      await logAutomationEvent(admin, {
        lead_id: task.lead_id,
        task_id,
        owner_id: ownerId,
        workspace_id: lead.workspace_id ?? null,
        event_type: "task_sent",
        message: "Message automatique enregistré",
        metadata: { logStatus, task_type: task.task_type, channel: leadChannel, waMessageId },
      });
    }

    // "new" → "contacted" : sur WhatsApp, on attend la confirmation de livraison
    // (webhook delivered/read). Meta peut accepter puis échouer ensuite.
    if (lead.status === "new" && (logStatus === "dry_run" || (logStatus === "sent" && leadChannel !== "whatsapp"))) {
      await admin.from("leads").update({ status: "contacted" } as any).eq("id", task.lead_id);
    }

    // Si on rattrape une tâche très en retard après un downtime, les étapes suivantes
    // peuvent aussi être déjà dues. On les décale depuis maintenant pour éviter une
    // rafale de relances ou des annulations anti-doublon.
    if ((logStatus === "sent" || logStatus === "dry_run") && typeof task.step_order === "number") {
      try {
        const nowIso = new Date().toISOString();
        const { data: overdueNextTasks } = await admin
          .from("lead_followup_tasks")
          .select("id, task_type, step_order")
          .eq("lead_id", task.lead_id)
          .eq("status", "scheduled")
          .neq("task_type", "manual_call")
          .gt("step_order", task.step_order)
          .lte("scheduled_at", nowIso)
          .order("step_order", { ascending: true });

        for (const nextTask of overdueNextTasks ?? []) {
          const { data: stepCfgRows } = await scopeOffer(
            scopeOwner(
              admin
                .from("followup_sequence_steps")
                .select("delay_value, delay_unit")
                .eq("task_type", (nextTask as any).task_type)
                .eq("step_order", (nextTask as any).step_order)
                .eq("is_enabled", true)
            )
          ).limit(1);
          const stepCfg = stepCfgRows?.[0];

          const nextScheduledAt = new Date(Date.now() + intervalMs((stepCfg as any)?.delay_value, (stepCfg as any)?.delay_unit)).toISOString();
          await admin.from("lead_followup_tasks").update({
            scheduled_at: nextScheduledAt,
            error_message: "Décalée automatiquement après rattrapage d'une tâche en retard",
            updated_at: new Date().toISOString(),
          } as any).eq("id", (nextTask as any).id);
        }
      } catch (rescheduleErr) {
        console.warn("overdue followup reschedule failed", rescheduleErr);
      }
    }

    // Détection auto de RDV confirmé après outbound IA (fire-and-forget).
    // Couvre le cas où l'IA elle-même valide un créneau ("c'est noté pour mardi 12h").
    if (logStatus === "sent" || logStatus === "dry_run") {
      const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
      const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
      fetch(`${SUPABASE_URL}/functions/v1/detect-booking-from-conversation`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SRK}` },
        body: JSON.stringify({ lead_id: task.lead_id }),
      }).catch((e) => console.error("detect-booking invoke failed:", e));
    }

    // Prise de notes IA : uniquement s'il y a au moins 1 nouveau message inbound depuis la dernière mise à jour
    const prevNotesTsMatch = (lead.notes || "").match(/<!-- AI_NOTES_TS:([^ ]+) -->/);
    const prevNotesTs = prevNotesTsMatch ? prevNotesTsMatch[1] : null;
    const hasNewInboundSinceNotes =
      (inboundCount ?? 0) > 0 &&
      (!prevNotesTs || !lastInboundRow?.sent_at || lastInboundRow.sent_at > prevNotesTs);

    if (
      (logStatus === "sent" || logStatus === "dry_run") &&
      task.task_type === "qualification" &&
      hasNewInboundSinceNotes
    ) {
      try {
        const { data: history } = await admin
          .from("whatsapp_messages")
          .select("direction, content, sent_at")
          .eq("lead_id", task.lead_id)
          .order("sent_at", { ascending: false })
          .limit(15);

        const transcript = (history || [])
          .reverse()
          .map((m: any) => `[${m.direction === "inbound" ? "LEAD" : "MOI"}] ${String(m.content || "").slice(0, 400)}`)
          .join("\n");

        const notesPrompt = `Tu es l'assistant commercial. Analyse la conversation WhatsApp ci-dessous et produis des NOTES DE PRÉPARATION D'APPEL synthétiques en français.

Contexte lead :
- Nom : ${lead.name}
- Entreprise : ${lead.company_name || "-"}
- Message initial : ${lead.message || "-"}
- Notes manuelles existantes : ${(lead.notes || "").replace(/<!-- AI_NOTES_START -->[\s\S]*?<!-- AI_NOTES_END -->/, "").trim() || "(aucune)"}

Conversation WhatsApp :
${transcript || "(aucun échange)"}

Produis des notes COURTES et ACTIONNABLES sous ce format markdown EXACT (omet une section si aucune info) :

## 🎯 Besoin
- ...

## 💰 Budget
- ...

## ⏱️ Urgence / Timing
- ...

## 🚨 Objections / Freins
- ...

## ✨ Signaux d'achat
- ...

## 📞 Stratégie pour l'appel
- ...

Règles :
- Va à l'essentiel, pas de blabla
- Si une info manque, n'invente rien — omet la section
- Maximum 2-3 puces par section
- Ton pro, prêt à l'emploi pour un call`;

        const aiNotes = await generateWithGemini({
          model: LITE_TEXT_MODEL,
          contents: notesPrompt,
          maxOutputTokens: 450,
          thinkingLevel: "minimal",
        });
        if (aiNotes) {
          const nowTs = new Date().toISOString();
          const stamp = new Date().toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
          const block = `<!-- AI_NOTES_START -->\n<!-- AI_NOTES_TS:${nowTs} -->\n_🤖 Notes IA mises à jour le ${stamp}_\n\n${aiNotes}\n<!-- AI_NOTES_END -->`;
          const existing = lead.notes || "";
          const blockRegex = /<!-- AI_NOTES_START -->[\s\S]*?<!-- AI_NOTES_END -->/;
          const newNotes = blockRegex.test(existing)
            ? existing.replace(blockRegex, block)
            : (existing.trim() ? existing.trim() + "\n\n" + block : block);
          await admin.from("leads").update({ notes: newNotes } as any).eq("id", task.lead_id);
        }
      } catch (notesErr) {
        console.error("AI notes update error", notesErr);
      }
    }

    return new Response(JSON.stringify({ success: logStatus !== "failed", message: messageContent, dry_run: dryRun, status: logStatus }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (e) {
    console.error("execute-followup-task error", e);
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : "Unknown error" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
});
