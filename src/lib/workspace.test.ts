import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeFixture } from "../testing/fixtures.ts";
import { appRecipients, readDeliveryWorkspace } from "./workspace.ts";

function workspace(extra: Record<string, unknown>, app: Record<string, unknown> = {}): string {
  const { root } = makeFixture();
  writeFileSync(
    join(root, "delivery-workspace.json"),
    JSON.stringify({
      apps: { "archies-dog-walks": { name: "Archie", path: "../archies-dog-walks", ...app } },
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

describe("app notify", () => {
  it("defaults to no app recipients and adds no implicit app address", () => {
    const layout = readDeliveryWorkspace(workspace({ notify: ["games-workspace"] }));
    const app = layout?.config.apps["archies-dog-walks"];
    expect(app?.notify).toEqual([]);
    expect(appRecipients(layout!.config, app!)).toEqual(["games-workspace"]);
  });

  it("follows the top-level list with the app's, once each", () => {
    const layout = readDeliveryWorkspace(
      workspace(
        { notify: ["games-workspace", "archies-dog-walks/art"] },
        { notify: ["archies-dog-walks/tech", "games-workspace"] },
      ),
    );
    const app = layout!.config.apps["archies-dog-walks"]!;
    expect(app.notify).toEqual(["archies-dog-walks/tech", "games-workspace"]);
    expect(appRecipients(layout!.config, app)).toEqual([
      "games-workspace",
      "archies-dog-walks/art",
      "archies-dog-walks/tech",
    ]);
  });

  it("is empty with neither list", () => {
    const layout = readDeliveryWorkspace(workspace({}));
    expect(appRecipients(layout!.config, layout!.config.apps["archies-dog-walks"]!)).toEqual([]);
  });

  it.each([
    [{ notify: "archies-dog-walks/tech" }, "/apps/archies-dog-walks/notify: must be an array"],
    [{ notify: ["a", "a"] }, "/apps/archies-dog-walks/notify: must not contain duplicates"],
    [{ notify: ["ok", "Tech"] }, "/apps/archies-dog-walks/notify/1: must match"],
  ])("rejects %j", (app, issue) => {
    expect(() => readDeliveryWorkspace(workspace({}, app))).toThrow(issue);
  });
});
