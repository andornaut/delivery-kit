import { readdirSync } from "node:fs";

import { expect, it } from "vitest";

import { makeApp, TEST_KIT, testContext } from "../testing/app.ts";

it("labels runner events with the Coordination Kit app name and app identity", () => {
  const test = makeApp();
  const context = testContext(test, { events: "log" });
  context.events.open();
  context.events.emit("blocked-fetch", "1", "attempt detail");

  expect(context.lines[0]).toBe(
    `bus: Coordination Kit ${TEST_KIT.version} messaging on; failures go to ${test.app.id}`,
  );
  const line = context.lines.at(-1) ?? "";
  expect(line.startsWith("bus: event {")).toBe(true);
  const event = JSON.parse(line.slice("bus: event ".length)) as Record<string, unknown>;
  expect(event).toMatchObject({ appId: test.app.id, detail: "Archie bus: attempt detail" });
  // A context without a shutdown signal queues the message and starts no send loop.
  expect(readdirSync(context.paths.outboxDir)).toHaveLength(1);
});
