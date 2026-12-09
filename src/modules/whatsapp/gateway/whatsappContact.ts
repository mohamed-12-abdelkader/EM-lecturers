import crypto from 'node:crypto';

export type WhatsAppContactKind = 'phone' | 'jid' | 'username';

export type WhatsAppContact = {
  /** Stable key for DB lookups (conversations / inbound from_phone). */
  contactKey: string;
  /** Value the gateway should send to (phone digits or full JID / username). */
  sendTo: string;
  kind: WhatsAppContactKind;
  raw: string;
};

const PHONE_SERVERS = new Set(['c.us', 's.whatsapp.net']);

/** Normalize phone to WhatsApp digits (E.164 without +). */
export function normalizePhone(phone: string): string {
  let digits = phone.replace(/[^0-9]/g, '');

  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }

  if (
    digits.startsWith('966') ||
    digits.startsWith('20') ||
    digits.startsWith('971') ||
    digits.startsWith('973') ||
    digits.startsWith('965') ||
    digits.startsWith('974')
  ) {
    return digits;
  }

  if (digits.startsWith('05') && digits.length === 10) {
    return `966${digits.slice(1)}`;
  }
  if (digits.startsWith('5') && digits.length === 9) {
    return `966${digits}`;
  }

  if (digits.startsWith('01') && digits.length === 11) {
    return `20${digits.slice(1)}`;
  }
  if (/^1[0125]\d{8}$/.test(digits)) {
    return `20${digits}`;
  }

  return digits;
}

function compactKey(prefix: string, value: string, maxLen = 128): string {
  if (value.length <= maxLen) return value;
  const digest = crypto.createHash('sha1').update(value).digest('hex').slice(0, 40);
  return `${prefix}:${digest}`;
}

/**
 * Resolve inbound/outbound WhatsApp identity without destroying username / @lid JIDs.
 * Phone JIDs still normalize to E.164 digits (no +).
 */
export function resolveWhatsAppContact(rawInput: string): WhatsAppContact {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    return { contactKey: '', sendTo: '', kind: 'phone', raw: '' };
  }

  const at = raw.indexOf('@');
  if (at > 0) {
    const user = raw.slice(0, at);
    const server = raw.slice(at + 1).toLowerCase();

    if (PHONE_SERVERS.has(server)) {
      const phone = normalizePhone(user);
      return {
        contactKey: phone,
        sendTo: phone,
        kind: 'phone',
        raw,
      };
    }

    // @lid and other non-phone JIDs — keep full JID for send + storage
    return {
      contactKey: compactKey('jid', raw),
      sendTo: raw,
      kind: 'jid',
      raw,
    };
  }

  const stripped = raw.replace(/[\s+\-()]/g, '');
  const digits = stripped.replace(/[^0-9]/g, '');
  const looksLikePhone =
    digits.length >= 8 &&
    digits.length === stripped.length &&
    /^[0-9]+$/.test(stripped);

  if (looksLikePhone) {
    const phone = normalizePhone(raw);
    return {
      contactKey: phone,
      sendTo: phone,
      kind: 'phone',
      raw,
    };
  }

  // Username / alphanumeric handle (WhatsApp username contacts)
  return {
    contactKey: compactKey('user', raw),
    sendTo: raw,
    kind: 'username',
    raw,
  };
}

/** Normalize only classic phone targets; pass JID/username through unchanged. */
export function resolveOutboundTo(to: string): string {
  const contact = resolveWhatsAppContact(to);
  return contact.sendTo || String(to || '').trim();
}
