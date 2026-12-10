// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
/**
 * The native Azure Document Intelligence Read API, authenticated by a DoeDesk account key.
 * The document and every response pass between the caller and the local Microsoft container
 * unchanged. Only the operation-location origin is rewritten, and only counts are kept here.
 */
import { requireAccepted } from "./acceptance.ts";
import { authenticateOcrApiKey, type Account } from "./accounts.ts";
import { extension } from "./extension.ts";
import { ApiError, CORS_HEADERS, type Env, nowIso } from "./http.ts";
import { meter, meterQuietly, MONTHLY_OCR_PAGES, quotaExceeded, readUsage } from "./usage.ts";

const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const AZURE_ANALYZE_PATH = "/documentintelligence/documentModels/prebuilt-read:analyze";
export const isAzureAnalyzePath = (pathname: string): boolean =>
  pathname === AZURE_ANALYZE_PATH ||
  pathname === "/documentintelligence/documentModels/prebuilt-read%3Aanalyze" ||
  pathname === "/documentintelligence/documentModels/prebuilt-read%3aanalyze";
export const AZURE_RESULT_PATH = /^\/documentintelligence\/documentModels\/prebuilt-read\/analyzeResults\/([0-9a-zA-Z._-]{1,128})$/;

interface DocumentInput {
  readonly body: ArrayBuffer;
  readonly bytes: number;
  readonly pdf: boolean;
}

const documentInput = async (request: Request): Promise<DocumentInput> => {
  const body = await request.arrayBuffer();
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "application/octet-stream";
  let bytes = body.byteLength;
  let pdf = false;
  if (contentType === "application/json") {
    let input: { base64Source?: unknown; urlSource?: unknown };
    try {
      input = JSON.parse(new TextDecoder().decode(body)) as typeof input;
    } catch {
      throw new ApiError(400, "InvalidRequest", "Send a valid AnalyzeDocumentRequest JSON object.");
    }
    if (input.urlSource !== undefined) {
      throw new ApiError(400, "InvalidRequest", "urlSource is not supported. Send the document bytes or base64Source.");
    }
    if (typeof input.base64Source !== "string") {
      throw new ApiError(400, "InvalidRequest", "Send exactly one document as base64Source.");
    }
    let decoded: string;
    try {
      decoded = atob(input.base64Source);
    } catch {
      throw new ApiError(400, "InvalidRequest", "base64Source is not valid base64.", { target: "base64Source" });
    }
    bytes = decoded.length;
    pdf = decoded.startsWith("%PDF");
  } else {
    const head = new Uint8Array(body, 0, Math.min(4, body.byteLength));
    pdf = contentType === "application/pdf" || (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46);
  }
  if (bytes === 0 || bytes > MAX_DOCUMENT_BYTES) {
    throw new ApiError(413, "InvalidDocument", "Send one image or PDF of at most 20 MB.");
  }
  return { body, bytes, pdf };
};

const checkAllowance = async (env: Env, account: Account): Promise<void> => {
  const who = { userId: account.userId, client: "azure-di" };
  const shared = await extension().allowance?.(env, { ...account, client: "server" }, "ocr");
  if (shared?.refusal !== undefined) {
    await meterQuietly(env, who, { ocr_refused: 1 });
    throw shared.refusal;
  }
  if (shared == null && (await readUsage(env, account.userId)).ocrPages >= MONTHLY_OCR_PAGES) {
    await meterQuietly(env, who, { ocr_refused: 1 });
    throw quotaExceeded();
  }
};

const endpoint = (env: Env, url: URL): string => {
  const base = (env.DOCUMENT_INTELLIGENCE_URL ?? "").trim().replace(/\/+$/, "");
  if (base === "") throw new ApiError(503, "ServiceUnavailable", "Document Intelligence Read is not configured.");
  const pathname = isAzureAnalyzePath(url.pathname) ? AZURE_ANALYZE_PATH : url.pathname;
  return `${base}${pathname}${url.search}`;
};

const publicOrigin = (request: Request, url: URL): string => {
  const proto = request.headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim().toLowerCase();
  return proto === "https" || proto === "http" ? `${proto}://${url.host}` : url.origin;
};

const passThrough = (response: Response, operationLocation?: string): Response => {
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  headers.delete("connection");
  headers.delete("set-cookie");
  for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
  headers.set("cache-control", "no-store");
  if (operationLocation !== undefined) headers.set("operation-location", operationLocation);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

const forward = async (url: string, init?: RequestInit): Promise<Response> => {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(502, "ServiceUnavailable", "The local document reader could not be reached.");
  }
};

export const azureAnalyze = async (request: Request, env: Env, url: URL): Promise<Response> => {
  const account = await authenticateOcrApiKey(request, env);
  await requireAccepted(env, account.userId);
  await checkAllowance(env, account);
  const input = await documentInput(request);
  const who = { userId: account.userId, client: "azure-di" };
  let submitted: Response;
  try {
    submitted = await forward(endpoint(env, url), {
      method: "POST",
      headers: {
        "content-type": request.headers.get("content-type") ?? "application/octet-stream",
        accept: request.headers.get("accept") ?? "application/json",
      },
      body: input.body,
    });
  } catch (cause) {
    await meterQuietly(env, who, { ocr_failed: 1 });
    throw cause;
  }
  if (submitted.status !== 202) {
    await meterQuietly(env, who, { ocr_failed: 1 });
    return passThrough(submitted);
  }
  const location = submitted.headers.get("operation-location");
  let publicLocation: URL | null = null;
  try {
    publicLocation = location === null ? null : new URL(location);
  } catch {
    // Answered below as an invalid reader response.
  }
  const resultId = publicLocation === null ? undefined : AZURE_RESULT_PATH.exec(publicLocation.pathname)?.[1];
  if (location === null || publicLocation === null || resultId === undefined) {
    await meterQuietly(env, who, { ocr_failed: 1 });
    throw new ApiError(502, "ServiceUnavailable", "The document reader returned no valid operation location.");
  }
  await env.DB.prepare("INSERT INTO ocr_operations (result_id, user_id, created_at, bytes, pdf) VALUES (?, ?, ?, ?, ?)")
    .bind(resultId, account.userId, nowIso(), input.bytes, input.pdf ? 1 : 0)
    .run();
  const operationLocation = `${publicOrigin(request, url)}${publicLocation.pathname}${publicLocation.search}`;
  return passThrough(submitted, operationLocation);
};

export const azureAnalyzeResult = async (request: Request, env: Env, url: URL, resultId: string): Promise<Response> => {
  const account = await authenticateOcrApiKey(request, env);
  await requireAccepted(env, account.userId);
  const operation = await env.DB.prepare("SELECT user_id, bytes, pdf FROM ocr_operations WHERE result_id = ?")
    .bind(resultId)
    .first<{ user_id: string; bytes: number; pdf: number }>();
  if (operation === null || operation.user_id !== account.userId) {
    throw new ApiError(404, "NotFound", "The analysis operation was not found.");
  }
  const response = await forward(endpoint(env, url), { headers: { accept: request.headers.get("accept") ?? "application/json" } });
  if (!response.ok) return passThrough(response);
  const result = (await response.clone().json().catch(() => null)) as {
    status?: string;
    analyzeResult?: { pages?: ReadonlyArray<unknown> };
  } | null;
  if (result?.status !== "succeeded" && result?.status !== "failed") return passThrough(response);

  const claimed = await env.DB.prepare("UPDATE ocr_operations SET metered_at = ? WHERE result_id = ? AND user_id = ? AND metered_at IS NULL")
    .bind(nowIso(), resultId, account.userId)
    .run();
  if (claimed.meta.changes === 1) {
    const who = { userId: account.userId, client: "azure-di" };
    if (result.status === "failed") {
      await meterQuietly(env, who, { ocr_failed: 1 });
    } else {
      const pages = result.analyzeResult?.pages?.length ?? 1;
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
  }
  return passThrough(response);
};
