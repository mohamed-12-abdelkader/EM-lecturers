import { Router } from 'express';
import path from 'path';
import multer from 'multer';
import { z } from 'zod';
import axios from 'axios';
import { buildFileUrl } from '../../../config/appUrls';
import { authMiddleware } from '../../../middleware/authentication';
import { requireDefaultTenantMiddleware } from '../../../middleware/tenantContext';
import { validate } from '../../../middleware/validateReq';
import { ensureUploadsDir } from '../../../services/localImageStorage';
import { asyncWrapper, HttpError } from '../../../utils';
import { isWhatsAppConfigured } from '../gateway/whatsappGatewayClient';
import { whatsappConfig } from '../config/whatsapp';
import { WhatsAppSessionService } from '../sessions/whatsappSession.service';
import { WhatsAppServiceAdmin } from '../services/whatsappServiceAdmin.service';
import { WhatsAppOutboundQueue } from '../queue/whatsappOutboundQueue';
import { SessionPoolService } from '../routing/sessionPool.service';
import { SupportPolicyChatService } from '../automations/supportPolicy/policyChat.service';
import { ParentsExamNotifyService } from '../automations/parentsExamNotify/service';
import { TeachersManagementService } from '../automations/teachersManagement/service';
import { campaignRouter } from '../campaigns/router';

const teachersMediaDir = ensureUploadsDir('whatsapp-teachers');
const teachersMediaUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, teachersMediaDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase() || '';
      cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
    },
  }),
  limits: { fileSize: 80 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    if (
      mime.startsWith('image/') ||
      mime.startsWith('video/') ||
      mime === 'application/octet-stream'
    ) {
      cb(null, true);
      return;
    }
    cb(new Error('يُسمح برفع صور أو فيديو فقط'));
  },
});

export const whatsappAdminRouter = Router();

whatsappAdminRouter.use(requireDefaultTenantMiddleware());
whatsappAdminRouter.use(authMiddleware(['admin']));
whatsappAdminRouter.use('/sales-agent/campaigns', campaignRouter);

function gatewayError(err: unknown): never {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status ?? 502;
    const detail = err.response?.data ?? err.message;
    throw new HttpError(status >= 400 && status < 600 ? status : 502, 'WhatsApp gateway error', {
      detail,
    });
  }
  throw err;
}

// ---------- Status ----------
whatsappAdminRouter.get(
  '/status',
  asyncWrapper(async (_req, res) => {
    res.json({
      success: true,
      data: {
        configured: isWhatsAppConfigured(),
        gatewayUrl: whatsappConfig.gatewayUrl,
        workerEnabled: whatsappConfig.workerEnabled,
      },
    });
  }),
);

// ---------- Sessions ----------
whatsappAdminRouter.get(
  '/sessions',
  asyncWrapper(async (_req, res) => {
    try {
      const sessions = await WhatsAppSessionService.listMerged();
      res.json({
        success: true,
        data: {
          sessions,
          gatewayReachable: sessions.every(
            (s) => !String(s.last_error || '').includes('بوابة واتساب غير متاحة'),
          ),
        },
      });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      gatewayError(err);
    }
  }),
);

const CreateSessionBody = z.object({
  id: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/, 'id must be alphanumeric (a-z, 0-9, _, -)'),
  label: z.string().max(200).optional().nullable(),
});

whatsappAdminRouter.post(
  '/sessions',
  validate(CreateSessionBody),
  asyncWrapper(async (req, res) => {
    try {
      const session = await WhatsAppSessionService.create(req.body.id, req.body.label ?? undefined);
      res.status(201).json({ success: true, data: session });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      gatewayError(err);
    }
  }),
);

whatsappAdminRouter.get(
  '/sessions/:id',
  asyncWrapper(async (req, res) => {
    try {
      const session = await WhatsAppSessionService.get(req.params.id);
      res.json({ success: true, data: session });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      gatewayError(err);
    }
  }),
);

whatsappAdminRouter.post(
  '/sessions/:id/reconnect',
  asyncWrapper(async (req, res) => {
    try {
      const session = await WhatsAppSessionService.reconnect(req.params.id);
      res.json({ success: true, data: session });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      gatewayError(err);
    }
  }),
);

whatsappAdminRouter.delete(
  '/sessions/:id',
  asyncWrapper(async (req, res) => {
    try {
      await WhatsAppSessionService.remove(req.params.id);
      res.json({ success: true, message: 'تم حذف الجلسة' });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      gatewayError(err);
    }
  }),
);

const PatchSessionBody = z.object({
  label: z.string().max(200).optional().nullable(),
  is_enabled: z.boolean().optional(),
  max_messages_per_minute: z.number().int().min(1).max(120).optional(),
});

whatsappAdminRouter.patch(
  '/sessions/:id',
  validate(PatchSessionBody),
  asyncWrapper(async (req, res) => {
    const row = await WhatsAppSessionService.patchLocal(req.params.id, req.body);
    res.json({ success: true, data: row });
  }),
);

// ---------- Services & pools ----------
whatsappAdminRouter.get(
  '/services',
  asyncWrapper(async (_req, res) => {
    const services = await WhatsAppServiceAdmin.list();
    res.json({ success: true, data: { services } });
  }),
);

whatsappAdminRouter.get(
  '/services/:id',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الخدمة غير صحيح');
    const data = await WhatsAppServiceAdmin.getById(id);
    res.json({ success: true, data });
  }),
);

const PatchServiceBody = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional().nullable(),
  is_enabled: z.boolean().optional(),
  config: z.record(z.string(), z.any()).optional(),
});

whatsappAdminRouter.patch(
  '/services/:id',
  validate(PatchServiceBody),
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الخدمة غير صحيح');
    const service = await WhatsAppServiceAdmin.patch(id, req.body);
    res.json({ success: true, data: service });
  }),
);

const ReplacePoolBody = z.object({
  sessions: z.array(
    z.object({
      session_slug: z.string().min(1),
      weight: z.number().int().min(1).max(100).optional(),
      priority: z.number().int().optional(),
      role: z.enum(['primary', 'fallback']).optional(),
      is_enabled: z.boolean().optional(),
    }),
  ),
});

whatsappAdminRouter.put(
  '/services/:id/sessions',
  validate(ReplacePoolBody),
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الخدمة غير صحيح');
    await WhatsAppServiceAdmin.replacePool(id, req.body.sessions);
    const data = await WhatsAppServiceAdmin.getById(id);
    res.json({ success: true, message: 'تم تحديث مجموعة الأرقام', data });
  }),
);

// ---------- Conversations / monitor ----------
whatsappAdminRouter.get(
  '/conversations',
  asyncWrapper(async (req, res) => {
    const serviceId = req.query.service_id ? Number(req.query.service_id) : undefined;
    const data = await WhatsAppServiceAdmin.listConversations({
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0,
      serviceId: serviceId && !Number.isNaN(serviceId) ? serviceId : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
    });
    res.json({
      success: true,
      data: {
        ...data,
        limit: Math.min(200, Math.max(1, Number(req.query.limit) || 50)),
        offset: Math.max(0, Number(req.query.offset) || 0),
      },
    });
  }),
);

whatsappAdminRouter.get(
  '/exam-assistant/overview',
  asyncWrapper(async (_req, res) => {
    const { ExamAssistantSessionStore } = await import(
      '../automations/teacherExamBuilder/sessionStore.js'
    );
    const data = await ExamAssistantSessionStore.getOverview();
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/exam-assistant/sessions',
  asyncWrapper(async (req, res) => {
    const { ExamAssistantSessionStore } = await import(
      '../automations/teacherExamBuilder/sessionStore.js'
    );
    const data = await ExamAssistantSessionStore.listForAdmin({
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      state: typeof req.query.state === 'string' ? req.query.state : undefined,
      teacherId: req.query.teacher_id ? Number(req.query.teacher_id) : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
    });
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/exam-assistant/sessions/:id',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    const { ExamAssistantSessionStore } = await import(
      '../automations/teacherExamBuilder/sessionStore.js'
    );
    const data = await ExamAssistantSessionStore.getForAdmin(id);
    if (!data) throw new HttpError(404, 'الجلسة غير موجودة');
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/exam-assistant/sessions/:id/cancel',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    const { ExamAssistantSessionStore } = await import(
      '../automations/teacherExamBuilder/sessionStore.js'
    );
    const session = await ExamAssistantSessionStore.adminCancel(id);
    if (!session) throw new HttpError(404, 'لا توجد جلسة نشطة للإلغاء');
    res.json({ success: true, data: session, message: 'تم إلغاء الجلسة' });
  }),
);

whatsappAdminRouter.post(
  '/exam-assistant/sessions/:id/reopen',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    const { ExamAssistantSessionStore } = await import(
      '../automations/teacherExamBuilder/sessionStore.js'
    );
    const session = await ExamAssistantSessionStore.adminReopen(id);
    if (!session) throw new HttpError(404, 'لا يمكن إعادة فتح هذه الجلسة');
    res.json({ success: true, data: session, message: 'تم إعادة فتح الجلسة' });
  }),
);

whatsappAdminRouter.get(
  '/conversations/:id',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف المحادثة غير صحيح');
    const conversation = await WhatsAppServiceAdmin.getConversation(id);
    res.json({ success: true, data: conversation });
  }),
);

whatsappAdminRouter.get(
  '/conversations/:id/messages',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف المحادثة غير صحيح');
    const data = await WhatsAppServiceAdmin.listMessages(id, {
      limit: Number(req.query.limit) || 100,
    });
    res.json({ success: true, data });
  }),
);

const PatchConversationBody = z.object({
  status: z.enum(['bot', 'waiting_human', 'human', 'closed']),
});

whatsappAdminRouter.patch(
  '/conversations/:id',
  validate(PatchConversationBody),
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف المحادثة غير صحيح');
    const conversation = await WhatsAppServiceAdmin.updateConversationStatus(
      id,
      req.body.status,
    );
    res.json({ success: true, data: conversation });
  }),
);

whatsappAdminRouter.get(
  '/queue/stats',
  asyncWrapper(async (_req, res) => {
    const stats = await WhatsAppOutboundQueue.getStats();
    res.json({ success: true, data: stats });
  }),
);

whatsappAdminRouter.get(
  '/support-policy',
  asyncWrapper(async (_req, res) => {
    const pack = await SupportPolicyChatService.getPack();
    res.json({ success: true, data: pack });
  }),
);

whatsappAdminRouter.get(
  '/support-policy/messages',
  asyncWrapper(async (_req, res) => {
    const messages = await SupportPolicyChatService.listMessages();
    res.json({ success: true, data: { messages } });
  }),
);

const PolicyChatBody = z.object({
  message: z.string().min(1).max(4000),
});

whatsappAdminRouter.post(
  '/support-policy/chat',
  validate(PolicyChatBody),
  asyncWrapper(async (req, res) => {
    const data = await SupportPolicyChatService.chat(req.user!.id, req.body.message);
    res.json({ success: true, data });
  }),
);

const SendMessageBody = z
  .object({
    service_key: z.string().min(1).optional(),
    to: z.string().min(8).optional(),
    body: z.string().min(1).max(4000),
    conversation_id: z.number().int().positive().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.conversation_id) return;
    if (!data.service_key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'service_key مطلوب بدون conversation_id',
        path: ['service_key'],
      });
    }
    if (!data.to) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'to مطلوب بدون conversation_id',
        path: ['to'],
      });
    }
  });

whatsappAdminRouter.post(
  '/messages/send',
  validate(SendMessageBody),
  asyncWrapper(async (req, res) => {
    if (!isWhatsAppConfigured()) {
      throw new HttpError(503, 'WhatsApp gateway is not configured.');
    }

    const conversationId = req.body.conversation_id
      ? Number(req.body.conversation_id)
      : null;

    if (conversationId) {
      const conversation = await WhatsAppServiceAdmin.getConversation(conversationId);
      const status = String(conversation.status || '');
      if (!['bot', 'waiting_human', 'human'].includes(status)) {
        throw new HttpError(400, 'لا يمكن الإرسال في محادثة مغلقة');
      }
      if (!conversation.session_slug || !conversation.contact_phone) {
        throw new HttpError(400, 'بيانات المحادثة غير مكتملة');
      }

      const meta = (conversation.metadata || {}) as Record<string, unknown>;
      const sendTo =
        typeof meta.wa_send_to === 'string' && meta.wa_send_to.trim()
          ? meta.wa_send_to.trim()
          : conversation.contact_phone;

      const jobId = await WhatsAppOutboundQueue.enqueue({
        sessionSlug: conversation.session_slug,
        to: sendTo,
        body: req.body.body,
        serviceId: conversation.service_id ?? null,
        conversationId,
        tenantId: conversation.tenant_id ?? null,
        triggerType: 'admin_reply',
        metadata: { source: 'admin_inbox' },
      });

      await WhatsAppServiceAdmin.markConversationHumanAndTouch(conversationId);

      res.status(202).json({
        success: true,
        message: 'تم إدراج الرسالة في قائمة الإرسال',
        data: {
          job_id: jobId,
          session_slug: conversation.session_slug,
          service_id: conversation.service_id ?? null,
          conversation_id: conversationId,
        },
      });
      return;
    }

    const { sessionSlug, serviceId } = await SessionPoolService.pickSession(
      req.body.service_key!,
      req.body.to!,
    );
    const jobId = await WhatsAppOutboundQueue.enqueue({
      sessionSlug,
      to: req.body.to!,
      body: req.body.body,
      serviceId,
      triggerType: 'admin_test',
      metadata: { source: 'admin_dashboard' },
    });
    res.status(202).json({
      success: true,
      message: 'تم إدراج الرسالة في قائمة الإرسال',
      data: { job_id: jobId, session_slug: sessionSlug, service_id: serviceId },
    });
  }),
);

const ParentsExamSettingsBody = z.object({
  interval_seconds: z.number().int().min(15).max(300).optional(),
  jitter_seconds: z.number().int().min(0).max(120).optional(),
  quiet_hours: z
    .object({
      enabled: z.boolean().optional(),
      start: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      end: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      tz: z.string().min(1).max(64).optional(),
    })
    .optional(),
});

whatsappAdminRouter.get(
  '/parents-exam/settings',
  asyncWrapper(async (_req, res) => {
    const data = await ParentsExamNotifyService.getSettings();
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.put(
  '/parents-exam/settings',
  validate(ParentsExamSettingsBody),
  asyncWrapper(async (req, res) => {
    const data = await ParentsExamNotifyService.saveSettings(req.body);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/parents-exam/monitor',
  asyncWrapper(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const q = typeof req.query.q === 'string' ? req.query.q : null;
    const cohort = typeof req.query.cohort === 'string' ? req.query.cohort : null;
    const limit = Number(req.query.limit || 500);
    const page = Number(req.query.page || 1);
    const data = await ParentsExamNotifyService.monitor({ status, q, cohort, limit, page });
    res.json({ success: true, data });
  }),
);

const ParentsExamQueueAction = z.object({
  action: z.enum(['cancel', 'remove', 'send_now']),
  ids: z.array(z.number().int().positive()).max(500).optional(),
  allMatching: z.boolean().optional(),
  status: z.string().max(32).optional().nullable(),
  q: z.string().max(120).optional().nullable(),
  cohort: z.enum(['passed', 'failed', 'absent']).optional().nullable(),
});

whatsappAdminRouter.post(
  '/parents-exam/monitor/actions',
  validate(ParentsExamQueueAction),
  asyncWrapper(async (req, res) => {
    const data = await ParentsExamNotifyService.controlQueue(req.body);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/parents-exam/queue',
  asyncWrapper(async (_req, res) => {
    const data = await ParentsExamNotifyService.queue();
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/parents-exam/exams',
  asyncWrapper(async (_req, res) => {
    const exams = await ParentsExamNotifyService.listExams(50);
    res.json({ success: true, data: { exams } });
  }),
);

whatsappAdminRouter.put(
  '/parents-exam/exams/:examId',
  validate(z.object({ enabled: z.boolean() })),
  asyncWrapper(async (req, res) => {
    const examId = Number(req.params.examId);
    if (!examId) throw new HttpError(400, 'معرف الامتحان غير صحيح');
    const exam = await ParentsExamNotifyService.setExamEnabled(examId, req.body.enabled);
    res.json({ success: true, data: exam });
  }),
);

whatsappAdminRouter.get(
  '/parents-exam/exams/:examId/preview',
  asyncWrapper(async (req, res) => {
    const examId = Number(req.params.examId);
    if (!examId) throw new HttpError(400, 'معرف الامتحان غير صحيح');
    const data = await ParentsExamNotifyService.preview(examId);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/parents-exam/exams/:examId/test',
  validate(
    z.object({
      studentId: z.number().int().positive(),
      cohort: z.enum(['passed', 'failed', 'absent']),
    }),
  ),
  asyncWrapper(async (req, res) => {
    const examId = Number(req.params.examId);
    if (!examId) throw new HttpError(400, 'معرف الامتحان غير صحيح');
    const data = await ParentsExamNotifyService.testSend(examId, req.body.studentId, req.body.cohort);
    res.status(202).json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/parents-exam/exams/:examId/send',
  validate(
    z.object({
      passed: z.boolean().optional(),
      failed: z.boolean().optional(),
      absent: z.boolean().optional(),
    }),
  ),
  asyncWrapper(async (req, res) => {
    const examId = Number(req.params.examId);
    if (!examId) throw new HttpError(400, 'معرف الامتحان غير صحيح');
    const data = await ParentsExamNotifyService.sendCohorts(examId, req.body);
    res.status(202).json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/parents-exam/exams/:examId/pause',
  asyncWrapper(async (req, res) => {
    const examId = Number(req.params.examId);
    if (!examId) throw new HttpError(400, 'معرف الامتحان غير صحيح');
    const exam = await ParentsExamNotifyService.pause(examId);
    res.json({ success: true, data: exam });
  }),
);

whatsappAdminRouter.post(
  '/parents-exam/exams/:examId/resume',
  asyncWrapper(async (req, res) => {
    const examId = Number(req.params.examId);
    if (!examId) throw new HttpError(400, 'معرف الامتحان غير صحيح');
    const exam = await ParentsExamNotifyService.resume(examId);
    res.json({ success: true, data: exam });
  }),
);

whatsappAdminRouter.post(
  '/parents-exam/exams/:examId/cancel-pending',
  asyncWrapper(async (req, res) => {
    const examId = Number(req.params.examId);
    if (!examId) throw new HttpError(400, 'معرف الامتحان غير صحيح');
    const data = await ParentsExamNotifyService.cancelPending(examId);
    res.json({ success: true, data });
  }),
);

const TeachersManagementSettingsBody = z.object({
  enabled: z.boolean().optional(),
  sendHour: z.number().int().min(0).max(23).optional(),
  sendMinute: z.number().int().min(0).max(59).optional(),
  teacherIds: z.array(z.number().int().positive()).nullable().optional(),
  subscriptionAlertEnabled: z.boolean().optional(),
  subscriptionAlertHour: z.number().int().min(0).max(23).optional(),
  subscriptionAlertMinute: z.number().int().min(0).max(59).optional(),
  subscriptionAlertMessage: z.string().max(4000).optional(),
});

whatsappAdminRouter.get(
  '/teachers-management/settings',
  asyncWrapper(async (_req, res) => {
    const data = await TeachersManagementService.getSettings();
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.put(
  '/teachers-management/settings',
  validate(TeachersManagementSettingsBody),
  asyncWrapper(async (req, res) => {
    const data = await TeachersManagementService.saveSettings({
      ...req.body,
      updatedBy: req.user?.id ?? null,
    });
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/teachers-management/logs',
  asyncWrapper(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const limit = Number(req.query.limit || 50);
    const page = Number(req.query.page || 1);
    const data = await TeachersManagementService.listLogs({ status, q, limit, page });
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/teachers-management/retry',
  validate(
    z.object({
      logIds: z.array(z.number().int().positive()).max(100).optional(),
    }),
  ),
  asyncWrapper(async (req, res) => {
    const data = await TeachersManagementService.retryFailed(req.body.logIds);
    res.status(202).json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/teachers-management/test',
  validate(z.object({ teacherId: z.number().int().positive() })),
  asyncWrapper(async (req, res) => {
    const data = await TeachersManagementService.testSend(req.body.teacherId);
    res.status(202).json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/teachers-management/media',
  teachersMediaUpload.single('file'),
  asyncWrapper(async (req, res) => {
    if (!req.file?.filename) {
      throw new HttpError(400, 'أرفق ملف صورة أو فيديو في الحقل file');
    }
    const relative = `/uploads/whatsapp-teachers/${req.file.filename}`;
    const absolute = buildFileUrl(relative);
    if (!absolute) {
      throw new HttpError(500, 'تعذّر بناء رابط الملف');
    }
    const mime = String(req.file.mimetype || '').toLowerCase();
    const kind = mime.startsWith('video/')
      ? 'video'
      : mime.startsWith('image/')
        ? 'image'
        : path.extname(req.file.filename).match(/\.(mp4|mov|webm|mkv)$/i)
          ? 'video'
          : 'image';
    res.status(201).json({
      success: true,
      data: {
        url: absolute,
        path: relative,
        kind,
        mimetype: req.file.mimetype,
        bytes: req.file.size,
        filename: req.file.filename,
      },
    });
  }),
);

const TeachersBroadcastBody = z.object({
  body: z.string().max(4000).optional().nullable(),
  imageUrl: z.string().max(2000).optional().nullable(),
  videoUrl: z.string().max(2000).optional().nullable(),
  teacherIds: z.array(z.number().int().positive()).max(500).optional().nullable(),
});

whatsappAdminRouter.post(
  '/teachers-management/broadcast',
  validate(TeachersBroadcastBody),
  asyncWrapper(async (req, res) => {
    const data = await TeachersManagementService.broadcast({
      body: req.body.body,
      imageUrl: req.body.imageUrl,
      videoUrl: req.body.videoUrl,
      teacherIds: req.body.teacherIds,
      createdBy: req.user?.id ?? null,
    });
    res.status(202).json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/teachers-management/broadcasts',
  asyncWrapper(async (req, res) => {
    const data = await TeachersManagementService.listBroadcasts({
      limit: Number(req.query.limit || 20),
      page: Number(req.query.page || 1),
    });
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/teachers-management/subscription-logs',
  asyncWrapper(async (req, res) => {
    const data = await TeachersManagementService.listSubscriptionAlertLogs({
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
      limit: Number(req.query.limit || 50),
      page: Number(req.query.page || 1),
    });
    res.json({ success: true, data });
  }),
);

// ─── AI Sales Agent ─────────────────────────────────────────────────────────
const salesKbUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

whatsappAdminRouter.get(
  '/sales-agent/overview',
  asyncWrapper(async (_req, res) => {
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.getOverview();
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/sales-agent/sessions',
  asyncWrapper(async (req, res) => {
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.listSessions({
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0,
    });
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/sales-agent/sessions',
  asyncWrapper(async (req, res) => {
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.createSession(req.body, req.user?.id);
    res.status(201).json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/sales-agent/sessions/:id',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.getSessionDashboard(id);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.patch(
  '/sales-agent/sessions/:id',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.updateSession(id, req.body);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/sales-agent/sessions/:id/status',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    const status = String(req.body?.status || '');
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    if (!['draft', 'active', 'paused', 'archived', 'error'].includes(status)) {
      throw new HttpError(400, 'حالة غير صالحة');
    }
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.setSessionStatus(id, status as any);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/sales-agent/sessions/:id/knowledge',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.listKnowledge(id);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/sales-agent/sessions/:id/knowledge',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.addKnowledge(id, req.body);
    res.status(201).json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/sales-agent/sessions/:id/knowledge/upload',
  salesKbUpload.single('file'),
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    if (!req.file) throw new HttpError(400, 'الملف مطلوب');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.uploadKnowledgeFile(id, req.file, {
      title: typeof req.body?.title === 'string' ? req.body.title : undefined,
      kind: typeof req.body?.kind === 'string' ? (req.body.kind as any) : undefined,
    });
    res.status(201).json({ success: true, data });
  }),
);

whatsappAdminRouter.patch(
  '/sales-agent/sessions/:id/knowledge/:docId',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    const docId = Number(req.params.docId);
    if (!id || !docId) throw new HttpError(400, 'معرف غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.updateKnowledge(id, docId, req.body);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.delete(
  '/sales-agent/sessions/:id/knowledge/:docId',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    const docId = Number(req.params.docId);
    if (!id || !docId) throw new HttpError(400, 'معرف غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.deleteKnowledge(id, docId);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/sales-agent/sessions/:id/leads',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    if (!id) throw new HttpError(400, 'معرف الجلسة غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.listLeads(id, req.query);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.get(
  '/sales-agent/sessions/:id/leads/:leadId',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    const leadId = Number(req.params.leadId);
    if (!id || !leadId) throw new HttpError(400, 'معرف غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.getLead(id, leadId);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.patch(
  '/sales-agent/sessions/:id/leads/:leadId',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    const leadId = Number(req.params.leadId);
    if (!id || !leadId) throw new HttpError(400, 'معرف غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.updateLead(id, leadId, req.body);
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/sales-agent/sessions/:id/leads/:leadId/ai',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    const leadId = Number(req.params.leadId);
    if (!id || !leadId) throw new HttpError(400, 'معرف غير صحيح');
    const enabled = req.body?.enabled !== false && req.body?.enabled !== 'false';
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.setLeadAi(id, leadId, Boolean(enabled));
    res.json({ success: true, data });
  }),
);

whatsappAdminRouter.post(
  '/sales-agent/sessions/:id/leads/:leadId/followups',
  asyncWrapper(async (req, res) => {
    const id = Number(req.params.id);
    const leadId = Number(req.params.leadId);
    if (!id || !leadId) throw new HttpError(400, 'معرف غير صحيح');
    const { AiSalesAdminService } = await import('../automations/aiSalesAgent/adminService.js');
    const data = await AiSalesAdminService.createFollowup(id, leadId, req.body);
    res.status(201).json({ success: true, data });
  }),
);
