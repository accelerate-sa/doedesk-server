// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import { extension } from "./extension.ts";
import { admitted } from "./capacity.ts";
import { requireAccepted } from "./acceptance.ts";
import { authenticate } from "./accounts.ts";
import { AZURE_ANALYZE_PATH, AZURE_RESULT_PATH } from "./azure-di.ts";
import { type EngineLayout, engineRead } from "./engine.ts";
import { ApiError, CORS_HEADERS, type Env, json, nowIso } from "./http.ts";
import { meter, meterQuietly, MONTHLY_OCR_PAGES, quotaExceeded, readUsage } from "./usage.ts";

const MAX_OCR_BYTES = 20 * 1024 * 1024;
const DI_API_VERSION = "2024-11-30";
const DI_SUBMIT_TIMEOUT_MS = 30_000;
const DI_POLL_TIMEOUT_MS = 15_000;

export const OCR_OPERATION_PATH = /^\/v1\/ocr\/operations\/([0-9a-zA-Z._-]{1,128})$/;

const DI_SUPPORTED_TYPES = new Set([
  "application/pdf",
  "application/octet-stream",
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/tiff",
  "image/bmp",
  "image/heif",
  "image/heic",
]);

/** A PDF says so in its first bytes; the media type is the fallback. Anything else is an image. */
const isPdf = (bytes: ArrayBuffer, contentType: string): boolean => {
  const head = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  return (
    (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) ||
    contentType.toLowerCase().includes("pdf")
  );
};

const diBase = (env: Env): string | null => {
  const base = (env.DOCUMENT_INTELLIGENCE_URL ?? "").trim().replace(/\/+$/, "");
  return base === "" ? null : base;
};

const publicOrigin = (request: Request, url: URL): string => {
  const proto = request.headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim().toLowerCase();
  return proto === "https" || proto === "http" ? `${proto}://${url.host}` : url.origin;
};

const retryAfterSeconds = (response: Response, fallback = 1, max = 5): number => {
  const value = Number(response.headers.get("retry-after") ?? "");
  return Number.isInteger(value) && value >= 1 && value <= max ? value : fallback;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const recordsOf = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value) ? value.flatMap((entry) => { const record = asRecord(entry); return record === undefined ? [] : [record]; }) : [];

/** Maps Microsoft Document Intelligence Read `analyzeResult` into DoeDesk's `EngineLayout` shape. */
const layoutFromAnalyzeResult = (result: Record<string, unknown>): EngineLayout | undefined => {
  const rawPages = recordsOf(result.pages);
  if (rawPages.length === 0) return undefined;
  const pages = rawPages.map((page) => ({
    page: page.pageNumber,
    width: page.width,
    height: page.height,
    unit: page.unit,
    angle: page.angle ?? 0,
    words: recordsOf(page.words).map((word) => {
      const span = asRecord(word.span);
      return {
        text: word.content,
        polygon: word.polygon,
        confidence: word.confidence,
        ...(span === undefined ? {} : { offset: span.offset, length: span.length }),
      };
    }),
    lines: recordsOf(page.lines).map((line) => {
      const span = recordsOf(line.spans)[0];
      return {
        polygon: line.polygon,
        ...(span === undefined ? {} : { offset: span.offset, length: span.length }),
      };
    }),
  }));
  const handwritten = recordsOf(result.styles)
    .filter((style) => style.isHandwritten === true)
    .flatMap((style) =>
      recordsOf(style.spans).map((span) => ({
        offset: span.offset,
        length: span.length,
        confidence: style.confidence,
      })),
    );
  return { pages, handwritten };
};

const submitToDi = async (
  request: Request,
  env: Env,
  url: URL,
  base: string,
  account: { readonly userId: string; readonly client: string },
  bytes: ArrayBuffer,
  contentType: string,
  withLayout: boolean,
  job: { resultId?: string },
): Promise<Response> => {
  const who = { userId: account.userId, client: account.client };
  const pdf = isPdf(bytes, contentType);
  const submitUrl = `${base}${AZURE_ANALYZE_PATH}?api-version=${DI_API_VERSION}&stringIndexType=utf16CodeUnit`;
  let submitted: Response;
  try {
    submitted = await fetch(submitUrl, {
      method: "POST",
      headers: { "content-type": contentType, accept: "application/json" },
      body: bytes,
      signal: AbortSignal.timeout(DI_SUBMIT_TIMEOUT_MS),
    });
  } catch (cause) {
    await meterQuietly(env, who, { ocr_failed: 1 });
    if (cause instanceof Error && cause.name === "TimeoutError") {
      throw new ApiError(504, "reader_timeout", "Submitting the document took too long.");
    }
    throw new ApiError(502, "reader_failed", "The document reader could not be reached.");
  }
  if (submitted.status !== 202) {
    await meterQuietly(env, who, { ocr_failed: 1 });
    if (submitted.status === 400 || submitted.status === 415 || submitted.status === 422) {
      throw new ApiError(422, "unreadable", "The document could not be read.");
    }
    if (submitted.status === 413) {
      throw new ApiError(413, "too_large", "Send one image or PDF of at most 20 MB.");
    }
    if (submitted.status === 429 || submitted.status === 503) {
      throw new ApiError(503, "reader_busy", "The document reader is busy. Try again in a moment.", {
        retryAfterSeconds: retryAfterSeconds(submitted, 5, 120),
      });
    }
    throw new ApiError(502, "reader_failed", `The document reader answered ${submitted.status}.`);
  }
  const location = submitted.headers.get("operation-location");
  let parsedLocation: URL | null = null;
  try {
    parsedLocation = location === null ? null : new URL(location);
  } catch {
    // Checked below.
  }
  const resultId = parsedLocation === null ? undefined : AZURE_RESULT_PATH.exec(parsedLocation.pathname)?.[1];
  if (resultId === undefined) {
    await meterQuietly(env, who, { ocr_failed: 1 });
    throw new ApiError(502, "reader_failed", "The document reader returned no valid operation location.");
  }
  job.resultId = resultId;
  await env.DB.prepare("INSERT INTO ocr_operations (result_id, user_id, created_at, bytes, pdf) VALUES (?, ?, ?, ?, ?)")
    .bind(resultId, account.userId, nowIso(), bytes.byteLength, pdf ? 1 : 0)
    .run();
  const operationLocation = `${publicOrigin(request, url)}/v1/ocr/operations/${resultId}${withLayout ? "?layout=1" : ""}`;
  return new Response(JSON.stringify({ status: "running", id: resultId }), {
    status: 202,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "operation-location": operationLocation,
      "retry-after": String(retryAfterSeconds(submitted, 1, 5)),
      ...CORS_HEADERS,
    },
  });
};

export const ocr = async (request: Request, env: Env, url = new URL(request.url)): Promise<Response> => {
  const account = await authenticate(request, env);
  await requireAccepted(env, account.userId);
  const who = { userId: account.userId, client: account.client };
  // An allowance that is not the account's own is answered for by the layer that holds it.
  const shared = await extension().allowance?.(env, account, "ocr");
  if (shared?.refusal !== undefined) {
    await meterQuietly(env, who, { ocr_refused: 1 });
    throw shared.refusal;
  }
  if (shared === null || shared === undefined) {
    const usage = await readUsage(env, account.userId);
    if (usage.ocrPages >= MONTHLY_OCR_PAGES) {
      await meterQuietly(env, who, { ocr_refused: 1 });
      throw quotaExceeded();
    }
  }
  return admitted(env.capacity?.ocr, account.userId, 0, async (job) => {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_OCR_BYTES) {
      if (bytes.byteLength > 0) await meterQuietly(env, who, { ocr_too_large: 1 });
      throw new ApiError(413, "too_large", "Send one image or PDF of at most 20 MB.");
    }
    const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim() || "application/octet-stream";
    // `?layout=1` asks where each word is, for a caller that covers words in the image itself.
    const withLayout = url.searchParams.get("layout") === "1";
    // `?async=1` (or `Prefer: respond-async`) runs directly on the local Document Intelligence container
    // so long multi-page PDFs never hit synchronous HTTP timeouts. Older callers keep 200 OK.
    const wantsAsync =
      url.searchParams.get("async") === "1" ||
      (request.headers.get("prefer")?.toLowerCase().includes("respond-async") ?? false);
    const base = diBase(env);
    if (wantsAsync && base !== null && DI_SUPPORTED_TYPES.has(contentType.toLowerCase())) {
      return submitToDi(request, env, url, base, account, bytes, contentType, withLayout, job);
    }
    let result: Awaited<ReturnType<typeof engineRead>>;
    try {
      result = await engineRead(env, bytes, contentType, withLayout);
    } catch (cause) {
      // Whether the reader bills a file it gave up on is not something its answer says, so a failed
      // file adds no pages; the count of failures is what is kept.
      await meterQuietly(env, who, { ocr_failed: 1 });
      throw cause;
    }
    job.pages = result.pages;
    const pdf = isPdf(bytes, contentType);
    await meter(env, who, {
      ocr_files: 1,
      ocr_pages: result.pages,
      ocr_bytes: bytes.byteLength,
      ocr_pdf_files: pdf ? 1 : 0,
      ocr_pdf_pages: pdf ? result.pages : 0,
      ocr_pdf_bytes: pdf ? bytes.byteLength : 0,
    });
    // `layout` only when asked for and the engine gave one. A caller that needs it and does not get
    // it must not show the image; the app then sends the image's masked text instead.
    return json({ text: result.text, pages: result.pages, ...(withLayout && result.layout !== undefined ? { layout: result.layout } : {}) });
  });
};

export const ocrOperation = async (request: Request, env: Env, url: URL, resultId: string): Promise<Response> => {
  const account = await authenticate(request, env);
  await requireAccepted(env, account.userId);
  const base = diBase(env);
  if (base === null) {
    throw new ApiError(502, "reader_failed", "The document reader is not available.");
  }
  const operation = await env.DB.prepare("SELECT user_id, bytes, pdf FROM ocr_operations WHERE result_id = ?")
    .bind(resultId)
    .first<{ user_id: string; bytes: number; pdf: number }>();
  if (operation === null || operation.user_id !== account.userId) {
    throw new ApiError(404, "not_found", "The reading operation was not found.");
  }
  let response: Response;
  try {
    response = await fetch(
      `${base}/documentintelligence/documentModels/prebuilt-read/analyzeResults/${encodeURIComponent(resultId)}?api-version=${DI_API_VERSION}`,
      { headers: { accept: "application/json" }, signal: AbortSignal.timeout(DI_POLL_TIMEOUT_MS) },
    );
  } catch (cause) {
    if (cause instanceof Error && cause.name === "TimeoutError") {
      throw new ApiError(504, "reader_timeout", "Checking the reading operation took too long.");
    }
    throw new ApiError(502, "reader_failed", "The document reader could not be reached.");
  }
  if (response.status === 404) {
    throw new ApiError(404, "not_found", "The reading operation was not found.");
  }
  if (response.status === 429 || response.status === 503) {
    throw new ApiError(503, "reader_busy", "The document reader is busy. Try again in a moment.", {
      retryAfterSeconds: retryAfterSeconds(response, 5, 120),
    });
  }
  if (!response.ok) {
    throw new ApiError(502, "reader_failed", `The document reader answered ${response.status}.`);
  }
  const body = (await response.json().catch(() => null)) as {
    status?: unknown;
    analyzeResult?: unknown;
  } | null;
  if (body?.status === "notStarted" || body?.status === "running") {
    return new Response(JSON.stringify({ status: "running", id: resultId }), {
      status: 202,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": String(retryAfterSeconds(response, 1, 5)),
        ...CORS_HEADERS,
      },
    });
  }
  const who = { userId: account.userId, client: account.client };
  if (body?.status === "failed") {
    env.capacity?.ocr.finishOcr(resultId, "failed");
    const claimed = await env.DB.prepare(
      "UPDATE ocr_operations SET metered_at = ? WHERE result_id = ? AND user_id = ? AND metered_at IS NULL",
    )
      .bind(nowIso(), resultId, account.userId)
      .run();
    if (claimed.meta.changes === 1) {
      await meterQuietly(env, who, { ocr_failed: 1 });
    }
    throw new ApiError(422, "unreadable", "The document could not be read.");
  }
  const analyzeResult = asRecord(body?.analyzeResult);
  if (body?.status !== "succeeded" || analyzeResult === undefined || typeof analyzeResult.content !== "string") {
    throw new ApiError(502, "reader_failed", "The document reader returned an unexpected answer.");
  }
  const pages = Array.isArray(analyzeResult.pages) && analyzeResult.pages.length > 0 ? analyzeResult.pages.length : 1;
  env.capacity?.ocr.finishOcr(resultId, "success", pages);
  const claimed = await env.DB.prepare(
    "UPDATE ocr_operations SET metered_at = ? WHERE result_id = ? AND user_id = ? AND metered_at IS NULL",
  )
    .bind(nowIso(), resultId, account.userId)
    .run();
  if (claimed.meta.changes === 1) {
    try {
      await meter(env, who, {
        ocr_files: 1,
        ocr_pages: pages,
        ocr_bytes: operation.bytes,
        ocr_pdf_files: operation.pdf === 1 ? 1 : 0,
        ocr_pdf_pages: operation.pdf === 1 ? pages : 0,
        ocr_pdf_bytes: operation.pdf === 1 ? operation.bytes : 0,
      });
    } catch (cause) {
      await env.DB.prepare("UPDATE ocr_operations SET metered_at = NULL WHERE result_id = ?").bind(resultId).run();
      throw cause;
    }
  }
  const withLayout = url.searchParams.get("layout") === "1";
  const layout = withLayout ? layoutFromAnalyzeResult(analyzeResult) : undefined;
  return json({
    text: analyzeResult.content,
    pages,
    ...(withLayout && layout !== undefined ? { layout } : {}),
  });
};
