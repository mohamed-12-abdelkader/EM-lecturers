import pool from '../../../db/pool';

export type AttendanceMode = 'group_schedule' | 'flexible_weekly';

export interface TcCenterSettingsRow {
  teacher_id: number;
  attendance_mode: AttendanceMode;
  weekly_required_sessions: number;
  week_starts_on: number;
  created_at: Date;
  updated_at: Date;
}

const DEFAULTS: Omit<TcCenterSettingsRow, 'teacher_id' | 'created_at' | 'updated_at'> = {
  attendance_mode: 'group_schedule',
  weekly_required_sessions: 2,
  week_starts_on: 6,
};

export class SettingsRepository {
  static async getOrCreate(teacherId: number): Promise<TcCenterSettingsRow> {
    const existing = await pool.query<TcCenterSettingsRow>(
      `SELECT * FROM tc_center_settings WHERE teacher_id = $1`,
      [teacherId],
    );
    if (existing.rowCount) return existing.rows[0];

    const inserted = await pool.query<TcCenterSettingsRow>(
      `INSERT INTO tc_center_settings (teacher_id)
       VALUES ($1)
       ON CONFLICT (teacher_id) DO UPDATE SET updated_at = tc_center_settings.updated_at
       RETURNING *`,
      [teacherId],
    );
    return inserted.rows[0] ?? {
      teacher_id: teacherId,
      ...DEFAULTS,
      created_at: new Date(),
      updated_at: new Date(),
    };
  }

  static async update(
    teacherId: number,
    input: {
      attendance_mode?: AttendanceMode;
      weekly_required_sessions?: number;
      week_starts_on?: number;
    },
  ): Promise<TcCenterSettingsRow> {
    await this.getOrCreate(teacherId);

    const result = await pool.query<TcCenterSettingsRow>(
      `UPDATE tc_center_settings
       SET
         attendance_mode = COALESCE($2, attendance_mode),
         weekly_required_sessions = COALESCE($3, weekly_required_sessions),
         week_starts_on = COALESCE($4, week_starts_on),
         updated_at = NOW()
       WHERE teacher_id = $1
       RETURNING *`,
      [
        teacherId,
        input.attendance_mode ?? null,
        input.weekly_required_sessions ?? null,
        input.week_starts_on ?? null,
      ],
    );
    return result.rows[0];
  }
}
