import { describe, expect, it } from "vitest";

import { renderText } from "./text.ts";

describe("renderText", () => {
  it("summarizes each app's status with its last push, blockers and problems", () => {
    const report = {
      apps: [
        {
          appId: "a",
          control: { desired: { reason: "hold", state: "paused" } },
          initialEnabled: true,
          delivery: { ci: "success", deployment: null, pushSha: "0123456789abcdef" },
          idle: false,
          idleBlockers: ["ci_watch:0123"],
          loadLimit: null,
          loadLimitSource: null,
          outboxParked: 1,
          nextDelivery: "2027-01-15T08:00:00Z",
          problems: [{ code: "config-invalid", message: "first\nsecond", path: "/c.json" }],
          status: "running",
        },
      ],
      runner: { idle: false, status: "running" },
      schema: 1,
    };
    expect(renderText("status", `${JSON.stringify(report)}\n`).split("\n")).toEqual([
      "runner: running, not idle",
      "a: running, delivery paused, mode unknown, not idle, load limit unknown",
      "  paused: hold",
      "  last push 0123456789ab: CI success, deployment none",
      expect.stringMatching(/^ {2}next delivery 2027-01-1[45] \d\d:\d\d \S+$/u),
      "  1 message refused and parked in outbox/parked/",
      "  blocker: ci_watch:0123",
      "  problem: /c.json: first",
      "    second",
      "",
    ]);
  });

  it("adds no line to a healthy status and one line per exception", () => {
    const digest = (letter: string) => letter.repeat(64);
    const attested = { identityStatus: "current", loopLockHeld: true, runnerLockHeld: true };
    const app = {
      ...attested,
      appId: "a",
      configStatus: "loaded",
      control: { desired: { reason: "resumed", state: "enabled" }, mismatchReason: null },
      delivery: { ci: null, deployment: null, pushSha: null },
      deliveryMode: "one-off",
      idle: true,
      idleBlockers: [],
      initialEnabled: true,
      loadLimit: 8,
      loadLimitSource: "default",
      nextDelivery: null,
      outboxParked: 0,
      outboxPending: 0,
      problems: [],
      status: "running",
    };
    const build = (letter: string, version: string) => ({
      cliSha256: digest(letter),
      sourceCommit: null,
      version,
    });
    const runner = {
      ...attested,
      idle: true,
      notify: ["ops", "b/lead"],
      provenance: {
        installed: build("a", "29.0.0"),
        resident: build("a", "29.0.0"),
        residentStatus: "attested",
      },
      status: "running",
    };
    const text = (report: object) => renderText("status", JSON.stringify(report)).split("\n");
    expect(text({ apps: [app], runner, schema: 1 })).toEqual([
      "runner: running, idle, notify ops, b/lead",
      "a: running, delivery enabled, mode one-off, idle, load limit 8 (default)",
    ]);
    const stopped = {
      ...runner,
      identityStatus: "stale",
      loopLockHeld: false,
      notify: null,
      provenance: { ...runner.provenance, resident: {}, residentStatus: "unknown" },
      runnerLockHeld: false,
      status: "not running",
    };
    expect(text({ apps: [], runner: stopped, schema: 1 })).toEqual([
      "runner: not running, idle",
      "no delivery apps",
    ]);
    const unhealthy = {
      apps: [
        {
          ...app,
          control: { desired: null, mismatchReason: "control_invalid" },
          identityStatus: "unattested",
          loopLockHeld: false,
          outboxParked: null,
        },
      ],
      runner: {
        ...runner,
        identityStatus: "unreadable",
        notify: null,
        provenance: { ...runner.provenance, installed: build("b", "29.1.0") },
      },
      schema: 1,
    };
    expect(text(unhealthy)).toEqual([
      "runner: running, idle",
      "  identity unreadable",
      "  runs 29.0.0 (aaaaaaaaaaaa), installed is 29.1.0 (bbbbbbbbbbbb); replace the runner to apply it",
      "a: running, delivery unknown, mode one-off, idle, load limit 8 (default)",
      "  control record invalid",
      "  identity unattested",
      "  runner.lock held, loop.lock free",
      "  outbox unreadable",
    ]);
  });

  it("states a commit's progress and the push that shipped it", () => {
    const report = {
      ci: "success",
      deployment: null,
      push: "b".repeat(40),
      sha: "a",
      state: "pushed",
    };
    expect(renderText("delivery show", JSON.stringify(report))).toBe(
      `a: pushed\n  push ${"b".repeat(12)}: CI success, deployment none`,
    );
    const local = { ...report, ci: null, push: null, state: "merged" };
    expect(renderText("delivery show", JSON.stringify(local))).toBe("a: merged");
  });

  it("counts check problems at the root and per app", () => {
    const result = {
      apps: [
        { appId: "a", loadLimit: 8, loadLimitSource: "default", problems: [] },
        {
          appId: "b",
          loadLimit: null,
          loadLimitSource: null,
          problems: [
            { code: "x", message: "x" },
            { code: "y", message: "y" },
          ],
        },
      ],
      ok: false,
      problems: [{ code: "schedule-shared", message: "shared" }],
      schema: 1,
    };
    expect(renderText("check", JSON.stringify(result))).toBe(
      [
        "check: 3 problems",
        "root: 1 problem",
        "a: ok, mode unknown, initial unknown, load limit 8 (default)",
        "b: 2 problems, mode unknown, initial unknown, load limit unknown",
      ].join("\n"),
    );
  });

  it("states the stop outcome and its problems", () => {
    const result = {
      locksFree: true,
      method: "signal",
      pid: 42,
      problems: [{ code: "deploy-receipt-invalid", message: "invalid", path: "/p", subject: "a" }],
      schema: 1,
      stopped: false,
    };
    expect(renderText("runner stop", JSON.stringify(result))).toBe(
      "not stopped, method signal, pid 42, locks free, 1 problem",
    );
  });

  it("prints other objects as key: value lines and passes other text through", () => {
    const other = { empty: [], list: ["a", "b"], nested: { n: 1, z: null }, objects: [{}] };
    expect(renderText("delivery ship", JSON.stringify(other)).split("\n")).toEqual([
      "empty: none",
      "list: a, b",
      "nested.n: 1",
      "nested.z: null",
      "objects: [{}]",
    ]);
    expect(renderText("delivery ship", '{"schema": 1, "head": "abc", "state": "pending"}\n')).toBe(
      "head: abc\nstate: pending\n",
    );
    expect(renderText("delivery ship", "not json\n[1]\n")).toBe("not json\n[1]\n");
  });
});
