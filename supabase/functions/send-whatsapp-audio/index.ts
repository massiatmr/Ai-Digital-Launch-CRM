// Envoie un message vocal WhatsApp (audio natif) à un lead via la passerelle QR
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { hasGeminiApiKey, transcribeAudioWithGemini } from "../_shared/gemini.ts";
import { sendAudio } from "../_shared/waGateway.ts";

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

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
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

    const { lead_id, audio_base64, mime_type } = await req.json();
    const ALLOWED_AUDIO = ["audio/ogg", "audio/mpeg", "audio/mp4", "audio/aac", "audio/amr", "audio/webm"];
    const baseMime = String(mime_type || "audio/ogg").split(";")[0].trim().toLowerCase();
    if (
      typeof audio_base64 !== "string" ||
      audio_base64.length > Math.ceil((16 * 1024 * 1024 * 4) / 3) ||
      !ALLOWED_AUDIO.includes(baseMime)
    ) {
      return new Response(JSON.stringify({ error: "Audio invalide (16 Mo max, format audio requis)" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (!lead_id || !audio_base64) {
      return new Response(JSON.stringify({ error: "Missing lead_id or audio_base64" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: lead } = await supabase
      .from("leads")
      .select("*")
      .eq("id", lead_id)
      .maybeSingle();
    if (!lead) {
      return new Response(JSON.stringify({ error: "Lead not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const audioBytes = b64ToBytes(audio_base64);
    const inputMt = (mime_type || "").toLowerCase();
    const isMp3 = inputMt.includes("mpeg") || inputMt.includes("mp3");
    const isMp4 = inputMt.includes("mp4") || inputMt.includes("aac");
    let storeMime: string;
    let ext: string;
    if (isMp3) { storeMime = "audio/mpeg"; ext = "mp3"; }
    else if (isMp4) { storeMime = "audio/mp4"; ext = "m4a"; }
    else { storeMime = "audio/ogg"; ext = "ogg"; }

    let transcript: string | null = null;
    if (hasGeminiApiKey()) {
      try {
        transcript = await transcribeAudioWithGemini(
          audio_base64,
          baseMime,
          "Tu es un transcripteur audio. Transcris fidèlement le message vocal dans sa langue d'origine. Renvoie UNIQUEMENT le texte transcrit, sans commentaire ni guillemets.",
        );
      } catch (trErr) {
        console.error("[send-whatsapp-audio] transcription error:", trErr);
      }
    }

    const storagePath = `outbound/${user.id}/${crypto.randomUUID()}.${ext}`;
    await admin.storage
      .from("wa-audio")
      .upload(storagePath, audioBytes, { contentType: storeMime, upsert: false })
      .catch((e) => console.error("storage upload error:", e));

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

    let waMessageId: string | null = null;
    let errorMessage: string | null = null;
    let logStatus = dryRun ? "dry_run" : "sent";

    if (!dryRun) {
      let configQuery = admin
        .from("whatsapp_config")
        .select("*")
        .eq("is_active", true);
      if (lead.workspace_id) configQuery = configQuery.eq("workspace_id", lead.workspace_id);
      else configQuery = configQuery.eq("owner_id", lead.owner_id).is("workspace_id", null);
      const { data: config } = await configQuery.maybeSingle();

      if (!config || !(config as any).instance_name || (config as any).connection_status !== "connected") {
        errorMessage = "WhatsApp QR non connecté";
        logStatus = "failed";
      } else {
        const phone = normalizePhone(lead.phone);
        if (!phone) {
          errorMessage = "Téléphone du lead invalide";
          logStatus = "failed";
        } else {
          try {
            let payloadAudio = audio_base64;
            if ((config as any).provider === "waha") {
              const { data: signed } = await admin.storage
                .from("wa-audio")
                .createSignedUrl(storagePath, 300);
              if (signed?.signedUrl) payloadAudio = signed.signedUrl;
            }
            const sent = await sendAudio(
              (config as any).instance_name,
              phone,
              payloadAudio,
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

    await admin.from("whatsapp_messages").insert({
      lead_id,
      owner_id: user.id,
      workspace_id: lead.workspace_id ?? null,
      direction: "outbound",
      content: transcript || "[Vocal]",
      message_type: "audio",
      status: logStatus,
      wa_message_id: waMessageId,
      error_message: errorMessage,
      media_type: storeMime,
      media_storage_path: storagePath,
      transcript,
      metadata: { sent_by_user: true },
    } as any);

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
    console.error("send-whatsapp-audio error", e);
    return new Response(
      JSON.stringify({ error: e instanceof Error ? e.message : "Unknown error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
