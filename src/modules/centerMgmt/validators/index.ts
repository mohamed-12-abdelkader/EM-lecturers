import { z } from 'zod';

const daySchema = z.string().min(1).max(30);

export const CreateGroupSchema = z.object({
  name: z.string().min(1).max(200),
  grade_id: z.coerce.number().int().positive().optional().nullable(),
  subject_id: z.coerce.number().int().positive().optional().nullable(),
  days: z.array(daySchema).min(1),
  start_time: z.string().max(20).optional().nullable(),
  end_time: z.string().max(20).optional().nullable(),
  monthly_fee: z.coerce.number().min(0),
  study_start_date: z.string().optional().nullable(),
  notes: z.string().max(5000).optional().nullable(),
  status: z.enum(['active', 'paused']).optional(),
});

export const UpdateGroupSchema = CreateGroupSchema.partial();

export const CreateStudentSchema = z.object({
  full_name: z.string().min(1).max(200),
  phone: z
    .union([z.string().min(5).max(30), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v ? v : null)),
  parent_phone: z
    .union([z.string().min(5).max(30), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v ? v : null)),
  notes: z.string().max(5000).optional().nullable(),
  /** حالة الاشتراك للشهر الحالي عند الإنشاء (اختياري) */
  payment_status: z.enum(['paid', 'unpaid', 'partial', 'exempt']).optional().nullable(),
  amount_paid: z.coerce.number().min(0).optional(),
  exemption_reason: z.string().max(1000).optional().nullable(),
});

export const UpdateStudentSchema = z.object({
  full_name: z.string().min(1).max(200).optional(),
  phone: z.string().min(5).max(30).optional().nullable(),
  parent_phone: z.string().min(5).max(30).optional().nullable(),
  notes: z.string().max(5000).optional().nullable(),
  is_active: z.boolean().optional(),
});

export const OpenBillingMonthSchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  notes: z.string().max(2000).optional().nullable(),
  /** الطلاب اللي جددوا — الباقي unpaid */
  renewed_student_ids: z.array(z.coerce.number().int().positive()).optional(),
  /** تعيين حالة افتراضية لكل الاشتراكات الجديدة */
  default_status: z.enum(['paid', 'unpaid', 'partial', 'exempt']).optional(),
});

export const UpdateSubscriptionSchema = z.object({
  status: z.enum(['paid', 'unpaid', 'partial', 'exempt']),
  amount_paid: z.coerce.number().min(0).optional(),
  exemption_reason: z.string().max(1000).optional().nullable(),
});

export const BulkUpdateSubscriptionsSchema = z.object({
  updates: z
    .array(
      z.object({
        subscription_id: z.coerce.number().int().positive(),
        status: z.enum(['paid', 'unpaid', 'partial', 'exempt']),
        amount_paid: z.coerce.number().min(0).optional(),
        exemption_reason: z.string().max(1000).optional().nullable(),
      }),
    )
    .min(1)
    .max(500),
});

export const CreatePaymentSchema = z.object({
  student_id: z.coerce.number().int().positive(),
  group_id: z.coerce.number().int().positive().optional().nullable(),
  subscription_id: z.coerce.number().int().positive().optional().nullable(),
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  amount: z.coerce.number().positive(),
  method: z.enum(['cash', 'transfer', 'vodafone_cash', 'other']).optional(),
  notes: z.string().max(2000).optional().nullable(),
  paid_at: z.string().optional().nullable(),
});

/** YYYY-MM-DD (ويقبل تاريخ بوقت ويأخذ اليوم فقط). تاريخ غير حقيقي كان بيرجّع 500 من قاعدة البيانات. */
export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}/, 'التاريخ غير صالح')
  .transform((v) => v.slice(0, 10))
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'التاريخ غير صالح');

export const ManualAttendanceSchema = z.object({
  group_id: z.coerce.number().int().positive(),
  student_id: z.coerce.number().int().positive(),
  attendance_date: isoDateSchema,
  status: z.enum(['present', 'absent', 'late', 'excused']),
  notes: z.string().max(1000).optional().nullable(),
  allow_exception: z.boolean().optional(),
});

export const BulkAttendanceSchema = z.object({
  group_id: z.coerce.number().int().positive(),
  attendance_date: isoDateSchema,
  allow_exception: z.boolean().optional(),
  records: z
    .array(
      z.object({
        student_id: z.coerce.number().int().positive(),
        status: z.enum(['present', 'absent', 'late', 'excused']),
        notes: z.string().max(1000).optional().nullable(),
        allow_exception: z.boolean().optional(),
        /** لا يغيّر تسجيلاً موجوداً: للغياب الافتراضي حتى لا يمسح مسح QR من جهاز آخر */
        only_if_missing: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(2000),
});

export const ScanAttendanceSchema = z.object({
  qr_token: z.string().min(1).optional(),
  qr_payload: z.string().min(1).optional(),
  /** كود السنتر المكتوب يدوياً أو من قارئ باركود */
  student_code: z.string().trim().min(1).max(200).optional(),
  group_id: z.coerce.number().int().positive(),
  attendance_date: isoDateSchema.optional(),
  status: z.enum(['present', 'late']).optional(),
  notes: z.string().max(1000).optional().nullable(),
  allow_exception: z.boolean().optional(),
}).refine((d) => Boolean(d.qr_token || d.qr_payload || d.student_code), {
  message: 'qr_token or qr_payload or student_code is required',
});

export const UpdateCenterSettingsSchema = z.object({
  attendance_mode: z.enum(['group_schedule', 'flexible_weekly']).optional(),
  weekly_required_sessions: z.coerce.number().int().min(1).max(14).optional(),
  week_starts_on: z.coerce.number().int().min(0).max(6).optional(),
});

export const CloseAndOpenNextMonthSchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  notes: z.string().max(2000).optional().nullable(),
  default_status: z.enum(['paid', 'unpaid', 'partial', 'exempt']).optional(),
});

const examGradeItemSchema = z.object({
  student_id: z.coerce.number().int().positive(),
  score: z.coerce.number().min(0).optional().nullable(),
  is_absent: z.boolean().optional(),
  notes: z.string().max(1000).optional().nullable(),
});

export const CreateGroupExamSchema = z.object({
  title: z.string().min(1).max(200),
  total_grade: z.coerce.number().positive(),
  exam_date: z.string().min(8).max(20).optional().nullable(),
  notes: z.string().max(5000).optional().nullable(),
  grades: z.array(examGradeItemSchema).max(500).optional(),
});

export const UpdateGroupExamSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  total_grade: z.coerce.number().positive().optional(),
  exam_date: z.string().min(8).max(20).optional().nullable(),
  notes: z.string().max(5000).optional().nullable(),
});

export const UpsertExamGradesSchema = z.object({
  grades: z.array(examGradeItemSchema).min(1).max(500),
});

export const UpdateExamGradeSchema = z
  .object({
    score: z.coerce.number().min(0).optional().nullable(),
    is_absent: z.boolean().optional(),
    notes: z.string().max(1000).optional().nullable(),
  })
  .refine((d) => d.score !== undefined || d.is_absent !== undefined || d.notes !== undefined, {
    message: 'أرسل score أو is_absent أو notes',
  });

const cardLayoutFieldSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.enum(['name', 'grade', 'group', 'code', 'qr', 'barcode', 'label']),
  x: z.coerce.number(),
  y: z.coerce.number(),
  w: z.coerce.number(),
  h: z.coerce.number(),
  fontSize: z.coerce.number().optional(),
  color: z.string().max(32).optional(),
  align: z.enum(['right', 'center', 'left']).optional(),
  fontFamily: z.string().max(80).optional(),
  fontWeight: z.enum(['normal', 'bold']).optional(),
  bgColor: z.string().max(32).optional().nullable(),
  label: z.string().max(120).optional().nullable(),
  maxChars: z.coerce.number().optional().nullable(),
});

export const UpsertCardDesignSchema = z.object({
  background_url: z.string().min(1).max(2000),
  background_width_px: z.coerce.number().int().positive().optional().nullable(),
  background_height_px: z.coerce.number().int().positive().optional().nullable(),
  aspect_ratio: z.coerce.number().positive().optional().nullable(),
  layout_json: z.array(cardLayoutFieldSchema).max(40).optional(),
  cards_per_page: z.coerce.number().int().optional(),
});
