import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { busPaths, gateFailedFile } from "../state/paths.ts";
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

  it("refuses a HEAD that is already pushed or failed its gate and records nothing", async () => {
    const test = makeProject();
    const head = mergeFastForward(test, "feature");
    const paths = busPaths(test.project.busDir);
    mkdirSync(paths.gateFailedDir, { recursive: true });
    for (const [error, file] of [
      ["head-pushed", paths.lastPushSha],
      ["gate-failed", gateFailedFile(paths, head)],
    ] as const) {
      writeFileSync(file, `${head}\n`);
      // eslint-disable-next-line no-await-in-loop
      const refused = await run(test.root, "delivery", "ship", PROJECT);
      expect(refused, error).toMatchObject({ code: 3, out: "" });
      const subject = { project: PROJECT, sha: head };
      expect(JSON.parse(refused.err)).toEqual({ ...subject, error, reason: expect.any(String) });
      rmSync(file);
    }
    expect(readdirSync(paths.requestsDir).filter((name) => name.endsWith(".json"))).toEqual([]);
  });
});
