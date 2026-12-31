import { z } from 'zod';
import pool from '../../../db/pool';
import { HttpError } from '../../../utils';
import { AI_SALES_AGENT_KEY } from '../automations/aiSalesAgent/constants';
import { getSession, isWhatsAppConfigured } from '../gateway/whatsappGatewayClient';
import { WhatsAppSessionService } from '../sessions/whatsappSession.service';
import {
  CAMPAIGN_LIMITS as L,
  CAMPAIGN_STATUSES,
  CAMPAIGN_STATUS_AR,
  RECIPIENT_STATUSES,
  RECIPIENT_STATUS_AR,
  type RecipientStatus,
} from './constants';
import { inTransaction, loadSuppressedPhones, logCampaignEvent, type Queryable } from './db';
import { analyzeWorkbook, buildWorkbook, ImportError, type ImportAnalysis } from './excel';
import { campaignImageExists, removeCampaignImage, saveCampaignImage } from './media';
import { checkCampaignPhone, resolveDefaultCountry } from './phone';
import { lockCampaign, type CampaignRow } from './queue';
import { isCampaignWorkerEnabled } from './worker';

const range = (r: { min: number; max: number }) => z.number().int().min(r.min).max(r.max);

const fields = {
  name: z.string().trim().min(2, 'اسم الحملة مطلوب').max(200),
  sales_session_id: z.number().int().positive().nullable(),
  wa_session_slug: z.string().trim().min(1).max(64).nullable(),
  message_type: z.enum(['text', 'image', 'text_image']),
  message_body: z.string().max(L.maxTextLength, `الحد الأقصى للرسالة ${L.maxTextLength} حرف`),
  batch_size: range(L.batchSize),
  message_delay_seconds: range(L.messageDelaySeconds),
  batch_delay_seconds: range(L.batchDelaySeconds),
  max_attempts: range(L.maxAttempts),
};

const createSchema = z
  .object({ ...fields, idempotency_key: z.string().trim().min(8).max(100) })
  .partial()
  .required({ name: true });
const updateSchema = z.object(fields).partial();

function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const custom = /[\u0600-\u06ff]/.test(issue.message);
    throw new HttpError(
      400,
      custom ? issue.message : `قيمة غير صالحة للحقل ${issue.path.join('.')}`,
    );
  }
  return result.data;
}

const STATS_SQL = `
  SELECT
    COUNT(*) FILTER (WHERE r.status = 'sent')::int AS sent,
    COUNT(*) FILTER (WHERE r.status = 'failed')::int AS failed,
    COUNT(*) FILTER (WHERE r.status = 'unknown')::int AS unknown,
    COUNT(*) FILTER (WHERE r.status IN ('pending', 'sending'))::int AS pending,
    COUNT(*) FILTER (WHERE r.status = 'sending')::int AS sending,
    COUNT(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled,
    COUNT(*) FILTER (WHERE r.status = 'skipped')::int AS skipped,
    COUNT(*) FILTER (WHERE r.delivered_at IS NOT NULL)::int AS delivered,
    COUNT(*) FILTER (WHERE r.read_at IS NOT NULL)::int AS read,
    COUNT(*) FILTER (WHERE r.replied_at IS NOT NULL)::int AS replied
  FROM wa_campaign_recipients r WHERE r.campaign_id = c.id`;

const SELECT_SQL = `
  SELECT c.*, to_jsonb(st) AS stats, ss.name AS sales_session_name, u.name AS created_by_name
  FROM wa_campaigns c
  LEFT JOIN LATERAL (${STATS_SQL}) st ON TRUE
  LEFT JOIN wa_sales_agent_sessions ss ON ss.id = c.sales_session_id
  LEFT JOIN users u ON u.id = c.created_by`;

function present(row: any) {
  const { image_path, ...rest } = row;
  delete rest.idempotency_key;
  const s = row.stats;
  const total = Number(row.total_recipients) || 0;
  const processed = s.sent + s.failed + s.unknown + s.skipped;
  return {
    ...rest,
    image_url: image_path,
    stats: {
      ...s,
      total,
      processed,
      delivery_available: s.delivered > 0 || s.read > 0,
      progress: total ? Math.round((processed / total) * 1000) / 10 : 0,
    },
  };
}

function paging(query: any, fallback = 25, max = 100) {
  const limit = Math.min(max, Math.max(1, Math.floor(Number(query.limit)) || fallback));
  const offset = Math.max(0, Math.floor(Number(query.offset)) || 0);
  return { limit, offset };
}

async function requireLocked(db: Queryable, id: number): Promise<CampaignRow> {
  const c = await lockCampaign(db, id);
  if (!c) throw new HttpError(404, 'الحملة غير موجودة');
  return c;
}

async function requireDraft(db: Queryable, id: number): Promise<CampaignRow> {
  const c = await requireLocked(db, id);
  if (c.status !== 'draft') throw new HttpError(409, 'لا يمكن تعديل الحملة بعد بدء الإرسال');
  return c;
}

async function resolveSender(
  db: Queryable,
  salesSessionId: number | null,
  slug: string | null,
): Promise<{ slug: string | null; phone: string | null }> {
  let target = slug;
  if (salesSessionId) {
    const res = await db.query(
      `SELECT wa_session_slug, status FROM wa_sales_agent_sessions WHERE id = $1`,
      [salesSessionId],
    );
    const s = res.rows[0];
    if (!s || s.status === 'archived') throw new HttpError(400, 'جلسة المبيعات غير متاحة');
    if (s.wa_session_slug) target = s.wa_session_slug;
  }
  if (!target) return { slug: null, phone: null };
  const res = await db.query(
    `SELECT slug, phone_number FROM wa_sessions
     WHERE slug = $1 AND is_enabled = TRUE AND teacher_id IS NULL`,
    [target],
  );
  if (!res.rowCount) throw new HttpError(400, 'رقم الإرسال غير متاح');
  return { slug: target, phone: res.rows[0].phone_number ?? null };
}

function validateContent(c: CampaignRow): void {
  const body = c.message_body.trim();
  if (c.message_type !== 'image' && !body) throw new HttpError(400, 'اكتب نص الرسالة');
  if (c.message_type !== 'text' && !campaignImageExists(c.image_path)) {
    throw new HttpError(400, 'ارفع صورة الحملة');
  }
  if (c.message_type === 'text_image' && body.length > L.maxCaptionLength) {
    throw new HttpError(400, `الحد الأقصى للنص المرفق مع صورة ${L.maxCaptionLength} حرف`);
  }
}

async function assertSenderReady(slug: string | null): Promise<string | null> {
  if (!slug) throw new HttpError(400, 'اختر رقم الإرسال');
  if (!isCampaignWorkerEnabled()) {
    throw new HttpError(503, 'خدمة إرسال واتساب غير مفعّلة على الخادم');
  }
  let session;
  try {
    session = await getSession(slug);
  } catch {
    throw new HttpError(503, 'تعذّر الوصول إلى رقم الإرسال على بوابة واتساب');
  }
  if (session?.status !== 'ready') throw new HttpError(409, 'رقم الإرسال غير متصل بواتساب');
  return session.phone_number ?? null;
}

export type ImportFile = { buffer: Buffer; originalname: string };

function decodeFileName(name: string): string {
  // multer decodes multipart file names as latin1
  if (/[^\p{ASCII}\u0080-\u00ff]/u.test(name)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? name : decoded;
}

async function analyze(file: ImportFile | undefined, body: any): Promise<ImportAnalysis> {
  if (!file?.buffer) throw new HttpError(400, 'اختر ملف Excel');
  const has = (v: unknown) => v !== undefined && v !== null && v !== '';
  const suppressed = await loadSuppressedPhones();
  try {
    return analyzeWorkbook(
      file.buffer,
      decodeFileName(file.originalname || ''),
      {
        sheet: has(body.sheet) ? String(body.sheet) : undefined,
        column: has(body.column) ? Number(body.column) : undefined,
        hasHeader: has(body.has_header) ? String(body.has_header) === 'true' : undefined,
        country: resolveDefaultCountry(body.country),
      },
      suppressed,
    );
  } catch (err) {
    if (err instanceof ImportError) throw new HttpError(400, err.message);
    throw err;
  }
}

export class CampaignService {
  static async options() {
    let gatewayReachable = isWhatsAppConfigured();
    if (gatewayReachable) {
      try {
        const merged = await Promise.race([
          WhatsAppSessionService.listMerged(),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000).unref()),
        ]);
        gatewayReachable = !merged.some((m) =>
          String(m.last_error || '').includes('بوابة واتساب غير متاحة'),
        );
      } catch {
        gatewayReachable = false;
      }
    }

    const [service, senders, sales] = await Promise.all([
      pool.query(`SELECT is_enabled FROM wa_services WHERE key = $1`, [AI_SALES_AGENT_KEY]),
      pool.query(
        `SELECT s.slug, s.label, s.phone_number, s.status, s.max_messages_per_minute,
                svc.key AS service_key, svc.name AS service_name, svc.is_enabled AS service_enabled
         FROM wa_sessions s
         LEFT JOIN LATERAL (
           SELECT sv.key, sv.name, sv.is_enabled
           FROM wa_service_sessions ps JOIN wa_services sv ON sv.id = ps.service_id
           WHERE ps.session_slug = s.slug AND ps.is_enabled = TRUE
           ORDER BY CASE WHEN sv.type = 'chatbot' THEN 0 ELSE 1 END, ps.priority DESC,
                    sv.is_enabled DESC, sv.id ASC
           LIMIT 1
         ) svc ON TRUE
         WHERE s.is_enabled = TRUE AND s.teacher_id IS NULL
         ORDER BY (svc.key = $1) DESC NULLS LAST, (s.status = 'ready') DESC, s.slug`,
        [AI_SALES_AGENT_KEY],
      ),
      pool.query(
        `SELECT id, name, product_name, wa_session_slug, status FROM wa_sales_agent_sessions
         WHERE status <> 'archived' ORDER BY updated_at DESC LIMIT 200`,
      ),
    ]);

    return {
      worker_enabled: isCampaignWorkerEnabled(),
      gateway_reachable: gatewayReachable,
      sales_service_enabled: Boolean(service.rows[0]?.is_enabled),
      senders: senders.rows,
      sales_sessions: sales.rows,
      limits: L,
    };
  }

  static async list(query: any) {
    const { limit, offset } = paging(query, 20);
    const where: string[] = [];
    const values: unknown[] = [];
    if (CAMPAIGN_STATUSES.includes(query.status)) {
      values.push(query.status);
      where.push(`c.status = $${values.length}`);
    }
    if (typeof query.search === 'string' && query.search.trim()) {
      values.push(`%${query.search.trim().replace(/[\\%_]/g, '\\$&')}%`);
      where.push(`(c.name ILIKE $${values.length} OR c.message_body ILIKE $${values.length})`);
    }
    const salesId = Number(query.sales_session_id);
    if (Number.isInteger(salesId) && salesId > 0) {
      values.push(salesId);
      where.push(`c.sales_session_id = $${values.length}`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [count, rows, totals] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS n FROM wa_campaigns c ${clause}`, values),
      pool.query(
        `${SELECT_SQL} ${clause} ORDER BY c.created_at DESC, c.id DESC
         LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, limit, offset],
      ),
      pool.query(`SELECT status, COUNT(*)::int AS n FROM wa_campaigns GROUP BY status`),
    ]);
    return {
      total: count.rows[0].n,
      rows: rows.rows.map(present),
      counts: Object.fromEntries(totals.rows.map((r) => [r.status, r.n])),
    };
  }

  static async get(id: number) {
    const res = await pool.query(`${SELECT_SQL} WHERE c.id = $1`, [id]);
    if (!res.rowCount) throw new HttpError(404, 'الحملة غير موجودة');
    return present(res.rows[0]);
  }

  static async create(body: unknown, userId: number | null) {
    const input = parseBody(createSchema, body);
    const id = await inTransaction(async (db) => {
      const sender = await resolveSender(
        db,
        input.sales_session_id ?? null,
        input.wa_session_slug ?? null,
      );
      const res = await db.query<{ id: number }>(
        `INSERT INTO wa_campaigns (idempotency_key, name, sales_session_id, wa_session_slug,
           sender_phone, message_type, message_body, batch_size, message_delay_seconds,
           batch_delay_seconds, max_attempts, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [
          input.idempotency_key ?? null,
          input.name,
          input.sales_session_id ?? null,
          sender.slug,
          sender.phone,
          input.message_type ?? 'text',
          input.message_body ?? '',
          input.batch_size ?? L.batchSize.default,
          input.message_delay_seconds ?? L.messageDelaySeconds.default,
          input.batch_delay_seconds ?? L.batchDelaySeconds.default,
          input.max_attempts ?? L.maxAttempts.default,
          userId,
        ],
      );
      if (!res.rowCount) {
        const existing = await db.query(`SELECT id FROM wa_campaigns WHERE idempotency_key = $1`, [
          input.idempotency_key,
        ]);
        return existing.rows[0].id as number;
      }
      await logCampaignEvent(db, res.rows[0].id, 'created', 'تم إنشاء الحملة', userId);
      return res.rows[0].id;
    });
    return this.get(id);
  }

  static async update(id: number, body: unknown) {
    const input = parseBody(updateSchema, body);
    await inTransaction(async (db) => {
      const c = await requireDraft(db, id);
      const patch: Record<string, unknown> = { ...input };
      if (input.sales_session_id !== undefined || input.wa_session_slug !== undefined) {
        const sender = await resolveSender(
          db,
          input.sales_session_id !== undefined ? input.sales_session_id : c.sales_session_id,
          input.wa_session_slug !== undefined ? input.wa_session_slug : c.wa_session_slug,
        );
        patch.wa_session_slug = sender.slug;
        patch.sender_phone = sender.phone;
      }
      const keys = Object.keys(patch);
      if (!keys.length) return;
      await db.query(
        `UPDATE wa_campaigns SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')},
           updated_at = NOW() WHERE id = $1`,
        [id, ...keys.map((k) => patch[k])],
      );
    });
    return this.get(id);
  }

  static async remove(id: number) {
    const image = await inTransaction(async (db) => {
      const c = await requireDraft(db, id);
      await db.query(`DELETE FROM wa_campaigns WHERE id = $1`, [id]);
      return c.image_path;
    });
    removeCampaignImage(image);
    return { deleted: true };
  }

  static async previewImport(file: ImportFile | undefined, body: any) {
    const analysis = await analyze(file, body);
    return { ...analysis, max_recipients: L.maxRecipients };
  }

  static async importRecipients(id: number, file: ImportFile | undefined, body: any) {
    const analysis = await analyze(file, body);
    const valid = analysis.rows.filter((r) => r.status === 'valid');
    if (!valid.length) throw new HttpError(400, 'لا توجد أرقام صالحة في العمود المحدد');
    if (valid.length > L.maxRecipients) {
      throw new HttpError(400, `الحد الأقصى ${L.maxRecipients} رقم في الحملة الواحدة`);
    }
    const column = analysis.columns.find((c) => c.index === analysis.column);
    await inTransaction(async (db) => {
      await requireDraft(db, id);
      await db.query(`DELETE FROM wa_campaign_recipients WHERE campaign_id = $1`, [id]);
      const res = await db.query(
        `INSERT INTO wa_campaign_recipients (campaign_id, position, phone, raw_phone, source_row)
         SELECT $1, t.pos::int, t.phone, t.raw, t.src
         FROM unnest($2::text[], $3::text[], $4::int[]) WITH ORDINALITY AS t(phone, raw, src, pos)
         ON CONFLICT (campaign_id, phone) DO NOTHING`,
        [
          id,
          valid.map((r) => r.phone),
          valid.map((r) => r.raw.replace(/\0/g, '')),
          valid.map((r) => r.row),
        ],
      );
      await db.query(
        `UPDATE wa_campaigns SET total_recipients = $2, source_file_name = $3,
           import_summary = $4::jsonb, updated_at = NOW() WHERE id = $1`,
        [
          id,
          res.rowCount,
          analysis.file_name.slice(0, 255),
          JSON.stringify({
            ...analysis.summary,
            sheet: analysis.sheet,
            column: column?.label ?? '',
            country: analysis.country,
          }),
        ],
      );
    });
    return this.get(id);
  }

  static async setImage(id: number, file: ImportFile | undefined) {
    if (!file?.buffer) throw new HttpError(400, 'اختر صورة');
    const stored = await saveCampaignImage(file.buffer);
    try {
      const previous = await inTransaction(async (db) => {
        const c = await requireDraft(db, id);
        await db.query(
          `UPDATE wa_campaigns SET image_path = $2, updated_at = NOW() WHERE id = $1`,
          [id, stored],
        );
        return c.image_path;
      });
      removeCampaignImage(previous);
    } catch (err) {
      removeCampaignImage(stored);
      throw err;
    }
    return this.get(id);
  }

  static async clearImage(id: number) {
    const previous = await inTransaction(async (db) => {
      const c = await requireDraft(db, id);
      await db.query(
        `UPDATE wa_campaigns SET image_path = NULL, updated_at = NOW() WHERE id = $1`,
        [id],
      );
      return c.image_path;
    });
    removeCampaignImage(previous);
    return this.get(id);
  }

  private static async peek(id: number): Promise<CampaignRow> {
    const res = await pool.query<CampaignRow>(`SELECT * FROM wa_campaigns WHERE id = $1`, [id]);
    if (!res.rowCount) throw new HttpError(404, 'الحملة غير موجودة');
    return res.rows[0];
  }

  static async start(id: number, body: any, userId: number | null) {
    const current = await this.peek(id);
    if (current.status === 'running') return this.get(id);
    if (current.status !== 'draft') throw new HttpError(409, 'تم بدء هذه الحملة من قبل');
    if (body?.consent_confirmed !== true) {
      throw new HttpError(400, 'يجب تأكيد موافقة العملاء على استقبال الرسائل');
    }
    validateContent(current);
    const phone = await assertSenderReady(current.wa_session_slug);

    const unusedImage = await inTransaction(async (db) => {
      const c = await requireLocked(db, id);
      if (c.status === 'running') return null;
      if (c.status !== 'draft') throw new HttpError(409, 'تم بدء هذه الحملة من قبل');
      if (c.wa_session_slug !== current.wa_session_slug) {
        throw new HttpError(409, 'تم تعديل الحملة، راجعها مرة أخرى');
      }
      validateContent(c);
      const res = await db.query(
        `UPDATE wa_campaign_recipients SET batch_number = ((position - 1) / $2::int) + 1
         WHERE campaign_id = $1 AND status = 'pending'`,
        [id, c.batch_size],
      );
      if (!res.rowCount) throw new HttpError(400, 'أضف أرقام العملاء أولاً');
      await db.query(
        `UPDATE wa_campaigns SET status = 'running', started_at = NOW(), started_by = $2,
           consent_confirmed_at = NOW(), next_run_at = NOW(), total_recipients = $3,
           sender_phone = COALESCE($4, sender_phone), message_body = $5, image_path = $6,
           updated_at = NOW()
         WHERE id = $1`,
        [
          id,
          userId,
          res.rowCount,
          phone,
          c.message_type === 'image' ? '' : c.message_body.trim(),
          c.message_type === 'text' ? null : c.image_path,
        ],
      );
      await logCampaignEvent(db, id, 'started', `بدأ الإرسال إلى ${res.rowCount} عميل`, userId);
      return c.message_type === 'text' ? c.image_path : null;
    });
    removeCampaignImage(unusedImage);
    return this.get(id);
  }

  static async pause(id: number, userId: number | null) {
    await inTransaction(async (db) => {
      const c = await requireLocked(db, id);
      if (c.status === 'paused') return;
      if (c.status !== 'running') throw new HttpError(409, 'الحملة ليست قيد الإرسال');
      await db.query(
        `UPDATE wa_campaigns SET status = 'paused', auto_paused = FALSE,
           pause_reason = 'إيقاف يدوي', paused_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [id],
      );
      await logCampaignEvent(db, id, 'paused', 'تم إيقاف الحملة مؤقتاً', userId);
    });
    return this.get(id);
  }

  static async resume(id: number, userId: number | null) {
    const current = await this.peek(id);
    if (current.status === 'running') return this.get(id);
    if (current.status !== 'paused') throw new HttpError(409, 'الحملة ليست متوقفة مؤقتاً');
    await assertSenderReady(current.wa_session_slug);
    await inTransaction(async (db) => {
      const c = await requireLocked(db, id);
      if (c.status === 'running') return;
      if (c.status !== 'paused') throw new HttpError(409, 'الحملة ليست متوقفة مؤقتاً');
      await db.query(
        `UPDATE wa_campaigns SET status = 'running', auto_paused = FALSE, pause_reason = NULL,
           paused_at = NULL, consecutive_failures = 0,
           next_run_at = GREATEST(COALESCE(next_run_at, NOW()), NOW()), updated_at = NOW()
         WHERE id = $1`,
        [id],
      );
      await logCampaignEvent(db, id, 'resumed', 'تم استكمال الحملة', userId);
    });
    return this.get(id);
  }

  static async cancel(id: number, userId: number | null) {
    await inTransaction(async (db) => {
      const c = await requireLocked(db, id);
      if (c.status === 'cancelled') return;
      if (c.status !== 'running' && c.status !== 'paused') {
        throw new HttpError(409, 'لا يمكن إلغاء الحملة في حالتها الحالية');
      }
      const res = await db.query(
        `UPDATE wa_campaign_recipients SET status = 'cancelled', next_attempt_at = NULL,
           updated_at = NOW() WHERE campaign_id = $1 AND status = 'pending'`,
        [id],
      );
      await db.query(
        `UPDATE wa_campaigns SET status = 'cancelled', cancelled_at = NOW(), next_run_at = NULL,
           auto_paused = FALSE, pause_reason = NULL, updated_at = NOW() WHERE id = $1`,
        [id],
      );
      await logCampaignEvent(
        db,
        id,
        'cancelled',
        `تم إلغاء الحملة (${res.rowCount} رسالة لم تُرسل)`,
        userId,
      );
    });
    return this.get(id);
  }

  static async recipients(id: number, query: any) {
    await this.peek(id);
    const { limit, offset } = paging(query, 50, 200);
    const values: unknown[] = [id];
    let where = 'campaign_id = $1';
    if (RECIPIENT_STATUSES.includes(query.status)) {
      values.push(query.status);
      where += ` AND status = $${values.length}`;
    } else if (query.status === 'delivered') {
      where += ' AND delivered_at IS NOT NULL';
    } else if (query.status === 'replied') {
      where += ' AND replied_at IS NOT NULL';
    }
    const digits = String(query.search || '')
      .replace(/\D/g, '')
      .replace(/^0+/, '');
    if (digits) {
      values.push(`%${digits}%`);
      where += ` AND phone LIKE $${values.length}`;
    }
    const [count, rows] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS n FROM wa_campaign_recipients WHERE ${where}`, values),
      pool.query(
        `SELECT id, position, batch_number, phone, raw_phone, source_row, status, attempts,
                next_attempt_at, error_code, error_message, sent_at, delivered_at, read_at,
                replied_at, updated_at
         FROM wa_campaign_recipients WHERE ${where}
         ORDER BY position LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, limit, offset],
      ),
    ]);
    return { total: count.rows[0].n, rows: rows.rows };
  }

  static async events(id: number) {
    await this.peek(id);
    const res = await pool.query(
      `SELECT e.id, e.event_type, e.message, e.created_at, u.name AS actor_name
       FROM wa_campaign_events e LEFT JOIN users u ON u.id = e.actor_id
       WHERE e.campaign_id = $1 ORDER BY e.id DESC LIMIT 100`,
      [id],
    );
    return res.rows;
  }

  static async exportReport(id: number): Promise<Buffer> {
    const c = await this.get(id);
    const res = await pool.query(
      `SELECT * FROM wa_campaign_recipients WHERE campaign_id = $1 ORDER BY position`,
      [id],
    );
    const fmt = (d: Date | null) =>
      d ? new Date(d).toLocaleString('sv-SE', { timeZone: 'Africa/Cairo' }) : '';
    const s = c.stats;
    return buildWorkbook([
      {
        name: 'الملخص',
        widths: [28, 60],
        rows: [
          ['البند', 'القيمة'],
          ['اسم الحملة', c.name],
          ['الحالة', CAMPAIGN_STATUS_AR[c.status as keyof typeof CAMPAIGN_STATUS_AR]],
          ['رقم الإرسال', c.sender_phone || c.wa_session_slug || ''],
          ['نص الرسالة', c.message_body],
          ['تاريخ الإنشاء', fmt(c.created_at)],
          ['بدء الإرسال', fmt(c.started_at)],
          ['الانتهاء', fmt(c.completed_at || c.cancelled_at)],
          ['إجمالي العملاء', s.total],
          ['تم الإرسال', s.sent],
          ['فشل', s.failed],
          ['غير مؤكدة', s.unknown],
          ['في الانتظار', s.pending],
          ['ملغاة', s.cancelled],
          ['مستبعدة', s.skipped],
          ['تم التسليم', s.delivery_available ? s.delivered : 'غير متاح'],
          ['ردّوا على الرسالة', s.replied],
          ['نسبة التقدم', `${s.progress}%`],
        ],
      },
      {
        name: 'التفاصيل',
        widths: [8, 10, 18, 20, 12, 16, 10, 50, 20, 20, 20],
        rows: [
          [
            '#',
            'الدفعة',
            'رقم الهاتف',
            'الرقم في الملف',
            'صف الملف',
            'الحالة',
            'المحاولات',
            'سبب الفشل',
            'وقت الإرسال',
            'وقت التسليم',
            'وقت الرد',
          ],
          ...res.rows.map((r) => [
            r.position,
            r.batch_number,
            `+${r.phone}`,
            r.raw_phone,
            r.source_row,
            RECIPIENT_STATUS_AR[r.status as RecipientStatus],
            r.attempts,
            r.error_message,
            fmt(r.sent_at),
            fmt(r.delivered_at),
            fmt(r.replied_at),
          ]),
        ],
      },
    ]);
  }

  static template(): Buffer {
    return buildWorkbook([
      {
        name: 'العملاء',
        widths: [24, 22],
        rows: [
          ['الاسم', 'رقم الهاتف'],
          ['مثال', '01012345678'],
        ],
      },
    ]);
  }

  static async listOptOuts(query: any) {
    const { limit, offset } = paging(query, 50);
    const digits = String(query.search || '')
      .replace(/\D/g, '')
      .replace(/^0+/, '');
    const values = [`%${digits}%`];
    const [count, rows] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS n FROM wa_campaign_opt_outs WHERE phone LIKE $1`, values),
      pool.query(
        `SELECT o.*, c.name AS campaign_name FROM wa_campaign_opt_outs o
         LEFT JOIN wa_campaigns c ON c.id = o.campaign_id
         WHERE o.phone LIKE $1 ORDER BY o.created_at DESC LIMIT $2 OFFSET $3`,
        [...values, limit, offset],
      ),
    ]);
    return { total: count.rows[0].n, rows: rows.rows };
  }

  static async addOptOut(body: any) {
    const check = checkCampaignPhone(body?.phone);
    if (!check.ok) throw new HttpError(400, check.reason);
    await pool.query(
      `INSERT INTO wa_campaign_opt_outs (phone, reason, source) VALUES ($1, $2, 'manual')
       ON CONFLICT (phone) DO NOTHING`,
      [
        check.phone,
        String(body?.reason || '')
          .trim()
          .slice(0, 200) || null,
      ],
    );
    return { phone: check.phone };
  }

  static async removeOptOut(phone: string) {
    await pool.query(`DELETE FROM wa_campaign_opt_outs WHERE phone = $1`, [phone]);
    return { deleted: true };
  }
}
