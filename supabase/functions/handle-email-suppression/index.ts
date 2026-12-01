import { createClient } from 'npm:@supabase/supabase-js@2'
import { maskEmail } from '../_shared/internalAuth.ts'
import { filterUserIdsByChannel, resolveLeadNotificationUserIds } from '../_shared/notificationPrefs.ts'
import { htmlToPlainText, parseReplyToTags, verifyStandardWebhook } from '../_shared/resend.ts'

// Handles ALL Resend webhook events verified via Svix / Standard Webhooks HMAC-SHA256:
// - email.bounced / email.complained / email.suppressed -> suppressed_emails + email_send_log
// - email.failed -> email_send_log
// - email.sent / email.delivered / email.delivery_delayed / email.opened / email.clicked -> tracks delivery/engagement on email_send_log
// - email.received -> resolves exact workspace & lead/client (via Reply-To tags, In-Reply-To headers, recent outbound log, or email match), logs in email_send_log + lead_activities + conversation state + workspace-scoped push alert

interface ResendWebhookEvent {
  type?: string
  created_at?: string
  data?: {
    email_id?: string
    from?: string
    to?: string[] | string
    subject?: string
    click?: { link?: string }
    bounce?: {
      message?: string
      subType?: string
      type?: string
    }
    failed?: {
      reason?: string
    }
    [key: string]: unknown
  }
}

interface ResolvedLead {
  id: string
  name: string
  email: string
  owner_id: string
  assigned_to: string | null
  workspace_id: string | null
}

function jsonResponse(data: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function extractEmailAddress(raw: string | undefined | null): string {
  if (!raw) return ''
  const match = raw.match(/<([^>]+)>/)
  return (match ? match[1] : raw).trim().toLowerCase()
}

function mapEventToSuppressionReason(eventType: string): 'bounce' | 'complaint' | 'unsubscribe' | null {
  switch (eventType) {
    case 'email.bounced':
      return 'bounce'
    case 'email.complained':
      return 'complaint'
    case 'email.suppressed':
      return 'unsubscribe'
    default:
      return null
  }
}

function mapReasonToStatus(reason: 'bounce' | 'complaint' | 'unsubscribe'): 'bounced' | 'complained' | 'suppressed' {
  switch (reason) {
    case 'bounce':
      return 'bounced'
    case 'complaint':
      return 'complained'
    default:
      return 'suppressed'
  }
}

function mapReasonToMessage(reason: 'bounce' | 'complaint' | 'unsubscribe', event: ResendWebhookEvent): string {
  switch (reason) {
    case 'bounce': {
      const detail = event.data?.bounce?.message
      return detail ? `Resend bounce: ${detail}` : 'Permanent bounce — email address is invalid or rejected'
    }
    case 'complaint':
      return 'Spam complaint — recipient marked email as spam'
    case 'unsubscribe':
      return 'Email suppressed by provider'
  }
}

async function fetchReceivedEmailContent(emailId: string, apiKey: string | undefined): Promise<{
  text?: string
  html?: string
  subject?: string
  from?: string
  to?: string[]
  headers?: Record<string, string>
  message_id?: string
} | null> {
  if (!apiKey || !emailId) return null
  try {
    const res = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      console.warn('Resend receiving API failed', { emailId, status: res.status, body: errBody.slice(0, 300) })
      return null
    }
    return await res.json()
  } catch (e) {
    console.warn('Failed to fetch Resend received email details', e)
    return null
  }
}

async function resolveTargetLead(
  supabase: ReturnType<typeof createClient>,
  opts: {
    senderEmail: string
    toList: string[]
    headers?: Record<string, string>
  },
): Promise<ResolvedLead | null> {
  const { senderEmail, toList, headers } = opts
  const normHeaders: Record<string, string> = {}
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (v != null) normHeaders[k.toLowerCase()] = String(v)
    }
  }
  const allToCandidates = [...toList]
  for (const key of ['delivered-to', 'x-original-to', 'to']) {
    if (normHeaders[key]) allToCandidates.push(normHeaders[key])
  }

  // 1) Highest priority: deterministic Reply-To tags (reply+w_<workspaceId>.l_<leadId>@...)
  const tags = parseReplyToTags(allToCandidates)
  if (tags.leadId) {
    const { data: exactLead } = await supabase
      .from('leads')
      .select('id, name, email, owner_id, assigned_to, workspace_id')
      .eq('id', tags.leadId)
      .is('deleted_at', null)
      .maybeSingle()
    if (exactLead) return exactLead as ResolvedLead
  }

  if (tags.workspaceId) {
    const { data: wsLead } = await supabase
      .from('leads')
      .select('id, name, email, owner_id, assigned_to, workspace_id')
      .eq('workspace_id', tags.workspaceId)
      .ilike('email', senderEmail)
      .is('deleted_at', null)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (wsLead) return wsLead as ResolvedLead

    // Check clients table inside that exact workspace
    const { data: wsClient } = await supabase
      .from('clients')
      .select('id, name, email, phone, owner_id, workspace_id')
      .eq('workspace_id', tags.workspaceId)
      .ilike('email', senderEmail)
      .is('deleted_at', null)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (wsClient) {
      const { data: createdLead } = await supabase
        .from('leads')
        .insert({
          name: wsClient.name,
          email: wsClient.email,
          phone: wsClient.phone || '',
          owner_id: wsClient.owner_id,
          workspace_id: wsClient.workspace_id,
          source: 'other',
        })
        .select('id, name, email, owner_id, assigned_to, workspace_id')
        .single()
      if (createdLead) return createdLead as ResolvedLead
    }
  }

  // 2) Second priority: match In-Reply-To / References header to resend_id in email_send_log
  const refHeader = `${normHeaders['in-reply-to'] || ''} ${normHeaders['references'] || ''}`.trim()
  if (refHeader) {
    const uuidMatches = refHeader.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || []
    for (const rid of uuidMatches) {
      const { data: logMatch } = await supabase
        .from('email_send_log')
        .select('metadata')
        .contains('metadata', { resend_id: rid })
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      const meta = (logMatch?.metadata || {}) as Record<string, unknown>
      if (typeof meta.lead_id === 'string') {
        const { data: l } = await supabase
          .from('leads')
          .select('id, name, email, owner_id, assigned_to, workspace_id')
          .eq('id', meta.lead_id)
          .is('deleted_at', null)
          .maybeSingle()
        if (l) return l as ResolvedLead
      }
      if (typeof meta.workspace_id === 'string') {
        const { data: l } = await supabase
          .from('leads')
          .select('id, name, email, owner_id, assigned_to, workspace_id')
          .eq('workspace_id', meta.workspace_id)
          .ilike('email', senderEmail)
          .is('deleted_at', null)
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (l) return l as ResolvedLead
      }
    }
  }

  // 3) Third priority: latest outbound email sent to this senderEmail
  const { data: recentOutbound } = await supabase
    .from('email_send_log')
    .select('metadata')
    .ilike('recipient_email', senderEmail)
    .neq('template_name', 'inbound-email')
    .eq('status', 'sent')
    .order('created_at', { ascending: false })
    .limit(5)

  for (const row of recentOutbound || []) {
    const meta = (row?.metadata || {}) as Record<string, unknown>
    if (typeof meta.lead_id === 'string') {
      const { data: l } = await supabase
        .from('leads')
        .select('id, name, email, owner_id, assigned_to, workspace_id')
        .eq('id', meta.lead_id)
        .is('deleted_at', null)
        .maybeSingle()
      if (l) return l as ResolvedLead
    }
    if (typeof meta.workspace_id === 'string') {
      const { data: l } = await supabase
        .from('leads')
        .select('id, name, email, owner_id, assigned_to, workspace_id')
        .eq('workspace_id', meta.workspace_id)
        .ilike('email', senderEmail)
        .is('deleted_at', null)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (l) return l as ResolvedLead
    }
  }

  // 4) Fallback: match leads across workspaces (prefer lead with latest email/outbound activity)
  const { data: matchedLeads } = await supabase
    .from('leads')
    .select('id, name, email, owner_id, assigned_to, workspace_id, updated_at')
    .ilike('email', senderEmail)
    .is('deleted_at', null)
    .order('updated_at', { ascending: false })
    .limit(10)

  if (matchedLeads && matchedLeads.length === 1) {
    return matchedLeads[0] as ResolvedLead
  }

  if (matchedLeads && matchedLeads.length > 1) {
    const leadIds = matchedLeads.map((l: any) => l.id)
    const { data: latestAct } = await supabase
      .from('lead_activities')
      .select('lead_id')
      .in('lead_id', leadIds)
      .eq('activity_type', 'email')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (latestAct?.lead_id) {
      const hit = matchedLeads.find((l: any) => l.id === latestAct.lead_id)
      if (hit) return hit as ResolvedLead
    }
    return matchedLeads[0] as ResolvedLead
  }

  // 5) Fallback: if sender is a client without a lead row, create a lead in that client's workspace
  const { data: matchedClient } = await supabase
    .from('clients')
    .select('id, name, email, phone, owner_id, workspace_id')
    .ilike('email', senderEmail)
    .is('deleted_at', null)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (matchedClient) {
    const { data: createdLead } = await supabase
      .from('leads')
      .insert({
        name: matchedClient.name,
        email: matchedClient.email,
        phone: matchedClient.phone || '',
        owner_id: matchedClient.owner_id,
        workspace_id: matchedClient.workspace_id,
        source: 'other',
      })
      .select('id, name, email, owner_id, assigned_to, workspace_id')
      .single()
    if (createdLead) return createdLead as ResolvedLead
  }

  return null
}

async function handleInboundEmail(
  supabase: ReturnType<typeof createClient>,
  event: ResendWebhookEvent,
  resendApiKey: string | undefined,
): Promise<Response> {
  const emailId = String(event.data?.email_id || '').trim()
  if (!emailId) {
    return jsonResponse({ error: 'Missing email_id in email.received event' }, 400)
  }

  // Idempotency check so Resend webhook retries don't duplicate conversation entries
  const inboundMsgId = `resend-inbound-${emailId}`
  const { data: existingLog } = await supabase
    .from('email_send_log')
    .select('id')
    .eq('message_id', inboundMsgId)
    .maybeSingle()

  if (existingLog) {
    return jsonResponse({ success: true, duplicate: true })
  }

  const received = await fetchReceivedEmailContent(emailId, resendApiKey)
  const rawFrom = received?.from || String(event.data?.from || '')
  const senderEmail = extractEmailAddress(rawFrom)
  const rawTo = received?.to ?? event.data?.to
  const rawReceivedFor = event.data?.received_for
  const toList = [
    ...(Array.isArray(rawTo) ? rawTo.map(String) : rawTo ? [String(rawTo)] : []),
    ...(Array.isArray(rawReceivedFor) ? rawReceivedFor.map(String) : rawReceivedFor ? [String(rawReceivedFor)] : []),
  ]
  const subject = String(received?.subject || event.data?.subject || '(Sans objet)').trim()

  const plainText = (
    received?.text ||
    (received?.html ? htmlToPlainText(received.html) : '') ||
    subject
  )
    .trim()
    .slice(0, 8000)

  if (!senderEmail) {
    return jsonResponse({ error: 'Missing sender email in inbound event' }, 400)
  }

  const lead = await resolveTargetLead(supabase, {
    senderEmail,
    toList,
    headers: received?.headers,
  })

  if (!lead) {
    console.warn('Inbound email did not match any lead', {
      emailId,
      from: maskEmail(senderEmail),
      toCount: toList.length,
    })
  }

  const nowIso = event.created_at || new Date().toISOString()

  const { error: logInsertErr } = await supabase.from('email_send_log').insert({
    message_id: inboundMsgId,
    template_name: 'inbound-email',
    recipient_email: senderEmail,
    status: 'sent',
    metadata: {
      direction: 'inbound',
      resend_id: emailId,
      subject: subject.slice(0, 140),
      lead_id: lead?.id ?? null,
      workspace_id: lead?.workspace_id ?? null,
      received_at: nowIso,
    },
  })
  if (logInsertErr) {
    console.error('Failed to insert inbound email_send_log', { emailId, error: logInsertErr })
  }

  if (lead) {
    const desc = `📩 ${subject}\n\n${plainText}`.slice(0, 4000)
    const { error: actInsertErr } = await supabase.from('lead_activities').insert({
      lead_id: lead.id,
      owner_id: lead.owner_id,
      workspace_id: lead.workspace_id,
      activity_type: 'email',
      description: desc,
      lead_response: plainText.slice(0, 4000),
    })
    if (actInsertErr) {
      console.error('Failed to insert inbound lead_activities', { leadId: lead.id, error: actInsertErr })
      return jsonResponse({ error: 'Failed to store inbound email activity' }, 500)
    }

    const { data: convState } = await supabase
      .from('lead_conversation_state')
      .select('state')
      .eq('lead_id', lead.id)
      .maybeSingle()

    if (convState) {
      const nextState =
        convState.state === 'BOOKED' || convState.state === 'CLOSED'
          ? convState.state
          : 'WAITING_REPLY'
      await supabase
        .from('lead_conversation_state')
        .update({ last_inbound_at: nowIso, state: nextState })
        .eq('lead_id', lead.id)
    } else {
      await supabase.from('lead_conversation_state').insert({
        lead_id: lead.id,
        owner_id: lead.owner_id,
        workspace_id: lead.workspace_id,
        last_inbound_at: nowIso,
        state: 'WAITING_REPLY',
      })
    }

    // Lead & workspace-scoped OneSignal push notification (owners + assignee only, respects mute prefs)
    try {
      let wsLabel = ''
      if (lead.workspace_id) {
        const { data: ws } = await supabase
          .from('workspaces')
          .select('company_name')
          .eq('id', lead.workspace_id)
          .maybeSingle()
        if (ws?.company_name) wsLabel = `[${ws.company_name}] `
      }
      const candidateIds = await resolveLeadNotificationUserIds(supabase, {
        workspaceId: lead.workspace_id,
        assignedTo: lead.assigned_to ?? null,
        ownerId: lead.owner_id ?? null,
      })
      const allowedRecipients = await filterUserIdsByChannel(
        supabase,
        lead.workspace_id,
        candidateIds,
        'push',
      )
      for (const uid of allowedRecipients) {
        await supabase.functions.invoke('send-onesignal-notification', {
          body: {
            user_id: uid,
            title: `${wsLabel}📩 Email de ${lead.name || senderEmail}`,
            body: `${subject} — ${plainText.slice(0, 120)}`,
            url: `/conversations?lead=${lead.id}&highlight=1`,
            tag: `email-inbound-${lead.id}`,
          },
        })
      }
    } catch (pushErr) {
      console.warn('Inbound email push notification failed', pushErr)
    }
  }

  console.log('Resend inbound email processed', {
    from: maskEmail(senderEmail),
    matchedLead: !!lead,
    workspaceId: lead?.workspace_id ?? null,
    emailId,
  })

  return jsonResponse({
    success: true,
    inbound: true,
    matched_lead_id: lead?.id ?? null,
    workspace_id: lead?.workspace_id ?? null,
  })
}

async function handleTrackingEvent(
  supabase: ReturnType<typeof createClient>,
  event: ResendWebhookEvent,
): Promise<Response> {
  const eventType = String(event.type || '')
  const resendId = String(event.data?.email_id || '').trim()
  const nowIso = event.created_at || new Date().toISOString()

  if (resendId) {
    const { data: existing } = await supabase
      .from('email_send_log')
      .select('id, metadata')
      .eq('metadata->>resend_id', resendId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (existing) {
      const prevMeta = (existing.metadata && typeof existing.metadata === 'object'
        ? { ...(existing.metadata as Record<string, unknown>) }
        : {}) as Record<string, unknown>
      delete prevMeta.events
      delete prevMeta.body_html
      delete prevMeta.html
      delete prevMeta.text
      const nextMeta: Record<string, unknown> = {
        ...prevMeta,
        last_event: eventType,
        last_event_at: nowIso,
      }
      if (event.data?.click?.link) {
        nextMeta.last_click_link = String(event.data.click.link).slice(0, 200)
      }
      if (eventType === 'email.delivered') nextMeta.delivered_at = nowIso
      if (eventType === 'email.opened') nextMeta.opened_at = nowIso
      if (eventType === 'email.clicked') nextMeta.clicked_at = nowIso

      await supabase
        .from('email_send_log')
        .update({ metadata: nextMeta })
        .eq('id', existing.id)
    }
  }

  return jsonResponse({ success: true, tracked: eventType })
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405)
  }

  const webhookSecret = Deno.env.get('RESEND_WEBHOOK_SECRET')
  const resendApiKey = Deno.env.get('RESEND_API_KEY')
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

  if (!webhookSecret || !supabaseUrl || !supabaseServiceKey) {
    console.error('Missing required environment variables (RESEND_WEBHOOK_SECRET / Supabase env)')
    return jsonResponse({ error: 'Server configuration error' }, 500)
  }

  const rawBody = await req.text()
  try {
    await verifyStandardWebhook(req, rawBody, webhookSecret)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    console.error('Invalid Resend webhook signature', { reason })
    return jsonResponse({ error: 'Invalid signature', reason }, 401)
  }

  let event: ResendWebhookEvent
  try {
    event = JSON.parse(rawBody) as ResendWebhookEvent
  } catch {
    return jsonResponse({ error: 'Invalid JSON payload' }, 400)
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey)
  const eventType = String(event.type || '')

  // 1. Inbound email received via Resend Receiving
  if (eventType === 'email.received') {
    return await handleInboundEmail(supabase, event, resendApiKey)
  }

  // 2. Hard failure event
  if (eventType === 'email.failed') {
    const rawTo = event.data?.to
    const recipients = (Array.isArray(rawTo) ? rawTo : rawTo ? [rawTo] : [])
      .map((e) => extractEmailAddress(String(e)))
      .filter(Boolean)
    const errMsg = String(event.data?.failed?.reason || 'Resend delivery failed').slice(0, 1000)

    for (const normalizedEmail of recipients) {
      await supabase.from('email_send_log').insert({
        message_id: event.data?.email_id ?? null,
        template_name: 'system',
        recipient_email: normalizedEmail,
        status: 'failed',
        error_message: errMsg,
        metadata: {
          resend_id: event.data?.email_id ?? null,
          event_type: eventType,
          reason: errMsg.slice(0, 200),
        },
      })
    }
    return jsonResponse({ success: true, failed: recipients.length })
  }

  // 3. Suppression events (bounce / complaint / suppressed)
  const reason = mapEventToSuppressionReason(eventType)
  if (!reason) {
    return await handleTrackingEvent(supabase, event)
  }

  const rawTo = event.data?.to
  const recipients = (Array.isArray(rawTo) ? rawTo : rawTo ? [rawTo] : [])
    .map((e) => extractEmailAddress(String(e)))
    .filter(Boolean)

  if (recipients.length === 0) {
    return jsonResponse({ error: 'Missing recipient in webhook payload' }, 400)
  }

  const sendLogStatus = mapReasonToStatus(reason)
  const sendLogMessage = mapReasonToMessage(reason, event).slice(0, 1000)

  for (const normalizedEmail of recipients) {
    const compactMeta = {
      resend_id: event.data?.email_id ?? null,
      event_type: eventType,
      reason: sendLogMessage.slice(0, 200),
    }

    const { error: suppressError } = await supabase
      .from('suppressed_emails')
      .upsert(
        {
          email: normalizedEmail,
          reason,
          metadata: compactMeta,
        },
        { onConflict: 'email' },
      )

    if (suppressError) {
      console.error('Failed to upsert suppressed email', {
        error: suppressError,
        email: maskEmail(normalizedEmail),
      })
      return jsonResponse({ error: 'Failed to write suppression' }, 500)
    }

    const { error: insertError } = await supabase
      .from('email_send_log')
      .insert({
        message_id: event.data?.email_id ?? null,
        template_name: 'system',
        recipient_email: normalizedEmail,
        status: sendLogStatus,
        error_message: sendLogMessage,
        metadata: compactMeta,
      })

    if (insertError) {
      console.warn('Failed to insert email_send_log', { error: insertError })
    }

    console.log('Resend suppression processed', {
      email: maskEmail(normalizedEmail),
      reason,
      eventType,
    })
  }

  return jsonResponse({ success: true, processed: recipients.length })
})
