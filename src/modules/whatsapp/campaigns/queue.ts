import crypto from 'node:crypto';
import pool from '../../../db/pool';
import { CAMPAIGN_LIMITS, type CampaignStatus, type MessageType } from './constants';
import { inTransaction, isPhoneSuppressed, logCampaignEvent, type Queryable } from './db';
import { retryBackoffSeconds, type ClassifiedSendError } from './errors';
import { advancePacing, effectiveMessageDelay } from './pacing';

export type CampaignRow = {
  id: number;
  idempotency_key: string | null;
  name: string;
  sales_session_id: number | null;
  wa_session_slug: string | null;
  sender_phone: string | null;
  message_type: MessageType;
  message_body: string;
  image_path: string | null;
  batch_size: number;
  message_delay_seconds: number;
  batch_delay_seconds: number;
  max_attempts: number;
  status: CampaignStatus;
  pause_reason: string | null;
  auto_paused: boolean;
  source_file_name: string | null;
  import_summary: Record<string, unknown>;
  total_recipients: number;
  next_run_at: Date | null;
  batch_progress: number;
  current_batch: number;
  consecutive_failures: number;
  last_processed_position: number;
  last_processed_phone: string | null;
  last_attempt_at: Date | null;
  consent_confirmed_at: Date | null;
  created_by: number | null;
  started_at: Date | null;
  paused_at: Date | null;
  completed_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export type ClaimedMessage = {
  campaign: CampaignRow;
  recipientId: string;
  position: number;
  phone: string;
  attempt: number;
  claimToken: string;
  maxPerMinute: number | null;
};

export type SendOutcome =
  | { ok: true; providerMessageId: string | null }
  | { ok: false; error: ClassifiedSendError };

export async function lockCampaign(db: Queryable, id: number): Promise<CampaignRow | null> {
  const res = await db.query<CampaignRow>(`SELECT * FROM wa_campaigns WHERE id = $1 FOR UPDATE`, [
    id,
  ]);
  return res.rows[0] ?? null;
}

export async function autoPause(db: Queryable, id: number, reason: string): Promise<void> {
  const res = await db.query(
    `UPDATE wa_campaigns
     SET status = 'paused', auto_paused = TRUE, pause_reason = $2, paused_at = NOW(),
         next_run_at = NULL, consecutive_failures = 0, updated_at = NOW()
     WHERE id = $1 AND status = 'running'`,
    [id, reason.slice(0, 700)],
  );
  if (res.rowCount) await logCampaignEvent(db, id, 'auto_paused', reason.slice(0, 700));
}

/** Complete the campaign once nothing is left. Caller holds the campaign row lock. */
async function settleIfDone(db: Queryable, id: number): Promise<boolean> {
  const left = await db.query<{ ready: boolean; sending: boolean }>(
    `SELECT
       EXISTS (SELECT 1 FROM wa_campaign_recipients
         WHERE campaign_id = $1 AND status = 'pending'
           AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())) AS ready,
       EXISTS (SELECT 1 FROM wa_campaign_recipients
         WHERE campaign_id = $1 AND status = 'sending') AS sending`,
    [id],
  );
  if (left.rows[0].ready || left.rows[0].sending) return false;
  const waiting = await db.query<{ next_at: Date | null }>(
    `SELECT MIN(next_attempt_at) AS next_at FROM wa_campaign_recipients
     WHERE campaign_id = $1 AND status = 'pending'`,
    [id],
  );
  const { next_at } = waiting.rows[0];
  if (next_at) {
    await db.query(
      `UPDATE wa_campaigns SET next_run_at = GREATEST(COALESCE(next_run_at, NOW()), $2::timestamptz)
       WHERE id = $1 AND status = 'running'`,
      [id, next_at],
    );
    return false;
  }
  const done = await db.query(
    `UPDATE wa_campaigns
     SET status = 'completed', completed_at = NOW(), next_run_at = NULL,
         pause_reason = NULL, auto_paused = FALSE, updated_at = NOW()
     WHERE id = $1 AND status IN ('running', 'paused')`,
    [id],
  );
  if (done.rowCount) await logCampaignEvent(db, id, 'completed', 'اكتمل إرسال الحملة');
  return true;
}

/**
 * Messages left in "sending" by a crashed process may already have reached WhatsApp.
 * They are closed as unknown and never sent again.
 */
export async function recoverStaleClaims(): Promise<number> {
  const stale = await pool.query<{ campaign_id: number }>(
    `SELECT DISTINCT campaign_id FROM wa_campaign_recipients
     WHERE status = 'sending' AND claimed_at < NOW() - make_interval(secs => $1)`,
    [CAMPAIGN_LIMITS.staleClaimSeconds],
  );
  let recovered = 0;
  for (const { campaign_id } of stale.rows) {
    recovered += await inTransaction(async (db) => {
      const campaign = await lockCampaign(db, campaign_id);
      if (!campaign) return 0;
      const res = await db.query<{ position: number; phone: string }>(
        `UPDATE wa_campaign_recipients
         SET status = 'unknown', claim_token = NULL, error_code = 'INTERRUPTED',
             error_message = 'توقف الخادم أثناء الإرسال ولم تتأكد النتيجة؛ لن تُعاد الرسالة تلقائياً',
             updated_at = NOW()
         WHERE campaign_id = $1 AND status = 'sending'
           AND claimed_at < NOW() - make_interval(secs => $2)
         RETURNING position, phone`,
        [campaign_id, CAMPAIGN_LIMITS.staleClaimSeconds],
      );
      if (!res.rowCount) return 0;
      const last = res.rows[res.rows.length - 1];
      await db.query(
        `UPDATE wa_campaigns SET last_processed_position = GREATEST(last_processed_position, $2),
           last_processed_phone = $3, updated_at = NOW() WHERE id = $1`,
        [campaign_id, last.position, last.phone],
      );
      await logCampaignEvent(
        db,
        campaign_id,
        'recovered',
        `رسالة غير مؤكدة بعد انقطاع: ${last.phone}`,
      );
      await settleIfDone(db, campaign_id);
      return res.rowCount;
    });
  }
  return recovered;
}

/** Atomically claim at most one due message. One in-flight message per sender number. */
export async function claimNextMessage(): Promise<ClaimedMessage | null> {
  return inTransaction(async (db) => {
    const due = await db.query<CampaignRow>(
      `SELECT * FROM wa_campaigns
       WHERE status = 'running' AND next_run_at <= NOW()
       ORDER BY next_run_at ASC, id ASC
       LIMIT 10
       FOR UPDATE SKIP LOCKED`,
    );

    for (const campaign of due.rows) {
      const defer = (seconds: number) =>
        db.query(
          `UPDATE wa_campaigns SET next_run_at = NOW() + make_interval(secs => $2) WHERE id = $1`,
          [campaign.id, seconds],
        );

      const slug = campaign.wa_session_slug;
      if (!slug) {
        await autoPause(db, campaign.id, 'لا يوجد رقم إرسال محدد للحملة');
        continue;
      }

      const lock = await db.query<{ ok: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext('wa_campaign:' || $1)) AS ok`,
        [slug],
      );
      if (!lock.rows[0].ok) continue;

      const session = await db.query<{
        is_enabled: boolean;
        max_messages_per_minute: number;
        teacher_id: number | null;
      }>(
        `SELECT is_enabled, max_messages_per_minute, teacher_id FROM wa_sessions WHERE slug = $1`,
        [slug],
      );
      const s = session.rows[0];
      if (!s || !s.is_enabled || s.teacher_id != null) {
        await autoPause(db, campaign.id, 'رقم الإرسال محذوف أو معطّل');
        continue;
      }

      const busy = await db.query<{ inflight: boolean; wait: number | null }>(
        `SELECT
           EXISTS (
             SELECT 1 FROM wa_campaign_recipients r
             JOIN wa_campaigns c ON c.id = r.campaign_id
             WHERE r.status = 'sending' AND c.wa_session_slug = $1
           ) AS inflight,
           (SELECT EXTRACT(EPOCH FROM (MAX(last_attempt_at) + make_interval(secs => $2) - NOW()))::float
              FROM wa_campaigns WHERE wa_session_slug = $1) AS wait`,
        [slug, effectiveMessageDelay(1, s.max_messages_per_minute)],
      );
      if (busy.rows[0].inflight) {
        await defer(3);
        continue;
      }
      if ((busy.rows[0].wait ?? 0) > 0.05) {
        await defer(busy.rows[0].wait as number);
        continue;
      }

      for (let skipped = 0; skipped < 200; skipped++) {
        const next = await db.query<{
          id: string;
          position: number;
          phone: string;
          attempts: number;
        }>(
          `SELECT id, position, phone, attempts FROM wa_campaign_recipients
           WHERE campaign_id = $1 AND status = 'pending'
             AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
           ORDER BY position ASC
           LIMIT 1
           FOR UPDATE`,
          [campaign.id],
        );
        const r = next.rows[0];
        if (!r) {
          await settleIfDone(db, campaign.id);
          break;
        }
        if (await isPhoneSuppressed(db, r.phone)) {
          await db.query(
            `UPDATE wa_campaign_recipients
             SET status = 'skipped', error_code = 'OPTED_OUT',
                 error_message = 'العميل طلب إيقاف الرسائل', updated_at = NOW()
             WHERE id = $1`,
            [r.id],
          );
          continue;
        }

        const claimToken = crypto.randomUUID();
        await db.query(
          `UPDATE wa_campaign_recipients
           SET status = 'sending', attempts = attempts + 1, claim_token = $2, claimed_at = NOW(),
               next_attempt_at = NULL, updated_at = NOW()
           WHERE id = $1 AND status = 'pending'`,
          [r.id, claimToken],
        );
        await db.query(`UPDATE wa_campaigns SET last_attempt_at = NOW() WHERE id = $1`, [
          campaign.id,
        ]);
        return {
          campaign,
          recipientId: r.id,
          position: r.position,
          phone: r.phone,
          attempt: r.attempts + 1,
          claimToken,
          maxPerMinute: s.max_messages_per_minute,
        };
      }
    }
    return null;
  });
}

export async function finishMessage(claim: ClaimedMessage, outcome: SendOutcome): Promise<void> {
  await inTransaction(async (db) => {
    const campaign = await lockCampaign(db, claim.campaign.id);
    if (!campaign) return;
    const cancelled = campaign.status === 'cancelled';
    const guard = `WHERE id = $1 AND status = 'sending' AND claim_token = $2`;
    const base = [claim.recipientId, claim.claimToken];
    let updated;
    let processed = true;
    let haltReason: string | null = null;
    let failures = campaign.consecutive_failures;

    if (outcome.ok) {
      failures = 0;
      updated = await db.query(
        `UPDATE wa_campaign_recipients
         SET status = 'sent', sent_at = NOW(), provider_message_id = $3, claim_token = NULL,
             error_code = NULL, error_message = NULL, updated_at = NOW() ${guard}`,
        [...base, outcome.providerMessageId],
      );
    } else {
      const { kind, code, message } = outcome.error;
      const args = [...base, code.slice(0, 64), message];
      if (kind === 'halt' || (kind === 'retry' && claim.attempt < campaign.max_attempts)) {
        processed = false;
        const halt = kind === 'halt';
        if (halt) haltReason = message;
        updated = await db.query(
          `UPDATE wa_campaign_recipients
           SET status = $5, claim_token = NULL, error_code = $3, error_message = $4,
               attempts = attempts - $6::int,
               next_attempt_at = CASE WHEN $7::int > 0 THEN NOW() + make_interval(secs => $7::int) END,
               updated_at = NOW() ${guard}`,
          [
            ...args,
            cancelled ? 'cancelled' : 'pending',
            halt ? 1 : 0,
            halt || cancelled ? 0 : retryBackoffSeconds(claim.attempt),
          ],
        );
      } else {
        failures += 1;
        updated = await db.query(
          `UPDATE wa_campaign_recipients
           SET status = $5, claim_token = NULL, error_code = $3, error_message = $4,
               updated_at = NOW() ${guard}`,
          [...args, kind === 'unknown' ? 'unknown' : 'failed'],
        );
      }
    }
    if (!updated.rowCount) return;

    const pacing = haltReason
      ? {
          batchProgress: campaign.batch_progress,
          currentBatch: campaign.current_batch,
          waitSeconds: 0,
        }
      : advancePacing({
          batchSize: campaign.batch_size,
          messageDelaySeconds: campaign.message_delay_seconds,
          batchDelaySeconds: campaign.batch_delay_seconds,
          batchProgress: campaign.batch_progress,
          currentBatch: campaign.current_batch,
          maxPerMinute: claim.maxPerMinute,
        });

    // next_run_at is kept while paused so resuming still honors the remaining wait.
    await db.query(
      `UPDATE wa_campaigns SET
         batch_progress = $2, current_batch = $3, consecutive_failures = $4,
         next_run_at = CASE WHEN status = 'cancelled' THEN NULL
                            ELSE NOW() + make_interval(secs => $5) END,
         last_attempt_at = NOW(),
         last_processed_position = CASE WHEN $6::boolean
           THEN GREATEST(last_processed_position, $7::int) ELSE last_processed_position END,
         last_processed_phone = CASE WHEN $6::boolean THEN $8 ELSE last_processed_phone END,
         updated_at = NOW()
       WHERE id = $1`,
      [
        campaign.id,
        pacing.batchProgress,
        pacing.currentBatch,
        failures,
        pacing.waitSeconds,
        processed,
        claim.position,
        claim.phone,
      ],
    );

    if (cancelled) return;
    if (await settleIfDone(db, campaign.id)) return;
    if (haltReason) {
      await autoPause(db, campaign.id, haltReason);
    } else if (failures >= CAMPAIGN_LIMITS.consecutiveFailureLimit) {
      await autoPause(
        db,
        campaign.id,
        `فشل إرسال ${failures} رسائل متتالية. آخر خطأ: ${outcome.ok ? '' : outcome.error.message}`,
      );
    }
  });
}
