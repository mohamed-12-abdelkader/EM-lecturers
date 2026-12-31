import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { authMiddleware } from '../../middleware/authentication';
import { asyncWrapper, HttpError, logger } from '../../utils';
import { SahhliRepository } from './repository';
import { SahhliPipelineService } from './pipeline.service';
import { validateUploadedImages } from './imageQuality.service';

const router = Router();
const uploadDir = 'uploads/sahhli';
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `sahhli-${unique}${path.extname(file.originalname || '').toLowerCase() || '.jpg'}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024, files: 20 },
  fileFilter: (_req, file, cb) => {
    const ok =
      file.mimetype.startsWith('image/') ||
      /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.originalname || '');
    if (ok) cb(null, true);
    else cb(new Error('ارفع صور صفحات فقط'));
  },
});

function teacherIdOf(req: Request): number {
  const user = (req as any).user;
  if (!user?.id) throw new HttpError(401, 'غير مصرح');
  if (user.role !== 'teacher' && user.role !== 'academy_teacher') {
    throw new HttpError(403, 'هذه الأداة متاحة للمدرسين فقط');
  }
  return Number(user.id);
}

function tenantIdOf(req: Request): number | null {
  const id = (req as any).tenant?.id;
  return id == null ? null : Number(id);
}

function filesOf(req: Request): Express.Multer.File[] {
  return Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
}

function publicPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

function unlinkQuiet(filePath?: string | null) {
  if (!filePath) return;
  const abs = path.isAbsolute(filePath) ? filePath : path.join(process.cwd(), filePath);
  fs.promises.unlink(abs).catch(() => undefined);
}

/** Rejects the whole upload (and deletes the files) when any page is unreadable. */
async function assertReadableImages(res: Response, files: Express.Multer.File[]): Promise<boolean> {
  const rejected = await validateUploadedImages(files);
  if (!rejected.length) return true;
  files.forEach((f) => unlinkQuiet(f.path));
  res.status(422).json({
    error:
      rejected.length === 1
        ? `الصورة رقم ${rejected[0].index + 1} غير صالحة: ${rejected[0].reasons[0]}`
        : `${rejected.length} صور غير صالحة، استبدلها وحاول مرة أخرى`,
    rejected,
  });
  return false;
}

async function requireHomework(req: Request) {
  const id = Number(req.params.id);
  const teacherId = teacherIdOf(req);
  if (!id || !(await SahhliRepository.teacherOwnsHomework(teacherId, id))) {
    throw new HttpError(404, 'الواجب غير موجود');
  }
  return { id, teacherId };
}

router.use(authMiddleware(['teacher', 'academy_teacher']));

router.get(
  '/homeworks',
  asyncWrapper(async (req: Request, res: Response) => {
    const homeworks = await SahhliRepository.listTeacherHomeworks(teacherIdOf(req));
    res.json({ homeworks });
  }),
);

router.post(
  '/homeworks',
  upload.array('files', 20),
  asyncWrapper(async (req: Request, res: Response) => {
    const teacherId = teacherIdOf(req);
    const title = String(req.body?.title || '').trim();
    const files = filesOf(req);
    if (!title) {
      files.forEach((f) => unlinkQuiet(f.path));
      throw new HttpError(400, 'اسم الواجب مطلوب');
    }
    if (!files.length) throw new HttpError(400, 'ارفع صورة واحدة على الأقل لنموذج الإجابة');
    if (!(await assertReadableImages(res, files))) return;
    const totalScore = Number(req.body?.total_score);
    const hw = await SahhliRepository.createHomework({
      teacherId,
      tenantId: tenantIdOf(req),
      title,
      totalScore: Number.isFinite(totalScore) && totalScore > 0 ? totalScore : 10,
    });
    for (let i = 0; i < files.length; i++) {
      await SahhliRepository.addKeyPage({
        homeworkId: hw.id,
        pageIndex: i,
        filePath: files[i].path.replace(/\\/g, '/'),
        fileName: files[i].originalname,
        fileType: files[i].mimetype,
      });
    }
    SahhliPipelineService.enqueueExtractKey(hw.id);
    res.status(201).json({ homework: hw });
  }),
);

router.get(
  '/homeworks/:id',
  asyncWrapper(async (req: Request, res: Response) => {
    const { id } = await requireHomework(req);
    const homework = await SahhliRepository.getHomework(id);
    const key_pages = (await SahhliRepository.listKeyPages(id)).map((p) => ({
      ...p,
      file_url: publicPath(p.file_path),
    }));
    const questions = await SahhliRepository.listQuestions(id);
    res.json({ homework, key_pages, questions });
  }),
);

router.patch(
  '/homeworks/:id',
  asyncWrapper(async (req: Request, res: Response) => {
    const { id, teacherId } = await requireHomework(req);
    const title = req.body?.title != null ? String(req.body.title).trim() : undefined;
    const totalScore = req.body?.total_score != null ? Number(req.body.total_score) : undefined;
    if (title !== undefined && !title) throw new HttpError(400, 'اسم الواجب مطلوب');
    const homework = await SahhliRepository.updateHomework(id, teacherId, {
      title,
      total_score: totalScore && totalScore > 0 ? totalScore : undefined,
    });
    if (totalScore && totalScore > 0) {
      await SahhliRepository.redistributeScores(id, totalScore);
    }
    res.json({ homework });
  }),
);

router.post(
  '/homeworks/:id/key-pages',
  upload.array('files', 20),
  asyncWrapper(async (req: Request, res: Response) => {
    const { id, teacherId } = await requireHomework(req);
    const files = filesOf(req);
    if (!files.length) throw new HttpError(400, 'ارفع صور نموذج الإجابة');
    if (!(await assertReadableImages(res, files))) return;
    const oldPages = await SahhliRepository.deleteKeyPages(id);
    oldPages.forEach((p) => unlinkQuiet(p.file_path));
    for (let i = 0; i < files.length; i++) {
      await SahhliRepository.addKeyPage({
        homeworkId: id,
        pageIndex: i,
        filePath: files[i].path.replace(/\\/g, '/'),
        fileName: files[i].originalname,
        fileType: files[i].mimetype,
      });
    }
    await SahhliRepository.updateHomework(id, teacherId, {
      key_status: 'processing',
      key_stage: 'queued',
      key_error: null,
    });
    SahhliPipelineService.enqueueExtractKey(id);
    res.json({ ok: true });
  }),
);

router.post(
  '/homeworks/:id/reextract',
  asyncWrapper(async (req: Request, res: Response) => {
    const { id, teacherId } = await requireHomework(req);
    await SahhliRepository.updateHomework(id, teacherId, {
      key_status: 'processing',
      key_stage: 'queued',
      key_error: null,
    });
    SahhliPipelineService.enqueueExtractKey(id);
    res.json({ ok: true });
  }),
);

router.delete(
  '/homeworks/:id',
  asyncWrapper(async (req: Request, res: Response) => {
    const { id, teacherId } = await requireHomework(req);
    const result = await SahhliRepository.deleteHomework(id, teacherId);
    result.files.forEach((f) => unlinkQuiet(f));
    res.json({ ok: true });
  }),
);

router.get(
  '/homeworks/:id/corrections',
  asyncWrapper(async (req: Request, res: Response) => {
    const { id, teacherId } = await requireHomework(req);
    const corrections = await SahhliRepository.listCorrections(id, teacherId);
    res.json({ corrections });
  }),
);

router.post(
  '/homeworks/:id/corrections',
  upload.array('files', 20),
  asyncWrapper(async (req: Request, res: Response) => {
    const { id, teacherId } = await requireHomework(req);
    const hw = await SahhliRepository.getHomework(id);
    const files = filesOf(req);
    if (hw?.key_status !== 'ready') {
      files.forEach((f) => unlinkQuiet(f.path));
      throw new HttpError(400, 'انتظر حتى يجهز نموذج الإجابة');
    }
    if (!files.length) throw new HttpError(400, 'ارفع صور حل الطالب');
    if (!(await assertReadableImages(res, files))) return;
    const correction = await SahhliRepository.createCorrection({
      homeworkId: id,
      teacherId,
      studentName: req.body?.student_name,
    });
    await Promise.all(
      files.map((file, i) =>
        SahhliRepository.addCorrectionPage({
          correctionId: correction.id,
          pageIndex: i,
          filePath: file.path.replace(/\\/g, '/'),
          fileName: file.originalname,
          fileType: file.mimetype,
        }),
      ),
    );
    SahhliPipelineService.enqueueGrade(correction.id);
    res.status(201).json({ correction });
  }),
);

router.get(
  '/corrections/:id',
  asyncWrapper(async (req: Request, res: Response) => {
    const teacherId = teacherIdOf(req);
    const id = Number(req.params.id);
    if (!id || !(await SahhliRepository.teacherOwnsCorrection(teacherId, id))) {
      throw new HttpError(404, 'نتيجة التصحيح غير موجودة');
    }
    const [correction, pageRows, gradeRows] = await Promise.all([
      SahhliRepository.getCorrection(id),
      SahhliRepository.listCorrectionPages(id),
      SahhliRepository.listGrades(id),
    ]);
    const homework = correction ? await SahhliRepository.getHomework(correction.homework_id) : null;
    const pages = pageRows.map((p) => ({ ...p, file_url: publicPath(p.file_path) }));
    const grades = gradeRows.map((g) => ({
      ...g,
      student_page_url: g.student_page_path ? publicPath(g.student_page_path) : null,
    }));
    res.json({ correction, homework, pages, grades });
  }),
);

router.patch(
  '/grades/:id',
  asyncWrapper(async (req: Request, res: Response) => {
    const teacherId = teacherIdOf(req);
    const gradeId = Number(req.params.id);
    const current = await SahhliRepository.getGradeForTeacher(gradeId, teacherId);
    if (!current) throw new HttpError(404, 'الدرجة غير موجودة');
    const result = req.body?.result;
    if (result && !['correct', 'wrong', 'review'].includes(result)) {
      throw new HttpError(400, 'نتيجة غير صحيحة');
    }
    const awarded = req.body?.awarded_score != null ? Number(req.body.awarded_score) : undefined;
    await SahhliRepository.updateGrade(gradeId, {
      awarded_score: Number.isFinite(awarded as number) ? (awarded as number) : undefined,
      result,
      student_answer: req.body?.student_answer,
      explanation: req.body?.explanation,
    });
    const correction = await SahhliRepository.recomputeCorrectionTotals(current.correction_id);
    res.json({ correction, grades: await SahhliRepository.listGrades(current.correction_id) });
  }),
);

router.use((err: any, _req: Request, res: Response, next: (e?: any) => void) => {
  if (err instanceof multer.MulterError || err?.message === 'ارفع صور صفحات فقط') {
    return res.status(400).json({ error: err.message });
  }
  logger.error(err, '[Sahhli] router error');
  next(err);
});

export { router as sahhliRouter };
