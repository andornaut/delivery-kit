import { readdirSync } from "node:fs";

import { expect, it } from "vitest";

import { makeProject, TEST_KIT, testContext } from "../testing/project.ts";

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
