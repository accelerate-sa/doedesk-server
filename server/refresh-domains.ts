// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import { loadRuntime } from "./runtime/index.ts";
import { validDomain } from "../src/access.ts";

export const parseDomains = (text: string) => {
  const list = new Set(text.toLowerCase().split(/\s+/).filter(validDomain));
  if (
    list.size < 8000 ||
    list.size > 50000 ||
    !list.has("guerrillamailblock.com") ||
    ["gmail.com", "icloud.com", "outlook.com", "proton.me", "fastmail.com", "doedesk.com", "accelerate.sa", "co.uk", "com.sa"].some(
      (d) => list.has(d),
    )
  ) {
    throw new Error("Unexpected disposable domain feed; keeping previous list");
  }
  return list;
};

if (import.meta.main) {
  const path = process.env.DOEDESK_DATABASE;
  if (!path) throw new Error("DOEDESK_DATABASE required");
  const response = await fetch(
    "https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf",
    {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    },
  );
  if (!response.ok) throw new Error("Disposable domain feed unavailable");
  const domains = parseDomains(await response.text());
  const db = (await loadRuntime()).openDatabase(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const previous = Number(db.query("SELECT count(*) AS n FROM disposable_domains", [])[0]?.n);
    if (previous > 100 && Math.abs(domains.size - previous) > previous * 0.25) throw new Error("Unexpected change in feed size");
    db.exec("DELETE FROM disposable_domains");
    db.query("INSERT INTO disposable_domains(domain) SELECT value FROM json_each(?)", [JSON.stringify([...domains])]);
    db.exec("COMMIT");
    console.log("Loaded disposable domains:", domains.size);
  } finally {
    db.close();
  }
}
