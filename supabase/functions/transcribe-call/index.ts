// Transcrit + résume un enregistrement d'appel ; nettoie aussi les audios expirés.
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { z } from "npm:zod@3";
import {
  LITE_TEXT_MODEL,
  Type,
  generateWithGemini,
  getGeminiHttpStatus,
  hasGeminiApiKey,
  parseJsonFromGemini,
  transcribeAudioWithGemini,
} from "../_shared/gemini.ts";

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const Body = z.object({ recording_id: z.string().uuid() });

const SUMMARY_SCHEMA = {
  type: Type.OBJECT,
  required: ["resume", "besoin", "objections", "prochaine_etape", "score"],
  properties: {
    resume: { type: Type.STRING },
    besoin: { type: Type.STRING },
    objections: { type: Type.ARRAY, items: { type: Type.STRING } },
    prochaine_etape: { type: Type.STRING },
    score: { type: Type.STRING, enum: ["hot", "warm", "cold"] },
  },
};

async function cleanupExpired(admin: any) {
  const { data } = await admin.from("call_recordings").select("id, storage_path")
    .not("storage_path", "is", null).lt("audio_expires_at", new Date().toISOString()).limit(100);
  if (!data?.length) return;
  await admin.storage.from("call-recordings").remove(data.map((r: any) => r.storage_path));
  await admin.from("call_recordings").update({ storage_path: null, size_bytes: 0 }).in("id", data.map((r: any) => r.id));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const auth = req.headers.get("Authorization") ?? "";
  const url = Deno.env.get("SUPABASE_URL")!;
  const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) return json({ error: "Non connecté" }, 401);

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return json({ error: "recording_id invalide" }, 400);

  // Lecture via RLS : l'utilisateur doit voir le lead
  const { data: rec } = await userClient.from("call_recordings").select("*").eq("id", parsed.data.recording_id).maybeSingle();
  if (!rec) return json({ error: "Enregistrement introuvable" }, 404);
  if (!rec.storage_path) return json({ error: "Audio supprimé" }, 410);

  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  if (!hasGeminiApiKey()) return json({ error: "IA non configurée" }, 500);
  await admin.from("call_recordings").update({ status: "transcribing", error: null }).eq("id", rec.id);

  try {
    const { data: blob, error: dlErr } = await admin.storage.from("call-recordings").download(rec.storage_path);
    if (dlErr || !blob) throw new Error("Téléchargement audio impossible");

    const audioBytes = new Uint8Array(await blob.arrayBuffer());
    const transcribePrompt = rec.language === "fr"
      ? "Appel commercial en français entre un conseiller et un prospect. Transcris fidèlement l'audio sans rien ajouter."
      : "Appel commercial en darija algérienne/maghrébine, mélange d'arabe et de français. Transcris fidèlement chaque langue telle qu'elle est parlée, sans rien ajouter.";

    let transcript = "";
    try {
      transcript = (await transcribeAudioWithGemini(audioBytes, blob.type || "audio/webm", transcribePrompt)) ?? "";
    } catch (trErr) {
      const status = getGeminiHttpStatus(trErr);
      console.error("transcription", status, trErr);
      throw new Error(
        status === 429
          ? "Trop de demandes, réessaie dans un instant"
          : "Transcription impossible",
      );
    }
    if (!transcript) throw new Error("Aucune voix détectée");

    let summary: any = null;
    try {
      const txt = await generateWithGemini({
        model: LITE_TEXT_MODEL,
        systemInstruction: "Tu analyses la transcription d'un appel commercial (setter ↔ prospect). Réponds en français, phrases courtes. score: hot = prêt à avancer, warm = intéressé, cold = pas intéressé.",
        contents: transcript.slice(0, 60000),
        responseSchema: SUMMARY_SCHEMA,
        maxOutputTokens: 500,
        thinkingLevel: "minimal",
      });
      summary = parseJsonFromGemini(txt, null);
    } catch (sumErr) {
      console.error("summary", sumErr);
    }

    await admin.from("call_recordings").update({ transcript, summary, status: "done" }).eq("id", rec.id);
    if (rec.activity_id && summary?.resume) {
      await admin.from("lead_activities").update({ description: `📞 Appel enregistré — ${summary.resume}` }).eq("id", rec.activity_id);
    }
    await cleanupExpired(admin).catch((e) => console.error("cleanup", e));
    return json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Erreur";
    await admin.from("call_recordings").update({ status: "failed", error: msg }).eq("id", rec.id);
    return json({ error: msg }, 500);
  }
});
