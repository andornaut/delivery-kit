import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { receiptStem } from "../state/request-receipts.ts";
import { GAME, makeGame, mergeFastForward } from "../testing/game.ts";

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
    const test = makeGame();
    const head = mergeFastForward(test, "feature");
    // The CLI keeps the bus in the checkout, not the fixture's own bus directory.
    const requests = join(test.repo, ".delivery-kit", "bus", "requests");
    const key = `release:${"k".repeat(248)}`;
    const result = await run(test.root, "deliver", GAME, "--key", key);
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(result.out)).toEqual({ head, key, state: "pending" });
    expect(readFileSync(join(requests, `${receiptStem(key)}.json`), "utf8")).toBe(result.out);
    expect(await run(test.root, "deliver", GAME, "--key", key)).toEqual(result);
    expect((await run(test.root, "deliver", GAME)).code).toBe(2);
    expect((await run(test.root, "deliver", "--key", "k")).code).toBe(2);
    expect((await run(test.root, "request", "--app", GAME, "--id", "r1")).code).toBe(2);
    for (const invalid of ["!", "a/b", "k".repeat(257), ""]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(test.root, "deliver", GAME, "--key", invalid)).code).toBe(1);
    }
    expect(readdirSync(requests).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    expect(await run(test.root, "status", "unknown")).toEqual({
      code: 3,
      err: '{"app": "unknown", "error": "unknown-app"}\n',
      out: "",
    });
  });
});
