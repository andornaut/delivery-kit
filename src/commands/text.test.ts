import { describe, expect, it } from "vitest";

import { keyValueText, renderText } from "./text.ts";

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
      "runner: running, busy",
      "a: running, delivery paused, mode unknown, busy, load limit unknown",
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
        "problem: shared",
        "a: ok, mode unknown, initial unknown, load limit 8 (default)",
        "b: 2 problems, mode unknown, initial unknown, load limit unknown",
        "  problem: x",
        "  problem: y",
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
      "not stopped, method signal, pid 42, locks free\nproblem: a: /p: invalid",
    );
  });

  it("prints other objects as key: value lines and passes other text through", () => {
    expect(
      keyValueText({ empty: [], list: ["a", "b"], nested: { n: 1, z: null }, objects: [{}] }),
    ).toEqual(["empty: none", "list: a, b", "nested.n: 1", "nested.z: null", "objects: [{}]"]);
    expect(renderText("delivery ship", '{"head": "abc", "state": "pending"}\n')).toBe(
      "head: abc\nstate: pending\n",
    );
    expect(renderText("delivery ship", "not json\n[1]\n")).toBe("not json\n[1]\n");
  });
});
