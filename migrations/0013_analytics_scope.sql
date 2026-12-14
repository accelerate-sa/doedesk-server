-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 Accelerate Technology Establishment
-- Test accounts still count for billing, quotas, rights and actual host costs.
ALTER TABLE users ADD COLUMN analytics_excluded INTEGER NOT NULL DEFAULT 0 CHECK (analytics_excluded IN (0, 1));
CREATE VIEW analytics_users AS
  SELECT id, created_at, country, signup_method, field, workplace, discovery FROM users WHERE analytics_excluded = 0;
CREATE VIEW analytics_usage_daily AS
  SELECT user_id, day, detect_characters, ocr_pages, worker_requests FROM usage_daily
  WHERE user_id IN (SELECT id FROM analytics_users);

-- Anonymous app history can't be filtered by account. An operator may set a clean
-- start for reporting without erasing earlier data or changing its expiry.
CREATE TABLE analytics_start (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  starts_at TEXT NOT NULL
);
CREATE VIEW analytics_events AS
  SELECT day, install_id, event, properties FROM events
  WHERE length(install_id) = 36 AND at >= COALESCE((SELECT starts_at FROM analytics_start), '');
