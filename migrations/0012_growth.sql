-- No visitor, installation, session, account, URL or event timestamp.
CREATE TABLE site_counts (
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  label TEXT NOT NULL,
  hits INTEGER NOT NULL,
  PRIMARY KEY(day,metric,label)
) WITHOUT ROWID;

ALTER TABLE users ADD COLUMN discovery TEXT;

-- One daily total per broad milestone; no installation identifiers or drill-downs.
CREATE TABLE product_totals (
  day TEXT NOT NULL,
  milestone TEXT NOT NULL,
  installations INTEGER NOT NULL CHECK (installations >= 5),
  PRIMARY KEY(day,milestone)
) WITHOUT ROWID;
