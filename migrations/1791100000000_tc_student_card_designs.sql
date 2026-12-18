-- Up Migration
-- تصميم كارت السنتر لكل مدرس (خلفية + أماكن الحقول كنسب مئوية)

CREATE TABLE IF NOT EXISTS tc_student_card_designs (
  teacher_id            INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  background_url        TEXT NOT NULL,
  background_width_px   INTEGER,
  background_height_px  INTEGER,
  aspect_ratio          NUMERIC(10, 6),
  layout_json           JSONB NOT NULL DEFAULT '[]'::jsonb,
  cards_per_page        SMALLINT NOT NULL DEFAULT 9
                        CHECK (cards_per_page IN (1, 2, 4, 6, 8, 9)),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE tc_student_card_designs IS
  'تصميم كروت طلاب السنتر — خلفية المدرس + مواضع الحقول (% من أبعاد الكارت)';

COMMENT ON COLUMN tc_student_card_designs.layout_json IS
  'مصفوفة عناصر: type,x,y,w,h,fontSize,color,align,fontFamily,fontWeight,bgColor,… (x/y/w/h نسب مئوية)';

-- Down Migration
-- DROP TABLE IF EXISTS tc_student_card_designs;
