import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeFixture } from "../testing/fixtures.ts";
import { readDeliveryWorkspace } from "./workspace.ts";

function workspace(extra: Record<string, unknown>): string {
  const { root } = makeFixture();
  writeFileSync(
    join(root, "delivery-workspace.json"),
    JSON.stringify({
      apps: { "archies-dog-walks": { name: "Archie", path: "../archies-dog-walks" } },
      appStateRoot: "var",
      schema: 1,
      timezone: "UTC",
      ...extra,
    }),
  );
  return root;
}

describe("notify", () => {
  it("defaults to no workspace recipients", () => {
    expect(readDeliveryWorkspace(workspace({}))?.config.notify).toEqual([]);
  });

  it("accepts app and role addresses", () => {
    const notify = ["games-workspace", "games-workspace/game-coordinator"];
    expect(readDeliveryWorkspace(workspace({ notify }))?.config.notify).toEqual(notify);
  });

  it.each([
    [{ notify: "games-workspace" }, "/notify: must be an array"],
    [{ notify: ["games-workspace", "games-workspace"] }, "/notify: must not contain duplicates"],
    [{ notify: ["Games"] }, "/notify/0: must match"],
    [{ notify: ["a/b/c"] }, "/notify/0: must match"],
    [{ notify: ["ok", "a.b"] }, "/notify/1: must match"],
    [{ notify: [""] }, "/notify/0: must be a non-empty string"],
  ])("rejects %j", (extra, issue) => {
    expect(() => readDeliveryWorkspace(workspace(extra))).toThrow(issue);
  });
});
