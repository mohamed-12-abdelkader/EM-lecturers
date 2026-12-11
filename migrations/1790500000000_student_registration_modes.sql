-- Student registration modes are stored in tenant_settings.data.registration_mode
-- Values:
--   self_registration     = mode 1 (default / current marketplace)
--   teacher_registration  = mode 2 (center: teacher creates students, code-only login, open courses)
--   hybrid                = mode 3 (self-register + center tools, paid subscriptions remain)
--
-- No schema change required for the mode itself (JSONB). This migration documents the contract
-- and ensures student_code infrastructure exists for center / hybrid teacher-created accounts.

CREATE SEQUENCE IF NOT EXISTS student_code_seq START WITH 10001;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS student_code VARCHAR(20),
  ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS managed_by_teacher_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_student_code_unique
  ON users (student_code)
  WHERE student_code IS NOT NULL;

-- Down Migration
-- (mode lives in JSONB — clear hybrid/teacher modes manually if rolling back)
-- DROP INDEX IF EXISTS idx_users_student_code_unique;
