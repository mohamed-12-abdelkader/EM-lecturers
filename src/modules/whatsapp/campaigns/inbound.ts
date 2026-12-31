import pool from '../../../db/pool';
import { logger } from '../../../utils';
import { isOptOutMessage } from './pacing';

const ACK_TYPES = new Set([
  'message.ack',
  'message_ack',
  'message.status',
  'message.delivered',
  'message.read',
]);

export function isDeliveryEvent(type: unknown): boolean {
  return typeof type === 'string' && ACK_TYPES.has(type);
}

/**
 * Record a delivery receipt if the gateway ever forwards one for a campaign message.
 * Returns false for anything else so the caller keeps its normal behavior.
 */
export async function handleDeliveryEvent(payload: Record<string, any>): Promise<boolean> {
  try {
    const meta = payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {};
    const messageId = String(payload.wa_message_id || payload.message_id || '').trim();
    const recipientId = String(meta.campaign_recipient_id || '');
    const campaignId = Number(meta.campaign_id);
    const byRef = /^\d{1,18}$/.test(recipientId) && Number.isInteger(campaignId) && campaignId > 0;
    if (!messageId && !byRef) return false;

    const ack = payload.ack ?? meta.ack;
    const status = String(payload.status || meta.status || payload.type).toLowerCase();
    const read = status.includes('read') || status.includes('played') || Number(ack) >= 3;
    const delivered = read || status.includes('deliver') || Number(ack) === 2;
    if (!delivered) return false;

    const res = await pool.query(
      `UPDATE wa_campaign_recipients
       SET delivered_at = COALESCE(delivered_at, NOW()),
           read_at = CASE WHEN $1::boolean THEN COALESCE(read_at, NOW()) ELSE read_at END,
           updated_at = NOW()
       WHERE status = 'sent' AND ${byRef ? 'id = $2 AND campaign_id = $3' : 'provider_message_id = $2'}`,
      byRef ? [read, recipientId, campaignId] : [read, messageId],
    );
    return (res.rowCount ?? 0) > 0;
  } catch (err) {
    logger.warn({ err }, 'WhatsApp campaign delivery event ignored');
    return false;
  }
}

/**
 * Track replies from campaign recipients. Only an explicit opt-out from someone who
 * received a campaign on this same number stops further handling.
 */
export async function handleCampaignReply(ctx: {
  sessionSlug: string;
  fromPhone: string;
  body: string;
}): Promise<{ optedOut: boolean }> {
  if (!/^\d{7,15}$/.test(ctx.fromPhone)) return { optedOut: false };
  try {
    const res = await pool.query<{ id: string; campaign_id: number; replied_at: Date | null }>(
      `SELECT r.id, r.campaign_id, r.replied_at
       FROM wa_campaign_recipients r JOIN wa_campaigns c ON c.id = r.campaign_id
       WHERE r.phone = $1 AND r.sent_at IS NOT NULL AND c.wa_session_slug = $2
         AND r.sent_at > NOW() - INTERVAL '30 days'
       ORDER BY r.sent_at DESC LIMIT 1`,
      [ctx.fromPhone, ctx.sessionSlug],
    );
    const hit = res.rows[0];
    if (!hit) return { optedOut: false };
    if (!hit.replied_at) {
      await pool.query(
        `UPDATE wa_campaign_recipients SET replied_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND replied_at IS NULL`,
        [hit.id],
      );
    }
    if (isOptOutMessage(ctx.body)) {
      await pool.query(
        `INSERT INTO wa_campaign_opt_outs (phone, reason, source, campaign_id)
         VALUES ($1, $2, 'reply', $3) ON CONFLICT (phone) DO NOTHING`,
        [ctx.fromPhone, ctx.body.trim().slice(0, 200), hit.campaign_id],
      );
      return { optedOut: true };
    }
    return { optedOut: false };
  } catch (err) {
    logger.warn({ err }, 'WhatsApp campaign reply tracking failed');
    return { optedOut: false };
  }
}
