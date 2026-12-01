// Helpers to respect per-user, per-workspace notification preferences.
// Each user can mute email/push notifications for specific workspaces.
// Default (no row): both channels enabled.

export type NotifChannel = "email" | "push" | "whatsapp" | "email_booking";

export async function getMutedUserIds(
  admin: any,
  workspaceId: string | null | undefined,
  userIds: string[],
  channel: NotifChannel,
): Promise<Set<string>> {
  const muted = new Set<string>();
  if (!workspaceId || !userIds || userIds.length === 0) return muted;
  try {
    const col =
      channel === "email"
        ? "email_enabled"
        : channel === "push"
          ? "push_enabled"
          : channel === "email_booking"
            ? "email_booking_enabled"
            : "whatsapp_enabled";
    const { data, error } = await admin
      .from("user_workspace_notification_prefs")
      .select(`user_id, ${col}`)
      .eq("workspace_id", workspaceId)
      .in("user_id", userIds);
    if (error) {
      console.error("getMutedUserIds failed", error);
      return muted;
    }
    for (const row of data || []) {
      if ((row as any)[col] === false) muted.add((row as any).user_id);
    }
  } catch (e) {
    console.error("getMutedUserIds threw", e);
  }
  return muted;
}

export async function filterUserIdsByChannel(
  admin: any,
  workspaceId: string | null | undefined,
  userIds: string[],
  channel: NotifChannel,
): Promise<string[]> {
  const muted = await getMutedUserIds(admin, workspaceId, userIds, channel);
  return userIds.filter((u) => !muted.has(u));
}

/**
 * Resolves which users should receive notifications/emails for a specific lead:
 * - Always includes the workspace owner (`workspaces.created_by` or earliest owner member).
 * - If `assignedTo` is set and an active member, includes `assignedTo`.
 * - If `assignedTo` is not set, includes members designated with the commercial role (`receives_leads === true`),
 *   or falls back to `ownerId`.
 * - Excludes non-commercial members and assistants.
 */
export async function resolveLeadNotificationUserIds(
  admin: any,
  opts: {
    workspaceId?: string | null;
    assignedTo?: string | null;
    ownerId?: string | null;
  },
): Promise<string[]> {
  const { workspaceId, assignedTo, ownerId } = opts;
  if (!workspaceId) {
    return Array.from(new Set([assignedTo, ownerId].filter((v): v is string => Boolean(v))));
  }

  let singleOwnerId: string | null = null;
  const activeMemberIds = new Set<string>();
  const commercialUserIds = new Set<string>();

  try {
    const [{ data: ws }, { data: members, error: memErr }] = await Promise.all([
      admin.from("workspaces").select("created_by").eq("id", workspaceId).maybeSingle(),
      admin
        .from("workspace_members")
        .select("user_id, role, receives_leads, created_at")
        .eq("workspace_id", workspaceId)
        .order("created_at", { ascending: true }),
    ]);
    if (ws?.created_by) {
      singleOwnerId = ws.created_by;
      activeMemberIds.add(ws.created_by);
    }
    let firstOwnerRoleMember: string | null = null;
    if (memErr) {
      console.error("resolveLeadNotificationUserIds: workspace_members lookup failed", memErr);
    } else {
      for (const m of members || []) {
        const uid = (m as any)?.user_id;
        if (!uid) continue;
        activeMemberIds.add(uid);
        if ((m as any)?.role === "owner" && !firstOwnerRoleMember) {
          firstOwnerRoleMember = uid;
        }
        if ((m as any)?.receives_leads === true) {
          commercialUserIds.add(uid);
        }
      }
    }
    if (!singleOwnerId) {
      singleOwnerId = ownerId || firstOwnerRoleMember || null;
      if (singleOwnerId) activeMemberIds.add(singleOwnerId);
    }
  } catch (e) {
    console.error("resolveLeadNotificationUserIds failed", e);
    if (!singleOwnerId && ownerId) {
      singleOwnerId = ownerId;
    }
  }

  const targets = new Set<string>();
  if (singleOwnerId) {
    targets.add(singleOwnerId);
  }
  if (assignedTo) {
    if (activeMemberIds.size === 0 || activeMemberIds.has(assignedTo)) {
      targets.add(assignedTo);
    }
  } else {
    for (const commId of commercialUserIds) {
      targets.add(commId);
    }
  }

  return Array.from(targets);
}

export async function resolveEmailsForUsers(
  admin: any,
  userIds: string[],
): Promise<string[]> {
  if (!userIds || userIds.length === 0) return [];
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  const emails = await Promise.all(
    uniqueIds.map(async (uid) => {
      try {
        const { data } = await admin.auth.admin.getUserById(uid);
        const em = data?.user?.email;
        return em ? String(em).trim().toLowerCase() : null;
      } catch (e) {
        console.error("resolveEmailsForUsers: getUserById failed", uid, e);
        return null;
      }
    }),
  );
  return Array.from(new Set(emails.filter((e): e is string => Boolean(e))));
}

const BOOKED_BY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseBookedByUserId(createdFrom: string | null | undefined): string | null {
  if (!createdFrom) return null;
  const match = String(createdFrom).trim().match(/^crm:([0-9a-f-]{36})$/i);
  if (match && BOOKED_BY_UUID_RE.test(match[1])) {
    return match[1].toLowerCase();
  }
  return null;
}

/**
 * Resolves strict recipient user IDs for booking notifications/reminders:
 * - Always targets ONLY the workspace owner (`workspaces.created_by` or earliest owner member).
 * - PLUS the person designated as commercial:
 *     * If the lead is assigned to a specific sales rep (`assignedTo`), ONLY that sales rep is included.
 *     * If no sales rep is assigned to the lead, include members designated with the commercial role (`receives_leads === true`).
 * - If a CRM user created the booking (`bookedByUserId`), only include them if they are the owner,
 *   the assigned commercial, or designated as commercial.
 * - Assistants and non-commercial members NEVER receive appointment notifications.
 */
export async function resolveBookingNotificationUserIds(
  admin: any,
  opts: {
    workspaceId?: string | null;
    bookedByUserId?: string | null;
    fallbackOwnerId?: string | null;
    assignedTo?: string | null;
  },
): Promise<string[]> {
  const { workspaceId, bookedByUserId, fallbackOwnerId, assignedTo } = opts;

  if (!workspaceId) {
    const list = [fallbackOwnerId, assignedTo].filter((v): v is string => Boolean(v));
    return Array.from(new Set(list));
  }

  let singleOwnerId: string | null = null;
  const activeMemberIds = new Set<string>();
  const commercialUserIds = new Set<string>();

  try {
    const [{ data: ws }, { data: members, error: memErr }] = await Promise.all([
      admin.from("workspaces").select("created_by").eq("id", workspaceId).maybeSingle(),
      admin
        .from("workspace_members")
        .select("user_id, role, receives_leads, created_at")
        .eq("workspace_id", workspaceId)
        .order("created_at", { ascending: true }),
    ]);

    if (ws?.created_by) {
      singleOwnerId = ws.created_by;
      activeMemberIds.add(ws.created_by);
    }

    let firstOwnerRoleMember: string | null = null;
    if (memErr) {
      console.error("resolveBookingNotificationUserIds: workspace_members lookup failed", memErr);
    } else {
      for (const m of members || []) {
        const uid = (m as any)?.user_id;
        if (!uid) continue;
        activeMemberIds.add(uid);
        if ((m as any)?.role === "owner" && !firstOwnerRoleMember) {
          firstOwnerRoleMember = uid;
        }
        if ((m as any)?.receives_leads === true) {
          commercialUserIds.add(uid);
        }
      }
    }

    if (!singleOwnerId) {
      singleOwnerId = fallbackOwnerId || firstOwnerRoleMember || null;
      if (singleOwnerId) activeMemberIds.add(singleOwnerId);
    }
  } catch (e) {
    console.error("resolveBookingNotificationUserIds failed", e);
    if (!singleOwnerId && fallbackOwnerId) {
      singleOwnerId = fallbackOwnerId;
    }
  }

  const targets = new Set<string>();

  // 1. Always include the workspace owner
  if (singleOwnerId) {
    targets.add(singleOwnerId);
  }

  // 2. The designated sales rep (rôle commercial)
  if (assignedTo) {
    if (activeMemberIds.size === 0 || activeMemberIds.has(assignedTo)) {
      targets.add(assignedTo);
    }
  } else {
    for (const commId of commercialUserIds) {
      targets.add(commId);
    }
  }

  // 3. Only include the user who scheduled the appointment if they are the owner,
  // the assigned commercial, or designated as commercial.
  if (
    bookedByUserId &&
    (bookedByUserId === singleOwnerId ||
      bookedByUserId === assignedTo ||
      commercialUserIds.has(bookedByUserId))
  ) {
    targets.add(bookedByUserId);
  }

  return Array.from(targets);
}

