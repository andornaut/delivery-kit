import { existsSync } from "node:fs";

import { expect, it } from "vitest";

import { makeGame, testContext } from "../testing/game.ts";

it("labels runner events with the workspace app name and app identity", () => {
  const test = makeGame();
  const context = testContext(test, { events: "log" });
  context.events.open();
  context.events.emit("attempt", "1", "attempt detail");

  expect(context.lines[0]).toBe(
    "bus: Coordination Kit messaging off (coordination-kit.json absent); events are logged only",
  );
  const line = context.lines.at(-1) ?? "";
  expect(line.startsWith("bus: event not sent: {")).toBe(true);
  const event = JSON.parse(line.slice("bus: event not sent: ".length)) as Record<string, unknown>;
  expect(event).toMatchObject({ appId: test.game.id, detail: "Archie bus: attempt detail" });
  expect(event).not.toHaveProperty("game");
  expect(existsSync(context.paths.outboxDir)).toBe(false);
});
