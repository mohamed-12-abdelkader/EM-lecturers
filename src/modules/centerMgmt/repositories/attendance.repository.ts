import type { PoolClient } from 'pg';
import pool from '../../../db/pool';
import type {
  AttendanceMethod,
  AttendanceStatus,
  TcAttendanceListItem,
  TcAttendanceRow,
} from '../types';

const ARABIC_DAYS = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

export function arabicDayName(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00`);
  return ARABIC_DAYS[d.getDay()] ?? '';
}

/**
 * مصدر واحد لكل أرقام الحضور (اللوحة، إحصائيات الفترة، الترتيب) عشان ما تختلفش عن بعض.
 * $1 = teacher_id، $2 = from، $3 = to.
 *
 * `perStudentDay`: في نظام الحضور المرن الطالب بيحضر في أي مجموعة، فلو حضر في مجموعة
 * واتسجل غايب في مجموعته الأصلية نفس اليوم يتحسب مرة واحدة بأفضل حالة (حاضر).
 */
function attendanceSource(opts: { groupParam?: string; perStudentDay: boolean }): string {
  const base = `
    FROM tc_attendance a
    JOIN tc_students s ON s.id = a.student_id AND s.deleted_at IS NULL
    JOIN tc_groups g ON g.id = a.group_id AND g.deleted_at IS NULL
    WHERE a.teacher_id = $1
      AND a.attendance_date BETWEEN $2 AND $3
      ${opts.groupParam ? `AND a.group_id = ${opts.groupParam}` : ''}`;

  if (!opts.perStudentDay) return `SELECT a.student_id, a.status ${base}`;

  return `
    SELECT a.student_id,
           (ARRAY['present','late','excused','absent'])[MIN(
             CASE a.status WHEN 'present' THEN 1 WHEN 'late' THEN 2 WHEN 'excused' THEN 3 ELSE 4 END
           )] AS status
    ${base}
    GROUP BY a.student_id, a.attendance_date`;
}

export type BulkAttendanceRecord = {
  studentId: number;
  status: AttendanceStatus;
  /** undefined = سيب الملاحظة القديمة زي ما هي */
  notes?: string | null;
  /** سجّل فقط لو الطالب ملوش أي تسجيل في اليوم ده */
  onlyIfMissing?: boolean;
};

export class AttendanceRepository {
  static async upsert(input: {
    teacherId: number;
    groupId: number;
    studentId: number;
    attendanceDate: string;
    status: AttendanceStatus;
    method?: AttendanceMethod;
    notes?: string | null;
    recordedBy?: number | null;
  }): Promise<TcAttendanceRow> {
    const dayName = arabicDayName(input.attendanceDate);
    const checkedInAt = ['present', 'late'].includes(input.status) ? new Date() : null;

    const result = await pool.query<TcAttendanceRow>(
      `INSERT INTO tc_attendance (
         teacher_id, group_id, student_id, attendance_date, day_name,
         status, checked_in_at, method, notes, recorded_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (student_id, group_id, attendance_date)
       DO UPDATE SET
         status = EXCLUDED.status,
         checked_in_at = CASE
           WHEN EXCLUDED.checked_in_at IS NULL THEN NULL
           ELSE COALESCE(tc_attendance.checked_in_at, EXCLUDED.checked_in_at)
         END,
         method = CASE
           WHEN tc_attendance.status = EXCLUDED.status THEN tc_attendance.method
           ELSE EXCLUDED.method
         END,
         notes = CASE WHEN $11 THEN EXCLUDED.notes ELSE tc_attendance.notes END,
         recorded_by = EXCLUDED.recorded_by,
         day_name = EXCLUDED.day_name,
         updated_at = NOW()
       RETURNING *`,
      [
        input.teacherId,
        input.groupId,
        input.studentId,
        input.attendanceDate,
        dayName,
        input.status,
        checkedInAt,
        input.method ?? 'manual',
        input.notes ?? null,
        input.recordedBy ?? null,
        input.notes !== undefined,
      ],
    );
    return result.rows[0];
  }

  /**
   * تسجيل من الـ QR: لو الطالب حاضر/متأخر بالفعل ما بنغيّرش أي حاجة (وقت الدخول الأول يفضل)،
   * وبنرجّع `alreadyRecorded` عشان الواجهة تقول "مسجّل بالفعل" بدل ما تعيد التسجيل.
   */
  static async recordScan(input: {
    teacherId: number;
    groupId: number;
    studentId: number;
    attendanceDate: string;
    status: AttendanceStatus;
    notes?: string | null;
    recordedBy?: number | null;
  }): Promise<{
    record: TcAttendanceRow;
    alreadyRecorded: boolean;
    previousStatus: AttendanceStatus | null;
  }> {
    const result = await pool.query<TcAttendanceRow & { previous_status: AttendanceStatus | null }>(
      `WITH prev AS (
         SELECT status FROM tc_attendance
         WHERE student_id = $3 AND group_id = $2 AND attendance_date = $4
       )
       INSERT INTO tc_attendance (
         teacher_id, group_id, student_id, attendance_date, day_name,
         status, checked_in_at, method, notes, recorded_by
       ) VALUES ($1,$2,$3,$4,$5,$6,NOW(),'qr',$7,$8)
       ON CONFLICT (student_id, group_id, attendance_date)
       DO UPDATE SET
         status = EXCLUDED.status,
         checked_in_at = EXCLUDED.checked_in_at,
         method = EXCLUDED.method,
         notes = COALESCE(EXCLUDED.notes, tc_attendance.notes),
         recorded_by = EXCLUDED.recorded_by,
         day_name = EXCLUDED.day_name,
         updated_at = NOW()
       WHERE tc_attendance.status NOT IN ('present', 'late')
       RETURNING *, (SELECT status FROM prev) AS previous_status`,
      [
        input.teacherId,
        input.groupId,
        input.studentId,
        input.attendanceDate,
        arabicDayName(input.attendanceDate),
        input.status,
        input.notes ?? null,
        input.recordedBy ?? null,
      ],
    );

    if (result.rows[0]) {
      const { previous_status, ...record } = result.rows[0];
      return { record, alreadyRecorded: false, previousStatus: previous_status };
    }

    const existing = await pool.query<TcAttendanceRow>(
      `SELECT * FROM tc_attendance
       WHERE student_id = $1 AND group_id = $2 AND attendance_date = $3`,
      [input.studentId, input.groupId, input.attendanceDate],
    );
    const record = existing.rows[0];
    return { record, alreadyRecorded: true, previousStatus: record.status };
  }

  /** حفظ جماعي في استعلامين بدل استعلام لكل طالب. */
  static async bulkUpsert(input: {
    teacherId: number;
    groupId: number;
    attendanceDate: string;
    recordedBy?: number | null;
    records: BulkAttendanceRecord[];
  }): Promise<TcAttendanceRow[]> {
    // تكرار نفس الطالب في الطلب: آخر قيمة هي المعتمدة (ON CONFLICT ما يقبلش نفس الصف مرتين)
    const unique = [...new Map(input.records.map((r) => [r.studentId, r])).values()];
    const missingOnly = unique.filter((r) => r.onlyIfMissing);
    const explicit = unique.filter((r) => !r.onlyIfMissing);

    const run = async (client: PoolClient, records: BulkAttendanceRecord[], conflict: string) => {
      if (!records.length) return [];
      const result = await client.query<TcAttendanceRow>(
        `INSERT INTO tc_attendance (
           teacher_id, group_id, student_id, attendance_date, day_name,
           status, checked_in_at, method, notes, recorded_by
         )
         SELECT $1::int, $2::int, r.student_id, $3::date, $4::text, r.status,
                CASE WHEN r.status IN ('present', 'late') THEN NOW() END,
                'manual', r.notes, $5::int
         FROM unnest($6::int[], $7::text[], $8::text[]) AS r(student_id, status, notes)
         ORDER BY r.student_id
         ON CONFLICT (student_id, group_id, attendance_date) ${conflict}
         RETURNING *`,
        [
          input.teacherId,
          input.groupId,
          input.attendanceDate,
          arabicDayName(input.attendanceDate),
          input.recordedBy ?? null,
          records.map((r) => r.studentId),
          records.map((r) => r.status),
          records.map((r) => r.notes ?? null),
        ],
      );
      return result.rows;
    };

    const updateSql = (withNotes: boolean) => `DO UPDATE SET
      status = EXCLUDED.status,
      checked_in_at = CASE
        WHEN EXCLUDED.checked_in_at IS NULL THEN NULL
        ELSE COALESCE(tc_attendance.checked_in_at, EXCLUDED.checked_in_at)
      END,
      method = CASE
        WHEN tc_attendance.status = EXCLUDED.status THEN tc_attendance.method
        ELSE EXCLUDED.method
      END,
      ${withNotes ? 'notes = EXCLUDED.notes,' : ''}
      recorded_by = EXCLUDED.recorded_by,
      day_name = EXCLUDED.day_name,
      updated_at = NOW()`;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const saved = [
        ...(await run(client, explicit.filter((r) => r.notes === undefined), updateSql(false))),
        ...(await run(client, explicit.filter((r) => r.notes !== undefined), updateSql(true))),
        ...(await run(client, missingOnly, 'DO NOTHING')),
      ];
      await client.query('COMMIT');
      return saved;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  static async listByDate(
    teacherId: number,
    groupId: number,
    attendanceDate: string,
  ): Promise<TcAttendanceListItem[]> {
    const result = await pool.query<TcAttendanceListItem>(
      `SELECT a.*, st.full_name AS student_name, st.student_code, g.name AS group_name
       FROM tc_attendance a
       JOIN tc_students st ON st.id = a.student_id
       JOIN tc_groups g ON g.id = a.group_id
       WHERE a.teacher_id = $1 AND a.group_id = $2 AND a.attendance_date = $3
       ORDER BY st.full_name ASC`,
      [teacherId, groupId, attendanceDate],
    );
    return result.rows;
  }

  static async listByStudent(
    teacherId: number,
    studentId: number,
    opts: { groupId?: number; from?: string; to?: string } = {},
  ): Promise<TcAttendanceListItem[]> {
    const params: unknown[] = [teacherId, studentId];
    const where = ['a.teacher_id = $1', 'a.student_id = $2'];

    if (opts.groupId) {
      params.push(opts.groupId);
      where.push(`a.group_id = $${params.length}`);
    }
    if (opts.from) {
      params.push(opts.from);
      where.push(`a.attendance_date >= $${params.length}`);
    }
    if (opts.to) {
      params.push(opts.to);
      where.push(`a.attendance_date <= $${params.length}`);
    }

    const result = await pool.query<TcAttendanceListItem>(
      `SELECT a.*, st.full_name AS student_name, st.student_code, g.name AS group_name
       FROM tc_attendance a
       JOIN tc_students st ON st.id = a.student_id
       JOIN tc_groups g ON g.id = a.group_id
       WHERE ${where.join(' AND ')}
       ORDER BY a.attendance_date DESC`,
      params,
    );
    return result.rows;
  }

  static async studentReport(
    teacherId: number,
    studentId: number,
    groupId: number,
    from: string,
    to: string,
  ): Promise<{
    student_name: string;
    student_code: string;
    group_name: string;
    totals: { present: number; absent: number; late: number; excused: number; total_days: number };
    records: TcAttendanceListItem[];
  } | null> {
    const meta = await pool.query<{
      student_name: string;
      student_code: string;
      group_name: string;
    }>(
      `SELECT st.full_name AS student_name, st.student_code, g.name AS group_name
       FROM tc_students st
       JOIN tc_groups g ON g.id = $3 AND g.teacher_id = $1 AND g.deleted_at IS NULL
       WHERE st.id = $2 AND st.teacher_id = $1 AND st.deleted_at IS NULL`,
      [teacherId, studentId, groupId],
    );
    if (!meta.rows[0]) return null;

    const records = await this.listByStudent(teacherId, studentId, { groupId, from, to });
    const totals = {
      present: records.filter((r) => r.status === 'present').length,
      absent: records.filter((r) => r.status === 'absent').length,
      late: records.filter((r) => r.status === 'late').length,
      excused: records.filter((r) => r.status === 'excused').length,
      total_days: records.length,
    };

    return {
      ...meta.rows[0],
      totals,
      records,
    };
  }

  static async todaySummary(
    teacherId: number,
    date: string,
    opts: { perStudentDay?: boolean } = {},
  ): Promise<{
    present: number;
    absent: number;
    late: number;
    excused: number;
  }> {
    const result = await pool.query<{
      present: string;
      absent: string;
      late: string;
      excused: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'present')::text AS present,
         COUNT(*) FILTER (WHERE status = 'absent')::text AS absent,
         COUNT(*) FILTER (WHERE status = 'late')::text AS late,
         COUNT(*) FILTER (WHERE status = 'excused')::text AS excused
       FROM (${attendanceSource({ perStudentDay: opts.perStudentDay === true })}) d`,
      [teacherId, date, date],
    );
    const row = result.rows[0];
    return {
      present: parseInt(row?.present ?? '0', 10),
      absent: parseInt(row?.absent ?? '0', 10),
      late: parseInt(row?.late ?? '0', 10),
      excused: parseInt(row?.excused ?? '0', 10),
    };
  }

  static async groupSummary(
    teacherId: number,
    groupId: number,
    from: string,
    to: string,
  ): Promise<
    Array<{
      student_id: number;
      student_name: string;
      student_code: string;
      present: number;
      absent: number;
      late: number;
      excused: number;
      total_days: number;
    }>
  > {
    const result = await pool.query<{
      student_id: number;
      student_name: string;
      student_code: string;
      present: string;
      absent: string;
      late: string;
      excused: string;
      total_days: string;
    }>(
      `SELECT
         st.id AS student_id,
         st.full_name AS student_name,
         st.student_code,
         COUNT(*) FILTER (WHERE a.status = 'present')::text AS present,
         COUNT(*) FILTER (WHERE a.status = 'absent')::text AS absent,
         COUNT(*) FILTER (WHERE a.status = 'late')::text AS late,
         COUNT(*) FILTER (WHERE a.status = 'excused')::text AS excused,
         COUNT(a.id)::text AS total_days
       FROM tc_student_groups sg
       JOIN tc_students st ON st.id = sg.student_id AND st.deleted_at IS NULL
       LEFT JOIN tc_attendance a
         ON a.student_id = st.id AND a.group_id = sg.group_id
         AND a.attendance_date BETWEEN $3 AND $4
       WHERE sg.group_id = $2 AND sg.deleted_at IS NULL AND sg.status = 'active'
         AND EXISTS (
           SELECT 1 FROM tc_groups g
           WHERE g.id = sg.group_id AND g.teacher_id = $1 AND g.deleted_at IS NULL
         )
       GROUP BY st.id, st.full_name, st.student_code
       ORDER BY st.full_name ASC`,
      [teacherId, groupId, from, to],
    );

    return result.rows.map((r) => ({
      student_id: r.student_id,
      student_name: r.student_name,
      student_code: r.student_code,
      present: parseInt(r.present, 10),
      absent: parseInt(r.absent, 10),
      late: parseInt(r.late, 10),
      excused: parseInt(r.excused, 10),
      total_days: parseInt(r.total_days, 10),
    }));
  }

  static async summaryByStudent(
    studentId: number,
    teacherId: number,
  ): Promise<
    Array<{
      group_id: number;
      group_name: string;
      grade_name: string | null;
      subject_name: string | null;
      days: string[];
      start_time: string | null;
      end_time: string | null;
      monthly_fee: string;
      present: number;
      absent: number;
      late: number;
      excused: number;
      last_attendance_date: string | null;
    }>
  > {
    const result = await pool.query<{
      group_id: number;
      group_name: string;
      grade_name: string | null;
      subject_name: string | null;
      days: string[] | null;
      start_time: string | null;
      end_time: string | null;
      monthly_fee: string;
      present: string;
      absent: string;
      late: string;
      excused: string;
      last_attendance_date: string | null;
    }>(
      `SELECT
         g.id AS group_id,
         g.name AS group_name,
         gr.name AS grade_name,
         s.name AS subject_name,
         g.days,
         g.start_time::text AS start_time,
         g.end_time::text AS end_time,
         g.monthly_fee::text AS monthly_fee,
         COUNT(a.id) FILTER (WHERE a.status = 'present')::text AS present,
         COUNT(a.id) FILTER (WHERE a.status = 'absent')::text AS absent,
         COUNT(a.id) FILTER (WHERE a.status = 'late')::text AS late,
         COUNT(a.id) FILTER (WHERE a.status = 'excused')::text AS excused,
         MAX(a.attendance_date)::text AS last_attendance_date
       FROM tc_student_groups sg
       JOIN tc_groups g ON g.id = sg.group_id AND g.deleted_at IS NULL
       LEFT JOIN grades gr ON gr.id = g.grade_id
       LEFT JOIN subjects s ON s.id = g.subject_id
       LEFT JOIN tc_attendance a
         ON a.student_id = sg.student_id AND a.group_id = sg.group_id
       WHERE sg.student_id = $1
         AND g.teacher_id = $2
         AND sg.deleted_at IS NULL
         AND sg.status = 'active'
       GROUP BY g.id, g.name, gr.name, s.name, g.days, g.start_time, g.end_time, g.monthly_fee
       ORDER BY g.name ASC`,
      [studentId, teacherId],
    );
    return result.rows.map((r) => ({
      group_id: r.group_id,
      group_name: r.group_name,
      grade_name: r.grade_name,
      subject_name: r.subject_name,
      days: Array.isArray(r.days) ? r.days : [],
      start_time: r.start_time,
      end_time: r.end_time,
      monthly_fee: r.monthly_fee,
      present: parseInt(r.present, 10),
      absent: parseInt(r.absent, 10),
      late: parseInt(r.late, 10),
      excused: parseInt(r.excused, 10),
      last_attendance_date: r.last_attendance_date,
    }));
  }

  static async listRecentByStudent(
    teacherId: number,
    studentId: number,
    limit = 20,
  ): Promise<
    Array<{
      attendance_date: string;
      day_name: string | null;
      status: AttendanceStatus;
      group_name: string;
    }>
  > {
    const safeLimit = Math.min(Math.max(limit, 1), 50);
    const result = await pool.query<{
      attendance_date: string;
      day_name: string | null;
      status: AttendanceStatus;
      group_name: string;
    }>(
      `SELECT a.attendance_date::text AS attendance_date, a.day_name, a.status, g.name AS group_name
       FROM tc_attendance a
       JOIN tc_groups g ON g.id = a.group_id
       WHERE a.teacher_id = $1 AND a.student_id = $2
       ORDER BY a.attendance_date DESC, a.id DESC
       LIMIT $3`,
      [teacherId, studentId, safeLimit],
    );
    return result.rows;
  }

  /** Count distinct attended sessions (group+date) with present/late in a week. */
  static async countWeeklyAttendedSessions(
    teacherId: number,
    studentId: number,
    weekStart: string,
    weekEnd: string,
  ): Promise<number> {
    const result = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM (
         SELECT DISTINCT group_id, attendance_date
         FROM tc_attendance
         WHERE teacher_id = $1
           AND student_id = $2
           AND attendance_date BETWEEN $3 AND $4
           AND status IN ('present', 'late')
       ) t`,
      [teacherId, studentId, weekStart, weekEnd],
    );
    return parseInt(result.rows[0]?.cnt ?? '0', 10);
  }

  static async weeklyCompliance(
    teacherId: number,
    opts: {
      weekStart: string;
      weekEnd: string;
      requiredSessions: number;
      groupId?: number;
      search?: string;
    },
  ): Promise<
    Array<{
      student_id: number;
      student_name: string;
      student_code: string;
      attended: number;
      required: number;
      remaining: number;
      completed: boolean;
      groups: string[];
    }>
  > {
    const params: unknown[] = [teacherId, opts.weekStart, opts.weekEnd];
    let groupFilter = '';
    if (opts.groupId) {
      params.push(opts.groupId);
      groupFilter = `AND sg.group_id = $${params.length}`;
    }
    const filters: string[] = [
      'st.teacher_id = $1',
      'st.deleted_at IS NULL',
      'st.is_active = TRUE',
      `EXISTS (
         SELECT 1 FROM tc_student_groups sg
         JOIN tc_groups g ON g.id = sg.group_id AND g.deleted_at IS NULL AND g.teacher_id = $1
         WHERE sg.student_id = st.id AND sg.deleted_at IS NULL AND sg.status = 'active'
         ${groupFilter}
       )`,
    ];

    if (opts.search?.trim()) {
      params.push(`%${opts.search.trim()}%`);
      filters.push(
        `(st.full_name ILIKE $${params.length} OR st.student_code ILIKE $${params.length} OR COALESCE(st.phone,'') ILIKE $${params.length})`,
      );
    }

    const result = await pool.query<{
      student_id: number;
      student_name: string;
      student_code: string;
      attended: string;
      groups: string[] | null;
    }>(
      `SELECT
         st.id AS student_id,
         st.full_name AS student_name,
         st.student_code,
         COALESCE(att.attended, 0)::text AS attended,
         COALESCE(grp.groups, ARRAY[]::text[]) AS groups
       FROM tc_students st
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS attended
         FROM (
           SELECT DISTINCT a.group_id, a.attendance_date
           FROM tc_attendance a
           WHERE a.teacher_id = $1
             AND a.student_id = st.id
             AND a.attendance_date BETWEEN $2 AND $3
             AND a.status IN ('present', 'late')
         ) x
       ) att ON TRUE
       LEFT JOIN LATERAL (
         SELECT array_agg(g.name ORDER BY g.name) AS groups
         FROM tc_student_groups sg
         JOIN tc_groups g ON g.id = sg.group_id AND g.deleted_at IS NULL
         WHERE sg.student_id = st.id AND sg.deleted_at IS NULL AND sg.status = 'active'
       ) grp ON TRUE
       WHERE ${filters.join(' AND ')}
       ORDER BY st.full_name ASC`,
      params,
    );

    return result.rows.map((r) => {
      const attended = parseInt(r.attended, 10);
      const required = opts.requiredSessions;
      const remaining = Math.max(0, required - attended);
      return {
        student_id: r.student_id,
        student_name: r.student_name,
        student_code: r.student_code,
        attended,
        required,
        remaining,
        completed: attended >= required,
        groups: Array.isArray(r.groups) ? r.groups : [],
      };
    });
  }

  static async periodStats(
    teacherId: number,
    from: string,
    to: string,
    opts: { groupId?: number; perStudentDay?: boolean } = {},
  ): Promise<{
    present: number;
    absent: number;
    late: number;
    excused: number;
    total_records: number;
    students_with_records: number;
    average_attendance_rate: number;
  }> {
    const params: unknown[] = [teacherId, from, to];
    let groupParam: string | undefined;
    if (opts.groupId) {
      params.push(opts.groupId);
      groupParam = `$${params.length}`;
    }

    const result = await pool.query<{
      present: string;
      absent: string;
      late: string;
      excused: string;
      total_records: string;
      students_with_records: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'present')::text AS present,
         COUNT(*) FILTER (WHERE status = 'absent')::text AS absent,
         COUNT(*) FILTER (WHERE status = 'late')::text AS late,
         COUNT(*) FILTER (WHERE status = 'excused')::text AS excused,
         COUNT(*)::text AS total_records,
         COUNT(DISTINCT student_id)::text AS students_with_records
       FROM (${attendanceSource({ groupParam, perStudentDay: opts.perStudentDay === true })}) d`,
      params,
    );

    const row = result.rows[0];
    const present = parseInt(row?.present ?? '0', 10);
    const absent = parseInt(row?.absent ?? '0', 10);
    const late = parseInt(row?.late ?? '0', 10);
    const excused = parseInt(row?.excused ?? '0', 10);
    const total = parseInt(row?.total_records ?? '0', 10);
    const attended = present + late;
    const rateDenom = present + late + absent;
    const average_attendance_rate =
      rateDenom > 0 ? Math.round((attended / rateDenom) * 1000) / 10 : 0;

    return {
      present,
      absent,
      late,
      excused,
      total_records: total,
      students_with_records: parseInt(row?.students_with_records ?? '0', 10),
      average_attendance_rate,
    };
  }

  static async rankings(
    teacherId: number,
    opts: {
      from: string;
      to: string;
      groupId?: number;
      orderBy: 'most_present' | 'most_absent' | 'highest_rate' | 'lowest_rate';
      limit?: number;
      search?: string;
      perStudentDay?: boolean;
    },
  ): Promise<
    Array<{
      student_id: number;
      student_name: string;
      student_code: string;
      present: number;
      absent: number;
      late: number;
      excused: number;
      total_days: number;
      attendance_rate: number;
    }>
  > {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const params: unknown[] = [teacherId, opts.from, opts.to];
    const filters = [
      'st.teacher_id = $1',
      'st.deleted_at IS NULL',
      `EXISTS (
         SELECT 1 FROM tc_student_groups sg
         JOIN tc_groups g ON g.id = sg.group_id AND g.teacher_id = $1 AND g.deleted_at IS NULL
         WHERE sg.student_id = st.id AND sg.deleted_at IS NULL AND sg.status = 'active'
         ${opts.groupId ? `AND sg.group_id = $4` : ''}
       )`,
    ];

    if (opts.groupId) params.push(opts.groupId);
    if (opts.search?.trim()) {
      params.push(`%${opts.search.trim()}%`);
      filters.push(
        `(st.full_name ILIKE $${params.length} OR st.student_code ILIKE $${params.length})`,
      );
    }

    // الترتيب على القيم الرقمية نفسها؛ الأعمدة الراجعة نصوص و"9" > "10" نصياً
    const attended = '(COALESCE(agg.present, 0) + COALESCE(agg.late, 0))';
    const absent = 'COALESCE(agg.absent, 0)';
    const rate = `${attended}::numeric / NULLIF(${attended} + ${absent}, 0)`;
    const orderSql = {
      most_present: `${attended} DESC, ${absent} ASC`,
      most_absent: `${absent} DESC, ${attended} ASC`,
      highest_rate: `${rate} DESC NULLS LAST, ${attended} DESC`,
      lowest_rate: `${rate} ASC NULLS LAST, ${absent} DESC`,
    }[opts.orderBy];

    params.push(limit);
    const limitParam = `$${params.length}`;

    const result = await pool.query<{
      student_id: number;
      student_name: string;
      student_code: string;
      present: string;
      absent: string;
      late: string;
      excused: string;
      total_days: string;
      attendance_rate: string;
    }>(
      `SELECT
         st.id AS student_id,
         st.full_name AS student_name,
         st.student_code,
         COALESCE(agg.present, 0)::text AS present,
         COALESCE(agg.absent, 0)::text AS absent,
         COALESCE(agg.late, 0)::text AS late,
         COALESCE(agg.excused, 0)::text AS excused,
         COALESCE(agg.total_days, 0)::text AS total_days,
         COALESCE(ROUND(${rate} * 100, 1), 0)::text AS attendance_rate
       FROM tc_students st
       LEFT JOIN (
         SELECT
           d.student_id,
           COUNT(*) FILTER (WHERE d.status = 'present')::int AS present,
           COUNT(*) FILTER (WHERE d.status = 'absent')::int AS absent,
           COUNT(*) FILTER (WHERE d.status = 'late')::int AS late,
           COUNT(*) FILTER (WHERE d.status = 'excused')::int AS excused,
           COUNT(*)::int AS total_days
         FROM (${attendanceSource({
           groupParam: opts.groupId ? '$4' : undefined,
           perStudentDay: opts.perStudentDay === true,
         })}) d
         GROUP BY d.student_id
       ) agg ON agg.student_id = st.id
       WHERE ${filters.join(' AND ')}
       ORDER BY ${orderSql}, st.full_name ASC
       LIMIT ${limitParam}`,
      params,
    );

    return result.rows.map((r) => ({
      student_id: r.student_id,
      student_name: r.student_name,
      student_code: r.student_code,
      present: parseInt(r.present, 10),
      absent: parseInt(r.absent, 10),
      late: parseInt(r.late, 10),
      excused: parseInt(r.excused, 10),
      total_days: parseInt(r.total_days, 10),
      attendance_rate: parseFloat(r.attendance_rate),
    }));
  }
}
