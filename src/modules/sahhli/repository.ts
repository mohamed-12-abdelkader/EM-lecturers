import pool from '../../db/pool';

export type SahhliHomework = {
  id: number;
  teacher_id: number;
  tenant_id: number | null;
  title: string;
  total_score: string | number;
  key_status: 'processing' | 'ready' | 'failed';
  key_stage: string | null;
  key_error: string | null;
  key_ocr_text: string | null;
  created_at: string;
  updated_at: string;
};

export type SahhliQuestion = {
  id: number;
  homework_id: number;
  question_no: string;
  sort_order: number;
  question_type: 'mcq' | 'essay' | 'problem' | 'unknown';
  question_text: string | null;
  options_json: unknown;
  correct_answer: string | null;
  max_score: string | number;
  page_index: number | null;
  unclear: boolean;
};

export class SahhliRepository {
  static async teacherOwnsHomework(teacherId: number, homeworkId: number): Promise<boolean> {
    const r = await pool.query(
      `SELECT 1 FROM sahhli_homeworks WHERE id = $1 AND teacher_id = $2`,
      [homeworkId, teacherId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  static async teacherOwnsCorrection(teacherId: number, correctionId: number): Promise<boolean> {
    const r = await pool.query(
      `SELECT 1 FROM sahhli_corrections WHERE id = $1 AND teacher_id = $2`,
      [correctionId, teacherId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  static async createHomework(input: {
    teacherId: number;
    tenantId: number | null;
    title: string;
    totalScore: number;
  }): Promise<SahhliHomework> {
    const r = await pool.query(
      `INSERT INTO sahhli_homeworks (teacher_id, tenant_id, title, total_score, key_status, key_stage)
       VALUES ($1, $2, $3, $4, 'processing', 'queued')
       RETURNING *`,
      [input.teacherId, input.tenantId, input.title, input.totalScore],
    );
    return r.rows[0];
  }

  static async listTeacherHomeworks(teacherId: number) {
    const r = await pool.query(
      `SELECT h.*,
              (SELECT COUNT(*)::int FROM sahhli_key_pages p WHERE p.homework_id = h.id) AS key_pages_count,
              (SELECT COUNT(*)::int FROM sahhli_corrections c WHERE c.homework_id = h.id) AS corrections_count
       FROM sahhli_homeworks h
       WHERE h.teacher_id = $1
       ORDER BY h.created_at DESC`,
      [teacherId],
    );
    return r.rows;
  }

  static async getHomework(id: number): Promise<SahhliHomework | null> {
    const r = await pool.query(`SELECT * FROM sahhli_homeworks WHERE id = $1`, [id]);
    return r.rows[0] ?? null;
  }

  static async updateHomework(
    id: number,
    teacherId: number,
    patch: {
      title?: string;
      total_score?: number;
      key_status?: string;
      key_stage?: string | null;
      key_error?: string | null;
      key_ocr_text?: string | null;
    },
  ) {
    const fields: string[] = [];
    const values: unknown[] = [];
    const add = (col: string, val: unknown) => {
      values.push(val);
      fields.push(`${col} = $${values.length}`);
    };
    if (patch.title != null) add('title', patch.title);
    if (patch.total_score != null) add('total_score', patch.total_score);
    if (patch.key_status != null) add('key_status', patch.key_status);
    if (patch.key_stage !== undefined) add('key_stage', patch.key_stage);
    if (patch.key_error !== undefined) add('key_error', patch.key_error);
    if (patch.key_ocr_text !== undefined) add('key_ocr_text', patch.key_ocr_text);
    if (!fields.length) return this.getHomework(id);
    values.push(id, teacherId);
    const r = await pool.query(
      `UPDATE sahhli_homeworks SET ${fields.join(', ')}, updated_at = NOW()
       WHERE id = $${values.length - 1} AND teacher_id = $${values.length}
       RETURNING *`,
      values,
    );
    return r.rows[0] ?? null;
  }

  static async deleteHomework(id: number, teacherId: number) {
    const pages = await this.listKeyPages(id);
    const corrections = await pool.query(
      `SELECT id FROM sahhli_corrections WHERE homework_id = $1 AND teacher_id = $2`,
      [id, teacherId],
    );
    const correctionPages: Array<{ file_path: string }> = [];
    for (const row of corrections.rows) {
      correctionPages.push(...(await this.listCorrectionPages(row.id)));
    }
    const r = await pool.query(
      `DELETE FROM sahhli_homeworks WHERE id = $1 AND teacher_id = $2 RETURNING id`,
      [id, teacherId],
    );
    return { deleted: (r.rowCount ?? 0) > 0, files: [...pages, ...correctionPages].map((p) => p.file_path) };
  }

  static async addKeyPage(input: {
    homeworkId: number;
    pageIndex: number;
    filePath: string;
    fileName?: string;
    fileType?: string;
  }) {
    const r = await pool.query(
      `INSERT INTO sahhli_key_pages (homework_id, page_index, file_path, file_name, file_type)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [input.homeworkId, input.pageIndex, input.filePath, input.fileName ?? null, input.fileType ?? null],
    );
    return r.rows[0];
  }

  static async listKeyPages(homeworkId: number) {
    const r = await pool.query(
      `SELECT * FROM sahhli_key_pages WHERE homework_id = $1 ORDER BY page_index, id`,
      [homeworkId],
    );
    return r.rows;
  }

  static async deleteKeyPages(homeworkId: number) {
    const pages = await this.listKeyPages(homeworkId);
    await pool.query(`DELETE FROM sahhli_key_pages WHERE homework_id = $1`, [homeworkId]);
    return pages;
  }

  static async setKeyPageOcr(pageId: number, ocrText: string) {
    await pool.query(`UPDATE sahhli_key_pages SET ocr_text = $2 WHERE id = $1`, [pageId, ocrText]);
  }

  static async replaceQuestions(
    homeworkId: number,
    questions: Array<{
      question_no: string;
      sort_order: number;
      question_type: string;
      question_text?: string | null;
      options?: unknown;
      correct_answer?: string | null;
      max_score: number;
      page_index?: number | null;
      unclear?: boolean;
    }>,
  ) {
    await pool.query(`DELETE FROM sahhli_questions WHERE homework_id = $1`, [homeworkId]);
    if (!questions.length) return [];
    const rows = questions.map((q) => ({
      question_no: q.question_no,
      sort_order: q.sort_order,
      question_type: q.question_type,
      question_text: q.question_text ?? null,
      options_json: q.options ?? [],
      correct_answer: q.correct_answer ?? null,
      max_score: q.max_score,
      page_index: q.page_index ?? null,
      unclear: Boolean(q.unclear),
    }));
    const r = await pool.query(
      `INSERT INTO sahhli_questions (
         homework_id, question_no, sort_order, question_type, question_text,
         options_json, correct_answer, max_score, page_index, unclear
       )
       SELECT $1, x.question_no, x.sort_order, x.question_type, x.question_text,
              COALESCE(x.options_json, '[]'::jsonb), x.correct_answer, x.max_score, x.page_index, x.unclear
       FROM jsonb_to_recordset($2::jsonb) AS x(
         question_no TEXT, sort_order INTEGER, question_type TEXT, question_text TEXT,
         options_json JSONB, correct_answer TEXT, max_score NUMERIC, page_index INTEGER, unclear BOOLEAN
       )
       RETURNING *`,
      [homeworkId, JSON.stringify(rows)],
    );
    return r.rows.sort((a, b) => a.sort_order - b.sort_order);
  }

  static async listQuestions(homeworkId: number): Promise<SahhliQuestion[]> {
    const r = await pool.query(
      `SELECT * FROM sahhli_questions WHERE homework_id = $1 ORDER BY sort_order, id`,
      [homeworkId],
    );
    return r.rows;
  }

  static async redistributeScores(homeworkId: number, totalScore: number) {
    const questions = await this.listQuestions(homeworkId);
    if (!questions.length) return;
    const each = Number((totalScore / questions.length).toFixed(2));
    await pool.query(`UPDATE sahhli_questions SET max_score = $2 WHERE homework_id = $1`, [
      homeworkId,
      each,
    ]);
  }

  static async createCorrection(input: {
    homeworkId: number;
    teacherId: number;
    studentName?: string | null;
  }) {
    const r = await pool.query(
      `INSERT INTO sahhli_corrections (homework_id, teacher_id, student_name, status, stage)
       VALUES ($1, $2, $3, 'uploaded', 'uploaded') RETURNING *`,
      [input.homeworkId, input.teacherId, input.studentName?.trim() || null],
    );
    return r.rows[0];
  }

  static async getCorrection(id: number) {
    const r = await pool.query(`SELECT * FROM sahhli_corrections WHERE id = $1`, [id]);
    return r.rows[0] ?? null;
  }

  static async listCorrections(homeworkId: number, teacherId: number) {
    const r = await pool.query(
      `SELECT * FROM sahhli_corrections
       WHERE homework_id = $1 AND teacher_id = $2
       ORDER BY created_at DESC`,
      [homeworkId, teacherId],
    );
    return r.rows;
  }

  static async addCorrectionPage(input: {
    correctionId: number;
    pageIndex: number;
    filePath: string;
    fileName?: string;
    fileType?: string;
  }) {
    const r = await pool.query(
      `INSERT INTO sahhli_correction_pages (correction_id, page_index, file_path, file_name, file_type)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [input.correctionId, input.pageIndex, input.filePath, input.fileName ?? null, input.fileType ?? null],
    );
    return r.rows[0];
  }

  static async listCorrectionPages(correctionId: number) {
    const r = await pool.query(
      `SELECT * FROM sahhli_correction_pages WHERE correction_id = $1 ORDER BY page_index, id`,
      [correctionId],
    );
    return r.rows;
  }

  static async setCorrectionPageOcr(pageId: number, ocrText: string) {
    await pool.query(`UPDATE sahhli_correction_pages SET ocr_text = $2 WHERE id = $1`, [pageId, ocrText]);
  }

  static async updateCorrection(id: number, patch: Record<string, unknown>) {
    const allowed = [
      'status',
      'stage',
      'error_message',
      'ocr_text',
      'total_awarded',
      'total_max',
      'percent',
      'correct_count',
      'wrong_count',
      'review_count',
      'student_name',
      'finished_at',
    ];
    const fields: string[] = [];
    const values: unknown[] = [];
    for (const key of allowed) {
      if (patch[key] !== undefined) {
        values.push(patch[key]);
        fields.push(`${key} = $${values.length}`);
      }
    }
    if (!fields.length) return this.getCorrection(id);
    values.push(id);
    const r = await pool.query(
      `UPDATE sahhli_corrections SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values,
    );
    return r.rows[0] ?? null;
  }

  static async replaceGrades(
    correctionId: number,
    grades: Array<{
      question_id: number;
      student_answer?: string | null;
      correct_answer?: string | null;
      result: 'correct' | 'wrong' | 'review';
      awarded_score: number;
      max_score: number;
      explanation?: string | null;
      student_page_path?: string | null;
    }>,
  ) {
    await pool.query(`DELETE FROM sahhli_grades WHERE correction_id = $1`, [correctionId]);
    if (!grades.length) return;
    const rows = grades.map((g) => ({
      question_id: g.question_id,
      student_answer: g.student_answer ?? null,
      correct_answer: g.correct_answer ?? null,
      result: g.result,
      awarded_score: g.awarded_score,
      max_score: g.max_score,
      explanation: g.explanation ?? null,
      student_page_path: g.student_page_path ?? null,
    }));
    await pool.query(
      `INSERT INTO sahhli_grades (
         correction_id, question_id, student_answer, correct_answer, result,
         awarded_score, max_score, explanation, student_page_path
       )
       SELECT $1, x.question_id, x.student_answer, x.correct_answer, x.result,
              x.awarded_score, x.max_score, x.explanation, x.student_page_path
       FROM jsonb_to_recordset($2::jsonb) AS x(
         question_id INTEGER, student_answer TEXT, correct_answer TEXT, result TEXT,
         awarded_score NUMERIC, max_score NUMERIC, explanation TEXT, student_page_path TEXT
       )`,
      [correctionId, JSON.stringify(rows)],
    );
  }

  static async listGrades(correctionId: number) {
    const r = await pool.query(
      `SELECT g.*, q.question_no, q.question_text, q.question_type, q.sort_order
       FROM sahhli_grades g
       JOIN sahhli_questions q ON q.id = g.question_id
       WHERE g.correction_id = $1
       ORDER BY q.sort_order, q.id`,
      [correctionId],
    );
    return r.rows;
  }

  static async getGradeForTeacher(gradeId: number, teacherId: number) {
    const r = await pool.query(
      `SELECT g.*, c.teacher_id, c.id AS correction_id
       FROM sahhli_grades g
       JOIN sahhli_corrections c ON c.id = g.correction_id
       WHERE g.id = $1 AND c.teacher_id = $2`,
      [gradeId, teacherId],
    );
    return r.rows[0] ?? null;
  }

  static async updateGrade(
    gradeId: number,
    patch: { awarded_score?: number; result?: string; student_answer?: string; explanation?: string },
  ) {
    const fields: string[] = ['teacher_edited = TRUE', 'updated_at = NOW()'];
    const values: unknown[] = [];
    const add = (col: string, val: unknown) => {
      values.push(val);
      fields.push(`${col} = $${values.length}`);
    };
    if (patch.awarded_score != null) add('awarded_score', patch.awarded_score);
    if (patch.result != null) add('result', patch.result);
    if (patch.student_answer != null) add('student_answer', patch.student_answer);
    if (patch.explanation != null) add('explanation', patch.explanation);
    values.push(gradeId);
    const r = await pool.query(
      `UPDATE sahhli_grades SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values,
    );
    return r.rows[0] ?? null;
  }

  static async recomputeCorrectionTotals(correctionId: number) {
    const grades = await this.listGrades(correctionId);
    const totalAwarded = grades.reduce((s, g) => s + Number(g.awarded_score || 0), 0);
    const totalMax = grades.reduce((s, g) => s + Number(g.max_score || 0), 0);
    const correct = grades.filter((g) => g.result === 'correct').length;
    const wrong = grades.filter((g) => g.result === 'wrong').length;
    const review = grades.filter((g) => g.result === 'review').length;
    const percent = totalMax > 0 ? Number(((totalAwarded / totalMax) * 100).toFixed(2)) : 0;
    return this.updateCorrection(correctionId, {
      total_awarded: Number(totalAwarded.toFixed(2)),
      total_max: Number(totalMax.toFixed(2)),
      percent,
      correct_count: correct,
      wrong_count: wrong,
      review_count: review,
    });
  }
}
