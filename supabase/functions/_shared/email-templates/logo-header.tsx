/// <reference types="npm:@types/react@18.3.1" />
import * as React from 'npm:react@18.3.1'
import { Img, Section } from 'npm:@react-email/components@0.0.22'

const SITE_URL = (typeof Deno !== 'undefined' ? Deno.env.get('SITE_URL') : undefined) || 'https://ais-pre-7d7spr6jajp4dtnfepb3aj-569172867872.europe-west2.run.app'
export const LOGO_URL = `${SITE_URL.trim().replace(/\/+$/, '')}/email-logo.png`

export const LogoHeader = () => (
  <Section style={{ textAlign: 'center' as const, padding: '20px 0 10px' }}>
    <Img
      src={LOGO_URL}
      alt="Digital Launch"
      width="160"
      height="40"
      style={{ display: 'inline-block', maxWidth: '160px', height: 'auto' }}
    />
  </Section>
)

export default LogoHeader
