-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 Accelerate Technology Establishment
-- Account keys for the Azure Document Intelligence-compatible reading endpoint, and which account
-- each submitted operation belongs to. Only SHA-256 hashes of keys are stored. Operation rows hold
-- counts and ownership, never the document or the reading.

CREATE TABLE ocr_api_keys (
  key_hash TEXT PRIMARY KEY,
  key_prefix TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX ocr_api_keys_user ON ocr_api_keys(user_id);

CREATE TABLE ocr_operations (
  result_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  pdf INTEGER NOT NULL,
  metered_at TEXT
);
CREATE INDEX ocr_operations_created ON ocr_operations(created_at);
