// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
// Wrangler's HTTP proxy requires an undici dispatcher that Bun's fetch does not use.
// Connect directly to workerd through Miniflare's loopback listener instead.
import { convertV4MiniflareOptions, Miniflare, Log, LogLevel } from "miniflare";
import { unstable_getMiniflareWorkerOptions } from "wrangler";

const [host = "api.doedesk.com", port = "8787", state = ".wrangler/state", envFile] = process.argv.slice(2);
const { workerOptions, main } = unstable_getMiniflareWorkerOptions("wrangler.jsonc", undefined, {
  envFiles: envFile ? [envFile] : undefined,
});
const bundle = await Bun.build({ entrypoints: [main], target: "browser", external: ["cloudflare:*"] });
if (!bundle.success) throw new AggregateError(bundle.logs, "Worker build failed");
const site = host === "doedesk.com" || host === "www.doedesk.com";
const mf = new Miniflare(convertV4MiniflareOptions({
  workers: [{
    ...workerOptions,
    assets: site ? workerOptions.assets : undefined,
    modulesRules: undefined,
    modules: true,
    script: await bundle.outputs[0].text(),
  }],
  host: "127.0.0.1",
  port: Number(port),
  upstream: site ? "https://" + host : undefined,
  resourcePersistencePath: state + "/v3",
  unsafeTriggerHandlers: true,
  cf: false,
  log: new Log(LogLevel.INFO),
}));
console.log("Listening at", (await mf.ready).origin);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => {
  await mf.dispose();
  process.exit(0);
});
