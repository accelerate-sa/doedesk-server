// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
/**
 * The native Azure AI Language PII recognition API, authenticated by a DoeDesk account key.
 * Requests and responses pass between the caller and the local Microsoft PII container unchanged.
 * Only usage counts are kept here.
 */
import { requireAccepted } from "./acceptance.ts";
import { authenticateOcrApiKey, type Account } from "./accounts.ts";
import { extension } from "./extension.ts";
import { ApiError, CORS_HEADERS, type Env } from "./http.ts";
import { meter, meterQuietly, MONTHLY_DETECT_CHARACTERS, quotaExceeded, readUsage } from "./usage.ts";

const MAX_BODY_BYTES = 1024 * 1024;
export const AZURE_LANGUAGE_PATH = "/language/:analyze-text";
export const isAzureLanguagePath = (pathname: string): boolean =>
  pathname === AZURE_LANGUAGE_PATH ||
  pathname === "/language/%3Aanalyze-text" ||
  pathname === "/language/%3aanalyze-text";

interface LanguageInput {
  readonly body: ArrayBuffer;
  readonly texts: ReadonlyArray<string>;
  readonly characters: number;
}

const languageInput = async (request: Request): Promise<LanguageInput> => {
  const body = await request.arrayBuffer();
  if (body.byteLength === 0 || body.byteLength > MAX_BODY_BYTES) {
    throw new ApiError(413, "InvalidRequest", "Send a JSON request body of at most 1 MB.");
  }
  let parsed: {
    kind?: unknown;
    analysisInput?: { documents?: unknown };
  };
  try {
    parsed = JSON.parse(new TextDecoder().decode(body)) as typeof parsed;
  } catch {
    throw new ApiError(400, "InvalidRequest", "Send a valid AnalyzeText JSON object.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ApiError(400, "InvalidRequest", "Send a valid AnalyzeText JSON object.");
  }
  if (typeof parsed.kind !== "string" || parsed.kind.toLowerCase() !== "piientityrecognition") {
    throw new ApiError(400, "InvalidRequest", "Only kind PiiEntityRecognition is supported.");
  }
  const documents = parsed.analysisInput?.documents;
  if (!Array.isArray(documents) || documents.length === 0) {
    throw new ApiError(400, "InvalidRequest", "Send analysisInput.documents with at least one document.");
  }
  const texts: Array<string> = [];
  let characters = 0;
  for (const doc of documents) {
    if (typeof doc !== "object" || doc === null || typeof (doc as { text?: unknown }).text !== "string") {
      throw new ApiError(400, "InvalidRequest", "Each document must include a text string.");
    }
    const text = (doc as { text: string }).text;
    texts.push(text);
    characters += text.length;
  }
  return { body, texts, characters };
};

const checkAllowance = async (env: Env, account: Account, characters: number): Promise<void> => {
  const who = { userId: account.userId, client: "azure-language" };
  const shared = await extension().allowance?.(env, { ...account, client: "server" }, "detect");
  if (shared?.refusal !== undefined) {
    await meterQuietly(env, who, { detect_refused: 1 });
    throw shared.refusal;
  }
  if (shared == null && (await readUsage(env, account.userId)).detectCharacters + characters > MONTHLY_DETECT_CHARACTERS) {
    await meterQuietly(env, who, { detect_refused: 1 });
    throw quotaExceeded();
  }
};

const endpoint = (env: Env, url: URL): string => {
  const base = (env.LANGUAGE_URL ?? "").trim().replace(/\/+$/, "");
  if (base === "") throw new ApiError(503, "ServiceUnavailable", "Azure AI Language PII is not configured.");
  return `${base}${AZURE_LANGUAGE_PATH}${url.search}`;
};

const passThrough = (response: Response): Response => {
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  headers.delete("connection");
  headers.delete("set-cookie");
  for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

const countInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const estimatedRecords = (texts: ReadonlyArray<string>): number =>
  texts.reduce((total, text) => total + (text.length === 0 ? 0 : Math.max(1, Math.ceil([...text].length / 1000))), 0);

export const azureLanguageAnalyzeText = async (request: Request, env: Env, url: URL): Promise<Response> => {
  const account = await authenticateOcrApiKey(request, env);
  await requireAccepted(env, account.userId);
  const input = await languageInput(request);
  await checkAllowance(env, account, input.characters);
  const who = { userId: account.userId, client: "azure-language" };

  let upstream: Response;
  try {
    upstream = await fetch(endpoint(env, url), {
      method: "POST",
      headers: {
        "content-type": request.headers.get("content-type") ?? "application/json",
        accept: request.headers.get("accept") ?? "application/json",
      },
      body: input.body,
    });
  } catch {
    await meterQuietly(env, who, { detect_failed: 1 });
    throw new ApiError(502, "ServiceUnavailable", "The local language engine could not be reached.");
  }

  if (!upstream.ok) {
    await meterQuietly(env, who, { detect_failed: 1 });
    return passThrough(upstream);
  }

  const parsed = (await upstream.clone().json().catch(() => null)) as {
    results?: {
      documents?: ReadonlyArray<{ entities?: ReadonlyArray<unknown>; statistics?: { transactionsCount?: unknown } }>;
      statistics?: { transactionsCount?: unknown };
    };
  } | null;

  const docs = parsed?.results?.documents ?? [];
  const entities = docs.reduce((total, doc) => total + (Array.isArray(doc.entities) ? doc.entities.length : 0), 0);
  const reportedRecords =
    countInt(parsed?.results?.statistics?.transactionsCount) ??
    (docs.length > 0 && docs.every((doc) => countInt(doc.statistics?.transactionsCount) !== undefined)
      ? docs.reduce((total, doc) => total + (countInt(doc.statistics?.transactionsCount) ?? 0), 0)
      : undefined);

  await meter(env, who, {
    detect_requests: 1,
    detect_texts: input.texts.length,
    detect_characters: input.characters,
    detect_records: reportedRecords ?? estimatedRecords(input.texts),
    detect_entities: entities,
  });

  return passThrough(upstream);
};
