import { readdirSync } from "node:fs";

import { expect, it, vi } from "vitest";

import { makeProject, TEST_KIT, testContext } from "../testing/project.ts";
import { fileLog } from "./context.ts";

it("prints a log line to stderr when the log cannot be written", () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    // Every write to /dev/full fails as on a full disk.
    fileLog("/dev/full")("bus: a line");
    expect(stderr.mock.calls).toEqual([[expect.stringMatching(/ENOSPC.*: bus: a line$/u)]]);
  } finally {
    stderr.mockRestore();
  }
});

it("logs an event with its project ID and exact detail, and queues its message", () => {
  const test = makeProject();
  const context = testContext(test, { events: "log" });
  context.events.open();
  context.events.emit("fetch_blocked", "1", "attempt detail");

  expect(context.lines[0]).toBe(
    `bus: Coordination Kit ${TEST_KIT.version} messaging on; failures go to ${test.project.id}`,
  );
  const line = context.lines.at(-1) ?? "";
  expect(line.startsWith("bus: event {")).toBe(true);
  const event = JSON.parse(line.slice("bus: event ".length)) as Record<string, unknown>;
  expect(event).toMatchObject({ projectId: test.project.id, detail: "attempt detail" });
  // A context without a shutdown signal queues the message and starts no send loop.
  expect(readdirSync(context.paths.outboxDir)).toHaveLength(1);
});
