// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import { ApiError, type Env, nowIso, rateLimit, sha256Hex } from "./http.ts";

const shared = new Set(
  "gmail.com googlemail.com outlook.com live.com hotmail.com yahoo.com icloud.com me.com proton.me protonmail.com pm.me fastmail.com privaterelay.appleid.com mozmail.com duck.com simplelogin.com simplelogin.io".split(
    " ",
  ),
);

export const validDomain = (domain: string): boolean =>
  domain.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(domain);

export const emailDenied = async (env: Env, email: string, count = false): Promise<boolean> => {
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const account = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first<{ id: string }>();
  if (account) return !!(await env.DB.prepare("SELECT 1 FROM blocked_accounts WHERE id=?").bind(account.id).first());
  if (
    await env.DB.prepare("SELECT 1 FROM active_restrictions WHERE scope='email' AND target=? AND decision='block'").bind(email).first()
  )
    return true;
  if (!validDomain(domain)) return true;
  const parts = domain.split(".");
  if (parts.length > 100) return true;
  const names = parts.slice(0, -1).map((_, i) => parts.slice(i).join("."));
  const marks = names.map(() => "?").join(",");
  const rule = await env.DB.prepare(
    "SELECT decision FROM active_restrictions WHERE scope='domain' AND target IN (" + marks + ") ORDER BY length(target) DESC LIMIT 1",
  )
    .bind(...names)
    .first<{ decision: string }>();
  if (rule?.decision === "block") return true;
  const exempt = shared.has(domain) || rule?.decision === "allow";
  if (
    !exempt && await env.DB.prepare("SELECT 1 FROM disposable_domains WHERE domain IN (" + marks + ") LIMIT 1")
      .bind(...names)
      .first()
  )
    return true;
  if (count) {
    try {
      if (!exempt) await rateLimit(env, "registration:" + (await sha256Hex(domain)), 600, 12, "Please try again later.");
      await rateLimit(env, "registration:all", 600, 120, "Please try again later.");
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) return true;
      throw error;
    }
  }
  return false;
};

export const decide = async (
  env: Env,
  scope: string,
  target: string,
  decision: string,
  hours: number,
  reason: string,
  actor: string,
) => {
  if (
    !["account", "email", "domain"].includes(scope) ||
    !["block", "clear", "allow"].includes(decision) ||
    (decision === "allow" && scope !== "domain") ||
    !Number.isInteger(hours) ||
    hours < 0 ||
    hours > 8760 ||
    !reason.trim() ||
    reason.length > 240 ||
    !target ||
    target.length > 254 ||
    (scope === "domain" && !validDomain(target)) ||
    (scope === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target))
  ) {
    throw new ApiError(400, "invalid_input", "Check the restriction, target, duration and reason.");
  }
  const user = await env.DB.prepare("SELECT id,is_admin FROM users WHERE " + (scope === "account" ? "id" : "email") + "=?")
    .bind(target)
    .first<{ id: string; is_admin: number }>();
  if ((scope === "account" && decision === "block" && !user) || (user?.is_admin && decision === "block"))
    throw new ApiError(400, "invalid_input", "Choose an existing non-admin account.");
  const at = nowIso();
  const expires = hours && decision !== "clear" ? new Date(Date.now() + hours * 3600000).toISOString() : null;
  const changes = [
    env.DB.prepare("INSERT INTO access_decisions(scope,target,decision,actor,reason,at,expires) VALUES(?,?,?,?,?,?,?)").bind(
      scope,
      target,
      decision,
      actor,
      reason.trim(),
      at,
      expires,
    ),
  ];
  if (decision === "block" && scope !== "domain") {
    const ids = scope === "account" ? "SELECT id FROM users WHERE id=?" : "SELECT id FROM users WHERE email=?";
    changes.push(env.DB.prepare("DELETE FROM sessions WHERE user_id IN (" + ids + ")").bind(target));
    changes.push(
      env.DB.prepare(
        "UPDATE login_requests SET expires_at=? WHERE status IN ('approved','pending') AND expires_at>? AND (identifier IN (SELECT email FROM users WHERE id IN (" +
          ids +
          ")) OR identifier IN (SELECT phone FROM users WHERE id IN (" +
          ids +
          ")) OR identifier=?)",
      ).bind(at, at, target, target, scope === "email" ? target : ""),
    );
  }
  await env.DB.batch(changes);
};
