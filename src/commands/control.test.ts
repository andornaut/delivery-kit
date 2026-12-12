import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createRegistry,
  type Registry,
} from "../../tests/contract/node_modules/@andornaut/coordination-kit/dist/registry.js";
import {
  gameLayout,
  loadLayout,
} from "../../tests/contract/node_modules/@andornaut/coordination-kit/dist/shared.js";
import { main } from "../cli.ts";
import { readDeliveryControl } from "../state/control.ts";
import {
  CLAUDE_COORDINATOR,
  makeFixture,
  registryInput,
  writeFixtureJson,
} from "../testing/fixtures.ts";
import { controlInput } from "./control.ts";

const GAME = "archies-dog-walks";

async function run(root: string, ...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    {
      cwd: "/nonexistent",
      env: {
        DELIVERY_FIXTURE_REQUESTER: argv.includes("--requester")
          ? argv[argv.indexOf("--requester") + 1]
          : undefined,
      },
      err: (text) => (err += text),
      out: (text) => (out += text),
    },
    ["--root", root, ...argv],
  );
  return { code, err, out };
}

function fixture() {
  const { root } = makeFixture();
  const layout = loadLayout(root);
  createRegistry(
    () => new Date("2026-11-26T00:00:00Z"),
    layout,
    registryInput() as unknown as Omit<Registry, "revision" | "updatedAt">,
  );
  const store = { dir: gameLayout(layout, GAME).busDir };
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
  it("explicitly adopts missing control, resolves the role and prints only validated desired JSON", async () => {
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

  it("requires a registered requester role and rejects conversation identifiers", async () => {
    const test = fixture();
    for (const requester of ["missing-role", "monitor", CLAUDE_COORDINATOR]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(test.root, ...args("paused", requester));
      expect(result).toMatchObject({ code: 1, out: "" });
      expect(result.err).toContain("authorize failed");
    }
    expect(existsSync(test.file)).toBe(false);
    const { root } = makeFixture();
    expect((await run(root, ...args())).code).toBe(1);
    expect((await run(test.root, ...args("enabled", "archies-dog-walks/tech"))).code).toBe(0);
    expect(readDeliveryControl(test.store).desired.requester).toBe("archies-dog-walks/tech");
  });

  it("requires explicit requester attribution for standalone control", async () => {
    const root = join(makeFixture().base, GAME);
    writeFixtureJson(join(root, "delivery-workspace.json"), {
      schema: 1,
      timezone: "UTC",
      apps: { [GAME]: { name: "Archie", path: "." } },
    });
    const result = await run(root, ...args().slice(0, -2));
    expect(result).toMatchObject({ code: 2, out: "" });
    expect(result.err).toContain("standalone control requires --requester");
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
    expect((await run(root, ...args("paused", "owner"))).code).toBe(0);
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
