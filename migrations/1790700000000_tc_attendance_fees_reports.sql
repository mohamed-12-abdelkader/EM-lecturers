-- Up Migration
-- Center attendance modes, billing month close, report indexes

CREATE TABLE IF NOT EXISTS tc_center_settings (
  teacher_id                 INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  attendance_mode            VARCHAR(30) NOT NULL DEFAULT 'group_schedule'
                             CHECK (attendance_mode IN ('group_schedule', 'flexible_weekly')),
  weekly_required_sessions   SMALLINT NOT NULL DEFAULT 2
                             CHECK (weekly_required_sessions BETWEEN 1 AND 14),
  -- 0=Sunday … 6=Saturday (Egypt centers typically Saturday)
  week_starts_on             SMALLINT NOT NULL DEFAULT 6
                             CHECK (week_starts_on BETWEEN 0 AND 6),
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE tc_billing_months
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'open';

ALTER TABLE tc_billing_months
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;

ALTER TABLE tc_billing_months
  ADD COLUMN IF NOT EXISTS closed_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tc_billing_months_status_check'
  ) THEN
    ALTER TABLE tc_billing_months
      ADD CONSTRAINT tc_billing_months_status_check
      CHECK (status IN ('open', 'closed'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_tc_attendance_teacher_date
  ON tc_attendance (teacher_id, attendance_date);

CREATE INDEX IF NOT EXISTS idx_tc_attendance_teacher_student_date
  ON tc_attendance (teacher_id, student_id, attendance_date);

CREATE INDEX IF NOT EXISTS idx_tc_attendance_status_date
  ON tc_attendance (teacher_id, status, attendance_date);

CREATE INDEX IF NOT EXISTS idx_tc_billing_months_status
  ON tc_billing_months (teacher_id, status, year DESC, month DESC);

-- Down Migration
-- ALTER TABLE tc_billing_months DROP COLUMN IF EXISTS closed_by;
-- ALTER TABLE tc_billing_months DROP COLUMN IF EXISTS closed_at;
-- ALTER TABLE tc_billing_months DROP COLUMN IF EXISTS status;
-- DROP TABLE IF EXISTS tc_center_settings;
