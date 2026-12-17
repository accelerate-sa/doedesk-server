// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import { DISCOVERY } from "./accounts.ts";
import { breakdown, dailyChart, dayOf, number, rows, shell, type Count } from "./dashboard.ts";
import { estimatedCostUsd, priceSetting, unitCosts } from "./cost.ts";
import { escapeHtml, type Env } from "./http.ts";

const successful = "(detect_characters > 0 OR ocr_pages > 0 OR worker_requests > 0)";
const tile = (title: string, figure: string, note: string) =>
  `<section class="card tile"><h2>${title}</h2><div class="figure">${figure}</div><div class="delta">${note}</div></section>`;
const percent = (n: number, base: number) => (base < 5 ? "—" : Math.round((n * 100) / base) + "%");
const money = (value: number) => "$" + value.toFixed(2);
const visible = (values: readonly Count[]) => values.filter((row) => row.count >= 5);
type Cohort = {
  month: string;
  joined: number;
  a: number;
  aBase: number;
  d7: number;
  d7Base: number;
  d30: number;
  d30Base: number;
};

function capacityPanel(env: Env) {
  if (!env.capacity) return "";
  const detection = env.capacity.detection.snapshot();
  const ocr = env.capacity.ocr.snapshot();
  const duration = (ms: number | null) => ms === null ? "—" : ms + " ms";
  const row = (label: string, m: typeof ocr) =>
    `<tr><th>${label}${m.stalled ? " · stalled" : m.pressured ? " · under pressure" : ""}</th>
    <td>${m.active} / ${m.limit}</td><td>${m.active ? m.oldestSeconds + " s" : "—"}</td>
    <td>${m.reserved}</td><td>${m.waiting}</td><td>${m.waiting ? m.waitSeconds + " s" : "—"}</td>
    <td>${m.completed}</td><td>${duration(m.p95Ms)}</td><td>${duration(m.smallP95Ms)} (${m.smallCompleted})</td>
    <td>${m.busy}</td><td>${m.timeouts}</td><td>${m.failed}</td><td>${m.expired}</td></tr>`;
  return `<section class="card full"><h2>Processing capacity · last 15 minutes</h2>
    Scans awaiting a result: ${ocr.awaitingResult}.
    Detection: ${number(detection.characters ?? 0)} / ${number(detection.characterBudget ?? 0)} characters in flight.
    <div class="scroll"><table><thead><tr><th>Service</th><th>In use / limit</th><th>Oldest</th><th>Of which reserved</th><th>Waiting</th><th>Longest wait</th>
    <th>Completed</th><th>p95</th><th>Small p95 (n)</th><th>Busy</th><th>Timeout</th><th>Failed</th><th>Expired</th></tr></thead>
    <tbody>${row("Detection", detection)}${row("OCR", ocr)}</tbody></table></div>
    Latest 512 outcomes per service since restart. Times cover successful jobs through the first observed result, including polling delay.
    Small means up to 500 characters or one page. Per account: ${detection.perAccount} detection and ${ocr.perAccount} OCR jobs.
    ${env.signupLimit === undefined ? "No account cap." : "New accounts pause at " + number(env.signupLimit) + " accounts."}</section>`;
}

export async function growthPage(env: Env) {
  const db = env.DB;
  const today = dayOf(0),
    since = dayOf(29);
  const days = Array.from({ length: 30 }, (_, i) => dayOf(29 - i));
  const [
    baseline,
    installs,
    signals,
    history,
    active,
    daily,
    signups,
    cohorts,
    site,
    discovery,
    countries,
    cost,
  ] = await Promise.all([
    db.prepare("SELECT starts_at FROM analytics_start").first<{ starts_at: string }>(),
    db
      .prepare(`WITH installs AS (
      SELECT install_id,
        max(event='provider.session' AND json_extract(properties,'$.outcome')='connected') AS connected,
        count(DISTINCT CASE WHEN event='client.turn.requested' THEN day END) AS days,
        min(CASE WHEN event='provider.request.completed' AND json_extract(properties,'$.terminalStatus')='completed'
          AND json_extract(properties,'$.requestKind')='user' AND json_extract(properties,'$.privacyMode') IN ('masked','redacted')
          THEN day END) AS first_protected
      FROM analytics_events WHERE day BETWEEN ? AND ? AND event<>'provider.turn.completed'
      GROUP BY install_id
    ) SELECT count(*) AS reporting, sum(connected) AS connected, sum(days>0) AS requested,
        sum(days>1) AS repeatCount, count(first_protected) AS protected FROM installs`)
      .bind(since, today)
      .first<{
        reporting: number;
        connected: number;
        requested: number;
        repeatCount: number;
        protected: number;
      }>(),
    rows<Count & { metric: string }>(
      db
        .prepare(`WITH activity AS (
      SELECT install_id, event, properties FROM analytics_events WHERE day BETWEEN ? AND ?
    ), signals AS (
      SELECT install_id, 'Privacy modes' AS metric, json_extract(properties,'$.privacyMode') AS label
        FROM activity WHERE event='provider.request.completed' AND json_extract(properties,'$.requestKind')='user'
      UNION ALL SELECT install_id,'Provider sessions',json_extract(properties,'$.provider')||' · '||json_extract(properties,'$.outcome')
        FROM activity WHERE event='provider.session'
      UNION ALL SELECT install_id,'Document processing',json_extract(properties,'$.operation')||' · '||json_extract(properties,'$.outcome')
        FROM activity WHERE event='document.processed'
      UNION ALL SELECT install_id,'Request duration',json_extract(properties,'$.latency')
        FROM activity WHERE event='provider.request.completed'
      UNION ALL SELECT install_id,'Features',json_extract(properties,'$.feature') FROM activity WHERE event='feature.used'
      UNION ALL SELECT install_id,'Request outcomes',json_extract(properties,'$.terminalStatus') FROM activity WHERE event='provider.request.completed'
    ) SELECT metric,label,count(DISTINCT install_id) AS count FROM signals WHERE label IS NOT NULL
      GROUP BY metric,label HAVING count(DISTINCT install_id)>=5 ORDER BY count DESC`)
        .bind(since, today),
    ),
    rows<{ month: string; milestone: string; days: number; average: number }>(
      db.prepare(`SELECT substr(day,1,7) AS month,
      milestone, count(*) AS days, round(avg(installations),1) AS average FROM product_totals
      GROUP BY month,milestone ORDER BY month DESC,milestone`),
    ),

    db
      .prepare(`SELECT COUNT(*) AS mau, coalesce(sum(last >= ?),0) AS wau, coalesce(sum(last = ?),0) AS dau
      FROM (SELECT user_id, max(day) AS last FROM analytics_usage_daily WHERE day >= ? AND ${successful} GROUP BY user_id)`)
      .bind(dayOf(6), today, since)
      .first<{ dau: number; wau: number; mau: number }>(),
    rows<{ day: string; n: number }>(
      db
        .prepare(`SELECT day,count(DISTINCT user_id) AS n FROM analytics_usage_daily
      WHERE day>=? AND ${successful} GROUP BY day`)
        .bind(since),
    ),
    rows<{ day: string; n: number }>(
      db
        .prepare(
          "SELECT substr(created_at,1,10) AS day,count(*) AS n FROM analytics_users WHERE created_at>=? GROUP BY day",
        )
        .bind(since),
    ),
    // A cohort only includes people old enough for the full measurement window.
    rows<Cohort>(
      db
        .prepare(`WITH people AS (
      SELECT id, date(created_at) AS joined FROM analytics_users WHERE created_at >= ?
    ), activity AS (
      SELECT p.id,p.joined, max(CASE WHEN u.day < date(p.joined,'+7 days') THEN 1 ELSE 0 END) AS activated,
        max(CASE WHEN u.day = date(p.joined,'+7 days') THEN 1 ELSE 0 END) AS d7,
        max(CASE WHEN u.day = date(p.joined,'+30 days') THEN 1 ELSE 0 END) AS d30
      FROM people p LEFT JOIN usage_daily u ON p.id=u.user_id AND u.day BETWEEN p.joined AND date(p.joined,'+30 days')
        AND ${successful}
      GROUP BY p.id,p.joined
    ) SELECT substr(joined,1,7) AS month, count(*) AS joined,
      sum(activated*(joined<=?2)) AS a, sum(joined<=?2) AS aBase,
      sum(d7*(joined<=?3)) AS d7, sum(joined<=?3) AS d7Base,
      sum(d30*(joined<=?4)) AS d30, sum(joined<=?4) AS d30Base
      FROM activity GROUP BY month ORDER BY month DESC`)
        .bind(dayOf(180).slice(0, 7) + "-01", dayOf(7), dayOf(8), dayOf(31)),
    ),
    rows<{ day: string; metric: string; label: string; hits: number }>(
      db.prepare("SELECT day,metric,label,hits FROM site_counts WHERE day>=?").bind(since),
    ),
    rows<Count>(
      db
        .prepare(
          "SELECT discovery AS label, count(*) AS count FROM analytics_users WHERE discovery IS NOT NULL AND created_at>=? GROUP BY discovery ORDER BY count DESC",
        )
        .bind(since),
    ),
    rows<Count>(
      db
        .prepare(
          "SELECT country AS label, count(*) AS count FROM analytics_users WHERE country IS NOT NULL AND created_at>=? GROUP BY country ORDER BY count DESC",
        )
        .bind(since),
    ),
    db
      .prepare(`SELECT coalesce(sum(detect_records),0) AS units, coalesce(sum(ocr_pages),0) AS pages,
      coalesce(sum(worker_input_tokens),0) AS inputTokens, coalesce(sum(worker_output_tokens),0) AS outputTokens
      FROM usage_daily WHERE day>=?`)
      .bind(today.slice(0, 7) + "-01")
      .first<{ units: number; pages: number; inputTokens: number; outputTokens: number }>(),
  ]);
  const totals = (metric: string, byDay = false) => {
    const result = new Map<string, number>();
    for (const row of site)
      if (row.metric === metric) {
        const key = byDay ? row.day : row.label;
        result.set(key, (result.get(key) ?? 0) + row.hits);
      }
    return result;
  };
  const split = (metric: string) =>
    visible(
      Array.from(totals(metric), ([label, count]) => ({ label, count })).sort(
        (a, b) => b.count - a.count,
      ),
    );
  const costs = unitCosts(env),
    fixed = priceSetting(env.MONTHLY_HOST_USD);
  const ops = env.serviceMetrics?.() ?? [];
  const rate = (n: number, base: number) =>
    base < 5 ? "—" : `${percent(n, base)} <small>(${n}/${base})</small>`;
  return shell(
    "growth",
    "",
    '<main class="grid">' +
      `
    <section class="card full"><h2>Growth · last 30 days · UTC</h2>
    Account metrics exclude tests. Infrastructure costs include them. Active = an account with text checked, a page read or a completed worker request. Not sign-ins, people online or installations.
    Site numbers are requests, not unique visits or completed installs. No visitor is matched to an account.
    Groups under five are hidden. Shares use visible groups only.</section>
    <div class="kpis">
      ${tile("Daily active", number(active?.dau ?? 0), "Today so far")}
      ${tile("Weekly active", number(active?.wau ?? 0), "Last 7 days")}
      ${tile("Monthly active", number(active?.mau ?? 0), "Last 30 days")}
      ${tile("Infrastructure", fixed !== undefined && costs && cost ? money(fixed + estimatedCostUsd(cost, costs)) : "Not configured", "Full month host + metered usage so far · USD")}
    </div>
    ${env.SITE_COUNTS_KEY ? dailyChart("Page views", days, totals("source", true)) + dailyChart("Download clicks", days, totals("download", true)) : '<section class="card full">Site counting is off.</section>'}
    ${dailyChart("New accounts", days, new Map(signups.map((r) => [r.day, r.n])))}
    ${dailyChart("Daily active accounts", days, new Map(daily.map((r) => [r.day, r.n])), active?.mau ?? 0)}
    <section class="card full"><h2>Product use · last 30 days</h2>
    Reporting installations, not accounts. Only current-format IDs, never matched to signups. ${baseline ? `App history starts ${escapeHtml(baseline.starts_at.slice(0, 16).replace("T"," "))} UTC.` : ""} Turning reporting off resets the ID.
    A protected conversation means at least one completed user request in a masked or redacted chat in this window, not necessarily the first ever.
    A return requires sending messages on two different days. Groups overlap; fewer than five installations are hidden.
    <div class="scroll"><table><tbody>${[
      ["Reporting", installs?.reporting],
      ["Connected a provider", installs?.connected],
      ["Sent a message", installs?.requested],
      ["Completed a protected conversation", installs?.protected],
      ["Returned", installs?.repeatCount],
    ]
      .map(
        ([label, n]) =>
          `<tr><th>${label}</th><td>${typeof n === "number" && n >= 5 ? number(n) : "—"}</td></tr>`,
      )
      .join("")}</tbody></table></div></section>
    ${[
      "Privacy modes",
      "Provider sessions",
      "Document processing",
      "Request outcomes",
      "Request duration",
      "Features",
    ]
      .map((metric) =>
        breakdown(
          metric + " · installations",
          signals.filter((r) => r.metric === metric),
        ),
      )
      .join("")}
    ${
      history.length
        ? `<section class="card full"><h2>Archived milestones · average installations per reported day</h2>
    Only days with five or more installations per milestone, after raw events expire. Missing days are not zero.
    <div class="scroll"><table><thead><tr><th>Month</th><th>Milestone</th><th>Days</th><th>Daily average</th></tr></thead><tbody>
    ${history.map((r) => `<tr><th>${escapeHtml(r.month)}</th><td>${escapeHtml(r.milestone)}</td><td>${r.days}</td><td>${r.average}</td></tr>`).join("")}</tbody></table></div></section>`
        : ""
    }
    ${breakdown("How people found us · optional answers", visible(discovery), DISCOVERY)}
    ${breakdown("Signup countries", visible(countries))}
    ${breakdown("Page sources", split("source"), { direct: "Direct / unknown", internal: "Internal", ...DISCOVERY })}
    ${breakdown("Tagged page views", split("campaign"))}
    ${breakdown("Download clicks by build", split("download"))}
    ${breakdown("Page views by country", split("country"), { XX: "Unknown" })}
    <section class="card full"><h2>Activation and retention · signup month</h2>
    First use = successful Cloud processing on days 0–6. Return = active on that exact UTC day after signup.
    Only complete windows with at least five eligible accounts. Deleted accounts are excluded.
    <div class="scroll"><table><thead><tr><th>Month</th><th>Joined</th><th>First use</th><th>Day 7</th><th>Day 30</th></tr></thead>
    <tbody>${cohorts
      .filter((c) => c.joined >= 5)
      .map(
        (c) =>
          `<tr><th>${escapeHtml(c.month)}</th><td>${c.joined}</td><td>${rate(c.a, c.aBase)}</td><td>${rate(c.d7, c.d7Base)}</td><td>${rate(c.d30, c.d30Base)}</td></tr>`,
      )
      .join("")}</tbody></table></div>
    Free to paid: unavailable until billing records exist. Organization membership is not a payment.</section>
    ${capacityPanel(env)}
    ${
      ops.length
        ? `<section class="card full"><h2>HTTP requests · at page load</h2>API handlers, not container CPU. Last 256 responses per route since restart. Async submission time excludes processing after acceptance.
      <div class="scroll"><table><thead><tr><th>Route</th><th>In flight</th><th>Responses</th><th>429 / 503</th><th>p95</th></tr></thead><tbody>
      ${ops.map((m) => `<tr><th>${escapeHtml(m.name)}</th><td>${m.active}</td><td>${m.requests}</td><td>${m.busy}</td><td>${m.requests ? m.p95 + " ms" : "—"}</td></tr>`).join("")}</tbody></table></div></section>`
        : ""
    }
  </main>`,
  );
}
