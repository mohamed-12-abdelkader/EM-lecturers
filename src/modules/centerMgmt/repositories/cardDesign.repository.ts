import pool from '../../../db/pool';

export type CardLayoutFieldType =
  | 'name'
  | 'grade'
  | 'group'
  | 'code'
  | 'qr'
  | 'barcode'
  | 'label';

export interface CardLayoutField {
  id: string;
  type: CardLayoutFieldType;
  /** نسب مئوية من عرض/ارتفاع الكارت (0–100) */
  x: number;
  y: number;
  w: number;
  h: number;
  fontSize?: number;
  color?: string;
  align?: 'right' | 'center' | 'left';
  fontFamily?: string;
  fontWeight?: 'normal' | 'bold';
  bgColor?: string | null;
  label?: string | null;
  /** للنص: أقصى عدد أحرف قبل القص */
  maxChars?: number | null;
}

export interface TcStudentCardDesignRow {
  teacher_id: number;
  background_url: string;
  background_width_px: number | null;
  background_height_px: number | null;
  aspect_ratio: number | null;
  layout_json: CardLayoutField[];
  cards_per_page: number;
  created_at: Date;
  updated_at: Date;
}

function normalizeLayout(raw: unknown): CardLayoutField[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const row = item as Record<string, unknown>;
      return {
        id: String(row.id || `${row.type || 'field'}-${Math.random().toString(36).slice(2, 8)}`),
        type: String(row.type || 'label') as CardLayoutFieldType,
        x: Number(row.x) || 0,
        y: Number(row.y) || 0,
        w: Number(row.w) || 10,
        h: Number(row.h) || 10,
        fontSize: row.fontSize != null ? Number(row.fontSize) : undefined,
        color: row.color != null ? String(row.color) : undefined,
        align:
          row.align === 'left' || row.align === 'center' || row.align === 'right'
            ? row.align
            : 'right',
        fontFamily: row.fontFamily != null ? String(row.fontFamily) : undefined,
        fontWeight: row.fontWeight === 'bold' ? 'bold' : 'normal',
        bgColor: row.bgColor != null ? String(row.bgColor) : null,
        label: row.label != null ? String(row.label) : null,
        maxChars: row.maxChars != null ? Number(row.maxChars) : null,
      };
    });
}

function mapRow(row: Record<string, unknown>): TcStudentCardDesignRow {
  return {
    teacher_id: Number(row.teacher_id),
    background_url: String(row.background_url || ''),
    background_width_px:
      row.background_width_px != null ? Number(row.background_width_px) : null,
    background_height_px:
      row.background_height_px != null ? Number(row.background_height_px) : null,
    aspect_ratio: row.aspect_ratio != null ? Number(row.aspect_ratio) : null,
    layout_json: normalizeLayout(row.layout_json),
    cards_per_page: Number(row.cards_per_page) || 9,
    created_at: row.created_at as Date,
    updated_at: row.updated_at as Date,
  };
}

export class CardDesignRepository {
  static async get(teacherId: number): Promise<TcStudentCardDesignRow | null> {
    const result = await pool.query(
      `SELECT * FROM tc_student_card_designs WHERE teacher_id = $1`,
      [teacherId],
    );
    if (!result.rowCount) return null;
    return mapRow(result.rows[0] as Record<string, unknown>);
  }

  static async upsert(
    teacherId: number,
    input: {
      background_url: string;
      background_width_px?: number | null;
      background_height_px?: number | null;
      aspect_ratio?: number | null;
      layout_json?: CardLayoutField[];
      cards_per_page?: number;
    },
  ): Promise<TcStudentCardDesignRow> {
    const layout = normalizeLayout(input.layout_json ?? []);
    const result = await pool.query(
      `INSERT INTO tc_student_card_designs (
         teacher_id, background_url, background_width_px, background_height_px,
         aspect_ratio, layout_json, cards_per_page
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       ON CONFLICT (teacher_id) DO UPDATE SET
         background_url = EXCLUDED.background_url,
         background_width_px = EXCLUDED.background_width_px,
         background_height_px = EXCLUDED.background_height_px,
         aspect_ratio = EXCLUDED.aspect_ratio,
         layout_json = EXCLUDED.layout_json,
         cards_per_page = EXCLUDED.cards_per_page,
         updated_at = NOW()
       RETURNING *`,
      [
        teacherId,
        input.background_url,
        input.background_width_px ?? null,
        input.background_height_px ?? null,
        input.aspect_ratio ?? null,
        JSON.stringify(layout),
        input.cards_per_page ?? 9,
      ],
    );
    return mapRow(result.rows[0] as Record<string, unknown>);
  }

  static async delete(teacherId: number): Promise<boolean> {
    const result = await pool.query(
      `DELETE FROM tc_student_card_designs WHERE teacher_id = $1`,
      [teacherId],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
