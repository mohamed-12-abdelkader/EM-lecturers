-- Up Migration
-- يضمن وجود قيد UNIQUE(question_id) على question_media
-- (مطلوب لـ INSERT ... ON CONFLICT (question_id) في استيراد الأسئلة المستخرجة ورفع صور الأسئلة)

-- إزالة التكرارات إن وجدت (الإبقاء على أحدث صف لكل سؤال)
DELETE FROM question_media a
USING question_media b
WHERE a.question_id = b.question_id
  AND a.id < b.id;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (i.indkey)
    WHERE t.relname = 'question_media'
      AND i.indisunique
      AND i.indnatts = 1
      AND a.attname = 'question_id'
  ) THEN
    CREATE UNIQUE INDEX question_media_question_id_key ON question_media (question_id);
  END IF;
END $$;

-- Down Migration
DROP INDEX IF EXISTS question_media_question_id_key;
