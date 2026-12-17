import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { readDeliveryControl } from "../state/control.ts";
import { makeFixture, writeFixtureJson } from "../testing/fixtures.ts";
import { controlReason, DEFAULT_RESUME_REASON } from "./control.ts";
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

describe("pause and resume", () => {
  it("explicitly adopts missing control and prints only validated desired JSON", async () => {
    const test = fixture();
    expect(existsSync(test.file)).toBe(false);
    const result = await run(test.root, "pause", GAME, "--reason", "operator request");
    expect(result).toMatchObject({ code: 0, err: "" });
    const record = readDeliveryControl(test.store);
    expect(JSON.parse(result.out)).toEqual(record.desired);
    expect(record.desired).toMatchObject({
      reason: "operator request",
      requester: null,
      state: "paused",
    });
    expect(record.observed).toBeNull();
    expect(record.activities).toEqual({});
    expect(existsSync(join(test.store.dir, "runner.lock"))).toBe(false);
    expect(existsSync(join(test.store.dir, "runner.identity.json"))).toBe(false);
    expect(result.out.trim().split("\n")).toHaveLength(1);
  });

  it("requires a pause reason, takes an optional resume reason and rejects the removed forms", async () => {
    const test = fixture();
    const missing = await run(test.root, "pause", GAME);
    expect(missing).toMatchObject({ code: 2, out: "" });
    expect(missing.err).toContain("pause requires --reason");
    expect((await run(test.root, "pause", GAME, "--reason", " ")).code).toBe(2);
    expect((await run(test.root, "pause", "--reason", "no app")).code).toBe(2);
    const removed = [
      ["control", "--app", GAME, "--state", "paused", "--reason", "r", "--requester", "x"],
      ["pause", GAME, "--reason", "r", "--requester", "x"],
      ["pause", "--app", GAME, "--reason", "r"],
    ];
    for (const argv of removed) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(test.root, ...argv), argv.join(" ")).toMatchObject({ code: 2, out: "" });
    }
    expect(existsSync(test.file)).toBe(false);
    expect((await run(test.root, "resume", GAME)).code).toBe(0);
    expect(readDeliveryControl(test.store).desired).toMatchObject({
      reason: DEFAULT_RESUME_REASON,
      state: "enabled",
    });
    expect((await run(test.root, "resume", GAME, "--reason", "window open")).code).toBe(0);
    expect(readDeliveryControl(test.store).desired.reason).toBe("window open");
  });

  it("writes single-app control under the default state root", async () => {
    const root = join(makeFixture().base, GAME);
    writeFixtureJson(join(root, "delivery-workspace.json"), {
      schema: 1,
      timezone: "UTC",
      apps: { [GAME]: { name: "Archie", path: "." } },
    });
    expect((await run(root, "pause")).code).toBe(2);
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
    expect((await run(root, "pause", GAME, "--reason", "hold")).code).toBe(0);
    expect(
      readDeliveryControl({ dir: join(root, ".delivery-kit", "apps", GAME, "bus") }).desired,
    ).toMatchObject({ requester: null, state: "paused" });
  });

  it("increments revisions on explicit updates and refuses to overwrite a corrupt pause", async () => {
    const test = fixture();
    await run(test.root, "pause", GAME, "--reason", "hold");
    const paused = readDeliveryControl(test.store);
    const enabled = await run(test.root, "resume", GAME);
    expect(enabled.code).toBe(0);
    expect(JSON.parse(enabled.out)).toMatchObject({
      state: "enabled",
      revision: paused.desired.revision + 1,
    });
    const corrupt = '{"desired":{"state":"paused"}}\n';
    writeFileSync(test.file, corrupt);
    expect(await run(test.root, "resume", GAME)).toMatchObject({ code: 1, out: "" });
    expect(readFileSync(test.file, "utf8")).toBe(corrupt);
  });
});

describe("controlReason", () => {
  it("accepts 1 to 4096 characters that are not blank", () => {
    expect(controlReason("release window")).toBe("release window");
    expect(controlReason("r".repeat(4096))).toBeDefined();
    for (const value of [" ", "", "r".repeat(4097), true, undefined]) {
      expect(controlReason(value), String(value)).toBeUndefined();
    }
  });
});
