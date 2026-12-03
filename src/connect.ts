// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
/**
 * DoeDesk Connect's relay, as this service sees it.
 *
 * DoeDesk Connect lets a person's own devices find and reach their computer. Its relay is another
 * service with a database of its own: which computers and devices an account has linked. It knows
 * an account by the identifier in the tokens this service signs for it (auth.ts, `sub`).
 *
 * This service tells the relay two things, both on the relay's `/internal` routes and both with
 * the shared secret as a bearer token:
 *
 *   DELETE {RELAY_ADMIN_URL}/internal/accounts/{accountId}
 *     The account was deleted here: erase everything held for it. Any 2xx means the relay has
 *     taken the erasure on, including for an account it never knew. It is asked again until it
 *     says so, so it must be safe to ask twice.
 *
 *   GET {RELAY_ADMIN_URL}/internal/accounts/{accountId}/export
 *     For the person's copy of their data: everything the relay holds about the account, as one
 *     JSON object, with no secret in it (no token, key or credential).
 *
 * An erasure must not depend on the relay answering at that moment, and must not be lost when it
 * does not. So the account's identifier is written to `connect_erasures` in the same step that
 * deletes the account, and removed when the relay confirms. It is sent at once, and again by the
 * nightly job for as long as it waits.
 *
 * Until `RELAY_ADMIN_URL` is set there is no relay: nothing is written, sent or asked.
 */
import type { Env } from "./http.ts";
import { isFrozen } from "./maintenance.ts";

/** How long one request to the relay may take. */
const REQUEST_TIMEOUT_MS = 5_000;
/** After this many failures in a row the relay counts as down, and the rest wait for the next run. */
const FAILURES_BEFORE_GIVING_UP = 3;
/** The largest answer taken into a person's copy of their data. */
const MAX_EXPORT_BYTES = 1024 * 1024;

interface Relay {
  readonly url: string;
  readonly secret: string;
}

const relayOf = (env: Env): Relay | null => {
  const url = (env.RELAY_ADMIN_URL ?? "").trim().replace(/\/+$/, "");
  const secret = (env.RELAY_ADMIN_SECRET ?? "").trim();
  return url === "" || secret === "" ? null : { url, secret };
};

const ask = (relay: Relay, method: "DELETE" | "GET", path: string): Promise<Response> =>
  fetch(`${relay.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${relay.secret}`, accept: "application/json" },
    // The secret goes to the address that was set and nowhere a redirect points.
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

/**
 * For the batch that deletes the given accounts: notes each one that exists as waiting to be
 * erased at the relay. `marks` is one `?` per identifier. Nothing, without a relay.
 */
export const connectErasureStatements = (env: Env, accountIds: ReadonlyArray<string>, marks: string, requestedAt: string): Array<D1PreparedStatement> =>
  relayOf(env) === null
    ? []
    : [env.DB.prepare(`INSERT OR IGNORE INTO connect_erasures (account_id, requested_at) SELECT id, ? FROM users WHERE id IN (${marks})`).bind(requestedAt, ...accountIds)];

/**
 * Asks the relay to erase the accounts that are waiting, oldest attempts first, and forgets each
 * one it confirms. Never throws: what could not be sent waits. `waiting` is how many still do.
 */
export const deliverConnectErasures = async (env: Env, limit: number): Promise<{ readonly delivered: number; readonly waiting: number }> => {
  const relay = relayOf(env);
  let delivered = 0;
  try {
    // While frozen for a move nothing may be written, so nothing could be marked as done.
    if (relay !== null && !isFrozen(env)) {
      const due = await env.DB.prepare("SELECT account_id FROM connect_erasures ORDER BY attempts, requested_at LIMIT ?").bind(limit).all<{ account_id: string }>();
      let failuresInARow = 0;
      for (const { account_id: accountId } of due.results) {
        const status = await ask(relay, "DELETE", `/internal/accounts/${encodeURIComponent(accountId)}`).then(
          async (response) => {
            await response.body?.cancel();
            return response.status;
          },
          () => 0,
        );
        if (status >= 200 && status < 300) {
          await env.DB.prepare("DELETE FROM connect_erasures WHERE account_id = ?").bind(accountId).run();
          delivered += 1;
          failuresInARow = 0;
          continue;
        }
        // The status only: never the account.
        console.error("connect_erasure_failed", status === 0 ? "unreachable" : status);
        await env.DB.prepare("UPDATE connect_erasures SET attempts = attempts + 1, last_attempt_at = ? WHERE account_id = ?").bind(new Date().toISOString(), accountId).run();
        failuresInARow += 1;
        if (failuresInARow >= FAILURES_BEFORE_GIVING_UP) break;
      }
    }
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM connect_erasures").first<{ n: number }>();
    return { delivered, waiting: left?.n ?? 0 };
  } catch (cause) {
    console.error("connect_erasure_failed", cause instanceof Error ? cause.name : "error");
    return { delivered, waiting: -1 };
  }
};

/**
 * What the relay holds about an account, for the person's copy of their data. Nothing, without a
 * relay. When the relay cannot be asked the copy says so, and how to get that part.
 */
export const connectRecords = async (env: Env, accountId: string): Promise<{ readonly doedeskConnect?: Record<string, unknown> }> => {
  const relay = relayOf(env);
  if (relay === null) return {};
  const about = "DoeDesk Connect: the computers and devices this account has linked for remote access.";
  try {
    const response = await ask(relay, "GET", `/internal/accounts/${encodeURIComponent(accountId)}/export`);
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(String(response.status));
    }
    const text = await response.text();
    const records = text.length > MAX_EXPORT_BYTES ? null : (JSON.parse(text) as unknown);
    if (records === null || typeof records !== "object" || Array.isArray(records)) throw new Error("not an object");
    return { doedeskConnect: { about, status: "included", records } };
  } catch (cause) {
    console.error("connect_export_failed", cause instanceof Error && /^\d{3}$/.test(cause.message) ? cause.message : "unreachable");
    return {
      doedeskConnect: {
        about,
        status: "unavailable",
        how: "DoeDesk Connect could not be asked just now. Ask for your copy again later, or write to privacy@doedesk.com.",
      },
    };
  }
};
