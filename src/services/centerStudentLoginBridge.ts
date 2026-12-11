import bcrypt from 'bcrypt';
import pool from '../db/pool';
import { logger } from '../utils';
import { normalizeStudentCodeInput } from './teacherManagedStudents';

/**
 * يربط طلاب نظام السنتر (tc_students) بحسابات المنصة (users)
 * عشان كود السنتر القصير (مثل 10) يقدر يسجّل دخول على /code-login.
 */
export class CenterStudentLoginBridge {
  static async ensureSchema() {
    await pool.query(`
      ALTER TABLE tc_students
        ADD COLUMN IF NOT EXISTS platform_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
    `);
    await pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tc_students_platform_user
        ON tc_students (platform_user_id)
        WHERE platform_user_id IS NOT NULL
    `);
  }

  /**
   * يبحث عن طالب سنتر بالكود/رقم المجموعة داخل منصة المدرس،
   * ثم يعيد (أو ينشئ) حساب users للدخول.
   */
  static async resolvePlatformUserByCenterCode(params: {
    tenantId: number;
    studentCode: string;
  }): Promise<Record<string, unknown> | null> {
    await this.ensureSchema();
    const code = normalizeStudentCodeInput(params.studentCode);
    if (!code) return null;

    const tenantRes = await pool.query<{ owner_user_id: number | null }>(
      `SELECT owner_user_id FROM tenants WHERE id = $1 AND is_active = TRUE LIMIT 1`,
      [params.tenantId],
    );
    const teacherId = Number(tenantRes.rows[0]?.owner_user_id || 0);
    if (!teacherId) return null;

    // 1) كود الطالب المباشر أو رقم العضوية داخل المجموعة
    const tcRes = await pool.query<{
      id: number;
      full_name: string;
      phone: string | null;
      parent_phone: string | null;
      student_code: string;
      platform_user_id: number | null;
      is_active: boolean;
      grade_id: number | null;
    }>(
      `SELECT
         st.id,
         st.full_name,
         st.phone,
         st.parent_phone,
         st.student_code,
         st.platform_user_id,
         st.is_active,
         g.grade_id
       FROM tc_students st
       LEFT JOIN LATERAL (
         SELECT sg.group_id, sg.member_no
         FROM tc_student_groups sg
         WHERE sg.student_id = st.id
           AND sg.deleted_at IS NULL
           AND COALESCE(sg.status, 'active') <> 'left'
         ORDER BY sg.id DESC
         LIMIT 1
       ) sg ON TRUE
       LEFT JOIN tc_groups g ON g.id = sg.group_id AND g.deleted_at IS NULL
       WHERE st.teacher_id = $1
         AND st.deleted_at IS NULL
         AND (
           regexp_replace(COALESCE(st.student_code, ''), '[^0-9]', '', 'g') = $2
           OR st.student_code = $2
           OR sg.member_no::text = $2
         )
       ORDER BY
         CASE
           WHEN st.student_code = $2 THEN 0
           WHEN regexp_replace(COALESCE(st.student_code, ''), '[^0-9]', '', 'g') = $2 THEN 1
           ELSE 2
         END,
         st.id ASC
       LIMIT 1`,
      [teacherId, code],
    );

    if (!tcRes.rowCount) return null;
    const tc = tcRes.rows[0];
    if (!tc.is_active) return null;

    if (tc.platform_user_id) {
      const linked = await pool.query(
        `SELECT * FROM users
         WHERE id = $1 AND tenant_id = $2 AND role = 'student' AND deleted_at IS NULL
         LIMIT 1`,
        [tc.platform_user_id, params.tenantId],
      );
      if (linked.rowCount) return linked.rows[0];
    }

    // 2) لو فيه حساب بنفس الهاتف على المنصة — اربطه
    if (tc.phone) {
      const byPhone = await pool.query(
        `SELECT * FROM users
         WHERE tenant_id = $1 AND role = 'student' AND deleted_at IS NULL
           AND phone = $2
         LIMIT 1`,
        [params.tenantId, String(tc.phone).trim()],
      );
      if (byPhone.rowCount) {
        const user = byPhone.rows[0];
        await pool.query(
          `UPDATE tc_students SET platform_user_id = $1, updated_at = NOW() WHERE id = $2`,
          [user.id, tc.id],
        );
        // خزّن كود دخول ثابت فريد عالمياً للإشارة (بدون الاعتماد عليه في البحث)
        if (!user.student_code) {
          const uniqueCode = await this.allocateUniqueLoginCode(teacherId, tc.id, code);
          await pool.query(
            `UPDATE users
             SET student_code = COALESCE(student_code, $1),
                 managed_by_teacher_id = COALESCE(managed_by_teacher_id, $2)
             WHERE id = $3`,
            [uniqueCode, teacherId, user.id],
          );
        }
        return (await pool.query(`SELECT * FROM users WHERE id = $1`, [user.id])).rows[0];
      }
    }

    // 3) إنشاء حساب منصة جديد مربوط بطالب السنتر
    const uniqueCode = await this.allocateUniqueLoginCode(teacherId, tc.id, code);
    const hashed = await bcrypt.hash(Math.random().toString(36).slice(-14), 10);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO users (
           name, phone, parent_phone, password, role, tenant_id,
           student_code, must_change_password, managed_by_teacher_id, account_status
         ) VALUES ($1, $2, $3, $4, 'student', $5, $6, FALSE, $7, 'active')
         RETURNING *`,
        [
          tc.full_name,
          tc.phone ? String(tc.phone).trim() : null,
          tc.parent_phone ? String(tc.parent_phone).trim() : null,
          hashed,
          params.tenantId,
          uniqueCode,
          teacherId,
        ],
      );
      const user = inserted.rows[0];
      if (tc.grade_id) {
        await client.query(
          `INSERT INTO user_grades (user_id, grade_id) VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [user.id, tc.grade_id],
        );
      }
      await client.query(
        `UPDATE tc_students SET platform_user_id = $1, updated_at = NOW() WHERE id = $2`,
        [user.id, tc.id],
      );
      await client.query('COMMIT');
      logger.info(
        { tcStudentId: tc.id, userId: user.id, tenantId: params.tenantId },
        'Provisioned platform user from center student code login',
      );
      return user;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** كود فريد في users.student_code (القيد العالمي) مع الإبقاء على إمكانية الدخول بالكود القصير عبر tc_students */
  private static async allocateUniqueLoginCode(
    teacherId: number,
    tcStudentId: number,
    visibleCode: string,
  ): Promise<string> {
    const candidates = [
      `C${teacherId}-${visibleCode}`,
      `C${tcStudentId}`,
      `C${teacherId}${String(tcStudentId).padStart(4, '0')}`,
    ];
    for (const candidate of candidates) {
      const exists = await pool.query(`SELECT 1 FROM users WHERE student_code = $1 LIMIT 1`, [
        candidate,
      ]);
      if (!exists.rowCount) return candidate;
    }
    return `C${teacherId}-${tcStudentId}-${Date.now().toString().slice(-4)}`;
  }
}
