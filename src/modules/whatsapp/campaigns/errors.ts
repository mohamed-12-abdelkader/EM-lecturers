/**
 * retry     → temporary failure, the message was not accepted.
 * fail      → permanent failure for this recipient only.
 * unknown   → the gateway may have sent it; never resend automatically.
 * halt      → rate limit or account problem; pause the campaign.
 */
export type SendErrorKind = 'retry' | 'fail' | 'unknown' | 'halt';

export type ClassifiedSendError = {
  kind: SendErrorKind;
  code: string;
  message: string;
};

const RECIPIENT_RE =
  /not (registered|on whatsapp|a whatsapp|exist)|isn'?t on whatsapp|no (whatsapp|lid)|invalid (number|phone|recipient|wid|jid|to)|number.*(invalid|not found)|recipient.*(invalid|not found)|phone.*(invalid|not found)|not_registered|invalid_number/i;
const RATE_RE =
  /rate[\s_-]?(limit|overlimit)|too many|overlimit|throttl|quota|limit (reached|exceeded)|reachout|spam/i;
const ACCOUNT_RE =
  /banned|suspend|restrict|account.*(block|lock|disabl)|unauthori[sz]ed|forbidden|logged[\s_-]?out|logout|not[\s_-]?(ready|connected|authenticated|initiali[sz]ed)|disconnected|session.*(not found|closed|missing|unavailable|expired|invalid)|no session|client.*(not|closed)|target closed|protocol error|detached frame|execution context/i;
const TRANSIENT_RE = /temporar|try again|unavailable|busy|overloaded/i;

const NOT_SENT_NETWORK = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
const AMBIGUOUS_NETWORK = new Set([
  'ECONNABORTED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ERR_CANCELED',
]);

function detailOf(data: unknown, fallback: string): string {
  if (data == null || data === '') return fallback;
  if (typeof data === 'string') return data;
  if (typeof data === 'object') {
    const d = data as Record<string, any>;
    const parts = [d.code, d.error?.code, d.error?.message, d.error, d.message, d.detail, d.reason]
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => String(p).trim());
    if (parts.length) return [...new Set(parts)].join(': ');
    try {
      return JSON.stringify(data);
    } catch {
      return fallback;
    }
  }
  return String(data);
}

export function classifySendError(err: unknown): ClassifiedSendError {
  const e = (err ?? {}) as {
    code?: string;
    message?: string;
    status?: number;
    isAxiosError?: boolean;
    response?: { status?: number; data?: unknown };
  };
  const status = e.response?.status;
  const netCode = String(e.code || '');
  const detail = detailOf(e.response?.data, e.message || String(err)).slice(0, 500);
  const out = (kind: SendErrorKind, code: string, label: string): ClassifiedSendError => ({
    kind,
    code,
    message: `${label} (${detail})`.slice(0, 700),
  });

  if (!status) {
    if (NOT_SENT_NETWORK.has(netCode)) {
      return out('retry', netCode, 'تعذّر الاتصال ببوابة واتساب');
    }
    if (AMBIGUOUS_NETWORK.has(netCode) || /timeout|socket hang up|aborted/i.test(detail)) {
      return out('unknown', netCode || 'TIMEOUT', 'انقطع الاتصال أثناء الإرسال ولم تتأكد النتيجة');
    }
    if (e.status === 503) return out('halt', 'GATEWAY_NOT_CONFIGURED', 'بوابة واتساب غير مهيأة');
    if (e.isAxiosError) {
      return out('unknown', netCode || 'NETWORK', 'خطأ في الاتصال أثناء الإرسال ولم تتأكد النتيجة');
    }
    return out('fail', netCode || 'SEND_ERROR', 'فشل الإرسال');
  }

  const code = `HTTP_${status}`;
  if (status === 429 || RATE_RE.test(detail)) {
    return out('halt', 'RATE_LIMITED', 'تم تجاوز حد الإرسال المسموح');
  }
  if (status === 401 || status === 403) {
    return out('halt', code, 'رفضت بوابة واتساب صلاحية الوصول');
  }
  if (RECIPIENT_RE.test(detail)) {
    return out('fail', 'INVALID_RECIPIENT', 'الرقم غير متاح على واتساب');
  }
  if (ACCOUNT_RE.test(detail)) {
    return out('halt', 'ACCOUNT_PROBLEM', 'مشكلة في حساب أو جلسة واتساب');
  }
  if (status === 404) return out('halt', code, 'جلسة واتساب أو مسار البوابة غير موجود');
  if (status === 413 || status === 415) {
    return out('halt', code, 'رفضت بوابة واتساب محتوى الرسالة أو الصورة');
  }
  if (status === 503) return out('retry', code, 'بوابة واتساب غير متاحة مؤقتاً');
  if (status === 408 || status === 502 || status === 504) {
    return out('unknown', code, 'لم يصل رد مؤكد من بوابة واتساب');
  }
  if (status >= 500 && TRANSIENT_RE.test(detail)) {
    return out('retry', code, 'خطأ مؤقت في بوابة واتساب');
  }
  return out('fail', code, 'فشل الإرسال');
}

/** Fixed exponential backoff: 30s, 60s, 120s, ... capped at 15 minutes. */
export function retryBackoffSeconds(attempt: number): number {
  return Math.min(900, 30 * 2 ** Math.max(0, attempt - 1));
}

/** Pull the provider message id out of the gateway response when present. */
export function extractProviderMessageId(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, any>;
  const candidates = [
    d.wa_message_id,
    d.message_id,
    d.messageId,
    d.id?._serialized,
    d.message?.wa_message_id,
    d.message?.id?._serialized,
    d.message?.id,
    d.data?.wa_message_id,
    d.data?.message_id,
    d.data?.id,
    d.key?.id,
    d.id,
  ];
  for (const c of candidates) {
    if ((typeof c === 'string' && c.trim()) || typeof c === 'number')
      return String(c).slice(0, 300);
  }
  return null;
}

/** Some gateways answer 200 with an error body. */
export function bodyIndicatesFailure(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, any>;
  const status = typeof d.status === 'string' ? d.status.toLowerCase() : '';
  if (d.success === false || d.ok === false || status === 'failed' || status === 'error') {
    return detailOf(d, 'gateway reported failure');
  }
  return null;
}
