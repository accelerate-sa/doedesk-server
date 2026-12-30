// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import type { SignedIn } from "./accounts.ts";
import { extension } from "./extension.ts";
import { ApiError, type Env } from "./http.ts";
import { meterQuietly, MONTHLY_DETECT_CHARACTERS, MONTHLY_OCR_PAGES, quotaExceeded, readUsage } from "./usage.ts";

// Check on joining, not on every poll. Recheck on submission because the allowance can change.
export async function requireAllowance(env: Env, account: SignedIn, kind: "detect" | "ocr", characters: number) {
  const shared = await extension().allowance?.(env, account, kind);
  let refusal = shared?.refusal;
  if (shared == null) {
    const usage = await readUsage(env, account.userId);
    if (kind === "ocr" ? usage.ocrPages >= MONTHLY_OCR_PAGES : usage.detectCharacters + characters > MONTHLY_DETECT_CHARACTERS) {
      refusal = quotaExceeded();
    }
  }
  if (refusal) {
    await meterQuietly(env, account, kind === "ocr" ? { ocr_refused: 1 } : { detect_refused: 1 });
    throw refusal;
  }
}

export interface Limits {
  jobs: number;
  perAccount: number;
  characters?: number;
}

interface Job {
  account: string;
  started: number;
  characters: number;
  resultId?: string;
  pages?: number;
}

interface Ticket {
  id: string;
  account: string;
  characters: number;
  joined: number;
  expires: number;
  reservation?: Job;
}

const WINDOW_MS = 15 * 60_000;
const LEASE_MS = 10 * 60_000; // The desktop stops polling after ten minutes.
type Outcome = "success" | "busy" | "timeout" | "failed" | "expired";
interface Sample {
  at: number;
  outcome: Outcome;
  elapsed: number;
  small: boolean;
}

const percentile = (samples: Sample[]) => {
  const sorted = samples.map((s) => s.elapsed).sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null;
};

// One Bun process owns the two engines. Admission is synchronous; we never queue payloads.
export class ProcessingLane {
  private readonly jobs = new Set<Job>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly accounts = new Set<string>();
  private smallGrants = 0;
  private readonly samples: Sample[] = [];
  private readonly limits: Limits;
  private readonly now: () => number;

  constructor(limits: Limits, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  private record(outcome: Outcome, job?: Job) {
    const at = this.now();
    this.samples.push({
      at, outcome,
      elapsed: job ? Math.max(0, at - job.started) : 0,
      small: job !== undefined && (this.limits.characters ? job.characters <= 500 : job.pages === 1),
    });
    if (this.samples.length > 512) this.samples.shift();
  }

  refuseUpload() {
    this.record("busy");
  }

  private remove(ticket: Ticket) {
    this.tickets.delete(ticket.id);
    if (ticket.reservation) this.jobs.delete(ticket.reservation);
    if (![...this.tickets.values()].some((t) => t.account === ticket.account && !t.reservation)) {
      this.accounts.delete(ticket.account);
    }
  }

  private pump() {
    const now = this.now();
    for (const ticket of this.tickets.values()) {
      if (ticket.expires <= now) this.remove(ticket);
    }
    this.expire();
    while (this.jobs.size < this.limits.jobs && this.accounts.size) {
      const jobs = [...this.jobs];
      const eligible = [...this.accounts].filter((account) =>
        jobs.filter((job) => job.account === account).length < this.limits.perAccount);
      if (!eligible.length) return;
      const waiting = [...this.tickets.values()].filter((t) => !t.reservation);
      // Rotate within each class. Drain for the oldest large batch after three short checks,
      // even if more short checks would fit the remaining character budget.
      const first = (small: boolean) => {
        const heads = new Map<string, Ticket>();
        for (const t of waiting) {
          if ((t.characters <= 500) === small && !heads.has(t.account)) heads.set(t.account, t);
        }
        for (const account of eligible) {
          const head = heads.get(account);
          if (head) return head;
        }
        return undefined;
      };
      const large = this.limits.characters === undefined ? undefined : first(false);
      const next = large && this.smallGrants >= 3 ? large : first(true) ?? large;
      if (!next || !this.fits(next.characters)) return;
      this.smallGrants = next === large || !large ? 0 : this.smallGrants + 1;
      this.accounts.delete(next.account);
      if (waiting.some((t) => t !== next && t.account === next.account)) this.accounts.add(next.account);
      next.reservation = { account: next.account, characters: next.characters, started: now };
      next.expires = now + 15_000;
      this.jobs.add(next.reservation);
    }
  }

  private fits(characters: number) {
    return this.jobs.size < this.limits.jobs && (!this.jobs.size || this.limits.characters === undefined ||
      [...this.jobs].reduce((total, job) => total + job.characters, characters) <= this.limits.characters);
  }

  reserve(account: string, characters: number, id?: string, cancel = false) {
    this.pump();
    let ticket = id ? this.tickets.get(id) : undefined;
    if (id !== undefined && (!ticket || ticket.account !== account || ticket.characters !== characters)) {
      return { state: "expired" };
    }
    if (cancel) {
      if (ticket) this.remove(ticket);
      this.pump();
      return { state: "cancelled" };
    }
    if (!ticket) {
      if (this.tickets.size >= 512 || [...this.tickets.values()].filter((t) => t.account === account).length >= 16) {
        return { state: "full" };
      }
      ticket = { id: crypto.randomUUID(), account, characters, joined: this.now(), expires: 0 };
      this.tickets.set(ticket.id, ticket);
      this.accounts.add(account);
    }
    // A polling client renews a place, never a granted slot.
    if (!ticket.reservation) ticket.expires = this.now() + 12_000;
    this.pump();
    return { state: ticket.reservation ? "ready" : "waiting", ticket: ticket.id };
  }

  private expire() {
    const cutoff = this.now() - LEASE_MS;
    for (const job of this.jobs) {
      if (job.resultId && job.started <= cutoff) {
        this.jobs.delete(job);
        this.record("expired");
      }
    }
  }

  async restoreOcr(db: Env["DB"]) {
    // Reuse the ownership rows that already outlive a restart. Never fetch the document.
    const pending = await db.prepare(
      "SELECT result_id, user_id, created_at FROM ocr_operations WHERE metered_at IS NULL AND created_at > ?",
    ).bind(new Date(this.now() - LEASE_MS).toISOString()).all<{ result_id: string; user_id: string; created_at: string }>();
    for (const row of pending.results) {
      this.jobs.add({ account: row.user_id, resultId: row.result_id, started: Date.parse(row.created_at), characters: 0 });
    }
  }

  finishOcr(resultId: string, outcome: "success" | "failed", pages?: number) {
    this.pump();
    for (const job of this.jobs) {
      if (job.resultId !== resultId) continue;
      this.jobs.delete(job);
      job.pages = pages;
      this.record(outcome, job);
      this.pump();
      return;
    }
  }

  async run(account: string, characters: number, process: (job: Job) => Promise<Response>, id?: string | null): Promise<Response> {
    this.pump();
    const ticket = id ? this.tickets.get(id) : undefined;
    const leased = ticket?.reservation && ticket.account === account && ticket.characters === characters;
    const own = [...this.jobs].filter((job) => job.account === account).length;
    // A legacy caller may fill spare space, but cannot indefinitely postpone a large grant.
    const largeWaiting = [...this.tickets.values()].some((t) => !t.reservation && t.characters > 500 &&
      [...this.jobs].filter((job) => job.account === t.account).length < this.limits.perAccount);
    const draining = largeWaiting && this.smallGrants >= 3;
    if (leased) this.remove(ticket);
    else if (id != null || draining || own >= this.limits.perAccount || !this.fits(characters)) {
      this.record("busy");
      if (this.limits.characters !== undefined) {
        throw new ApiError(503, "detector_busy", "The detection engine is busy. Try again in a moment.", { retryAfterSeconds: 2 });
      }
      throw new ApiError(503, "reader_busy", "The document reader is busy. Try again in a moment.", { retryAfterSeconds: 5 });
    }
    if (!leased && largeWaiting) this.smallGrants++;
    const job: Job = { account, started: this.now(), characters };
    this.jobs.add(job);
    let status = 500;
    try {
      const result = await process(job);
      status = result.status;
      return result;
    } catch (error) {
      if (error instanceof ApiError) status = error.status;
      throw error;
    } finally {
      // A 202 transfers ownership to the result poller. No client connection is held open.
      if (!job.resultId) {
        this.jobs.delete(job);
        if (status === 429 || status === 503) this.record("busy");
        else if (status === 504) this.record("timeout");
        else if (status >= 500 || status === 422) this.record("failed");
        else if (status >= 200 && status < 300) this.record("success", job);
        this.pump();
      }
    }
  }

  snapshot() {
    this.pump();
    const now = this.now();
    while (this.samples[0] && this.samples[0].at <= now - WINDOW_MS) this.samples.shift();
    const recent = this.samples;
    const successful = recent.filter((s) => s.outcome === "success");
    const small = successful.filter((s) => s.small);
    const count = (outcome: Outcome) => recent.filter((s) => s.outcome === outcome).length;
    const busy = count("busy"), timeouts = count("timeout"), expired = count("expired");
    const smallP95Ms = percentile(small);
    const jobs = [...this.jobs];
    // A completely stuck reader may produce too few outcomes for a percentile.
    const stalled = jobs.length >= this.limits.jobs && jobs.every((job) => now - job.started >= 120_000);
    const waiting = [...this.tickets.values()].filter((t) => !t.reservation);
    const waitSeconds = Math.floor(Math.max(0, ...waiting.map((t) => now - t.joined)) / 1000);
    // Keep short bursts on the dashboard without paging for a single batch.
    const slowMs = this.limits.characters ? 2000 : 15000;
    const lastFive = recent.filter((sample) => now - sample.at < 300_000);
    const signals = lastFive.filter((s) => s.outcome === "busy" || s.outcome === "timeout" ||
      (s.outcome === "success" && s.small && s.elapsed >= slowMs));
    const first = signals[0], last = signals.at(-1);
    const sustained = signals.length >= 3 && first !== undefined && last !== undefined && last.at - first.at >= 120_000;
    const needsAttention = stalled || waitSeconds >= 30 || sustained ||
      lastFive.filter((s) => s.outcome === "busy").length >= 20 ||
      lastFive.filter((s) => s.outcome === "timeout").length >= 3;
    const pressured = waitSeconds >= 30 || stalled || (recent.length >= 20 && (busy + timeouts) * 100 >= recent.length)
      || (small.length >= 20 && smallP95Ms !== null && smallP95Ms >= slowMs);
    return {
      limit: this.limits.jobs, perAccount: Math.min(this.limits.perAccount, this.limits.jobs),
      waiting: waiting.length, reserved: this.tickets.size - waiting.length, waitSeconds,
      active: jobs.length, awaitingResult: jobs.filter((job) => job.resultId).length,
      oldestSeconds: Math.floor(Math.max(0, ...jobs.map((job) => now - job.started)) / 1000),
      ...(this.limits.characters ? {
        characters: jobs.reduce((n, job) => n + job.characters, 0), characterBudget: this.limits.characters,
      } : {}),
      completed: successful.length, p95Ms: percentile(successful), smallCompleted: small.length, smallP95Ms,
      busy, timeouts, expired, failed: count("failed"), stalled, pressured, needsAttention,
    };
  }
}

export type Capacity = { detection: ProcessingLane; ocr: ProcessingLane };

export const admitted = (
  lane: ProcessingLane | undefined,
  account: string,
  characters: number,
  process: (job: Pick<Job, "resultId" | "pages">) => Promise<Response>,
  ticket?: string | null,
): Promise<Response> => lane ? lane.run(account, characters, process, ticket) : process({});
