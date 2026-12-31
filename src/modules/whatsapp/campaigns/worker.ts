import { logger } from '../../../utils';
import { whatsappConfig } from '../config/whatsapp';
import { getSession, isWhatsAppConfigured, sendMessage } from '../gateway/whatsappGatewayClient';
import { AI_SALES_AGENT_KEY } from '../automations/aiSalesAgent/constants';
import {
  bodyIndicatesFailure,
  classifySendError,
  extractProviderMessageId,
  type ClassifiedSendError,
} from './errors';
import { campaignImageExists, campaignImageUrl } from './media';
import {
  claimNextMessage,
  finishMessage,
  recoverStaleClaims,
  type ClaimedMessage,
  type SendOutcome,
} from './queue';

const TICK_MS = 2000;
const MAX_PARALLEL = 5;
const SESSION_CHECK_TTL_MS = 60_000;

let timer: NodeJS.Timeout | null = null;
let ticking = false;
let inflight = 0;
let lastRecovery = 0;
const sessionCheckedAt = new Map<string, number>();

const halt = (code: string, message: string): ClassifiedSendError => ({
  kind: 'halt',
  code,
  message,
});

/** Returns an error when the sender cannot be used right now. */
async function preflight(claim: ClaimedMessage): Promise<ClassifiedSendError | null> {
  const { campaign } = claim;
  const slug = campaign.wa_session_slug as string;

  if (campaign.message_type !== 'text' && !campaignImageExists(campaign.image_path)) {
    return halt('IMAGE_MISSING', 'ملف صورة الحملة غير موجود على الخادم');
  }

  if (Date.now() - (sessionCheckedAt.get(slug) ?? 0) < SESSION_CHECK_TTL_MS) return null;
  try {
    const session = await getSession(slug);
    if (session?.status !== 'ready') {
      return halt(
        'SESSION_NOT_READY',
        `رقم الإرسال غير متصل (الحالة: ${session?.status || 'غير معروفة'})`,
      );
    }
    sessionCheckedAt.set(slug, Date.now());
    return null;
  } catch (err) {
    const c = classifySendError(err);
    // Nothing was sent yet, so an ambiguous network error is safe to retry.
    return c.kind === 'unknown'
      ? { ...c, kind: 'retry', message: 'تعذّر الوصول إلى بوابة واتساب' }
      : c;
  }
}

async function deliver(claim: ClaimedMessage): Promise<SendOutcome> {
  const blocked = await preflight(claim);
  if (blocked) return { ok: false, error: blocked };

  const { campaign } = claim;
  const slug = campaign.wa_session_slug as string;
  const mediaUrl =
    campaign.message_type !== 'text' && campaign.image_path
      ? campaignImageUrl(campaign.image_path)
      : null;

  try {
    const response = await sendMessage({
      sessionId: slug,
      to: claim.phone,
      body: campaign.message_type === 'image' ? undefined : campaign.message_body,
      media: mediaUrl ? { url: mediaUrl } : undefined,
      metadata: {
        trigger_type: 'sales_campaign',
        service_key: AI_SALES_AGENT_KEY,
        campaign_id: campaign.id,
        campaign_recipient_id: claim.recipientId,
        idempotency_key: `wa-campaign:${campaign.id}:${claim.phone}`,
      },
    });
    const failure = bodyIndicatesFailure(response);
    if (failure) {
      const error = classifySendError({ response: { status: 422, data: failure } });
      sessionCheckedAt.delete(slug);
      return { ok: false, error };
    }
    return { ok: true, providerMessageId: extractProviderMessageId(response) };
  } catch (err) {
    sessionCheckedAt.delete(slug);
    return { ok: false, error: classifySendError(err) };
  }
}

async function processClaim(claim: ClaimedMessage): Promise<void> {
  const outcome = await deliver(claim);
  if (!outcome.ok) {
    logger.warn(
      { campaignId: claim.campaign.id, recipientId: claim.recipientId, ...outcome.error },
      'WhatsApp campaign message failed',
    );
  }
  // Only the DB write is retried here; the WhatsApp send is never repeated.
  for (let i = 0; i < 4; i++) {
    try {
      await finishMessage(claim, outcome);
      return;
    } catch (err) {
      if (i === 3) throw err;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
}

/** Run one claimed message to completion. Exposed for tests. */
export async function runCampaignStep(): Promise<boolean> {
  const claim = await claimNextMessage();
  if (!claim) return false;
  await processClaim(claim);
  return true;
}

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    if (Date.now() - lastRecovery > 60_000) {
      lastRecovery = Date.now();
      await recoverStaleClaims();
    }
    while (inflight < MAX_PARALLEL) {
      const claim = await claimNextMessage();
      if (!claim) break;
      inflight += 1;
      processClaim(claim)
        .catch((err) => logger.error({ err }, 'WhatsApp campaign processing failed'))
        .finally(() => {
          inflight -= 1;
        });
    }
  } catch (err) {
    logger.error({ err }, 'WhatsApp campaign worker tick failed');
  } finally {
    ticking = false;
  }
}

export function isCampaignWorkerEnabled(): boolean {
  return whatsappConfig.workerEnabled && isWhatsAppConfigured();
}

export function startCampaignWorker(): void {
  if (timer || !isCampaignWorkerEnabled()) return;
  timer = setInterval(() => void tick(), TICK_MS);
  logger.info('WhatsApp campaign worker started');
}
