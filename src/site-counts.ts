// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import { ApiError, type Env, json, readJson, timingSafeEqual } from "./http.ts";

const hosts: Record<string, string> = {
  "x.com": "x",
  "t.co": "x",
  "twitter.com": "x",
  "linkedin.com": "linkedin",
  "lnkd.in": "linkedin",
  "google.com": "google",
  "google.com.sa": "google",
  "bing.com": "bing",
  "github.com": "github",
  "chatgpt.com": "ai",
  "claude.ai": "ai",
  "gemini.google.com": "ai",
  "youtube.com": "youtube",
  "whatsapp.com": "messaging",
  "t.me": "messaging",
  "reddit.com": "reddit",
  "doedesk.com": "internal",
};
const sources = new Set([...Object.values(hosts), "direct", "other"]);
const campaigns = new Set(["launch", "beta", "enterprise", "other"]);
const platforms = new Set([
  "mac",
  "windows",
  "linux",
  "linux-deb",
  "linux-arm64",
  "linux-arm64-deb",
]);

function sourceOf(url: URL, referer: string | null) {
  const tag = url.searchParams.get("utm_source")?.toLowerCase();
  if (tag) return sources.has(tag) ? tag : "other";
  if (!referer) return "direct";
  try {
    const host = new URL(referer).hostname.replace(/^www\./, "");
    return Object.hasOwn(hosts, host) ? hosts[host]! : "other";
  } catch {
    return "other";
  }
}

// Reduce at the edge. Never forward the visitor's request or headers, even to our API.
export function siteLabels(request: Request, response: Response) {
  const url = new URL(request.url);
  const h = request.headers;
  if (
    request.method !== "GET" ||
    url.hostname !== "doedesk.com" ||
    h.get("dnt") === "1" ||
    h.get("sec-gpc") === "1" ||
    /bot|crawler|spider|preview|headless/i.test(h.get("user-agent") ?? "") ||
    /prefetch|prerender/i.test((h.get("purpose") ?? "") + (h.get("sec-purpose") ?? ""))
  )
    return null;
  const download = /^\/download\/([a-z0-9-]+)$/.exec(url.pathname)?.[1];
  if (download && response.status === 302 && platforms.has(download)) return { download };
  if (
    response.status !== 200 ||
    !response.headers.get("content-type")?.startsWith("text/html") ||
    /^\/(?:ar\/)?(?:pulse|auth|admin|contact)(?:\/|$)/.test(url.pathname)
  )
    return null;
  const campaign = url.searchParams.get("utm_campaign")?.toLowerCase();
  const country = request.cf?.country;
  return {
    source: sourceOf(url, h.get("referer")),
    ...(campaign ? { campaign: campaigns.has(campaign) ? campaign : "other" } : {}),
    country: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : "XX",
  };
}

export async function recordSiteCounts(request: Request, response: Response, env: Env) {
  const key = env.SITE_COUNTS_KEY;
  if (!key || key.length < 32) return;
  const labels = siteLabels(request, response);
  if (!labels) return;
  const result = await fetch("https://api.doedesk.com/internal/site-counts", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(3000),
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify(labels),
  });
  await result.body?.cancel();
}

export async function receiveSiteCounts(request: Request, env: Env) {
  const key = env.SITE_COUNTS_KEY;
  if (!key || key.length < 32) throw new ApiError(404, "not_found", "Not found.");
  if (!timingSafeEqual(request.headers.get("authorization") ?? "", "Bearer " + key)) {
    throw new ApiError(401, "unauthenticated", "Site key required.");
  }
  const labels = await readJson(request);
  const entries = Object.entries(labels);
  const valid = entries.every(
    ([metric, label]) =>
      typeof label === "string" &&
      (metric === "country"
        ? /^[A-Z]{2}$/.test(label)
        : metric === "download"
          ? platforms.has(label)
          : metric === "source"
            ? sources.has(label)
            : metric === "campaign" && campaigns.has(label)),
  );
  if (!valid || ("download" in labels ? entries.length !== 1 : !labels.source || !labels.country)) {
    throw new ApiError(400, "invalid_request", "Invalid counter.");
  }
  const day = new Date().toISOString().slice(0, 10);
  // Independent counters only: never store the combination of dimensions.
  await env.DB.batch(
    entries.map(([metric, label]) =>
      env.DB.prepare(
        "INSERT INTO site_counts(day,metric,label,hits) VALUES(?,?,?,1) ON CONFLICT(day,metric,label) DO UPDATE SET hits=hits+1",
      ).bind(day, metric, label),
    ),
  );
  return json({ ok: true });
}
