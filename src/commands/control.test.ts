import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { readDeliveryControl } from "../state/control.ts";
import { fixtureApp, makeFixture } from "../testing/fixtures.ts";
import { controlReason, DEFAULT_RESUME_REASON } from "./control.ts";

const APP = "archies-dog-walks";

async function run(root: string, ...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    {
      cwd: root,
      env: {},
      err: (text) => (err += text),
      out: (text) => (out += text),
    },
    argv,
  );
  return { code, err, out };
}

function fixture() {
  const { repos, root } = makeFixture();
  const store = { dir: fixtureApp(root, repos[APP]).busDir };
  return { file: join(store.dir, "delivery-control.json"), root, store };
}

describe("pause and resume", () => {
  it("explicitly adopts missing control and prints only validated desired JSON", async () => {
    const test = fixture();
    expect(existsSync(test.file)).toBe(false);
    const result = await run(test.root, "pause", APP, "--reason", "operator request");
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
    expect(existsSync(join(test.store.dir, "runner.json"))).toBe(false);
    expect(result.out.trim().split("\n")).toHaveLength(1);
  });

  it("requires a pause reason, takes an optional resume reason and rejects the removed forms", async () => {
    const test = fixture();
    const missing = await run(test.root, "pause", APP);
    expect(missing).toMatchObject({ code: 2, out: "" });
    expect(missing.err).toContain("pause requires --reason");
    expect((await run(test.root, "pause", APP, "--reason", " ")).code).toBe(2);
    expect((await run(test.root, "pause", "--reason", "no app")).code).toBe(2);
    const removed = [
      ["control", "--app", APP, "--state", "paused", "--reason", "r", "--requester", "x"],
      ["pause", APP, "--reason", "r", "--requester", "x"],
      ["pause", "--app", APP, "--reason", "r"],
    ];
    for (const argv of removed) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(test.root, ...argv), argv.join(" ")).toMatchObject({ code: 2, out: "" });
    }
    expect(existsSync(test.file)).toBe(false);
    expect((await run(test.root, "resume", APP)).code).toBe(0);
    expect(readDeliveryControl(test.store).desired).toMatchObject({
      reason: DEFAULT_RESUME_REASON,
      state: "enabled",
    });
    expect((await run(test.root, "resume", APP, "--reason", "window open")).code).toBe(0);
    expect(readDeliveryControl(test.store).desired.reason).toBe("window open");
  });

  it("writes control in the root's .delivery-kit/apps/<id>/bus and nothing in the checkout", async () => {
    const { repos, root } = makeFixture();
    const bus = join(root, ".delivery-kit", "apps", APP, "bus");
    expect((await run(root, "pause", APP)).code).toBe(2);
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
    expect((await run(root, "pause", APP, "--reason", "hold")).code).toBe(0);
    expect(readDeliveryControl({ dir: bus }).desired).toMatchObject({
      requester: null,
      state: "paused",
    });
    expect(readdirSync(repos[APP]).sort()).toEqual([".git", "delivery-kit.json"]);
  });

  it("pauses and resumes an app whose delivery-kit.json and Git checkout cannot be loaded", async () => {
    const { repos, root } = makeFixture();
    const repo = repos[APP];
    writeFileSync(join(repo, "delivery-kit.json"), "{\n");
    rmSync(join(repo, ".git"), { force: true, recursive: true });
    const bus = { dir: join(root, ".delivery-kit", "apps", APP, "bus") };
    expect(await run(root, "pause", APP, "--reason", "config broken")).toMatchObject({
      code: 0,
      err: "",
    });
    expect(readDeliveryControl(bus).desired.state).toBe("paused");
    expect((await run(root, "resume", APP)).code).toBe(0);
    expect(readDeliveryControl(bus).desired.state).toBe("enabled");
  });

  it("increments revisions on explicit updates and refuses to overwrite a corrupt pause", async () => {
    const test = fixture();
    await run(test.root, "pause", APP, "--reason", "hold");
    const paused = readDeliveryControl(test.store);
    const enabled = await run(test.root, "resume", APP);
    expect(enabled.code).toBe(0);
    expect(JSON.parse(enabled.out)).toMatchObject({
      state: "enabled",
      revision: paused.desired.revision + 1,
    });
    const corrupt = '{"desired":{"state":"paused"}}\n';
    writeFileSync(test.file, corrupt);
    expect(await run(test.root, "resume", APP)).toMatchObject({ code: 1, out: "" });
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
