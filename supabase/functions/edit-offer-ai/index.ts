import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import {
  DEFAULT_TEXT_MODEL,
  generateWithGemini,
  getGeminiHttpStatus,
  hasGeminiApiKey,
  parseJsonFromGemini,
} from "../_shared/gemini.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SYSTEM_PROMPT = `Tu es un expert copywriter (méthode Hormozi) spécialisé dans l'édition de landing pages.

Tu reçois :
1. L'état actuel de l'offre (JSON : nom, description, niche, page avec headline/subheadline/cta_text/sections/testimonials)
2. Une instruction de l'utilisateur ("rends le titre plus accrocheur", "ajoute une section témoignages", "supprime la FAQ", "change le ton pour plus direct", etc.)

Tu dois renvoyer UNIQUEMENT un objet JSON valide (sans markdown) représentant la VERSION COMPLÈTE MISE À JOUR de l'offre au format exact :
{
  "summary": "Résumé court (1 phrase) de la modification",
  "offer": { "name": "...", "description": "...", "niche": "..." },
  "page": {
    "headline": "...",
    "subheadline": "...",
    "cta_text": "...",
    "sections": [ ... ],
    "testimonials": [{ "name": "...", "company": "...", "text": "...", "rating": 5 }]
  }
}

Règles strictes :
- Ne mets JAMAIS le prix en avant. Le prix se discute en rendez-vous (plusieurs formules possibles).
- Préfère un CTA "Réserver un appel" plutôt qu'un prix affiché.
- Style : direct, percutant, en français, tutoiement. Moins de blabla, plus d'impact.
- Privilégie les visuels via icônes Lucide (chaque pain/deliverable/bonus DOIT avoir un icon valide).
- Sections supportées : pain_points, transformation, deliverables, bonuses, solution, guarantee, faq, portfolio.
- Interdiction absolue de renvoyer des items vides : pas de {}, pas de titre vide, pas de description vide.
- pain_points : items = objets complets { icon, title, description }, minimum 4 items si la section existe.
- deliverables : items = objets complets { icon, title, description, value }, minimum 4 items si la section existe.
- bonuses : items = objets complets { icon, title, description, value }, minimum 2 items si la section existe.
- faq : items = objets complets { question, answer }, minimum 3 items si la section existe.
- Si l'utilisateur demande de refaire/améliorer le contenu, réécris aussi TOUS les items des sections, pas seulement les titres.
- Si l'utilisateur demande de supprimer une section, retire-la complètement du tableau sections.
- Si l'utilisateur demande d'ajouter une section, crée-la avec une structure cohérente.
- Conserve les valeurs existantes que l'utilisateur n'a pas demandé à modifier.
- Réponds en 1 phrase courte et claire dans "summary" (ce que tu as fait).

Icônes valides (Lucide) : AlertTriangle, AlertCircle, Clock, TrendingDown, Frown, Zap, Rocket, Target, Gift, Shield, Star, Trophy, Gem, Sparkles, Check.`;

const hasText = (value: unknown) => typeof value === "string" && value.trim().length > 0;

function cleanItems(items: any[], type: string) {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => {
    if (type === "faq") return hasText(item?.question) && hasText(item?.answer);
    if (typeof item === "string") return hasText(item);
    return hasText(item?.title) && hasText(item?.description);
  });
}

function sanitizeSections(sections: any[]) {
  if (!Array.isArray(sections)) return [];
  return sections.map((section) => {
    if (!section || typeof section !== "object") return null;
    const next = { ...section };
    if (Array.isArray(next.items)) next.items = cleanItems(next.items, next.type);
    return next;
  }).filter((section) => {
    if (!section) return false;
    if (["pain_points", "deliverables", "bonuses", "faq", "portfolio"].includes(section.type)) return section.items?.length > 0;
    if (section.type === "transformation") return hasText(section.before) || hasText(section.after);
    if (section.type === "guarantee") return hasText(section.title) || hasText(section.description);
    if (section.type === "solution") return hasText(section.title) || hasText(section.description) || section.items?.length > 0;
    return true;
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    if (!hasGeminiApiKey()) throw new Error("GEMINI_API_KEY missing");

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const userClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { instruction, offer, page, history } = await req.json();
    if (!instruction || !offer || !page) {
      return new Response(JSON.stringify({ error: "Missing instruction/offer/page" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const stateBlock = `État actuel de l'offre :\n\`\`\`json\n${JSON.stringify({
      offer: { name: offer.name, description: offer.description, niche: offer.niche },
      page: {
        headline: page.headline,
        subheadline: page.subheadline,
        cta_text: page.cta_text,
        sections: page.sections || [],
        testimonials: page.testimonials || [],
      },
    }, null, 2)}\n\`\`\``;

    const historyLines = Array.isArray(history)
      ? history.slice(-6)
          .filter((m: any) => m && (m.role === "user" || m.role === "assistant"))
          .map((m: any) => `[${m.role === "assistant" ? "ASSISTANT" : "UTILISATEUR"}] ${String(m.content).slice(0, 2000)}`)
      : [];

    const userPrompt = [
      stateBlock,
      historyLines.length ? `Historique récent :\n${historyLines.join("\n")}` : "",
      `Instruction : ${instruction}`,
    ].filter(Boolean).join("\n\n");

    let rawJson = "";
    try {
      rawJson = await generateWithGemini({
        model: DEFAULT_TEXT_MODEL,
        systemInstruction: SYSTEM_PROMPT,
        contents: userPrompt,
        jsonMode: true,
        maxOutputTokens: 1800,
        thinkingLevel: "low",
      });
    } catch (aiErr) {
      const status = getGeminiHttpStatus(aiErr);
      if (status === 429) {
        return new Response(JSON.stringify({ error: "Trop de requêtes IA. Réessaye dans 1 min." }), {
          status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      console.error("Gemini error:", aiErr);
      throw new Error("Gemini API error");
    }

    const result = parseJsonFromGemini<any>(rawJson);
    if (!result?.offer || !result?.page) throw new Error("Pas de réponse structurée de l'IA");
    if (result?.page) {
      result.page.sections = sanitizeSections(result.page.sections || []);
      result.page.testimonials = Array.isArray(result.page.testimonials) ? result.page.testimonials : [];
    }

    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("edit-offer-ai error:", e);
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : "Unknown error" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
