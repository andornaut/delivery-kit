import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { spawnExec } from "../../lib/exec.ts";
import { holdLock } from "../../lib/lock.ts";
import { Refusal } from "../../lib/problems.ts";
import { busPaths } from "../../state/paths.ts";
import { parseRequestReceipt } from "../../state/request-receipts.ts";
import { makeProject, mergeFastForward, type TestProject } from "../../testing/project.ts";
import {
  captureRequest,
  claimRequest,
  finishRequest,
  pendingRequests,
  recoverRequests,
  rejectRequest,
  type RequestStore,
} from "./requests.ts";

function store(): RequestStore & { file: (sha: string) => string; test: TestProject } {
  const test = makeProject();
  const paths = busPaths(test.project.busDir);
  return {
    projectId: test.project.id,
    remote: "origin",
    exec: spawnExec,
    file: (sha) => join(paths.requestsDir, `${sha}.json`),
    main: "main",
    paths,
    repo: test.repo,
    test,
  };
}

describe("one-off requests", () => {
  it("captures the current main HEAD and refuses one with nothing new", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    const expected = `{"head":"${head}","state":"pending"}\n`;
    expect(await captureRequest(requests)).toBe(expected);
    expect(readFileSync(requests.file(head), "utf8")).toBe(expected);
    writeFileSync(requests.paths.lastPushSha, `${head}\n`);
    const reason = `main ${head} is already pushed; nothing new to deliver`;
    await expect(captureRequest(requests)).rejects.toThrow(
      new Refusal("head-pushed", reason, { project: requests.projectId, sha: head }),
    );
  });

  it("refuses a HEAD that Git pushed, unless a push of the runner was interrupted", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    await captureRequest(requests);
    execFileSync("git", ["-C", requests.repo, "push", "-q", "origin", "main"]);
    writeFileSync(requests.paths.lastPushSha, `${head}\n`);
    const intent = { deploy: false, gated: true, key: "attempt", schema: 1, sha: head };
    writeFileSync(requests.paths.pushIntent, JSON.stringify(intent));
    expect(JSON.parse(await captureRequest(requests))).toEqual({ head, state: "pending" });
    rmSync(requests.paths.pushIntent);
    rmSync(requests.paths.lastPushSha);
    await expect(captureRequest(requests)).rejects.toThrow("nothing new to deliver");
  });

  it("joins a pending request, and a started one while its runner runs", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    const [first, second] = await Promise.all([captureRequest(requests), captureRequest(requests)]);
    expect(second).toBe(first);
    expect(readdirSync(requests.paths.requestsDir).sort()).toEqual([
      `${head}.json`,
      "requests.lock",
    ]);
    expect(await claimRequest(requests)).toBe(head);
    const runner = holdLock(requests.paths.runnerLock);
    try {
      expect(JSON.parse(await captureRequest(requests))).toEqual({ head, state: "started" });
    } finally {
      runner.release();
    }
    // A runner that is gone never resumes what it started.
    expect(JSON.parse(await captureRequest(requests))).toEqual({ head, state: "pending" });
  });

  it.each(["finished", "interrupted", "rejected"] as const)(
    "makes a request that ended %s pending again",
    async (state) => {
      const requests = store();
      const head = mergeFastForward(requests.test, "feature");
      await captureRequest(requests);
      expect(await claimRequest(requests)).toBe(head);
      await {
        finished: () => finishRequest(requests, head, 1),
        interrupted: () => recoverRequests(requests),
        rejected: () => rejectRequest(requests, head),
      }[state]();
      expect(JSON.parse(readFileSync(requests.file(head), "utf8"))).toMatchObject({ state });
      expect(await claimRequest(requests)).toBeUndefined();
      // The earlier outcome is gone from the receipt.
      expect(JSON.parse(await captureRequest(requests))).toEqual({ head, state: "pending" });
      expect(await claimRequest(requests)).toBe(head);
    },
  );

  it("refuses a mismatched durable receipt without modifying it", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    await captureRequest(requests);
    const wrong = JSON.stringify({ head: "b".repeat(40), state: "pending" });
    writeFileSync(requests.file(head), wrong);
    const invalid = `${requests.file(head)}: invalid request receipt ${head}; repair or delete it`;
    await expect(captureRequest(requests)).rejects.toThrow(invalid);
    expect(await claimRequest(requests)).toBeUndefined();
    await expect(finishRequest(requests, head, 0)).rejects.toThrow(invalid);
    expect(readFileSync(requests.file(head), "utf8")).toBe(wrong);
  });

  it("names a receipt that cannot be read, which holds back no other request", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    expect(pendingRequests(requests.paths)).toEqual({ error: undefined, pending: false });
    await captureRequest(requests);
    const broken = requests.file("a".repeat(40));
    writeFileSync(broken, "{\n");
    const { error, pending } = pendingRequests(requests.paths);
    expect(pending).toBe(true);
    expect(error).toMatchObject({ message: expect.stringContaining(`${broken}: invalid`) });
    expect(await claimRequest(requests)).toBe(head);
    await recoverRequests(requests);
    expect(JSON.parse(readFileSync(requests.file(head), "utf8"))).toEqual({
      head,
      state: "interrupted",
    });
    expect(readFileSync(broken, "utf8")).toBe("{\n");
  });

  it("removes the failed gate of a HEAD it requests, but not while a request is in progress", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    mkdirSync(requests.paths.gateFailedDir, { recursive: true });
    const failed = join(requests.paths.gateFailedDir, head);
    writeFileSync(failed, "failed\n");
    expect(JSON.parse(await captureRequest(requests))).toEqual({ head, state: "pending" });
    expect(existsSync(failed)).toBe(false);
    writeFileSync(failed, "failed\n");
    await captureRequest(requests);
    expect(existsSync(failed)).toBe(true);
  });

  it("finishes only a started request", async () => {
    const requests = store();
    const head = mergeFastForward(requests.test, "feature");
    const receipt = () => JSON.parse(readFileSync(requests.file(head), "utf8")) as unknown;
    await captureRequest(requests);
    await finishRequest(requests, head, 0);
    expect(receipt()).toEqual({ head, state: "pending" });
    await claimRequest(requests);
    await finishRequest(requests, head, 0);
    await finishRequest(requests, head, 3);
    expect(receipt()).toEqual({ delivery_exit: 0, head, state: "finished" });
  });

  it("rejects a receipt that is not named by its SHA", () => {
    const head = "a".repeat(40);
    const receipt = { head, state: "pending" };
    expect(parseRequestReceipt(JSON.stringify(receipt), head)).toEqual(receipt);
    for (const [record, stem] of [
      [receipt, "b".repeat(40)],
      [receipt, "c".repeat(64)],
      [{ state: "pending" }, head],
    ] as const) {
      expect(() => parseRequestReceipt(JSON.stringify(record), stem)).toThrow(
        `invalid request receipt ${stem}`,
      );
    }
  });
});
