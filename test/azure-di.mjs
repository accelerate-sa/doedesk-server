// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
// Proves the Azure Document Intelligence-compatible prebuilt-read proxy:
//   - authentication via Ocp-Apim-Subscription-Key (valid, invalid, missing, revoked);
//   - raw document bytes and JSON base64Source (with and without charset, :analyze and %3Aanalyze);
//   - urlSource rejection;
//   - Operation-Location rewriting (including x-forwarded-proto: https);
//   - per-account operation ownership (another account's key gets 404);
//   - single metering when polling reaches succeeded (not on running or repeated succeeded polls),
//     including accurate PDF counters for both raw and base64Source PDFs;
//   - quota enforcement and key lifecycle via server/ocr-api-key.ts (on server targets).
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { client, pollLocal, sha256Hex, startLocalService } from "./local-service.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

let failures = 0;
const expect = (label, condition, detail = null) => {
  if (!condition) failures += 1;
  console.log(`${condition ? "ok  " : "FAIL"} ${label}${condition ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 600)}`}`);
};
const same = (label, actual, expected) => expect(label, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });

const KEY_A = "ddocr_111111112222222233333333444444445555555566666666";
const KEY_B = "ddocr_aaaaaaaabbbbbbbbccccccccddddddddeeeeeeeeffffffff";
const KEY_REVOKED = "ddocr_999999998888888877777777666666665555555544444444";
const PERSON_A = "00000000-0000-4000-a000-0000000000c1";
const PERSON_B = "00000000-0000-4000-a000-0000000000c2";
const now = new Date().toISOString();

const seedSql = [
  `INSERT INTO users (id, email, created_at, country, signup_method) VALUES ('${PERSON_A}', 'alice@seeded.example', '${now}', 'SA', 'email');`,
  `INSERT INTO users (id, email, created_at, country, signup_method) VALUES ('${PERSON_B}', 'bob@seeded.example', '${now}', 'SA', 'email');`,
  `INSERT INTO ocr_api_keys (key_hash, key_prefix, user_id, name, created_at) VALUES ('${sha256Hex(KEY_A)}', '${KEY_A.slice(0, 14)}', '${PERSON_A}', 'Alice SDK', '${now}');`,
  `INSERT INTO ocr_api_keys (key_hash, key_prefix, user_id, name, created_at) VALUES ('${sha256Hex(KEY_B)}', '${KEY_B.slice(0, 14)}', '${PERSON_B}', 'Bob SDK', '${now}');`,
  `INSERT INTO usage_daily (user_id, day, client, ocr_pages, detect_characters) VALUES ('${PERSON_B}', '${now.slice(0, 10)}', 'desktop', 999999, 99999999);`,
  `INSERT INTO ocr_api_keys (key_hash, key_prefix, user_id, name, created_at, revoked_at) VALUES ('${sha256Hex(KEY_REVOKED)}', '${KEY_REVOKED.slice(0, 14)}', '${PERSON_A}', 'Revoked', '${now}', '${now}');`,
].join("\n");

const ANALYZE = "/documentintelligence/documentModels/prebuilt-read:analyze?api-version=2024-11-30&stringIndexType=utf16CodeUnit";
const ANALYZE_ENCODED = "/documentintelligence/documentModels/prebuilt-read%3Aanalyze?api-version=2024-11-30";
const PDF_BYTES = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from("pages=2")]);
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pages=1")]);

const service = await startLocalService({ seedSql });
try {
  const call = client(service.base);

  // 1. Auth checks
  const noKey = await call("POST", ANALYZE, { raw: PDF_BYTES, headers: { "content-type": "application/pdf" } });
  expect("missing API key is refused with 401", noKey.status === 401, noKey.status);

  const badKey = await call("POST", ANALYZE, { raw: PDF_BYTES, headers: { "content-type": "application/pdf", "ocp-apim-subscription-key": "ddocr_invalid" } });
  expect("unknown API key is refused with 401", badKey.status === 401, badKey.status);

  const revokedKey = await call("POST", ANALYZE, { raw: PDF_BYTES, headers: { "content-type": "application/pdf", "ocp-apim-subscription-key": KEY_REVOKED } });
  expect("revoked API key is refused with 401", revokedKey.status === 401, revokedKey.status);

  // 2. Reject urlSource
  const urlSource = await call("POST", ANALYZE, {
    body: { urlSource: "https://example.com/file.pdf" },
    headers: { "content-type": "application/json; charset=utf-8", "ocp-apim-subscription-key": KEY_A },
  });
  expect("urlSource is rejected with 400", urlSource.status === 400 && urlSource.json?.error?.code === "InvalidRequest", [urlSource.status, urlSource.json]);

  // 3. Raw binary PDF submission + Operation-Location rewriting + ownership + single metering
  const submitRaw = await fetch(`${service.base}${ANALYZE}`, {
    method: "POST",
    headers: { "content-type": "application/pdf", "ocp-apim-subscription-key": KEY_A },
    body: PDF_BYTES,
  });
  const opLoc = submitRaw.headers.get("operation-location");
  expect("raw PDF analyze returns 202 with rewritten Operation-Location", submitRaw.status === 202 && typeof opLoc === "string" && opLoc.startsWith(`${service.base}/documentintelligence/documentModels/prebuilt-read/analyzeResults/`), [submitRaw.status, opLoc]);
  expect("API key is never forwarded to the local container", service.engine.seen.azure.at(-1)?.headers?.["ocp-apim-subscription-key"] === undefined, service.engine.seen.azure.at(-1)?.headers);

  // Account B cannot poll Account A's operation
  const crossPoll = await pollLocal(service.base, opLoc, { headers: { "ocp-apim-subscription-key": KEY_B } });
  expect("another account's key gets 404 when polling someone else's operation", crossPoll.status === 404, crossPoll.status);

  // First poll: running (not metered)
  const poll1 = await pollLocal(service.base, opLoc, { headers: { "ocp-apim-subscription-key": KEY_A } });
  const body1 = await poll1.json();
  expect("first poll returns running", poll1.status === 200 && body1.status === "running", [poll1.status, body1]);
  const usageBefore = service.query("SELECT COALESCE(SUM(ocr_pages), 0) AS pages FROM usage_daily WHERE user_id = ?", PERSON_A)[0];
  same("running poll does not meter pages", Number(usageBefore?.pages ?? 0), 0);

  // Second poll: succeeded (meters 2 PDF pages)
  const poll2 = await pollLocal(service.base, opLoc, { headers: { "ocp-apim-subscription-key": KEY_A } });
  const body2 = await poll2.json();
  expect(
    "second poll returns succeeded with full Azure analyzeResult",
    poll2.status === 200 &&
      body2.status === "succeeded" &&
      body2.analyzeResult?.modelId === "prebuilt-read" &&
      body2.analyzeResult?.stringIndexType === "utf16CodeUnit" &&
      body2.analyzeResult?.pages?.length === 2,
    [poll2.status, body2],
  );

  // Third poll: repeated succeeded poll does not double-meter
  const poll3 = await pollLocal(service.base, opLoc, { headers: { "ocp-apim-subscription-key": KEY_A } });
  expect("repeated succeeded poll still returns 200", poll3.status === 200, poll3.status);
  const usageAfterRaw = service.query(
    "SELECT SUM(ocr_files) AS files, SUM(ocr_pages) AS pages, SUM(ocr_pdf_files) AS pdf_files, SUM(ocr_pdf_pages) AS pdf_pages FROM usage_daily WHERE user_id = ?",
    PERSON_A,
  )[0];
  same("raw PDF is metered once as 1 PDF file and 2 PDF pages", [Number(usageAfterRaw?.files), Number(usageAfterRaw?.pages), Number(usageAfterRaw?.pdf_files), Number(usageAfterRaw?.pdf_pages)], [1, 2, 1, 2]);

  // 4. JSON base64Source PDF on %3Aanalyze path + x-forwarded-proto: https
  const submitB64 = await fetch(`${service.base}${ANALYZE_ENCODED}`, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      "ocp-apim-subscription-key": KEY_A,
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({ base64Source: PDF_BYTES.toString("base64") }),
  });
  const opLocHttps = submitB64.headers.get("operation-location");
  expect("base64Source on %3Aanalyze returns 202 and honors x-forwarded-proto: https", submitB64.status === 202 && typeof opLocHttps === "string" && opLocHttps.startsWith("https://"), [submitB64.status, opLocHttps]);

  // Poll base64 operation over local http URL
  const opLocLocal = opLocHttps.replace(/^https:/, "http:");
  await pollLocal(service.base, opLocLocal, { headers: { "ocp-apim-subscription-key": KEY_A } });
  const b64Poll2 = await pollLocal(service.base, opLocLocal, { headers: { "ocp-apim-subscription-key": KEY_A } });
  expect("base64Source PDF polling succeeds", b64Poll2.status === 200 && (await b64Poll2.json()).status === "succeeded", b64Poll2.status);
  const usageAfterB64 = service.query(
    "SELECT SUM(ocr_files) AS files, SUM(ocr_pages) AS pages, SUM(ocr_pdf_files) AS pdf_files, SUM(ocr_pdf_pages) AS pdf_pages FROM usage_daily WHERE user_id = ?",
    PERSON_A,
  )[0];
  same("base64Source PDF counts as a PDF too", [Number(usageAfterB64?.files), Number(usageAfterB64?.pages), Number(usageAfterB64?.pdf_files), Number(usageAfterB64?.pdf_pages)], [2, 4, 2, 4]);

  // 5. Image PNG submission counts as non-PDF
  const submitPng = await fetch(`${service.base}${ANALYZE}`, {
    method: "POST",
    headers: { "content-type": "image/png", "ocp-apim-subscription-key": KEY_A },
    body: PNG_BYTES,
  });
  const opLocPng = submitPng.headers.get("operation-location");
  await pollLocal(service.base, opLocPng, { headers: { "ocp-apim-subscription-key": KEY_A } });
  await pollLocal(service.base, opLocPng, { headers: { "ocp-apim-subscription-key": KEY_A } });
  const usageAfterPng = service.query(
    "SELECT SUM(ocr_files) AS files, SUM(ocr_pages) AS pages, SUM(ocr_pdf_files) AS pdf_files, SUM(ocr_pdf_pages) AS pdf_pages FROM usage_daily WHERE user_id = ?",
    PERSON_A,
  )[0];
  same("PNG image counts as non-PDF", [Number(usageAfterPng?.files), Number(usageAfterPng?.pages), Number(usageAfterPng?.pdf_files), Number(usageAfterPng?.pdf_pages)], [3, 5, 2, 4]);

  // 6. Azure AI Language PII (/language/:analyze-text) using the same API key
  const LANG_PATH = "/language/:analyze-text?api-version=2023-04-01";
  const LANG_ENCODED = "/language/%3Aanalyze-text?api-version=2023-04-01&showStats=true";
  const langBody = {
    kind: "PiiEntityRecognition",
    analysisInput: { documents: [{ id: "1", text: "Hello John Doe", language: "en" }] },
    parameters: { modelVersion: "latest" },
  };

  const langNoKey = await call("POST", LANG_PATH, { body: langBody });
  expect("language: missing API key is refused with 401", langNoKey.status === 401, langNoKey.status);

  const langBadKind = await call("POST", LANG_PATH, {
    body: { ...langBody, kind: "SentimentAnalysis" },
    headers: { "ocp-apim-subscription-key": KEY_A },
  });
  expect("language: unsupported kind is refused with 400", langBadKind.status === 400 && langBadKind.json?.error?.code === "InvalidRequest", [langBadKind.status, langBadKind.json]);

  const langRes = await fetch(`${service.base}${LANG_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", "ocp-apim-subscription-key": KEY_A },
    body: JSON.stringify(langBody),
  });
  const langJson = await langRes.json();
  expect(
    "language: valid key returns PII entities and strips set-cookie",
    langRes.status === 200 &&
      langRes.headers.get("set-cookie") === null &&
      langJson.kind === "PiiEntityRecognitionResults" &&
      langJson.results?.documents?.[0]?.entities?.[0]?.text === "John Doe",
    [langRes.status, langRes.headers.get("set-cookie"), langJson],
  );
  expect("language: API key is never forwarded to the local container", service.engine.seen.language.at(-1)?.headers?.["ocp-apim-subscription-key"] === undefined, service.engine.seen.language.at(-1)?.headers);

  const langEncodedRes = await fetch(`${service.base}${LANG_ENCODED}`, {
    method: "POST",
    headers: { "content-type": "application/json", "ocp-apim-subscription-key": KEY_A },
    body: JSON.stringify(langBody),
  });
  const langEncodedJson = await langEncodedRes.json();
  expect("language: %3Aanalyze-text works and passes showStats through", langEncodedRes.status === 200 && langEncodedJson.results?.statistics?.transactionsCount === 1, [langEncodedRes.status, langEncodedJson]);

  const detectUsage = service.query(
    "SELECT SUM(detect_requests) AS reqs, SUM(detect_texts) AS texts, SUM(detect_characters) AS chars, SUM(detect_records) AS recs, SUM(detect_entities) AS ents FROM usage_daily WHERE user_id = ?",
    PERSON_A,
  )[0];
  same(
    "language: both PII calls are metered accurately",
    [Number(detectUsage?.reqs), Number(detectUsage?.texts), Number(detectUsage?.chars), Number(detectUsage?.recs), Number(detectUsage?.ents)],
    [2, 2, 28, 2, 2],
  );

  // 7. No quota enforcement on API key routes (Bob is far over DoeDesk's monthly OCR and detect quotas)
  const overQuotaOcr = await fetch(`${service.base}${ANALYZE}`, {
    method: "POST",
    headers: { "content-type": "image/png", "ocp-apim-subscription-key": KEY_B },
    body: PNG_BYTES,
  });
  expect("API key OCR route does not enforce monthly quotas", overQuotaOcr.status === 202, overQuotaOcr.status);
  const overQuotaLang = await fetch(`${service.base}${LANG_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", "ocp-apim-subscription-key": KEY_B },
    body: JSON.stringify(langBody),
  });
  expect("API key Language route does not enforce monthly quotas", overQuotaLang.status === 200, overQuotaLang.status);

  // 8. CLI create / list / revoke on server target (where DB is a local SQLite file)
  if (service.databaseFile !== undefined) {
    const cliEnv = { ...process.env, DOEDESK_DATABASE: service.databaseFile };
    const createdKey = execFileSync("bun", ["server/ocr-api-key.ts", "create", "bob@seeded.example", "CLI Key"], { cwd: ROOT, env: cliEnv, encoding: "utf8" }).trim();
    expect("CLI create outputs a ddocr_ key", /^ddocr_[0-9a-f]{48}$/.test(createdKey), createdKey.slice(0, 14));

    const list = JSON.parse(execFileSync("bun", ["server/ocr-api-key.ts", "list", "bob@seeded.example"], { cwd: ROOT, env: cliEnv, encoding: "utf8" }));
    const createdPrefix = createdKey.slice(0, 14);
    expect("CLI list includes the created key prefix", list.some((row) => row.key_prefix === createdPrefix && row.revoked_at === null), list);

    const cliWork = await fetch(`${service.base}${ANALYZE}`, {
      method: "POST",
      headers: { "content-type": "image/png", "ocp-apim-subscription-key": createdKey },
      body: PNG_BYTES,
    });
    expect("CLI-created key authenticates", cliWork.status === 202, cliWork.status);

    const revokeOut = execFileSync("bun", ["server/ocr-api-key.ts", "revoke", createdPrefix], { cwd: ROOT, env: cliEnv, encoding: "utf8" }).trim();
    expect("CLI revoke revokes by listed prefix", revokeOut === `revoked: ${createdPrefix}`, revokeOut);

    const afterRevoke = await fetch(`${service.base}${ANALYZE}`, {
      method: "POST",
      headers: { "content-type": "image/png", "ocp-apim-subscription-key": createdKey },
      body: PNG_BYTES,
    });
    expect("CLI-revoked key is refused with 401", afterRevoke.status === 401, afterRevoke.status);
  }
} finally {
  await service.stop();
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
