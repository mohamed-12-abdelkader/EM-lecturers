-- Up Migration
-- Parent exam WhatsApp sends are not capped or deferred for a daily count.

UPDATE wa_services
SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{daily_cap}', '0'::jsonb, true)
WHERE key = 'parents_exam_notify';

UPDATE wa_parent_exam_notifications
SET ready_at = NOW()
WHERE status = 'scheduled'
  AND job_id IS NULL
  AND ready_at > NOW();

UPDATE wa_outbound_jobs
SET scheduled_at = NOW()
WHERE status IN ('pending', 'failed')
  AND trigger_type LIKE 'parents_exam_%'
  AND scheduled_at > NOW();

-- Down Migration
UPDATE wa_services
SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{daily_cap}', '400'::jsonb, true)
WHERE key = 'parents_exam_notify';
