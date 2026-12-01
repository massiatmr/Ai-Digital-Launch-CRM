// Met à jour le statut local d'un appel WhatsApp : accept | reject | end
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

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

    const { call_db_id, action } = await req.json();
    if (!call_db_id || !action) {
      return new Response(JSON.stringify({ error: "Missing call_db_id or action" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: callRow } = await admin
      .from("whatsapp_calls")
      .select("*, leads(workspace_id, owner_id)")
      .eq("id", call_db_id)
      .maybeSingle();
    if (!callRow) {
      return new Response(JSON.stringify({ error: "Call not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const lead = (callRow as any).leads;
    let allowed = lead?.owner_id === user.id && !lead?.workspace_id;
    if (!allowed && lead?.workspace_id) {
      const { data: m } = await admin.rpc("is_workspace_member", {
        _workspace_id: lead.workspace_id,
        _user_id: user.id,
      });
      allowed = !!m;
    }
    if (!allowed) {
      const { data: a } = await admin.rpc("has_role", { _user_id: user.id, _role: "admin" });
      allowed = !!a;
    }
    if (!allowed) {
      return new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const now = new Date().toISOString();
    const update: Record<string, unknown> = {};
    if (action === "accept") {
      update.status = "answered";
      update.answered_at = now;
    }
    if (action === "reject") {
      update.status = "declined";
      update.ended_at = now;
    }
    if (action === "end") {
      update.status = "ended";
      update.ended_at = now;
      if ((callRow as any).answered_at) {
        update.duration_seconds = Math.round(
          (Date.now() - new Date((callRow as any).answered_at).getTime()) / 1000,
        );
      }
    }
    await (admin.from("whatsapp_calls") as any).update(update).eq("id", call_db_id);

    return new Response(JSON.stringify({ success: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("whatsapp-call-action error", e);
    return new Response(
      JSON.stringify({ error: e instanceof Error ? e.message : "Unknown error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
