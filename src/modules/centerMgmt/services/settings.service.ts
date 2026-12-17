import { HttpError } from '../../../utils';
import { ActivityLogsRepository } from '../repositories/activityLogs.repository';
import {
  SettingsRepository,
  type AttendanceMode,
} from '../repositories/settings.repository';

export class SettingsService {
  static get(teacherId: number) {
    return SettingsRepository.getOrCreate(teacherId);
  }

  static async update(
    teacherId: number,
    actorUserId: number,
    input: {
      attendance_mode?: AttendanceMode;
      weekly_required_sessions?: number;
      week_starts_on?: number;
    },
  ) {
    if (
      input.weekly_required_sessions != null &&
      (input.weekly_required_sessions < 1 || input.weekly_required_sessions > 14)
    ) {
      throw new HttpError(400, 'عدد المحاضرات الأسبوعية يجب أن يكون بين 1 و 14');
    }
    if (input.week_starts_on != null && (input.week_starts_on < 0 || input.week_starts_on > 6)) {
      throw new HttpError(400, 'بداية الأسبوع غير صالحة');
    }

    const updated = await SettingsRepository.update(teacherId, input);

    await ActivityLogsRepository.log({
      teacherId,
      actorUserId,
      action: 'center.settings.update',
      entityType: 'tc_center_settings',
      entityId: teacherId,
      meta: {
        attendance_mode: updated.attendance_mode,
        weekly_required_sessions: updated.weekly_required_sessions,
        week_starts_on: updated.week_starts_on,
      },
    });

    return updated;
  }
}
