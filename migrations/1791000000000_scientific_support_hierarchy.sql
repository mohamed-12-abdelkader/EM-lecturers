-- Up Migration
-- Scientific support hierarchy on top of existing QB subjects + teacher_subjects

CREATE TABLE IF NOT EXISTS scientific_lessons (
  id SERIAL PRIMARY KEY,
  subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  order_num INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_scientific_lessons_subject_id
  ON scientific_lessons(subject_id);
CREATE INDEX IF NOT EXISTS idx_scientific_lessons_subject_order
  ON scientific_lessons(subject_id, order_num);

CREATE TABLE IF NOT EXISTS scientific_knowledge_files (
  id SERIAL PRIMARY KEY,
  subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  lesson_id INTEGER NOT NULL REFERENCES scientific_lessons(id) ON DELETE CASCADE,
  owner_type VARCHAR(20) NOT NULL CHECK (owner_type IN ('admin', 'teacher')),
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_teacher_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER,
  file_type VARCHAR(100),
  content_text TEXT,
  processing_status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (processing_status IN ('pending', 'processing', 'completed', 'failed')),
  processing_error TEXT,
  processed_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_scientific_knowledge_files_subject_lesson
  ON scientific_knowledge_files(subject_id, lesson_id);
CREATE INDEX IF NOT EXISTS idx_scientific_knowledge_files_owner
  ON scientific_knowledge_files(owner_type, owner_id);
CREATE INDEX IF NOT EXISTS idx_scientific_knowledge_files_status
  ON scientific_knowledge_files(processing_status);
CREATE INDEX IF NOT EXISTS idx_scientific_knowledge_files_tenant
  ON scientific_knowledge_files(tenant_teacher_id);

CREATE TABLE IF NOT EXISTS scientific_knowledge_jobs (
  id SERIAL PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES scientific_knowledge_files(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  error TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_scientific_knowledge_jobs_file_id
  ON scientific_knowledge_jobs(file_id);

ALTER TABLE course_content_files
  ADD COLUMN IF NOT EXISTS migrated_to_file_id INTEGER REFERENCES scientific_knowledge_files(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION trg_scientific_lessons_updated_at() RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS set_scientific_lessons_updated_at ON scientific_lessons;
CREATE TRIGGER set_scientific_lessons_updated_at
  BEFORE UPDATE ON scientific_lessons
  FOR EACH ROW EXECUTE FUNCTION trg_scientific_lessons_updated_at();

CREATE OR REPLACE FUNCTION trg_scientific_knowledge_files_updated_at() RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS set_scientific_knowledge_files_updated_at ON scientific_knowledge_files;
CREATE TRIGGER set_scientific_knowledge_files_updated_at
  BEFORE UPDATE ON scientific_knowledge_files
  FOR EACH ROW EXECUTE FUNCTION trg_scientific_knowledge_files_updated_at();

-- Down Migration
-- DROP TRIGGER IF EXISTS set_scientific_knowledge_files_updated_at ON scientific_knowledge_files;
-- DROP TRIGGER IF EXISTS set_scientific_lessons_updated_at ON scientific_lessons;
-- ALTER TABLE course_content_files DROP COLUMN IF EXISTS migrated_to_file_id;
-- DROP TABLE IF EXISTS scientific_knowledge_jobs;
-- DROP TABLE IF EXISTS scientific_knowledge_files;
-- DROP TABLE IF EXISTS scientific_lessons;
