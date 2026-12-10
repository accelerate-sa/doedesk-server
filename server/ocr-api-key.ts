// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
/**
 * Manage account keys for the Azure Document Intelligence-compatible endpoint.
 *
 *   bun server/ocr-api-key.ts create person@example.com "Production SDK"
 *   bun server/ocr-api-key.ts list person@example.com
 *   bun server/ocr-api-key.ts revoke ddocr_1234abcd
 *
 * `create` prints the raw key once, on stdout. Redirect it straight to a protected file or secret
 * manager. The database receives only its SHA-256 hash and non-secret prefix.
 */
import { resolve } from "node:path";
import { nowIso, randomToken, sha256Hex } from "../src/http.ts";
import { loadRuntime } from "./runtime/index.ts";

const main = async (): Promise<void> => {
  const [command, identifier, name = "SDK"] = process.argv.slice(2);
  const path = (process.env.DOEDESK_DATABASE ?? "").trim();
  if (path === "" || command === undefined || identifier === undefined) {
    console.error("Set DOEDESK_DATABASE. Use: create <account email> [name], list <account email>, or revoke <key prefix>.");
    process.exitCode = 2;
    return;
  }
  const database = (await loadRuntime()).openDatabase(resolve(path));
  try {
    if (command === "create") {
      const user = database.query("SELECT id FROM users WHERE email = ?", [identifier])[0];
      if (user === undefined) throw new Error("No account has that email address.");
      const key = `ddocr_${randomToken(24)}`;
      database.query("INSERT INTO ocr_api_keys (key_hash, key_prefix, user_id, name, created_at) VALUES (?, ?, ?, ?, ?)", [
        await sha256Hex(key),
        key.slice(0, 14),
        user.id as string,
        name.slice(0, 80),
        nowIso(),
      ]);
      console.log(key);
      return;
    }
    if (command === "list") {
      const rows = database.query(
        "SELECT key_prefix, name, created_at, last_used_at, revoked_at FROM ocr_api_keys WHERE user_id = (SELECT id FROM users WHERE email = ?) ORDER BY created_at",
        [identifier],
      );
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    if (command === "revoke") {
      if (!/^ddocr_[0-9a-f]{8}$/.test(identifier)) throw new Error("Give the non-secret key prefix shown by list.");
      const changed = database.query("UPDATE ocr_api_keys SET revoked_at = ? WHERE key_prefix = ? AND revoked_at IS NULL RETURNING key_prefix", [nowIso(), identifier]);
      if (changed.length === 0) throw new Error("No active key has that prefix.");
      console.log(`revoked: ${identifier}`);
      return;
    }
    throw new Error(`Unknown command: ${command}`);
  } finally {
    database.close();
  }
};

await main();
