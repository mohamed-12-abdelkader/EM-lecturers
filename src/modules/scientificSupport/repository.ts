import pool from '../../db/pool';
import type {
  KnowledgeOwnerType,
  ProcessingStatus,
  ScientificKnowledgeFile,
  ScientificLesson,
} from './types';

export class ScientificSupportRepository {
  static async listSubjectsForAdmin(): Promise<any[]> {
    const result = await pool.query(
      `SELECT
         s.id,
         s.name,
         s.description,
         s.image_url,
         s.is_active,
         s.question_bank_id,
         qb.name AS question_bank_name,
         g.name AS grade_name,
         (SELECT COUNT(*)::int FROM scientific_lessons sl WHERE sl.subject_id = s.id) AS lessons_count,
         (SELECT COUNT(*)::int FROM teacher_subjects ts WHERE ts.subject_id = s.id) AS teachers_count,
         (SELECT COUNT(*)::int FROM scientific_knowledge_files f WHERE f.subject_id = s.id) AS files_count
       FROM subjects s
       LEFT JOIN question_banks qb ON qb.id = s.question_bank_id
       LEFT JOIN grades g ON g.id = qb.grade_id
       ORDER BY s.name ASC`,
    );
    return result.rows;
  }

  static async getSubjectById(subjectId: number): Promise<any | null> {
    const result = await pool.query(
      `SELECT
         s.*,
         qb.name AS question_bank_name,
         g.name AS grade_name
       FROM subjects s
       LEFT JOIN question_banks qb ON qb.id = s.question_bank_id
       LEFT JOIN grades g ON g.id = qb.grade_id
       WHERE s.id = $1`,
      [subjectId],
    );
    return result.rows[0] ?? null;
  }

  static async setSubjectActive(subjectId: number, isActive: boolean): Promise<any | null> {
    const result = await pool.query(
      `UPDATE subjects SET is_active = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [subjectId, isActive],
    );
    return result.rows[0] ?? null;
  }

  static async teacherHasSubject(teacherId: number, subjectId: number): Promise<boolean> {
    const result = await pool.query(
      `SELECT 1 FROM teacher_subjects WHERE teacher_id = $1 AND subject_id = $2 LIMIT 1`,
      [teacherId, subjectId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  static async listTeacherSubjectIds(teacherId: number): Promise<number[]> {
    const result = await pool.query<{ subject_id: number }>(
      `SELECT subject_id FROM teacher_subjects WHERE teacher_id = $1`,
      [teacherId],
    );
    return result.rows.map((r) => Number(r.subject_id));
  }

  static async listTeacherSubjects(teacherId: number): Promise<any[]> {
    const result = await pool.query(
      `SELECT
         s.id,
         s.name,
         s.description,
         s.image_url,
         s.is_active,
         qb.name AS question_bank_name,
         g.name AS grade_name,
         (SELECT COUNT(*)::int FROM scientific_lessons sl
           WHERE sl.subject_id = s.id AND sl.is_active = TRUE) AS lessons_count,
         (SELECT COUNT(*)::int FROM scientific_knowledge_files f
           WHERE f.subject_id = s.id AND f.owner_type = 'admin') AS admin_files_count,
         (SELECT COUNT(*)::int FROM scientific_knowledge_files f
           WHERE f.subject_id = s.id AND f.owner_type = 'teacher' AND f.owner_id = $1) AS teacher_files_count
       FROM teacher_subjects ts
       JOIN subjects s ON s.id = ts.subject_id
       LEFT JOIN question_banks qb ON qb.id = s.question_bank_id
       LEFT JOIN grades g ON g.id = qb.grade_id
       WHERE ts.teacher_id = $1 AND s.is_active = TRUE
       ORDER BY s.name ASC`,
      [teacherId],
    );
    return result.rows;
  }

  static async listLessons(subjectId: number, activeOnly = false): Promise<ScientificLesson[]> {
    const result = await pool.query<ScientificLesson>(
      `SELECT
         sl.*,
         (SELECT COUNT(*)::int FROM scientific_knowledge_files f WHERE f.lesson_id = sl.id) AS files_count,
         (SELECT COUNT(*)::int FROM scientific_knowledge_files f
           WHERE f.lesson_id = sl.id AND f.owner_type = 'admin') AS admin_files_count,
         (SELECT COUNT(*)::int FROM scientific_knowledge_files f
           WHERE f.lesson_id = sl.id AND f.owner_type = 'teacher') AS teacher_files_count
       FROM scientific_lessons sl
       WHERE sl.subject_id = $1
         ${activeOnly ? 'AND sl.is_active = TRUE' : ''}
       ORDER BY sl.order_num ASC, sl.id ASC`,
      [subjectId],
    );
    return result.rows;
  }

  static async getLesson(lessonId: number): Promise<ScientificLesson | null> {
    const result = await pool.query<ScientificLesson>(
      `SELECT * FROM scientific_lessons WHERE id = $1`,
      [lessonId],
    );
    return result.rows[0] ?? null;
  }

  static async createLesson(input: {
    subject_id: number;
    name: string;
    description?: string | null;
    order_num?: number;
    is_active?: boolean;
  }): Promise<ScientificLesson> {
    let orderNum = input.order_num;
    if (orderNum == null) {
      const max = await pool.query<{ m: number | null }>(
        `SELECT MAX(order_num) AS m FROM scientific_lessons WHERE subject_id = $1`,
        [input.subject_id],
      );
      orderNum = Number(max.rows[0]?.m ?? 0) + 1;
    }
    const result = await pool.query<ScientificLesson>(
      `INSERT INTO scientific_lessons (subject_id, name, description, order_num, is_active)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        input.subject_id,
        input.name,
        input.description ?? null,
        orderNum,
        input.is_active ?? true,
      ],
    );
    return result.rows[0];
  }

  static async updateLesson(
    lessonId: number,
    input: {
      name?: string;
      description?: string | null;
      order_num?: number;
      is_active?: boolean;
    },
  ): Promise<ScientificLesson | null> {
    const fields: string[] = [];
    const values: any[] = [];
    let i = 1;
    if (input.name !== undefined) {
      fields.push(`name = $${i++}`);
      values.push(input.name);
    }
    if (input.description !== undefined) {
      fields.push(`description = $${i++}`);
      values.push(input.description);
    }
    if (input.order_num !== undefined) {
      fields.push(`order_num = $${i++}`);
      values.push(input.order_num);
    }
    if (input.is_active !== undefined) {
      fields.push(`is_active = $${i++}`);
      values.push(input.is_active);
    }
    if (!fields.length) return this.getLesson(lessonId);
    values.push(lessonId);
    const result = await pool.query<ScientificLesson>(
      `UPDATE scientific_lessons SET ${fields.join(', ')} WHERE id = $${i} RETURNING *`,
      values,
    );
    return result.rows[0] ?? null;
  }

  static async deleteLesson(lessonId: number): Promise<boolean> {
    const result = await pool.query(`DELETE FROM scientific_lessons WHERE id = $1`, [lessonId]);
    return (result.rowCount ?? 0) > 0;
  }

  static async findOrCreateLegacyLesson(subjectId: number): Promise<ScientificLesson> {
    const existing = await pool.query<ScientificLesson>(
      `SELECT * FROM scientific_lessons
       WHERE subject_id = $1 AND name = 'ترحيل سابق'
       ORDER BY id ASC LIMIT 1`,
      [subjectId],
    );
    if (existing.rows[0]) return existing.rows[0];
    return this.createLesson({
      subject_id: subjectId,
      name: 'ترحيل سابق',
      description: 'ملفات تم ترحيلها تلقائياً من النظام القديم',
      order_num: 9999,
      is_active: true,
    });
  }

  static async createFile(input: {
    subject_id: number;
    lesson_id: number;
    owner_type: KnowledgeOwnerType;
    owner_id: number;
    tenant_teacher_id?: number | null;
    file_name: string;
    file_path: string;
    file_size?: number | null;
    file_type?: string | null;
    content_text?: string | null;
    processing_status?: ProcessingStatus;
  }): Promise<ScientificKnowledgeFile> {
    const result = await pool.query<ScientificKnowledgeFile>(
      `INSERT INTO scientific_knowledge_files
         (subject_id, lesson_id, owner_type, owner_id, tenant_teacher_id,
          file_name, file_path, file_size, file_type, content_text, processing_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        input.subject_id,
        input.lesson_id,
        input.owner_type,
        input.owner_id,
        input.tenant_teacher_id ?? null,
        input.file_name,
        input.file_path,
        input.file_size ?? null,
        input.file_type ?? null,
        input.content_text ?? null,
        input.processing_status ?? 'pending',
      ],
    );
    return result.rows[0];
  }

  static async getFile(fileId: number): Promise<ScientificKnowledgeFile | null> {
    const result = await pool.query<ScientificKnowledgeFile>(
      `SELECT * FROM scientific_knowledge_files WHERE id = $1`,
      [fileId],
    );
    return result.rows[0] ?? null;
  }

  static async listFilesForLesson(
    lessonId: number,
    opts: { ownerType?: KnowledgeOwnerType; ownerId?: number } = {},
  ): Promise<ScientificKnowledgeFile[]> {
    const clauses = ['lesson_id = $1'];
    const values: any[] = [lessonId];
    let i = 2;
    if (opts.ownerType) {
      clauses.push(`owner_type = $${i++}`);
      values.push(opts.ownerType);
    }
    if (opts.ownerId != null) {
      clauses.push(`owner_id = $${i++}`);
      values.push(opts.ownerId);
    }
    const result = await pool.query<ScientificKnowledgeFile>(
      `SELECT * FROM scientific_knowledge_files
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC`,
      values,
    );
    return result.rows;
  }

  static async listLessonFilesForTeacher(
    lessonId: number,
    teacherId: number,
  ): Promise<{ adminFiles: ScientificKnowledgeFile[]; teacherFiles: ScientificKnowledgeFile[] }> {
    const adminFiles = await this.listFilesForLesson(lessonId, { ownerType: 'admin' });
    const teacherFiles = await this.listFilesForLesson(lessonId, {
      ownerType: 'teacher',
      ownerId: teacherId,
    });
    return { adminFiles, teacherFiles };
  }

  static async updateFileStatus(
    fileId: number,
    status: ProcessingStatus,
    opts: { error?: string | null; contentText?: string | null } = {},
  ): Promise<ScientificKnowledgeFile | null> {
    const result = await pool.query<ScientificKnowledgeFile>(
      `UPDATE scientific_knowledge_files
       SET processing_status = $2,
           processing_error = $3,
           content_text = COALESCE($4, content_text),
           processed_at = CASE WHEN $2 = 'completed' THEN NOW() ELSE processed_at END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [fileId, status, opts.error ?? null, opts.contentText ?? null],
    );
    return result.rows[0] ?? null;
  }

  static async deleteFile(fileId: number): Promise<ScientificKnowledgeFile | null> {
    const result = await pool.query<ScientificKnowledgeFile>(
      `DELETE FROM scientific_knowledge_files WHERE id = $1 RETURNING *`,
      [fileId],
    );
    return result.rows[0] ?? null;
  }

  static async createJob(fileId: number): Promise<number> {
    const result = await pool.query<{ id: number }>(
      `INSERT INTO scientific_knowledge_jobs (file_id, status) VALUES ($1, 'pending') RETURNING id`,
      [fileId],
    );
    return Number(result.rows[0].id);
  }

  static async finishJob(
    jobId: number,
    status: 'completed' | 'failed',
    error?: string | null,
  ): Promise<void> {
    await pool.query(
      `UPDATE scientific_knowledge_jobs
       SET status = $2, error = $3, finished_at = NOW()
       WHERE id = $1`,
      [jobId, status, error ?? null],
    );
  }

  static async listCompletedFilesForSubjects(subjectIds: number[]): Promise<
    Array<{
      id: number;
      subject_id: number;
      lesson_id: number;
      owner_type: KnowledgeOwnerType;
      owner_id: number;
      content_text: string;
    }>
  > {
    if (!subjectIds.length) return [];
    const result = await pool.query(
      `SELECT id, subject_id, lesson_id, owner_type, owner_id, content_text
       FROM scientific_knowledge_files
       WHERE subject_id = ANY($1::int[])
         AND processing_status = 'completed'
         AND content_text IS NOT NULL
         AND length(trim(content_text)) > 0`,
      [subjectIds],
    );
    return result.rows;
  }

  static async countKnowledgeForTeacher(teacherId: number, subjectIds: number[]): Promise<number> {
    if (!subjectIds.length) return 0;
    const result = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM scientific_knowledge_files
       WHERE subject_id = ANY($1::int[])
         AND processing_status = 'completed'
         AND (
           owner_type = 'admin'
           OR (owner_type = 'teacher' AND owner_id = $2)
         )`,
      [subjectIds, teacherId],
    );
    return Number(result.rows[0]?.c ?? 0);
  }
}
