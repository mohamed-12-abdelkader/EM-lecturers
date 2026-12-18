import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { authMiddleware } from '../../middleware/authentication';
import { TeacherSubjectService } from '../../services/teacherSubjects';
import { parseNumberInput } from '../../utils/requestParsers';
import { logger } from '../../utils';
import { ScientificSupportRepository } from './repository';
import { ScientificKnowledgeProcessingService } from './knowledgeProcessing.service';
import { ScientificLegacyMigrateService } from './legacyMigrate.service';

const router = Router();

const uploadDir = 'uploads/scientific-knowledge';
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `sci-${unique}${path.extname(file.originalname)}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const name = (file.originalname || '').toLowerCase();
    const ok =
      [
        'text/plain',
        'text/markdown',
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-powerpoint',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ].includes(file.mimetype) ||
      file.mimetype.startsWith('image/') ||
      /\.(txt|md|pdf|docx?|pptx?|png|jpe?g|webp|gif)$/i.test(name);
    if (ok) cb(null, true);
    else cb(new Error('نوع الملف غير مدعوم'));
  },
});

async function cleanup(file?: Express.Multer.File) {
  if (file?.path) await fs.promises.unlink(file.path).catch(() => {});
}

function requireTeacherAssigned(teacherId: number, subjectId: number) {
  return ScientificSupportRepository.teacherHasSubject(teacherId, subjectId);
}

/** GET /admin/subjects */
router.get(
  '/admin/subjects',
  authMiddleware(['admin']),
  async (_req: Request, res: Response) => {
    try {
      const subjects = await ScientificSupportRepository.listSubjectsForAdmin();
      res.json({ subjects });
    } catch (error: any) {
      logger.error(error, '[ScientificSupport] list admin subjects');
      res.status(500).json({ error: error.message || 'فشل جلب المواد' });
    }
  },
);

/** PATCH /admin/subjects/:subjectId/active */
router.patch(
  '/admin/subjects/:subjectId/active',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const subjectId = parseNumberInput(req.params.subjectId);
      if (!subjectId) return res.status(400).json({ error: 'معرف المادة غير صحيح' });
      const isActive = Boolean(req.body?.is_active ?? req.body?.isActive);
      const updated = await ScientificSupportRepository.setSubjectActive(subjectId, isActive);
      if (!updated) return res.status(404).json({ error: 'المادة غير موجودة' });
      res.json({ subject: updated });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل تحديث المادة' });
    }
  },
);

/** GET /admin/subjects/:subjectId/teachers */
router.get(
  '/admin/subjects/:subjectId/teachers',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const subjectId = parseNumberInput(req.params.subjectId);
      if (!subjectId) return res.status(400).json({ error: 'معرف المادة غير صحيح' });
      const teachers = await TeacherSubjectService.getSubjectTeachers(subjectId);
      res.json({ teachers });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل جلب المدرسين' });
    }
  },
);

/** POST /admin/subjects/:subjectId/teachers */
router.post(
  '/admin/subjects/:subjectId/teachers',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const subjectId = parseNumberInput(req.params.subjectId);
      const teacherId = parseNumberInput(req.body?.teacher_id ?? req.body?.teacherId);
      if (!subjectId || !teacherId) {
        return res.status(400).json({ error: 'subject_id و teacher_id مطلوبان' });
      }
      const adminId = (req as any).user.id;
      const row = await TeacherSubjectService.assignSubjectToTeacher(
        teacherId,
        subjectId,
        {
          can_edit: Boolean(req.body?.can_edit ?? true),
          can_delete: Boolean(req.body?.can_delete ?? false),
          can_create_content: Boolean(req.body?.can_create_content ?? true),
          can_view: Boolean(req.body?.can_view ?? true),
        },
        adminId,
      );
      res.status(201).json({ assignment: row });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل ربط المدرس' });
    }
  },
);

/** DELETE /admin/subjects/:subjectId/teachers/:teacherId */
router.delete(
  '/admin/subjects/:subjectId/teachers/:teacherId',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const subjectId = parseNumberInput(req.params.subjectId);
      const teacherId = parseNumberInput(req.params.teacherId);
      if (!subjectId || !teacherId) {
        return res.status(400).json({ error: 'معرف غير صحيح' });
      }
      await TeacherSubjectService.removeSubjectFromTeacher(teacherId, subjectId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل إزالة الربط' });
    }
  },
);

/** GET /admin/subjects/:subjectId/lessons */
router.get(
  '/admin/subjects/:subjectId/lessons',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const subjectId = parseNumberInput(req.params.subjectId);
      if (!subjectId) return res.status(400).json({ error: 'معرف المادة غير صحيح' });
      const lessons = await ScientificSupportRepository.listLessons(subjectId, false);
      res.json({ lessons });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل جلب الدروس' });
    }
  },
);

/** POST /admin/subjects/:subjectId/lessons */
router.post(
  '/admin/subjects/:subjectId/lessons',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const subjectId = parseNumberInput(req.params.subjectId);
      const name = String(req.body?.name || '').trim();
      if (!subjectId || !name) {
        return res.status(400).json({ error: 'اسم الدرس والمادة مطلوبان' });
      }
      const subject = await ScientificSupportRepository.getSubjectById(subjectId);
      if (!subject) return res.status(404).json({ error: 'المادة غير موجودة' });
      const lesson = await ScientificSupportRepository.createLesson({
        subject_id: subjectId,
        name,
        description: req.body?.description ?? null,
        order_num: parseNumberInput(req.body?.order_num ?? req.body?.orderNum) ?? undefined,
        is_active: req.body?.is_active !== false && req.body?.isActive !== false,
      });
      res.status(201).json({ lesson });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل إنشاء الدرس' });
    }
  },
);

/** PATCH /admin/lessons/:lessonId */
router.patch(
  '/admin/lessons/:lessonId',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const lessonId = parseNumberInput(req.params.lessonId);
      if (!lessonId) return res.status(400).json({ error: 'معرف الدرس غير صحيح' });
      const lesson = await ScientificSupportRepository.updateLesson(lessonId, {
        name: req.body?.name,
        description: req.body?.description,
        order_num: parseNumberInput(req.body?.order_num ?? req.body?.orderNum) ?? undefined,
        is_active:
          req.body?.is_active !== undefined
            ? Boolean(req.body.is_active)
            : req.body?.isActive !== undefined
              ? Boolean(req.body.isActive)
              : undefined,
      });
      if (!lesson) return res.status(404).json({ error: 'الدرس غير موجود' });
      res.json({ lesson });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل تحديث الدرس' });
    }
  },
);

/** DELETE /admin/lessons/:lessonId */
router.delete(
  '/admin/lessons/:lessonId',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const lessonId = parseNumberInput(req.params.lessonId);
      if (!lessonId) return res.status(400).json({ error: 'معرف الدرس غير صحيح' });
      const files = await ScientificSupportRepository.listFilesForLesson(lessonId);
      for (const f of files) {
        await ScientificKnowledgeProcessingService.deleteFileAndVectors(f.id);
      }
      const ok = await ScientificSupportRepository.deleteLesson(lessonId);
      if (!ok) return res.status(404).json({ error: 'الدرس غير موجود' });
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل حذف الدرس' });
    }
  },
);

/** GET /admin/lessons/:lessonId/files */
router.get(
  '/admin/lessons/:lessonId/files',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const lessonId = parseNumberInput(req.params.lessonId);
      if (!lessonId) return res.status(400).json({ error: 'معرف الدرس غير صحيح' });
      const files = await ScientificSupportRepository.listFilesForLesson(lessonId, {
        ownerType: 'admin',
      });
      res.json({ files });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل جلب الملفات' });
    }
  },
);

/** POST /admin/lessons/:lessonId/files */
router.post(
  '/admin/lessons/:lessonId/files',
  authMiddleware(['admin']),
  upload.array('files', 20),
  async (req: Request, res: Response) => {
    const uploaded = (req.files as Express.Multer.File[]) || [];
    try {
      const lessonId = parseNumberInput(req.params.lessonId);
      if (!lessonId) {
        for (const f of uploaded) await cleanup(f);
        return res.status(400).json({ error: 'معرف الدرس غير صحيح' });
      }
      const lesson = await ScientificSupportRepository.getLesson(lessonId);
      if (!lesson) {
        for (const f of uploaded) await cleanup(f);
        return res.status(404).json({ error: 'الدرس غير موجود' });
      }
      if (!uploaded.length) {
        return res.status(400).json({ error: 'لم يتم رفع ملفات' });
      }

      const adminId = (req as any).user.id;
      const created = [];
      for (const file of uploaded) {
        let contentText: string | null = null;
        try {
          contentText = await ScientificKnowledgeProcessingService.extractTextFromUpload(file);
        } catch {
          contentText = null;
        }
        const row = await ScientificSupportRepository.createFile({
          subject_id: lesson.subject_id,
          lesson_id: lesson.id,
          owner_type: 'admin',
          owner_id: adminId,
          tenant_teacher_id: null,
          file_name: file.originalname,
          file_path: file.path.replace(/\\/g, '/'),
          file_size: file.size,
          file_type: file.mimetype,
          content_text: contentText,
          processing_status: 'pending',
        });
        ScientificKnowledgeProcessingService.enqueueProcess(row.id);
        created.push(row);
      }
      res.status(201).json({ files: created });
    } catch (error: any) {
      for (const f of uploaded) await cleanup(f);
      logger.error(error, '[ScientificSupport] admin upload');
      res.status(500).json({ error: error.message || 'فشل رفع الملفات' });
    }
  },
);

/** DELETE /admin/files/:fileId */
router.delete(
  '/admin/files/:fileId',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const fileId = parseNumberInput(req.params.fileId);
      if (!fileId) return res.status(400).json({ error: 'معرف الملف غير صحيح' });
      const file = await ScientificSupportRepository.getFile(fileId);
      if (!file || file.owner_type !== 'admin') {
        return res.status(404).json({ error: 'الملف غير موجود' });
      }
      await ScientificKnowledgeProcessingService.deleteFileAndVectors(fileId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل حذف الملف' });
    }
  },
);

/** POST /admin/files/:fileId/reprocess */
router.post(
  '/admin/files/:fileId/reprocess',
  authMiddleware(['admin']),
  async (req: Request, res: Response) => {
    try {
      const fileId = parseNumberInput(req.params.fileId);
      if (!fileId) return res.status(400).json({ error: 'معرف الملف غير صحيح' });
      const file = await ScientificSupportRepository.getFile(fileId);
      if (!file) return res.status(404).json({ error: 'الملف غير موجود' });
      await ScientificSupportRepository.updateFileStatus(fileId, 'pending', { error: null });
      ScientificKnowledgeProcessingService.enqueueProcess(fileId);
      res.json({ success: true, message: 'تمت جدولة إعادة المعالجة' });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل إعادة المعالجة' });
    }
  },
);

/** POST /admin/migrate-legacy */
router.post(
  '/admin/migrate-legacy',
  authMiddleware(['admin']),
  async (_req: Request, res: Response) => {
    try {
      const result = await ScientificLegacyMigrateService.migrateEligibleTeacherFiles();
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل الترحيل' });
    }
  },
);

/** GET /teacher/subjects */
router.get(
  '/teacher/subjects',
  authMiddleware(['teacher', 'admin']),
  async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const teacherId =
        user.role === 'teacher'
          ? user.id
          : parseNumberInput(req.query.teacher_id as string) ??
            parseNumberInput(req.query.teacherId as string);
      if (!teacherId) return res.status(400).json({ error: 'teacher_id مطلوب' });
      const subjects = await ScientificSupportRepository.listTeacherSubjects(teacherId);
      res.json({ subjects });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل جلب المواد' });
    }
  },
);

/** GET /teacher/subjects/:subjectId/lessons */
router.get(
  '/teacher/subjects/:subjectId/lessons',
  authMiddleware(['teacher', 'admin']),
  async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const subjectId = parseNumberInput(req.params.subjectId);
      const teacherId =
        user.role === 'teacher'
          ? user.id
          : parseNumberInput(req.query.teacher_id as string) ?? user.id;
      if (!subjectId || !teacherId) {
        return res.status(400).json({ error: 'معرف غير صحيح' });
      }
      if (user.role === 'teacher' && !(await requireTeacherAssigned(teacherId, subjectId))) {
        return res.status(403).json({ error: 'غير مصرح بالوصول لهذه المادة' });
      }
      const lessons = await ScientificSupportRepository.listLessons(subjectId, true);
      res.json({ lessons });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل جلب الدروس' });
    }
  },
);

/** GET /teacher/lessons/:lessonId/files */
router.get(
  '/teacher/lessons/:lessonId/files',
  authMiddleware(['teacher', 'admin']),
  async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const lessonId = parseNumberInput(req.params.lessonId);
      const teacherId =
        user.role === 'teacher'
          ? user.id
          : parseNumberInput(req.query.teacher_id as string) ?? user.id;
      if (!lessonId || !teacherId) {
        return res.status(400).json({ error: 'معرف غير صحيح' });
      }
      const lesson = await ScientificSupportRepository.getLesson(lessonId);
      if (!lesson) return res.status(404).json({ error: 'الدرس غير موجود' });
      if (user.role === 'teacher' && !(await requireTeacherAssigned(teacherId, lesson.subject_id))) {
        return res.status(403).json({ error: 'غير مصرح بالوصول لهذه المادة' });
      }
      const { adminFiles, teacherFiles } =
        await ScientificSupportRepository.listLessonFilesForTeacher(lessonId, teacherId);
      res.json({
        lesson,
        admin_files: adminFiles.map((f) => ({
          ...f,
          content_text: undefined,
          read_only: true,
        })),
        teacher_files: teacherFiles,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل جلب الملفات' });
    }
  },
);

/** POST /teacher/lessons/:lessonId/files */
router.post(
  '/teacher/lessons/:lessonId/files',
  authMiddleware(['teacher', 'admin']),
  upload.array('files', 20),
  async (req: Request, res: Response) => {
    const uploaded = (req.files as Express.Multer.File[]) || [];
    try {
      const user = (req as any).user;
      const lessonId = parseNumberInput(req.params.lessonId);
      const teacherId =
        user.role === 'teacher'
          ? user.id
          : parseNumberInput(req.body?.teacher_id) ??
            parseNumberInput(req.query.teacher_id as string) ??
            user.id;
      if (!lessonId || !teacherId) {
        for (const f of uploaded) await cleanup(f);
        return res.status(400).json({ error: 'معرف غير صحيح' });
      }
      const lesson = await ScientificSupportRepository.getLesson(lessonId);
      if (!lesson || !lesson.is_active) {
        for (const f of uploaded) await cleanup(f);
        return res.status(404).json({ error: 'الدرس غير موجود أو غير مفعّل' });
      }
      if (!(await requireTeacherAssigned(teacherId, lesson.subject_id))) {
        for (const f of uploaded) await cleanup(f);
        return res.status(403).json({ error: 'غير مصرح برفع ملفات لهذه المادة' });
      }
      if (!uploaded.length) {
        return res.status(400).json({ error: 'لم يتم رفع ملفات' });
      }

      const created = [];
      for (const file of uploaded) {
        let contentText: string | null = null;
        try {
          contentText = await ScientificKnowledgeProcessingService.extractTextFromUpload(file);
        } catch {
          contentText = null;
        }
        const row = await ScientificSupportRepository.createFile({
          subject_id: lesson.subject_id,
          lesson_id: lesson.id,
          owner_type: 'teacher',
          owner_id: teacherId,
          tenant_teacher_id: teacherId,
          file_name: file.originalname,
          file_path: file.path.replace(/\\/g, '/'),
          file_size: file.size,
          file_type: file.mimetype,
          content_text: contentText,
          processing_status: 'pending',
        });
        ScientificKnowledgeProcessingService.enqueueProcess(row.id);
        created.push(row);
      }
      res.status(201).json({ files: created });
    } catch (error: any) {
      for (const f of uploaded) await cleanup(f);
      logger.error(error, '[ScientificSupport] teacher upload');
      res.status(500).json({ error: error.message || 'فشل رفع الملفات' });
    }
  },
);

/** DELETE /teacher/files/:fileId */
router.delete(
  '/teacher/files/:fileId',
  authMiddleware(['teacher', 'admin']),
  async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const fileId = parseNumberInput(req.params.fileId);
      if (!fileId) return res.status(400).json({ error: 'معرف الملف غير صحيح' });
      const file = await ScientificSupportRepository.getFile(fileId);
      if (!file || file.owner_type !== 'teacher') {
        return res.status(404).json({ error: 'الملف غير موجود' });
      }
      if (user.role === 'teacher' && file.owner_id !== user.id) {
        return res.status(403).json({ error: 'لا يمكنك حذف ملفات مدرس آخر' });
      }
      await ScientificKnowledgeProcessingService.deleteFileAndVectors(fileId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل حذف الملف' });
    }
  },
);

/** POST /teacher/files/:fileId/reprocess */
router.post(
  '/teacher/files/:fileId/reprocess',
  authMiddleware(['teacher', 'admin']),
  async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const fileId = parseNumberInput(req.params.fileId);
      if (!fileId) return res.status(400).json({ error: 'معرف الملف غير صحيح' });
      const file = await ScientificSupportRepository.getFile(fileId);
      if (!file || file.owner_type !== 'teacher') {
        return res.status(404).json({ error: 'الملف غير موجود' });
      }
      if (user.role === 'teacher' && file.owner_id !== user.id) {
        return res.status(403).json({ error: 'غير مصرح' });
      }
      await ScientificSupportRepository.updateFileStatus(fileId, 'pending', { error: null });
      ScientificKnowledgeProcessingService.enqueueProcess(fileId);
      res.json({ success: true, message: 'تمت جدولة إعادة المعالجة' });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'فشل إعادة المعالجة' });
    }
  },
);

export { router as scientificSupportRouter };
