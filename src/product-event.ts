// SPDX-License-Identifier: AGPL-3.0-or-later
// Keep this projection identical at the app queue and Cloud ingest boundaries.
const features = new Set([
  "thread.fork",
  "thread.merge_back",
  "thread.archive",
  "thread.snooze",
  "thread.pin",
  "thread.settle",
  "thread.pull_request.link",
  "thread.pull_request.watch",
  "thread.runtime_mode.set",
  "thread.interaction_mode.set",
  "guest_message.send",
  "guest_message.dismiss",
  "guest_share.close",
  "guest_share.create",
  "guest_share.join",
  "provider.switch",
  "checkpoint.rollback",
  "run.interrupt",
  "queue.steer",
  "queue.edit",
  "terminal.open",
  "preview.open",
  "device.open",
  "editor.open",
  "worktree.create",
  "git.stacked_action",
  "pull_request.action",
  "pull_request.review",
  "pull_request.comment",
  "scheduled_task.save",
  "scheduled_task.run_now",
  "agent_session.import",
  "project.clone",
  "repository.publish",
  "source_control.sign_in",
  "keybinding.customize",
]);

const member = (value: unknown, allowed: readonly string[]) =>
  typeof value === "string" && allowed.includes(value) ? value : undefined;
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000
    ? value
    : undefined;

export function productEvent(
  event: string,
  p: Readonly<Record<string, unknown>>,
  detailed: boolean,
): Record<string, unknown> | null {
  const provider =
    member(p.provider, ["claude", "claudeCode", "codex", "antigravity", "gemini", "other"]) ??
    "other";
  const terminalStatus = member(p.terminalStatus, [
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]);
  const duration = count(p.durationMs);
  switch (event) {
    case "server.boot.heartbeat":
    case "client.turn.requested":
      return {};
    case "provider.session":
      return { provider, outcome: member(p.outcome, ["connected", "failed"]) };
    case "document.processed":
      return {
        operation: member(p.operation, ["read", "mask", "seal"]),
        outcome: member(p.outcome, [
          "success",
          "unsupported",
          "tooLarge",
          "noText",
          "service",
          "failed",
        ]),
      };
    case "feature.used":
      return {
        feature: typeof p.feature === "string" && features.has(p.feature) ? p.feature : "other",
      };
    case "provider.request.completed":
      return {
        provider,
        terminalStatus,
        privacyMode: member(p.privacyMode, ["masked", "redacted", "unmasked"]),
        requestKind: p.requestKind === "user" ? "user" : "other",
        latency:
          duration === undefined
            ? member(p.latency, ["<5s", "5-30s", "30-120s", "120s+"])
            : duration < 5000
              ? "<5s"
              : duration < 30000
                ? "5-30s"
                : duration < 120000
                  ? "30-120s"
                  : "120s+",
      };
    case "provider.turn.completed": {
      if (!detailed) return null;
      const families = ["opus", "sonnet", "haiku", "gpt", "gemini", "other"];
      const model = typeof p.model === "string" ? p.model.toLowerCase() : "";
      return {
        provider,
        terminalStatus,
        durationMs: duration,
        modelFamily:
          member(p.modelFamily, families) ??
          families.find((name) => model.includes(name)) ??
          "other",
        effort: member(p.effort, [
          "none",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "ultrathink",
          "ultracode",
          "brutal",
        ]),
        inputTokens: count(p.inputTokens),
        outputTokens: count(p.outputTokens),
        reasoningTokens: count(p.reasoningTokens),
      };
    }
    default:
      return null;
  }
}
