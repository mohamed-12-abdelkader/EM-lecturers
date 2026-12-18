import { HttpError } from '../../../utils';
import { ActivityLogsRepository } from '../repositories/activityLogs.repository';
import {
  CardDesignRepository,
  type CardLayoutField,
} from '../repositories/cardDesign.repository';

const ALLOWED_TYPES = new Set([
  'name',
  'grade',
  'group',
  'code',
  'qr',
  'barcode',
  'label',
]);

function clampPct(n: number, min = 0, max = 100) {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function sanitizeLayout(layout: CardLayoutField[]): CardLayoutField[] {
  return (layout || [])
    .filter((f) => f && ALLOWED_TYPES.has(f.type))
    .slice(0, 40)
    .map((f, index) => ({
      id: String(f.id || `${f.type}-${index + 1}`).slice(0, 64),
      type: f.type,
      x: clampPct(Number(f.x)),
      y: clampPct(Number(f.y)),
      w: clampPct(Number(f.w), 1, 100),
      h: clampPct(Number(f.h), 1, 100),
      fontSize:
        f.fontSize != null
          ? Math.min(72, Math.max(6, Number(f.fontSize) || 14))
          : undefined,
      color: f.color ? String(f.color).slice(0, 32) : '#1A365D',
      align: f.align === 'left' || f.align === 'center' ? f.align : 'right',
      fontFamily: f.fontFamily ? String(f.fontFamily).slice(0, 80) : 'Tahoma',
      fontWeight: f.fontWeight === 'bold' ? 'bold' : 'normal',
      bgColor: f.bgColor ? String(f.bgColor).slice(0, 32) : null,
      label: f.label != null ? String(f.label).slice(0, 120) : null,
      maxChars:
        f.maxChars != null
          ? Math.min(200, Math.max(4, Number(f.maxChars) || 40))
          : null,
    }));
}

export class CardDesignService {
  static get(teacherId: number) {
    return CardDesignRepository.get(teacherId);
  }

  static async upsert(
    teacherId: number,
    actorUserId: number,
    input: {
      background_url: string;
      background_width_px?: number | null;
      background_height_px?: number | null;
      aspect_ratio?: number | null;
      layout_json?: CardLayoutField[];
      cards_per_page?: number;
    },
  ) {
    const backgroundUrl = String(input.background_url || '').trim();
    if (!backgroundUrl) {
      throw new HttpError(400, 'رابط صورة التصميم مطلوب');
    }
    if (backgroundUrl.length > 2000) {
      throw new HttpError(400, 'رابط صورة التصميم طويل جداً');
    }

    const cardsPerPage = input.cards_per_page ?? 9;
    if (![1, 2, 4, 6, 8, 9].includes(cardsPerPage)) {
      throw new HttpError(400, 'عدد الكروت في الصفحة غير صالح');
    }

    const saved = await CardDesignRepository.upsert(teacherId, {
      background_url: backgroundUrl,
      background_width_px: input.background_width_px ?? null,
      background_height_px: input.background_height_px ?? null,
      aspect_ratio: input.aspect_ratio ?? null,
      layout_json: sanitizeLayout(input.layout_json || []),
      cards_per_page: cardsPerPage,
    });

    await ActivityLogsRepository.log({
      teacherId,
      actorUserId,
      action: 'center.card_design.upsert',
      entityType: 'tc_student_card_designs',
      entityId: teacherId,
      meta: {
        fields: saved.layout_json.length,
        cards_per_page: saved.cards_per_page,
      },
    });

    return saved;
  }

  static async remove(teacherId: number, actorUserId: number) {
    const ok = await CardDesignRepository.delete(teacherId);
    if (!ok) throw new HttpError(404, 'لا يوجد تصميم محفوظ');

    await ActivityLogsRepository.log({
      teacherId,
      actorUserId,
      action: 'center.card_design.delete',
      entityType: 'tc_student_card_designs',
      entityId: teacherId,
      meta: {},
    });

    return { deleted: true };
  }
}
