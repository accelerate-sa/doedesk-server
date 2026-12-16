// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import { ApiError, type Env } from "./http.ts";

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
    this.expire();
    for (const job of this.jobs) {
      if (job.resultId !== resultId) continue;
      this.jobs.delete(job);
      job.pages = pages;
      this.record(outcome, job);
      return;
    }
  }

  async run(account: string, characters: number, process: (job: Job) => Promise<Response>): Promise<Response> {
    this.expire();
    let own = 0;
    let total = characters;
    for (const job of this.jobs) {
      if (job.account === account) own++;
      total += job.characters;
    }
    // An otherwise valid large batch can run alone, even above the shared character budget.
    const overBudget = this.limits.characters !== undefined && this.jobs.size > 0 && total > this.limits.characters;
    if (this.jobs.size >= this.limits.jobs || own >= this.limits.perAccount || overBudget) {
      this.record("busy");
      if (this.limits.characters !== undefined) {
        throw new ApiError(503, "detector_busy", "The detection engine is busy. Try again in a moment.", { retryAfterSeconds: 2 });
      }
      throw new ApiError(503, "reader_busy", "The document reader is busy. Try again in a moment.", { retryAfterSeconds: 5 });
    }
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
      }
    }
  }

  snapshot() {
    this.expire();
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
    const pressured = stalled || (recent.length >= 20 && (busy + timeouts) * 100 >= recent.length)
      || (small.length >= 20 && smallP95Ms !== null && smallP95Ms >= (this.limits.characters ? 2000 : 15000));
    return {
      limit: this.limits.jobs, perAccount: Math.min(this.limits.perAccount, this.limits.jobs),
      active: jobs.length, awaitingResult: jobs.filter((job) => job.resultId).length,
      oldestSeconds: Math.floor(Math.max(0, ...jobs.map((job) => now - job.started)) / 1000),
      ...(this.limits.characters ? {
        characters: jobs.reduce((n, job) => n + job.characters, 0), characterBudget: this.limits.characters,
      } : {}),
      completed: successful.length, p95Ms: percentile(successful), smallCompleted: small.length, smallP95Ms,
      busy, timeouts, expired, failed: count("failed"), stalled, pressured,
    };
  }
}

export type Capacity = { detection: ProcessingLane; ocr: ProcessingLane };

export const admitted = (
  lane: ProcessingLane | undefined,
  account: string,
  characters: number,
  process: (job: Pick<Job, "resultId" | "pages">) => Promise<Response>,
): Promise<Response> => lane ? lane.run(account, characters, process) : process({});
