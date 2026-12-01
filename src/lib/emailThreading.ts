export interface ParsedEmailMessage {
  subject: string | null;
  mainBody: string;
  quotedHistory: string;
}

function findQuoteSplitIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    // 1. Single-line Gmail/Apple Mail attribution (FR / EN)
    if (
      /^Le\s+.+\s+a\s+[ée]crit\s*:?\s*$/i.test(trimmed) ||
      /^On\s+.+\s+wrote\s*:?\s*$/i.test(trimmed)
    ) {
      return i;
    }

    // 2. Wrapped 2-to-3 line attribution (Gmail wraps long `<email>` lines)
    if (/^(?:Le\s+\S|On\s+\S)/i.test(trimmed)) {
      const lookahead = lines
        .slice(i, Math.min(lines.length, i + 4))
        .map((l) => l.trim())
        .join(' ');
      if (
        /^Le\s+.{8,260}\s+a\s+[ée]crit\s*:?\s*(?:>|$)/i.test(lookahead) ||
        /^On\s+.{8,260}\s+wrote\s*:?\s*(?:>|$)/i.test(lookahead)
      ) {
        return i;
      }
    }

    // 3. Outlook / Thunderbird / Apple Mail dividers
    if (
      /^-{2,}\s*(?:Original Message|Message d'origine|Message original|Forwarded message|Message transf[ée]r[ée])\s*-{0,}/i.test(trimmed) ||
      /^_{5,}$/.test(trimmed) ||
      /^Begin forwarded message\s*:/i.test(trimmed) ||
      /^D[ée]but du message r[ée]exp[ée]di[ée]\s*:/i.test(trimmed)
    ) {
      return i;
    }

    // 4. Outlook header block ("De : ... \n Envoyé : ..." / "From: ... \n Sent: ...")
    if (/^(?:De|From)\s*:\s*.+$/i.test(trimmed)) {
      const nextBlock = lines.slice(i + 1, Math.min(lines.length, i + 5)).join('\n');
      if (/^\s*(?:Envoy[ée]|Sent|Date|À|To|Objet|Subject)\s*:/im.test(nextBlock)) {
        return i;
      }
    }

    // 5. Direct quote block starting with ">" (if there was real content before it)
    if (trimmed.startsWith('>') && i > 0) {
      const hasPriorText = lines.slice(0, i).some((l) => l.trim().length > 0);
      if (hasPriorText) {
        return i;
      }
    }
  }

  return -1;
}

export function parseEmailActivity(rawDescription: string | null | undefined, leadResponse?: string | null): ParsedEmailMessage {
  const cleaned = String(rawDescription || '')
    .replace(/^(?:📩|📤)\s*/, '')
    .trim();

  let subject: string | null = null;
  let body = cleaned;

  // Format stored by send-lead-email & handle-email-suppression: "<subject>\n\n<body>"
  const sepIdx = cleaned.indexOf('\n\n');
  if (sepIdx > 0) {
    const firstPart = cleaned.slice(0, sepIdx).trim();
    const restPart = cleaned.slice(sepIdx + 2).trim();
    if (firstPart && !firstPart.includes('\n') && restPart) {
      subject = firstPart;
      body = restPart;
    }
  } else if (leadResponse && leadResponse.trim()) {
    body = leadResponse.trim();
  }

  const lines = body.split(/\r?\n/);
  const splitIdx = findQuoteSplitIndex(lines);

  if (splitIdx === -1) {
    return {
      subject,
      mainBody: body,
      quotedHistory: '',
    };
  }

  const mainBody = lines.slice(0, splitIdx).join('\n').trim();
  const quotedHistory = lines.slice(splitIdx).join('\n').trim();

  // Never hide everything if the reply consisted solely of a quote
  if (!mainBody) {
    return {
      subject,
      mainBody: body,
      quotedHistory: '',
    };
  }

  return {
    subject,
    mainBody,
    quotedHistory,
  };
}
