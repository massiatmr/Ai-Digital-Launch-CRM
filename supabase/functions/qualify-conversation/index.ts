// Analyse une conversation WhatsApp : extrait BANT-light, classe l'intention, déclenche actions auto.
// Appelée par whatsapp-webhook (fire-and-forget) après chaque inbound.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { LITE_TEXT_MODEL, Type, callGeminiTool, hasGeminiApiKey, type FunctionDeclaration } from "../_shared/gemini.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  // Accept either the service role key (server-to-server from triggers/webhooks)
  // or a valid user JWT (when called from the app via supabase.functions.invoke).
  const authHeader = req.headers.get("authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  let authorized = false;
  let isServiceRole = false;
  let userBearer: string | null = null;
  if (bearer && bearer === SERVICE_KEY) {
    authorized = true;
    isServiceRole = true;
  } else if (bearer) {
    try {
      const userClient = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, {
        global: { headers: { Authorization: `Bearer ${bearer}` } },
      });
      const { data, error } = await userClient.auth.getClaims(bearer);
      if (!error && data?.claims?.sub) {
        authorized = true;
        userBearer = bearer;
      }
    } catch (_) { /* ignore */ }
  }
  if (!authorized) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const { lead_id, relaunch } = await req.json();
    if (!lead_id) {
      return new Response(JSON.stringify({ error: "lead_id required" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const admin = createClient(SUPABASE_URL, SERVICE_KEY);

    // For non-service-role callers, enforce RLS on lead lookup so users
    // cannot trigger qualification on leads they don't own/access.
    if (!isServiceRole && userBearer) {
      const userClient = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, {
        global: { headers: { Authorization: `Bearer ${userBearer}` } },
      });
      const { data: accessible } = await userClient
        .from("leads").select("id").eq("id", lead_id).maybeSingle();
      if (!accessible) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    const { data: lead } = await admin
      .from("leads")
      .select("id, owner_id, workspace_id, name, status, message, offer_id")
      .eq("id", lead_id)
      .maybeSingle();
    if (!lead) {
      return new Response(JSON.stringify({ error: "Lead not found" }), {
        status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Relance manuelle "Relancer avec Lia" : autorise l'IA sur une conversation ancienne (1h)
    if (relaunch === true && !isServiceRole) {
      const { error: relErr } = await admin.from("lead_activities").insert({
        lead_id, owner_id: lead.owner_id, activity_type: "relance",
        description: "Conversation relancée manuellement avec Lia",
      } as any);
      if (relErr) {
        console.error("lia relaunch marker insert failed", relErr.message);
        return new Response(JSON.stringify({ error: "relaunch_failed" }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // Garde-fou : si la conversation est déjà BOOKED/CLOSED ou résolue, on n'enchaîne plus
    // aucune action (sinon l'IA renvoie un "c'est noté" à chaque "Oui"/"Parfait" du lead
    // après la création du booking).
    const { data: convState } = await admin
      .from("lead_conversation_state")
      .select("state, resolved_at")
      .eq("lead_id", lead_id)
      .maybeSingle();
    if (convState && (convState.state === "BOOKED" || convState.state === "CLOSED" || convState.resolved_at)) {
      return new Response(
        JSON.stringify({ ok: true, skipped: true, reason: `conversation_${convState.state ?? "resolved"}` }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // Settings (pour modèle + prompt custom)
    const QUALIFY_SETTINGS_COLS = "qualify_system_prompt, qualify_model, auto_stop_on_not_interested, propose_meeting_dedup_minutes, slot_confirmation_dedup_minutes";
    let settings: any = null;
    if (lead.workspace_id) {
      const { data } = await admin.from("followup_automation_settings").select(QUALIFY_SETTINGS_COLS).eq("workspace_id", lead.workspace_id).maybeSingle();
      settings = data;
    }
    if (!settings) {
      const { data } = await admin.from("followup_automation_settings").select(QUALIFY_SETTINGS_COLS).eq("owner_id", lead.owner_id).is("workspace_id", null).maybeSingle();
      settings = data;
    }

    const { data: history } = await admin
      .from("whatsapp_messages")
      .select("id, direction, content, sent_at")
      .eq("lead_id", lead_id)
      .order("sent_at", { ascending: false })
      .limit(12);

    const ordered = (history ?? []).reverse();
    const transcript = ordered.map((m: any) => `[${m.direction === "inbound" ? "LEAD" : "MOI"}] ${String(m.content || "").slice(0, 500)}`).join("\n");
    const lastInbound = ordered.filter((m: any) => m.direction === "inbound").slice(-1)[0];

    const DEFAULT_QUALIFY_PROMPT = `Tu es un analyste commercial. Analyse une conversation WhatsApp et retourne UN SEUL objet JSON via l'outil "save_qualification".

Schéma:
- pain_point: 1 phrase courte décrivant le problème principal du lead (vide si inconnu)
- urgency: "immediate" | "weeks" | "months" | "unclear"
- budget_signal: "yes" | "no" | "unknown" (yes = signe que le budget existe)
- decision_maker: "yes" | "no" | "unknown"
- objections: tableau de strings (objections explicitement formulées : "trop cher", "pas le bon moment", "déjà un prestataire", etc.)
- interest_level: 0-100 (0 = veut être laissé tranquille, 100 = prêt à signer)
- intent: "ready_to_book" | "confirms_slot" | "objection" | "not_interested" | "info_request" | "wrong_person" | "qualification_in_progress" | "unknown"
  • ready_to_book = lead demande un créneau/lien/RDV pour la PREMIÈRE fois OU refuse les créneaux proposés et en redemande d'autres OU propose lui-même un jour/une heure (même si on n'a pas encore proposé)
  • confirms_slot = MOI ai proposé EXPLICITEMENT un ou plusieurs créneaux dans les messages précédents ET le lead vient d'en accepter UN qui correspond EXACTEMENT à un créneau que j'ai proposé (même jour, même heure).
  • Si le lead répond seulement avec un jour vague ou une partie de journée (ex: "plutôt vendredi", "le matin", "vendredi matin") sans heure exacte proposée par MOI, c'est ready_to_book, PAS confirms_slot.
  • Si le lead propose une heure DIFFÉRENTE de ce que j'ai proposé (ex: je propose 11h/13h, il dit "18h ça marche"), c'est ready_to_book, PAS confirms_slot.
  • not_interested = "non merci", "stop", "pas intéressé", "ne me contactez plus"
  • wrong_person = "ce n'est pas moi", "mauvais numéro"
- summary: 1-2 phrases résumant l'état actuel pour préparer la prochaine réponse
- confirmed_date: si intent=confirms_slot, date du créneau accepté au format YYYY-MM-DD (résous "vendredi", "demain", etc. par rapport à aujourd'hui). Sinon "".
- confirmed_time: si intent=confirms_slot, heure exacte au format HH:MM 24h (Europe/Paris). Sinon "".

Sois STRICT : si le lead n'a rien dit clairement, mets "unknown" / "unclear" / 0.
IMPORTANT pour confirms_slot : l'heure ET le jour acceptés doivent correspondre EXACTEMENT à un créneau que j'ai proposé auparavant. Toute heure inventée par le lead, tout jour vague ou toute partie de journée vague = ready_to_book.`;

    const systemPrompt = (settings?.qualify_system_prompt?.trim()) || DEFAULT_QUALIFY_PROMPT;

    const userPrompt = `Lead : ${lead.name}
Message initial du formulaire : ${lead.message || "(aucun)"}
Statut CRM actuel : ${lead.status}

Conversation WhatsApp (ordre chronologique) :
${transcript || "(aucun message)"}

Analyse maintenant.`;

    if (!hasGeminiApiKey()) {
      return new Response(JSON.stringify({ error: "GEMINI_API_KEY missing" }), {
        status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const saveQualificationDecl: FunctionDeclaration = {
      name: "save_qualification",
      description: "Sauvegarde la qualification structurée du lead.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          pain_point: { type: Type.STRING },
          urgency: { type: Type.STRING, enum: ["immediate", "weeks", "months", "unclear"] },
          budget_signal: { type: Type.STRING, enum: ["yes", "no", "unknown"] },
          decision_maker: { type: Type.STRING, enum: ["yes", "no", "unknown"] },
          objections: { type: Type.ARRAY, items: { type: Type.STRING } },
          interest_level: { type: Type.INTEGER, description: "Score d'intérêt entier entre 0 et 100" },
          intent: { type: Type.STRING, enum: ["ready_to_book", "confirms_slot", "objection", "not_interested", "info_request", "wrong_person", "qualification_in_progress", "unknown"] },
          summary: { type: Type.STRING },
          confirmed_date: { type: Type.STRING, description: "YYYY-MM-DD si intent=confirms_slot, sinon ''" },
          confirmed_time: { type: Type.STRING, description: "HH:MM 24h Europe/Paris si intent=confirms_slot, sinon ''" },
        },
        required: ["pain_point", "urgency", "budget_signal", "decision_maker", "objections", "interest_level", "intent", "summary", "confirmed_date", "confirmed_time"],
      },
    };

    const toolRes = await callGeminiTool({
      model: settings?.qualify_model || LITE_TEXT_MODEL,
      systemInstruction: systemPrompt,
      contents: userPrompt,
      functionDeclarations: [saveQualificationDecl],
      allowedFunctionNames: ["save_qualification"],
      maxOutputTokens: 350,
      thinkingLevel: "minimal",
    });

    if (!toolRes.args) {
      return new Response(JSON.stringify({ error: "No tool call returned" }), {
        status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const q: any = {
      ...toolRes.args,
      interest_level: Math.max(0, Math.min(100, Math.round(Number(toolRes.args.interest_level ?? 0)))),
    };

    // Upsert qualification
    await admin.from("lead_qualification").upsert({
      lead_id,
      owner_id: lead.owner_id,
      workspace_id: lead.workspace_id,
      pain_point: q.pain_point,
      urgency: q.urgency,
      budget_signal: q.budget_signal,
      decision_maker: q.decision_maker,
      objections: q.objections,
      interest_level: q.interest_level,
      intent: q.intent,
      summary: q.summary,
      last_qualified_at: new Date().toISOString(),
    } as any, { onConflict: "lead_id" });

    // Tag du dernier inbound avec l'intent détecté
    if (lastInbound) {
      await admin.from("whatsapp_messages").update({ intent: q.intent } as any).eq("id", lastInbound.id);
    }

    const autoStop = settings?.auto_stop_on_not_interested !== false;
    const proposeDedupMin = settings?.propose_meeting_dedup_minutes ?? 10;
    const slotConfirmDedupMin = settings?.slot_confirmation_dedup_minutes ?? 5;

    // Actions auto selon intent
    const actions: string[] = [];

    if ((q.intent === "not_interested" || q.intent === "wrong_person") && autoStop) {
      await admin.from("lead_followup_tasks")
        .update({ status: "cancelled", error_message: `Auto-stop: intent=${q.intent}` } as any)
        .eq("lead_id", lead_id)
        .in("status", ["pending", "scheduled"]);
      if (lead.status !== "lost" && lead.status !== "won") {
        await admin.from("leads").update({
          status: "lost",
          lost_reason: q.intent === "wrong_person" ? "Mauvaise personne (WhatsApp)" : "Désintéressé via WhatsApp",
        } as any).eq("id", lead_id);
      }
      actions.push("auto_stop_lost");
    } else if (q.intent === "ready_to_book") {
      const dedupAgo = new Date(Date.now() - proposeDedupMin * 60 * 1000).toISOString();
      const { data: existing } = await admin
        .from("lead_followup_tasks")
        .select("id, status, executed_at, created_at")
        .eq("lead_id", lead_id)
        .eq("task_type", "propose_meeting")
        .or(`status.in.(pending,scheduled,processing),and(status.eq.sent,executed_at.gte.${dedupAgo}),and(created_at.gte.${dedupAgo})`)
        .limit(1);
      if (!existing?.length) {
        await admin.from("lead_followup_tasks").insert({
          lead_id,
          owner_id: lead.owner_id,
          workspace_id: lead.workspace_id,
          task_type: "propose_meeting",
          status: "scheduled",
          scheduled_at: new Date().toISOString(),
          step_order: 80,
        } as any);
        actions.push("scheduled_booking_push");
      } else {
        actions.push("skipped_duplicate_propose_meeting");
      }
    } else if (q.intent === "confirms_slot") {
      // Vérification de la disponibilité réelle du créneau accepté.
      // Si le créneau n'est PAS dans les dispos (ex: lead invente une heure non proposée,
      // ou créneau réservé entre temps), on rebascule sur ready_to_book → propose_meeting.
      let slotIsValid = true;
      const cDate = (q.confirmed_date || "").trim();
      const cTime = (q.confirmed_time || "").trim();
      if (lead.offer_id && /^\d{4}-\d{2}-\d{2}$/.test(cDate) && /^\d{1,2}:\d{2}$/.test(cTime)) {
        const normTime = cTime.length === 4 ? `0${cTime}` : cTime;
        try {
          const availRes = await fetch(`${SUPABASE_URL}/functions/v1/check-availability`, {
            method: "POST",
            headers: { Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", apikey: SERVICE_KEY },
            body: JSON.stringify({ offer_id: lead.offer_id, date: cDate }),
          });
          if (availRes.ok) {
            const avail = await availRes.json();
            const slots: string[] = Array.isArray(avail?.slots) ? avail.slots : [];
            slotIsValid = slots.includes(normTime);
          }
        } catch (e) {
          console.error("availability check failed:", e);
          // En cas d'erreur réseau, on laisse passer (fallback sur AI prompt qui re-vérifie).
        }
      } else {
        // Pas d'infos précises → on laisse l'AI gérer dans slot_confirmation prompt.
      }

      if (!slotIsValid) {
        // Bascule en propose_meeting : on annule la confirmation, on re-propose des dispos réelles.
        const dedupAgo = new Date(Date.now() - proposeDedupMin * 60 * 1000).toISOString();
        const { data: existing } = await admin
          .from("lead_followup_tasks")
          .select("id")
          .eq("lead_id", lead_id)
          .eq("task_type", "propose_meeting")
          .or(`status.in.(pending,scheduled,processing),and(status.eq.sent,executed_at.gte.${dedupAgo}),and(created_at.gte.${dedupAgo})`)
          .limit(1);
        if (!existing?.length) {
          await admin.from("lead_followup_tasks").insert({
            lead_id,
            owner_id: lead.owner_id,
            workspace_id: lead.workspace_id,
            task_type: "propose_meeting",
            status: "scheduled",
            scheduled_at: new Date().toISOString(),
            step_order: 80,
          } as any);
          actions.push("rejected_invalid_slot_propose_meeting");
        } else {
          actions.push("rejected_invalid_slot_skipped_duplicate");
        }
      } else {
        const dedupAgo = new Date(Date.now() - slotConfirmDedupMin * 60 * 1000).toISOString();
        const { data: existingConfirm } = await admin
          .from("lead_followup_tasks")
          .select("id")
          .eq("lead_id", lead_id)
          .eq("task_type", "qualification")
          .eq("message_variant", "slot_confirmation")
          .or(`status.in.(pending,scheduled,processing),and(created_at.gte.${dedupAgo})`)
          .limit(1);
        if (!existingConfirm?.length) {
          await admin.from("lead_followup_tasks").insert({
            lead_id,
            owner_id: lead.owner_id,
            workspace_id: lead.workspace_id,
            task_type: "qualification",
            message_variant: "slot_confirmation",
            status: "scheduled",
            scheduled_at: new Date().toISOString(),
            step_order: 85,
          } as any);
          actions.push("scheduled_slot_confirmation");
        } else {
          actions.push("skipped_duplicate_confirmation");
        }
      }
    } else if (["qualification_in_progress", "info_request", "objection", "unknown"].includes(q.intent)) {
      const lastInboundAt = lastInbound?.sent_at ?? new Date(Date.now() - 60 * 1000).toISOString();
      const activeQualificationUntil = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      const { data: existingQualification } = await admin
        .from("lead_followup_tasks")
        .select("id")
        .eq("lead_id", lead_id)
        .eq("task_type", "qualification")
        // Ignore old placeholder qualification tasks scheduled far in the future.
        // Those placeholders used to block the real AI reply fallback after inbound messages.
        .or(`and(status.in.(pending,scheduled,processing),scheduled_at.lte.${activeQualificationUntil}),and(status.eq.sent,executed_at.gte.${lastInboundAt}),and(created_at.gte.${lastInboundAt})`)
        .limit(1);
      if (!existingQualification?.length) {
        await admin.from("lead_followup_tasks").insert({
          lead_id,
          owner_id: lead.owner_id,
          workspace_id: lead.workspace_id,
          task_type: "qualification",
          status: "scheduled",
          scheduled_at: new Date().toISOString(),
          step_order: 99,
        } as any);
        actions.push("scheduled_contextual_qualification");
      } else {
        actions.push("skipped_duplicate_qualification");
      }
    }

    return new Response(JSON.stringify({ ok: true, qualification: q, actions }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e: any) {
    console.error("qualify-conversation error:", e);
    return new Response(JSON.stringify({ error: String(e?.message ?? e) }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
