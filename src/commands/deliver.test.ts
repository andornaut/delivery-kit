import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { holdLock } from "../lib/lock.ts";
import { setDesiredDelivery } from "../state/control.ts";
import { busPaths } from "../state/paths.ts";
import { invokeWith, runAt as run } from "../testing/cli.ts";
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

  it("says in text that a request of a paused project waits", async () => {
    const test = makeProject();
    const head = mergeFastForward(test, "feature");
    setDesiredDelivery({ dir: test.project.busDir }, { reason: "hold", state: "paused" });
    const json = await run(test.root, "delivery", "ship", PROJECT);
    expect(json).toMatchObject({ code: 0, err: "" });
    const text = await invokeWith({}, "--root", test.root, "delivery", "ship", PROJECT);
    expect(text).toEqual({
      code: 0,
      err: `delivery-kit: ${PROJECT} is paused (hold); the request waits for \`delivery resume ${PROJECT}\`\n`,
      out: `head: ${head}\nstate: pending\n`,
    });
  });

  it("joins a request started before a pause without suggesting a resume", async () => {
    const test = makeProject();
    const head = mergeFastForward(test, "feature");
    const paths = busPaths(test.project.busDir);
    mkdirSync(paths.requestsDir, { recursive: true });
    const receipt = join(paths.requestsDir, `${head}.json`);
    writeFileSync(receipt, JSON.stringify({ head, state: "started" }));
    const runner = holdLock(paths.runnerLock);
    try {
      setDesiredDelivery({ dir: paths.dir }, { reason: "hold", state: "paused" });
      const text = await invokeWith({}, "--root", test.root, "delivery", "ship", PROJECT);
      expect(text).toEqual({ code: 0, err: "", out: `head: ${head}\nstate: started\n` });
    } finally {
      runner.release();
    }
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
