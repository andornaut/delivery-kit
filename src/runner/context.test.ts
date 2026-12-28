import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import { pendingMessages } from "../state/outbox.ts";
import { makeProject, testContext } from "../testing/project.ts";

it("logs an event as one line and queues its message", () => {
  const test = makeProject();
  const context = testContext(test, { events: "log" });
  context.events.open();
  context.events.emit("fetch_blocked", "1", "attempt detail", { log: { cause: "down" } });

  expect(context.lines).toEqual([
    "warning remote branch unreadable: down; the next delivery tries again (fetch_blocked)",
  ]);
  // A context without a shutdown signal queues the message and starts no send loop.
  const [message, ...others] = pendingMessages(context.paths);
  expect(others).toEqual([]);
  expect(readFileSync(message!.file, "utf8")).toContain("\nattempt detail\n");
});
