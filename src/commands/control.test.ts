import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { isControlReason } from "../lib/values.ts";
import { readDeliveryControl } from "../state/control.ts";
import { runAt as run } from "../testing/cli.ts";
import { fixtureProject, makeFixture } from "../testing/fixtures.ts";
import { DEFAULT_RESUME_REASON } from "./control.ts";

const PROJECT = "archies-dog-walks";

function fixture() {
  const { repos, workspace } = makeFixture();
  const store = { dir: fixtureProject(workspace, repos[PROJECT]).busDir };
  return { file: join(store.dir, "delivery-control.json"), workspace, store };
}

describe("delivery pause and resume", () => {
  it("explicitly adopts missing control and prints only validated desired JSON", async () => {
    const test = fixture();
    expect(existsSync(test.file)).toBe(false);
    const result = await run(
      test.workspace,
      "delivery",
      "pause",
      PROJECT,
      "--reason",
      "operator request",
    );
    expect(result).toMatchObject({ code: 0, err: "" });
    const record = readDeliveryControl(test.store);
    expect(JSON.parse(result.out)).toEqual({
      ...record.desired,
      projectId: PROJECT,
      schema: 1,
      workspace: test.workspace,
    });
    expect(record.desired).toMatchObject({
      reason: "operator request",
      state: "paused",
    });
    expect(record.observed).toBeNull();
    expect(record.activities).toEqual({});
    expect(existsSync(join(test.store.dir, "runner.lock"))).toBe(false);
    expect(existsSync(join(test.store.dir, "runner.json"))).toBe(false);
    expect(result.out.trim().split("\n")).toHaveLength(1);
  });

  it("requires a pause reason, and takes an optional resume reason", async () => {
    const test = fixture();
    const missing = await run(test.workspace, "delivery", "pause", PROJECT);
    expect(missing).toMatchObject({ code: 2, out: "" });
    expect(missing.err).toContain("--reason is required");
    expect((await run(test.workspace, "delivery", "pause", PROJECT, "--reason", " ")).code).toBe(2);
    expect((await run(test.workspace, "delivery", "pause", "--reason", "no project")).code).toBe(2);
    expect(existsSync(test.file)).toBe(false);
    expect((await run(test.workspace, "delivery", "resume", PROJECT)).code).toBe(0);
    expect(readDeliveryControl(test.store).desired).toMatchObject({
      reason: DEFAULT_RESUME_REASON,
      state: "enabled",
    });
    expect(
      (await run(test.workspace, "delivery", "resume", PROJECT, "--reason", "window open")).code,
    ).toBe(0);
    expect(readDeliveryControl(test.store).desired.reason).toBe("window open");
  });

  it("writes control in the workspace's .delivery-kit/projects/<id>/bus and nothing in the checkout", async () => {
    const { repos, workspace } = makeFixture();
    const bus = join(workspace, ".delivery-kit", "projects", PROJECT, "bus");
    expect((await run(workspace, "delivery", "pause", PROJECT)).code).toBe(2);
    expect(existsSync(join(workspace, ".delivery-kit"))).toBe(false);
    expect((await run(workspace, "delivery", "pause", PROJECT, "--reason", "hold")).code).toBe(0);
    expect(readDeliveryControl({ dir: bus }).desired).toMatchObject({
      state: "paused",
    });
    expect(readdirSync(repos[PROJECT]).sort()).toEqual([".git", "delivery-kit.json"]);
  });

  it("pauses and resumes a project whose delivery-kit.json and Git checkout cannot be loaded", async () => {
    const { repos, workspace } = makeFixture();
    const repo = repos[PROJECT];
    writeFileSync(join(repo, "delivery-kit.json"), "{\n");
    rmSync(join(repo, ".git"), { force: true, recursive: true });
    const bus = { dir: join(workspace, ".delivery-kit", "projects", PROJECT, "bus") };
    expect(
      await run(workspace, "delivery", "pause", PROJECT, "--reason", "config broken"),
    ).toMatchObject({
      code: 0,
      err: "",
    });
    expect(readDeliveryControl(bus).desired.state).toBe("paused");
    expect((await run(workspace, "delivery", "resume", PROJECT)).code).toBe(0);
    expect(readDeliveryControl(bus).desired.state).toBe("enabled");
  });

  it("increments revisions on explicit updates and refuses to overwrite a corrupt pause", async () => {
    const test = fixture();
    await run(test.workspace, "delivery", "pause", PROJECT, "--reason", "hold");
    const paused = readDeliveryControl(test.store);
    const enabled = await run(test.workspace, "delivery", "resume", PROJECT);
    expect(enabled.code).toBe(0);
    expect(JSON.parse(enabled.out)).toMatchObject({
      state: "enabled",
      revision: paused.desired.revision + 1,
    });
    const corrupt = '{"desired":{"state":"paused"}}\n';
    writeFileSync(test.file, corrupt);
    expect(await run(test.workspace, "delivery", "resume", PROJECT)).toMatchObject({
      code: 1,
      out: "",
    });
    expect(readFileSync(test.file, "utf8")).toBe(corrupt);
  });
});

describe("isControlReason", () => {
  it("accepts 1 to 4096 characters that are not blank", () => {
    expect(isControlReason("release window")).toBe(true);
    expect(isControlReason("r".repeat(4096))).toBe(true);
    for (const value of [" ", "", "r".repeat(4097)]) {
      expect(isControlReason(value), value).toBe(false);
    }
  });
});
