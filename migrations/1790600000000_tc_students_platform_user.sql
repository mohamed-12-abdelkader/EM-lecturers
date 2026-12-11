-- Link center (tc_students) records to platform login accounts (users)
ALTER TABLE tc_students
  ADD COLUMN IF NOT EXISTS platform_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tc_students_platform_user
  ON tc_students (platform_user_id)
  WHERE platform_user_id IS NOT NULL;

-- Down Migration
-- DROP INDEX IF EXISTS idx_tc_students_platform_user;
-- ALTER TABLE tc_students DROP COLUMN IF EXISTS platform_user_id;
