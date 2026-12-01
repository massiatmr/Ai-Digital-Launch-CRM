// Manage current workspace's WhatsApp QR session config (Evolution API v2 / WAHA)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import {
  buildWorkspaceInstanceName,
  cleanPhoneDigits,
  disconnectSession,
  ensureAndConnectSession,
  getSessionStatus,
  sendText,
} from "../_shared/waGateway.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function getWebhookUrl(): string {
  return `${SUPABASE_URL}/functions/v1/whatsapp-webhook`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const auth = req.headers.get("Authorization");
    if (!auth) return json({ error: "Missing Authorization" }, 401);

    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: auth } },
    });
    const {
      data: { user },
    } = await userClient.auth.getUser();
    if (!user) return json({ error: "Invalid session" }, 401);

    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");
    const workspace_id = (body.workspace_id as string | undefined) || null;

    if (workspace_id) {
      const { data: isMember } = await admin.rpc("is_workspace_member", {
        _workspace_id: workspace_id,
        _user_id: user.id,
      });
      if (!isMember) return json({ error: "Not a member of this workspace" }, 403);
    }

    const applyScope = (q: any) =>
      workspace_id
        ? q.eq("workspace_id", workspace_id)
        : q.eq("owner_id", user.id).is("workspace_id", null);

    const getScopedRows = async () => {
      const { data, error } = await applyScope(
        admin.from("whatsapp_config").select("*"),
      ).order("created_at", { ascending: true });
      if (error) throw error;
      return (data || []) as any[];
    };

    const getPrimaryConfig = async () => {
      const rows = await getScopedRows();
      return rows.find((r) => r.is_active) || rows[0] || null;
    };

    if (action === "list_numbers") {
      const rows = await getScopedRows();
      return json({ numbers: rows });
    }

    if (action === "get" || action === "get_session") {
      const cfg = await getPrimaryConfig();
      if (!cfg) {
        return json({ config: null, webhook_url: getWebhookUrl() });
      }

      if (body.refresh && cfg.instance_name) {
        try {
          const live = await getSessionStatus(cfg.instance_name, cfg.provider);
          const patch: Record<string, unknown> = {
            connection_status: live.status,
            status: live.status,
            last_error: null,
          };
          if (live.phone) {
            patch.connected_phone = live.phone;
            patch.display_phone_number = live.phone;
          }
          if (live.profileName) {
            patch.profile_name = live.profileName;
            patch.verified_name = live.profileName;
          }
          if (live.status === "connected") {
            patch.qr_code = null;
          }
          const { data: updated } = await admin
            .from("whatsapp_config")
            .update(patch as any)
            .eq("id", cfg.id)
            .select("*")
            .maybeSingle();
          return json({ config: updated || cfg, webhook_url: getWebhookUrl() });
        } catch (err) {
          return json({
            config: cfg,
            webhook_url: getWebhookUrl(),
            gateway_warning: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return json({ config: cfg, webhook_url: getWebhookUrl() });
    }

    if (action === "connect" || action === "refresh_qr") {
      const provider = (Deno.env.get("WA_PROVIDER") || "evolution").trim().toLowerCase() === "waha"
        ? "waha"
        : "evolution";
      let cfg = await getPrimaryConfig();
      const instanceName =
        cfg?.instance_name ||
        buildWorkspaceInstanceName(workspace_id || user.id);

      // Ensure instance_name isn't owned by another workspace
      const { data: conflictRows } = await admin
        .from("whatsapp_config")
        .select("id, workspace_id, owner_id")
        .eq("instance_name", instanceName);
      const hasConflict = (conflictRows || []).some((row: any) => {
        if (workspace_id) return row.workspace_id && row.workspace_id !== workspace_id;
        return row.workspace_id !== null || row.owner_id !== user.id;
      });
      if (hasConflict) {
        return json({ error: "Collision d'instance WhatsApp détectée pour cet espace." }, 409);
      }

      const webhookUrl = getWebhookUrl();
      const live = await ensureAndConnectSession(instanceName, webhookUrl, provider);
      const nowIso = new Date().toISOString();

      const payload: Record<string, unknown> = {
        owner_id: cfg?.owner_id || user.id,
        workspace_id,
        provider,
        connection_mode: "qr",
        instance_name: instanceName,
        connection_status: live.status,
        status: live.status,
        qr_code: live.status === "connected" ? null : (live.qrCode ?? null),
        qr_updated_at: live.qrCode ? nowIso : (cfg?.qr_updated_at ?? null),
        connected_phone: live.phone || cfg?.connected_phone || null,
        display_phone_number: live.phone || cfg?.display_phone_number || null,
        profile_name: live.profileName || cfg?.profile_name || null,
        verified_name: live.profileName || cfg?.verified_name || null,
        last_error: null,
        is_active: true,
        webhook_subscribed: true,
      };

      if (cfg) {
        const { data: updated, error } = await admin
          .from("whatsapp_config")
          .update(payload as any)
          .eq("id", cfg.id)
          .select("*")
          .single();
        if (error) return json({ error: error.message }, 500);
        cfg = updated;
      } else {
        const { data: inserted, error } = await admin
          .from("whatsapp_config")
          .insert(payload as any)
          .select("*")
          .single();
        if (error) return json({ error: error.message }, 500);
        cfg = inserted;
      }

      return json({ ok: true, config: cfg, webhook_url: webhookUrl });
    }

    if (action === "check_status") {
      const cfg = await getPrimaryConfig();
      if (!cfg || !cfg.instance_name) {
        return json({ config: cfg || null, webhook_url: getWebhookUrl() });
      }

      const live = await getSessionStatus(cfg.instance_name, cfg.provider);
      const patch: Record<string, unknown> = {
        connection_status: live.status,
        status: live.status,
        last_error: null,
      };
      if (live.phone) {
        patch.connected_phone = live.phone;
        patch.display_phone_number = live.phone;
      }
      if (live.profileName) {
        patch.profile_name = live.profileName;
        patch.verified_name = live.profileName;
      }
      if (live.status === "connected") {
        patch.qr_code = null;
      } else if (live.status === "disconnected") {
        patch.qr_code = null;
      }

      const { data: updated, error } = await admin
        .from("whatsapp_config")
        .update(patch as any)
        .eq("id", cfg.id)
        .select("*")
        .single();
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true, config: updated, webhook_url: getWebhookUrl() });
    }

    if (action === "disconnect") {
      const cfg = await getPrimaryConfig();
      if (!cfg) return json({ ok: true, config: null });

      if (cfg.instance_name) {
        await disconnectSession(cfg.instance_name, false, cfg.provider);
      }

      const { data: updated, error } = await admin
        .from("whatsapp_config")
        .update({
          connection_status: "disconnected",
          status: "disconnected",
          qr_code: null,
          last_error: null,
        } as any)
        .eq("id", cfg.id)
        .select("*")
        .single();
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true, config: updated });
    }

    if (action === "test_send") {
      const to = cleanPhoneDigits(body.to);
      if (!to || to.length < 6) {
        return json({ error: "Numéro destinataire invalide (ex: 33612345678)" }, 400);
      }
      const cfg = await getPrimaryConfig();
      if (!cfg || !cfg.instance_name || cfg.connection_status !== "connected") {
        return json({ error: "WhatsApp non connecté. Scannez d'abord le QR code." }, 400);
      }

      const messageText = String(
        body.text || "Test de connexion WhatsApp QR depuis votre CRM.",
      ).slice(0, 1000);

      const sent = await sendText(cfg.instance_name, to, messageText, null, cfg.provider);

      await admin
        .from("whatsapp_config")
        .update({
          last_tested_at: new Date().toISOString(),
          last_test_status: "ok",
          last_error: null,
        } as any)
        .eq("id", cfg.id);

      return json({
        ok: true,
        wa_message_id: sent.waMessageId,
      });
    }

    if (action === "toggle_active") {
      const cfg = await getPrimaryConfig();
      if (!cfg) return json({ error: "Aucune session WhatsApp configurée" }, 404);
      const next = !cfg.is_active;
      const { data: updated, error } = await admin
        .from("whatsapp_config")
        .update({ is_active: next } as any)
        .eq("id", cfg.id)
        .select("*")
        .single();
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true, is_active: next, config: updated });
    }

    if (action === "delete" || action === "delete_all") {
      const rows = await getScopedRows();
      for (const r of rows) {
        if (r.instance_name) {
          await disconnectSession(r.instance_name, true, r.provider).catch(() => null);
        }
      }
      const { error } = await applyScope(admin.from("whatsapp_config").delete());
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error("whatsapp-config-manage error:", e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
