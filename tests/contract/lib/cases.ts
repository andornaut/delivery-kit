// Shared helpers for every contract file. Each case drives the built CLI (dist/cli.js).
import { afterEach, describe, it } from "vitest";

import { type AppOptions, Workspace } from "./workspace.ts";

export const suite = describe;

export const contract = it;

/**
 * The per-case real-time ceiling for cases that set one explicitly; the configured default is the
 * same. Condition waits are bounded separately (WAIT_CEILING_MS), so this only ends a hung case.
 */
export const CASE_TIMEOUT_MS = 600_000;

/** check's exit status for invalid configuration. */
export const EXIT_INVALID = 1;

/** run's exit status when another runner holds runner.lock or loop.lock. */
export const EXIT_REFUSED = 3;

/** A fresh workspace per case, removed afterwards. */
export function workspaces(): (options?: AppOptions) => Workspace {
  const created: Workspace[] = [];
  afterEach(() => {
    for (const ws of created.splice(0)) ws.cleanup();
  });
  return (options) => {
    const ws = new Workspace(options);
    created.push(ws);
    return ws;
  };
}
