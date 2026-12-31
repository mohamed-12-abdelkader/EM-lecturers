export const CAMPAIGN_LIMITS = {
  maxRecipients: 20000,
  maxSheetRows: 50000,
  maxExcelBytes: 10 * 1024 * 1024,
  maxImageBytes: 5 * 1024 * 1024,
  maxTextLength: 4000,
  maxCaptionLength: 1024,
  batchSize: { min: 1, max: 200, default: 20 },
  messageDelaySeconds: { min: 3, max: 3600, default: 15 },
  batchDelaySeconds: { min: 0, max: 86400, default: 300 },
  maxAttempts: { min: 1, max: 5, default: 3 },
  /** Consecutive failed recipients before the campaign pauses itself. */
  consecutiveFailureLimit: 10,
  /** A claimed message older than this is treated as interrupted. */
  staleClaimSeconds: 180,
} as const;

export type CampaignStatus = 'draft' | 'running' | 'paused' | 'completed' | 'cancelled';
export type RecipientStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'unknown'
  | 'cancelled'
  | 'skipped';
export type MessageType = 'text' | 'image' | 'text_image';

export const CAMPAIGN_STATUSES: CampaignStatus[] = [
  'draft',
  'running',
  'paused',
  'completed',
  'cancelled',
];
export const RECIPIENT_STATUSES: RecipientStatus[] = [
  'pending',
  'sending',
  'sent',
  'failed',
  'unknown',
  'cancelled',
  'skipped',
];

export const CAMPAIGN_STATUS_AR: Record<CampaignStatus, string> = {
  draft: 'مسودة',
  running: 'قيد الإرسال',
  paused: 'متوقفة مؤقتاً',
  completed: 'مكتملة',
  cancelled: 'ملغاة',
};

export const RECIPIENT_STATUS_AR: Record<RecipientStatus, string> = {
  pending: 'في الانتظار',
  sending: 'جارٍ الإرسال',
  sent: 'تم الإرسال',
  failed: 'فشل',
  unknown: 'غير مؤكدة',
  cancelled: 'ملغاة',
  skipped: 'مستبعدة',
};
