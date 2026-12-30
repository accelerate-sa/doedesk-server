// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
/**
 * DoeDesk Cloud: accounts, the two services the DoeDesk app needs to mask personal data before a
 * request reaches a model (finding names in text, reading text out of images), the worker that
 * reads sealed documents so that they never reach that model, usage events, and the public site.
 * The worker runs at the upstream for the account's region, and this service passes requests on.
 *
 * Nothing sent for detection or reading, or to the worker, is stored. Only counts are kept, per
 * account and day.
 */
import { authenticate, changeRegion, publicAccount, saveProfile } from "./accounts.ts";
import { recordSiteCounts, receiveSiteCounts } from "./site-counts.ts";
import { adminDashboard } from "./admin.ts";
import { AZURE_RESULT_PATH, azureAnalyze, azureAnalyzeResult, isAzureAnalyzePath } from "./azure-di.ts";
import { azureLanguageAnalyzeText, isAzureLanguagePath } from "./azure-language.ts";
import { acceptTerms, authOptions, confirmLink, createExtraSession, jwks, mintToken, pollEmail, signOut, startEmail, startPhone, verifyPhone } from "./auth.ts";
import { contactPhoneConfig, revealContactPhone } from "./contact-phone.ts";
import { requireAllowance } from "./capacity.ts";
import { detect } from "./detect.ts";
import { ApiError, CORS_HEADERS, type Env, html, json, readJson } from "./http.ts";
import { acceptanceStatus, requireAccepted } from "./acceptance.ts";
import { ingestBatch, ingestChoice, ingestCrash } from "./ingest.ts";
import { legalSummary, legalVersions } from "./legal.ts";
import { receiveMail, receiveRelayedMail } from "./mail.ts";
import { forwardsApi, forwardToOrigin, isFrozen, isMaintenanceError, withMaintenance } from "./maintenance.ts";
import { ocr, OCR_OPERATION_PATH, ocrOperation } from "./ocr.ts";
import { confirmPage } from "./pages.ts";
import { nightly } from "./retention.ts";
import { deleteMe, exportMe } from "./rights.ts";
import { MONTHLY_DETECT_CHARACTERS, MONTHLY_OCR_PAGES, MONTHLY_WORKER_INPUT_TOKENS, nextMonthStart, readUsage } from "./usage.ts";
import { describeAccount, extension } from "./extension.ts";
import { workerChat } from "./worker-chat.ts";

const SITE_HOSTS = new Set(["doedesk.com", "www.doedesk.com"]);

/**
 * `/download/<build>` on the site: the installer's version-less name in the latest GitHub release.
 * The release workflow uploads each installer under these names; the download page lists the same
 * builds (web/src/lib/builds.ts). Keep the two lists the same.
 */
const DOWNLOADS: Readonly<Record<string, string>> = {
  mac: "DoeDesk-arm64.dmg",
  windows: "DoeDesk-x64.exe",
  linux: "DoeDesk-x86_64.AppImage",
  "linux-deb": "DoeDesk-amd64.deb",
  "linux-arm64": "DoeDesk-arm64.AppImage",
  "linux-arm64-deb": "DoeDesk-arm64.deb",
};

/** False on the Cloudflare Worker once its D1 binding is removed (the last stage of the move off it). */
const hasDatabase = (env: Env): boolean => (env as { DB?: unknown }).DB !== undefined;

const api = async (request: Request, env: Env, url: URL, context?: ExecutionContext): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  // PostHog clients post to `/batch/`; accept the path with or without the slash.
  const route = `${request.method} ${url.pathname.replace(/(.)\/$/, "$1")}`;
  if (request.method === "POST" && isAzureAnalyzePath(url.pathname)) return azureAnalyze(request, env, url);
  const analysis = AZURE_RESULT_PATH.exec(url.pathname);
  if (request.method === "GET" && analysis !== null) return azureAnalyzeResult(request, env, url, analysis[1] as string);
  if (request.method === "POST" && isAzureLanguagePath(url.pathname)) return azureLanguageAnalyzeText(request, env, url);
  const ocrOp = OCR_OPERATION_PATH.exec(url.pathname);
  if (request.method === "GET" && ocrOp !== null) return ocrOperation(request, env, url, ocrOp[1] as string);
  switch (route) {
    case "GET /":
      return Response.redirect("https://doedesk.com/", 302);
    case "GET /v1/health":
      return json({ ok: true });
    case "GET /.well-known/jwks.json":
      return jwks(env);
    case "GET /v1/legal":
      return legalVersions(env);
    case "GET /v1/auth/options":
      return authOptions(request, env);
    case "POST /v1/auth/phone/start":
      return startPhone(request, env);
    case "POST /v1/auth/phone/verify":
      return verifyPhone(request, env);
    case "POST /v1/auth/email/start":
      return startEmail(request, env);
    case "POST /v1/auth/email/poll":
      return pollEmail(request, env);
    case "POST /v1/auth/sessions":
      return createExtraSession(request, env);
    case "POST /v1/auth/token":
      return mintToken(request, env);
    case "POST /v1/auth/sign-out":
      return signOut(request, env);
    case "GET /v1/me": {
      const account = await authenticate(request, env, { deletionOnly: true });
      const about = await describeAccount(env, account);
      return json({
        ...publicAccount(account),
        field: account.field,
        workplace: account.workplace,
        discovery: account.discovery,
        // Whether the hosted worker is included for this account, and if so the one for its region:
        // whether it has one now, and what the app shows of it.
        worker: about.worker,
        // Whether this account has accepted the Terms that are required now, and the versions in force.
        acceptance: await acceptanceStatus(env, account.userId),
        legal: legalSummary(env),
        // This month so far (UTC), for the app to show beside the allowance. No prices.
        usage: await readUsage(env, account.userId),
        allowance: {
          detectCharacters: MONTHLY_DETECT_CHARACTERS,
          ocrPages: MONTHLY_OCR_PAGES,
          workerInputTokens: MONTHLY_WORKER_INPUT_TOKENS,
          resetsAt: nextMonthStart(),
        },
        // What a layer beside the service says of the account (src/extension.ts). Nothing, without one.
        ...about.beside,
      });
    }
    // Saves the optional onboarding answers. Sending it again corrects them; sending nulls withdraws them.
    case "POST /v1/me/profile": {
      const account = await authenticate(request, env);
      await saveProfile(env, account.userId, await readJson(request));
      return json({ ok: true });
    }
    case "POST /v1/me/region":
      return changeRegion(request, env);
    case "POST /v1/me/acceptance":
      return acceptTerms(request, env);
    case "GET /v1/me/export":
      return exportMe(request, env);
    case "DELETE /v1/me":
      return deleteMe(request, env);
    case "POST /v1/processing": {
      if (!env.capacity) return json({ error: { code: "not_found" } }, 404);
      const account = await authenticate(request, env);
      await requireAccepted(env, account.userId);
      const { lane, characters, ticket, cancel } = await readJson(request);
      if ((lane !== "detection" && lane !== "ocr") || typeof characters !== "number" ||
          !Number.isInteger(characters) || characters < 0 || characters > (lane === "ocr" ? 0 : 125_000) ||
          (ticket !== undefined && (typeof ticket !== "string" || ticket.length !== 36))) {
        throw new ApiError(400, "invalid_request", "Invalid processing request.");
      }
      if (ticket === undefined && cancel !== true) {
        await requireAllowance(env, account, lane === "detection" ? "detect" : "ocr", characters);
      }
      return json(env.capacity[lane].reserve(account.userId, characters, ticket, cancel === true));
    }
    case "POST /v1/detect":
      return detect(request, env);
    case "POST /v1/ocr":
      return ocr(request, env, url);
    case "POST /v1/worker/chat/completions":
      return workerChat(request, env, context);
    case "POST /ingest/batch":
      return ingestBatch(request, env);
    case "POST /ingest/choice":
      return ingestChoice(request, env);
    case "POST /ingest/crash":
      return ingestCrash(request, env);
    case "POST /internal/site-counts":
      return receiveSiteCounts(request, env);
    case "POST /internal/inbound-mail":
      return receiveRelayedMail(request, env);
    default:
      if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return adminDashboard(request, env, url);
      // Addresses of a layer beside the service, when there is one.
      return (await extension().routes?.(request, env, url)) ?? json({ error: { code: "not_found", message: "Not found." } }, 404);
  }
};

const site = async (request: Request, env: Env, url: URL): Promise<Response> => {
  if (url.hostname === "www.doedesk.com") {
    return Response.redirect(`https://doedesk.com${url.pathname}${url.search}`, 301);
  }
  if (url.pathname === "/contact/phone") {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method === "GET") return contactPhoneConfig(env);
    if (request.method === "POST") return revealContactPhone(request, env, url);
    return json({ error: { code: "method_not_allowed", message: "Use GET or POST." } }, 405);
  }
  // One stable address per installer, so the site and the app never carry a version number.
  // `/download` itself is the download page (web/src/pages/download.astro), served below.
  const build = /^\/download\/([a-z0-9-]+)$/.exec(url.pathname)?.[1];
  const file = build !== undefined && Object.hasOwn(DOWNLOADS, build) ? DOWNLOADS[build] : undefined;
  if (file !== undefined) return Response.redirect(`https://github.com/accelerate-sa/doedesk/releases/latest/download/${file}`, 302);
  if (url.pathname === "/mobile") return Response.redirect("https://doedesk.com/", 302);
  return env.ASSETS.fetch(request);
};

/** What an error becomes. A refusal for maintenance says when to try again, and is a page where a person is looking at one. */
const failure = (request: Request, url: URL, cause: unknown): Response => {
  if (cause instanceof ApiError) {
    if (isMaintenanceError(cause) && url.pathname === "/auth/confirm") {
      const locale = request.headers.get("accept-language")?.toLowerCase().startsWith("ar") ? "ar" : "en";
      return html(confirmPage({ state: "moving", locale }), 503, { "retry-after": String(cause.extra.retryAfterSeconds ?? 300) });
    }
    const response = json({ error: { code: cause.code, message: cause.message, ...cause.extra } }, cause.status);
    if (cause.status === 503 && (cause.code === "detector_busy" || cause.code === "reader_busy")) {
      response.headers.set("x-doedesk-capacity", "busy");
    }
    // "Try again later" says when, in the header software reads as well as in the body.
    if (cause.status === 503 && typeof cause.extra.retryAfterSeconds === "number") response.headers.set("retry-after", String(cause.extra.retryAfterSeconds));
    return response;
  }
  console.error("unhandled", request.method, url.pathname, cause instanceof Error ? cause.message : String(cause));
  return json({ error: { code: "internal", message: "Something went wrong on our side." } }, 500);
};

export default {
  async fetch(request: Request, settings: Env, context?: ExecutionContext): Promise<Response> {
    const env = withMaintenance(settings);
    const url = new URL(request.url);
    try {
      const confirming = url.pathname === "/auth/confirm" && (request.method === "GET" || request.method === "POST");
      const onSite = SITE_HOSTS.has(url.hostname);
      // While the data has moved and the address has not: the API, and the emailed link's page, are
      // passed to the new origin (maintenance.ts).
      if (forwardsApi(env) && (!onSite || confirming)) return await forwardToOrigin(request, env, url);
      // Once the API has its own address: links that still open on the site are sent there. 307
      // keeps the method and the form, so a page opened before the change still works.
      if (confirming && onSite && (env.CONFIRM_REDIRECT_TO ?? "") !== "") {
        return new Response(null, {
          status: 307,
          headers: { location: `${(env.CONFIRM_REDIRECT_TO ?? "").replace(/\/+$/, "")}/auth/confirm${url.search}`, "cache-control": "no-store" },
        });
      }
      // The Worker without a database (after the API moved to Jeddah): the site, its redirects and
      // contact mail. Optional site counters go to the API with no visitor identifiers.
      if (!hasDatabase(settings)) {
        if (!onSite || confirming) return json({ error: { code: "not_found", message: "Not found." } }, 404);
        const response = await site(request, env, url);
        context?.waitUntil(recordSiteCounts(request, response, env).catch(() => undefined));
        return response;
      }
      // The emailed link lands on the site; any host answers it so a local run can be tested.
      if (confirming) return await confirmLink(request, env);
      return onSite ? await site(request, env, url) : await api(request, env, url, context);
    } catch (cause) {
      return failure(request, url, cause);
    }
  },
  /** Mail to the domain: the public contact addresses, forwarded to the owner, and test mailboxes. */
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await receiveMail(message, withMaintenance(env));
  },
  /** Every night at 03:17 UTC: deletes what is no longer kept, and rolls old usage days into months. */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    // Frozen for a move: nothing may be written, and the job runs again tomorrow. Without a
    // database (the Worker after the move) there is nothing to do.
    if (isFrozen(env) || !hasDatabase(env)) return;
    await nightly(env);
  },
} satisfies ExportedHandler<Env>;
