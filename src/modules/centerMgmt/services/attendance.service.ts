import { HttpError } from '../../../utils';
import { ActivityLogsRepository } from '../repositories/activityLogs.repository';
import { extractQrToken } from '../utils/studentQr';
import { weekRangeContaining } from '../utils/weekRange';
import { AttendanceRepository, arabicDayName } from '../repositories/attendance.repository';
import { GroupsRepository } from '../repositories/groups.repository';
import { SettingsRepository } from '../repositories/settings.repository';
import { StudentsRepository } from '../repositories/students.repository';
import { SubscriptionsRepository } from '../repositories/subscriptions.repository';
import type { AttendanceStatus, TcGroupRow } from '../types';

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function parseQrToken(input: { qr_token?: string; qr_payload?: string }): string | null {
  return extractQrToken(input.qr_token) || extractQrToken(input.qr_payload);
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

async function assertCanMark(
  teacherId: number,
  group: TcGroupRow,
  studentId: number,
  attendanceDate: string,
  status: AttendanceStatus,
  opts: { allowException?: boolean } = {},
) {
  const settings = await SettingsRepository.getOrCreate(teacherId);
  const enrolled = await StudentsRepository.isEnrolled(studentId, group.id);

  if (settings.attendance_mode === 'group_schedule') {
    if (!enrolled) {
      throw new HttpError(400, 'الطالب غير مسجل في هذه المجموعة');
    }
    if (['present', 'late'].includes(status) && !isScheduledDay(group, attendanceDate)) {
      if (!opts.allowException) {
        throw new HttpError(
          400,
          'هذا اليوم ليس من مواعيد المجموعة. فعّل الاستثناء أو استخدم نظام الحضور المرن.',
          { code: 'NOT_SCHEDULED_DAY', day: arabicDayName(attendanceDate), days: group.days },
        );
      }
    }
    return { settings, enrolled, mode: settings.attendance_mode };
  }

  // flexible_weekly: allow any active group of the same teacher
  if (!enrolled) {
    const student = await StudentsRepository.findById(studentId, teacherId);
    if (!student || !student.is_active) {
      throw new HttpError(404, 'الطالب غير موجود');
    }
  }

  return { settings, enrolled, mode: settings.attendance_mode };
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
    const group = await GroupsRepository.findById(input.group_id, teacherId);
    if (!group) throw new HttpError(404, 'المجموعة غير موجودة');

    await assertCanMark(
      teacherId,
      group,
      input.student_id,
      input.attendance_date,
      input.status,
      { allowException: input.allow_exception === true },
    );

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
      }>;
      allow_exception?: boolean;
    },
  ) {
    const group = await GroupsRepository.findById(input.group_id, teacherId);
    if (!group) throw new HttpError(404, 'المجموعة غير موجودة');

    const settings = await SettingsRepository.getOrCreate(teacherId);
    const defaultException = input.allow_exception === true;
    const saved = [];
    const skipped: Array<{ student_id: number; reason: string }> = [];

    for (const r of input.records) {
      try {
        await assertCanMark(teacherId, group, r.student_id, input.attendance_date, r.status, {
          allowException: r.allow_exception === true || defaultException,
        });
      } catch (err) {
        if (err instanceof HttpError && err.status === 400) {
          skipped.push({ student_id: r.student_id, reason: err.message });
          continue;
        }
        throw err;
      }

      const row = await AttendanceRepository.upsert({
        teacherId,
        groupId: input.group_id,
        studentId: r.student_id,
        attendanceDate: input.attendance_date,
        status: r.status,
        method: 'manual',
        notes: r.notes,
        recordedBy: actorUserId,
      });
      saved.push(row);
    }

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
      group_id: number;
      attendance_date?: string;
      status?: 'present' | 'late';
      notes?: string | null;
      allow_exception?: boolean;
    },
  ) {
    const token = parseQrToken(input);
    if (!token) throw new HttpError(400, 'QR غير صالح');

    const group = await GroupsRepository.findById(input.group_id, teacherId);
    if (!group) throw new HttpError(404, 'المجموعة غير موجودة');

    const student = await StudentsRepository.findByQrToken(token, teacherId);
    if (!student) throw new HttpError(404, 'الطالب غير موجود لهذا الـ QR');

    const date = input.attendance_date || todayIso();
    const status = input.status ?? 'present';

    await assertCanMark(teacherId, group, student.id, date, status, {
      allowException: input.allow_exception === true,
    });

    const record = await AttendanceRepository.upsert({
      teacherId,
      groupId: input.group_id,
      studentId: student.id,
      attendanceDate: date,
      status,
      method: 'qr',
      notes: input.notes,
      recordedBy: actorUserId,
    });

    await ActivityLogsRepository.log({
      teacherId,
      actorUserId,
      action: 'attendance.scan',
      entityType: 'tc_attendance',
      entityId: record.id,
      meta: { student_id: student.id, group_id: input.group_id, date },
    });

    return {
      attendance: record,
      student: {
        id: student.id,
        full_name: student.full_name,
        student_code: student.student_code,
        phone: student.phone,
      },
    };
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
    const anchor = opts.week_start || todayIso();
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
    const stats = await AttendanceRepository.periodStats(
      teacherId,
      opts.from,
      opts.to,
      opts.group_id,
    );
    const rankingsTop = await AttendanceRepository.rankings(teacherId, {
      from: opts.from,
      to: opts.to,
      groupId: opts.group_id,
      orderBy: 'most_present',
      limit: 5,
    });
    const rankingsAbsent = await AttendanceRepository.rankings(teacherId, {
      from: opts.from,
      to: opts.to,
      groupId: opts.group_id,
      orderBy: 'most_absent',
      limit: 5,
    });

    return {
      from: opts.from,
      to: opts.to,
      group_id: opts.group_id ?? null,
      stats,
      top_committed: rankingsTop,
      most_absent: rankingsAbsent,
    };
  }

  static rankings(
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
    });
  }
}

export class DashboardService {
  static async get(teacherId: number) {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const today = todayIso();
    const settings = await SettingsRepository.getOrCreate(teacherId);

    const [groupsCount, studentCounts, finances, todayAttendance, weekly] = await Promise.all([
      GroupsRepository.countByTeacher(teacherId),
      StudentsRepository.countByTeacher(teacherId),
      SubscriptionsRepository.monthSummary(teacherId, year, month),
      AttendanceRepository.todaySummary(teacherId, today),
      settings.attendance_mode === 'flexible_weekly'
        ? AttendanceService.weeklyBoard(teacherId)
        : Promise.resolve(null),
    ]);

    return {
      groups_count: groupsCount,
      students_count: studentCounts.total,
      active_students_count: studentCounts.active,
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
