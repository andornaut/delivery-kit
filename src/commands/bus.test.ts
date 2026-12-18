import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { receiptStem } from "../state/request-receipts.ts";
import { APP, makeApp, mergeFastForward } from "../testing/app.ts";

async function run(root: string, ...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: root, env: {}, err: (text) => (err += text), out: (text) => (out += text) },
    argv,
  );
  return { code, err, out };
}

describe("deliver", () => {
  it("captures the main HEAD once per key and requires an app and a key", async () => {
    const test = makeApp();
    const head = mergeFastForward(test, "feature");
    const requests = join(test.app.busDir, "requests");
    const key = `release:${"k".repeat(248)}`;
    const result = await run(test.root, "deliver", APP, "--key", key);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(result.out)).toEqual({ head, key, state: "pending" });
    expect(readFileSync(join(requests, `${receiptStem(key)}.json`), "utf8")).toBe(result.out);
    expect(await run(test.root, "deliver", APP, "--key", key)).toEqual(result);
    expect((await run(test.root, "deliver", APP)).code).toBe(2);
    expect((await run(test.root, "deliver", "--key", "k")).code).toBe(2);
    expect((await run(test.root, "request", "--app", APP, "--id", "r1")).code).toBe(2);
    for (const invalid of ["!", "a/b", "k".repeat(257), ""]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(test.root, "deliver", APP, "--key", invalid)).code).toBe(2);
    }
    expect(readdirSync(requests).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    expect(await run(test.root, "status", "unknown")).toEqual({
      code: 3,
      err: '{"app": "unknown", "error": "unknown-app"}\n',
      out: "",
    });
  });

  // CLEANUP (added 2026-12-17): remove once every Delivery Kit root has started an 18.x runner.
  it("renames a receipt named by its request ID before repeating that key", async () => {
    const test = makeApp();
    const requests = join(test.app.busDir, "requests");
    mkdirSync(requests, { recursive: true });
    const legacy = join(requests, "oneoff-1.json");
    const head = "a".repeat(40);
    writeFileSync(legacy, `{"head": "${head}", "id": "oneoff-1", "state": "finished"}\n`);
    const broken = join(requests, "broken.json");
    writeFileSync(broken, "{");
    const result = await run(test.root, "deliver", APP, "--key", "oneoff-1");
    expect(result.code).toBe(0);
    expect(result.err).toMatch(/^delivery-kit: warning: .*broken\.json: not migrated: /u);
    expect(JSON.parse(result.out)).toEqual({ head, key: "oneoff-1", state: "finished" });
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(join(requests, `${receiptStem("oneoff-1")}.json`), "utf8")).toBe(
      result.out,
    );
  });
});
