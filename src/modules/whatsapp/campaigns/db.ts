import type { PoolClient } from 'pg';
import pool from '../../../db/pool';

export type Queryable = Pick<PoolClient, 'query'>;

export async function inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function logCampaignEvent(
  db: Queryable,
  campaignId: number,
  eventType: string,
  message: string | null = null,
  actorId: number | null = null,
): Promise<void> {
  await db.query(
    `INSERT INTO wa_campaign_events (campaign_id, event_type, message, actor_id)
     VALUES ($1, $2, $3, $4)`,
    [campaignId, eventType, message, actorId],
  );
}

/** Numbers that must not receive campaigns: opt-outs plus sales leads who asked to stop. */
export const SUPPRESSED_PHONES_SQL = `
  SELECT phone::text AS phone FROM wa_campaign_opt_outs
  UNION
  SELECT contact_phone AS phone FROM wa_sales_leads
  WHERE followups_stopped = TRUE
    AND status <> 'won'
    AND stage <> 'won'
    AND COALESCE(followup_stop_reason, '') NOT IN ('won', 'lost')`;

export async function loadSuppressedPhones(): Promise<Set<string>> {
  const res = await pool.query<{ phone: string }>(SUPPRESSED_PHONES_SQL);
  return new Set(res.rows.map((r) => r.phone));
}

export async function isPhoneSuppressed(db: Queryable, phone: string): Promise<boolean> {
  const res = await db.query(
    `SELECT 1 FROM wa_campaign_opt_outs WHERE phone = $1
     UNION ALL
     SELECT 1 FROM wa_sales_leads
     WHERE contact_phone = $1
       AND followups_stopped = TRUE
       AND status <> 'won'
       AND stage <> 'won'
       AND COALESCE(followup_stop_reason, '') NOT IN ('won', 'lost')
     LIMIT 1`,
    [phone],
  );
  return (res.rowCount ?? 0) > 0;
}
