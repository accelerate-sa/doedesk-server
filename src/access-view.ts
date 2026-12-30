// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import { decide } from "./access.ts";
import { shell } from "./dashboard.ts";
import { timingSafeEqual, ApiError, type Env, escapeHtml as esc, html } from "./http.ts";

interface Decision {
  scope: string;
  target: string;
  decision: string;
  reason: string;
  actor: string;
  at: string;
  expires: string | null;
}

export const accessView = async (request: Request, env: Env) => {
  if (request.method === "POST") {
    const origin = request.headers.get("origin");
    const url = new URL(request.url);
    const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const expected = proto === "https" || proto === "http" ? proto + "://" + url.host : url.origin;
    const auth = request.headers.get("authorization") ?? "";
    const bearer = auth.startsWith("Bearer ") && timingSafeEqual(auth.slice(7).trim(),env.ADMIN_KEY);
    if (origin === null ? !bearer : origin !== expected) throw new ApiError(403, "forbidden", "Use the dashboard.");
    const data = await request.formData();
    const field = (key: string) => String(data.get(key) ?? "").trim();
    if (!/^\d+$/.test(field("hours"))) throw new ApiError(400, "invalid_input", "Choose a duration.");
    await decide(
      env,
      field("scope"),
      field("target").toLowerCase(),
      field("decision"),
      Number(field("hours")),
      field("reason"),
      "owner",
    );
    return new Response(null, { status: 303, headers: { location: "/admin/access" } });
  }
  if (request.method !== "GET") throw new ApiError(405, "method_not_allowed", "Use GET or POST.");
  const active = await env.DB.prepare("SELECT * FROM active_restrictions ORDER BY id DESC").all<Decision>();
  const history = await env.DB.prepare("SELECT * FROM access_decisions ORDER BY id DESC LIMIT 100").all<Decision>();
  const size = await env.DB.prepare("SELECT count(*) AS n FROM disposable_domains").first<number>("n");
  const table = (items: Decision[], undo: boolean) =>
    items.length
      ? `<div style="overflow:auto"><table><thead><tr><th>Target</th><th>Decision</th><th>Until (UTC)</th><th>Reason</th><th>By · UTC</th>${undo ? "<th>Action</th>" : ""}</tr></thead><tbody>${items.map((r) => `<tr><td>${esc(r.scope)} · ${esc(r.target)}</td><td>${esc(r.decision)}</td><td>${esc(r.expires ?? (r.decision === "clear" ? "—" : "Permanent"))}</td><td>${esc(r.reason)}</td><td>${esc(r.actor)} · ${esc(r.at)}</td>${undo ? `<td><form method="post"><input type="hidden" name="scope" value="${esc(r.scope)}"><input type="hidden" name="target" value="${esc(r.target)}"><input type="hidden" name="decision" value="clear"><input type="hidden" name="hours" value="0"><input name="reason" aria-label="Reason for removal" placeholder="Reason" maxlength="240" required><button>${r.decision === "block" ? "Unban" : "Remove exception"}</button></form></td>` : ""}</tr>`).join("")}</tbody></table></div>`
      : "<p>No decisions yet.</p>";
  return html(
    shell(
      "access",
      "",
      `<main>
    <section class="card"><h1>Account access</h1>
    <p>Block an account ID or email to end its sessions and prevent sign-in. Domain rules apply to new accounts only, including subdomains. Allow overrides the local disposable list (${size} domains), not individual bans.</p>
    <form method="post" style="display:flex;flex-wrap:wrap;gap:12px;align-items:end">
    <label>Scope<br><select name="scope"><option value="email">Email</option><option value="account">Account ID</option><option value="domain">Domain</option></select></label>
    <label>Target<br><input name="target" maxlength="254" required></label>
    <label>Decision<br><select name="decision"><option value="block">Block</option><option value="allow">Allow domain</option></select></label>
    <label>Duration<br><select name="hours"><option value="24">24 hours</option><option value="1">1 hour</option><option value="168">7 days</option><option value="0">Permanent</option></select></label>
    <label>Reason<br><input name="reason" maxlength="240" required></label><button>Apply decision</button></form></section>
    <h2>Active decisions</h2><section class="sheet">${table(active.results, true)}</section>
    <h2>Last 100 decisions</h2><section class="sheet">${table(history.results, false)}</section></main>`,
    ),
  );
};
