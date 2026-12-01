import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import {
  DEFAULT_TEXT_MODEL,
  Type,
  callGeminiTool,
  generateImageWithGemini,
  getGeminiHttpStatus,
  hasGeminiApiKey,
  type FunctionDeclaration,
} from "../_shared/gemini.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface OfferBrief {
  target: string;
  problem: string;
  transformation: string;
  price: string;
  brand_color?: string;
  niche?: string;
}

const SYSTEM_PROMPT = `Tu es un expert copywriter formé à la méthode Alex Hormozi (100M$ Offers).
Tu créés des offres irrésistibles en français : promesse claire, douleurs viscérales, valeur empilée massive, garanties fortes.
Style : direct, percutant, orienté résultat. Tu utilises le "tu". Pas de blabla.`;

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

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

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

    const brief: OfferBrief = await req.json();
    if (!brief.target || !brief.problem || !brief.transformation) {
      return new Response(JSON.stringify({ error: "Brief incomplet" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const userPrompt = `Brief de l'offre :
- Cible : ${brief.target}
- Problème principal : ${brief.problem}
- Transformation promise : ${brief.transformation}
- Prix final souhaité : ${brief.price}
- Niche : ${brief.niche || brief.target}

Génère une offre Hormozi complète et irrésistible.`;

    // === 1) Texte structuré via tool calling ===
    const createOfferDecl: FunctionDeclaration = {
      name: "create_irresistible_offer",
      description: "Génère une offre Hormozi structurée",
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: "Nom commercial court (3-6 mots)" },
          headline: { type: Type.STRING, description: "Promesse principale percutante (1 phrase)" },
          subheadline: { type: Type.STRING, description: "Sous-titre qui précise" },
          price_anchor: { type: Type.STRING, description: "Prix barré ancré (ex: 5000€)" },
          price_final: { type: Type.STRING, description: "Prix final affiché" },
          pain_points: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                icon: { type: Type.STRING, description: "Lucide icon (AlertTriangle, Clock, TrendingDown, Frown, Zap)" },
                title: { type: Type.STRING },
                description: { type: Type.STRING },
              },
              required: ["icon", "title", "description"],
            },
          },
          transformation: {
            type: Type.OBJECT,
            properties: {
              before: { type: Type.STRING },
              after: { type: Type.STRING },
            },
            required: ["before", "after"],
          },
          deliverables: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                icon: { type: Type.STRING, description: "Lucide icon (Rocket, Target, Gift, Shield, Star, Trophy)" },
                title: { type: Type.STRING },
                description: { type: Type.STRING },
                value: { type: Type.STRING, description: "Valeur perçue en €" },
              },
              required: ["icon", "title", "description", "value"],
            },
          },
          bonuses: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                description: { type: Type.STRING },
                value: { type: Type.STRING },
              },
              required: ["title", "description", "value"],
            },
          },
          guarantee: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              description: { type: Type.STRING },
            },
            required: ["title", "description"],
          },
          faq: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                question: { type: Type.STRING },
                answer: { type: Type.STRING },
              },
              required: ["question", "answer"],
            },
          },
          cta_text: { type: Type.STRING },
          image_prompt: {
            type: Type.STRING,
            description: "Prompt anglais pour image hero (style moderne, abstrait, pas de texte)",
          },
        },
        required: ["name", "headline", "subheadline", "price_anchor", "price_final", "pain_points", "transformation", "deliverables", "bonuses", "guarantee", "faq", "cta_text", "image_prompt"],
      },
    };

    let offer: any;
    try {
      const toolRes = await callGeminiTool({
        model: DEFAULT_TEXT_MODEL,
        systemInstruction: SYSTEM_PROMPT,
        contents: userPrompt,
        functionDeclarations: [createOfferDecl],
        allowedFunctionNames: ["create_irresistible_offer"],
        maxOutputTokens: 1500,
        thinkingLevel: "low",
      });
      if (!toolRes.args) throw new Error("Pas de réponse structurée de l'IA");
      offer = toolRes.args;
    } catch (aiErr) {
      const status = getGeminiHttpStatus(aiErr);
      if (status === 429) {
        return new Response(JSON.stringify({ error: "Trop de requêtes IA. Réessaye dans 1 min." }), {
          status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      console.error("AI text error:", aiErr);
      throw new Error("Gemini API error");
    }

    // === 2) Image hero ===
    let coverImageUrl: string | null = null;
    try {
      const brandHint = brief.brand_color
        ? ` Use accent color ${brief.brand_color}.`
        : " Use vibrant purple/violet (#7C3AED) accents.";
      const imagePrompt = `${offer.image_prompt}. Modern minimal premium hero image, cinematic lighting, professional, abstract concept art, no text, no logo, dark background.${brandHint}`;

      const generatedImg = await generateImageWithGemini(imagePrompt);
      if (generatedImg) {
        const ext = (generatedImg.mimeType.split("/")[1] || "png").replace("jpeg", "jpg");
        const path = `${user.id}/${Date.now()}.${ext}`;
        const { error: upErr } = await supabase.storage
          .from("offer-assets")
          .upload(path, generatedImg.bytes, { contentType: generatedImg.mimeType, upsert: false });
        if (!upErr) {
          const { data: pub } = supabase.storage.from("offer-assets").getPublicUrl(path);
          coverImageUrl = pub.publicUrl;
        } else {
          console.error("Upload error:", upErr);
        }
      }
    } catch (e) {
      console.error("Image generation skipped:", e);
    }

    return new Response(JSON.stringify({ offer, cover_image_url: coverImageUrl }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("generate-offer error:", e);
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : "Unknown error" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
