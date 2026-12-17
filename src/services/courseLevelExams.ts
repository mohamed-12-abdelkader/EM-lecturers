import pool from '../db/pool';
import { HttpError } from '../utils';
import { CourseAccessControl } from './courseAccessControl';
import { CourseAccessService } from './courseAccess';
import { TeacherPointsService } from './teacherPoints';
import { determineAnswerRelease } from './examPolicies';
import {
  attemptQuestionSeed,
  canStudentStartExam,
  courseLevelExamAvailabilityInput,
  flagsFromAnswersReleaseMode,
  getStudentExamAvailability,
  inferAnswersReleaseMode,
  normalizeAnswersReleaseMode,
  normalizeQuestionDisplayMode,
  orderItemsByIds,
  freezeSubmittedAttemptQuestionIds,
  parseSelectedQuestionIds,
  resolveAttemptQuestionIds,
  selectAttemptQuestions,
  shouldListExamForStudent,
} from './examAccessPolicy';
import {
  canResumeCourseAttempt,
  collectCourseExamAnswersFromBody,
  computeAttemptExpireAt,
  gradeCourseAttemptAnswers,
  isAttemptExpired,
  isDurationUnlimited,
  isSelectedAnswerCorrect,
  mergeSavedAndSubmittedAnswers,
  normalizeCorrectAnswers,
  normalizeDurationMinutes,
  normalizeTimingMode,
  parseCourseExamAnswerItem,
  remainingSeconds,
  validateFixedExamSchedule,
  type CourseCorrectByQuestionId,
  type CourseExamAnswer,
  type CourseExamLetter,
} from './courseLevelExamAttemptPolicy';
import { CourseGroupAccessService } from './courseGroupAccess';
import { TeacherReadingPassagesService } from './teacherReadingPassages';
import { normalizeStudentCodeInput } from './teacherManagedStudents';
import { EssayReviewService } from './essayReview';
import {
  isCourseExamPointsEnabled,
  normalizeCourseExamPointsAttemptMode,
  resolveCourseExamPointsAttempt,
} from './courseExamPointsPolicy';

interface RequestUser {
  id: number;
  role: string;
}

interface CreateCourseLevelExamInput {
  title: string;
  courseId?: number | null;
  gradeId?: number | null;
  examScope?: 'course' | 'public';
  description?: string | null;
  durationMinutes: number | null;
  questionsCount: number;
  isVisibleToStudents: boolean;
  visibilityEndDate: Date | null;
  availableFrom?: Date | null;
  showAnswersImmediately: boolean;
  answersVisibleAt: Date | null;
  answersReleaseMode?: string | null;
  showAnswersAfterHours?: number | null;
  questionDisplayMode?: string | null;
  isActive: boolean;
  attemptLimit?: number | null;
  /** null = legacy min(duration, end); relative = duration from start; fixed = shared end */
  timingMode?: 'relative' | 'fixed' | null;
  audienceType?: 'all' | 'groups';
  groupIds?: number[];
  /** When false, this exam awards no points. Default true. */
  pointsEnabled?: boolean;
  /** Which attempt feeds EXAM_SCORE: first | last | highest | second */
  pointsAttemptMode?: string;
  /** After exam ends, allow completing unanswered questions on the submitted attempt */
  allowUnansweredCompletion?: boolean;
}

interface UpdateCourseLevelExamInput {
  title?: string;
  description?: string | null;
  gradeId?: number;
  durationMinutes?: number | null;
  questionsCount?: number;
  isVisibleToStudents?: boolean;
  visibilityEndDate?: Date | null;
  availableFrom?: Date | null;
  showAnswersImmediately?: boolean;
  answersVisibleAt?: Date | null;
  answersReleaseMode?: string | null;
  showAnswersAfterHours?: number | null;
  questionDisplayMode?: string | null;
  isActive?: boolean;
  attemptLimit?: number | null;
  timingMode?: 'relative' | 'fixed' | null;
  audienceType?: 'all' | 'groups';
  groupIds?: number[];
  pointsEnabled?: boolean;
  pointsAttemptMode?: string;
  allowUnansweredCompletion?: boolean;
}

export class CourseLevelExamsService {
  static async createExam(requester: RequestUser, input: CreateCourseLevelExamInput) {
    const examScope = input.examScope === 'public' ? 'public' : 'course';
    let courseId: number | null = null;
    let gradeId: number | null = null;
    let teacherId: number | null = null;

    if (examScope === 'public') {
      const parsedGradeId = Number(input.gradeId);
      if (!Number.isInteger(parsedGradeId) || parsedGradeId <= 0) {
        throw new HttpError(400, 'gradeId is required for public exams');
      }
      gradeId = parsedGradeId;

      const gradeRes = await pool.query('SELECT id, name FROM grades WHERE id = $1', [gradeId]);
      if (!gradeRes.rowCount) {
        throw new HttpError(404, 'Grade not found');
      }

      teacherId = requester.id;
      if (requester.role === 'teacher') {
        await this.assertTeacherCanUseGrade(requester.id, gradeId);
      }
    } else {
      const parsedCourseId = Number(input.courseId);
      if (!Number.isInteger(parsedCourseId) || parsedCourseId <= 0) {
        throw new HttpError(400, 'courseId is required for course exams');
      }
      courseId = parsedCourseId;

    const courseRes = await pool.query('SELECT id, teacher_id FROM courses WHERE id = $1', [
        courseId,
    ]);

    if (!courseRes.rowCount) {
      throw new HttpError(404, 'Course not found');
    }

    const course = courseRes.rows[0];
    if (requester.role === 'teacher' && course.teacher_id !== requester.id) {
      throw new HttpError(403, 'You are not allowed to create exams for this course');
      }
      teacherId = Number(course.teacher_id);
    }

    // Validate attemptLimit if provided
    if (
      input.attemptLimit !== undefined &&
      input.attemptLimit !== null &&
      input.attemptLimit <= 0
    ) {
      throw new HttpError(400, 'attemptLimit must be greater than 0 if provided');
    }

    const resolvedDisplayMode = normalizeQuestionDisplayMode(input.questionDisplayMode);
    const resolvedReleaseMode = input.answersReleaseMode
      ? normalizeAnswersReleaseMode(input.answersReleaseMode)
      : inferAnswersReleaseMode({
          showAnswersImmediately: input.showAnswersImmediately,
          answersVisibleAt: input.answersVisibleAt,
          showAnswersAfterHours: input.showAnswersAfterHours,
        });
    const releaseFlags = flagsFromAnswersReleaseMode(resolvedReleaseMode, {
      afterHours: input.showAnswersAfterHours,
      scheduledDate: input.answersVisibleAt,
    });

    const timingMode = normalizeTimingMode(input.timingMode);
    const scheduleCheck = validateFixedExamSchedule({
      timingMode,
      availableFrom: input.availableFrom ?? null,
      visibilityEndDate: input.visibilityEndDate,
    });
    if (!scheduleCheck.ok) {
      throw new HttpError(400, scheduleCheck.message);
    }
    if (timingMode === 'relative' && normalizeDurationMinutes(input.durationMinutes) == null) {
      throw new HttpError(400, 'يجب تحديد مدة الامتحان بالدقائق عند اختيار نظام المدة النسبية');
    }

    const audienceType = input.audienceType === 'groups' ? 'groups' : 'all';
    if (audienceType === 'groups' && examScope !== 'course') {
      throw new HttpError(400, 'تقييد المجموعات متاح فقط لامتحانات الكورس');
    }

    const result = await pool.query(
      `INSERT INTO course_level_exams (
        course_id,
        grade_id,
        teacher_id,
        exam_scope,
        description,
        title,
        duration_minutes,
        questions_count,
        is_visible_to_students,
        visibility_end_date,
        available_from,
        show_answers_immediately,
        answers_visible_at,
        is_active,
        attempt_limit,
        question_display_mode,
        answers_release_mode,
        show_answers_after_hours,
        timing_mode,
        audience_type,
        points_enabled,
        points_attempt_mode,
        allow_unanswered_completion
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
      RETURNING *`,
      [
        courseId,
        gradeId,
        teacherId,
        examScope,
        input.description?.trim() || null,
        input.title,
        normalizeDurationMinutes(input.durationMinutes),
        input.questionsCount,
        input.isVisibleToStudents,
        input.visibilityEndDate,
        input.availableFrom ?? null,
        releaseFlags.showAnswersImmediately,
        resolvedReleaseMode === 'scheduled' ? input.answersVisibleAt : null,
        input.isActive,
        input.attemptLimit ?? null,
        resolvedDisplayMode,
        resolvedReleaseMode,
        releaseFlags.showAnswersAfterHours,
        timingMode,
        audienceType,
        input.pointsEnabled !== false,
        normalizeCourseExamPointsAttemptMode(input.pointsAttemptMode),
        input.allowUnansweredCompletion === true,
      ],
    );

    const exam = result.rows[0];
    if (audienceType === 'groups' && teacherId) {
      await CourseGroupAccessService.setExamAudience(
        Number(exam.id),
        teacherId,
        'groups',
        Array.isArray(input.groupIds) ? input.groupIds : [],
      );
      exam.audience_type = 'groups';
      exam.group_ids = await CourseGroupAccessService.getExamGroupIds(Number(exam.id));
    } else {
      exam.audience_type = 'all';
      exam.group_ids = [];
    }
    exam.timing_mode = timingMode;
    exam.timingMode = timingMode;

    return exam;
  }

  static async getExamsByCourse(courseId: number, requester: RequestUser) {
    // Verify course exists and requester has access
    const courseRes = await pool.query('SELECT id, teacher_id FROM courses WHERE id = $1', [
      courseId,
    ]);

    if (!courseRes.rowCount) {
      throw new HttpError(404, 'Course not found');
    }

    const course = courseRes.rows[0];
    if (requester.role === 'teacher' && course.teacher_id !== requester.id) {
      throw new HttpError(403, 'You are not allowed to view exams for this course');
    }

    const result = await pool.query(
      `SELECT e.*,
              (SELECT COUNT(*)::int FROM course_level_exam_questions q WHERE q.exam_id = e.id) AS actual_questions_count
       FROM course_level_exams e
       WHERE e.course_id = $1
         AND COALESCE(e.exam_scope, 'course') = 'course'
       ORDER BY e.created_at DESC`,
      [courseId],
    );

    const groupIdsByExam = await CourseGroupAccessService.getExamGroupIdsMap(
      result.rows.map((row) => Number(row.id)),
    );

    return result.rows.map((row) => {
      const groupIds = groupIdsByExam.get(Number(row.id)) || [];
      const enriched = {
        ...row,
        timing_mode: row.timing_mode ?? null,
        timingMode: row.timing_mode ?? null,
        audience_type: row.audience_type || 'all',
        audienceType: row.audience_type || 'all',
        group_ids: groupIds,
        groupIds,
      };
      return {
        ...enriched,
        configuredQuestionsCount: row.questions_count,
        actualQuestionsCount: row.actual_questions_count,
        duration_unlimited: isDurationUnlimited(row.duration_minutes),
        durationUnlimited: isDurationUnlimited(row.duration_minutes),
        availability_status: getStudentExamAvailability(courseLevelExamAvailabilityInput(row)),
      };
    });
  }

  static async getExamsByTeacher(
    teacherId: number,
    filters?: { courseId?: number },
  ) {
    const params: unknown[] = [teacherId];
    let query = `
      SELECT
        e.*,
        c.title AS course_title,
        c.id AS course_id,
        COUNT(DISTINCT q.id)::int AS actual_questions_count,
        COUNT(DISTINCT a.id) FILTER (WHERE a.status = 'submitted')::int AS submissions_count
      FROM course_level_exams e
      LEFT JOIN courses c ON e.course_id = c.id
      LEFT JOIN grades g ON e.grade_id = g.id
      LEFT JOIN course_level_exam_questions q ON q.exam_id = e.id
      LEFT JOIN course_level_exam_attempts a ON a.exam_id = e.id
      WHERE COALESCE(e.teacher_id, c.teacher_id) = $1
        AND COALESCE(e.exam_scope, 'course') = 'course'
    `;

    if (filters?.courseId) {
      params.push(filters.courseId);
      query += ` AND c.id = $${params.length}`;
    }

    query += `
      GROUP BY e.id, c.title, c.id
      ORDER BY e.created_at DESC
    `;

    const result = await pool.query(query, params);
    return result.rows.map((row) => this.serializeTeacherCourseExam(row));
  }

  /** Teacher list of grade-scoped public exams */
  static async getPublicExamsByTeacher(
    teacherId: number,
    filters?: { gradeId?: number },
  ) {
    const params: unknown[] = [teacherId];
    let query = `
      SELECT
        e.*,
        g.name AS grade_name,
        COUNT(DISTINCT q.id)::int AS actual_questions_count,
        COUNT(DISTINCT a.id) FILTER (WHERE a.status = 'submitted')::int AS submissions_count,
        COUNT(DISTINCT a.student_id) FILTER (WHERE a.status = 'submitted')::int AS students_attempted_count
      FROM course_level_exams e
      LEFT JOIN grades g ON e.grade_id = g.id
      LEFT JOIN course_level_exam_questions q ON q.exam_id = e.id
      LEFT JOIN course_level_exam_attempts a ON a.exam_id = e.id
      WHERE e.teacher_id = $1
        AND e.exam_scope = 'public'
    `;

    if (filters?.gradeId) {
      params.push(filters.gradeId);
      query += ` AND e.grade_id = $${params.length}`;
    }

    query += `
      GROUP BY e.id, g.name
      ORDER BY e.created_at DESC
    `;

    const result = await pool.query(query, params);
    return result.rows.map((row) => this.serializeTeacherPublicExam(row));
  }

  private static serializeTeacherPublicExam(row: Record<string, unknown>) {
    return {
      id: row.id,
      title: row.title,
      description: row.description ?? null,
      gradeId: row.grade_id,
      gradeName: row.grade_name,
      examScope: 'public' as const,
      durationMinutes: row.duration_minutes ?? null,
      durationUnlimited: isDurationUnlimited(row.duration_minutes as number | null),
      questionsCount: row.questions_count,
      configuredQuestionsCount: row.questions_count,
      actualQuestionsCount: row.actual_questions_count,
      questionDisplayMode: row.question_display_mode || 'ordered',
      answersReleaseMode: row.answers_release_mode,
      availableFrom: row.available_from,
      showAnswersAfterHours: row.show_answers_after_hours,
      isVisibleToStudents: row.is_visible_to_students,
      visibilityEndDate: row.visibility_end_date,
      showAnswersImmediately: row.show_answers_immediately,
      answersVisibleAt: row.answers_visible_at,
      isActive: row.is_active,
      attemptLimit: row.attempt_limit,
      pointsEnabled: row.points_enabled !== false,
      pointsAttemptMode: normalizeCourseExamPointsAttemptMode(row.points_attempt_mode),
      points_enabled: row.points_enabled !== false,
      points_attempt_mode: normalizeCourseExamPointsAttemptMode(row.points_attempt_mode),
      allowUnansweredCompletion: row.allow_unanswered_completion === true,
      allow_unanswered_completion: row.allow_unanswered_completion === true,
      submissionsCount: row.submissions_count,
      studentsAttemptedCount: row.students_attempted_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      examKind: 'public' as const,
      availability_status: getStudentExamAvailability(courseLevelExamAvailabilityInput(row as any)),
    };
  }

  private static serializeTeacherCourseExam(row: Record<string, unknown>) {
    return {
      id: row.id,
      title: row.title,
      courseId: row.course_id,
      courseTitle: row.course_title,
      courseName: row.course_title,
      durationMinutes: row.duration_minutes ?? null,
      durationUnlimited: isDurationUnlimited(row.duration_minutes as number | null),
      questionsCount: row.questions_count,
      configuredQuestionsCount: row.questions_count,
      actualQuestionsCount: row.actual_questions_count,
      questionDisplayMode: row.question_display_mode || 'ordered',
      answersReleaseMode: row.answers_release_mode,
      availableFrom: row.available_from,
      showAnswersAfterHours: row.show_answers_after_hours,
      isVisibleToStudents: row.is_visible_to_students,
      visibilityEndDate: row.visibility_end_date,
      showAnswersImmediately: row.show_answers_immediately,
      answersVisibleAt: row.answers_visible_at,
      isActive: row.is_active,
      attemptLimit: row.attempt_limit,
      pointsEnabled: row.points_enabled !== false,
      pointsAttemptMode: normalizeCourseExamPointsAttemptMode(row.points_attempt_mode),
      points_enabled: row.points_enabled !== false,
      points_attempt_mode: normalizeCourseExamPointsAttemptMode(row.points_attempt_mode),
      allowUnansweredCompletion: row.allow_unanswered_completion === true,
      allow_unanswered_completion: row.allow_unanswered_completion === true,
      timingMode: row.timing_mode ?? null,
      timing_mode: row.timing_mode ?? null,
      audienceType: row.audience_type || 'all',
      audience_type: row.audience_type || 'all',
      submissionsCount: row.submissions_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      examKind: 'course_level' as const,
    };
  }

  static async getExamById(examId: number, requester: RequestUser) {
    const examRes = await pool.query(
      `SELECT e.*,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
              c.title AS course_title,
              g.name AS grade_name,
              COALESCE(e.exam_scope, 'course') AS exam_scope
       FROM course_level_exams e
       LEFT JOIN courses c ON e.course_id = c.id
       LEFT JOIN grades g ON e.grade_id = g.id
       WHERE e.id = $1`,
      [examId],
    );

    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }

    const exam = examRes.rows[0];
    if (requester.role === 'teacher' && exam.teacher_id !== requester.id) {
      throw new HttpError(403, 'You are not allowed to view this exam');
    }

    return this.enrichExamAudienceFields(exam);
  }

  static async updateExam(
    examId: number,
    requester: RequestUser,
    input: UpdateCourseLevelExamInput,
  ) {
    // Verify exam exists and requester owns it
    const examRes = await pool.query(
      `SELECT e.*,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
              COALESCE(e.exam_scope, 'course') AS exam_scope
       FROM course_level_exams e
       LEFT JOIN courses c ON e.course_id = c.id
       WHERE e.id = $1`,
      [examId],
    );

    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }

    const exam = examRes.rows[0];
    if (requester.role === 'teacher' && exam.teacher_id !== requester.id) {
      throw new HttpError(403, 'You are not allowed to update this exam');
    }

    // Validate conditional fields
    const isVisibleToStudents =
      input.isVisibleToStudents !== undefined
        ? input.isVisibleToStudents
        : exam.is_visible_to_students;

    const showAnswersImmediately =
      input.showAnswersImmediately !== undefined
        ? input.showAnswersImmediately
        : exam.show_answers_immediately;
    const answersVisibleAt =
      input.answersVisibleAt !== undefined ? input.answersVisibleAt : exam.answers_visible_at;
    const answersReleaseMode = normalizeAnswersReleaseMode(
      input.answersReleaseMode ?? exam.answers_release_mode,
      inferAnswersReleaseMode({
        showAnswersImmediately,
        answersVisibleAt,
        showAnswersAfterHours: input.showAnswersAfterHours ?? exam.show_answers_after_hours,
      }),
    );

    if (answersReleaseMode === 'scheduled' && !answersVisibleAt) {
      throw new HttpError(400, 'answersVisibleAt is required when answers are scheduled');
    }

    if (
      input.durationMinutes !== undefined &&
      input.durationMinutes != null &&
      input.durationMinutes < 0
    ) {
      throw new HttpError(400, 'durationMinutes must be greater than 0, or null/0 for unlimited');
    }
    if (input.questionsCount !== undefined && input.questionsCount <= 0) {
      throw new HttpError(400, 'questionsCount must be greater than 0');
    }
    if (
      input.attemptLimit !== undefined &&
      input.attemptLimit !== null &&
      input.attemptLimit <= 0
    ) {
      throw new HttpError(400, 'attemptLimit must be greater than 0 if provided');
    }

    const nextTimingMode =
      input.timingMode !== undefined
        ? normalizeTimingMode(input.timingMode)
        : normalizeTimingMode(exam.timing_mode);
    const nextAvailableFrom =
      input.availableFrom !== undefined ? input.availableFrom : exam.available_from;
    const nextVisibilityEnd =
      input.visibilityEndDate !== undefined ? input.visibilityEndDate : exam.visibility_end_date;
    const nextDuration =
      input.durationMinutes !== undefined
        ? normalizeDurationMinutes(input.durationMinutes)
        : normalizeDurationMinutes(exam.duration_minutes);

    const scheduleCheck = validateFixedExamSchedule({
      timingMode: nextTimingMode,
      availableFrom: nextAvailableFrom,
      visibilityEndDate: nextVisibilityEnd,
    });
    if (!scheduleCheck.ok) {
      throw new HttpError(400, scheduleCheck.message);
    }
    if (nextTimingMode === 'relative' && nextDuration == null) {
      throw new HttpError(400, 'يجب تحديد مدة الامتحان بالدقائق عند اختيار نظام المدة النسبية');
    }

    // Build update query dynamically
    const updates: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (input.title !== undefined) {
      updates.push(`title = $${paramIndex++}`);
      values.push(input.title.trim());
    }
    if (input.description !== undefined) {
      updates.push(`description = $${paramIndex++}`);
      values.push(input.description == null ? null : String(input.description).trim() || null);
    }
    if (input.gradeId !== undefined) {
      if (String(exam.exam_scope || 'course') !== 'public') {
        throw new HttpError(400, 'gradeId can only be updated on public exams');
      }
      const nextGradeId = Number(input.gradeId);
      if (!Number.isInteger(nextGradeId) || nextGradeId <= 0) {
        throw new HttpError(400, 'gradeId must be a valid positive integer');
      }
      if (requester.role === 'teacher') {
        await this.assertTeacherCanUseGrade(requester.id, nextGradeId);
      }
      updates.push(`grade_id = $${paramIndex++}`);
      values.push(nextGradeId);
    }
    if (input.durationMinutes !== undefined) {
      updates.push(`duration_minutes = $${paramIndex++}`);
      values.push(normalizeDurationMinutes(input.durationMinutes));
    }
    if (input.questionsCount !== undefined) {
      updates.push(`questions_count = $${paramIndex++}`);
      values.push(input.questionsCount);
    }
    if (input.isVisibleToStudents !== undefined) {
      updates.push(`is_visible_to_students = $${paramIndex++}`);
      values.push(input.isVisibleToStudents);
    }
    if (input.visibilityEndDate !== undefined) {
      updates.push(`visibility_end_date = $${paramIndex++}`);
      values.push(input.visibilityEndDate);
    }
    if (input.availableFrom !== undefined) {
      updates.push(`available_from = $${paramIndex++}`);
      values.push(input.availableFrom);
    }
    if (input.showAnswersImmediately !== undefined) {
      updates.push(`show_answers_immediately = $${paramIndex++}`);
      values.push(input.showAnswersImmediately);
    }
    if (input.answersVisibleAt !== undefined) {
      updates.push(`answers_visible_at = $${paramIndex++}`);
      values.push(input.answersVisibleAt);
    }
    if (input.answersReleaseMode !== undefined) {
      updates.push(`answers_release_mode = $${paramIndex++}`);
      values.push(normalizeAnswersReleaseMode(input.answersReleaseMode));
    }
    if (input.showAnswersAfterHours !== undefined) {
      updates.push(`show_answers_after_hours = $${paramIndex++}`);
      values.push(input.showAnswersAfterHours ?? 0);
    }
    if (input.questionDisplayMode !== undefined) {
      updates.push(`question_display_mode = $${paramIndex++}`);
      values.push(normalizeQuestionDisplayMode(input.questionDisplayMode));
    }
    if (input.isActive !== undefined) {
      updates.push(`is_active = $${paramIndex++}`);
      values.push(input.isActive);
    }
    if (input.attemptLimit !== undefined) {
      updates.push(`attempt_limit = $${paramIndex++}`);
      values.push(input.attemptLimit);
    }
    if (input.pointsEnabled !== undefined) {
      updates.push(`points_enabled = $${paramIndex++}`);
      values.push(!!input.pointsEnabled);
    }
    if (input.pointsAttemptMode !== undefined) {
      updates.push(`points_attempt_mode = $${paramIndex++}`);
      values.push(normalizeCourseExamPointsAttemptMode(input.pointsAttemptMode));
    }
    if (input.allowUnansweredCompletion !== undefined) {
      updates.push(`allow_unanswered_completion = $${paramIndex++}`);
      values.push(!!input.allowUnansweredCompletion);
    }
    if (input.timingMode !== undefined) {
      updates.push(`timing_mode = $${paramIndex++}`);
      values.push(normalizeTimingMode(input.timingMode));
    }

    const audienceRequested =
      input.audienceType !== undefined || input.groupIds !== undefined;

    let updatedExam = exam;
    if (updates.length > 0) {
      // Do not rewrite in-progress attempt_expire_at when settings change.
    updates.push(`updated_at = NOW()`);
    values.push(examId);

    const query = `UPDATE course_level_exams 
                   SET ${updates.join(', ')} 
                   WHERE id = $${paramIndex} 
                   RETURNING *`;

    const result = await pool.query(query, values);
      updatedExam = result.rows[0];
    } else if (!audienceRequested) {
      return await this.enrichExamAudienceFields(exam);
    }

    if (audienceRequested) {
      if (String(exam.exam_scope || 'course') === 'public') {
        throw new HttpError(400, 'تقييد المجموعات متاح فقط لامتحانات الكورس');
      }
      const teacherId = Number(exam.teacher_id);
      const audienceType =
        input.audienceType !== undefined
          ? input.audienceType === 'groups'
            ? 'groups'
            : 'all'
          : Array.isArray(input.groupIds) && input.groupIds.length > 0
            ? 'groups'
            : 'all';
      const audience = await CourseGroupAccessService.setExamAudience(
        examId,
        teacherId,
        audienceType,
        Array.isArray(input.groupIds) ? input.groupIds : [],
      );
      updatedExam = {
        ...updatedExam,
        audience_type: audience.audience_type,
        group_ids: audience.group_ids,
      };
    } else {
      updatedExam = await this.enrichExamAudienceFields(updatedExam);
    }

    const pointsPolicyChanged =
      input.pointsEnabled !== undefined || input.pointsAttemptMode !== undefined;
    if (pointsPolicyChanged) {
      try {
        const recalc = await TeacherPointsService.recalculateCourseExamPointsForExam(
          Number(examId),
        );
        (updatedExam as any).pointsRecalculation = recalc;
        (updatedExam as any).points_recalculation = recalc;
      } catch (error) {
        console.error('Error recalculating course exam points after settings change:', error);
        (updatedExam as any).pointsRecalculationError =
          error instanceof Error ? error.message : String(error);
      }
    }

    return updatedExam;
  }

  private static async enrichExamAudienceFields<T extends Record<string, any>>(exam: T) {
    const examId = Number(exam.id);
    const groupIds = Number.isInteger(examId) && examId > 0
      ? await CourseGroupAccessService.getExamGroupIds(examId)
      : [];
    return {
      ...exam,
      timing_mode: exam.timing_mode ?? null,
      timingMode: exam.timing_mode ?? null,
      audience_type: exam.audience_type || 'all',
      audienceType: exam.audience_type || 'all',
      group_ids: groupIds,
      groupIds,
    };
  }

  static async deleteExam(examId: number, requester: RequestUser) {
    // Verify exam exists and requester owns it
    const examRes = await pool.query(
      `SELECT e.*,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
              COALESCE(e.exam_scope, 'course') AS exam_scope
       FROM course_level_exams e
       LEFT JOIN courses c ON e.course_id = c.id
       WHERE e.id = $1`,
      [examId],
    );

    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }

    const exam = examRes.rows[0];
    if (requester.role === 'teacher' && exam.teacher_id !== requester.id) {
      throw new HttpError(403, 'You are not allowed to delete this exam');
    }

    await pool.query('DELETE FROM course_level_exams WHERE id = $1', [examId]);
    return { message: 'Exam deleted successfully' };
  }

  // ========== Student Methods ==========

  /** Resolve attempt id from body or fall back to the student's active in_progress attempt. */
  static async resolveActiveAttemptId(
    examId: number,
    studentId: number,
    attemptId?: number | string | null,
  ): Promise<number> {
    await this.expireOverdueAttemptIfNeeded(examId, studentId);

    const parsed = attemptId != null && String(attemptId).trim() !== '' ? Number(attemptId) : NaN;
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }

    const activeRes = await pool.query(
      `SELECT id FROM course_level_exam_attempts
       WHERE exam_id = $1 AND student_id = $2 AND status = 'in_progress'
       ORDER BY started_at DESC
       LIMIT 1`,
      [examId, studentId],
    );

    if (activeRes.rowCount) {
      return Number(activeRes.rows[0].id);
    }

    const lastSubmitted = await pool.query(
      `SELECT id FROM course_level_exam_attempts
       WHERE exam_id = $1 AND student_id = $2 AND status = 'submitted'
       ORDER BY submitted_at DESC NULLS LAST, id DESC
       LIMIT 1`,
      [examId, studentId],
    );
    if (lastSubmitted.rowCount) {
      return Number(lastSubmitted.rows[0].id);
    }

    throw new HttpError(
      400,
      'attemptId is required, or start the exam first (POST /api/exams/:examId/start)',
    );
  }

  static parseAnswersFromRequestBody(
    body: unknown,
    options: { required?: boolean } = {},
  ): CourseExamAnswer[] {
    const { hasPayload, answers } = collectCourseExamAnswersFromBody(body);
    if (options.required && !hasPayload) {
      throw new HttpError(
        400,
        'answers required: send answers as array of { questionId, selectedAnswer }, or questionIds + selectedAnswers arrays, or answers as { "questionId": "A", ... }',
      );
    }
    const parsed: CourseExamAnswer[] = [];
    for (const item of answers) {
      const normalized = parseCourseExamAnswerItem(item);
      if (!normalized) {
        throw new HttpError(
          400,
          'Each answer must include selected option (selectedAnswer A/B/C/D or 0/1/2/3). Received: ' +
            JSON.stringify(item),
        );
      }
      parsed.push(normalized);
    }
    return parsed;
  }

  private static async loadSavedAnswersForStudent(attemptId: number): Promise<CourseExamAnswer[]> {
    const res = await pool.query(
      `SELECT question_id, selected_answer
       FROM course_level_exam_answers
       WHERE attempt_id = $1 AND selected_answer IS NOT NULL`,
      [attemptId],
    );
    return res.rows
      .map((row) =>
        parseCourseExamAnswerItem({
          questionId: row.question_id,
          selectedAnswer: row.selected_answer,
        }),
      )
      .filter((row): row is CourseExamAnswer => row != null);
  }

  private static async loadSavedEssayDrafts(attemptId: number): Promise<CourseExamAnswer[]> {
    const res = await pool.query(
      `SELECT a.question_id, a.answer_text, a.answer_images, a.ocr_text
       FROM course_level_exam_answers a
       JOIN course_level_exam_questions q ON q.id = a.question_id
       WHERE a.attempt_id = $1 AND q.type = 'ESSAY'`,
      [attemptId],
    );
    return res.rows.map((row) => ({
      questionId: Number(row.question_id),
      essay: true,
      selectedAnswer: null,
      answerText: row.answer_text,
      answerImages: Array.isArray(row.answer_images) ? row.answer_images : [],
      ocrText: row.ocr_text,
    }));
  }

  private static buildCorrectByQuestionId(questions: any[]): CourseCorrectByQuestionId {
    const correctByQuestionId: CourseCorrectByQuestionId = {};
    for (const q of questions) {
      correctByQuestionId[Number(q.id)] = normalizeCorrectAnswers(
        q.correct_answer,
        q.correct_answer_2,
      );
    }
    return correctByQuestionId;
  }

  private static formatQuestionCorrectAnswers(question: any) {
    const correctAnswers = normalizeCorrectAnswers(
      question?.correct_answer,
      question?.correct_answer_2,
    );
    return {
      correctAnswer: correctAnswers[0] ?? null,
      correctAnswer2: correctAnswers[1] ?? null,
      correctAnswers,
    };
  }

  /** مدة حل المحاولة من started_at إلى submitted_at (أو الآن إن كانت in_progress). */
  private static computeAttemptTiming(
    startedAt: Date | string | null | undefined,
    submittedAt: Date | string | null | undefined,
    options: { inProgress?: boolean; now?: Date } = {},
  ) {
    const toDate = (value: Date | string | null | undefined): Date | null => {
      if (value == null || value === '') return null;
      const d = value instanceof Date ? value : new Date(value);
      return Number.isNaN(d.getTime()) ? null : d;
    };

    const started = toDate(startedAt);
    const finished = toDate(submittedAt);
    const end =
      finished ?? (options.inProgress ? options.now ?? new Date() : null);

    let durationSeconds: number | null = null;
    if (started && end && end.getTime() >= started.getTime()) {
      durationSeconds = Math.floor((end.getTime() - started.getTime()) / 1000);
    }

    const formatHms = (totalSeconds: number | null): string | null => {
      if (totalSeconds == null || totalSeconds < 0) return null;
      const h = Math.floor(totalSeconds / 3600);
      const m = Math.floor((totalSeconds % 3600) / 60);
      const s = totalSeconds % 60;
      const pad = (n: number) => String(n).padStart(2, '0');
      return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
    };

    return {
      startedAt: started ? started.toISOString() : null,
      finishedAt: finished ? finished.toISOString() : null,
      durationSeconds,
      durationMinutes:
        durationSeconds == null ? null : Math.round((durationSeconds / 60) * 100) / 100,
      durationFormatted: formatHms(durationSeconds),
    };
  }

  private static async upsertAttemptAnswers(
    attemptId: number,
    answers: Array<{ questionId: number; selectedAnswer?: CourseExamLetter | null; essay?: boolean }>,
    correctByQuestionId?: CourseCorrectByQuestionId,
  ) {
    for (const answer of answers) {
      if (answer.essay) continue;
      const selected = answer.selectedAnswer
        ? String(answer.selectedAnswer).trim().toUpperCase()
        : '';
      const letter =
        selected === 'A' || selected === 'B' || selected === 'C' || selected === 'D'
          ? (selected as CourseExamLetter)
          : null;
      const correctSet = correctByQuestionId
        ? normalizeCorrectAnswers(correctByQuestionId[answer.questionId])
        : [];
      const isCorrect = isSelectedAnswerCorrect(letter, correctSet);
      await pool.query(
        `INSERT INTO course_level_exam_answers (
           attempt_id, question_id, selected_answer, is_correct
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (attempt_id, question_id) DO UPDATE SET
           selected_answer = EXCLUDED.selected_answer,
           is_correct = EXCLUDED.is_correct`,
        [attemptId, answer.questionId, letter, isCorrect],
      );
    }
  }

  private static async loadAttemptQuestions(exam: any, attempt: any, studentId: number) {
    const examId = Number(exam.id ?? exam.exam_id);
    const questionsRes = await pool.query(
      `SELECT * FROM course_level_exam_questions
       WHERE exam_id = $1
       ORDER BY created_at ASC, id ASC`,
      [examId],
    );
    const bankIds = questionsRes.rows.map((q) => Number(q.id));
    const resolved = resolveAttemptQuestionIds({
      bankQuestionIds: bankIds,
      storedIds: parseSelectedQuestionIds(attempt?.selected_question_ids),
      questionsCount: exam.questions_count,
      mode: exam.question_display_mode,
      seed: attemptQuestionSeed(
        examId,
        studentId,
        Number(attempt?.attempt_number || 1),
      ),
    });
    if (resolved.expanded && attempt?.id) {
      await pool.query(
        `UPDATE course_level_exam_attempts
         SET selected_question_ids = $1::int[]
         WHERE id = $2 AND status = 'in_progress'`,
        [resolved.questionIds, attempt.id],
      );
      attempt.selected_question_ids = resolved.questionIds;
    }
    const ordered = orderItemsByIds(questionsRes.rows, resolved.questionIds);
    return TeacherReadingPassagesService.attachPassagesByTeacherQuestionIds(ordered);
  }

  private static async buildStudentAttemptPayload(
    exam: any,
    attempt: any,
    studentId: number,
    resumed: boolean,
  ) {
    const questions = (await this.loadAttemptQuestions(exam, attempt, studentId)).map((q) =>
      this.mapCourseQuestionForStudent(q),
    );
    const savedAnswers = [
      ...(await this.loadSavedAnswersForStudent(attempt.id)),
      ...(await this.loadSavedEssayDrafts(attempt.id)),
    ];
    const timingMode = normalizeTimingMode(exam.timing_mode);
    return {
      attemptId: attempt.id,
      examId: exam.id,
      examTitle: exam.title,
      durationMinutes: exam.duration_minutes ?? null,
      durationUnlimited: isDurationUnlimited(exam.duration_minutes),
      questionsCount: questions.length,
      startedAt: attempt.started_at,
      attemptExpiresAt: attempt.attempt_expire_at ?? null,
      remainingSeconds: remainingSeconds(attempt.attempt_expire_at),
      timingMode,
      timing_mode: timingMode,
      scheduleStartAt: exam.available_from ?? null,
      scheduleEndAt: exam.visibility_end_date ?? null,
      schedule_start_at: exam.available_from ?? null,
      schedule_end_at: exam.visibility_end_date ?? null,
      serverNow: new Date().toISOString(),
      resumed,
      questions,
      savedAnswers,
    };
  }

  private static async finalizeInProgressAttempt(
    exam: any,
    attempt: any,
    studentId: number,
    submitted: CourseExamAnswer[],
    options: { timedOut?: boolean } = {},
  ) {
    const questions = await this.loadAttemptQuestions(exam, attempt, studentId);
    const saved = await this.loadSavedAnswersForStudent(attempt.id);
    const allowed = new Set(questions.map((q) => Number(q.id)));
    const merged = mergeSavedAndSubmittedAnswers(saved, submitted).filter((a) =>
      allowed.has(a.questionId),
    );
    const essayQuestions = questions.filter((q) => String(q.type || '').toUpperCase() === 'ESSAY');
    const essayIds = new Set(essayQuestions.map((q) => Number(q.id)));
    const objectiveQuestions = questions.filter((q) => !essayIds.has(Number(q.id)));
    const correctByQuestionId = this.buildCorrectByQuestionId(objectiveQuestions);
    const graded = gradeCourseAttemptAnswers({
      questionIds: objectiveQuestions.map((q) => Number(q.id)),
      correctByQuestionId,
      answers: merged.filter((answer) => !essayIds.has(answer.questionId)),
    });

    await this.upsertAttemptAnswers(
      attempt.id,
      graded.results.map((row) => ({
        questionId: row.questionId,
        selectedAnswer: row.selectedAnswer,
      })),
      correctByQuestionId,
    );
    await EssayReviewService.persistCourseDrafts(
      attempt.id,
      essayQuestions.map((q) => ({ id: Number(q.id) })),
      submitted.filter((answer) => answer.essay || essayIds.has(answer.questionId)),
    );
    const totals = await EssayReviewService.recomputeCourseAttempt(attempt.id);

    const lockedQuestionIds = questions.map((q) => Number(q.id)).filter((id) => id > 0);
    const finalized = await pool.query(
      `UPDATE course_level_exam_attempts
       SET status = 'submitted',
           submitted_at = NOW(),
           total_grade = $1,
           obtained_grade = $2,
           timed_out = $3,
           selected_question_ids = $4::int[]
       WHERE id = $5 AND status = 'in_progress'`,
      [totals.max, totals.obtained, !!options.timedOut, lockedQuestionIds, attempt.id],
    );
    if ((finalized.rowCount ?? 0) > 0) {
      try {
        const { onAttemptFinalized } = await import(
          '../modules/whatsapp/automations/parentsExamNotify/service.js'
        );
        await onAttemptFinalized(Number(exam.id), Number(studentId));
      } catch (err) {
        console.error('parents exam notify hook failed', err);
      }
    }

    const updated = await pool.query(`SELECT * FROM course_level_exam_attempts WHERE id = $1`, [
      attempt.id,
    ]);
    const stored = updated.rows[0] || attempt;
    const now = new Date();
    const releaseDecision = this.courseAnswerRelease(
      exam,
      { ...stored, submitted_at: stored.submitted_at ?? now },
      now,
    );
    const showAnswers = releaseDecision.release;

    if (essayQuestions.length) {
      await EssayReviewService.gradeCourseAttempt(attempt.id);
    }
    const finalTotals = essayQuestions.length
      ? await EssayReviewService.recomputeCourseAttempt(attempt.id)
      : totals;
    const refreshed = await pool.query(`SELECT * FROM course_level_exam_attempts WHERE id = $1`, [
      attempt.id,
    ]);
    const finalAttempt = refreshed.rows[0] || stored;

    // Same builder as attempt-report so submit and refresh never diverge.
    const wrongQuestions = showAnswers
      ? await this.fetchWrongQuestionsForAttempt(attempt.id)
      : [];

    await this.maybeAwardCourseExamScorePoints(
      exam,
      finalAttempt,
      studentId,
      finalTotals.obtained,
      finalTotals.max,
    );
    const essaySummary = essayQuestions.length
      ? await EssayReviewService.summarizeCourseEssays(attempt.id)
      : { essayQuestions: [], essayNotice: null };

    return {
      attemptId: finalAttempt.id,
      totalGrade: finalTotals.obtained,
      maxGrade: finalTotals.max,
      correctCount: graded.correctCount,
      wrongCount: wrongQuestions.length,
      timedOut: !!finalAttempt.timed_out || !!options.timedOut,
      showAnswers,
      releaseReason: releaseDecision.release ? releaseDecision.reason : '',
      answersVisibleAt: exam.answers_visible_at,
      wrongQuestions,
      essayQuestions: essaySummary.essayQuestions,
      essayNotice: essaySummary.essayNotice,
      startedAt: finalAttempt.started_at,
      submittedAt: finalAttempt.submitted_at ?? now.toISOString(),
    };
  }

  private static async maybeAwardCourseExamStartPoints(
    _exam: any,
    _attempt: any,
    _studentId: number,
  ) {
    // Exam points are score-only; start bonus removed.
    return;
  }

  private static async maybeAwardCourseExamScorePoints(
    exam: any,
    attempt: any,
    studentId: number,
    obtainedGrade: number,
    totalGrade: number,
    options: { syncExisting?: boolean } = {},
  ): Promise<{ awarded: boolean; points: number; reason?: string } | null> {
    try {
      if (!isCourseExamPointsEnabled(exam)) {
        return { awarded: false, points: 0, reason: 'exam_points_disabled' };
      }
      const teacherId =
        exam.teacher_id != null
          ? Number(exam.teacher_id)
          : await TeacherPointsService.resolveTeacherIdForCourse(Number(exam.course_id));
      if (!teacherId) return null;

      const mode = normalizeCourseExamPointsAttemptMode(exam.points_attempt_mode);
      const selected = await resolveCourseExamPointsAttempt({
        examId: Number(exam.id),
        studentId,
        mode,
      });
      // Prefer resolved attempt; fall back to the just-submitted attempt if needed.
      const scoringAttempt = selected ?? {
        id: Number(attempt.id),
        attempt_number: Number(attempt.attempt_number) || 1,
        obtained_grade: obtainedGrade,
        total_grade: totalGrade,
        submitted_at: null,
      };
      const scoreOpts = {
        studentId,
        teacherId,
        courseId: exam.course_id != null ? Number(exam.course_id) : null,
        preferredGradeId:
          exam.grade_id != null && Number.isFinite(Number(exam.grade_id))
            ? Number(exam.grade_id)
            : null,
        attemptId: Number(scoringAttempt.id),
        examId: Number(exam.id),
        isAssignment: false as const,
        examKind: 'course' as const,
        obtainedGrade: Math.max(0, Number(scoringAttempt.obtained_grade ?? obtainedGrade) || 0),
        totalGrade: Math.max(
          0,
          Number(scoringAttempt.total_grade ?? totalGrade) || 0,
        ),
        title: exam.title ?? null,
      };

      if (options.syncExisting) {
        return TeacherPointsService.syncExamOrAssignmentScore(scoreOpts);
      }

      // One record per student/exam: create on first award, update on later attempts.
      const awarded = await TeacherPointsService.awardExamOrAssignmentScore(scoreOpts);
      if (awarded.reason === 'duplicate') {
        return TeacherPointsService.syncExamOrAssignmentScore(scoreOpts);
      }
      if (!awarded.awarded && awarded.reason && awarded.reason !== 'zero_points') {
        console.warn('Course exam score points not awarded', {
          examId: Number(exam.id),
          studentId,
          attemptId: Number(scoringAttempt.id),
          reason: awarded.reason,
          obtainedGrade: scoreOpts.obtainedGrade,
        });
      }
      return awarded;
    } catch (error) {
      console.error('Error awarding course exam score points:', error);
      return null;
    }
  }

  static async syncStoredCourseAttemptPoints(
    attemptId: number,
    obtainedGrade: number,
    totalGrade: number,
  ) {
    const res = await pool.query(
      `SELECT a.id, a.student_id, e.id AS exam_id, e.title, e.course_id,
              e.points_enabled, e.points_attempt_mode,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id
       FROM course_level_exam_attempts a
       JOIN course_level_exams e ON e.id = a.exam_id
       LEFT JOIN courses c ON c.id = e.course_id
       WHERE a.id = $1`,
      [attemptId],
    );
    if (!res.rowCount) return null;
    const row = res.rows[0];
    return this.maybeAwardCourseExamScorePoints(
      {
        id: row.exam_id,
        course_id: row.course_id,
        teacher_id: row.teacher_id,
        title: row.title,
        points_enabled: row.points_enabled,
        points_attempt_mode: row.points_attempt_mode,
      },
      { id: attemptId },
      Number(row.student_id),
      obtainedGrade,
      totalGrade,
      { syncExisting: true },
    );
  }

  /**
   * After a question row is deleted (answers already CASCADE-removed):
   * recompute every submitted attempt from remaining answers/questions and sync points.
   */
  static async regradeExamAttemptsAfterQuestionRemoved(opts: {
    examId: number;
    deletedQuestionId: number;
    client?: import('pg').PoolClient;
  }): Promise<{
    examId: number;
    deletedQuestionId: number;
    attemptsReviewed: number;
    attemptsUpdated: number;
    pointsSynced: number;
  }> {
    const db = opts.client ?? pool;
    const examRes = await db.query(
      `SELECT e.id, e.title, e.course_id, e.questions_count,
              COALESCE(e.exam_scope, 'course') AS exam_scope,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id
       FROM course_level_exams e
       LEFT JOIN courses c ON c.id = e.course_id
       WHERE e.id = $1`,
      [opts.examId],
    );
    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }
    const exam = examRes.rows[0];

    const remainingRes = await db.query<{ id: number; type: string | null; points: string | null }>(
      `SELECT id, type, points FROM course_level_exam_questions WHERE exam_id = $1 ORDER BY id`,
      [opts.examId],
    );
    const questionWeights = remainingRes.rows.map((r) => ({
      questionId: Number(r.id),
      essay: String(r.type || '').toUpperCase() === 'ESSAY',
      points: r.points == null ? 1 : Number(r.points),
    }));
    const remainingExamQuestionIds = questionWeights.map((r) => r.questionId);

    // Keep questions_count from exceeding the bank size after deletes
    if (
      exam.questions_count != null &&
      Number(exam.questions_count) > remainingExamQuestionIds.length
    ) {
      try {
        await db.query(
          `UPDATE course_level_exams SET questions_count = $1, updated_at = NOW() WHERE id = $2`,
          [remainingExamQuestionIds.length, opts.examId],
        );
      } catch {
        await db.query(`UPDATE course_level_exams SET questions_count = $1 WHERE id = $2`, [
          remainingExamQuestionIds.length,
          opts.examId,
        ]);
      }
    }

    const attemptsRes = await db.query(
      `SELECT id, student_id, obtained_grade, total_grade, selected_question_ids, status
       FROM course_level_exam_attempts
       WHERE exam_id = $1`,
      [opts.examId],
    );

    const { recomputeCourseAttemptAfterQuestionDelete } = await import(
      './examQuestionDeleteRegrade.js'
    );

    let attemptsUpdated = 0;
    let pointsSynced = 0;
    let attemptsReviewed = 0;

    for (const attempt of attemptsRes.rows) {
      const attemptId = Number(attempt.id);
      const selected = attempt.selected_question_ids;

      // Always strip deleted id from in-progress / submitted selected sets
      const answersRes = await db.query<{
        question_id: number;
        is_correct: boolean;
        final_score: string | null;
      }>(
        `SELECT question_id, is_correct, final_score FROM course_level_exam_answers WHERE attempt_id = $1`,
        [attemptId],
      );
      const recomputed = recomputeCourseAttemptAfterQuestionDelete({
        deletedQuestionId: opts.deletedQuestionId,
        selectedQuestionIds: selected,
        remainingExamQuestionIds,
        questionWeights,
        remainingAnswers: answersRes.rows.map((a) => ({
          questionId: Number(a.question_id),
          isCorrect: !!a.is_correct,
          finalScore: a.final_score == null ? null : Number(a.final_score),
        })),
      });

      if (attempt.status === 'in_progress') {
        if (recomputed.nextSelectedIds) {
          await db.query(
            `UPDATE course_level_exam_attempts
             SET selected_question_ids = $1::int[]
             WHERE id = $2`,
            [recomputed.nextSelectedIds, attemptId],
          );
        }
        continue;
      }

      if (attempt.status !== 'submitted') continue;
      attemptsReviewed += 1;

      const prevObtained = Number(attempt.obtained_grade ?? 0);
      const prevTotal = Number(attempt.total_grade ?? 0);
      const selectedChanged =
        JSON.stringify(parseSelectedQuestionIds(selected) ?? null) !==
        JSON.stringify(recomputed.nextSelectedIds);

      if (
        prevObtained !== recomputed.obtained ||
        prevTotal !== recomputed.total ||
        selectedChanged
      ) {
        await db.query(
          `UPDATE course_level_exam_attempts
           SET obtained_grade = $1,
               total_grade = $2,
               selected_question_ids = CASE
                 WHEN $3::boolean THEN $4::int[]
                 ELSE selected_question_ids
               END
           WHERE id = $5 AND status = 'submitted'`,
          [
            recomputed.obtained,
            recomputed.total,
            recomputed.nextSelectedIds != null,
            recomputed.nextSelectedIds ?? [],
            attemptId,
          ],
        );
        attemptsUpdated += 1;
      }

      await this.maybeAwardCourseExamScorePoints(
        {
          id: opts.examId,
          course_id: exam.course_id,
          teacher_id: exam.teacher_id,
          title: exam.title,
        },
        { id: attemptId },
        Number(attempt.student_id),
        recomputed.obtained,
        recomputed.total || recomputed.obtained,
        { syncExisting: true },
      );
      pointsSynced += 1;
    }

    return {
      examId: opts.examId,
      deletedQuestionId: opts.deletedQuestionId,
      attemptsReviewed,
      attemptsUpdated,
      pointsSynced,
    };
  }

  /**
   * إعادة احتساب كل محاولات امتحان الكورس من الأسئلة المتبقية حاليًا
   * (للامتحانات القديمة التي حُذفت أسئلتها قبل آلية الحذف الجديدة).
   * يحدّث الدرجات ويزامِن نقاط EXAM_SCORE (خصم الزيادة إن وُجدت).
   *
   * قاعدة التكافؤ: كل الطلاب على نفس الامتحان يُقيَّمون بنفس الأسئلة المتبقية
   * (مثلًا بعد حذف سؤالين من 20 → الجميع من 18، وتُخصم درجات السؤالين المحذوفين).
   */
  static async recalculateResultsFromRemainingQuestions(examId: number): Promise<{
    examId: number;
    remainingQuestions: number;
    attemptsReviewed: number;
    attemptsUpdated: number;
    pointsSynced: number;
    pointsAdjustedDown: number;
  }> {
    const examRes = await pool.query(
      `SELECT e.id, e.title, e.course_id, e.questions_count,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id
       FROM course_level_exams e
       LEFT JOIN courses c ON c.id = e.course_id
       WHERE e.id = $1`,
      [examId],
    );
    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }
    const exam = examRes.rows[0];

    const remainingRes = await pool.query<{ id: number; type: string | null; points: string | null }>(
      `SELECT id, type, points FROM course_level_exam_questions WHERE exam_id = $1 ORDER BY id`,
      [examId],
    );
    const questionWeights = remainingRes.rows.map((r) => ({
      questionId: Number(r.id),
      essay: String(r.type || '').toUpperCase() === 'ESSAY',
      points: r.points == null ? 1 : Number(r.points),
    }));
    const remainingExamQuestionIds = questionWeights.map((r) => r.questionId);
    const remainingSet = new Set(remainingExamQuestionIds);

    if (
      exam.questions_count != null &&
      Number(exam.questions_count) > remainingExamQuestionIds.length
    ) {
      try {
        await pool.query(
          `UPDATE course_level_exams SET questions_count = $1, updated_at = NOW() WHERE id = $2`,
          [remainingExamQuestionIds.length, examId],
        );
      } catch {
        await pool.query(`UPDATE course_level_exams SET questions_count = $1 WHERE id = $2`, [
          remainingExamQuestionIds.length,
          examId,
        ]);
      }
    }

    const { recomputeCourseAttemptFromRemainingQuestions } = await import(
      './examQuestionDeleteRegrade.js'
    );

    const attemptsRes = await pool.query(
      `SELECT id, student_id, obtained_grade, total_grade, selected_question_ids, status
       FROM course_level_exam_attempts
       WHERE exam_id = $1 AND status = 'submitted'`,
      [examId],
    );

    let attemptsUpdated = 0;
    let pointsSynced = 0;
    let pointsAdjustedDown = 0;

    for (const attempt of attemptsRes.rows) {
      const attemptId = Number(attempt.id);
      const answersRes = await pool.query<{
        question_id: number;
        is_correct: boolean;
        final_score: string | null;
      }>(
        `SELECT question_id, is_correct, final_score FROM course_level_exam_answers WHERE attempt_id = $1`,
        [attemptId],
      );

      // Drop orphan answers pointing at deleted questions (safety if CASCADE missed)
      const orphanIds = answersRes.rows
        .map((a) => Number(a.question_id))
        .filter((id) => !remainingSet.has(id));
      if (orphanIds.length) {
        await pool.query(
          `DELETE FROM course_level_exam_answers
           WHERE attempt_id = $1 AND question_id = ANY($2::int[])`,
          [attemptId, orphanIds],
        );
      }

      const liveAnswers = answersRes.rows.filter((a) => remainingSet.has(Number(a.question_id)));

      const selected = parseSelectedQuestionIds(attempt.selected_question_ids);
      // Full-exam attempts (no selection / selection covered the whole old bank):
      // force denominator = remaining questions so everyone is graded out of the same max.
      const treatAsFullExam =
        !selected ||
        selected.length >= remainingExamQuestionIds.length ||
        (Number(attempt.total_grade) > remainingExamQuestionIds.length &&
          remainingExamQuestionIds.length > 0);

      const recomputed = recomputeCourseAttemptFromRemainingQuestions({
        selectedQuestionIds: treatAsFullExam ? null : selected,
        remainingExamQuestionIds,
        remainingAnswers: liveAnswers.map((a) => ({
          questionId: Number(a.question_id),
          isCorrect: !!a.is_correct,
          finalScore: a.final_score == null ? null : Number(a.final_score),
        })),
        questionWeights,
      });

      // Always persist cleaned selected ids for full-exam fairness
      const nextSelected =
        treatAsFullExam && remainingExamQuestionIds.length
          ? remainingExamQuestionIds
          : recomputed.nextSelectedIds;

      const prevObtained = Number(attempt.obtained_grade ?? 0);
      const prevTotal = Number(attempt.total_grade ?? 0);
      const selectedDirty =
        selected != null && selected.some((id) => !remainingSet.has(id));

      if (
        prevObtained !== recomputed.obtained ||
        prevTotal !== recomputed.total ||
        selectedDirty
      ) {
        await pool.query(
          `UPDATE course_level_exam_attempts
           SET obtained_grade = $1,
               total_grade = $2,
               selected_question_ids = $3::int[]
           WHERE id = $4 AND status = 'submitted'`,
          [
            recomputed.obtained,
            recomputed.total,
            nextSelected ?? remainingExamQuestionIds,
            attemptId,
          ],
        );
        attemptsUpdated += 1;
      }

      const pointsResult = await this.maybeAwardCourseExamScorePoints(
        {
          id: examId,
          course_id: exam.course_id,
          teacher_id: exam.teacher_id,
          title: exam.title,
        },
        { id: attemptId },
        Number(attempt.student_id),
        recomputed.obtained,
        recomputed.total || recomputed.obtained,
        { syncExisting: true },
      );
      pointsSynced += 1;
      if (pointsResult && pointsResult.reason === 'adjusted_down') {
        pointsAdjustedDown += 1;
      }
    }

    return {
      examId,
      remainingQuestions: remainingExamQuestionIds.length,
      attemptsReviewed: attemptsRes.rowCount ?? 0,
      attemptsUpdated,
      pointsSynced,
      pointsAdjustedDown,
    };
  }

  /**
   * Backfill: find course/public exams where submitted attempts still use a higher
   * max total than remaining questions (legacy deletes), and recalculate + sync points.
   */
  static async backfillStaleResultsAfterQuestionDeletes(): Promise<{
    examsScanned: number;
    examsFixed: number;
    attemptsUpdated: number;
    pointsSynced: number;
  }> {
    const staleRes = await pool.query<{ exam_id: number }>(
      `SELECT DISTINCT a.exam_id
       FROM course_level_exam_attempts a
       WHERE a.status = 'submitted'
         AND (
           a.total_grade IS DISTINCT FROM (
             SELECT COALESCE(SUM(CASE WHEN q.type = 'ESSAY' THEN COALESCE(q.points, 1) ELSE 1 END), 0)
             FROM course_level_exam_questions q
             WHERE q.exam_id = a.exam_id
           )
           OR a.obtained_grade IS DISTINCT FROM (
             SELECT COALESCE(SUM(
               CASE
                 WHEN q.type = 'ESSAY' THEN COALESCE(ans.final_score, 0)
                 WHEN ans.is_correct THEN 1
                 ELSE 0
               END
             ), 0)
             FROM course_level_exam_answers ans
             JOIN course_level_exam_questions q ON q.id = ans.question_id
             WHERE ans.attempt_id = a.id AND q.exam_id = a.exam_id
           )
         )`,
    );

    let examsFixed = 0;
    let attemptsUpdated = 0;
    let pointsSynced = 0;

    for (const row of staleRes.rows) {
      const result = await this.recalculateResultsFromRemainingQuestions(Number(row.exam_id));
      if (result.attemptsUpdated > 0 || result.pointsAdjustedDown > 0) {
        examsFixed += 1;
      }
      attemptsUpdated += result.attemptsUpdated;
      pointsSynced += result.pointsSynced;
    }

    return {
      examsScanned: staleRes.rowCount ?? 0,
      examsFixed,
      attemptsUpdated,
      pointsSynced,
    };
  }

  /**
   * Regrade all submitted attempts that include this question after correct answers change.
   * Updates is_correct, attempt obtained_grade, and syncs EXAM_SCORE points (idempotent).
   */
  static async regradeSubmittedAttemptsForQuestion(questionId: number) {
    const questionRes = await pool.query(
      `SELECT q.id, q.exam_id, q.correct_answer, q.correct_answer_2,
              e.id AS exam_row_id, e.title, e.course_id, e.grade_id, e.questions_count,
              e.question_display_mode,
              COALESCE(e.exam_scope, 'course') AS exam_scope,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id
       FROM course_level_exam_questions q
       JOIN course_level_exams e ON e.id = q.exam_id
       LEFT JOIN courses c ON c.id = e.course_id
       WHERE q.id = $1`,
      [questionId],
    );
    if (!questionRes.rowCount) {
      throw new HttpError(404, 'Question not found');
    }
    const question = questionRes.rows[0];
    const examId = Number(question.exam_id);
    const correctAnswers = normalizeCorrectAnswers(
      question.correct_answer,
      question.correct_answer_2,
    );

    const answersRes = await pool.query(
      `SELECT a.id AS answer_id, a.attempt_id, a.selected_answer, a.is_correct,
              att.student_id, att.obtained_grade, att.total_grade, att.status,
              att.selected_question_ids, att.attempt_number
       FROM course_level_exam_answers a
       JOIN course_level_exam_attempts att ON att.id = a.attempt_id
       WHERE a.question_id = $1
         AND att.status = 'submitted'`,
      [questionId],
    );

    let updatedAnswers = 0;
    let updatedAttempts = 0;
    let pointsSynced = 0;

    for (const row of answersRes.rows) {
      const selected = row.selected_answer
        ? String(row.selected_answer).trim().toUpperCase()
        : null;
      const wasCorrect = !!row.is_correct;
      const nowCorrect = isSelectedAnswerCorrect(selected, correctAnswers);

      if (wasCorrect !== nowCorrect) {
        await pool.query(
          `UPDATE course_level_exam_answers SET is_correct = $1 WHERE id = $2`,
          [nowCorrect, row.answer_id],
        );
        updatedAnswers += 1;
      }

      // Recalculate attempt score from all answers that belong to this attempt's question set
      const attemptId = Number(row.attempt_id);
      const scoreRes = await pool.query(
        `SELECT COALESCE(SUM(
            CASE
              WHEN q.type = 'ESSAY' THEN COALESCE(a.final_score, 0)
              WHEN a.is_correct THEN 1
              ELSE 0
            END
          ), 0) AS obtained
         FROM course_level_exam_answers a
         JOIN course_level_exam_questions q ON q.id = a.question_id
         WHERE a.attempt_id = $1`,
        [attemptId],
      );
      const newObtained = Number(scoreRes.rows[0]?.obtained ?? 0);
      const prevObtained = Number(row.obtained_grade ?? 0);
      const totalGrade =
        row.total_grade != null
          ? Number(row.total_grade)
          : Number(
              (
                await pool.query(
                  `SELECT COUNT(*)::int AS cnt FROM course_level_exam_answers WHERE attempt_id = $1`,
                  [attemptId],
                )
              ).rows[0]?.cnt ?? 0,
            );

      if (prevObtained !== newObtained || Number(row.total_grade ?? -1) !== totalGrade) {
        await pool.query(
          `UPDATE course_level_exam_attempts
           SET obtained_grade = $1, total_grade = COALESCE(total_grade, $2)
           WHERE id = $3 AND status = 'submitted'`,
          [newObtained, totalGrade, attemptId],
        );
        updatedAttempts += 1;
      }

      await this.maybeAwardCourseExamScorePoints(
        {
          id: examId,
          course_id: question.course_id,
          teacher_id: question.teacher_id,
          title: question.title,
        },
        { id: attemptId },
        Number(row.student_id),
        newObtained,
        totalGrade || newObtained,
        { syncExisting: true },
      );
      pointsSynced += 1;
    }

    return {
      questionId,
      examId,
      correctAnswers,
      answersReviewed: answersRes.rowCount ?? 0,
      answersUpdated: updatedAnswers,
      attemptsUpdated: updatedAttempts,
      pointsSynced,
    };
  }

  static async expireOverdueAttemptsForExam(examId: number) {
    const res = await pool.query(
      `SELECT student_id
       FROM course_level_exam_attempts
       WHERE exam_id = $1
         AND status = 'in_progress'
         AND attempt_expire_at IS NOT NULL
         AND attempt_expire_at <= NOW()`,
      [examId],
    );
    for (const row of res.rows) {
      await this.expireOverdueAttemptIfNeeded(examId, Number(row.student_id));
    }
  }

  private static async expireOverdueAttemptIfNeeded(examId: number, studentId: number) {
    const res = await pool.query(
      `SELECT a.*, e.title, e.duration_minutes, e.questions_count, e.question_display_mode,
              e.show_answers_immediately, e.answers_visible_at, e.answers_release_mode,
              e.show_answers_after_hours, e.visibility_end_date, e.course_id,
              e.grade_id, COALESCE(e.exam_scope, 'course') AS exam_scope,
              e.points_enabled, e.points_attempt_mode,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
              e.id as exam_row_id
       FROM course_level_exam_attempts a
       JOIN course_level_exams e ON e.id = a.exam_id
       LEFT JOIN courses c ON c.id = e.course_id
       WHERE a.exam_id = $1 AND a.student_id = $2 AND a.status = 'in_progress'
       ORDER BY a.started_at DESC
       LIMIT 1`,
      [examId, studentId],
    );
    if (!res.rowCount) return null;
    const row = res.rows[0];
    if (!isAttemptExpired(row.attempt_expire_at)) return null;
    const exam = { ...row, id: row.exam_id };
    return this.finalizeInProgressAttempt(exam, row, studentId, [], { timedOut: true });
  }

  /** طالب مشترك في الكورس (مجاني أو مدفوع) — المحتوى مش مفتوح بدون enrollment */
  private static async assertStudentCanAccessCourse(courseId: number, studentId: number) {
    const access = await CourseAccessService.checkStudentAccess(studentId, courseId);
    if (!access.hasAccess) {
      throw new HttpError(403, access.message || 'You are not enrolled in this course');
    }
  }

  private static isPublicExam(exam: { exam_scope?: string | null }): boolean {
    return String(exam?.exam_scope || 'course') === 'public';
  }

  private static async assertTeacherCanUseGrade(teacherId: number, gradeId: number) {
    const tg = await pool.query(
      `SELECT 1 FROM teacher_grades WHERE teacher_id = $1 AND grade_id = $2 LIMIT 1`,
      [teacherId, gradeId],
    );
    if (tg.rowCount) return;

    const cg = await pool.query(
      `SELECT 1 FROM courses WHERE teacher_id = $1 AND grade_id = $2 LIMIT 1`,
      [teacherId, gradeId],
    );
    if (cg.rowCount) return;

    throw new HttpError(403, 'You are not allowed to create exams for this grade');
  }

  private static async assertTeacherOwnsExamRow(
    exam: { teacher_id?: number | null },
    requester: RequestUser,
  ) {
    if (requester.role === 'teacher' && Number(exam.teacher_id) !== requester.id) {
      throw new HttpError(403, 'You are not allowed to manage this exam');
    }
  }

  /** Course enrollment, or public exams of the student's own platform teacher and grade */
  static async assertStudentCanAccessExam(
    exam: {
      id?: number | null;
      exam_scope?: string | null;
      course_id?: number | null;
      grade_id?: number | null;
      teacher_id?: number | null;
      audience_type?: string | null;
    },
    studentId: number,
  ) {
    if (this.isPublicExam(exam)) {
      const gradeId = Number(exam.grade_id);
      if (!Number.isInteger(gradeId) || gradeId <= 0) {
        throw new HttpError(403, 'هذا الامتحان غير مخصص لصف دراسي صالح');
      }
      const gradeRes = await pool.query(
        `SELECT 1 FROM user_grades WHERE user_id = $1 AND grade_id = $2 LIMIT 1`,
        [studentId, gradeId],
      );
      if (!gradeRes.rowCount) {
        throw new HttpError(403, 'هذا الامتحان غير مخصص لصفك الدراسي');
      }

      let examTeacherId = exam.teacher_id != null ? Number(exam.teacher_id) : null;
      if ((!examTeacherId || examTeacherId <= 0) && exam.id != null) {
        const teacherRes = await pool.query<{ teacher_id: number | null }>(
          `SELECT teacher_id FROM course_level_exams WHERE id = $1`,
          [exam.id],
        );
        examTeacherId =
          teacherRes.rows[0]?.teacher_id != null ? Number(teacherRes.rows[0].teacher_id) : null;
      }
      const platformTeacherIds = await this.platformTeacherIdsForStudent(studentId);
      if (!examTeacherId || !platformTeacherIds.includes(examTeacherId)) {
        throw new HttpError(403, 'هذا الامتحان غير متاح على منصة مدرسك');
      }
      return;
    }

    const courseId = Number(exam.course_id);
    if (!Number.isInteger(courseId) || courseId <= 0) {
      throw new HttpError(403, 'You are not enrolled in this course');
    }
    await this.assertStudentCanAccessCourse(courseId, studentId);

    let audienceExam = exam;
    if (exam.audience_type == null && exam.id != null) {
      const audRes = await pool.query(
        `SELECT id, audience_type, teacher_id, course_id FROM course_level_exams WHERE id = $1`,
        [exam.id],
      );
      if (audRes.rowCount) {
        audienceExam = { ...exam, ...audRes.rows[0] };
      }
    }

    const groupCheck = await CourseGroupAccessService.checkStudentExamGroupAccess(
      audienceExam,
      studentId,
    );
    if (!groupCheck.allowed) {
      throw new HttpError(403, groupCheck.message || 'الامتحان غير متاح لمجموعتك');
    }
  }

  private static async assertCanManageExam(
    exam: {
      exam_scope?: string | null;
      course_id?: number | null;
      teacher_id?: number | null;
    },
    requester: RequestUser,
  ) {
    if (this.isPublicExam(exam)) {
      await this.assertTeacherOwnsExamRow(exam, requester);
      return;
    }
    await CourseAccessControl.assertCanManageCourse(requester, Number(exam.course_id));
  }

  private static async lateAccessRemainingMap(
    examIds: number[],
    studentId: number,
  ): Promise<Map<number, number>> {
    const map = new Map<number, number>();
    if (!examIds.length) return map;
    try {
      const res = await pool.query<{ exam_id: number; remaining_attempts: number }>(
        `SELECT exam_id, remaining_attempts
         FROM course_level_exam_late_access
         WHERE student_id = $1 AND exam_id = ANY($2::int[]) AND remaining_attempts > 0`,
        [studentId, examIds],
      );
      for (const row of res.rows) {
        map.set(Number(row.exam_id), Number(row.remaining_attempts));
      }
    } catch (err: any) {
      if (err?.code !== '42P01') throw err;
    }
    return map;
  }

  private static async getLateAccessRemaining(examId: number, studentId: number): Promise<number> {
    const map = await this.lateAccessRemainingMap([examId], studentId);
    return map.get(examId) ?? 0;
  }

  /** إيجاد الطالب بكوده أو موبايله أو رقمه، بشرط أن يصل لهذا الامتحان. */
  private static async resolveStudentForLateAccess(opts: {
    exam: {
      exam_scope?: string | null;
      course_id?: number | null;
      grade_id?: number | null;
    };
    studentId?: number | null;
    studentCode?: string | null;
  }): Promise<{ id: number; name: string | null; studentCode: string | null }> {
    const rawCode = String(opts.studentCode ?? '').trim();
    if (rawCode) {
      const code = normalizeStudentCodeInput(rawCode);
      if (!code) {
        throw new HttpError(400, 'كود الطالب غير صالح');
      }
      const byCode = await pool.query<{
        id: number;
        name: string | null;
        student_code: string | null;
        role: string;
      }>(
        `SELECT id, name, role, student_code
         FROM users
         WHERE role = 'student'
           AND (
             regexp_replace(COALESCE(student_code, ''), '[^0-9]', '', 'g') = $1
             OR ltrim(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), '0') = ltrim($1, '0')
             OR id::text = $1
           )
         LIMIT 20`,
        [code],
      );
      const allowed = [];
      for (const row of byCode.rows) {
        try {
          await this.assertStudentCanAccessExam(opts.exam, Number(row.id));
          allowed.push(row);
        } catch {
          // طالب موجود لكن غير مشترك في هذا الامتحان
        }
      }
      if (allowed.length > 1) {
        throw new HttpError(409, 'أكثر من طالب يطابق هذا الكود داخل الامتحان');
      }
      if (!allowed.length) {
        throw new HttpError(
          404,
          'لا يوجد طالب مشترك في هذا الامتحان بهذا الكود. استخدم كود الطالب أو رقم الموبايل',
        );
      }
      return {
        id: Number(allowed[0].id),
        name: allowed[0].name,
        studentCode: allowed[0].student_code,
      };
    }

    const studentId = Number(opts.studentId);
    if (!Number.isInteger(studentId) || studentId <= 0) {
      throw new HttpError(400, 'كود الطالب مطلوب');
    }
    const studentRes = await pool.query<{ id: number; name: string | null; role: string; student_code: string | null }>(
      `SELECT id, name, role, student_code FROM users WHERE id = $1`,
      [studentId],
    );
    if (!studentRes.rowCount || studentRes.rows[0].role !== 'student') {
      throw new HttpError(404, 'الطالب غير موجود');
    }
    return {
      id: Number(studentRes.rows[0].id),
      name: studentRes.rows[0].name,
      studentCode: studentRes.rows[0].student_code ?? null,
    };
  }

  /**
   * يسمح لطالب واحد بدخول امتحان شامل بعد انتهاء وقته،
   * وحتى لو كان امتحنه — محاولة إضافية لهذا الطالب فقط.
   * التحديد الأساسي بكود الطالب.
   */
  static async grantLateAccess(opts: {
    examId: number;
    studentId?: number | null;
    studentCode?: string | null;
    requester: RequestUser;
    extraAttempts?: number;
    note?: string | null;
  }) {
    const extraAttempts = Math.trunc(Number(opts.extraAttempts ?? 1));
    if (!Number.isInteger(extraAttempts) || extraAttempts < 1 || extraAttempts > 10) {
      throw new HttpError(400, 'extraAttempts يجب أن يكون بين 1 و 10');
    }

    const exam = await this.getExamById(opts.examId, opts.requester);
    await this.assertCanManageExam(exam, opts.requester);

    const student = await this.resolveStudentForLateAccess({
      exam,
      studentId: opts.studentId,
      studentCode: opts.studentCode,
    });
    await this.assertStudentCanAccessExam(exam, student.id);

    const note = opts.note?.trim() ? opts.note.trim().slice(0, 500) : null;
    let row;
    try {
      const inserted = await pool.query(
        `INSERT INTO course_level_exam_late_access
           (exam_id, student_id, granted_by, remaining_attempts, note, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (exam_id, student_id)
         DO UPDATE SET
           remaining_attempts = course_level_exam_late_access.remaining_attempts + EXCLUDED.remaining_attempts,
           granted_by = EXCLUDED.granted_by,
           note = COALESCE(EXCLUDED.note, course_level_exam_late_access.note),
           updated_at = NOW()
         RETURNING *`,
        [opts.examId, student.id, opts.requester.id, extraAttempts, note],
      );
      row = inserted.rows[0];
    } catch (err: any) {
      if (err?.code === '42P01') {
        throw new HttpError(503, 'جدول السماح المتأخر غير جاهز — شغّل المايجريشن');
      }
      throw err;
    }

    return {
      id: Number(row.id),
      examId: Number(row.exam_id),
      studentId: Number(row.student_id),
      studentCode: student.studentCode,
      studentName: student.name,
      remainingAttempts: Number(row.remaining_attempts),
      note: row.note ?? null,
      grantedBy: Number(row.granted_by),
      updatedAt: row.updated_at,
    };
  }

  static async listLateAccess(examId: number, requester: RequestUser) {
    const exam = await this.getExamById(examId, requester);
    await this.assertCanManageExam(exam, requester);
    const res = await pool.query(
      `SELECT a.*, u.name AS student_name, u.student_code
       FROM course_level_exam_late_access a
       JOIN users u ON u.id = a.student_id
       WHERE a.exam_id = $1
         AND u.deleted_at IS NULL
         AND COALESCE(u.account_status, 'active') = 'active'
       ORDER BY a.updated_at DESC`,
      [examId],
    );
    return res.rows.map((row) => ({
      id: Number(row.id),
      examId: Number(row.exam_id),
      studentId: Number(row.student_id),
      studentCode: row.student_code ?? null,
      studentName: row.student_name ?? null,
      remainingAttempts: Number(row.remaining_attempts),
      note: row.note ?? null,
      grantedBy: Number(row.granted_by),
      updatedAt: row.updated_at,
    }));
  }

  static async revokeLateAccess(
    examId: number,
    requester: RequestUser,
    target: { studentId?: number | null; studentCode?: string | null },
  ) {
    const exam = await this.getExamById(examId, requester);
    await this.assertCanManageExam(exam, requester);
    const student = await this.resolveStudentForLateAccess({ exam, ...target });
    const res = await pool.query(
      `DELETE FROM course_level_exam_late_access
       WHERE exam_id = $1 AND student_id = $2
       RETURNING id`,
      [examId, student.id],
    );
    if (!res.rowCount) {
      throw new HttpError(404, 'لا يوجد سماح متأخر لهذا الطالب');
    }
    return {
      examId,
      studentId: student.id,
      studentCode: student.studentCode,
      revoked: true,
    };
  }

  private static isExamEndedForUnansweredCompletion(exam: any, now = new Date()): boolean {
    const status = getStudentExamAvailability(courseLevelExamAvailabilityInput(exam), now);
    return status === 'expired';
  }

  private static async loadLatestSubmittedAttempt(examId: number, studentId: number) {
    const res = await pool.query(
      `SELECT *
       FROM course_level_exam_attempts
       WHERE exam_id = $1 AND student_id = $2 AND status = 'submitted'
       ORDER BY attempt_number DESC, id DESC
       LIMIT 1`,
      [examId, studentId],
    );
    return res.rowCount ? res.rows[0] : null;
  }

  private static async listUnansweredQuestionIdsForAttempt(
    exam: any,
    attempt: any,
    studentId: number,
  ): Promise<number[]> {
    const questions = await this.loadAttemptQuestions(exam, attempt, studentId);
    if (!questions.length) return [];

    const answersRes = await pool.query(
      `SELECT question_id, selected_answer, answer_text, answer_images
       FROM course_level_exam_answers
       WHERE attempt_id = $1`,
      [attempt.id],
    );
    const byQuestion = new Map<number, any>();
    for (const row of answersRes.rows) {
      byQuestion.set(Number(row.question_id), row);
    }

    const unanswered: number[] = [];
    for (const question of questions) {
      const qid = Number(question.id);
      const row = byQuestion.get(qid);
      const isEssay = String(question.type || '').toUpperCase() === 'ESSAY';
      if (isEssay) {
        const text = String(row?.answer_text || '').trim();
        const images = Array.isArray(row?.answer_images) ? row.answer_images : [];
        if (!text && images.length === 0) unanswered.push(qid);
        continue;
      }
      if (!row?.selected_answer) unanswered.push(qid);
    }
    return unanswered;
  }

  private static async computeUnansweredCompletionFlags(
    exam: any,
    studentId: number,
    now = new Date(),
  ): Promise<{
    allow_unanswered_completion: boolean;
    can_complete_unanswered: boolean;
    unanswered_count: number;
    unanswered_completion_open: boolean;
    unanswered_completion_attempt_id: number | null;
  }> {
    const allow = exam.allow_unanswered_completion === true;
    const empty = {
      allow_unanswered_completion: allow,
      can_complete_unanswered: false,
      unanswered_count: 0,
      unanswered_completion_open: false,
      unanswered_completion_attempt_id: null as number | null,
    };
    if (!allow) return empty;

    const attempt = await this.loadLatestSubmittedAttempt(Number(exam.id), studentId);
    if (!attempt) return empty;

    const open =
      !!attempt.unanswered_completion_opened_at &&
      !attempt.unanswered_completion_submitted_at;
    let unansweredIds: number[] = [];
    if (
      open &&
      Array.isArray(attempt.unanswered_completion_question_ids) &&
      attempt.unanswered_completion_question_ids.length
    ) {
      unansweredIds = attempt.unanswered_completion_question_ids.map(Number);
    } else {
      unansweredIds = await this.listUnansweredQuestionIdsForAttempt(exam, attempt, studentId);
    }

    const ended = this.isExamEndedForUnansweredCompletion(exam, now);
    const canComplete =
      unansweredIds.length > 0 && (open || ended);

    return {
      allow_unanswered_completion: true,
      can_complete_unanswered: canComplete,
      unanswered_count: unansweredIds.length,
      unanswered_completion_open: open,
      unanswered_completion_attempt_id: canComplete ? Number(attempt.id) : null,
    };
  }

  static async startUnansweredCompletion(examId: number, studentId: number) {
    const examRes = await pool.query(`SELECT * FROM course_level_exams WHERE id = $1`, [examId]);
    if (!examRes.rowCount) throw new HttpError(404, 'Exam not found');
    const exam = examRes.rows[0];

    if (exam.allow_unanswered_completion !== true) {
      throw new HttpError(403, 'المدرس لم يسمح باستكمال الأسئلة المتروكة لهذا الامتحان');
    }

    const now = new Date();
    const attempt = await this.loadLatestSubmittedAttempt(examId, studentId);
    if (!attempt) {
      throw new HttpError(400, 'لا توجد محاولة مُسلَّمة لاستكمال الأسئلة المتروكة');
    }

    const alreadyOpen =
      !!attempt.unanswered_completion_opened_at &&
      !attempt.unanswered_completion_submitted_at;

    if (!alreadyOpen && !this.isExamEndedForUnansweredCompletion(exam, now)) {
      throw new HttpError(403, 'استكمال الأسئلة المتروكة متاح بعد انتهاء الامتحان فقط');
    }

    let unansweredIds = alreadyOpen && Array.isArray(attempt.unanswered_completion_question_ids)
      ? attempt.unanswered_completion_question_ids.map(Number)
      : await this.listUnansweredQuestionIdsForAttempt(exam, attempt, studentId);

    // Re-open after a previous completion if new unanswered still exist.
    if (!alreadyOpen) {
      unansweredIds = await this.listUnansweredQuestionIdsForAttempt(exam, attempt, studentId);
    }

    if (!unansweredIds.length) {
      throw new HttpError(400, 'لا توجد أسئلة متروكة لاستكمالها');
    }

    if (!alreadyOpen) {
      await pool.query(
        `UPDATE course_level_exam_attempts
         SET unanswered_completion_opened_at = NOW(),
             unanswered_completion_submitted_at = NULL,
             unanswered_completion_question_ids = $1::int[]
         WHERE id = $2`,
        [unansweredIds, attempt.id],
      );
      attempt.unanswered_completion_opened_at = now;
      attempt.unanswered_completion_submitted_at = null;
      attempt.unanswered_completion_question_ids = unansweredIds;
    }

    const allQuestions = await this.loadAttemptQuestions(exam, attempt, studentId);
    const allowed = new Set(unansweredIds.map(Number));
    const questions = allQuestions
      .filter((q) => allowed.has(Number(q.id)))
      .map((q) => this.mapCourseQuestionForStudent(q));

    const savedObjective = (await this.loadSavedAnswersForStudent(Number(attempt.id))).filter(
      (row) => allowed.has(Number(row.questionId)),
    );
    const savedEssays = (await this.loadSavedEssayDrafts(Number(attempt.id))).filter((row) =>
      allowed.has(Number(row.questionId)),
    );

    return {
      attemptId: Number(attempt.id),
      examId: Number(exam.id),
      examTitle: exam.title,
      completionMode: true,
      completion_mode: true,
      durationMinutes: null,
      durationUnlimited: true,
      duration_unlimited: true,
      questionsCount: questions.length,
      unansweredCount: questions.length,
      baseObtainedGrade: Number(attempt.obtained_grade ?? 0),
      baseTotalGrade: Number(attempt.total_grade ?? 0),
      startedAt: attempt.unanswered_completion_opened_at || now.toISOString(),
      attemptExpiresAt: null,
      remainingSeconds: null,
      resumed: alreadyOpen,
      questions,
      savedAnswers: [...savedObjective, ...savedEssays],
      serverNow: now.toISOString(),
    };
  }

  static async autosaveUnansweredCompletion(
    examId: number,
    studentId: number,
    answers: CourseExamAnswer[],
    attemptId?: number,
  ) {
    const attempt = await this.loadLatestSubmittedAttempt(examId, studentId);
    if (!attempt) throw new HttpError(404, 'Attempt not found');
    if (attemptId != null && Number(attemptId) !== Number(attempt.id)) {
      throw new HttpError(400, 'Attempt mismatch');
    }
    if (!attempt.unanswered_completion_opened_at || attempt.unanswered_completion_submitted_at) {
      throw new HttpError(403, 'جلسة استكمال الأسئلة المتروكة غير مفتوحة');
    }

    const allowedIds = Array.isArray(attempt.unanswered_completion_question_ids)
      ? attempt.unanswered_completion_question_ids.map(Number)
      : [];
    const allowed = new Set(allowedIds);
    const valid = answers.filter((a) => allowed.has(Number(a.questionId)));

    const examRes = await pool.query(`SELECT * FROM course_level_exams WHERE id = $1`, [examId]);
    const exam = examRes.rows[0];
    const questions = (await this.loadAttemptQuestions(exam, attempt, studentId)).filter((q) =>
      allowed.has(Number(q.id)),
    );
    const correctByQuestionId = this.buildCorrectByQuestionId(
      questions.filter((q) => String(q.type || '').toUpperCase() !== 'ESSAY'),
    );

    await this.upsertAttemptAnswers(Number(attempt.id), valid, correctByQuestionId);
    const essayQuestions = questions.filter((q) => String(q.type || '').toUpperCase() === 'ESSAY');
    await EssayReviewService.persistCourseDrafts(
      Number(attempt.id),
      essayQuestions.map((q) => ({ id: Number(q.id) })),
      valid.filter((answer) => answer.essay),
    );
    await pool.query(
      `UPDATE course_level_exam_attempts SET last_autosave_at = NOW() WHERE id = $1`,
      [attempt.id],
    );

    return {
      attemptId: Number(attempt.id),
      autosaved: true,
      completionMode: true,
      savedCount: valid.length,
      remainingSeconds: null,
      attemptExpiresAt: null,
      durationUnlimited: true,
    };
  }

  static async submitUnansweredCompletion(
    examId: number,
    studentId: number,
    attemptId: number,
    answers: CourseExamAnswer[],
  ) {
    const attempt = await this.loadLatestSubmittedAttempt(examId, studentId);
    if (!attempt || Number(attempt.id) !== Number(attemptId)) {
      throw new HttpError(404, 'Attempt not found');
    }
    if (!attempt.unanswered_completion_opened_at || attempt.unanswered_completion_submitted_at) {
      throw new HttpError(403, 'جلسة استكمال الأسئلة المتروكة غير مفتوحة');
    }

    const allowedIds = Array.isArray(attempt.unanswered_completion_question_ids)
      ? attempt.unanswered_completion_question_ids.map(Number)
      : [];
    const allowed = new Set(allowedIds);
    const valid = answers.filter((a) => allowed.has(Number(a.questionId)));

    const examRes = await pool.query(`SELECT * FROM course_level_exams WHERE id = $1`, [examId]);
    if (!examRes.rowCount) throw new HttpError(404, 'Exam not found');
    const exam = examRes.rows[0];

    const questions = (await this.loadAttemptQuestions(exam, attempt, studentId)).filter((q) =>
      allowed.has(Number(q.id)),
    );
    const essayIds = new Set(
      questions
        .filter((q) => String(q.type || '').toUpperCase() === 'ESSAY')
        .map((q) => Number(q.id)),
    );
    const objectiveQuestions = questions.filter((q) => !essayIds.has(Number(q.id)));
    const correctByQuestionId = this.buildCorrectByQuestionId(objectiveQuestions);
    const graded = gradeCourseAttemptAnswers({
      questionIds: objectiveQuestions.map((q) => Number(q.id)),
      correctByQuestionId,
      answers: valid.filter((answer) => !essayIds.has(Number(answer.questionId))),
    });

    await this.upsertAttemptAnswers(
      Number(attempt.id),
      graded.results.map((row) => ({
        questionId: row.questionId,
        selectedAnswer: row.selectedAnswer,
      })),
      correctByQuestionId,
    );
    await EssayReviewService.persistCourseDrafts(
      Number(attempt.id),
      [...essayIds].map((id) => ({ id })),
      valid.filter((answer) => answer.essay),
    );

    const totals = await EssayReviewService.recomputeCourseAttempt(Number(attempt.id), {
      syncPoints: true,
    });

    await pool.query(
      `UPDATE course_level_exam_attempts
       SET unanswered_completion_submitted_at = NOW(),
           unanswered_completion_opened_at = unanswered_completion_opened_at
       WHERE id = $1`,
      [attempt.id],
    );

    // Keep points in sync with exam attempt-mode settings.
    await this.maybeAwardCourseExamScorePoints(
      exam,
      attempt,
      studentId,
      totals.obtained,
      totals.max,
      { syncExisting: true },
    );

    return {
      attemptId: Number(attempt.id),
      completionMode: true,
      totalGrade: totals.obtained,
      maxGrade: totals.max,
      correctCount: graded.correctCount,
      timedOut: false,
      showAnswers: false,
      submittedAt: new Date().toISOString(),
    };
  }

  /**
   * Get visible exams for a student in a course
   */
  static async getVisibleExamsForStudent(courseId: number, studentId: number) {
    await this.assertStudentCanAccessCourse(courseId, studentId);

    // Get visible exams
    const now = new Date();
    const result = await pool.query(
      `SELECT e.*, c.title as course_title,
              (SELECT COUNT(*)::int FROM course_level_exam_questions q WHERE q.exam_id = e.id) AS actual_questions_count
       FROM course_level_exams e
       JOIN courses c ON e.course_id = c.id
       WHERE e.course_id = $1
         AND COALESCE(e.exam_scope, 'course') = 'course'
         AND e.is_active = TRUE
         AND e.is_visible_to_students = TRUE
       ORDER BY e.created_at DESC`,
      [courseId],
    );

    const visibilityListed = result.rows.filter((exam) =>
      shouldListExamForStudent(courseLevelExamAvailabilityInput(exam), now),
    );
    const teacherId =
      visibilityListed[0]?.teacher_id != null
        ? Number(visibilityListed[0].teacher_id)
        : await CourseGroupAccessService.resolveCourseTeacherId(courseId);
    const allowedExamIds = teacherId
      ? await CourseGroupAccessService.filterExamIdsAllowedForStudent(
          visibilityListed.map((exam) => ({
            id: Number(exam.id),
            audience_type: exam.audience_type,
            teacher_id: exam.teacher_id ?? teacherId,
          })),
          studentId,
          teacherId,
        )
      : new Set(visibilityListed.map((exam) => Number(exam.id)));
    const listed = visibilityListed.filter((exam) => allowedExamIds.has(Number(exam.id)));
    const lateAccessByExam = await this.lateAccessRemainingMap(
      listed.map((exam) => Number(exam.id)),
      studentId,
    );

    // Get attempt counts for each exam
    const examsWithAttempts = await Promise.all(
      listed.map(async (exam) => {
        await this.expireOverdueAttemptIfNeeded(exam.id, studentId);
        const attemptsRes = await pool.query(
          `SELECT
             COUNT(*) FILTER (WHERE status = 'submitted')::int AS attempts_count,
             MAX(attempt_number) FILTER (WHERE status = 'submitted') AS last_attempt_number,
             MAX(id) FILTER (WHERE status = 'in_progress') AS in_progress_attempt_id,
             MAX(attempt_expire_at) FILTER (WHERE status = 'in_progress') AS in_progress_expire_at,
             MAX(started_at) FILTER (WHERE status = 'in_progress') AS in_progress_started_at
           FROM course_level_exam_attempts
           WHERE exam_id = $1 AND student_id = $2`,
          [exam.id, studentId],
        );

        const attemptsCount = Number(attemptsRes.rows[0]?.attempts_count || 0);
        const lastAttemptNumber = Number(attemptsRes.rows[0]?.last_attempt_number || 0);
        const inProgressAttemptId = attemptsRes.rows[0]?.in_progress_attempt_id
          ? Number(attemptsRes.rows[0].in_progress_attempt_id)
          : null;
        const hasInProgressAttempt =
          inProgressAttemptId != null &&
          Number.isInteger(inProgressAttemptId) &&
          inProgressAttemptId > 0;
        const lateRemaining = lateAccessByExam.get(Number(exam.id)) ?? 0;
        const availability_status = getStudentExamAvailability(
          courseLevelExamAvailabilityInput(exam),
          now,
        );
        const lateBypass =
          lateRemaining > 0 &&
          (availability_status === 'open' || availability_status === 'expired');
        const canAttemptNew =
          exam.attempt_limit === null || attemptsCount < exam.attempt_limit || lateBypass;
        const canStartNew =
          canStudentStartExam(courseLevelExamAvailabilityInput(exam), now) || lateBypass;
        const inProgressExpireAt = attemptsRes.rows[0]?.in_progress_expire_at ?? null;
        const unansweredFlags = await this.computeUnansweredCompletionFlags(
          exam,
          studentId,
          now,
        );

        return {
          ...exam,
          configuredQuestionsCount: exam.questions_count,
          actualQuestionsCount: exam.actual_questions_count,
          duration_unlimited: isDurationUnlimited(exam.duration_minutes),
          timing_mode: exam.timing_mode ?? null,
          timingMode: exam.timing_mode ?? null,
          audience_type: exam.audience_type || 'all',
          audienceType: exam.audience_type || 'all',
          availability_status,
          schedule_start_at: exam.available_from ?? null,
          schedule_end_at: exam.visibility_end_date ?? null,
          attempts_count: attemptsCount,
          last_attempt_number: lastAttemptNumber,
          has_in_progress_attempt: hasInProgressAttempt,
          in_progress_attempt_id: inProgressAttemptId,
          attempt_expires_at: hasInProgressAttempt ? inProgressExpireAt : null,
          remaining_seconds: hasInProgressAttempt ? remainingSeconds(inProgressExpireAt, now) : null,
          can_resume: hasInProgressAttempt && canResumeCourseAttempt(inProgressExpireAt, now),
          late_access_remaining: lateRemaining,
          can_attempt:
            (hasInProgressAttempt && canResumeCourseAttempt(inProgressExpireAt, now)) ||
            (canAttemptNew && canStartNew),
          attempts_remaining:
            exam.attempt_limit === null
              ? null
              : Math.max(0, exam.attempt_limit - attemptsCount),
          ...unansweredFlags,
        };
      }),
    );

    return examsWithAttempts;
  }

  /**
   * مدرسو منصة الطالب: من أنشأ الحساب، مالك التينانت، أو مدرس على نفس المنصة.
   * امتحان عام لمدرس آخر لا يظهر لهذا الطالب.
   */
  private static async platformTeacherIdsForStudent(studentId: number): Promise<number[]> {
    const res = await pool.query<{ teacher_id: number }>(
      `SELECT DISTINCT teacher_id
       FROM (
         SELECT u.managed_by_teacher_id AS teacher_id
         FROM users u
         WHERE u.id = $1 AND u.managed_by_teacher_id IS NOT NULL
         UNION
         SELECT t.owner_user_id
         FROM users u
         JOIN tenants t ON t.id = u.tenant_id AND t.is_active = TRUE
         WHERE u.id = $1 AND t.owner_user_id IS NOT NULL
         UNION
         SELECT teacher.id
         FROM users u
         JOIN users teacher
           ON teacher.tenant_id = u.tenant_id
          AND teacher.role IN ('teacher', 'academy')
          AND teacher.deleted_at IS NULL
         WHERE u.id = $1 AND u.tenant_id IS NOT NULL
       ) teachers
       WHERE teacher_id IS NOT NULL`,
      [studentId],
    );
    return res.rows.map((row) => Number(row.teacher_id)).filter((id) => id > 0);
  }

  /**
   * Published public exams for the student's grades on their own teacher's platform.
   */
  static async getVisiblePublicExamsForStudent(studentId: number) {
    const gradesRes = await pool.query(
      `SELECT grade_id FROM user_grades WHERE user_id = $1`,
      [studentId],
    );
    if (!gradesRes.rowCount) {
      return [];
    }
    const gradeIds = gradesRes.rows.map((r) => Number(r.grade_id)).filter((id) => id > 0);
    if (!gradeIds.length) {
      return [];
    }

    const platformTeacherIds = await this.platformTeacherIdsForStudent(studentId);
    if (!platformTeacherIds.length) {
      return [];
    }

    const now = new Date();
    const result = await pool.query(
      `SELECT e.*,
              g.name AS grade_name,
              (SELECT COUNT(*)::int FROM course_level_exam_questions q WHERE q.exam_id = e.id) AS actual_questions_count
       FROM course_level_exams e
       JOIN grades g ON g.id = e.grade_id
       WHERE e.exam_scope = 'public'
         AND e.grade_id = ANY($1::int[])
         AND e.teacher_id = ANY($2::int[])
         AND e.is_active = TRUE
         AND e.is_visible_to_students = TRUE
       ORDER BY e.created_at DESC`,
      [gradeIds, platformTeacherIds],
    );

    const listed = result.rows.filter((exam) =>
      shouldListExamForStudent(courseLevelExamAvailabilityInput(exam), now),
    );
    const lateAccessByExam = await this.lateAccessRemainingMap(
      listed.map((exam) => Number(exam.id)),
      studentId,
    );

    const examsWithAttempts = await Promise.all(
      listed.map(async (exam) => {
        await this.expireOverdueAttemptIfNeeded(exam.id, studentId);
        const attemptsRes = await pool.query(
          `SELECT
             COUNT(*) FILTER (WHERE status = 'submitted')::int AS attempts_count,
             MAX(attempt_number) FILTER (WHERE status = 'submitted') AS last_attempt_number,
             MAX(id) FILTER (WHERE status = 'in_progress') AS in_progress_attempt_id,
             MAX(attempt_expire_at) FILTER (WHERE status = 'in_progress') AS in_progress_expire_at,
             MAX(started_at) FILTER (WHERE status = 'in_progress') AS in_progress_started_at
           FROM course_level_exam_attempts
           WHERE exam_id = $1 AND student_id = $2`,
          [exam.id, studentId],
        );

        const attemptsCount = Number(attemptsRes.rows[0]?.attempts_count || 0);
        const lastAttemptNumber = Number(attemptsRes.rows[0]?.last_attempt_number || 0);
        const inProgressAttemptId = attemptsRes.rows[0]?.in_progress_attempt_id
          ? Number(attemptsRes.rows[0].in_progress_attempt_id)
          : null;
        const hasInProgressAttempt =
          inProgressAttemptId != null &&
          Number.isInteger(inProgressAttemptId) &&
          inProgressAttemptId > 0;
        const lateRemaining = lateAccessByExam.get(Number(exam.id)) ?? 0;
        const availability_status = getStudentExamAvailability(
          courseLevelExamAvailabilityInput(exam),
          now,
        );
        const lateBypass =
          lateRemaining > 0 &&
          (availability_status === 'open' || availability_status === 'expired');
        const canAttemptNew =
          exam.attempt_limit === null || attemptsCount < exam.attempt_limit || lateBypass;
        const canStartNew =
          canStudentStartExam(courseLevelExamAvailabilityInput(exam), now) || lateBypass;
        const inProgressExpireAt = attemptsRes.rows[0]?.in_progress_expire_at ?? null;
        const unansweredFlags = await this.computeUnansweredCompletionFlags(
          exam,
          studentId,
          now,
        );

        return {
          ...exam,
          examScope: 'public',
          configuredQuestionsCount: exam.questions_count,
          actualQuestionsCount: exam.actual_questions_count,
          duration_unlimited: isDurationUnlimited(exam.duration_minutes),
          availability_status,
          attempts_count: attemptsCount,
          last_attempt_number: lastAttemptNumber,
          has_in_progress_attempt: hasInProgressAttempt,
          in_progress_attempt_id: inProgressAttemptId,
          attempt_expires_at: hasInProgressAttempt ? inProgressExpireAt : null,
          remaining_seconds: hasInProgressAttempt ? remainingSeconds(inProgressExpireAt, now) : null,
          can_resume: hasInProgressAttempt && canResumeCourseAttempt(inProgressExpireAt, now),
          late_access_remaining: lateRemaining,
          can_attempt:
            (hasInProgressAttempt && canResumeCourseAttempt(inProgressExpireAt, now)) ||
            (canAttemptNew && canStartNew),
          attempts_remaining:
            exam.attempt_limit === null
              ? null
              : Math.max(0, exam.attempt_limit - attemptsCount),
          ...unansweredFlags,
        };
      }),
    );

    return examsWithAttempts;
  }

  /**
   * Start an exam attempt for a student
   */
  static async startExamAttempt(examId: number, studentId: number) {
    const examRes = await pool.query(
      `SELECT e.*,
              e.course_id,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
              COALESCE(e.exam_scope, 'course') AS exam_scope,
              g.name AS grade_name
       FROM course_level_exams e
       LEFT JOIN courses c ON e.course_id = c.id
       LEFT JOIN grades g ON e.grade_id = g.id
       WHERE e.id = $1`,
      [examId],
    );

    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }

    const exam = examRes.rows[0];

    await this.assertStudentCanAccessExam(exam, studentId);

    if (!exam.is_active) {
      throw new HttpError(403, 'This exam is not active');
    }

    if (!exam.is_visible_to_students) {
      throw new HttpError(403, 'This exam is not visible to students');
    }

    const actualCountRes = await pool.query(
      `SELECT COUNT(*)::int AS count FROM course_level_exam_questions WHERE exam_id = $1`,
      [examId],
    );
    exam.actual_questions_count = actualCountRes.rows[0]?.count || 0;
    // إن زاد بنك الأسئلة عن questions_count في الوضع المرتب، ارفع العدد ليطابق البنك.
    // هذا يصلح الامتحانات التي أُضيفت لها أسئلة بعد ضبط «عدد الأسئلة» دون تحديثه.
    if (normalizeQuestionDisplayMode(exam.question_display_mode) === 'ordered') {
      exam.questions_count = await this.alignOrderedQuestionsCount(
        examId,
        exam.questions_count,
        exam.actual_questions_count,
        exam.question_display_mode,
      );
    }

    await this.expireOverdueAttemptIfNeeded(examId, studentId);

    const activeAttemptRes = await pool.query(
      `SELECT * FROM course_level_exam_attempts
       WHERE exam_id = $1 AND student_id = $2 AND status = 'in_progress'
       ORDER BY started_at DESC
       LIMIT 1`,
      [examId, studentId],
    );

    if (activeAttemptRes.rowCount) {
      const activeAttempt = activeAttemptRes.rows[0];
      if (isAttemptExpired(activeAttempt.attempt_expire_at)) {
        // Finalize expired attempt and surface it as already completed (do not fall through
        // into a confusing new-attempt / already-completed mismatch).
        const finalized = await this.finalizeInProgressAttempt(
          exam,
          activeAttempt,
          studentId,
          [],
          { timedOut: true },
        );
        const error: any = new HttpError(
          403,
          'You have already completed this exam. Only one attempt is allowed.',
        );
        error.details = {
          previousAttempt: {
            attemptId: finalized.attemptId,
            totalGrade: finalized.totalGrade,
            maxGrade: finalized.maxGrade,
            submittedAt: finalized.submittedAt,
            timedOut: true,
            showAnswers: finalized.showAnswers,
            releaseReason: finalized.releaseReason,
            answersVisibleAt: finalized.answersVisibleAt,
            wrongQuestions: finalized.wrongQuestions,
            essayQuestions: finalized.essayQuestions,
            essayNotice: finalized.essayNotice,
          },
        };
        throw error;
      }
      return this.buildStudentAttemptPayload(exam, activeAttempt, studentId, true);
    }

    const now = new Date();
    const availability = getStudentExamAvailability(
      courseLevelExamAvailabilityInput(exam),
      now,
    );
    const windowOpen = canStudentStartExam(courseLevelExamAvailabilityInput(exam), now);

    const attemptsRes = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'submitted') as attempts_count,
              MAX(attempt_number) FILTER (WHERE status = 'submitted') as last_submitted_number,
              MAX(attempt_number) as last_attempt_number
       FROM course_level_exam_attempts
       WHERE exam_id = $1 AND student_id = $2`,
      [examId, studentId],
    );

    const attemptsCount = Number(attemptsRes.rows[0]?.attempts_count || 0);
    const hasCompletedAttempts = attemptsCount > 0;
    const attemptsBlocked =
      exam.attempt_limit !== null && attemptsCount >= exam.attempt_limit;
    const lateRemaining = await this.getLateAccessRemaining(examId, studentId);
    const lateBypass =
      lateRemaining > 0 && (availability === 'open' || availability === 'expired');
    const useLateAccess = lateBypass && (!windowOpen || attemptsBlocked);

    if (!windowOpen && !useLateAccess) {
      if (availability === 'expired') {
        throw new HttpError(403, 'This exam has ended. You can view it but cannot start a new attempt.');
      }
      if (availability === 'upcoming') {
        throw new HttpError(403, 'This exam is not open yet');
      }
      if (availability === 'incomplete') {
        throw new HttpError(403, 'This exam is not ready yet');
      }
      throw new HttpError(403, 'This exam is no longer available');
    }

    if (exam.attempt_limit === 1 && hasCompletedAttempts && !useLateAccess) {
      const lastAttemptRes = await pool.query(
        `SELECT * FROM course_level_exam_attempts
         WHERE exam_id = $1 AND student_id = $2 AND status = 'submitted'
         ORDER BY submitted_at DESC
         LIMIT 1`,
        [examId, studentId],
      );

      if (lastAttemptRes.rowCount && lastAttemptRes.rowCount > 0) {
        const lastAttempt = lastAttemptRes.rows[0];
        const now = new Date();
        const release = this.buildAnswerReleaseContext(exam, lastAttempt, now);
        let wrongQuestions: any[] = [];
        if (release.showAnswers) {
          wrongQuestions = await this.fetchWrongQuestionsForAttempt(lastAttempt.id);
        }
        const error: any = new HttpError(
          403,
          'You have already completed this exam. Only one attempt is allowed.',
        );
        error.details = {
          previousAttempt: {
            attemptId: lastAttempt.id,
            totalGrade: lastAttempt.obtained_grade,
            maxGrade: lastAttempt.total_grade,
            submittedAt: lastAttempt.submitted_at,
            timedOut: !!lastAttempt.timed_out,
            showAnswers: release.showAnswers,
            releaseReason: release.releaseReason,
            answersReleaseMode: release.answersReleaseMode,
            examEndAt: release.examEndAt,
            answersVisibleAt: release.answersVisibleAt,
            wrongQuestions,
          },
        };
        throw error;
      }
    }

    if (attemptsBlocked && !useLateAccess) {
      throw new HttpError(403, 'You have used all allowed attempts for this exam');
    }

    const nextAttemptNumber = Number(attemptsRes.rows[0]?.last_attempt_number || 0) + 1;
    const allQuestionsRes = await pool.query(
        `SELECT * FROM course_level_exam_questions
         WHERE exam_id = $1
       ORDER BY created_at ASC, id ASC`,
        [examId],
      );
    const selectedQuestionIds = selectAttemptQuestions(
      allQuestionsRes.rows.map((q) => q.id),
      exam.questions_count,
      exam.question_display_mode,
      attemptQuestionSeed(exam.id, studentId, nextAttemptNumber),
    );

    const startedAt = new Date();
    const timingMode = normalizeTimingMode(exam.timing_mode);
    const attemptExpireAt = computeAttemptExpireAt({
      startedAt,
        durationMinutes: exam.duration_minutes,
      visibilityEndDate:
        useLateAccess && availability === 'expired' ? null : exam.visibility_end_date,
      timingMode,
    });

    let attempt;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (useLateAccess) {
        const consumed = await client.query(
          `UPDATE course_level_exam_late_access
           SET remaining_attempts = remaining_attempts - 1, updated_at = NOW()
           WHERE exam_id = $1 AND student_id = $2 AND remaining_attempts > 0
           RETURNING remaining_attempts`,
          [examId, studentId],
        );
        if (!consumed.rowCount) {
          throw new HttpError(403, 'لا توجد محاولة إضافية متاحة لهذا الامتحان');
        }
      }
      const attemptResult = await client.query(
      `INSERT INTO course_level_exam_attempts (
          exam_id, student_id, attempt_number, status, started_at,
          selected_question_ids, attempt_expire_at
        ) VALUES ($1, $2, $3, 'in_progress', $4, $5, $6)
      RETURNING *`,
        [examId, studentId, nextAttemptNumber, startedAt, selectedQuestionIds, attemptExpireAt],
      );
      attempt = attemptResult.rows[0];
      await client.query('COMMIT');
    } catch (error: any) {
      await client.query('ROLLBACK');
      if (error?.code === '23505') {
        const existing = await pool.query(
          `SELECT * FROM course_level_exam_attempts
           WHERE exam_id = $1 AND student_id = $2 AND status = 'in_progress'
           ORDER BY started_at DESC LIMIT 1`,
          [examId, studentId],
        );
        if (existing.rowCount) {
          return this.buildStudentAttemptPayload(exam, existing.rows[0], studentId, true);
        }
      }
      throw error;
    } finally {
      client.release();
    }

    await this.maybeAwardCourseExamStartPoints(exam, attempt, studentId);
    return this.buildStudentAttemptPayload(exam, attempt, studentId, false);
  }

  /**
   * يرفع questions_count إلى حجم البنك في الوضع المرتب عندما يكون أقل منه.
   * الوضع العشوائي يبقى كما هو (عينة من بنك أكبر).
   */
  private static async alignOrderedQuestionsCount(
    examId: number,
    questionsCount: number | null | undefined,
    actualCount: number | null | undefined,
    displayMode: unknown,
  ): Promise<number | null | undefined> {
    const actual = Number(actualCount);
    const configured = Number(questionsCount);
    if (
      normalizeQuestionDisplayMode(displayMode) !== 'ordered' ||
      !Number.isFinite(actual) ||
      actual <= 0 ||
      !Number.isFinite(configured) ||
      configured <= 0 ||
      configured >= actual
    ) {
      return questionsCount;
    }
    try {
      await pool.query(
        `UPDATE course_level_exams
         SET questions_count = $1, updated_at = NOW()
         WHERE id = $2 AND question_display_mode IS DISTINCT FROM 'random'`,
        [actual, examId],
      );
    } catch {
      await pool.query(
        `UPDATE course_level_exams
         SET questions_count = $1
         WHERE id = $2 AND question_display_mode IS DISTINCT FROM 'random'`,
        [actual, examId],
      );
    }
    return actual;
  }

  /** بعد إضافة أسئلة: إن كان العدد يطابق حجم البنك السابق، ارفعه مع البنك */
  static async syncQuestionsCountAfterAdd(examId: number, previousBankSize: number) {
    const examRes = await pool.query(
      `SELECT questions_count, question_display_mode FROM course_level_exams WHERE id = $1`,
      [examId],
    );
    if (!examRes.rowCount) return;
    const exam = examRes.rows[0];
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS count FROM course_level_exam_questions WHERE exam_id = $1`,
      [examId],
    );
    const actual = Number(countRes.rows[0]?.count || 0);
    const configured = Number(exam.questions_count);
    const prev = Number(previousBankSize);
    const trackingFullBank =
      actual > 0 &&
      Number.isFinite(configured) &&
      configured > 0 &&
      Number.isFinite(prev) &&
      configured === prev &&
      actual > configured;
    if (!trackingFullBank) return;
    try {
      await pool.query(
        `UPDATE course_level_exams SET questions_count = $1, updated_at = NOW() WHERE id = $2`,
        [actual, examId],
      );
    } catch {
      await pool.query(`UPDATE course_level_exams SET questions_count = $1 WHERE id = $2`, [
        actual,
        examId,
      ]);
    }
  }

  private static mapCourseQuestionForStudent(q: any) {
    const essay = String(q.type || '').toUpperCase() === 'ESSAY';
    return {
        id: q.id,
        type: q.type,
        questionText: q.question_text,
        questionImage: q.question_image,
      optionA: essay ? null : q.option_a,
      optionB: essay ? null : q.option_b,
      optionC: essay ? null : q.option_c,
      optionD: essay ? null : q.option_d,
      points: essay ? Number(q.points ?? 1) : undefined,
      passageId: q.passageId ?? null,
      passageText: q.passageText ?? null,
      passage: q.passage ?? null,
    };
  }

  private static courseAnswerRelease(exam: any, attempt: any, now: Date) {
    return determineAnswerRelease(
      {
        answersReleaseMode: exam.answers_release_mode,
        showAnswersImmediately: !!exam.show_answers_immediately,
        answersVisibleAt: exam.answers_visible_at,
        answersReleaseDate: exam.answers_visible_at,
        showAnswersAfterHours: exam.show_answers_after_hours ?? 0,
        examExpireAt: exam.visibility_end_date,
      },
      attempt
        ? {
            status: attempt.status,
            submittedAt: attempt.submitted_at,
          }
        : null,
      now,
    );
  }

  private static buildAnswerReleaseContext(exam: any, attempt: any, now: Date) {
    const decision = this.courseAnswerRelease(exam, attempt, now);
    const answersReleaseMode =
      exam.answers_release_mode ||
      inferAnswersReleaseMode({
        showAnswersImmediately: exam.show_answers_immediately,
        answersVisibleAt: exam.answers_visible_at,
        showAnswersAfterHours: exam.show_answers_after_hours,
      });

    return {
      showAnswers: decision.release,
      releaseReason: decision.release ? decision.reason : null,
      answersReleaseMode,
      examEndAt: exam.visibility_end_date,
      answersVisibleAt: exam.answers_visible_at,
      showAnswersAfterHours: exam.show_answers_after_hours ?? 0,
    };
  }

  private static pendingReleaseMessage(release: ReturnType<typeof CourseLevelExamsService.buildAnswerReleaseContext>) {
    if (release.answersReleaseMode === 'after_end') {
      return release.examEndAt
        ? 'Answers will be available after the exam ends'
        : 'Answers will be available after the exam end date is set';
    }
    if (release.answersReleaseMode === 'after_hours' && release.showAnswersAfterHours > 0) {
      return `Answers will be available ${release.showAnswersAfterHours} hour(s) after submission`;
    }
    if (release.answersReleaseMode === 'scheduled' && release.answersVisibleAt) {
      return 'Answers will be available after the scheduled time';
    }
    return 'Answers are not available yet';
  }

  /** Live MCQ grading against current answer keys (not stale stored is_correct). */
  private static isCourseMcqAnswerLiveCorrect(question: any, selectedAnswer: unknown): boolean {
    if (String(question?.type || '').toUpperCase() === 'ESSAY') return false;
    const selected =
      selectedAnswer != null && String(selectedAnswer).trim()
        ? String(selectedAnswer).trim().toUpperCase()
        : null;
    if (!selected) return false;
    const { correctAnswers } = this.formatQuestionCorrectAnswers(question);
    return isSelectedAnswerCorrect(selected, correctAnswers);
  }

  /**
   * Heal stale MCQ is_correct flags vs current keys and refresh attempt obtained_grade.
   * Fixes reports where student answer matches the key but stored is_correct was wrong/outdated.
   */
  private static async syncAttemptMcqGradingFromCurrentKeys(attemptId: number): Promise<{
    obtained: number;
    changed: boolean;
  }> {
    const rowsRes = await pool.query(
      `SELECT a.id AS answer_id, a.selected_answer, a.is_correct, a.final_score,
              q.type, q.correct_answer, q.correct_answer_2
       FROM course_level_exam_answers a
       JOIN course_level_exam_questions q ON q.id = a.question_id
       WHERE a.attempt_id = $1`,
      [attemptId],
    );

    let changed = false;
    for (const row of rowsRes.rows) {
      if (String(row.type || '').toUpperCase() === 'ESSAY') continue;
      const liveCorrect = this.isCourseMcqAnswerLiveCorrect(row, row.selected_answer);
      if (Boolean(row.is_correct) !== liveCorrect) {
        await pool.query(`UPDATE course_level_exam_answers SET is_correct = $1 WHERE id = $2`, [
          liveCorrect,
          row.answer_id,
        ]);
        changed = true;
      }
    }

    const scoreRes = await pool.query(
      `SELECT COALESCE(SUM(
          CASE
            WHEN UPPER(COALESCE(q.type, 'TEXT')) = 'ESSAY' THEN COALESCE(a.final_score, 0)
            WHEN a.is_correct THEN 1
            ELSE 0
          END
        ), 0) AS obtained
       FROM course_level_exam_answers a
       JOIN course_level_exam_questions q ON q.id = a.question_id
       WHERE a.attempt_id = $1`,
      [attemptId],
    );
    const obtained = Number(scoreRes.rows[0]?.obtained ?? 0);

    const attRes = await pool.query(
      `SELECT obtained_grade FROM course_level_exam_attempts WHERE id = $1`,
      [attemptId],
    );
    if (Number(attRes.rows[0]?.obtained_grade ?? 0) !== obtained) {
      await pool.query(
        `UPDATE course_level_exam_attempts
         SET obtained_grade = $1
         WHERE id = $2 AND status = 'submitted'`,
        [obtained, attemptId],
      );
      changed = true;
    }

    return { obtained, changed };
  }

  private static mapCourseWrongQuestion(question: any, answer?: any) {
    const optionText = (letter: string | null) => {
      if (!letter) return null;
      const key = String(letter).trim().toUpperCase();
      if (key === 'A') return question.option_a ?? null;
      if (key === 'B') return question.option_b ?? null;
      if (key === 'C') return question.option_c ?? null;
      if (key === 'D') return question.option_d ?? null;
      return null;
    };
    const yourAnswer = answer?.selected_answer
      ? String(answer.selected_answer).trim().toUpperCase()
      : null;
    const formatted = this.formatQuestionCorrectAnswers(question);
    const unanswered = !yourAnswer;
        return {
      questionId: question.id ?? question.question_id,
      questionText: question.question_text,
      questionImage: question.question_image,
      type: question.type,
      correctAnswer: formatted.correctAnswer,
      correctAnswer2: formatted.correctAnswer2,
      correctAnswers: formatted.correctAnswers,
      correctAnswerText: optionText(formatted.correctAnswer),
      yourAnswer,
      yourAnswerText: optionText(yourAnswer),
      unanswered,
      optionA: question.option_a,
      optionB: question.option_b,
      optionC: question.option_c,
      optionD: question.option_d,
      passageId: question.passageId ?? null,
      passageText: question.passageText ?? null,
      passage: question.passage ?? null,
    };
  }

  private static resolveAttemptQuestionIds(
    exam: { id?: number; questions_count?: number | null; question_display_mode?: string | null },
    attempt: { student_id?: number; attempt_number?: number; selected_question_ids?: unknown },
    allQuestionIds: number[],
    options?: { freezeSubmitted?: boolean; answeredIds?: number[] | null },
  ): number[] {
    const seed = attemptQuestionSeed(
      Number(exam.id),
      Number(attempt.student_id || 0),
      Number(attempt.attempt_number || 1),
    );
    if (options?.freezeSubmitted) {
      return freezeSubmittedAttemptQuestionIds({
        bankQuestionIds: allQuestionIds,
        storedIds: parseSelectedQuestionIds(attempt?.selected_question_ids),
        answeredIds: options.answeredIds,
        questionsCount: exam.questions_count,
        mode: exam.question_display_mode ?? 'ordered',
        seed,
      });
    }
    return resolveAttemptQuestionIds({
      bankQuestionIds: allQuestionIds,
      storedIds: parseSelectedQuestionIds(attempt?.selected_question_ids),
      questionsCount: exam.questions_count,
      mode: exam.question_display_mode ?? 'ordered',
      seed,
    }).questionIds;
  }

  private static async fetchWrongQuestionsForAttempt(attemptId: number) {
    const attemptRes = await pool.query(
      `SELECT a.id, a.exam_id, a.student_id, a.attempt_number, a.selected_question_ids,
              e.questions_count, e.question_display_mode
       FROM course_level_exam_attempts a
       JOIN course_level_exams e ON e.id = a.exam_id
       WHERE a.id = $1`,
      [attemptId],
    );
    if (!attemptRes.rowCount) return [];
    const attempt = attemptRes.rows[0];
    let questionsRes: { rows: any[] };
    try {
      questionsRes = await pool.query(
        `SELECT id, type, question_text, question_image, option_a, option_b, option_c, option_d,
                correct_answer, correct_answer_2, teacher_question_id, question_id_v2,
                passage_text, passage_title, model_answer, model_answer_image, points
         FROM course_level_exam_questions
         WHERE exam_id = $1
         ORDER BY created_at ASC, id ASC`,
        [attempt.exam_id],
      );
    } catch {
      try {
        questionsRes = await pool.query(
          `SELECT id, type, question_text, question_image, option_a, option_b, option_c, option_d,
                  correct_answer, correct_answer_2, teacher_question_id, question_id_v2,
                  model_answer, model_answer_image, points
           FROM course_level_exam_questions
           WHERE exam_id = $1
           ORDER BY created_at ASC, id ASC`,
          [attempt.exam_id],
        );
      } catch {
        questionsRes = await pool.query(
          `SELECT id, type, question_text, question_image, option_a, option_b, option_c, option_d,
                  correct_answer, correct_answer_2, teacher_question_id, question_id_v2
           FROM course_level_exam_questions
           WHERE exam_id = $1
           ORDER BY created_at ASC, id ASC`,
          [attempt.exam_id],
        );
      }
    }
    const questionsWithPassages =
      await TeacherReadingPassagesService.attachPassagesByTeacherQuestionIds(questionsRes.rows);
    const questionsById = new Map(questionsWithPassages.map((q) => [Number(q.id), q]));
    const answersRes = await pool.query(
      `SELECT question_id, selected_answer, is_correct, answer_text, answer_images, ocr_text,
              grading_status, final_score, teacher_note
       FROM course_level_exam_answers
       WHERE attempt_id = $1`,
      [attemptId],
    ).catch(async () =>
      pool.query(
        `SELECT question_id, selected_answer, is_correct
         FROM course_level_exam_answers
         WHERE attempt_id = $1`,
        [attemptId],
      ),
    );
    const answersByQuestion = new Map(
      answersRes.rows.map((row) => [Number(row.question_id), row]),
    );
    const answeredIds = answersRes.rows.map((row) => Number(row.question_id));
    // Freeze to the attempt snapshot — never top-up from today's bank / questions_count.
    const questionIds = this.resolveAttemptQuestionIds(
      {
        id: attempt.exam_id,
        questions_count: attempt.questions_count,
        question_display_mode: attempt.question_display_mode,
      },
      attempt,
      questionsWithPassages.map((q) => Number(q.id)),
      { freezeSubmitted: true, answeredIds },
    );
    // Legacy attempts with a null selection: persist the frozen set so refresh stays identical.
    if (!parseSelectedQuestionIds(attempt.selected_question_ids)?.length && questionIds.length) {
      await pool.query(
        `UPDATE course_level_exam_attempts
         SET selected_question_ids = $1::int[]
         WHERE id = $2 AND status = 'submitted' AND selected_question_ids IS NULL`,
        [questionIds, attemptId],
      );
    }

    // أخطاء الطالب = أسئلة المحاولة اللي اتسجّل عليها is_correct=false (أو بدون إجابة).
    // مفيش علاقة ببنك الأسئلة/المكتبة بعد ما السؤال اتضاف للامتحان، ومفيش إعادة تصحيح مع الريفرش.
    const mcqWrong = questionIds
      .map((questionId) => {
        const question = questionsById.get(questionId);
        if (!question || String(question.type || '').toUpperCase() === 'ESSAY') return null;
        const answer = answersByQuestion.get(questionId);
        if (answer) {
          if (Boolean(answer.is_correct)) return null;
          return this.mapCourseWrongQuestion(question, answer);
        }
        // ضمن مجموعة المحاولة المجمّدة لكن مفيش صف إجابة = لم يُجَب → خطأ ثابت
        return this.mapCourseWrongQuestion(question, answer);
      })
      .filter((row): row is NonNullable<typeof row> => row != null);
    const essayWrong = await EssayReviewService.listIncorrectCourseEssays(attemptId);
    return [...mcqWrong, ...essayWrong];
  }

  private static mapAttemptSummary(attempt: any) {
    const maxGrade = Number(attempt.total_grade ?? 0);
    const obtainedGrade = Number(attempt.obtained_grade ?? 0);
    return {
      attemptId: attempt.id,
      attemptNumber: attempt.attempt_number,
      totalGrade: obtainedGrade,
      maxGrade,
      correctCount: obtainedGrade,
      wrongCount: Math.max(0, maxGrade - obtainedGrade),
      startedAt: attempt.started_at,
      submittedAt: attempt.submitted_at,
      timedOut: !!attempt.timed_out,
    };
  }

  private static async buildSubmitResultFromStored(exam: any, attempt: any) {
    const now = new Date();
    const releaseDecision = this.courseAnswerRelease(exam, attempt, now);
    const showAnswers = releaseDecision.release;
    const maxGrade = Number(attempt.total_grade ?? 0);
    const obtained = Number(attempt.obtained_grade ?? 0);
    return {
      attemptId: attempt.id,
      totalGrade: obtained,
      maxGrade,
      correctCount: obtained,
      wrongCount: Math.max(0, maxGrade - obtained),
      timedOut: !!attempt.timed_out,
      showAnswers,
      releaseReason: releaseDecision.release ? releaseDecision.reason : '',
      answersVisibleAt: exam.answers_visible_at,
      wrongQuestions: showAnswers ? await this.fetchWrongQuestionsForAttempt(attempt.id) : [],
      ...(await EssayReviewService.summarizeCourseEssays(attempt.id)),
      startedAt: attempt.started_at,
      submittedAt: attempt.submitted_at,
    };
  }

  /**
   * Persist in-progress answers without grading (server-side progress).
   */
  static async autosaveExamAnswers(
    examId: number,
    studentId: number,
    answers: CourseExamAnswer[],
    attemptId?: number,
  ) {
    const expired = await this.expireOverdueAttemptIfNeeded(examId, studentId);
    if (expired && (attemptId == null || expired.attemptId === attemptId)) {
      return { ...expired, autosaved: false };
    }

    const resolvedId = await this.resolveActiveAttemptId(examId, studentId, attemptId);
    const attemptRes = await pool.query(
      `SELECT a.*, e.title, e.duration_minutes, e.questions_count, e.question_display_mode,
              e.show_answers_immediately, e.answers_visible_at, e.answers_release_mode,
              e.show_answers_after_hours, e.visibility_end_date, e.course_id,
              e.grade_id, COALESCE(e.exam_scope, 'course') AS exam_scope, e.teacher_id
       FROM course_level_exam_attempts a
       JOIN course_level_exams e ON e.id = a.exam_id
       WHERE a.id = $1 AND a.exam_id = $2 AND a.student_id = $3`,
      [resolvedId, examId, studentId],
    );
    if (!attemptRes.rowCount) {
      throw new HttpError(404, 'Attempt not found');
    }
    const row = attemptRes.rows[0];
    const exam = { ...row, id: row.exam_id };

    if (row.status !== 'in_progress') {
      return { ...(await this.buildSubmitResultFromStored(exam, row)), autosaved: false };
    }
    if (isAttemptExpired(row.attempt_expire_at)) {
          return {
        ...(await this.finalizeInProgressAttempt(exam, row, studentId, answers, {
          timedOut: true,
        })),
        autosaved: false,
      };
    }

    const questions = await this.loadAttemptQuestions(exam, row, studentId);
    const allowed = new Set(questions.map((q) => Number(q.id)));
    const valid = answers.filter((a) => allowed.has(a.questionId));
    await this.upsertAttemptAnswers(resolvedId, valid);
    const essayQuestions = questions.filter((q) => String(q.type || '').toUpperCase() === 'ESSAY');
    await EssayReviewService.persistCourseDrafts(
      resolvedId,
      essayQuestions.map((q) => ({ id: Number(q.id) })),
      valid.filter((answer) => answer.essay),
    );
    await pool.query(
      `UPDATE course_level_exam_attempts SET last_autosave_at = NOW() WHERE id = $1`,
      [resolvedId],
    );

    return {
      attemptId: resolvedId,
      autosaved: true,
      timedOut: false,
      savedCount: valid.length,
      remainingSeconds: remainingSeconds(row.attempt_expire_at),
      attemptExpiresAt: row.attempt_expire_at ?? null,
      durationUnlimited: isDurationUnlimited(exam.duration_minutes),
    };
  }

  /**
   * Submit an exam attempt
   */
  static async submitExamAttempt(
    examId: number,
    studentId: number,
    attemptId: number,
    answers: CourseExamAnswer[],
  ) {
    const expired = await this.expireOverdueAttemptIfNeeded(examId, studentId);
    if (expired && expired.attemptId === attemptId) {
      return expired;
    }

    const attemptRes = await pool.query(
      `SELECT a.id, a.exam_id, a.student_id, a.attempt_number, a.status, a.started_at,
              a.submitted_at, a.total_grade, a.obtained_grade, a.selected_question_ids,
              a.attempt_expire_at, a.timed_out,
              e.title, e.duration_minutes, e.questions_count, e.question_display_mode,
              e.show_answers_immediately, e.answers_visible_at, e.answers_release_mode,
              e.show_answers_after_hours, e.visibility_end_date, e.course_id,
              e.grade_id, COALESCE(e.exam_scope, 'course') AS exam_scope,
              e.points_enabled, e.points_attempt_mode,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id
       FROM course_level_exam_attempts a
       JOIN course_level_exams e ON a.exam_id = e.id
       LEFT JOIN courses c ON c.id = e.course_id
       WHERE a.id = $1 AND a.exam_id = $2 AND a.student_id = $3`,
      [attemptId, examId, studentId],
    );

    if (!attemptRes.rowCount) {
      throw new HttpError(404, 'Attempt not found');
    }

    const row = attemptRes.rows[0];
    const exam = { ...row, id: row.exam_id };
    const attempt = row;

    await this.assertStudentCanAccessExam(exam, studentId);

    if (attempt.status === 'submitted') {
      return this.buildSubmitResultFromStored(exam, attempt);
    }
    if (attempt.status !== 'in_progress') {
      throw new HttpError(400, 'This attempt has already been submitted');
    }

    const timedOut = isAttemptExpired(attempt.attempt_expire_at);
    return this.finalizeInProgressAttempt(exam, attempt, studentId, answers, { timedOut });
  }

  /**
   * Student attempt report: grades always, wrong questions only when release policy allows.
   */
  static async getStudentAttemptReport(
    examId: number,
    studentId: number,
    options?: { attemptId?: number },
  ) {
    const examRes = await pool.query(
      `SELECT e.*,
              e.course_id,
              c.title AS course_title,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
              g.name AS grade_name,
              COALESCE(e.exam_scope, 'course') AS exam_scope
       FROM course_level_exams e
       LEFT JOIN courses c ON e.course_id = c.id
       LEFT JOIN grades g ON e.grade_id = g.id
       WHERE e.id = $1`,
      [examId],
    );

    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }

    const exam = examRes.rows[0];

    await this.assertStudentCanAccessExam(exam, studentId);

    const attemptQuery = options?.attemptId
      ? await pool.query(
          `SELECT * FROM course_level_exam_attempts
           WHERE id = $1 AND exam_id = $2 AND student_id = $3 AND status = 'submitted'`,
          [options.attemptId, examId, studentId],
        )
      : await pool.query(
      `SELECT * FROM course_level_exam_attempts
       WHERE exam_id = $1 AND student_id = $2 AND status = 'submitted'
       ORDER BY submitted_at DESC
       LIMIT 1`,
      [examId, studentId],
    );

    if (!attemptQuery.rowCount) {
      throw new HttpError(404, 'No completed attempt found for this exam');
    }

    const attempt = attemptQuery.rows[0];
    // التقرير يقرأ نتيجة المحاولة كما سُلّمت — لا إعادة تصحيح من مفاتيح حالية عند كل ريفرش.

    const now = new Date();
    const release = this.buildAnswerReleaseContext(exam, attempt, now);
    const attemptSummary = this.mapAttemptSummary(attempt);

    if (!release.showAnswers) {
      return {
        examType: 'course' as const,
        exam: {
          id: exam.id,
          title: exam.title,
          courseId: exam.course_id,
          courseTitle: exam.course_title,
        },
        showAnswers: false,
        releaseReason: null,
        answersReleaseMode: release.answersReleaseMode,
        examEndAt: release.examEndAt,
        answersVisibleAt: release.answersVisibleAt,
        showAnswersAfterHours: release.showAnswersAfterHours,
        message: this.pendingReleaseMessage(release),
        attempt: attemptSummary,
        wrongQuestions: [],
        ...(await EssayReviewService.summarizeCourseEssays(attempt.id)),
      };
    }

    const wrongQuestions = await this.fetchWrongQuestionsForAttempt(attempt.id);

    return {
      examType: 'course' as const,
      exam: {
        id: exam.id,
        title: exam.title,
        courseId: exam.course_id,
        courseTitle: exam.course_title,
      },
      showAnswers: true,
      releaseReason: release.releaseReason,
      answersReleaseMode: release.answersReleaseMode,
      examEndAt: release.examEndAt,
      answersVisibleAt: release.answersVisibleAt,
      showAnswersAfterHours: release.showAnswersAfterHours,
      attempt: attemptSummary,
      wrongQuestions,
      ...(await EssayReviewService.summarizeCourseEssays(attempt.id)),
    };
  }

  /**
   * Get wrong questions for a student after answers release date
   */
  static async getWrongQuestions(examId: number, studentId: number) {
    const report = await this.getStudentAttemptReport(examId, studentId);

    if (!report.showAnswers) {
      return {
        showAnswers: false,
        releaseReason: null,
        answersReleaseMode: report.answersReleaseMode,
        examEndAt: report.examEndAt,
        answersVisibleAt: report.answersVisibleAt,
        message: report.essayNotice || ('message' in report ? report.message : null),
        attemptId: report.attempt.attemptId,
        totalGrade: report.attempt.totalGrade,
        maxGrade: report.attempt.maxGrade,
        submittedAt: report.attempt.submittedAt,
        wrongQuestions: [],
      };
    }

    return {
      showAnswers: true,
      releaseReason: report.releaseReason,
      answersReleaseMode: report.answersReleaseMode,
      examEndAt: report.examEndAt,
      answersVisibleAt: report.answersVisibleAt,
      attemptId: report.attempt.attemptId,
      totalGrade: report.attempt.totalGrade,
      maxGrade: report.attempt.maxGrade,
      submittedAt: report.attempt.submittedAt,
      wrongQuestions: report.wrongQuestions,
    };
  }

  /**
   * تقرير امتحان الكورس للطالب: آخر محاولة مُسلَّمة مع كل الأسئلة وإجابته والإجابة الصحيحة
   */
  static async getMyCourseReport(examId: number, studentId: number) {
    const examRes = await pool.query(
      `SELECT e.*,
              e.course_id,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
              COALESCE(e.exam_scope, 'course') AS exam_scope
       FROM course_level_exams e
       LEFT JOIN courses c ON e.course_id = c.id
       WHERE e.id = $1`,
      [examId],
    );

    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }

    const exam = examRes.rows[0];

    await this.assertStudentCanAccessExam(exam, studentId);

    const attemptRes = await pool.query(
      `SELECT * FROM course_level_exam_attempts
       WHERE exam_id = $1 AND student_id = $2 AND status = 'submitted'
       ORDER BY submitted_at DESC
       LIMIT 1`,
      [examId, studentId],
    );

    if (!attemptRes.rowCount) {
      throw new HttpError(404, 'لا توجد محاولة مُسلَّمة لهذا الامتحان');
    }

    const attempt = attemptRes.rows[0];
    const now = new Date();
    const release = this.buildAnswerReleaseContext(exam, attempt, now);

    if (!release.showAnswers) {
      throw new HttpError(
        403,
        this.pendingReleaseMessage(release),
      );
    }

    const allAnswersRes = await pool.query(
      `SELECT a.question_id, a.selected_answer, a.is_correct,
              q.question_text, q.question_image, q.type,
              q.option_a, q.option_b, q.option_c, q.option_d,
              q.correct_answer, q.correct_answer_2
       FROM course_level_exam_answers a
       JOIN course_level_exam_questions q ON a.question_id = q.id
       WHERE a.attempt_id = $1
       ORDER BY q.created_at ASC, q.id ASC`,
      [attempt.id],
    );

    const questions = allAnswersRes.rows.map((row) => {
      const formatted = this.formatQuestionCorrectAnswers(row);
      return {
      questionId: row.question_id,
      questionText: row.question_text,
      questionImage: row.question_image,
      type: row.type,
      optionA: row.option_a,
      optionB: row.option_b,
      optionC: row.option_c,
      optionD: row.option_d,
      yourAnswer: row.selected_answer || null,
        correctAnswer: formatted.correctAnswer,
        correctAnswer2: formatted.correctAnswer2,
        correctAnswers: formatted.correctAnswers,
        // Snapshot من وقت التسليم — مش إعادة تقييم مع كل فتح للتقرير
        isCorrect: Boolean(row.is_correct),
      };
    });

    return {
      examType: 'course' as const,
      exam: {
        id: exam.id,
        title: exam.title,
        totalGrade: attempt.total_grade ?? 0,
      },
      attempt: {
        attemptId: attempt.id,
        totalGrade: attempt.total_grade ?? 0,
        obtainedGrade: attempt.obtained_grade ?? 0,
        submittedAt: attempt.submitted_at,
        passed: (attempt.obtained_grade ?? 0) >= Math.ceil((attempt.total_grade ?? 0) / 2),
      },
      questions,
    };
  }

  /**
   * Get all students' grades for an exam (teacher only)
   */
  static async getExamGrades(
    examId: number,
    requester: RequestUser,
    options?: { groupId?: number; groupType?: 'study' | 'course' },
  ) {
    // Verify exam exists and teacher owns it
    const examRes = await pool.query(
      `SELECT e.id, e.title, e.course_id, e.grade_id, e.questions_count, e.question_display_mode,
              e.description,
              COALESCE(e.exam_scope, 'course') AS exam_scope,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
              c.title AS course_title,
              g.name AS grade_name
       FROM course_level_exams e
       LEFT JOIN courses c ON e.course_id = c.id
       LEFT JOIN grades g ON e.grade_id = g.id
       WHERE e.id = $1`,
      [examId],
    );

    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }

    const exam = examRes.rows[0];

    // Verify teacher owns the exam (course or public)
    if (requester.role === 'teacher' && Number(exam.teacher_id) !== requester.id) {
      throw new HttpError(403, 'You are not allowed to view grades for this exam');
    }

    const groupFilter = this.isPublicExam(exam)
      ? null
      : await this.resolveStudyGroupFilter(Number(exam.teacher_id), options?.groupId, {
          courseId: Number(exam.course_id),
          requesterId: requester.id,
          groupType: options?.groupType,
        });

    const groupParam = groupFilter?.groupId ?? null;
    const groupType = groupFilter?.groupType ?? 'study';
    const membershipSql = groupFilter
      ? this.groupMembershipSql(groupType, 'a.student_id', '$2')
      : 'TRUE';

    await this.expireOverdueAttemptsForExam(examId);

    const questionsRes = await pool.query(
      `SELECT id, type, question_text, question_image, option_a, option_b, option_c, option_d,
              correct_answer, correct_answer_2
       FROM course_level_exam_questions
       WHERE exam_id = $1
       ORDER BY created_at ASC, id ASC`,
      [examId],
    );
    const questionsById = new Map(questionsRes.rows.map((q) => [Number(q.id), q]));
    const allQuestionIds = questionsRes.rows.map((q) => Number(q.id));

    // Get all submitted attempts with student info (optional study-group filter)
    const attemptsRes = await pool.query(
      `SELECT 
         a.id as attempt_id,
         a.student_id,
         a.attempt_number,
         a.status,
         a.total_grade,
         a.obtained_grade,
         a.started_at,
         a.submitted_at,
         a.timed_out,
         a.selected_question_ids,
         u.name as student_name,
         u.email as student_email,
         u.phone as student_phone,
         u.student_code
       FROM course_level_exam_attempts a
       JOIN users u ON a.student_id = u.id
       WHERE a.exam_id = $1 AND a.status IN ('submitted', 'in_progress')
         AND u.deleted_at IS NULL
         AND (
           $3::int IS NULL
           OR EXISTS (
             SELECT 1 FROM enrollments en
             WHERE en.user_id = a.student_id AND en.course_id = $3
           )
         )
         AND ($2::int IS NULL OR ${membershipSql})
       ORDER BY CASE WHEN a.status = 'in_progress' THEN 0 ELSE 1 END,
         a.submitted_at DESC NULLS LAST, a.started_at DESC`,
      [
        examId,
        groupParam,
        this.isPublicExam(exam) || exam.course_id == null ? null : Number(exam.course_id),
      ],
    );

    const attempts = attemptsRes.rows;
    const attemptIds = attempts.map((a) => Number(a.attempt_id));
    const answersRes =
      attemptIds.length === 0
        ? { rows: [] as any[] }
        : await pool.query(
            `SELECT attempt_id, question_id, selected_answer, is_correct
             FROM course_level_exam_answers
             WHERE attempt_id = ANY($1::int[])`,
            [attemptIds],
          );

    const answersByAttempt = new Map<number, Map<number, any>>();
    for (const row of answersRes.rows) {
      const attemptId = Number(row.attempt_id);
      const byQuestion = answersByAttempt.get(attemptId) || new Map();
      byQuestion.set(Number(row.question_id), row);
      answersByAttempt.set(attemptId, byQuestion);
    }

    const submittedAttempts = attempts.filter((a) => String(a.status || '') === 'submitted');

    // Calculate statistics
    const totalStudents = submittedAttempts.length;
    const totalGrade = submittedAttempts.reduce((sum, a) => sum + (a.total_grade || 0), 0);
    const totalObtained = submittedAttempts.reduce((sum, a) => sum + (a.obtained_grade || 0), 0);
    const averageGrade = totalStudents > 0 ? (totalObtained / totalGrade) * 100 : 0;
    const maxGrade =
      submittedAttempts.length > 0
        ? Math.max(...submittedAttempts.map((a) => a.obtained_grade || 0))
        : 0;
    const minGrade =
      submittedAttempts.length > 0
        ? Math.min(...submittedAttempts.map((a) => a.obtained_grade || 0))
        : 0;

    return {
      exam: {
        id: exam.id,
        title: exam.title,
        courseId: exam.course_id,
        courseTitle: exam.course_title,
      },
      groupFilter,
      students: attempts.map((a) => {
        const inProgress = String(a.status || '') === 'in_progress';
        const obtained = inProgress ? null : Number(a.obtained_grade ?? 0);
        const total = Number(a.total_grade ?? 0);
        const answers = answersByAttempt.get(Number(a.attempt_id)) || new Map();
        const questionIds = this.resolveAttemptQuestionIds(
          exam,
          {
            student_id: a.student_id,
            attempt_number: a.attempt_number,
            selected_question_ids: a.selected_question_ids,
          },
          allQuestionIds,
          inProgress
            ? undefined
            : { freezeSubmitted: true, answeredIds: [...answers.keys()] },
        );
        const wrongQuestions: any[] = [];
        let answeredCount = 0;
        if (!inProgress) {
          for (const questionId of questionIds) {
            const question = questionsById.get(questionId);
            if (!question) continue;
            if (String(question.type || '').toUpperCase() === 'ESSAY') continue;
            const answer = answers.get(questionId);
            const selected = answer?.selected_answer
              ? String(answer.selected_answer).trim().toUpperCase()
              : null;
            if (selected) answeredCount += 1;
            if (answer ? Boolean(answer.is_correct) : false) continue;
            wrongQuestions.push(this.mapCourseWrongQuestion(question, answer));
          }
        }
        const questionsCount = questionIds.length;
        const unansweredCount = Math.max(0, questionsCount - answeredCount);
        const timing = this.computeAttemptTiming(a.started_at, a.submitted_at, {
          inProgress,
        });

        return {
          name: a.student_name,
        studentName: a.student_name,
          student_id: a.student_id,
          studentId: a.student_id,
          email: a.student_email,
        studentEmail: a.student_email,
          phone: a.student_phone,
          studentPhone: a.student_phone,
          student_code: a.student_code ?? null,
          studentCode: a.student_code ?? null,
        attemptId: a.attempt_id,
          submission_id: a.attempt_id,
        attemptNumber: a.attempt_number,
          attempt_number: a.attempt_number,
          status: a.status,
          in_progress: inProgress,
          totalGrade: total,
          total_grade: total,
          max_grade: total,
          obtainedGrade: obtained,
          obtained_grade: obtained,
        percentage:
            !inProgress && total > 0
              ? Math.round((Number(a.obtained_grade || 0) / total) * 100 * 100) / 100
              : inProgress
                ? null
                : 0,
          // توقيت الحل
          startedAt: timing.startedAt,
          started_at: timing.startedAt,
          submittedAt: timing.finishedAt,
          submitted_at: timing.finishedAt,
          finishedAt: timing.finishedAt,
          finished_at: timing.finishedAt,
          durationSeconds: timing.durationSeconds,
          duration_seconds: timing.durationSeconds,
          durationMinutes: timing.durationMinutes,
          duration_minutes: timing.durationMinutes,
          durationFormatted: timing.durationFormatted,
          duration_formatted: timing.durationFormatted,
          timeSpentSeconds: timing.durationSeconds,
          time_spent_seconds: timing.durationSeconds,
          timeSpentFormatted: timing.durationFormatted,
          time_spent_formatted: timing.durationFormatted,
          timed_out: Boolean(a.timed_out),
          questions_count: questionsCount,
          answered_count: inProgress ? 0 : answeredCount,
          unanswered_count: inProgress ? 0 : unansweredCount,
          wrong_questions_count: wrongQuestions.length,
          wrongQuestionsCount: wrongQuestions.length,
          wrong_questions: wrongQuestions,
          wrongQuestions,
        };
      }),
      statistics: {
        totalStudents,
        averageGrade: Math.round(averageGrade * 100) / 100,
        maxGrade,
        minGrade,
        totalGrade,
        totalObtainedGrade: totalObtained,
      },
    };
  }

  /** تحقق من أن المجموعة صالحة لفلترة تقرير هذا الكورس (study_groups أو course_groups) */
  private static async resolveStudyGroupFilter(
    teacherId: number,
    groupId?: number | null,
    opts?: { courseId?: number; requesterId?: number; groupType?: 'study' | 'course' },
  ): Promise<{
    groupId: number;
    groupName: string;
    groupType: 'study' | 'course';
  } | null> {
    if (groupId == null || !Number.isFinite(groupId) || groupId <= 0) {
      return null;
    }

    const prefer = opts?.groupType;
    const tryStudy = !prefer || prefer === 'study';
    const tryCourse = !prefer || prefer === 'course';

    if (tryStudy) {
      const studyRes = await pool.query<{ id: number; name: string }>(
        `SELECT sg.id, sg.name
         FROM study_groups sg
         WHERE sg.id = $1
           AND (
             sg.teacher_id = $2
             OR ($3::int IS NOT NULL AND sg.teacher_id = $3)
             OR (
               $4::int IS NOT NULL AND EXISTS (
                 SELECT 1
                 FROM group_students gs
                 JOIN enrollments e ON e.user_id = gs.student_id AND e.course_id = $4
                 WHERE gs.group_id = sg.id
               )
             )
           )`,
        [groupId, teacherId, opts?.requesterId ?? null, opts?.courseId ?? null],
      );
      if (studyRes.rowCount) {
        return {
          groupId: Number(studyRes.rows[0].id),
          groupName: studyRes.rows[0].name,
          groupType: 'study',
        };
      }
    }

    if (tryCourse) {
      try {
        const courseGroupRes = await pool.query<{ id: number; name: string }>(
          `SELECT cg.id, cg.name
           FROM course_groups cg
           WHERE cg.id = $1
             AND COALESCE(cg.status, 'active') = 'active'
             AND (
               cg.teacher_id = $2
               OR ($3::int IS NOT NULL AND cg.teacher_id = $3)
               OR (
                 $4::int IS NOT NULL AND EXISTS (
                   SELECT 1
                   FROM student_course_group_memberships m
                   JOIN enrollments e ON e.user_id = m.student_id AND e.course_id = $4
                   WHERE m.group_id = cg.id
                 )
               )
             )`,
          [groupId, teacherId, opts?.requesterId ?? null, opts?.courseId ?? null],
        );
        if (courseGroupRes.rowCount) {
          return {
            groupId: Number(courseGroupRes.rows[0].id),
            groupName: courseGroupRes.rows[0].name,
            groupType: 'course',
          };
        }
      } catch {
        // course_groups table may not exist on older DBs
      }
    }

    throw new HttpError(
      404,
      'Group is not linked to this course teacher or enrolled students',
    );
  }

  /** مجموعات study_groups + course_groups المرتبطة بالكورس/المدرس */
  private static async listCourseRelatedStudyGroups(
    teacherId: number,
    courseId: number,
    requesterId?: number,
  ) {
    const studyRes = await pool.query<{ id: number; name: string; grade_id: number | null }>(
      `SELECT DISTINCT sg.id, sg.name, sg.grade_id
       FROM study_groups sg
       WHERE sg.teacher_id = $1
          OR ($3::int IS NOT NULL AND sg.teacher_id = $3)
          OR EXISTS (
            SELECT 1
            FROM group_students gs
            JOIN enrollments e ON e.user_id = gs.student_id AND e.course_id = $2
            WHERE gs.group_id = sg.id
          )
       ORDER BY sg.name ASC`,
      [teacherId, courseId, requesterId ?? null],
    );

    const courseRes = await pool
      .query<{ id: number; name: string; grade_id: number | null }>(
        `SELECT DISTINCT cg.id, cg.name, cg.grade_id
         FROM course_groups cg
         WHERE COALESCE(cg.status, 'active') = 'active'
           AND (
             cg.teacher_id = $1
             OR ($3::int IS NOT NULL AND cg.teacher_id = $3)
             OR EXISTS (
               SELECT 1
               FROM student_course_group_memberships m
               JOIN enrollments e ON e.user_id = m.student_id AND e.course_id = $2
               WHERE m.group_id = cg.id
             )
           )
         ORDER BY cg.name ASC`,
        [teacherId, courseId, requesterId ?? null],
      )
      .catch(() => ({ rows: [] as { id: number; name: string; grade_id: number | null }[] }));

    const study = studyRes.rows.map((g) => ({
      id: Number(g.id),
      name: g.name,
      gradeId: g.grade_id != null ? Number(g.grade_id) : null,
      groupType: 'study' as const,
    }));
    const course = courseRes.rows.map((g) => ({
      id: Number(g.id),
      name: g.name,
      gradeId: g.grade_id != null ? Number(g.grade_id) : null,
      groupType: 'course' as const,
    }));
    return [...study, ...course];
  }

  private static groupMembershipSql(
    groupType: 'study' | 'course',
    studentExpr: string,
    groupParam: string,
  ): string {
    if (groupType === 'course') {
      return `EXISTS (
        SELECT 1 FROM student_course_group_memberships m
        WHERE m.student_id = ${studentExpr} AND m.group_id = ${groupParam}
      )`;
    }
    return `EXISTS (
      SELECT 1 FROM group_students gs
      WHERE gs.student_id = ${studentExpr} AND gs.group_id = ${groupParam}
    )`;
  }

  /**
   * تقرير الامتحان الشامل للمدرس: لكل سؤال كام صح / كام غلط ومين اللي غلط.
   * يعتمد آخر محاولة مسلَّمة لكل طالب.
   */
  private static pct(count: number, total: number): number {
    if (total <= 0) return 0;
    return Math.round((count / total) * 100 * 100) / 100;
  }

  private static isAttemptPassed(
    obtained: number | null | undefined,
    total: number | null | undefined,
    passPercentage: number,
  ): boolean {
    const max = Number(total ?? 0);
    const score = Number(obtained ?? 0);
    if (max <= 0) return false;
    return (score / max) * 100 >= passPercentage;
  }

  static async getExamReport(
    examId: number,
    requester: RequestUser,
    options?: { passPercentage?: number; groupId?: number; groupType?: 'study' | 'course' },
  ) {
    const examRes = await pool.query(
      `SELECT e.id, e.title, e.course_id, e.grade_id, e.questions_count, e.description,
              COALESCE(e.exam_scope, 'course') AS exam_scope,
              COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
              c.title AS course_title,
              g.name AS grade_name
       FROM course_level_exams e
       LEFT JOIN courses c ON e.course_id = c.id
       LEFT JOIN grades g ON e.grade_id = g.id
       WHERE e.id = $1`,
      [examId],
    );

    if (!examRes.rowCount) {
      throw new HttpError(404, 'Exam not found');
    }

    const exam = examRes.rows[0];
    await this.assertCanManageExam(exam, requester);
    await this.expireOverdueAttemptsForExam(examId);

    // Auto-heal legacy attempts still scored against deleted questions (e.g. /20 after 2 deletes)
    try {
      const stale = await pool.query(
        `SELECT 1
         FROM course_level_exam_attempts a
         WHERE a.exam_id = $1
           AND a.status = 'submitted'
           AND a.total_grade > (
             SELECT COUNT(*)::int FROM course_level_exam_questions q WHERE q.exam_id = $1
           )
         LIMIT 1`,
        [examId],
      );
      if (stale.rowCount) {
        await this.recalculateResultsFromRemainingQuestions(examId);
      }
    } catch (err) {
      console.warn('[CourseLevelExams] auto-recalculate after deletes skipped:', err);
    }

    const passPercentage =
      options?.passPercentage != null &&
      Number.isFinite(options.passPercentage) &&
      options.passPercentage >= 0 &&
      options.passPercentage <= 100
        ? options.passPercentage
        : 50;

    const isPublic = this.isPublicExam(exam);
    const groupFilter = isPublic
      ? null
      : await this.resolveStudyGroupFilter(Number(exam.teacher_id), options?.groupId, {
          courseId: Number(exam.course_id),
          requesterId: requester.id,
          groupType: options?.groupType,
        });
    const availableStudyGroups = isPublic
      ? []
      : await this.listCourseRelatedStudyGroups(
          Number(exam.teacher_id),
          Number(exam.course_id),
          requester.id,
        );

    const groupParam = groupFilter?.groupId ?? null;
    const membershipForUser = groupFilter
      ? this.groupMembershipSql(groupFilter.groupType, 'u.id', '$2')
      : 'TRUE';

    const enrolledRes = isPublic
      ? await pool.query(
          `SELECT u.id as student_id, u.name as student_name, u.email as student_email
           FROM user_grades ug
           JOIN users u ON u.id = ug.user_id
           WHERE ug.grade_id = $1
             AND u.role = 'student'
             AND u.deleted_at IS NULL
             AND (
               u.managed_by_teacher_id = $2
               OR EXISTS (
                 SELECT 1 FROM tenants t
                 WHERE t.id = u.tenant_id AND t.owner_user_id = $2
               )
             )
           ORDER BY u.name ASC`,
          [exam.grade_id, exam.teacher_id],
        )
      : await pool.query(
          `SELECT u.id as student_id, u.name as student_name, u.email as student_email
           FROM enrollments e
           JOIN users u ON u.id = e.user_id
           WHERE e.course_id = $1 AND u.role = 'student'
             AND u.deleted_at IS NULL
             AND ($2::int IS NULL OR ${membershipForUser})
           ORDER BY u.name ASC`,
          [exam.course_id, groupParam],
        );
    const enrolledStudents = enrolledRes.rows;
    const enrolledTotal = enrolledStudents.length;
    const enrolledStudentIds = new Set(
      enrolledStudents.map((s) => Number(s.student_id)),
    );

    const attemptStatusRes = await pool.query(
      `SELECT DISTINCT ON (a.student_id)
         a.student_id,
         a.status,
         a.obtained_grade,
         a.total_grade,
         a.started_at,
         a.attempt_expire_at,
         a.last_autosave_at,
         (
           SELECT COUNT(*)::int
           FROM course_level_exam_answers ans
           WHERE ans.attempt_id = a.id AND ans.selected_answer IS NOT NULL
         ) AS answered_count
       FROM course_level_exam_attempts a
       WHERE a.exam_id = $1
       ORDER BY a.student_id,
         CASE WHEN a.status = 'submitted' THEN 0 ELSE 1 END,
         a.submitted_at DESC NULLS LAST,
         a.id DESC`,
      [examId],
    );
    const attemptByStudent = new Map(
      attemptStatusRes.rows.map((row) => [Number(row.student_id), row]),
    );

    const submittedAttemptsRes = await pool.query(
      `SELECT DISTINCT ON (a.student_id)
         a.student_id,
         a.obtained_grade,
         a.total_grade
       FROM course_level_exam_attempts a
       WHERE a.exam_id = $1 AND a.status = 'submitted'
       ORDER BY a.student_id, a.submitted_at DESC NULLS LAST, a.id DESC`,
      [examId],
    );
    const submittedByStudent = new Map(
      submittedAttemptsRes.rows.map((row) => [Number(row.student_id), row]),
    );

    let examinedCount = 0;
    let startedNotSubmittedCount = 0;
    let passedCount = 0;
    let failedCount = 0;
    const examinedStudents: {
      studentId: number;
      studentName: string;
      studentEmail: string;
      obtainedGrade: number | null;
      totalGrade: number | null;
      percentage: number;
      passed: boolean;
      submittedAt?: string | null;
    }[] = [];
    const notExaminedStudents: {
      studentId: number;
      studentName: string;
      studentEmail: string;
      examStatus: 'never_started' | 'in_progress';
      startedAt?: string | null;
      lastAutosaveAt?: string | null;
      remainingSeconds?: number | null;
      answeredCount?: number;
      questionsCount?: number;
    }[] = [];

    for (const student of enrolledStudents) {
      const studentId = Number(student.student_id);
      const latestAttempt = attemptByStudent.get(studentId);
      const submittedAttempt = submittedByStudent.get(studentId);

      if (submittedAttempt) {
        examinedCount++;
        const obtained = Number(submittedAttempt.obtained_grade ?? 0);
        const total = Number(submittedAttempt.total_grade ?? 0);
        const passed = this.isAttemptPassed(
          submittedAttempt.obtained_grade,
          submittedAttempt.total_grade,
          passPercentage,
        );
        if (passed) {
          passedCount++;
        } else {
          failedCount++;
        }
        examinedStudents.push({
          studentId,
          studentName: student.student_name,
          studentEmail: student.student_email,
          obtainedGrade:
            submittedAttempt.obtained_grade != null
              ? Number(submittedAttempt.obtained_grade)
              : null,
          totalGrade:
            submittedAttempt.total_grade != null ? Number(submittedAttempt.total_grade) : null,
          percentage: total > 0 ? Math.round((obtained / total) * 100 * 100) / 100 : 0,
          passed,
        });
        continue;
      }

      if (latestAttempt?.status === 'in_progress') {
        startedNotSubmittedCount++;
        notExaminedStudents.push({
          studentId,
          studentName: student.student_name,
          studentEmail: student.student_email,
          examStatus: 'in_progress',
          startedAt: latestAttempt.started_at ?? null,
          lastAutosaveAt: latestAttempt.last_autosave_at ?? null,
          remainingSeconds: remainingSeconds(latestAttempt.attempt_expire_at),
          answeredCount: Number(latestAttempt.answered_count || 0),
          questionsCount: Number(exam.questions_count || 0) || undefined,
        });
      } else {
        notExaminedStudents.push({
          studentId,
          studentName: student.student_name,
          studentEmail: student.student_email,
          examStatus: 'never_started',
        });
      }
    }

    const notExaminedCount = enrolledTotal - examinedCount;
    const enrollmentSummary = {
      passPercentage,
      groupId: groupFilter?.groupId ?? null,
      groupName: groupFilter?.groupName ?? null,
      groupType: groupFilter?.groupType ?? null,
      enrolledTotal,
      examined: {
        count: examinedCount,
        percentage: this.pct(examinedCount, enrolledTotal),
      },
      notExamined: {
        count: notExaminedCount,
        percentage: this.pct(notExaminedCount, enrolledTotal),
      },
      startedNotSubmitted: {
        count: startedNotSubmittedCount,
        percentage: this.pct(startedNotSubmittedCount, enrolledTotal),
      },
      passed: {
        count: passedCount,
        percentage: this.pct(passedCount, enrolledTotal),
        percentageOfExamined: this.pct(passedCount, examinedCount),
      },
      failed: {
        count: failedCount,
        percentage: this.pct(failedCount, enrolledTotal),
        percentageOfExamined: this.pct(failedCount, examinedCount),
      },
    };

    const questionsRes = await pool.query(
      `SELECT id, type, question_text, question_image, option_a, option_b, option_c, option_d,
              correct_answer, correct_answer_2
       FROM course_level_exam_questions
       WHERE exam_id = $1
       ORDER BY id ASC`,
      [examId],
    );
    const questions = questionsRes.rows;

    const membershipForAttempt = groupFilter
      ? this.groupMembershipSql(groupFilter.groupType, 'a.student_id', '$2')
      : 'TRUE';

    const attemptsRes = await pool.query(
      `SELECT DISTINCT ON (a.student_id)
         a.id,
         a.student_id,
         u.name as student_name,
         u.email as student_email,
         a.obtained_grade,
         a.total_grade,
         a.submitted_at
       FROM course_level_exam_attempts a
       JOIN users u ON a.student_id = u.id
       WHERE a.exam_id = $1 AND a.status = 'submitted'
         AND u.deleted_at IS NULL
         AND COALESCE(u.account_status, 'active') = 'active'
         AND ($2::int IS NULL OR ${membershipForAttempt})
       ORDER BY a.student_id, a.submitted_at DESC NULLS LAST, a.id DESC`,
      [examId, groupParam],
    );
    const attempts = attemptsRes.rows.filter((a) =>
      enrolledStudentIds.has(Number(a.student_id)),
    );
    const totalAttempts = attempts.length;
    const attemptIds = attempts.map((a) => Number(a.id));

    // Enrich examinedStudents with submittedAt from attempts query
    const submittedAtByStudent = new Map(
      attempts.map((a) => [Number(a.student_id), a.submitted_at ?? null]),
    );
    for (const s of examinedStudents) {
      s.submittedAt = submittedAtByStudent.get(s.studentId) ?? null;
    }

    const answersRes =
      attemptIds.length === 0
        ? { rows: [] as any[] }
        : await pool.query(
            `SELECT
               a.attempt_id,
               a.question_id,
               a.selected_answer,
               a.is_correct,
               att.student_id,
               u.name as student_name,
               u.email as student_email
             FROM course_level_exam_answers a
             JOIN course_level_exam_attempts att ON a.attempt_id = att.id
             JOIN users u ON att.student_id = u.id
             WHERE a.attempt_id = ANY($1::int[])
               AND u.deleted_at IS NULL
               AND COALESCE(u.account_status, 'active') = 'active'
             ORDER BY a.question_id ASC`,
            [attemptIds],
          );
    const answers = answersRes.rows;

    const optionText = (question: any, letter: string | null) => {
      if (!letter) return null;
      const key = String(letter).trim().toUpperCase();
      if (key === 'A') return question.option_a ?? null;
      if (key === 'B') return question.option_b ?? null;
      if (key === 'C') return question.option_c ?? null;
      if (key === 'D') return question.option_d ?? null;
      return null;
    };

    const mapStudent = (a: any, question: any) => {
      const selected = a.selected_answer ? String(a.selected_answer).trim().toUpperCase() : null;
      return {
        studentId: a.student_id,
        studentName: a.student_name,
        studentEmail: a.student_email,
        selectedAnswer: selected,
        selectedAnswerText: optionText(question, selected),
      };
    };

    const questionsWithStats = questions.map((question) => {
      const questionAnswers = answers.filter((a) => a.question_id === question.id);
      const answeredRows = questionAnswers.filter((a) => a.selected_answer);
      const answeredStudentIds = new Set(answeredRows.map((a) => Number(a.student_id)));
      const correctAnswers = answeredRows.filter((a) => a.is_correct);
      const wrongAnswers = answeredRows.filter((a) => !a.is_correct);
      const unansweredStudents = attempts
        .filter((att) => !answeredStudentIds.has(Number(att.student_id)))
        .map((att) => ({
          studentId: att.student_id,
          studentName: att.student_name,
          studentEmail: att.student_email,
          selectedAnswer: null,
          selectedAnswerText: null,
        }));

      const correctCount = correctAnswers.length;
      const wrongCount = wrongAnswers.length + unansweredStudents.length;
      const answeredCount = answeredRows.length;
      const totalStudents = totalAttempts;

      const answerCounts = {
        A: questionAnswers.filter((a) => a.selected_answer === 'A').length,
        B: questionAnswers.filter((a) => a.selected_answer === 'B').length,
        C: questionAnswers.filter((a) => a.selected_answer === 'C').length,
        D: questionAnswers.filter((a) => a.selected_answer === 'D').length,
      };

      const formatted = this.formatQuestionCorrectAnswers(question);

      return {
        questionId: question.id,
        type: question.type,
        questionText: question.question_text,
        questionImage: question.question_image,
        optionA: question.option_a,
        optionB: question.option_b,
        optionC: question.option_c,
        optionD: question.option_d,
        correctAnswer: formatted.correctAnswer,
        correctAnswer2: formatted.correctAnswer2,
        correctAnswers: formatted.correctAnswers,
        correctAnswerText: optionText(question, formatted.correctAnswer),
        correctCount,
        wrongCount,
        unansweredCount: unansweredStudents.length,
        statistics: {
          totalStudents,
          totalAnswers: answeredCount,
          correctAnswers: correctCount,
          wrongAnswers: wrongCount,
          unanswered: unansweredStudents.length,
          correctPercentage:
            totalStudents > 0 ? Math.round((correctCount / totalStudents) * 100 * 100) / 100 : 0,
          wrongPercentage:
            totalStudents > 0 ? Math.round((wrongCount / totalStudents) * 100 * 100) / 100 : 0,
          answerDistribution: answerCounts,
        },
        correctStudents: correctAnswers.map((a) => mapStudent(a, question)),
        wrongStudents: [
          ...wrongAnswers.map((a) => mapStudent(a, question)),
          ...unansweredStudents,
        ],
        unansweredStudents,
      };
    });

    const sortedQuestions = [...questionsWithStats].sort((a, b) => b.wrongCount - a.wrongCount);

    const totalQuestions = questions.length;
    const totalCorrect = questionsWithStats.reduce((sum, q) => sum + q.correctCount, 0);
    const totalWrong = questionsWithStats.reduce((sum, q) => sum + q.wrongCount, 0);
    const totalUnanswered = questionsWithStats.reduce((sum, q) => sum + q.unansweredCount, 0);
    const scoredPairs = totalCorrect + totalWrong;
    const overallCorrectPercentage =
      scoredPairs > 0 ? Math.round((totalCorrect / scoredPairs) * 100 * 100) / 100 : 0;

    const mostProblematicQuestions = sortedQuestions
      .filter((q) => q.wrongCount > 0)
      .slice(0, 5)
      .map((q) => ({
        questionId: q.questionId,
        questionText: q.questionText || 'Image Question',
        wrongAnswers: q.wrongCount,
        wrongPercentage: q.statistics.wrongPercentage,
      }));

    return {
      exam: {
        id: exam.id,
        title: exam.title,
        courseId: exam.course_id,
        courseTitle: exam.course_title,
        questionsCount: exam.questions_count,
      },
      groupFilter,
      availableStudyGroups,
      enrollmentSummary,
      examinedStudents,
      notExaminedStudents,
      overallStatistics: {
        totalStudents: totalAttempts,
        enrolledTotal,
        totalQuestions,
        totalAnswers: scoredPairs,
        totalCorrect,
        totalWrong,
        totalUnanswered,
        overallCorrectPercentage,
        overallWrongPercentage: Math.round((100 - overallCorrectPercentage) * 100) / 100,
      },
      questions: questionsWithStats,
      sortedQuestions,
      mostProblematicQuestions,
    };
  }

  /**
   * Verify that all question IDs exist in the question bank (V2 or legacy V1).
   */
  private static courseExamBankLinkColumns: { question_id: boolean; question_id_v2: boolean } | null =
    null;

  private static async getCourseExamBankLinkColumns(): Promise<{
    question_id: boolean;
    question_id_v2: boolean;
  }> {
    if (this.courseExamBankLinkColumns) return this.courseExamBankLinkColumns;

    const res = await pool.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'course_level_exam_questions'
         AND column_name IN ('question_id', 'question_id_v2')`,
    );
    const cols = new Set(res.rows.map((row) => row.column_name));
    this.courseExamBankLinkColumns = {
      question_id: cols.has('question_id'),
      question_id_v2: cols.has('question_id_v2'),
    };
    return this.courseExamBankLinkColumns;
  }

  /** Ensures migration 1700000007004 columns exist (idempotent). */
  private static async ensureCourseExamBankLinkColumns(): Promise<{
    question_id: boolean;
    question_id_v2: boolean;
  }> {
    let cols = await this.getCourseExamBankLinkColumns();
    if (cols.question_id && cols.question_id_v2) return cols;

    if (!cols.question_id_v2) {
      await pool.query(`
        ALTER TABLE course_level_exam_questions
        ADD COLUMN IF NOT EXISTS question_id_v2 INTEGER NULL REFERENCES questions_v2(id) ON DELETE SET NULL
      `);
    }

    if (!cols.question_id) {
      const legacyTable = await pool.query(
        `SELECT 1
         FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'questions'
         LIMIT 1`,
      );
      if ((legacyTable.rowCount ?? 0) > 0) {
        await pool.query(`
          ALTER TABLE course_level_exam_questions
          ADD COLUMN IF NOT EXISTS question_id INTEGER NULL REFERENCES questions(id) ON DELETE SET NULL
        `);
      }
    }

    this.courseExamBankLinkColumns = null;
    return this.getCourseExamBankLinkColumns();
  }

  static async validateQuestionIdsInBank(
    questionIds: number[],
  ): Promise<{ missing: number[] }> {
    if (!questionIds?.length) {
      return { missing: [] };
    }

    const uniqueIds = [...new Set(questionIds)];

    const v2Res = await pool.query(
      `SELECT id FROM questions_v2 WHERE id = ANY($1::int[])`,
      [uniqueIds],
    );
    const found = new Set(v2Res.rows.map((row: { id: number }) => row.id));

    const notInV2 = uniqueIds.filter((id) => !found.has(id));
    if (notInV2.length > 0) {
      const v1Res = await pool.query(
        `SELECT id FROM questions WHERE id = ANY($1::int[])`,
        [notInV2],
      );
      for (const row of v1Res.rows as { id: number }[]) {
        found.add(row.id);
      }
    }

    return { missing: uniqueIds.filter((id) => !found.has(id)) };
  }

  /**
   * Add questions from question bank to course-level exam
   */
  static async addQuestionsFromBank(requester: RequestUser, examId: number, questionIds: number[]) {
    console.log(
      `[addQuestionsFromBank] Called with examId=${examId}, questionIds=${JSON.stringify(questionIds)}, teacherId=${requester.id}`,
    );

    try {
      // Verify exam ownership
      console.log(`[addQuestionsFromBank] Verifying exam ownership for exam ${examId}...`);
      await this.verifyExamOwnership(examId, requester.id);
      console.log(`[addQuestionsFromBank] Exam ownership verified successfully`);
    } catch (error: any) {
      console.error(`[addQuestionsFromBank] Error verifying exam ownership:`, {
        error: error?.message,
        status: error?.status,
        stack: error?.stack,
        examId,
        teacherId: requester.id,
      });
      // Re-throw HTTP errors as-is
      if (error?.status) {
        throw error;
      }
      // Wrap other errors
      throw new HttpError(
        500,
        `Failed to verify exam ownership: ${error?.message || 'Unknown error'}`,
      );
    }

    if (!questionIds || questionIds.length === 0) {
      return 0;
    }

    const previousBankSizeRes = await pool.query(
      `SELECT COUNT(*)::int AS count FROM course_level_exam_questions WHERE exam_id = $1`,
      [examId],
    );
    const previousBankSize = Number(previousBankSizeRes.rows[0]?.count || 0);

    try {
      const bankCols = await this.ensureCourseExamBankLinkColumns();

      // Filter unique IDs from input
      const inputIds = [...new Set(questionIds)];

      // Get existing questions in this exam to prevent duplicates
      const selectParts: string[] = [];
      if (bankCols.question_id) selectParts.push('question_id');
      if (bankCols.question_id_v2) selectParts.push('question_id_v2');

      const existingV1Ids = new Set<number>();
      const existingV2Ids = new Set<number>();
      if (selectParts.length > 0) {
        const existingQsRes = await pool.query(
          `SELECT ${selectParts.join(', ')} FROM course_level_exam_questions WHERE exam_id = $1`,
          [examId],
        );
        if (bankCols.question_id) {
          for (const row of existingQsRes.rows as { question_id?: number | null }[]) {
            if (row.question_id != null) existingV1Ids.add(row.question_id);
          }
        }
        if (bankCols.question_id_v2) {
          for (const row of existingQsRes.rows as { question_id_v2?: number | null }[]) {
            if (row.question_id_v2 != null) existingV2Ids.add(row.question_id_v2);
          }
        }
      }

      // Determine which IDs to actually process
      const uniqueIds = inputIds.filter((id) => !existingV1Ids.has(id) && !existingV2Ids.has(id));

      if (uniqueIds.length === 0) {
        return { addedCount: 0, addedQuestions: [] };
      }

      let addedCount = 0;
      const addedQuestions: any[] = [];

      console.log(`[addQuestionsFromBank] Processing questions to add to exam ${examId}`, {
        examId,
        questionIds: uniqueIds,
        teacherId: requester.id,
      });

      // 1. Try to fetch and insert from V2 (New Question Bank) first
      let v2Questions;
      try {
        v2Questions = await pool.query(
          `SELECT q.id, q.question_text, q.correct_answer_index, qm.media_url
           FROM questions_v2 q
           LEFT JOIN question_media qm ON q.id = qm.question_id
           WHERE q.id = ANY($1::int[])`,
          [uniqueIds],
        );
      } catch (queryError: any) {
        console.error(`[addQuestionsFromBank] Error fetching V2 questions:`, queryError.message);
        throw new HttpError(500, `Failed to fetch questions from bank: ${queryError.message}`);
      }

            // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
      if (v2Questions && v2Questions.rowCount > 0) {
        for (const question of v2Questions.rows) {
          // Get options for this question
          let optionsRes;
          try {
            optionsRes = await pool.query(
              `SELECT option_index, option_type, text_content, image_url
               FROM question_options
               WHERE question_id = $1
               ORDER BY option_index ASC`,
              [question.id],
            );
          } catch (optionsError: any) {
            console.error(
              `[addQuestionsFromBank] Error fetching options for V2 question ${question.id}:`,
              optionsError.message,
            );
            continue;
          }

          const options = optionsRes?.rows || [];
          const optionAValue = options[0]?.text_content || options[0]?.image_url || 'A';
          const optionBValue = options[1]?.text_content || options[1]?.image_url || 'B';
          const optionCValue = options[2]?.text_content || options[2]?.image_url || 'C';
          const optionDValue = options[3]?.text_content || options[3]?.image_url || 'D';

          const optionA = typeof optionAValue === 'string' ? optionAValue.substring(0, 500) : 'A';
          const optionB = typeof optionBValue === 'string' ? optionBValue.substring(0, 500) : 'B';
          const optionC = typeof optionCValue === 'string' ? optionCValue.substring(0, 500) : 'C';
          const optionD = typeof optionDValue === 'string' ? optionDValue.substring(0, 500) : 'D';

          const correctAnswer = String.fromCharCode(65 + (question.correct_answer_index ?? 0)) as
            | 'A'
            | 'B'
            | 'C'
            | 'D';
          const hasImage = question.media_url && question.media_url.trim() !== '';
          const questionType = hasImage ? 'IMAGE' : 'TEXT';

          let questionText: string | null = null;
          let questionImage: string | null = null;

          if (questionType === 'TEXT') {
            questionText =
              question.question_text && question.question_text.trim() !== ''
                ? question.question_text
                : 'السؤال';
            questionImage = null;
          } else {
            questionImage = hasImage ? question.media_url : null;
            questionText = null;
          }

          try {
            const insertCols = [
              'exam_id',
              'type',
              'question_text',
              'question_image',
              'option_a',
              'option_b',
              'option_c',
              'option_d',
              'correct_answer',
              'created_by',
            ];
            const insertVals: unknown[] = [
              examId,
              questionType,
              questionText,
              questionImage,
              optionA,
              optionB,
              optionC,
              optionD,
              correctAnswer,
              requester.id,
            ];
            if (bankCols.question_id_v2) {
              insertCols.push('question_id_v2');
              insertVals.push(question.id);
            }
            const placeholders = insertVals.map((_, index) => `$${index + 1}`).join(', ');
            const result = await pool.query(
              `INSERT INTO course_level_exam_questions (${insertCols.join(', ')})
               VALUES (${placeholders})
               RETURNING *`,
              insertVals,
            );
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
            if (result.rowCount > 0) {
              addedCount++;
              let row = result.rows[0];
              try {
                const snap = await pool.query(
                  `UPDATE course_level_exam_questions cq
                   SET passage_text = p.content, passage_title = p.title
                   FROM questions_v2 q
                   JOIN question_passages p ON p.id = q.passage_id
                   WHERE cq.id = $1 AND q.id = $2
                   RETURNING cq.*`,
                  [row.id, question.id],
                );
                if (snap.rows[0]) row = snap.rows[0];
              } catch {
                // snapshot columns / passages may be missing
              }
              addedQuestions.push(row);
            }
          } catch (insertError: any) {
            console.error(
              `[addQuestionsFromBank] Error inserting V2 question ${question.id}:`,
              insertError.message,
            );
          }
        }
      }

      // 2. Identify remaining IDs from V1
      const addedV2Ids = (v2Questions?.rows ?? []).map((r: { id: number }) => r.id);
      const remainingIds = uniqueIds.filter((id) => !addedV2Ids.includes(id));

      if (remainingIds.length > 0) {
        let v1Questions;
        try {
          v1Questions = await pool.query(
            `SELECT q.id, q.text, q.image, q.correct_answer, q.points
             FROM questions q
             WHERE q.id = ANY($1::int[])`,
            [remainingIds],
          );
        } catch (queryError: any) {
          console.error(`[addQuestionsFromBank] Error fetching V1 questions:`, queryError.message);
          v1Questions = { rowCount: 0, rows: [] };
        }

        for (const question of v1Questions?.rows || []) {
          let choicesRes;
          try {
            choicesRes = await pool.query(
              `SELECT choice_text, is_correct
               FROM question_choices
               WHERE question_id = $1
               ORDER BY id ASC
               LIMIT 4`,
              [question.id],
            );
          } catch (choicesError: any) {
            console.error(
              `[addQuestionsFromBank] Error fetching choices for V1 question ${question.id}:`,
              choicesError.message,
            );
            continue;
          }

          const choices = choicesRes?.rows || [];
          const optionAValue = choices[0]?.choice_text || 'A';
          const optionBValue = choices[1]?.choice_text || 'B';
          const optionCValue = choices[2]?.choice_text || 'C';
          const optionDValue = choices[3]?.choice_text || 'D';

          const optionA = typeof optionAValue === 'string' ? optionAValue.substring(0, 500) : 'A';
          const optionB = typeof optionBValue === 'string' ? optionBValue.substring(0, 500) : 'B';
          const optionC = typeof optionCValue === 'string' ? optionCValue.substring(0, 500) : 'C';
          const optionD = typeof optionDValue === 'string' ? optionDValue.substring(0, 500) : 'D';

          let correctAnswerIndex = 0;
          for (let i = 0; i < choices.length; i++) {
            if (choices[i].is_correct) {
              correctAnswerIndex = i;
              break;
            }
          }

          const correctAnswer = String.fromCharCode(65 + correctAnswerIndex) as
            | 'A'
            | 'B'
            | 'C'
            | 'D';
          const hasImage = question.image && question.image.trim() !== '';
          const questionType = hasImage ? 'IMAGE' : 'TEXT';

          let questionText: string | null = null;
          let questionImage: string | null = null;

          if (questionType === 'TEXT') {
            questionText = question.text && question.text.trim() !== '' ? question.text : 'السؤال';
            questionImage = null;
          } else {
            questionImage = hasImage ? question.image : null;
            questionText = null;
          }

          try {
            const insertCols = [
              'exam_id',
              'type',
              'question_text',
              'question_image',
              'option_a',
              'option_b',
              'option_c',
              'option_d',
              'correct_answer',
              'created_by',
            ];
            const insertVals: unknown[] = [
              examId,
              questionType,
              questionText,
              questionImage,
              optionA,
              optionB,
              optionC,
              optionD,
              correctAnswer,
              requester.id,
            ];
            if (bankCols.question_id) {
              insertCols.push('question_id');
              insertVals.push(question.id);
            }
            const placeholders = insertVals.map((_, index) => `$${index + 1}`).join(', ');
            const result = await pool.query(
              `INSERT INTO course_level_exam_questions (${insertCols.join(', ')})
               VALUES (${placeholders})
               RETURNING *`,
              insertVals,
            );
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
            if (result.rowCount > 0) {
              addedCount++;
              addedQuestions.push(result.rows[0]);
            }
          } catch (insertError: any) {
            console.error(
              `[addQuestionsFromBank] Error inserting V1 question ${question.id}:`,
              insertError.message,
            );
          }
        }
      }

      // 4. Sync questions_count when it was tracking the full bank
      await this.syncQuestionsCountAfterAdd(examId, previousBankSize);
      const countRes = await pool.query(
        `SELECT COUNT(*) as count FROM course_level_exam_questions WHERE exam_id = $1`,
        [examId],
      );
      const actualCount = parseInt(countRes.rows[0]?.count || '0', 10);

      console.log(`[addQuestionsFromBank] Finished. Total questions added: ${addedCount}. Bank size: ${actualCount}`);
      return { addedCount, addedQuestions };
    } catch (error: any) {
      // If it's already an HttpError, re-throw it
      if (error?.status) {
        console.error('[addQuestionsFromBank] HttpError caught:', {
          status: error.status,
          message: error.message,
          examId,
          questionIds,
          teacherId: requester.id,
        });
        throw error;
      }
      // Wrap unexpected errors
      console.error('[addQuestionsFromBank] Unexpected error in addQuestionsFromBank:', {
        message: error?.message,
        stack: error?.stack,
        name: error?.name,
        code: error?.code,
        detail: error?.detail,
        constraint: error?.constraint,
        table: error?.table,
        column: error?.column,
        examId,
        questionIds,
        teacherId: requester.id,
        errorString: String(error),
        fullError: error,
      });
      throw new HttpError(
        500,
        `Failed to add questions from bank: ${error?.message || 'Unknown error'} `,
      );
    }
  }

  /**
   * Verify exam ownership
   */
  private static async verifyExamOwnership(examId: number, teacherId: number): Promise<void> {
    try {
      console.log(`[verifyExamOwnership] Checking exam ${examId} for teacher ${teacherId}`);
      const examRes = await pool.query(
        `SELECT e.id, COALESCE(e.teacher_id, c.teacher_id) AS teacher_id,
                COALESCE(e.exam_scope, 'course') AS exam_scope
         FROM course_level_exams e
         LEFT JOIN courses c ON e.course_id = c.id
         WHERE e.id = $1`,
        [examId],
      );

      console.log(`[verifyExamOwnership] Query result: `, {
        rowCount: examRes.rowCount,
        examId: examRes.rows[0]?.id,
        teacherId: examRes.rows[0]?.teacher_id,
        requestedTeacherId: teacherId,
      });

      if (!examRes.rowCount) {
        console.error(`[verifyExamOwnership] Exam ${examId} not found`);
        throw new HttpError(404, 'Exam not found');
      }

      if (examRes.rows[0].teacher_id !== teacherId) {
        console.error(
          `[verifyExamOwnership] Teacher ${teacherId} does not own exam ${examId} (owner: ${examRes.rows[0].teacher_id})`,
        );
        throw new HttpError(403, 'You do not own this exam');
      }

      console.log(`[verifyExamOwnership] Ownership verified successfully`);
    } catch (error: any) {
      console.error(`[verifyExamOwnership] Error: `, {
        message: error?.message,
        status: error?.status,
        stack: error?.stack,
        examId,
        teacherId,
      });
      throw error;
    }
  }

  /**
   * قائمة تسليمات الامتحان الشامل للمدرس مع الأسئلة الخاطئة والمتروكة وإجابة كل طالب.
   */
  static async listSubmissionsWithWrongQuestions(examId: number) {
    const examRes = await pool.query(
      `SELECT id, questions_count, question_display_mode FROM course_level_exams WHERE id = $1`,
      [examId],
    );
    if (!examRes.rowCount) return [];
    const exam = examRes.rows[0];
    await this.expireOverdueAttemptsForExam(examId);

    const questionsRes = await pool.query(
      `SELECT id, type, question_text, question_image, option_a, option_b, option_c, option_d, correct_answer
       FROM course_level_exam_questions
       WHERE exam_id = $1
       ORDER BY created_at ASC, id ASC`,
      [examId],
    );
    const questionsById = new Map(questionsRes.rows.map((q) => [Number(q.id), q]));
    const allQuestionIds = questionsRes.rows.map((q) => Number(q.id));

    const subsRes = await pool.query(
      `SELECT
         a.id as submission_id,
         a.student_id,
         a.attempt_number,
         a.status,
         a.total_grade,
         a.obtained_grade,
         a.started_at,
         a.submitted_at,
         a.attempt_expire_at,
         a.last_autosave_at,
         a.timed_out,
         a.selected_question_ids,
         CASE
           WHEN a.status = 'submitted' AND a.obtained_grade >= (a.total_grade * 0.5) THEN true
           ELSE false
         END as passed,
         u.name,
         u.email,
         u.phone
       FROM course_level_exam_attempts a
       JOIN users u ON a.student_id = u.id AND u.deleted_at IS NULL
       JOIN course_level_exams ex ON ex.id = a.exam_id
       WHERE a.exam_id = $1 AND a.status IN ('submitted', 'in_progress')
         AND (
           COALESCE(ex.exam_scope, 'course') = 'public'
           OR ex.course_id IS NULL
           OR EXISTS (
             SELECT 1 FROM enrollments en
             WHERE en.user_id = a.student_id AND en.course_id = ex.course_id
           )
         )
       ORDER BY CASE WHEN a.status = 'in_progress' THEN 0 ELSE 1 END,
         a.submitted_at DESC NULLS LAST, a.started_at DESC`,
      [examId],
    );

    if (!subsRes.rowCount) {
      return [];
    }

    const attemptIds = subsRes.rows.map((r) => Number(r.submission_id));
    const answersRes = await pool.query(
      `SELECT
         a.attempt_id,
         a.question_id,
         a.selected_answer,
         a.is_correct
       FROM course_level_exam_answers a
       WHERE a.attempt_id = ANY($1::int[])`,
      [attemptIds],
    );

    const answersByAttempt = new Map<number, Map<number, any>>();
    for (const row of answersRes.rows) {
      const attemptId = Number(row.attempt_id);
      const byQuestion = answersByAttempt.get(attemptId) || new Map();
      byQuestion.set(Number(row.question_id), row);
      answersByAttempt.set(attemptId, byQuestion);
    }

    return subsRes.rows.map((row) => {
      const inProgress = row.status === 'in_progress';
      const answers = answersByAttempt.get(Number(row.submission_id)) || new Map();
      const questionIds = this.resolveAttemptQuestionIds(
        exam,
        row,
        allQuestionIds,
        inProgress ? undefined : { freezeSubmitted: true, answeredIds: [...answers.keys()] },
      );
      const wrong: any[] = [];
      let answeredCount = 0;
      for (const questionId of questionIds) {
        const question = questionsById.get(questionId);
        if (!question) continue;
        if (String(question.type || '').toUpperCase() === 'ESSAY') continue;
        const answer = answers.get(questionId);
        const selected = answer?.selected_answer
          ? String(answer.selected_answer).trim().toUpperCase()
          : null;
        if (selected) answeredCount += 1;
        if (inProgress) continue;
        if (answer ? Boolean(answer.is_correct) : false) continue;
        wrong.push(this.mapCourseWrongQuestion(question, answer));
      }
      const questionsCount = questionIds.length;
      const unansweredCount = Math.max(0, questionsCount - answeredCount);
      const obtained = Number(row.obtained_grade ?? 0);
      const maxGrade = Number(row.total_grade ?? questionsCount);
      const percentage = maxGrade > 0 ? Math.round((obtained / maxGrade) * 100) : 0;

      return {
        ...row,
        obtained_grade: inProgress ? null : obtained,
        total_grade: maxGrade,
        max_grade: maxGrade,
        percentage: inProgress ? null : percentage,
        in_progress: inProgress,
        exam_status: inProgress ? 'in_progress' : row.timed_out ? 'timed_out' : 'submitted',
        timed_out: Boolean(row.timed_out),
        remaining_seconds: inProgress ? remainingSeconds(row.attempt_expire_at) : null,
        questions_count: questionsCount,
        answered_count: answeredCount,
        unanswered_count: inProgress ? unansweredCount : unansweredCount,
        wrong_questions: inProgress ? [] : wrong,
        wrong_questions_count: inProgress ? 0 : wrong.length,
      };
    });
  }
}
