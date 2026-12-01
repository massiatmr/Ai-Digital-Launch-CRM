import { isServiceRoleRequest, maskEmail } from '../_shared/internalAuth.ts'
import { getDefaultFromEmail, sendViaResend, verifyStandardWebhook } from '../_shared/resend.ts'
import * as React from 'npm:react@18.3.1'
import { renderAsync } from 'npm:@react-email/components@0.0.22'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { SignupEmail } from '../_shared/email-templates/signup.tsx'
import { InviteEmail } from '../_shared/email-templates/invite.tsx'
import { MagicLinkEmail } from '../_shared/email-templates/magic-link.tsx'
import { RecoveryEmail } from '../_shared/email-templates/recovery.tsx'
import { EmailChangeEmail } from '../_shared/email-templates/email-change.tsx'
import { ReauthenticationEmail } from '../_shared/email-templates/reauthentication.tsx'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, webhook-id, webhook-timestamp, webhook-signature',
}

const EMAIL_SUBJECTS: Record<string, string> = {
  signup: 'Confirmez votre email',
  invite: 'Vous êtes invité',
  magiclink: 'Votre lien de connexion',
  recovery: 'Réinitialisez votre mot de passe',
  email_change: "Confirmez votre changement d'email",
  reauthentication: 'Votre code de vérification',
}

const EMAIL_TEMPLATES: Record<string, React.ComponentType<any>> = {
  signup: SignupEmail,
  invite: InviteEmail,
  magiclink: MagicLinkEmail,
  recovery: RecoveryEmail,
  email_change: EmailChangeEmail,
  reauthentication: ReauthenticationEmail,
}

const SITE_NAME = 'Digital Launch CRM'
const ROOT_DOMAIN = 'digitallaunch-llc.com'
const FROM_DOMAIN = 'digitallaunch-llc.com'

function getSampleProjectUrl(): string {
  return Deno.env.get('SITE_URL') || `https://${ROOT_DOMAIN}`
}

const SAMPLE_EMAIL = 'user@example.test'

function buildSampleData(): Record<string, object> {
  const sampleUrl = getSampleProjectUrl()
  return {
    signup: {
      siteName: SITE_NAME,
      siteUrl: sampleUrl,
      recipient: SAMPLE_EMAIL,
      confirmationUrl: sampleUrl,
    },
    magiclink: {
      siteName: SITE_NAME,
      confirmationUrl: sampleUrl,
    },
    recovery: {
      siteName: SITE_NAME,
      confirmationUrl: sampleUrl,
    },
    invite: {
      siteName: SITE_NAME,
      siteUrl: sampleUrl,
      confirmationUrl: sampleUrl,
    },
    email_change: {
      siteName: SITE_NAME,
      email: SAMPLE_EMAIL,
      newEmail: SAMPLE_EMAIL,
      confirmationUrl: sampleUrl,
    },
    reauthentication: {
      token: '123456',
    },
  }
}

async function handlePreview(req: Request): Promise<Response> {
  const previewCorsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type',
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: previewCorsHeaders })
  }

  if (!(await isServiceRoleRequest(req))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { ...previewCorsHeaders, 'Content-Type': 'application/json' },
    })
  }

  let type: string
  try {
    const body = await req.json()
    type = body.type
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON in request body' }), {
      status: 400,
      headers: { ...previewCorsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const EmailTemplate = EMAIL_TEMPLATES[type]
  if (!EmailTemplate) {
    return new Response(JSON.stringify({ error: `Unknown email type: ${type}` }), {
      status: 400,
      headers: { ...previewCorsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const sampleData = buildSampleData()[type] || {}
  const html = await renderAsync(React.createElement(EmailTemplate, sampleData))

  return new Response(html, {
    status: 200,
    headers: { ...previewCorsHeaders, 'Content-Type': 'text/html; charset=utf-8' },
  })
}

interface SupabaseAuthHookPayload {
  user?: {
    id?: string
    email?: string
    new_email?: string
  }
  email_data?: {
    token?: string
    token_hash?: string
    redirect_to?: string
    email_action_type?: string
    site_url?: string
    token_new?: string
    token_hash_new?: string
  }
}

async function handleWebhook(req: Request): Promise<Response> {
  const hookSecret = Deno.env.get('SEND_EMAIL_HOOK_SECRET')
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

  if (!hookSecret || !supabaseUrl || !supabaseServiceKey) {
    console.error('SEND_EMAIL_HOOK_SECRET or Supabase env vars not configured')
    return new Response(
      JSON.stringify({ error: 'Server configuration error (SEND_EMAIL_HOOK_SECRET missing)' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const rawBody = await req.text()
  try {
    await verifyStandardWebhook(req, rawBody, hookSecret)
  } catch (err) {
    console.error('Invalid auth webhook signature', {
      error: err instanceof Error ? err.message : String(err),
    })
    return new Response(JSON.stringify({ error: 'Invalid signature' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  let parsed: SupabaseAuthHookPayload
  try {
    parsed = JSON.parse(rawBody) as SupabaseAuthHookPayload
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const userEmail = parsed.user?.email
  const emailData = parsed.email_data
  const emailType = emailData?.email_action_type

  if (!userEmail || !emailType) {
    return new Response(JSON.stringify({ error: 'Invalid Supabase auth hook payload' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const EmailTemplate = EMAIL_TEMPLATES[emailType]
  if (!EmailTemplate) {
    console.error('Unknown email action type', { emailType })
    return new Response(JSON.stringify({ error: `Unknown email type: ${emailType}` }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const targetEmail =
    emailType === 'email_change' && parsed.user?.new_email
      ? parsed.user.new_email
      : userEmail

  const tokenHash =
    emailType === 'email_change' && emailData.token_hash_new
      ? emailData.token_hash_new
      : (emailData.token_hash || '')

  const redirectTo = emailData.redirect_to || emailData.site_url || getSampleProjectUrl()
  const confirmationUrl = tokenHash
    ? `${supabaseUrl}/auth/v1/verify?token=${encodeURIComponent(tokenHash)}&type=${encodeURIComponent(emailType)}&redirect_to=${encodeURIComponent(redirectTo)}`
    : redirectTo

  const templateProps = {
    siteName: SITE_NAME,
    siteUrl: emailData.site_url || getSampleProjectUrl(),
    recipient: targetEmail,
    confirmationUrl,
    token: emailData.token_new || emailData.token || '',
    email: userEmail,
    newEmail: parsed.user?.new_email || targetEmail,
  }

  const html = await renderAsync(React.createElement(EmailTemplate, templateProps))
  const text = await renderAsync(React.createElement(EmailTemplate, templateProps), {
    plainText: true,
  })
  const subject = EMAIL_SUBJECTS[emailType] || 'Notification'
  const fromAddress = getDefaultFromEmail(`${SITE_NAME} <noreply@${FROM_DOMAIN}>`)

  const supabase = createClient(supabaseUrl, supabaseServiceKey)
  const messageId = crypto.randomUUID()

  try {
    const res = await sendViaResend({
      to: targetEmail,
      from: fromAddress,
      subject,
      html,
      text,
      idempotencyKey: messageId,
    })

    await supabase.from('email_send_log').insert({
      message_id: messageId,
      template_name: emailType,
      recipient_email: targetEmail,
      status: 'sent',
      metadata: res.id ? { resend_id: res.id } : null,
    })

    console.log('Auth email sent via Resend', { emailType, email: maskEmail(targetEmail) })
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    console.error('Failed to send auth email via Resend', {
      emailType,
      email: maskEmail(targetEmail),
      error: errMsg,
    })

    await supabase.from('email_send_log').insert({
      message_id: messageId,
      template_name: emailType,
      recipient_email: targetEmail,
      status: 'failed',
      error_message: errMsg.slice(0, 1000),
    })

    return new Response(JSON.stringify({ error: 'Failed to send auth email' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url)

  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  if (url.pathname.endsWith('/preview')) {
    return handlePreview(req)
  }

  try {
    return await handleWebhook(req)
  } catch (error) {
    console.error('Auth email hook error:', error)
    const message = error instanceof Error ? error.message : 'Unknown error'
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
