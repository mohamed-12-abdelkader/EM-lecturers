-- Up Migration
-- Archive + detach enrollments/groups when a platform student is soft-deleted,
-- so they disappear from courses/reports until restore.

CREATE TABLE IF NOT EXISTS platform_student_enrollment_archive (
  user_id                 INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id               INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  enrolled_at             TIMESTAMP,
  subscription_status     VARCHAR(20),
  is_blocked_by_teacher   BOOLEAN,
  blocked_at              TIMESTAMP,
  blocked_by              INTEGER,
  expires_at              TIMESTAMP,
  archived_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, course_id)
);

CREATE INDEX IF NOT EXISTS idx_ps_enroll_archive_user
  ON platform_student_enrollment_archive (user_id);

CREATE TABLE IF NOT EXISTS platform_student_group_archive (
  student_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id         INTEGER NOT NULL REFERENCES study_groups(id) ON DELETE CASCADE,
  joined_at        TIMESTAMP,
  number_in_group  INTEGER,
  archived_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (student_id, group_id)
);

CREATE INDEX IF NOT EXISTS idx_ps_group_archive_student
  ON platform_student_group_archive (student_id);

-- Backfill: detach already soft-deleted platform students from courses/groups
INSERT INTO platform_student_enrollment_archive (
  user_id, course_id, enrolled_at, subscription_status,
  is_blocked_by_teacher, blocked_at, blocked_by, expires_at, archived_at
)
SELECT e.user_id, e.course_id, e.enrolled_at, e.subscription_status,
       e.is_blocked_by_teacher, e.blocked_at, e.blocked_by, e.expires_at, NOW()
FROM enrollments e
JOIN users u ON u.id = e.user_id
WHERE u.role = 'student' AND u.deleted_at IS NOT NULL
ON CONFLICT (user_id, course_id) DO NOTHING;

DELETE FROM enrollments e
USING users u
WHERE e.user_id = u.id
  AND u.role = 'student'
  AND u.deleted_at IS NOT NULL;

INSERT INTO platform_student_group_archive (
  student_id, group_id, joined_at, number_in_group, archived_at
)
SELECT gs.student_id, gs.group_id, gs.joined_at, gs.number_in_group, NOW()
FROM group_students gs
JOIN users u ON u.id = gs.student_id
WHERE u.role = 'student' AND u.deleted_at IS NOT NULL
ON CONFLICT (student_id, group_id) DO NOTHING;

DELETE FROM group_students gs
USING users u
WHERE gs.student_id = u.id
  AND u.role = 'student'
  AND u.deleted_at IS NOT NULL;

UPDATE wa_parent_exam_notifications n
SET status = 'cancelled',
    skip_reason = COALESCE(n.skip_reason, 'student_deleted')
FROM users u
WHERE n.student_user_id = u.id
  AND u.role = 'student'
  AND u.deleted_at IS NOT NULL
  AND n.status = 'scheduled';

-- Down Migration
-- DROP TABLE IF EXISTS platform_student_group_archive;
-- DROP TABLE IF EXISTS platform_student_enrollment_archive;
