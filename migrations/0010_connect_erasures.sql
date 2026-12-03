-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 Accelerate Technology Establishment
-- Accounts deleted here whose records at DoeDesk Connect's relay are still to be erased
-- (src/connect.ts). A row is written in the step that deletes the account and removed when the
-- relay confirms, so it holds an account's identifier only between those two moments.
-- Safe to apply before deploying the new code: additive table only.

CREATE TABLE connect_erasures (
  account_id TEXT PRIMARY KEY,
  requested_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT
);
