import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { spawnExec } from "../../lib/exec.ts";
import { busPaths } from "../../state/paths.ts";
import {
  parseRequestReceipt,
  receiptStem,
  type RequestRecord,
} from "../../state/request-receipts.ts";
import { makeApp, mergeFastForward, type TestApp } from "../../testing/app.ts";
import {
  captureRequest,
  claimRequest,
  finishedRecord,
  finishRequest,
  interruptedRecord,
  recoverRequests,
  rejectedRecord,
  type RequestStore,
  startedRecord,
  validateRequest,
} from "./requests.ts";

function store(): RequestStore & { file: (key: string) => string; test: TestApp } {
  const test = makeApp();
  const paths = busPaths(test.app.busDir);
  return {
    exec: spawnExec,
    file: (key) => join(paths.requestsDir, `${receiptStem(key)}.json`),
    main: "main",
    paths,
    repo: test.repo,
    test,
  };
}

describe("request record transitions", () => {
  const pending: RequestRecord = { head: "abc", key: "r1", state: "pending" };
  const started: RequestRecord = { ...pending, state: "started" };

  it("starts only a pending record and leaves the input unchanged", () => {
    expect(startedRecord(pending)).toEqual(started);
    expect(pending.state).toBe("pending");
    expect(startedRecord(started)).toBeUndefined();
  });

  it("interrupts only a started record", () => {
    expect(interruptedRecord(started)).toEqual({ ...pending, state: "interrupted" });
    expect(interruptedRecord(pending)).toBeUndefined();
    expect(started.state).toBe("started");
  });

  it("rejects a record only when main moved from its captured HEAD", () => {
    expect(rejectedRecord("abc", started)).toBeUndefined();
    expect(rejectedRecord("def", started)).toEqual({
      ...pending,
      reason: "main moved since the request",
      state: "rejected",
    });
    expect(started).not.toHaveProperty("reason");
  });

  it("finishes only a started record with the departure exit", () => {
    expect(finishedRecord(3, started)).toEqual({
      ...pending,
      completion: "delivery flow only; consult exact-commit CI and deployment state",
      delivery_exit: 3,
      state: "finished",
    });
    expect(finishedRecord(0, pending)).toBeUndefined();
    expect(started).not.toHaveProperty("delivery_exit");
  });
});

describe("one-off requests", () => {
  it("captures the current main HEAD once per key and refuses one with nothing new", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    const expected = `{"head": "${head}", "key": "r1", "state": "pending"}\n`;
    expect(await captureRequest(requests, "r1")).toBe(expected);
    expect(readFileSync(requests.file("r1"), "utf8")).toBe(expected);
    expect(await captureRequest(requests, "r1")).toBe(expected);
    writeFileSync(requests.paths.lastPushSha, `${head}\n`);
    await expect(captureRequest(requests, "r2")).rejects.toThrow("nothing new to deliver");
    await expect(captureRequest(requests, "a/b")).rejects.toThrow("request key must be 1 to 256");
    await expect(captureRequest(requests, "k".repeat(257))).rejects.toThrow("request key");
  });

  it("refuses a mismatched durable receipt without modifying it", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    await captureRequest(requests, "r1");
    const wrong = JSON.stringify({ head, key: "r2", state: "pending" });
    writeFileSync(requests.file("r1"), wrong);
    const invalid = `invalid request receipt ${receiptStem("r1")}`;
    await expect(captureRequest(requests, "r1")).rejects.toThrow(invalid);
    await expect(claimRequest(requests)).rejects.toThrow(invalid);
    await expect(finishRequest(requests, "r1", 0)).rejects.toThrow(invalid);
    expect(readFileSync(requests.file("r1"), "utf8")).toBe(wrong);
  });

  it("refuses a HEAD whose gate already failed", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    mkdirSync(requests.paths.gateFailedDir, { recursive: true });
    writeFileSync(join(requests.paths.gateFailedDir, head), "failed\n");
    await expect(captureRequest(requests, "r1")).rejects.toThrow("gate already failed");
  });

  it("claims, validates, finishes and recovers through the documented states", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    await captureRequest(requests, "a1");
    await captureRequest(requests, "b1");
    expect(await claimRequest(requests)).toBe("a1");
    expect(await validateRequest(requests, "a1", head)).toBe(true);
    await finishRequest(requests, "a1", 0);
    expect(JSON.parse(readFileSync(requests.file("a1"), "utf8"))).toMatchObject({
      completion: "delivery flow only; consult exact-commit CI and deployment state",
      delivery_exit: 0,
      state: "finished",
    });
    expect(await claimRequest(requests)).toBe("b1");
    await recoverRequests(requests);
    expect(JSON.parse(readFileSync(requests.file("b1"), "utf8")).state).toBe("interrupted");
    expect(await claimRequest(requests)).toBeUndefined();
  });

  it("rejects a request whose main HEAD moved after capture", async () => {
    const requests = store();
    mergeFastForward(requests.test, "feature");
    await captureRequest(requests, "r1");
    const later = mergeFastForward(requests.test, "later");
    expect(await validateRequest(requests, "r1", later)).toBe(false);
    expect(JSON.parse(readFileSync(requests.file("r1"), "utf8"))).toMatchObject({
      reason: "main moved since the request",
      state: "rejected",
    });
  });

  it("rejects a receipt that is not named by its key's SHA-256 or has no key", () => {
    const head = "a".repeat(40);
    const named = { head, key: "old-1", state: "pending" };
    expect(parseRequestReceipt(JSON.stringify(named), receiptStem("old-1"))).toEqual(named);
    for (const [record, stem] of [
      [named, "old-1"],
      [{ head, id: "old-1", state: "pending" }, receiptStem("old-1")],
    ] as const) {
      expect(() => parseRequestReceipt(JSON.stringify(record), stem)).toThrow(
        `invalid request receipt ${stem}`,
      );
    }
  });
});
