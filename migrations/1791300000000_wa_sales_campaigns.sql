-- Up Migration: WhatsApp marketing campaigns for the sales service

CREATE TABLE IF NOT EXISTS wa_campaigns (
  id SERIAL PRIMARY KEY,
  idempotency_key VARCHAR(100) NULL UNIQUE,
  name VARCHAR(200) NOT NULL,
  sales_session_id INTEGER NULL REFERENCES wa_sales_agent_sessions(id) ON DELETE SET NULL,
  -- No FK: campaign history must survive deletion of the WhatsApp session.
  wa_session_slug VARCHAR(64) NULL,
  sender_phone VARCHAR(32) NULL,

  message_type VARCHAR(16) NOT NULL DEFAULT 'text'
    CHECK (message_type IN ('text', 'image', 'text_image')),
  message_body TEXT NOT NULL DEFAULT '',
  image_path TEXT NULL,

  batch_size INTEGER NOT NULL DEFAULT 20 CHECK (batch_size BETWEEN 1 AND 500),
  message_delay_seconds INTEGER NOT NULL DEFAULT 15 CHECK (message_delay_seconds BETWEEN 1 AND 3600),
  batch_delay_seconds INTEGER NOT NULL DEFAULT 300 CHECK (batch_delay_seconds BETWEEN 0 AND 86400),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 5),

  status VARCHAR(16) NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'running', 'paused', 'completed', 'cancelled')),
  pause_reason TEXT NULL,
  auto_paused BOOLEAN NOT NULL DEFAULT FALSE,

  source_file_name TEXT NULL,
  import_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_recipients INTEGER NOT NULL DEFAULT 0,

  -- Queue progress
  next_run_at TIMESTAMPTZ NULL,
  batch_progress INTEGER NOT NULL DEFAULT 0,
  current_batch INTEGER NOT NULL DEFAULT 1,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_processed_position INTEGER NOT NULL DEFAULT 0,
  last_processed_phone VARCHAR(32) NULL,
  last_attempt_at TIMESTAMPTZ NULL,

  consent_confirmed_at TIMESTAMPTZ NULL,
  created_by INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  started_by INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NULL,
  paused_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  cancelled_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wa_campaigns_due
  ON wa_campaigns (next_run_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_wa_campaigns_created ON wa_campaigns (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wa_campaigns_status ON wa_campaigns (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wa_campaigns_session ON wa_campaigns (wa_session_slug);

CREATE TABLE IF NOT EXISTS wa_campaign_recipients (
  id BIGSERIAL PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES wa_campaigns(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  batch_number INTEGER NULL,
  phone VARCHAR(32) NOT NULL,
  raw_phone VARCHAR(64) NULL,
  source_row INTEGER NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'cancelled', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NULL,
  claim_token UUID NULL,
  claimed_at TIMESTAMPTZ NULL,
  provider_message_id TEXT NULL,
  error_code VARCHAR(64) NULL,
  error_message TEXT NULL,
  sent_at TIMESTAMPTZ NULL,
  delivered_at TIMESTAMPTZ NULL,
  read_at TIMESTAMPTZ NULL,
  replied_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (campaign_id, phone),
  UNIQUE (campaign_id, position)
);

CREATE INDEX IF NOT EXISTS idx_wa_campaign_recipients_pending
  ON wa_campaign_recipients (campaign_id, position) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_wa_campaign_recipients_sending
  ON wa_campaign_recipients (claimed_at) WHERE status = 'sending';
CREATE INDEX IF NOT EXISTS idx_wa_campaign_recipients_status
  ON wa_campaign_recipients (campaign_id, status, position);
CREATE INDEX IF NOT EXISTS idx_wa_campaign_recipients_phone
  ON wa_campaign_recipients (phone) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wa_campaign_recipients_provider
  ON wa_campaign_recipients (provider_message_id) WHERE provider_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS wa_campaign_opt_outs (
  phone VARCHAR(32) PRIMARY KEY,
  reason TEXT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'reply' CHECK (source IN ('reply', 'manual')),
  campaign_id INTEGER NULL REFERENCES wa_campaigns(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS wa_campaign_events (
  id BIGSERIAL PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES wa_campaigns(id) ON DELETE CASCADE,
  event_type VARCHAR(32) NOT NULL,
  message TEXT NULL,
  actor_id INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wa_campaign_events_campaign
  ON wa_campaign_events (campaign_id, id DESC);

-- Down Migration
DROP TABLE IF EXISTS wa_campaign_events;
DROP TABLE IF EXISTS wa_campaign_opt_outs;
DROP TABLE IF EXISTS wa_campaign_recipients;
DROP TABLE IF EXISTS wa_campaigns;
