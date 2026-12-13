// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
// Proves, on this machine, what DoeDesk Connect's relay and the phone and web apps rely on:
//   - the published signing key is named by its RFC 7638 thumbprint, every token names the key
//     that signed it, and further public keys can be published beside it for a change of key;
//   - the phone app and the web app at app.doedesk.com sign in, read the account and get a token
//     for the relay, and a browser on another origin is allowed to do so;
//   - with no relay set, nothing is sent anywhere and nothing waits;
//   - with a relay set, a deleted account is erased there too: at once when the relay answers,
//     and later, without being lost, when it does not; and the person's copy of their data
//     includes what the relay holds, or says that it could not be asked.
//
//   node test/connect.mjs
//
// It starts two copies of the service on throwaway databases and a stand-in for the relay.
// Nothing outside this machine is called.
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";

import { client, startLocalService, startServerService, TARGET } from "./local-service.mjs";

let failures = 0;
const expect = (label, condition, detail = null) => {
  if (!condition) failures += 1;
  console.log(`${condition ? "ok  " : "FAIL"} ${label}${condition ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 700)}`}`);
};
const same = (label, actual, expected) => expect(label, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });

const b64 = (value) => Buffer.from(value, "base64url");
/** RFC 7638, worked out here and not by the service. */
const thumbprint = ({ crv, kty, x, y }) => createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url");
const publicJwk = () => generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });

const RELAY_SECRET = `stub-relay-${randomBytes(24).toString("hex")}`;
const RELAY_RECORDS = { environments: [{ label: "Office Mac", linkedAt: "2026-12-01T08:00:00.000Z" }], devices: [{ label: "Phone", platform: "ios" }] };

/**
 * Stands in for DoeDesk Connect's relay: the two `/internal` routes src/connect.ts calls. It
 * records each request as it arrived. `state.mode`: "up" answers, "down" answers 503, "odd" answers
 * the export with something that is not an object.
 */
const startRelayStub = async () => {
  const seen = [];
  const state = { mode: "up" };
  const server = createServer((request, response) => {
    request.resume();
    seen.push({ method: request.method, path: request.url, authorization: request.headers.authorization ?? "" });
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (request.headers.authorization !== `Bearer ${RELAY_SECRET}`) return send(401, { error: "unauthenticated" });
    if (state.mode === "down") return send(503, { error: "down" });
    if (request.method === "DELETE" && /^\/internal\/accounts\/[^/]+$/.test(request.url)) return send(202, { accepted: true });
    if (request.method === "GET" && /^\/internal\/accounts\/[^/]+\/export$/.test(request.url)) return send(200, state.mode === "odd" ? ["not", "an", "object"] : RELAY_RECORDS);
    return send(404, { error: "no such route" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stop = () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  return { origin: `http://127.0.0.1:${server.address().port}`, seen, state, stop };
};

const against = (service) => {
  const call = client(service.base);
  const admin = { authorization: `Bearer ${service.adminKey}` };
  const count = (sql, ...values) => service.query(`SELECT COUNT(*) AS n FROM ${sql}`, ...values)[0].n;
  /** Signs in by emailed link, the way an app of the given kind does. */
  const signIn = async (email, kind) => {
    const start = await call("POST", "/v1/auth/email/start", { body: { email, client: kind, device: `Test ${kind}` } });
    const values = new URLSearchParams(new URL(start.json.emailedLink).hash.slice(1));
    await fetch(`${service.base}/auth/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ r: values.get("r"), t: values.get("t") }),
    });
    const poll = await call("POST", "/v1/auth/email/poll", { body: { requestId: start.json.requestId, pollSecret: start.json.pollSecret } });
    return { token: poll.json?.token, accountId: poll.json?.account?.id };
  };
  const relayToken = async (token) => {
    const minted = await call("POST", "/v1/auth/token", { body: { audience: "doedesk-relay" }, token });
    const [head, payload, signature] = (minted.json?.token ?? "..").split(".");
    return { minted, head, payload, signature, header: JSON.parse(b64(head).toString() || "{}"), claims: JSON.parse(b64(payload).toString() || "{}") };
  };
  return { call, admin, count, signIn, relayToken };
};

// ================================================================================================
// First copy: no relay. This is how the service runs until DoeDesk Connect is deployed.
// ================================================================================================
{
  const service = await startLocalService();
  const { call, count, signIn, relayToken } = against(service);
  try {
    // --- The published key and the tokens ---------------------------------------------------------
    const jwks = await call("GET", "/.well-known/jwks.json");
    const key = jwks.json?.keys?.[0] ?? {};
    same("keys: one key is published, for ES256 signatures, with no private part", [jwks.status, jwks.json?.keys?.length, key.kty, key.crv, key.alg, key.use, "d" in key], [200, 1, "EC", "P-256", "ES256", "sig", false]);
    // The test key is configured with `kid: "test"` (local-service.mjs): the name is not taken from the setting.
    same("keys: the key is named by its RFC 7638 thumbprint, whatever name the setting carries", key.kid, thumbprint(key));
    expect("keys: the list may be cached for five minutes and read from any origin", jwks.headers.get("cache-control") === "public, max-age=300" && jwks.headers.get("access-control-allow-origin") === "*", [...jwks.headers]);

    // --- The phone app and the web app ------------------------------------------------------------
    const phone = await signIn("phone.app@person.example", "mobile");
    const web = await signIn("web.app@person.example", "web");
    const [phoneMe, webMe] = [await call("GET", "/v1/me", { token: phone.token }), await call("GET", "/v1/me", { token: web.token })];
    same("apps: the phone app and the web app sign in and read their account", [phoneMe.status, phoneMe.json?.id, webMe.status, webMe.json?.id], [200, phone.accountId, 200, web.accountId]);
    same("apps: each sign-in is recorded for its kind of app", service.query("SELECT client FROM sessions WHERE user_id IN (?, ?) ORDER BY client", phone.accountId, web.accountId).map((row) => row.client), ["mobile", "web"]);
    for (const [name, app, kind] of [["phone", phone, "mobile"], ["web", web, "web"]]) {
      const { minted, head, payload, signature, header, claims } = await relayToken(app.token);
      const verifyKey = await crypto.subtle.importKey("jwk", jwks.json.keys.find((candidate) => candidate.kid === header.kid) ?? {}, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]).catch(() => null);
      const valid = verifyKey !== null && (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, b64(signature), new TextEncoder().encode(`${head}.${payload}`)));
      same(`token (${name}): it names the key that signed it, and verifies against the key of that name`, [minted.status, header.alg, header.typ, header.kid, valid], [200, "ES256", "JWT", key.kid, true]);
      same(`token (${name}): it is for the relay, about this account, from this kind of app, for five minutes`, [claims.iss, claims.aud, claims.sub, claims.client, claims.exp - claims.iat, minted.json?.expiresAt === claims.exp], ["https://api.doedesk.com", "doedesk-relay", app.accountId, kind, 300, true]);
    }

    // --- A browser on another origin --------------------------------------------------------------
    const browser = { origin: "https://app.doedesk.com" };
    for (const [path, method, headers = "authorization, content-type"] of [
      ["/v1/auth/email/start", "POST"], ["/v1/auth/token", "POST"], ["/v1/me", "DELETE"],
      ["/documentintelligence/documentModels/prebuilt-read:analyze", "POST", "content-type, ocp-apim-subscription-key, prefer"],
    ]) {
      const preflight = await call("OPTIONS", path, { headers: { ...browser, "access-control-request-method": method, "access-control-request-headers": headers } });
      same(`browser: the preflight for ${method} ${path} from app.doedesk.com is allowed`, [preflight.status, preflight.headers.get("access-control-allow-origin"), preflight.headers.get("access-control-allow-methods"), preflight.headers.get("access-control-allow-headers")], [204, "*", "GET, POST, DELETE, OPTIONS", "authorization, content-type, ocp-apim-subscription-key, prefer"]);
    }
    const read = await call("GET", "/v1/me", { token: web.token, headers: browser });
    const refused = await call("GET", "/v1/me", { headers: { origin: "https://doedesk.com" } });
    same("browser: answers and refusals alike may be read by the page, and it can find a queued operation and how long to wait", [read.headers.get("access-control-allow-origin"), read.headers.get("access-control-expose-headers"), refused.status, refused.headers.get("access-control-allow-origin")], ["*", "operation-location, retry-after", 401, "*"]);
    expect("browser: no cookie is set and none is allowed, so any origin is safe to allow", read.headers.get("set-cookie") === null && read.headers.get("access-control-allow-credentials") === null);

    // --- No relay: nothing waits, nothing is added --------------------------------------------------
    const copy = await call("GET", "/v1/me/export", { token: web.token });
    same("no relay: the copy of the account's data does not mention DoeDesk Connect", [copy.status, "doedeskConnect" in (copy.json ?? {})], [200, false]);
    const deleted = await call("DELETE", "/v1/me", { token: web.token });
    same("no relay: the account is deleted and nothing is left waiting", [deleted.status, deleted.json?.deleted, count("users WHERE id = ?", web.accountId), count("connect_erasures")], [200, true, 0, 0]);
    same("no relay: the nightly job has nothing to send and runs", (await call("GET", "/cdn-cgi/handler/scheduled")).status, 200);
  } finally {
    await service.stop();
  }
}

// ================================================================================================
// Second copy: a relay, and a second public key published for a change of key.
// ================================================================================================
{
  const relay = await startRelayStub();
  const nextKey = publicJwk();
  const service = await startLocalService({ vars: { RELAY_ADMIN_URL: `${relay.origin}/`, RELAY_ADMIN_SECRET: RELAY_SECRET, JWT_ADDITIONAL_PUBLIC_JWKS: JSON.stringify([{ ...nextKey, kid: "ignored" }]) } });
  const { call, admin, count, signIn, relayToken } = against(service);
  const asked = (method, accountId, suffix = "") => relay.seen.filter((request) => request.method === method && request.path === `/internal/accounts/${accountId}${suffix}`);
  const nightly = () => call("GET", "/cdn-cgi/handler/scheduled");
  try {
    // --- Two keys ---------------------------------------------------------------------------------
    const jwks = await call("GET", "/.well-known/jwks.json");
    const kids = (jwks.json?.keys ?? []).map((key) => key.kid);
    same("keys: the further key is published after the signing key, under its own thumbprint", [kids.length, kids[1], jwks.json?.keys?.[0]?.kid === thumbprint(jwks.json?.keys?.[0] ?? {})], [2, thumbprint(nextKey), true]);
    const person = await signIn("linked@person.example", "desktop");
    same("keys: tokens are still signed with the signing key", (await relayToken(person.token)).header.kid, kids[0]);

    // --- The copy of the account's data -----------------------------------------------------------
    const copy = await call("GET", "/v1/me/export", { token: person.token });
    same("copy: it includes what the relay holds about the account", [copy.status, copy.json?.doedeskConnect?.status, copy.json?.doedeskConnect?.records], [200, "included", RELAY_RECORDS]);
    same("copy: the relay was asked once, about this account, with the shared secret", asked("GET", person.accountId, "/export").map((request) => request.authorization), [`Bearer ${RELAY_SECRET}`]);
    relay.state.mode = "odd";
    const oddCopy = await call("GET", "/v1/me/export", { token: person.token });
    relay.state.mode = "down";
    const downCopy = await call("GET", "/v1/me/export", { token: person.token });
    same("copy: when the relay cannot be asked, or answers nonsense, the copy is still given and says so", [oddCopy.status, oddCopy.json?.doedeskConnect?.status, downCopy.status, downCopy.json?.doedeskConnect?.status, typeof downCopy.json?.doedeskConnect?.how, downCopy.json?.account?.id], [200, "unavailable", 200, "unavailable", "string", person.accountId]);

    // --- Deleting an account while the relay is down ----------------------------------------------
    const deleted = await call("DELETE", "/v1/me", { token: person.token });
    const waiting = service.query("SELECT account_id, attempts, last_attempt_at IS NOT NULL AS tried FROM connect_erasures").map((row) => ({ ...row }));
    same("delete, relay down: the account is deleted all the same", [deleted.status, deleted.json?.deleted, count("users WHERE id = ?", person.accountId)], [200, true, 0]);
    same("delete, relay down: the erasure waits, noted as tried once", waiting, [{ account_id: person.accountId, attempts: 1, tried: 1 }]);
    same("delete, relay down: the relay was asked, with the shared secret", asked("DELETE", person.accountId).map((request) => request.authorization), [`Bearer ${RELAY_SECRET}`]);
    const repeated = await call("DELETE", "/v1/me", { token: person.token });
    same("delete, relay down: sending the deletion again gives the same answer and asks the relay no more", [repeated.status, repeated.json?.accountId, asked("DELETE", person.accountId).length], [200, person.accountId, 1]);
    const failedNight = await nightly();
    same("delete, relay down: the nightly job asks again, reports the night as failed, and the erasure still waits", [failedNight.status === 200, asked("DELETE", person.accountId).length, service.query("SELECT attempts FROM connect_erasures")[0]?.attempts], [false, 2, 2]);

    // --- The relay is back ------------------------------------------------------------------------
    relay.state.mode = "up";
    const goodNight = await nightly();
    same("relay back: the nightly job sends the erasure and nothing waits", [goodNight.status, asked("DELETE", person.accountId).length, count("connect_erasures")], [200, 3, 0]);
    same("relay back: a night with nothing waiting asks the relay nothing", [(await nightly()).status, relay.seen.filter((request) => request.method === "DELETE").length], [200, 3]);

    // --- Deleting an account while the relay is up ------------------------------------------------
    const second = await signIn("second@person.example", "web");
    const secondDeleted = await call("DELETE", "/v1/me", { token: second.token });
    same("delete, relay up: the relay is told at once and nothing waits", [secondDeleted.status, asked("DELETE", second.accountId).length, count("connect_erasures")], [200, 1, 0]);

    // --- The owner, acting on a request that came by mail -----------------------------------------
    const third = await signIn("third@person.example", "desktop");
    const byOwner = await call("POST", "/admin/rights", { raw: new URLSearchParams({ action: "delete", account: third.accountId, confirm: "DELETE" }).toString(), headers: { ...admin, "content-type": "application/x-www-form-urlencoded" } });
    same("owner delete: the relay is told as well", [byOwner.status < 400, count("users WHERE id = ?", third.accountId), asked("DELETE", third.accountId).length, count("connect_erasures")], [true, 0, 1, 0]);

    // --- What reaches the log ---------------------------------------------------------------------
    const log = service.log();
    expect("log: failures are noted by status only, and no account or secret is in the log", [person.accountId, second.accountId, third.accountId, RELAY_SECRET].every((mark) => !log.includes(mark)), log.split("\n").filter((line) => line.includes("connect_")).slice(0, 5));
  } finally {
    await service.stop();
    await relay.stop();
  }
}

// ================================================================================================
// The server only: settings that are half set, or hold a private key, stop it from starting.
// ================================================================================================
if (TARGET !== "worker") {
  const startError = async (vars) => {
    try {
      const service = await startServerService({ vars });
      await service.stop();
      return "started";
    } catch (cause) {
      return String(cause.message);
    }
  };
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  expect("settings: a relay address without its secret is refused", (await startError({ RELAY_ADMIN_URL: "https://relay.example" })).includes("RELAY_ADMIN_SECRET must be at least 32 characters"));
  expect("settings: a relay secret without its address is refused", (await startError({ RELAY_ADMIN_SECRET: RELAY_SECRET })).includes("RELAY_ADMIN_URL must start with"));
  expect("settings: a private key among the further public keys is refused", (await startError({ JWT_ADDITIONAL_PUBLIC_JWKS: JSON.stringify([privateKey.export({ format: "jwk" })]) })).includes("JWT_ADDITIONAL_PUBLIC_JWKS must be a JSON list of ES256 public keys"));
}

console.log(failures === 0 ? "\nall passed" : `\n${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
