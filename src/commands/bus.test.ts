import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { receiptStem } from "../state/request-receipts.ts";
import { APP, makeApp, mergeFastForward } from "../testing/app.ts";
import { runAt as run } from "../testing/cli.ts";

describe("delivery request", () => {
  it("captures the main HEAD once per key and requires an app and a key", async () => {
    const test = makeApp();
    const head = mergeFastForward(test, "feature");
    const requests = join(test.app.busDir, "requests");
    const key = `release:${"k".repeat(248)}`;
    const result = await run(test.root, "delivery", "request", APP, "--key", key);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(result.out)).toEqual({ head, key, state: "pending" });
    expect(readFileSync(join(requests, `${receiptStem(key)}.json`), "utf8")).toBe(result.out);
    expect(await run(test.root, "delivery", "request", APP, "--key", key)).toEqual(result);
    expect((await run(test.root, "delivery", "request", APP)).code).toBe(2);
    expect((await run(test.root, "delivery", "request", "--key", "k")).code).toBe(2);
    for (const invalid of ["!", "a/b", "k".repeat(257), ""]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(test.root, "delivery", "request", APP, "--key", invalid)).code).toBe(2);
    }
    expect(readdirSync(requests).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    expect(await run(test.root, "status", "unknown")).toEqual({
      code: 3,
      err: '{"app":"unknown","error":"app-unknown","reason":"Coordination Kit does not list the app"}\n',
      out: "",
    });
  });
});
