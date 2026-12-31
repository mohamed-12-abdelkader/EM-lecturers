-- Up Migration
-- صححلي MVP: نموذج إجابة مصوّر + تصحيح أوراق الطلاب بواسطة المدرس

CREATE TABLE IF NOT EXISTS sahhli_homeworks (
  id SERIAL PRIMARY KEY,
  teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id INTEGER,
  title TEXT NOT NULL,
  total_score NUMERIC(8, 2) NOT NULL DEFAULT 10,
  key_status VARCHAR(20) NOT NULL DEFAULT 'processing'
    CHECK (key_status IN ('processing', 'ready', 'failed')),
  key_stage VARCHAR(30),
  key_error TEXT,
  key_ocr_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sahhli_homeworks_teacher
  ON sahhli_homeworks(teacher_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sahhli_key_pages (
  id SERIAL PRIMARY KEY,
  homework_id INTEGER NOT NULL REFERENCES sahhli_homeworks(id) ON DELETE CASCADE,
  page_index INTEGER NOT NULL DEFAULT 0,
  file_path TEXT NOT NULL,
  file_name TEXT,
  file_type TEXT,
  ocr_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sahhli_key_pages_hw
  ON sahhli_key_pages(homework_id, page_index);

CREATE TABLE IF NOT EXISTS sahhli_questions (
  id SERIAL PRIMARY KEY,
  homework_id INTEGER NOT NULL REFERENCES sahhli_homeworks(id) ON DELETE CASCADE,
  question_no TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  question_type VARCHAR(20) NOT NULL DEFAULT 'unknown'
    CHECK (question_type IN ('mcq', 'essay', 'problem', 'unknown')),
  question_text TEXT,
  options_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  correct_answer TEXT,
  max_score NUMERIC(8, 2) NOT NULL DEFAULT 1,
  page_index INTEGER,
  unclear BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sahhli_questions_hw
  ON sahhli_questions(homework_id, sort_order);

CREATE TABLE IF NOT EXISTS sahhli_corrections (
  id SERIAL PRIMARY KEY,
  homework_id INTEGER NOT NULL REFERENCES sahhli_homeworks(id) ON DELETE CASCADE,
  teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_name TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'uploaded'
    CHECK (status IN ('uploaded', 'processing', 'done', 'failed')),
  stage VARCHAR(30),
  error_message TEXT,
  ocr_text TEXT,
  total_awarded NUMERIC(8, 2),
  total_max NUMERIC(8, 2),
  percent NUMERIC(6, 2),
  correct_count INTEGER NOT NULL DEFAULT 0,
  wrong_count INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sahhli_corrections_hw
  ON sahhli_corrections(homework_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sahhli_corrections_teacher
  ON sahhli_corrections(teacher_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sahhli_correction_pages (
  id SERIAL PRIMARY KEY,
  correction_id INTEGER NOT NULL REFERENCES sahhli_corrections(id) ON DELETE CASCADE,
  page_index INTEGER NOT NULL DEFAULT 0,
  file_path TEXT NOT NULL,
  file_name TEXT,
  file_type TEXT,
  ocr_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sahhli_correction_pages
  ON sahhli_correction_pages(correction_id, page_index);

CREATE TABLE IF NOT EXISTS sahhli_grades (
  id SERIAL PRIMARY KEY,
  correction_id INTEGER NOT NULL REFERENCES sahhli_corrections(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES sahhli_questions(id) ON DELETE CASCADE,
  student_answer TEXT,
  correct_answer TEXT,
  result VARCHAR(20) NOT NULL DEFAULT 'review'
    CHECK (result IN ('correct', 'wrong', 'review')),
  awarded_score NUMERIC(8, 2) NOT NULL DEFAULT 0,
  max_score NUMERIC(8, 2) NOT NULL DEFAULT 1,
  explanation TEXT,
  student_page_path TEXT,
  teacher_edited BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (correction_id, question_id)
);

CREATE INDEX IF NOT EXISTS idx_sahhli_grades_correction
  ON sahhli_grades(correction_id);
