import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { busPaths } from "../state/paths.ts";
import { runAt as run } from "../testing/cli.ts";
import { makeProject, mergeFastForward, PROJECT } from "../testing/project.ts";

describe("delivery ship", () => {
  it("captures the main HEAD in one receipt, also for concurrent calls", async () => {
    const test = makeProject();
    const head = mergeFastForward(test, "feature");
    const requests = join(test.project.busDir, "requests");
    const ship = () => run(test.root, "delivery", "ship", PROJECT);
    const [result, concurrent] = await Promise.all([ship(), ship()]);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(result.out)).toEqual({ head, state: "pending" });
    expect(concurrent).toEqual(result);
    expect(await ship()).toEqual(result);
    expect(readFileSync(join(requests, `${head}.json`), "utf8")).toBe(result.out);
    expect(readdirSync(requests).filter((name) => name.endsWith(".json"))).toHaveLength(1);
  });

  it("refuses a HEAD that is already pushed and records nothing", async () => {
    const test = makeProject();
    const head = mergeFastForward(test, "feature");
    const paths = busPaths(test.project.busDir);
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.lastPushSha, `${head}\n`);
    const refused = await run(test.root, "delivery", "ship", PROJECT);
    expect(refused).toMatchObject({ code: 3, out: "" });
    expect(JSON.parse(refused.err)).toEqual({
      error: "head-pushed",
      project: PROJECT,
      reason: expect.any(String),
      sha: head,
    });
    expect(readdirSync(paths.requestsDir).filter((name) => name.endsWith(".json"))).toEqual([]);
  });
});
