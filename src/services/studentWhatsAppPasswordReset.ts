import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import pool from '../db/pool';
import { HttpError, logger } from '../utils';
import { phoneMatchVariants } from '../modules/whatsapp/automations/phoneMatch';
import {
  isWhatsAppConfigured,
  normalizePhone,
  sendMessage,
} from '../modules/whatsapp/gateway/whatsappGatewayClient';
import { SessionPoolService } from '../modules/whatsapp/routing/sessionPool.service';
import { TECHNICAL_SUPPORT_BOT_KEY } from '../modules/whatsapp/automations/technicalSupport/handler';

const GENERIC_SUCCESS =
  'إذا كان الرقم مرتبطًا بحساب، سيتم إرسال كلمة مرور جديدة عبر واتساب.';

const PHONE_COOLDOWN_MS = 15 * 60 * 1000;
const PHONE_MAX_ATTEMPTS = 3;

type PhoneAttempt = { count: number; resetAt: number };
const phoneAttempts = new Map<string, PhoneAttempt>();

function assertPhoneRateLimit(tenantId: number, phoneKey: string): void {
  const key = `${tenantId}:${phoneKey}`;
  const now = Date.now();
  const entry = phoneAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    phoneAttempts.set(key, { count: 1, resetAt: now + PHONE_COOLDOWN_MS });
    return;
  }
  if (entry.count >= PHONE_MAX_ATTEMPTS) {
    throw new HttpError(429, 'محاولات كثيرة. حاول مرة أخرى لاحقاً.');
  }
  entry.count += 1;
}

function generateSixDigitPassword(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function buildResetMessage(studentName: string, platformName: string, password: string): string {
  return [
    `مرحباً ${studentName}،`,
    `تم إنشاء كلمة مرور جديدة لحسابك على منصة ${platformName}.`,
    `كلمة المرور الجديدة: ${password}`,
    'يرجى تسجيل الدخول وتغيير كلمة المرور الخاصة بك بعد الدخول.',
  ].join('\n');
}

async function resolveTeacherContext(tenantId: number): Promise<{
  teacherId: number;
  platformName: string;
} | null> {
  const res = await pool.query<{
    owner_user_id: number | null;
    display_name: string | null;
    owner_name: string | null;
  }>(
    `SELECT t.owner_user_id, t.display_name, u.name AS owner_name
     FROM tenants t
     LEFT JOIN users u ON u.id = t.owner_user_id
     WHERE t.id = $1 AND t.is_active = TRUE
     LIMIT 1`,
    [tenantId],
  );
  if (!res.rowCount) return null;
  const row = res.rows[0];
  const teacherId = Number(row.owner_user_id || 0);
  if (!teacherId) return null;
  const platformName =
    (row.display_name && String(row.display_name).trim()) ||
    (row.owner_name && String(row.owner_name).trim()) ||
    'المنصة';
  return { teacherId, platformName };
}

async function findStudentByPhone(tenantId: number, phone: string) {
  const variants = phoneMatchVariants(phone);
  if (!variants.length) return null;

  const res = await pool.query<{
    id: number;
    name: string | null;
    phone: string | null;
    role: string;
  }>(
    `SELECT id, name, phone, role::text AS role
     FROM users
     WHERE tenant_id = $1
       AND role::text = 'student'
       AND phone = ANY($2::text[])
     LIMIT 1`,
    [tenantId, variants],
  );
  return res.rowCount ? res.rows[0] : null;
}

export class StudentWhatsAppPasswordReset {
  static readonly GENERIC_SUCCESS = GENERIC_SUCCESS;

  /**
   * Reset student password via technical_support WhatsApp for the current tenant only.
   * Always returns the same generic success when the phone is unknown (no enumeration).
   * Updates the hashed password only after WhatsApp send succeeds.
   */
  static async requestReset(params: {
    tenantId: number;
    phone: string;
  }): Promise<{ success: true; message: string }> {
    const normalized = normalizePhone(params.phone);
    if (!normalized || normalized.length < 8) {
      throw new HttpError(400, 'رقم الهاتف غير صالح');
    }

    assertPhoneRateLimit(params.tenantId, normalized);

    const student = await findStudentByPhone(params.tenantId, params.phone);
    if (!student) {
      return { success: true, message: GENERIC_SUCCESS };
    }

    const teacherCtx = await resolveTeacherContext(params.tenantId);
    if (!teacherCtx) {
      logger.warn(
        { tenantId: params.tenantId, userId: student.id },
        'forgot-password-whatsapp: tenant has no owner teacher',
      );
      return { success: true, message: GENERIC_SUCCESS };
    }

    if (!isWhatsAppConfigured()) {
      throw new HttpError(503, 'تعذر إكمال الطلب حالياً. حاول مرة أخرى لاحقاً.');
    }

    const contactPhone = student.phone || params.phone;
    let sessionSlug: string;
    let serviceId: number;
    let sessionOwner: 'teacher' | 'platform' = 'platform';
    try {
      // Prefer teacher-owned technical_support numbers when assigned;
      // otherwise use the platform support pool (how technical_support_bot is wired today).
      try {
        const teacherPick = await SessionPoolService.pickSessionForTeacher(
          TECHNICAL_SUPPORT_BOT_KEY,
          teacherCtx.teacherId,
          contactPhone,
        );
        sessionSlug = teacherPick.sessionSlug;
        serviceId = teacherPick.serviceId;
        sessionOwner = 'teacher';
      } catch (teacherPickErr) {
        const platformPick = await SessionPoolService.pickSession(
          TECHNICAL_SUPPORT_BOT_KEY,
          contactPhone,
        );
        sessionSlug = platformPick.sessionSlug;
        serviceId = platformPick.serviceId;
        sessionOwner = 'platform';
        logger.info(
          {
            tenantId: params.tenantId,
            teacherId: teacherCtx.teacherId,
            userId: student.id,
            teacherPickErr:
              teacherPickErr instanceof Error
                ? teacherPickErr.message
                : String(teacherPickErr),
            sessionSlug,
          },
          'forgot-password-whatsapp: using platform technical_support session',
        );
      }
    } catch (err) {
      logger.warn(
        {
          tenantId: params.tenantId,
          teacherId: teacherCtx.teacherId,
          userId: student.id,
          err: err instanceof Error ? err.message : String(err),
        },
        'forgot-password-whatsapp: no technical_support session',
      );
      throw new HttpError(503, 'تعذر إكمال الطلب حالياً. حاول مرة أخرى لاحقاً.');
    }

    const plainPassword = generateSixDigitPassword();
    const studentName = (student.name && String(student.name).trim()) || 'طالبنا';
    const body = buildResetMessage(studentName, teacherCtx.platformName, plainPassword);

    try {
      await sendMessage({
        sessionId: sessionSlug,
        to: contactPhone,
        body,
        metadata: {
          trigger: 'student_forgot_password',
          service_id: serviceId,
          service_key: TECHNICAL_SUPPORT_BOT_KEY,
          teacher_id: teacherCtx.teacherId,
          tenant_id: params.tenantId,
          user_id: student.id,
          session_owner: sessionOwner,
          // never include password in metadata/logs
        },
      });
    } catch (err) {
      logger.error(
        {
          tenantId: params.tenantId,
          teacherId: teacherCtx.teacherId,
          userId: student.id,
          sessionSlug,
          err: err instanceof Error ? err.message : String(err),
        },
        'forgot-password-whatsapp: WhatsApp send failed; password not updated',
      );
      throw new HttpError(503, 'تعذر إكمال الطلب حالياً. حاول مرة أخرى لاحقاً.');
    }

    const hashed = await bcrypt.hash(plainPassword, 10);
    await pool.query(
      `UPDATE users
       SET password = $1,
           must_change_password = TRUE
       WHERE id = $2
         AND tenant_id = $3
         AND role::text = 'student'`,
      [hashed, student.id, params.tenantId],
    );

    logger.info(
      {
        tenantId: params.tenantId,
        teacherId: teacherCtx.teacherId,
        userId: student.id,
        sessionSlug,
        serviceId,
        sessionOwner,
      },
      'forgot-password-whatsapp: password reset sent via technical_support',
    );

    return { success: true, message: GENERIC_SUCCESS };
  }
}
