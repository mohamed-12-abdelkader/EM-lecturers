export type PacingState = {
  batchSize: number;
  messageDelaySeconds: number;
  batchDelaySeconds: number;
  batchProgress: number;
  currentBatch: number;
  maxPerMinute?: number | null;
};

/** The configured delay, never faster than the session's per-minute cap. */
export function effectiveMessageDelay(delaySeconds: number, maxPerMinute?: number | null): number {
  const cap = Number(maxPerMinute);
  const floor = Number.isFinite(cap) && cap > 0 ? Math.ceil(60 / cap) : 1;
  return Math.max(1, delaySeconds, floor);
}

/** Fixed (non-random) schedule after one send attempt. */
export function advancePacing(state: PacingState): {
  batchProgress: number;
  currentBatch: number;
  waitSeconds: number;
} {
  const gap = effectiveMessageDelay(state.messageDelaySeconds, state.maxPerMinute);
  const progress = state.batchProgress + 1;
  if (progress >= state.batchSize) {
    return {
      batchProgress: 0,
      currentBatch: state.currentBatch + 1,
      waitSeconds: Math.max(gap, state.batchDelaySeconds),
    };
  }
  return { batchProgress: progress, currentBatch: state.currentBatch, waitSeconds: gap };
}

export function batchNumberFor(position: number, batchSize: number): number {
  return Math.floor((position - 1) / batchSize) + 1;
}

const OPT_OUT_WORDS = new Set([
  'stop',
  'unsubscribe',
  'stop all',
  'ايقاف',
  'توقف',
  'الغاء الاشتراك',
  'الغاء اشتراك',
  'وقف الرسائل',
  'ايقاف الرسائل',
  'لا ترسل',
  'متبعتش تاني',
]);

export function isOptOutMessage(body: string): boolean {
  const text = String(body || '')
    .toLowerCase()
    .replace(/[\u064b-\u0652\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/[.!؟?،,]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return OPT_OUT_WORDS.has(text);
}
