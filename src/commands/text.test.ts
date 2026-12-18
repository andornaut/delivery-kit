import { describe, expect, it } from "vitest";

import { keyValueText, renderText } from "./text.ts";

describe("renderText", () => {
  it("summarizes each app's status with its last push, blockers and problems", () => {
    const report = {
      apps: [
        {
          appId: "a",
          control: { desired_state: "paused" },
          delivery: { ci: "success", deployment: null, push_sha: "0123456789abcdef" },
          idle: false,
          idle_blockers: ["ci_watch:0123"],
          load_limit: null,
          load_limit_source: null,
          problems: ["first\nsecond"],
          status: "running",
        },
      ],
      runner: { idle: false, status: "running" },
      schema: 1,
    };
    expect(renderText("status", `${JSON.stringify(report)}\n`)).toBe(
      [
        "runner: running, busy",
        "a: running, delivery paused, busy, load limit unknown",
        "  last push 0123456789ab: CI success, deployment none",
        "  blocker: ci_watch:0123",
        "  problem: first",
        "    second",
        "",
      ].join("\n"),
    );
  });

  it("counts check problems at the root and per app", () => {
    const result = {
      apps: [
        { appId: "a", loadLimit: 8, loadLimitSource: "default", problems: [] },
        { appId: "b", loadLimit: null, loadLimitSource: null, problems: ["x", "y"] },
      ],
      ok: false,
      problems: ["shared"],
      schema: 1,
    };
    expect(renderText("check", JSON.stringify(result))).toBe(
      [
        "check: 3 problems",
        "problem: shared",
        "a: ok, load limit 8 (default)",
        "b: 2 problems, load limit unknown",
        "  problem: x",
        "  problem: y",
      ].join("\n"),
    );
  });

  it("states the stop outcome and its receipt blockers", () => {
    const result = {
      deployment_receipt_blockers: ["a: deploy_pending_invalid"],
      locksFree: true,
      method: "signal",
      pid: 42,
      schema: 1,
      stopped: false,
    };
    expect(renderText("runner stop", JSON.stringify(result))).toBe(
      "not stopped, method signal, pid 42, locks free\nblocker: a: deploy_pending_invalid",
    );
  });

  it("prints other objects as key: value lines and passes other text through", () => {
    expect(
      keyValueText({ empty: [], list: ["a", "b"], nested: { n: 1, z: null }, objects: [{}] }),
    ).toEqual(["empty: none", "list: a, b", "nested.n: 1", "nested.z: null", "objects: [{}]"]);
    expect(renderText("deliver", '{"head": "abc", "state": "pending"}\n')).toBe(
      "head: abc\nstate: pending\n",
    );
    expect(renderText("deliver", "not json\n[1]\n")).toBe("not json\n[1]\n");
  });
});
