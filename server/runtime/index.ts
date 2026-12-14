// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import type { Runtime } from "./types.ts";

export type { RunningServer, Runtime, ServeOptions } from "./types.ts";

export const loadRuntime = async (): Promise<Runtime> => (await import("./bun.ts")).runtime;
