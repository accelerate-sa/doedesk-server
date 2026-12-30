-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Keep the decision history when a restriction expires or is lifted.
CREATE TABLE access_decisions (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL CHECK(scope IN ('account','email','domain')),
  target TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('block','allow','clear')),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL,
  expires TEXT
);
CREATE INDEX access_history ON access_decisions(scope,target,id);
CREATE VIEW active_restrictions AS
 SELECT * FROM access_decisions a
 WHERE id=(SELECT max(id) FROM access_decisions b WHERE b.scope=a.scope AND b.target=a.target)
 AND decision!='clear' AND (expires IS NULL OR expires>strftime('%Y-%m-%dT%H:%M:%fZ','now'));
CREATE VIEW blocked_accounts AS
 SELECT u.id FROM users u JOIN active_restrictions a ON
 (a.scope='account' AND a.target=u.id) OR (a.scope='email' AND a.target=u.email)
 WHERE a.decision='block';
CREATE TABLE disposable_domains (domain TEXT PRIMARY KEY);
INSERT INTO disposable_domains VALUES ('guerrillamailblock.com'),('mailinator.com'),('yopmail.com');
