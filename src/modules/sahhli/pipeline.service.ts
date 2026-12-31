import { logger } from '../../utils';
import { normalizeArabic, normalizeQuestionNo, SahhliAiService } from './ai.service';
import { SahhliRepository } from './repository';

const running = new Set<string>();
const gradeQueue: number[] = [];
let activeGrades = 0;
const MAX_PARALLEL_GRADES = Math.max(1, Number(process.env.SAHHLI_GRADE_CONCURRENCY) || 3);

function equalScore(total: number, count: number): number {
  if (count <= 0) return 0;
  return Number((total / count).toFixed(2));
}

function extractLetter(value: string): string {
  const raw = String(value || '').trim();
  const m = raw.match(/^([أابجدهـabcdABCD١٢٣٤1234])(?:\s*[\)\.\-:]|$)/);
  return m ? m[1] : '';
}

function questionOptions(options: unknown): string[] {
  if (Array.isArray(options)) return options.map((item) => String(item));
  if (typeof options === 'string') {
    try {
      const parsed = JSON.parse(options);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function isMcqQuestion(q: { question_type: string; options_json?: unknown }): boolean {
  if (q.question_type === 'mcq') return true;
  if (q.question_type === 'essay' || q.question_type === 'problem') return false;
  return questionOptions(q.options_json).length >= 2;
}

function essayAnswersMatch(student: string, key: string): boolean {
  const s = normalizeArabic(student);
  const k = normalizeArabic(key);
  if (!s || !k) return false;
  if (s === k) return true;
  const shorter = s.length <= k.length ? s : k;
  const longer = s.length <= k.length ? k : s;
  return shorter.length >= 12 && longer.includes(shorter) && shorter.length / longer.length >= 0.82;
}

function mcqAnswersMatch(student: string, key: string): boolean {
  const sLetter = extractLetter(student);
  const kLetter = extractLetter(key);
  const s = normalizeArabic(student.replace(/^[أابجدهـabcdABCD١٢٣٤1234]\s*[\)\.\-:]\s*/, ''));
  const k = normalizeArabic(key.replace(/^[أابجدهـabcdABCD١٢٣٤1234]\s*[\)\.\-:]\s*/, ''));
  if (sLetter && kLetter) {
    const norm = (v: string) =>
      ({ أ: 'ا', ا: 'ا', ب: 'ب', ج: 'ج', د: 'د', a: 'ا', b: 'ب', c: 'ج', d: 'د' }[v.toLowerCase()] || v);
    return norm(sLetter) === norm(kLetter);
  }
  if (s && k && (s === k || s.includes(k) || k.includes(s))) return true;
  if (!s || !k) return false;
  const shorter = s.length <= k.length ? s : k;
  const longer = s.length <= k.length ? k : s;
  return shorter.length >= 5 && longer.includes(shorter) && shorter.length / longer.length >= 0.85;
}

function assertPagesReadable(layouts: Array<{ text: string }>, label: string) {
  layouts.forEach((layout, i) => {
    const meaningful = String(layout?.text || '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/[\s#*|\-_`>!\[\]().:]/g, '');
    if (meaningful.length < 6) {
      throw new Error(`الصفحة رقم ${i + 1} من ${label} لا تحتوي على كتابة مقروءة، أعد تصويرها بوضوح`);
    }
  });
}

export class SahhliPipelineService {
  static enqueueExtractKey(homeworkId: number) {
    const key = `key:${homeworkId}`;
    if (running.has(key)) return;
    running.add(key);
    setImmediate(() => {
      this.extractKey(homeworkId)
        .catch((err) => logger.error({ err, homeworkId }, '[Sahhli] extract key failed'))
        .finally(() => running.delete(key));
    });
  }

  static enqueueGrade(correctionId: number) {
    const key = `grade:${correctionId}`;
    if (running.has(key)) return;
    running.add(key);
    gradeQueue.push(correctionId);
    this.drainGradeQueue();
  }

  private static drainGradeQueue() {
    while (activeGrades < MAX_PARALLEL_GRADES && gradeQueue.length) {
      const correctionId = gradeQueue.shift()!;
      activeGrades++;
      setImmediate(() => {
        this.gradeCorrection(correctionId)
          .catch((err) => logger.error({ err, correctionId }, '[Sahhli] grade failed'))
          .finally(() => {
            running.delete(`grade:${correctionId}`);
            activeGrades--;
            this.drainGradeQueue();
          });
      });
    }
  }

  static async extractKey(homeworkId: number) {
    const hw = await SahhliRepository.getHomework(homeworkId);
    if (!hw) return;
    await SahhliRepository.updateHomework(homeworkId, hw.teacher_id, {
      key_status: 'processing',
      key_stage: 'ocr',
      key_error: null,
    });

    try {
      const pages = await SahhliRepository.listKeyPages(homeworkId);
      if (!pages.length) throw new Error('لا توجد صفحات لنموذج الإجابة');

      const ocrLayouts = await SahhliAiService.ocrPages(pages);
      await Promise.all(
        pages.map((page, i) => SahhliRepository.setKeyPageOcr(page.id, ocrLayouts[i]?.text || '')),
      );
      assertPagesReadable(ocrLayouts, 'نموذج الإجابة');
      const joined = ocrLayouts.map((item) => item.text).join('\n\n');
      await SahhliRepository.updateHomework(homeworkId, hw.teacher_id, {
        key_stage: 'extract',
        key_ocr_text: joined,
      });

      const extracted = await SahhliAiService.extractAnswerKey(pages, ocrLayouts);
      if (!extracted.length) throw new Error('تعذر استخراج أسئلة واضحة من نموذج الإجابة');

      const scoreEach = equalScore(Number(hw.total_score), extracted.length);
      await SahhliRepository.replaceQuestions(
        homeworkId,
        extracted.map((q, idx) => ({
          question_no: q.question_no,
          sort_order: idx + 1,
          question_type: q.question_type,
          question_text: q.question_text,
          options: q.options,
          correct_answer: q.unclear ? null : q.answer,
          max_score: scoreEach,
          page_index: q.page_index,
          unclear: q.unclear,
        })),
      );

      await SahhliRepository.updateHomework(homeworkId, hw.teacher_id, {
        key_status: 'ready',
        key_stage: 'done',
        key_error: null,
      });
    } catch (err: any) {
      await SahhliRepository.updateHomework(homeworkId, hw.teacher_id, {
        key_status: 'failed',
        key_stage: 'failed',
        key_error: err?.message || 'فشل استخراج نموذج الإجابة',
      });
      throw err;
    }
  }

  static async gradeCorrection(correctionId: number) {
    const correction = await SahhliRepository.getCorrection(correctionId);
    if (!correction) return;
    const hw = await SahhliRepository.getHomework(correction.homework_id);
    if (!hw) return;

    const [, questions, pages] = await Promise.all([
      SahhliRepository.updateCorrection(correctionId, {
        status: 'processing',
        stage: 'ocr',
        error_message: null,
      }),
      SahhliRepository.listQuestions(hw.id),
      SahhliRepository.listCorrectionPages(correctionId),
    ]);

    try {
      if (hw.key_status !== 'ready') throw new Error('نموذج الإجابة غير جاهز بعد');
      if (!questions.length) throw new Error('لا توجد أسئلة في نموذج الإجابة');
      if (!pages.length) throw new Error('لا توجد صفحات لحل الطالب');

      const ocrLayouts = await SahhliAiService.ocrPages(pages);
      await Promise.all(
        pages.map((page, i) => SahhliRepository.setCorrectionPageOcr(page.id, ocrLayouts[i]?.text || '')),
      );
      assertPagesReadable(ocrLayouts, 'حل الطالب');
      await SahhliRepository.updateCorrection(correctionId, {
        stage: 'extract',
        ocr_text: ocrLayouts.map((item) => item.text).join('\n\n'),
      });

      const studentAnswers = await SahhliAiService.extractStudentAnswers(
        pages,
        ocrLayouts,
        questions.map((q) => String(q.question_no)),
        questions.map((q) => ({
          question_no: q.question_no,
          options: questionOptions(q.options_json),
          question_text: q.question_text,
          question_type: q.question_type,
        })),
      );
      await SahhliRepository.updateCorrection(correctionId, { stage: 'grade' });

      // MCQ is graded deterministically; only written answers that need judgement go to the model.
      const needsAi = questions.filter((q) => {
        if (isMcqQuestion(q) || q.unclear || !q.correct_answer) return false;
        const want = normalizeQuestionNo(String(q.question_no));
        const student = studentAnswers.find((s) => normalizeQuestionNo(s.question_no) === want);
        return Boolean(student?.answer && !student.unclear && !essayAnswersMatch(student.answer, q.correct_answer));
      });
      const aiNos = new Set(needsAi.map((q) => normalizeQuestionNo(String(q.question_no))));
      const graded = needsAi.length
        ? await SahhliAiService.gradeAnswers(
            needsAi.map((q) => ({
              question_no: q.question_no,
              question_text: q.question_text,
              question_type: q.question_type,
              correct_answer: q.correct_answer,
              unclear: q.unclear,
            })),
            studentAnswers.filter((s) => aiNos.has(normalizeQuestionNo(s.question_no))),
          )
        : [];
      const unusedStudents = [...studentAnswers];
      const unusedAi = [...graded];
      const takeMatch = <T extends { question_no: string; page_index?: number | null }>(
        list: T[],
        questionNo: string,
        pageIndex?: number | null,
      ): T | undefined => {
        const want = normalizeQuestionNo(questionNo);
        let idx = list.findIndex(
          (item) =>
            normalizeQuestionNo(item.question_no) === want &&
            (pageIndex == null || item.page_index == null || item.page_index === pageIndex),
        );
        if (idx < 0) idx = list.findIndex((item) => normalizeQuestionNo(item.question_no) === want);
        if (idx < 0) return undefined;
        return list.splice(idx, 1)[0];
      };

      const rows = questions.map((q) => {
        let student = takeMatch(unusedStudents, String(q.question_no), q.page_index);
        if (!student && q.page_index != null) {
          const idx = unusedStudents.findIndex((item) => item.page_index === q.page_index);
          if (idx >= 0) student = unusedStudents.splice(idx, 1)[0];
        }
        const ai = takeMatch(unusedAi, String(q.question_no), q.page_index);
        const maxScore = Number(q.max_score);
        const isMcq = isMcqQuestion(q);
        let result: 'correct' | 'wrong' | 'review' = 'review';
        if (q.unclear || !q.correct_answer) result = 'review';
        else if (!student || student.unclear || !student.answer) result = 'review';
        else if (isMcq && mcqAnswersMatch(student.answer, q.correct_answer || '')) {
          result = 'correct';
        } else if (isMcq && student.answer && q.correct_answer && !mcqAnswersMatch(student.answer, q.correct_answer)) {
          result = 'wrong';
        } else if (!isMcq && essayAnswersMatch(student.answer, q.correct_answer || '')) {
          result = 'correct';
        } else if (ai?.result === 'correct' || ai?.result === 'wrong' || ai?.result === 'review') {
          result = ai.result;
        }
        const readable = Boolean(student?.answer && !student.unclear && q.correct_answer && !q.unclear);
        const ratioRaw = Number(ai?.score_ratio);
        const ratio = Number.isFinite(ratioRaw) ? Math.min(1, Math.max(0, ratioRaw)) : result === 'correct' ? 1 : 0;
        const exactEssay = !isMcq && essayAnswersMatch(student?.answer || '', q.correct_answer || '');
        let awarded = 0;
        if (!isMcq && readable && !exactEssay && result !== 'review' && Number.isFinite(ratioRaw)) {
          // إجابة مقالية: الدرجة حسب تغطيتها لنقاط نموذج المدرس (لأقرب ربع درجة)
          awarded = Math.round(maxScore * ratio * 4) / 4;
          if (awarded >= maxScore) result = 'correct';
          else if (result === 'correct') result = 'wrong';
        } else if (result === 'correct') awarded = maxScore;
        const page =
          student?.page_index != null ? pages[student.page_index] || pages[0] : pages[0];
        return {
          question_id: q.id,
          student_answer: student?.answer || ai?.student_answer || null,
          correct_answer: q.correct_answer,
          result,
          awarded_score: awarded,
          max_score: maxScore,
          explanation:
            result === 'review'
              ? ai?.explanation || 'الإجابة غير واضحة وتحتاج مراجعة المدرس'
              : ai?.explanation ||
                (isMcq
                  ? result === 'correct'
                    ? 'اختيار الطالب يطابق نموذج المدرس'
                    : `اختار الطالب «${student?.answer || ''}» والإجابة الصحيحة «${q.correct_answer || ''}»`
                  : result === 'wrong'
                    ? 'الإجابة لا تطابق نموذج المدرس'
                    : null),
          student_page_path: page?.file_path || null,
        };
      });

      await SahhliRepository.replaceGrades(correctionId, rows);
      const totalAwarded = rows.reduce((sum, row) => sum + Number(row.awarded_score || 0), 0);
      const totalMax = rows.reduce((sum, row) => sum + Number(row.max_score || 0), 0);
      await SahhliRepository.updateCorrection(correctionId, {
        status: 'done',
        stage: 'done',
        finished_at: new Date().toISOString(),
        error_message: null,
        total_awarded: Number(totalAwarded.toFixed(2)),
        total_max: Number(totalMax.toFixed(2)),
        percent: totalMax > 0 ? Number(((totalAwarded / totalMax) * 100).toFixed(2)) : 0,
        correct_count: rows.filter((row) => row.result === 'correct').length,
        wrong_count: rows.filter((row) => row.result === 'wrong').length,
        review_count: rows.filter((row) => row.result === 'review').length,
      });
    } catch (err: any) {
      await SahhliRepository.updateCorrection(correctionId, {
        status: 'failed',
        stage: 'failed',
        error_message: err?.message || 'فشل التصحيح',
        finished_at: new Date().toISOString(),
      });
      throw err;
    }
  }
}
