import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { readDeliveryControl } from "../state/control.ts";
import { makeFixture, writeFixtureJson } from "../testing/fixtures.ts";
import { controlInput } from "./control.ts";
import { appLayout, loadLayout } from "./game.ts";

const GAME = "archies-dog-walks";

async function run(root: string, ...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    {
      cwd: "/nonexistent",
      env: {},
      err: (text) => (err += text),
      out: (text) => (out += text),
    },
    ["--root", root, ...argv],
  );
  return { code, err, out };
}

function fixture() {
  const { root } = makeFixture();
  const store = { dir: appLayout(loadLayout(root), GAME).busDir };
  return { file: join(store.dir, "delivery-control.json"), root, store };
}

function args(state = "paused", requester = "game-coordinator"): string[] {
  return [
    "control",
    "--app",
    GAME,
    "--state",
    state,
    "--reason",
    "operator request",
    "--requester",
    requester,
  ];
}

describe("control command", () => {
  it("explicitly adopts missing control and prints only validated desired JSON", async () => {
    const test = fixture();
    expect(existsSync(test.file)).toBe(false);
    const result = await run(test.root, ...args());
    expect(result).toMatchObject({ code: 0, err: "" });
    const record = readDeliveryControl(test.store);
    expect(JSON.parse(result.out)).toEqual(record.desired);
    expect(record.desired).toMatchObject({
      state: "paused",
      requester: "game-coordinator",
      reason: "operator request",
    });
    expect(record.observed).toBeNull();
    expect(record.activities).toEqual({});
    expect(existsSync(join(test.store.dir, "runner.lock"))).toBe(false);
    expect(existsSync(join(test.store.dir, "runner.identity.json"))).toBe(false);
    expect(result.out.trim().split("\n")).toHaveLength(1);
  });

  it("requires an explicit requester and records it as given", async () => {
    const test = fixture();
    const missing = await run(test.root, ...args().slice(0, -2));
    expect(missing).toMatchObject({ code: 2, out: "" });
    expect(missing.err).toContain("control requires --requester");
    expect((await run(test.root, ...args("paused", " "))).code).toBe(2);
    expect(existsSync(test.file)).toBe(false);
    expect((await run(test.root, ...args("enabled", "archies-dog-walks/tech"))).code).toBe(0);
    expect(readDeliveryControl(test.store).desired.requester).toBe("archies-dog-walks/tech");
  });

  it("writes single-app control under the default state root", async () => {
    const root = join(makeFixture().base, GAME);
    writeFixtureJson(join(root, "delivery-workspace.json"), {
      schema: 1,
      timezone: "UTC",
      apps: { [GAME]: { name: "Archie", path: "." } },
    });
    expect((await run(root, ...args().slice(0, -2))).code).toBe(2);
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
    expect((await run(root, ...args("paused", "owner"))).code).toBe(0);
    expect(
      readDeliveryControl({ dir: join(root, ".delivery-kit", "apps", GAME, "bus") }).desired,
    ).toMatchObject({ requester: "owner", state: "paused" });
  });

  it("increments revisions on explicit updates and refuses to overwrite a corrupt pause", async () => {
    const test = fixture();
    await run(test.root, ...args());
    const paused = readDeliveryControl(test.store);
    const enabled = await run(test.root, ...args("enabled", "game-coordinator"));
    expect(enabled.code).toBe(0);
    expect(JSON.parse(enabled.out)).toMatchObject({
      state: "enabled",
      revision: paused.desired.revision + 1,
    });
    const corrupt = '{"desired":{"state":"paused"}}\n';
    writeFileSync(test.file, corrupt);
    expect(await run(test.root, ...args("enabled"))).toMatchObject({ code: 1, out: "" });
    expect(readFileSync(test.file, "utf8")).toBe(corrupt);
  });
});

describe("controlInput", () => {
  const valid = { reason: "release window", requester: "game-coordinator", state: "paused" };

  it("accepts an enabled or paused state with a reason and a requester", () => {
    expect(controlInput(valid)).toEqual(valid);
    expect(controlInput({ ...valid, state: "enabled" })?.state).toBe("enabled");
    expect(controlInput({ ...valid, reason: "r".repeat(4096) })).toBeDefined();
  });

  it.each([
    { state: "stopped" },
    { state: undefined },
    { reason: " " },
    { reason: "r".repeat(4097) },
    { reason: true },
    { requester: "" },
    { requester: true },
  ])("refuses %j", (change) => {
    expect(controlInput({ ...valid, ...change })).toBeUndefined();
  });
});
