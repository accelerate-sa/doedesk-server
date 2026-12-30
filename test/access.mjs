// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import assert from "node:assert/strict";
import { startServerService } from "./local-service.mjs";
import { Database } from "bun:sqlite";
const service = await startServerService();
const db = new Database(service.databaseFile);
try {
  const call = (path, opts = {}) => fetch(service.base + path, { redirect: "manual", ...opts });
  const post = async (path, data) =>
    (await call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) })).json();
  const start = (email) => post("/v1/auth/email/start", { email, client: "desktop" });
  const admin = { authorization: "Bearer " + service.adminKey };
  const change = (scope, target, decision, headers = admin) =>
    call("/admin/access", {
      method: "POST",
      headers,
      body: new URLSearchParams({ scope, target, decision, reason: "test policy", hours: "24" }),
    });
  assert.equal((await call("/admin/access")).status, 401);
  assert.equal((await change("domain", "example.com", "block", { ...admin, origin: "https://other.example" })).status, 403);
  assert.equal((await change("domain", "example.com", "block", {})).status, 401);
  const blocked = await start("one@sub.mailinator.com");
  assert.ok(blocked.requestId && blocked.pollSecret && !blocked.testLink);
  assert.equal((await post("/v1/auth/email/poll", blocked)).status, "pending");
  assert.equal((await change("domain", "mailinator.com", "allow")).status, 303);
  const email = "owner@mailinator.com";
  const first = await start(email);
  assert.ok(first.testLink);
  const confirm = async (attempt) => {
    await call("/auth/confirm", { method: "POST", body: new URL(attempt.testLink).searchParams, headers: { "x-test-host": "site" } });
    return post("/v1/auth/email/poll", attempt);
  };
  const { token } = await confirm(first);
  assert.ok(token);
  const get = (path) => call(path, { headers: { authorization: "Bearer " + token } });
  assert.equal((await change("domain", "mailinator.com", "block")).status, 303);
  assert.equal((await start("new@mailinator.com")).testLink, undefined);
  db.exec("DELETE FROM rate_limits");
  assert.ok((await start(email)).testLink);
  for (const expected of [200, 200, 200, 429]) assert.equal((await get("/v1/me/export")).status, expected);
  const id = service.query("SELECT id FROM users WHERE email=?", email)[0].id;
  assert.equal((await change("account", id, "block")).status, 303);
  assert.equal((await get("/v1/me")).status, 401);
  assert.equal(service.query("SELECT * FROM sessions").length, 0);
  assert.equal(
    service.query(
      "SELECT count(*) AS n FROM login_requests WHERE identifier=? AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND status='pending'",
      email,
    )[0].n,
    0,
  );
  db.exec("DELETE FROM rate_limits");
  assert.equal((await start(email)).testLink, undefined);
  assert.equal((await change("account", id, "clear")).status, 303);
  db.exec("DELETE FROM rate_limits");
  assert.ok((await start(email)).testLink);
  assert.equal((await get("/v1/me")).status, 401);
  const before = await start("pending@company.example");
  assert.equal((await change("email", "pending@company.example", "block")).status, 303);
  assert.ok(!(await confirm(before)).token);
  assert.ok((await (await call("/admin/access", { headers: admin })).text()).includes("test policy"));
  assert.equal(service.query("SELECT * FROM access_decisions").length, 5);
  db.exec("DELETE FROM rate_limits");
  for (let i = 0; i < 13; i++) {
    db.exec("DELETE FROM rate_limits WHERE key LIKE 'mail:ip:%'");
    assert.equal(!!(await start("person" + i + "@new.example")).testLink, i < 12);
  }
  assert.equal((await change("account", "removed-account", "clear", {...admin, origin: new URL(service.base).origin})).status, 303);
  db.exec("DELETE FROM rate_limits");
  for (let i=0;i<122;i++) {
    db.exec("DELETE FROM rate_limits WHERE key LIKE 'mail:ip:%'");
    assert.equal(!!(await start("alias+"+i+(i%2?"@gmail.com":"@sub"+i+".example.com"))).testLink,i<120);
  }
  assert.ok((await start(email)).testLink);
  console.log("Access controls passed");
} finally {
  db.close();
  await service.stop();
}
