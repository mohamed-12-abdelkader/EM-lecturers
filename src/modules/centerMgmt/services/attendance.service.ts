import { HttpError } from '../../../utils';
import { ActivityLogsRepository } from '../repositories/activityLogs.repository';
import { platformDateIso, platformYearMonth } from '../utils/platformDate';
import { extractQrToken } from '../utils/studentQr';
import { weekRangeContaining } from '../utils/weekRange';
import {
  AttendanceRepository,
  arabicDayName,
  type BulkAttendanceRecord,
} from '../repositories/attendance.repository';
import { GroupsRepository } from '../repositories/groups.repository';
import { SettingsRepository, type TcCenterSettingsRow } from '../repositories/settings.repository';
import { StudentsRepository } from '../repositories/students.repository';
import { SubscriptionsRepository } from '../repositories/subscriptions.repository';
import type { AttendanceStatus, TcGroupRow, TcStudentRow } from '../types';

function parseQrToken(input: { qr_token?: string; qr_payload?: string }): string | null {
  return extractQrToken(input.qr_token) || extractQrToken(input.qr_payload);
}

function toLatinDigits(value: string): string {
  return value.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

function normalizeArabicDay(day: string): string {
  return String(day || '')
    .trim()
    .replace(/الإثنين/g, 'الاثنين')
    .replace(/الثلاثاء/g, 'الثلاثاء');
}

function isScheduledDay(group: TcGroupRow, attendanceDate: string): boolean {
  const dayName = normalizeArabicDay(arabicDayName(attendanceDate));
  const days = (group.days || []).map(normalizeArabicDay);
  return days.includes(dayName);
}

/** سبب منع تسجيل الحضور، أو null لو مسموح. نفس القاعدة لليدوي والجماعي والـ QR. */
function markRefusal(input: {
  settings: TcCenterSettingsRow;
  group: TcGroupRow;
  attendanceDate: string;
  status: AttendanceStatus;
  enrolled: boolean;
  /** طالب فعّال عند نفس المدرس (مطلوب للحضور المرن خارج مجموعته) */
  activeStudent: boolean;
  allowException: boolean;
}): HttpError | null {
  if (input.settings.attendance_mode === 'group_schedule') {
    if (!input.enrolled) {
      return new HttpError(400, 'الطالب غير مسجل في هذه المجموعة', { code: 'NOT_ENROLLED' });
    }
    if (
      ['present', 'late'].includes(input.status) &&
      !input.allowException &&
      !isScheduledDay(input.group, input.attendanceDate)
    ) {
      return new HttpError(
        400,
        'هذا اليوم ليس من مواعيد المجموعة. فعّل الاستثناء أو استخدم نظام الحضور المرن.',
        {
          code: 'NOT_SCHEDULED_DAY',
          day: arabicDayName(input.attendanceDate),
          days: input.group.days,
        },
      );
    }
    return null;
  }

  // flexible_weekly: أي مجموعة عند نفس المدرس
  if (!input.enrolled && !input.activeStudent) return new HttpError(404, 'الطالب غير موجود');
  return null;
}

export class AttendanceService {
  static async markManual(
    teacherId: number,
    actorUserId: number,
    input: {
      group_id: number;
      student_id: number;
      attendance_date: string;
      status: AttendanceStatus;
      notes?: string | null;
      allow_exception?: boolean;
    },
  ) {
    const [group, settings, enrolled, active] = await Promise.all([
      GroupsRepository.findById(input.group_id, teacherId),
      SettingsRepository.getOrCreate(teacherId),
      StudentsRepository.findEnrolledIds([input.student_id], input.group_id),
      StudentsRepository.findActiveIds([input.student_id], teacherId),
    ]);
    if (!group) throw new HttpError(404, 'المجموعة غير موجودة');

    const refusal = markRefusal({
      settings,
      group,
      attendanceDate: input.attendance_date,
      status: input.status,
      enrolled: enrolled.has(input.student_id),
      activeStudent: active.has(input.student_id),
      allowException: input.allow_exception === true,
    });
    if (refusal) throw refusal;

    const record = await AttendanceRepository.upsert({
      teacherId,
      groupId: input.group_id,
      studentId: input.student_id,
      attendanceDate: input.attendance_date,
      status: input.status,
      method: 'manual',
      notes: input.notes,
      recordedBy: actorUserId,
    });

    await ActivityLogsRepository.log({
      teacherId,
      actorUserId,
      action: 'attendance.manual',
      entityType: 'tc_attendance',
      entityId: record.id,
      meta: {
        student_id: input.student_id,
        group_id: input.group_id,
        status: input.status,
        date: input.attendance_date,
        exception: input.allow_exception === true,
      },
    });

    return record;
  }

  static async markBulk(
    teacherId: number,
    actorUserId: number,
    input: {
      group_id: number;
      attendance_date: string;
      records: Array<{
        student_id: number;
        status: AttendanceStatus;
        notes?: string | null;
        allow_exception?: boolean;
        only_if_missing?: boolean;
      }>;
      allow_exception?: boolean;
    },
  ) {
    const studentIds = input.records.map((r) => r.student_id);
    const [group, settings, enrolled, active] = await Promise.all([
      GroupsRepository.findById(input.group_id, teacherId),
      SettingsRepository.getOrCreate(teacherId),
      StudentsRepository.findEnrolledIds(studentIds, input.group_id),
      StudentsRepository.findActiveIds(studentIds, teacherId),
    ]);
    if (!group) throw new HttpError(404, 'المجموعة غير موجودة');

    const defaultException = input.allow_exception === true;
    const accepted: BulkAttendanceRecord[] = [];
    const skipped: Array<{ student_id: number; reason: string }> = [];

    for (const r of input.records) {
      const refusal = markRefusal({
        settings,
        group,
        attendanceDate: input.attendance_date,
        status: r.status,
        enrolled: enrolled.has(r.student_id),
        activeStudent: active.has(r.student_id),
        allowException: r.allow_exception === true || defaultException,
      });
      if (refusal) {
        skipped.push({ student_id: r.student_id, reason: refusal.message });
        continue;
      }
      accepted.push({
        studentId: r.student_id,
        status: r.status,
        notes: r.notes,
        onlyIfMissing: r.only_if_missing === true,
      });
    }

    const saved = await AttendanceRepository.bulkUpsert({
      teacherId,
      groupId: input.group_id,
      attendanceDate: input.attendance_date,
      recordedBy: actorUserId,
      records: accepted,
    });

    await ActivityLogsRepository.log({
      teacherId,
      actorUserId,
      action: 'attendance.bulk',
      entityType: 'tc_attendance',
      meta: {
        group_id: input.group_id,
        date: input.attendance_date,
        count: saved.length,
        skipped: skipped.length,
        mode: settings.attendance_mode,
      },
    });

    return { count: saved.length, records: saved, skipped };
  }

  static async scanQr(
    teacherId: number,
    actorUserId: number,
    input: {
      qr_token?: string;
      qr_payload?: string;
      student_code?: string;
      group_id: number;
      attendance_date?: string;
      status?: 'present' | 'late';
      notes?: string | null;
      allow_exception?: boolean;
    },
  ) {
    // الكود المكتوب ممكن يكون هو نفسه الـ token (قارئ باركود بيكتب محتوى الـ QR)
    const token = parseQrToken(input) || extractQrToken(input.student_code);
    const code = toLatinDigits(input.student_code ?? '').trim();
    if (!token && !code) throw new HttpError(400, 'QR غير صالح', { code: 'INVALID_QR' });

    const [group, settings, student] = await Promise.all([
      GroupsRepository.findById(input.group_id, teacherId),
      SettingsRepository.getOrCreate(teacherId),
      token
        ? StudentsRepository.findByQrToken(token, teacherId)
        : this.findByCode(teacherId, input.group_id, code),
    ]);
    if (!group) throw new HttpError(404, 'المجموعة غير موجودة');
    if (!student) {
      throw new HttpError(
        404,
        token ? 'الطالب غير موجود لهذا الـ QR' : 'لا يوجد طالب بهذا الكود',
        { code: 'STUDENT_NOT_FOUND' },
      );
    }

    const date = input.attendance_date || platformDateIso();
    const status = input.status ?? 'present';
    const studentInfo = {
      id: student.id,
      full_name: student.full_name,
      student_code: student.student_code,
      phone: student.phone,
    };

    const enrolled = await StudentsRepository.isEnrolled(student.id, group.id);
    const refusal = markRefusal({
      settings,
      group,
      attendanceDate: date,
      status,
      enrolled,
      activeStudent: student.is_active,
      allowException: input.allow_exception === true,
    });
    if (refusal) {
      throw new HttpError(refusal.status, refusal.message, {
        ...(refusal.details as Record<string, unknown> | undefined),
        student: studentInfo,
      });
    }

    const { record, alreadyRecorded, previousStatus } = await AttendanceRepository.recordScan({
      teacherId,
      groupId: input.group_id,
      studentId: student.id,
      attendanceDate: date,
      status,
      notes: input.notes,
      recordedBy: actorUserId,
    });

    if (!alreadyRecorded) {
      await ActivityLogsRepository.log({
        teacherId,
        actorUserId,
        action: 'attendance.scan',
        entityType: 'tc_attendance',
        entityId: record.id,
        meta: { student_id: student.id, group_id: input.group_id, date },
      });
    }

    return {
      attendance: record,
      already_recorded: alreadyRecorded,
      previous_status: previousStatus,
      enrolled,
      student: studentInfo,
    };
  }

  private static async findByCode(
    teacherId: number,
    groupId: number,
    code: string,
  ): Promise<TcStudentRow | null> {
    const { student, ambiguous } = await StudentsRepository.findByCode(code, teacherId, groupId);
    if (ambiguous) {
      throw new HttpError(409, 'أكثر من طالب بنفس الكود. سجّله من القائمة بالاسم.', {
        code: 'AMBIGUOUS_CODE',
      });
    }
    return student;
  }

  static listByDate(teacherId: number, groupId: number, date: string) {
    return AttendanceRepository.listByDate(teacherId, groupId, date);
  }

  static listByStudent(
    teacherId: number,
    studentId: number,
    opts: { groupId?: number; from?: string; to?: string },
  ) {
    return AttendanceRepository.listByStudent(teacherId, studentId, opts);
  }

  static async studentReport(
    teacherId: number,
    studentId: number,
    groupId: number,
    from: string,
    to: string,
  ) {
    const report = await AttendanceRepository.studentReport(
      teacherId,
      studentId,
      groupId,
      from,
      to,
    );
    if (!report) throw new HttpError(404, 'الطالب أو المجموعة غير موجودة');

    const settings = await SettingsRepository.getOrCreate(teacherId);
    let weekly = null;
    if (settings.attendance_mode === 'flexible_weekly') {
      const range = weekRangeContaining(to, settings.week_starts_on);
      const attended = await AttendanceRepository.countWeeklyAttendedSessions(
        teacherId,
        studentId,
        range.week_start,
        range.week_end,
      );
      weekly = {
        week_start: range.week_start,
        week_end: range.week_end,
        required: settings.weekly_required_sessions,
        attended,
        remaining: Math.max(0, settings.weekly_required_sessions - attended),
        completed: attended >= settings.weekly_required_sessions,
      };
    }

    return {
      student: {
        id: studentId,
        full_name: report.student_name,
        student_code: report.student_code,
      },
      group_id: groupId,
      group_name: report.group_name,
      from,
      to,
      totals: report.totals,
      records: report.records,
      attendance_mode: settings.attendance_mode,
      weekly,
    };
  }

  static groupSummary(teacherId: number, groupId: number, from: string, to: string) {
    return AttendanceRepository.groupSummary(teacherId, groupId, from, to);
  }

  static async weeklyBoard(
    teacherId: number,
    opts: { week_start?: string; group_id?: number; search?: string } = {},
  ) {
    const settings = await SettingsRepository.getOrCreate(teacherId);
    const anchor = opts.week_start || platformDateIso();
    const range = weekRangeContaining(anchor, settings.week_starts_on);
    const students = await AttendanceRepository.weeklyCompliance(teacherId, {
      weekStart: range.week_start,
      weekEnd: range.week_end,
      requiredSessions: settings.weekly_required_sessions,
      groupId: opts.group_id,
      search: opts.search,
    });

    const completed = students.filter((s) => s.completed).length;
    return {
      settings: {
        attendance_mode: settings.attendance_mode,
        weekly_required_sessions: settings.weekly_required_sessions,
        week_starts_on: settings.week_starts_on,
      },
      week_start: range.week_start,
      week_end: range.week_end,
      summary: {
        students_count: students.length,
        completed_count: completed,
        incomplete_count: students.length - completed,
      },
      students,
    };
  }

  static async periodStats(
    teacherId: number,
    opts: { from: string; to: string; group_id?: number },
  ) {
    const perStudentDay = await this.countsPerStudentDay(teacherId, opts.group_id);
    const range = {
      from: opts.from,
      to: opts.to,
      groupId: opts.group_id,
      limit: 5,
      perStudentDay,
    };
    const [stats, topPresent, topAbsent] = await Promise.all([
      AttendanceRepository.periodStats(teacherId, opts.from, opts.to, {
        groupId: opts.group_id,
        perStudentDay,
      }),
      AttendanceRepository.rankings(teacherId, { ...range, orderBy: 'most_present' }),
      AttendanceRepository.rankings(teacherId, { ...range, orderBy: 'most_absent' }),
    ]);

    return {
      from: opts.from,
      to: opts.to,
      group_id: opts.group_id ?? null,
      stats,
      // من غير أصحاب الصفر: طالب بدون غياب مش مكانه قائمة الأكثر غياباً
      top_committed: topPresent.filter((r) => r.present + r.late > 0),
      most_absent: topAbsent.filter((r) => r.absent > 0),
    };
  }

  /** الحضور المرن عبر كل المجموعات: الطالب يتحسب مرة واحدة في اليوم. */
  private static async countsPerStudentDay(teacherId: number, groupId?: number): Promise<boolean> {
    if (groupId) return false;
    const settings = await SettingsRepository.getOrCreate(teacherId);
    return settings.attendance_mode === 'flexible_weekly';
  }

  static async rankings(
    teacherId: number,
    opts: {
      from: string;
      to: string;
      group_id?: number;
      order_by?: 'most_present' | 'most_absent' | 'highest_rate' | 'lowest_rate';
      limit?: number;
      search?: string;
    },
  ) {
    return AttendanceRepository.rankings(teacherId, {
      from: opts.from,
      to: opts.to,
      groupId: opts.group_id,
      orderBy: opts.order_by ?? 'most_present',
      limit: opts.limit,
      search: opts.search,
      perStudentDay: await this.countsPerStudentDay(teacherId, opts.group_id),
    });
  }
}

export class DashboardService {
  static async get(teacherId: number) {
    const { year, month } = platformYearMonth();
    const today = platformDateIso();
    const settings = await SettingsRepository.getOrCreate(teacherId);

    const [groupsCount, studentCounts, finances, todayAttendance, weekly] = await Promise.all([
      GroupsRepository.countByTeacher(teacherId),
      StudentsRepository.countByTeacher(teacherId),
      SubscriptionsRepository.monthSummary(teacherId, year, month),
      AttendanceRepository.todaySummary(teacherId, today, {
        perStudentDay: settings.attendance_mode === 'flexible_weekly',
      }),
      settings.attendance_mode === 'flexible_weekly'
        ? AttendanceService.weeklyBoard(teacherId)
        : Promise.resolve(null),
    ]);

    return {
      groups_count: groupsCount,
      students_count: studentCounts.total,
      active_students_count: studentCounts.active,
      enrolled_students_count: studentCounts.enrolled,
      unassigned_students_count: studentCounts.active - studentCounts.enrolled,
      today,
      current_month: { year, month },
      finances,
      today_attendance: todayAttendance,
      settings,
      weekly_compliance: weekly
        ? {
            week_start: weekly.week_start,
            week_end: weekly.week_end,
            summary: weekly.summary,
            required: settings.weekly_required_sessions,
          }
        : null,
    };
  }
}
