// AI Assistant Chat — unified intent classifier + proposer
// Returns ONE of: question / update_lead / create_lead / booking / reminder
// NEVER writes to DB — backend only proposes, the frontend confirms & applies.

import {
  LITE_TEXT_MODEL,
  Type,
  callGeminiTool,
  getGeminiHttpStatus,
  hasGeminiApiKey,
  type FunctionDeclaration,
} from "../_shared/gemini.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

type ChatMsg = { role: "user" | "assistant"; content: string };

const SYSTEM_PROMPT = `Tu es l'assistant IA d'un CRM de vente. Tu réponds en français, avec un ton chaleureux et concis (style ChatGPT).

Pour CHAQUE message utilisateur, tu dois choisir UN SEUL outil parmi :
- answer_question : pour toute question, analyse, résumé, conseil ou conversation libre. Pas d'écriture en base.
- propose_update_lead : si l'utilisateur veut modifier un lead existant (statut, score, note, prochaine action…). Tu DOIS référencer un lead par son id depuis le contexte.
- propose_create_lead : si l'utilisateur veut créer un NOUVEAU lead/prospect/contact.
- propose_booking : si l'utilisateur veut prendre/vérifier un rendez-vous (RDV, créneau, meeting, appel programmé).
- propose_reminder : si l'utilisateur veut créer un rappel ou une tâche pour le suivi d'un lead.

RÈGLES STRICTES :
1. Tu ne fais JAMAIS d'action sans passer par un outil "propose_*". Aucune écriture directe.
2. Pour update_lead/reminder, identifie le lead via le contexte fourni (leads_index). Si tu n'es pas sûr, utilise answer_question pour demander une précision.
3. assistant_reply doit être un message court et naturel qui annonce ce que tu proposes (ex: "Ok, je prépare la mise à jour de Marc Dupont…").
4. Pour answer_question, donne une vraie réponse complète et utile (markdown autorisé).
5. Réponds dans la même langue que l'utilisateur (français par défaut).`;

const functionDeclarations: FunctionDeclaration[] = [
  {
    name: "answer_question",
    description: "Répondre à une question / discussion sans modifier la base.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        assistant_reply: { type: Type.STRING, description: "Réponse complète à afficher dans le chat (markdown ok)." },
      },
      required: ["assistant_reply"],
    },
  },
  {
    name: "propose_update_lead",
    description: "Proposer la mise à jour d'un lead existant (à confirmer côté UI).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        assistant_reply: { type: Type.STRING },
        lead_id: { type: Type.STRING, description: "ID du lead depuis leads_index." },
        lead_name: { type: Type.STRING },
        changes: {
          type: Type.OBJECT,
          properties: {
            status: { type: Type.STRING, enum: ["new", "contacted", "qualified", "proposal", "won", "lost", "ghost"] },
            score: { type: Type.STRING, enum: ["hot", "warm", "cold"] },
            show_status: { type: Type.STRING, enum: ["pending", "show", "noshow"] },
            email: { type: Type.STRING },
            phone: { type: Type.STRING },
            company_name: { type: Type.STRING },
            sales_angle: { type: Type.STRING },
            next_action: { type: Type.STRING },
            next_action_date: { type: Type.STRING, description: "ISO date" },
            notes_append: { type: Type.STRING, description: "Note à AJOUTER aux notes existantes." },
            lost_reason: { type: Type.STRING },
          },
        },
        summary: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Résumé lisible de chaque changement." },
      },
      required: ["assistant_reply", "lead_id", "lead_name", "changes", "summary"],
    },
  },
  {
    name: "propose_create_lead",
    description: "Proposer la création d'un nouveau lead (à confirmer côté UI).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        assistant_reply: { type: Type.STRING },
        fields: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING },
            email: { type: Type.STRING },
            phone: { type: Type.STRING },
            company_name: { type: Type.STRING },
            source: { type: Type.STRING, enum: ["facebook", "website", "google_sheets", "manual", "other", "organic_social", "recommendation", "google_my_business"] },
            score: { type: Type.STRING, enum: ["hot", "warm", "cold"] },
            status: { type: Type.STRING, enum: ["new", "contacted", "qualified", "proposal", "won", "lost", "ghost"] },
            message: { type: Type.STRING },
            notes: { type: Type.STRING },
          },
          required: ["name"],
        },
      },
      required: ["assistant_reply", "fields"],
    },
  },
  {
    name: "propose_booking",
    description: "Proposer un rendez-vous (vérification de dispo + confirmation côté UI).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        assistant_reply: { type: Type.STRING },
        date: { type: Type.STRING, description: "Date ISO YYYY-MM-DD" },
        time_slot: { type: Type.STRING, description: "HH:MM optionnel" },
        lead_id: { type: Type.STRING },
        contact_name: { type: Type.STRING },
        contact_email: { type: Type.STRING },
        contact_phone: { type: Type.STRING },
        notes: { type: Type.STRING },
      },
      required: ["assistant_reply", "date"],
    },
  },
  {
    name: "propose_reminder",
    description: "Proposer un rappel/tâche à confirmer.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        assistant_reply: { type: Type.STRING },
        lead_id: { type: Type.STRING },
        lead_name: { type: Type.STRING },
        action: { type: Type.STRING, description: "Description du rappel." },
        due_date: { type: Type.STRING, description: "ISO datetime." },
      },
      required: ["assistant_reply", "lead_id", "action", "due_date"],
    },
  },
];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    if (!hasGeminiApiKey()) throw new Error("GEMINI_API_KEY missing");

    // Require authenticated caller
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    try {
      const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.45.0");
      const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY") || "";
      const userClient = createClient(
        Deno.env.get("SUPABASE_URL")!,
        anonKey,
        { global: { headers: { Authorization: authHeader } } }
      );
      const token = authHeader.replace("Bearer ", "");
      const { data: userData, error: userErr } = await userClient.auth.getUser(token);
      if (userErr || !userData?.user?.id) {
        console.error("auth getUser failed", userErr?.message);
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    } catch (e) {
      console.error("auth check crashed", e instanceof Error ? e.message : e);
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body = await req.json();
    const messages: ChatMsg[] = (Array.isArray(body?.messages) ? body.messages.slice(-8) : [])
      .filter((m: any) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .map((m: any) => ({ role: m.role, content: String(m.content).slice(0, 2000) }));
    const rawCtx = body?.context && typeof body.context === "object" ? body.context : {};
    const ctx = JSON.stringify(rawCtx).length <= 45_000
      ? rawCtx
      : {
          pipeline_summary: String(rawCtx.pipeline_summary || "").slice(0, 1500),
          leads_index: String(rawCtx.leads_index || "").slice(0, 35_000),
        };

    const today = new Date().toISOString().slice(0, 10);
    const contextPreamble = `Contexte CRM (date du jour: ${today}).
Tu as accès à toutes les infos ci-dessous pour répondre, analyser, agréger, classer, filtrer par date et résumer SANS demander à l'utilisateur de te les fournir.
Chaque lead a des champs datés (format YYYY-MM-DD) : cree_le, maj_le, perdu_le (pour les leads perdus), next_le, last_contact. Tu PEUX et DOIS filtrer par fenêtre temporelle (ex: "10 derniers jours", "ce mois-ci", "cette semaine") en comparant ces dates à la date du jour.
Les champs demande, notes, resume_ia, angle_vente, qualification, budget_signal, besoin, objections, echanges_recents et activites contiennent les détails bruts/importés/conversationnels. Utilise-les pour déduire les infos métier même si elles ne sont pas dans une colonne dédiée (ex: nombre de véhicules, flotte, budget probable, urgence, qualité du lead).
Si l'utilisateur demande "les plus qualifiés", classe en priorité par interet/100, score, statut qualifié/proposition, signaux de budget, urgence, besoin explicite et échanges récents. Si l'utilisateur demande "plus de 3 véhicules", cherche aussi dans demande/notes/résumé/conversation des formulations comme "4 véhicules", "flotte", "camions", "utilitaires", "voitures".
Si une donnée demandée est présente ou déductible dans le contexte, réponds directement avec les chiffres/listes filtrés. Ne dis JAMAIS "je ne peux pas filtrer par date" ou "je n'ai pas accès" avant d'avoir cherché dans tous ces champs. Si une donnée reste incertaine, donne un classement avec le niveau de confiance et cite le signal utilisé.

${ctx.pipeline_summary ? "=== Pipeline ===\n" + ctx.pipeline_summary : ""}
${ctx.leads_index ? "\n=== Leads enrichis (id | nom | champs clés | détails bruts | qualification | derniers échanges) ===\n" + ctx.leads_index : ""}`;

    const geminiContents = (messages.length ? messages : [{ role: "user" as const, content: "Bonjour" }]).map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

    let toolRes: Awaited<ReturnType<typeof callGeminiTool>>;
    try {
      toolRes = await callGeminiTool({
        model: LITE_TEXT_MODEL,
        systemInstruction: `${SYSTEM_PROMPT}\n\n${contextPreamble}`,
        contents: geminiContents,
        functionDeclarations,
        maxOutputTokens: 800,
        thinkingLevel: "low",
      });
    } catch (aiErr) {
      const status = getGeminiHttpStatus(aiErr);
      if (status === 429) {
        return new Response(JSON.stringify({ error: "Trop de requêtes IA, réessaie dans un instant." }), {
          status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      console.error("Gemini error", aiErr);
      return new Response(JSON.stringify({ error: "Gemini API error" }), {
        status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!toolRes.name) {
      // Fallback : pas de tool, on renvoie le contenu textuel
      return new Response(JSON.stringify({
        intent: "question",
        assistant_reply: toolRes.text || "Désolé, je n'ai pas compris.",
        payload: null,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const fnName = toolRes.name;
    const args: Record<string, any> = { ...(toolRes.args || {}) };

    const intentMap: Record<string, string> = {
      answer_question: "question",
      propose_update_lead: "update_lead",
      propose_create_lead: "create_lead",
      propose_booking: "booking",
      propose_reminder: "reminder",
    };

    const intent = intentMap[fnName] || "question";
    const assistant_reply = args.assistant_reply || "";
    delete args.assistant_reply;

    return new Response(JSON.stringify({
      intent,
      assistant_reply,
      payload: Object.keys(args).length ? args : null,
    }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (e) {
    console.error("ai-assistant-chat error", e);
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : "Unknown error" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
