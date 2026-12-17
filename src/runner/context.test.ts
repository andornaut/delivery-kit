import { readdirSync } from "node:fs";

import { expect, it } from "vitest";

import { makeGame, testContext } from "../testing/game.ts";

it("labels runner events with the configured app name and app identity", () => {
  const test = makeGame();
  const context = testContext(test, { events: "log" });
  context.events.open();
  context.events.emit("attempt", "1", "attempt detail");

  expect(context.lines[0]).toBe(
    `bus: Coordination Kit 20.0.0 messaging on; recipients ${test.game.id}`,
  );
  const line = context.lines.at(-1) ?? "";
  expect(line.startsWith("bus: event {")).toBe(true);
  const event = JSON.parse(line.slice("bus: event ".length)) as Record<string, unknown>;
  expect(event).toMatchObject({ appId: test.game.id, detail: "Archie bus: attempt detail" });
  expect(event).not.toHaveProperty("game");
  // A context without a shutdown signal queues the message and starts no send loop.
  expect(readdirSync(context.paths.outboxDir)).toHaveLength(1);
});
