import { bearerOf, isServiceRoleToken, maskEmail } from '../_shared/internalAuth.ts'
import { buildWorkspaceReplyTo, getDefaultFromEmail, sendViaResend } from '../_shared/resend.ts'
import * as React from 'npm:react@18.3.1'
import { renderAsync } from 'npm:@react-email/components@0.0.22'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { TEMPLATES } from '../_shared/transactional-email-templates/registry.ts'

const SITE_NAME = 'digital-launch-crm'
const SENDER_DOMAIN = 'notify.digitallaunch-llc.com'
const FROM_DOMAIN = 'digitallaunch-llc.com'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
}

function generateToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function normalizeTemplateData(raw: Record<string, any>): Record<string, any> {
  const data = { ...raw }
  if (data.bookingDate === undefined && data.booking_date !== undefined) data.bookingDate = data.booking_date
  if (data.timeSlot === undefined && data.time_slot !== undefined) data.timeSlot = data.time_slot
  if (data.offerName === undefined && data.offer_name !== undefined) data.offerName = data.offer_name
  if (data.meetLink === undefined && data.meet_link !== undefined) data.meetLink = data.meet_link
  if (data.oldDate === undefined && data.old_date !== undefined) data.oldDate = data.old_date
  if (data.oldTime === undefined && data.old_time !== undefined) data.oldTime = data.old_time
  if (data.newDate === undefined && data.new_date !== undefined) data.newDate = data.new_date
  if (data.newTime === undefined && data.new_time !== undefined) data.newTime = data.new_time
  return data
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

  if (!supabaseUrl || !supabaseServiceKey) {
    console.error('Missing required environment variables')
    return new Response(
      JSON.stringify({ error: 'Server configuration error' }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  let templateName: string
  let recipientEmail: string
  let idempotencyKey: string
  let messageId: string
  let subjectOverride: string | undefined
  let workspaceId: string | null = null
  let leadId: string | null = null
  let explicitReplyTo: string | undefined
  let templateData: Record<string, any> = {}
  try {
    const body = await req.json()
    templateName = body.templateName || body.template_name || body.template
    recipientEmail = body.recipientEmail || body.recipient_email || body.to
    messageId = crypto.randomUUID()
    idempotencyKey = body.idempotencyKey || body.idempotency_key || messageId
    if (typeof body.subject === 'string' && body.subject.trim()) {
      subjectOverride = body.subject.trim()
    }
    const rawWs = body.workspaceId || body.workspace_id
    if (typeof rawWs === 'string' && rawWs.trim()) workspaceId = rawWs.trim()
    const rawLead = body.leadId || body.lead_id
    if (typeof rawLead === 'string' && rawLead.trim()) leadId = rawLead.trim()
    const rawReplyTo = body.replyTo || body.reply_to
    if (typeof rawReplyTo === 'string' && rawReplyTo.trim()) explicitReplyTo = rawReplyTo.trim()
    const rawData = body.templateData || body.template_data || body.data
    if (rawData && typeof rawData === 'object') {
      templateData = normalizeTemplateData(rawData)
    }
  } catch {
    return new Response(
      JSON.stringify({ error: 'Invalid JSON in request body' }),
      {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  if (!templateName) {
    return new Response(
      JSON.stringify({ error: 'templateName is required' }),
      {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  const template = TEMPLATES[templateName]

  if (!template) {
    console.error('Template not found in registry', { templateName })
    return new Response(
      JSON.stringify({
        error: `Template '${templateName}' not found. Available: ${Object.keys(TEMPLATES).join(', ')}`,
      }),
      {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  const effectiveRecipient = template.to || recipientEmail

  if (!effectiveRecipient) {
    return new Response(
      JSON.stringify({
        error: 'recipientEmail is required (unless the template defines a fixed recipient)',
      }),
      {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey)

  // Caller authorization: internal service role, or a signed-in user sending
  // to themselves or to one of their own leads/clients/bookings.
  {
    const token = bearerOf(req)
    if (!(await isServiceRoleToken(token))) {
      const { data: u } = await supabase.auth.getUser(token)
      const caller = u?.user
      if (!caller) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      const rec = String(effectiveRecipient).trim().toLowerCase()
      let allowed = !!template.to || rec === String(caller.email || '').toLowerCase()
      if (!allowed) {
        const { data: wsIds } = await supabase.rpc('user_workspace_ids', { _user_id: caller.id })
        const ids = ((wsIds as any[]) || [])
          .map((r: any) => (typeof r === 'string' ? r : r.user_workspace_ids))
          .filter(Boolean)
        for (const t of ['leads', 'clients', 'bookings']) {
          let q = supabase.from(t).select('id').ilike('email', rec).limit(1)
          q = ids.length ? q.or(`owner_id.eq.${caller.id},workspace_id.in.(${ids.join(',')})`) : q.eq('owner_id', caller.id)
          const { data } = await q
          if (data && data.length) {
            allowed = true
            break
          }
        }
      }
      if (!allowed) {
        return new Response(JSON.stringify({ error: 'Recipient not allowed' }), {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
    }
  }

  // Check suppression list (fail-closed)
  const { data: suppressed, error: suppressionError } = await supabase
    .from('suppressed_emails')
    .select('id')
    .eq('email', effectiveRecipient.toLowerCase())
    .maybeSingle()

  if (suppressionError) {
    console.error('Suppression check failed — refusing to send', {
      error: suppressionError,
      recipient: maskEmail(effectiveRecipient),
    })
    return new Response(
      JSON.stringify({ error: 'Failed to verify suppression status' }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  if (suppressed) {
    await supabase.from('email_send_log').insert({
      message_id: messageId,
      template_name: templateName,
      recipient_email: effectiveRecipient,
      status: 'suppressed',
    })

    console.log('Email suppressed', { recipient: maskEmail(effectiveRecipient), templateName })
    return new Response(
      JSON.stringify({ success: false, reason: 'email_suppressed' }),
      {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  // Get or create unsubscribe token
  const normalizedEmail = effectiveRecipient.toLowerCase()
  let unsubscribeToken: string

  const { data: existingToken, error: tokenLookupError } = await supabase
    .from('email_unsubscribe_tokens')
    .select('token, used_at')
    .eq('email', normalizedEmail)
    .maybeSingle()

  if (tokenLookupError) {
    console.error('Token lookup failed', { error: tokenLookupError })
    await supabase.from('email_send_log').insert({
      message_id: messageId,
      template_name: templateName,
      recipient_email: effectiveRecipient,
      status: 'failed',
      error_message: 'Failed to look up unsubscribe token',
    })
    return new Response(
      JSON.stringify({ error: 'Failed to prepare email' }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  if (existingToken && !existingToken.used_at) {
    unsubscribeToken = existingToken.token
  } else if (!existingToken) {
    unsubscribeToken = generateToken()
    const { error: tokenError } = await supabase
      .from('email_unsubscribe_tokens')
      .upsert(
        { token: unsubscribeToken, email: normalizedEmail },
        { onConflict: 'email', ignoreDuplicates: true }
      )

    if (tokenError) {
      console.error('Failed to create unsubscribe token', { error: tokenError })
      await supabase.from('email_send_log').insert({
        message_id: messageId,
        template_name: templateName,
        recipient_email: effectiveRecipient,
        status: 'failed',
        error_message: 'Failed to create unsubscribe token',
      })
      return new Response(
        JSON.stringify({ error: 'Failed to prepare email' }),
        {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      )
    }

    const { data: storedToken, error: reReadError } = await supabase
      .from('email_unsubscribe_tokens')
      .select('token')
      .eq('email', normalizedEmail)
      .maybeSingle()

    if (reReadError || !storedToken) {
      console.error('Failed to read back unsubscribe token after upsert', { error: reReadError })
      await supabase.from('email_send_log').insert({
        message_id: messageId,
        template_name: templateName,
        recipient_email: effectiveRecipient,
        status: 'failed',
        error_message: 'Failed to confirm unsubscribe token storage',
      })
      return new Response(
        JSON.stringify({ error: 'Failed to prepare email' }),
        {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      )
    }
    unsubscribeToken = storedToken.token
  } else {
    console.warn('Unsubscribe token already used but email not suppressed', {
      email: maskEmail(normalizedEmail),
    })
    await supabase.from('email_send_log').insert({
      message_id: messageId,
      template_name: templateName,
      recipient_email: effectiveRecipient,
      status: 'suppressed',
      error_message: 'Unsubscribe token used but email missing from suppressed list',
    })
    return new Response(
      JSON.stringify({ success: false, reason: 'email_suppressed' }),
      {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  // Render React Email template to HTML and plain text
  const html = await renderAsync(
    React.createElement(template.component, templateData)
  )
  const plainText = await renderAsync(
    React.createElement(template.component, templateData),
    { plainText: true }
  )

  const resolvedSubject =
    subjectOverride ||
    (typeof template.subject === 'function'
      ? template.subject(templateData)
      : template.subject)

  const fromAddress = getDefaultFromEmail(`${SITE_NAME} <noreply@${FROM_DOMAIN}>`)
  const effectiveReplyTo = explicitReplyTo || buildWorkspaceReplyTo({ workspaceId, leadId })

  await supabase.from('email_send_log').insert({
    message_id: messageId,
    template_name: templateName,
    recipient_email: effectiveRecipient,
    status: 'pending',
    metadata: workspaceId || leadId ? { workspace_id: workspaceId, lead_id: leadId } : null,
  })

  const { error: enqueueError } = await supabase.rpc('enqueue_email', {
    queue_name: 'transactional_emails',
    payload: {
      message_id: messageId,
      to: effectiveRecipient,
      from: fromAddress,
      ...(effectiveReplyTo ? { reply_to: effectiveReplyTo } : {}),
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
      ...(leadId ? { lead_id: leadId } : {}),
      sender_domain: SENDER_DOMAIN,
      subject: resolvedSubject,
      html,
      text: plainText,
      purpose: 'transactional',
      label: templateName,
      idempotency_key: idempotencyKey,
      unsubscribe_token: unsubscribeToken,
      queued_at: new Date().toISOString(),
    },
  })

  if (enqueueError) {
    // Fallback: send immediately via Resend if pgmq queue is not active
    console.warn('enqueue_email unavailable, sending directly via Resend', { error: enqueueError })
    try {
      const unsubUrl = `${supabaseUrl}/functions/v1/handle-email-unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`
      const res = await sendViaResend({
        to: effectiveRecipient,
        from: fromAddress,
        replyTo: effectiveReplyTo,
        subject: resolvedSubject,
        html,
        text: plainText,
        idempotencyKey,
        headers: {
          'List-Unsubscribe': `<${unsubUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      })
      const meta: Record<string, unknown> = {}
      if (res.id) meta.resend_id = res.id
      if (workspaceId) meta.workspace_id = workspaceId
      if (leadId) meta.lead_id = leadId
      await supabase.from('email_send_log').insert({
        message_id: messageId,
        template_name: templateName,
        recipient_email: effectiveRecipient,
        status: 'sent',
        metadata: Object.keys(meta).length > 0 ? meta : null,
      })
      return new Response(
        JSON.stringify({ success: true, sent: true, id: res.id }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    } catch (directErr) {
      const errMsg = directErr instanceof Error ? directErr.message : String(directErr)
      await supabase.from('email_send_log').insert({
        message_id: messageId,
        template_name: templateName,
        recipient_email: effectiveRecipient,
        status: 'failed',
        error_message: errMsg.slice(0, 1000),
      })
      return new Response(JSON.stringify({ error: errMsg }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
  }

  // Trigger queue processor immediately so emails send right away even without pg_cron
  try {
    const queueRes = await fetch(`${supabaseUrl}/functions/v1/process-email-queue`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${supabaseServiceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trigger: 'send-transactional-email' }),
    })
    await queueRes.body?.cancel()
  } catch (triggerErr) {
    console.warn('Immediate queue trigger failed (will rely on cron if active)', triggerErr)
  }

  console.log('Transactional email queued & dispatched', {
    templateName,
    recipient: maskEmail(effectiveRecipient),
  })

  return new Response(
    JSON.stringify({ success: true, queued: true }),
    {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    }
  )
})
