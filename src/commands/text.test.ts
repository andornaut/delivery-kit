import { describe, expect, it, vi } from "vitest";

import { renderText } from "./text.ts";

describe("renderText", () => {
  it("summarizes each project's status with its last push, blockers and problems", () => {
    const report = {
      projects: [
        {
          projectId: "a",
          control: { desired: { reason: "hold", state: "paused" } },
          initialEnabled: true,
          delivery: { ci: "success", deployment: null, pushSha: "0123456789abcdef" },
          idle: false,
          idleBlockers: ["ci_watch:0123"],
          outboxParked: 1,
          nextDelivery: "2027-01-15T08:00:00Z",
          problems: [{ code: "config-invalid", message: "/gate: is required", path: "/c.json" }],
          running: true,
        },
      ],
      runner: { identityStatus: "current", idle: false, running: true },
      schema: 1,
      workspace: "/srv/ws",
    };
    expect(renderText("status", `${JSON.stringify(report)}\n`).split("\n")).toEqual([
      "Status of ws",
      "runner: running, not idle",
      "a: not idle, delivery paused",
      "  paused: hold",
      "  last push 0123456789ab: CI success, deployment none",
      expect.stringMatching(/^ {2}next delivery 2027-01-1[45] \d\d:\d\d \S+$/u),
      "  1 message refused and parked in outbox/parked/",
      "  blocker: ci_watch:0123",
      "  error: /c.json/gate: is required (config-invalid)",
      "",
    ]);
  });

  it("states how long a hosted deployment has been pending, in the largest whole unit", () => {
    const now = Date.UTC(2027, 0, 15, 8);
    const line = (seconds: number | null) => {
      const since = seconds === null ? null : new Date(now - seconds * 1000).toISOString();
      const delivery = {
        ci: "success",
        deployment: "pending",
        deploymentPendingSince: since,
        pushSha: "0123456789abcdef",
      };
      const report = { projects: [{ delivery }], runner: {} };
      return renderText("status", JSON.stringify(report)).split("\n").at(-1);
    };
    const push = "  last push 0123456789ab: CI success, deployment pending";
    vi.useFakeTimers({ now, toFake: ["Date"] });
    try {
      expect(line(null)).toBe(push);
      // A clock that stepped back gives no negative time.
      expect(line(-90)).toBe(`${push} for 0 min`);
      expect(line(3599)).toBe(`${push} for 59 min`);
      expect(line(3600)).toBe(`${push} for 1 h`);
      expect(line(48 * 3600 - 1)).toBe(`${push} for 47 h`);
      expect(line(48 * 3600)).toBe(`${push} for 2 days`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a delivery request that waits for a paused project", () => {
    const project = { pausedRequests: ["0123456789abcdef"], projectId: "a" };
    const report = JSON.stringify({ projects: [project], runner: {} });
    expect(renderText("status", report)).toContain(
      "  delivery request of 0123456789ab waits for delivery resume",
    );
  });

  it("says what clears a failed deployment", () => {
    const project = {
      delivery: { ci: "success", deployment: "failure", pushSha: "0123456789abcdef" },
      projectId: "a",
    };
    const report = JSON.stringify({ projects: [project], runner: {} });
    expect(renderText("status", report)).toContain(
      "CI success, deployment failure; retry it in GitHub or fix forward",
    );
  });

  describe("status", () => {
    const digest = (letter: string) => letter.repeat(64);
    const project = {
      projectId: "a",
      configStatus: "loaded",
      control: { desired: { reason: "resumed", state: "enabled" }, mismatchReason: null },
      delivery: { ci: null, deployment: null, pushSha: null },
      deliveryMode: "scheduled",
      idle: true,
      idleBlockers: [],
      initialEnabled: true,
      nextDelivery: null,
      outboxParked: 0,
      outboxPending: 0,
      problems: [],
      running: true,
    };
    const build = (letter: string, version: string) => ({
      cliSha256: digest(letter),
      sourceCommit: null,
      version,
    });
    const runner = {
      identityStatus: "current",
      idle: true,
      notify: ["ops", "b/lead"],
      provenance: {
        installed: build("a", "29.0.0"),
        resident: build("a", "29.0.0"),
        residentStatus: "attested",
      },
      running: true,
    };
    const text = (report: object) => {
      const lines = renderText("status", JSON.stringify({ ...report, workspace: "/srv/ws" }));
      const [first, ...rest] = lines.split("\n");
      expect(first).toBe("Status of ws");
      return rest;
    };
    const details = (fields: object) =>
      text({ projects: [{ ...project, ...fields }], runner, schema: 1 }).slice(2);

    it("shows only the runner and project summaries when both are healthy", () => {
      expect(text({ projects: [project], runner, schema: 1 })).toEqual([
        "runner: running, idle, notify ops, b/lead",
        "a: idle",
      ]);
    });

    it.each([
      [{ running: false }, "a: idle, not running"],
      [{ control: { desired: { reason: "hold", state: "paused" } } }, "a: idle, delivery paused"],
      [{ control: { desired: null } }, "a: idle, delivery unknown"],
      [{ deliveryMode: "one-off", idle: false }, "a: not idle, on request only"],
    ])("adds to the project line what is not normal: %j", (changed, line) => {
      expect(text({ projects: [{ ...project, ...changed }], runner })[1]).toBe(line);
    });

    it("leaves out that a project does not run when the runner does not", () => {
      const stopped = { ...runner, running: false };
      const projects = [{ ...project, running: false }];
      expect(text({ projects, runner: stopped }).at(-1)).toBe("a: idle");
    });

    it("reports missing control while running and the initial setting before startup", () => {
      const missing = { ...project, control: { desired: null, mismatchReason: "control_missing" } };
      expect(text({ projects: [missing], runner }).slice(2)).toEqual([
        "  if control stays missing, run delivery pause or delivery resume",
      ]);
      const stopped = {
        ...runner,
        identityStatus: "stale",
        notify: null,
        provenance: { ...runner.provenance, resident: {}, residentStatus: "unknown" },
        running: false,
      };
      expect(text({ projects: [], runner: stopped, schema: 1 })).toEqual([
        "runner: not running, idle",
        "no delivery projects",
      ]);
      const firstRun = { ...missing, running: false };
      expect(text({ projects: [firstRun], runner: stopped }).slice(2)).toEqual([
        "  initial delivery enabled",
      ]);
    });

    it("names the service and the workspace of an incompatible runner", () => {
      const incompatible = { code: "runner-incompatible", message: "another protocol" };
      const managed = { ...runner, problems: [incompatible], service: "delivery-kit@ck.service" };
      expect(text({ projects: [], runner: managed, schema: 1 }).slice(0, 2)).toEqual([
        "runner: running, idle, notify ops, b/lead, service delivery-kit@ck.service",
        "  error: /srv/ws: another protocol (runner-incompatible)",
      ]);
    });

    const gateFailed =
      "  nothing to deliver: the gate failed for the local HEAD; merge a fix, or gate it again with delivery ship";
    const nextDelivery = "2027-01-15T08:00:00Z";

    it("explains a skipped HEAD and prints the next scheduled delivery", () => {
      expect(details({ headSkipped: "gate-failed" })).toEqual([gateFailed]);
      expect(details({ headSkipped: "pushed" })).toEqual([
        "  nothing to deliver: the local HEAD is already pushed",
      ]);
      expect(details({ nextDelivery })).toEqual([expect.stringMatching(/^ {2}next delivery /u)]);
    });

    const head = "a".repeat(40);
    const failure = "  last delivery of aaaaaaaaaaaa failed; the runner log has the cause";
    const failedControl = (sha: string | null) => ({
      ...project.control,
      observed: { sha, state: "failed" },
    });

    it("names the failed commit when known and avoids repeating a gate failure", () => {
      const control = failedControl(head);
      expect(details({ control })).toEqual([failure]);
      expect(details({ control: failedControl(null) })).toEqual([
        "  last delivery failed; the runner log has the cause",
      ]);
      expect(details({ control, headSkipped: "gate-failed" })).toEqual([gateFailed]);
    });

    it.each([
      ["deployment succeeded", "success", "success", head, []],
      ["deployment skipped", "success", "skipped", head, []],
      ["no deployment recorded", "success", null, head, [failure]],
      ["deployment failed", "success", "failure", head, [failure]],
      ["CI failed", "failure", "pending", head, [failure]],
      ["another commit deployed", "success", "success", "b".repeat(40), [failure]],
    ] as const)(
      "hides a failure only after the same push recovers: %s",
      (_case, ci, deployment, pushSha, expected) => {
        const delivery = { ci, deployment, pushSha };
        expect(details({ control: failedControl(head), delivery }).slice(1)).toEqual(expected);
      },
    );

    it("says what finishes an interrupted push with and without a schedule", () => {
      const interruptedPush = "c".repeat(40);
      expect(details({ interruptedPush })[0]).toBe(
        "  push of cccccccccccc was interrupted; delivery ship finishes it",
      );
      expect(details({ interruptedPush, nextDelivery })[0]).toBe(
        "  push of cccccccccccc was interrupted; the next delivery finishes it",
      );
    });

    it("reports identity problems, a replaced package and unreadable project state", () => {
      const unhealthy = {
        projects: [
          {
            ...project,
            control: { desired: null, mismatchReason: "control_invalid" },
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
      const unattested = { ...runner, identityStatus: "unattested", notify: null };
      expect(text({ projects: [project], runner: unattested, schema: 1 })[1]).toBe(
        "  identity unattested",
      );
      expect(text(unhealthy)).toEqual([
        "runner: running, idle",
        "  identity unreadable",
        "  runs 29.0.0 (aaaaaaaaaaaa), installed is 29.1.0 (bbbbbbbbbbbb); replace the runner to apply it",
        "a: idle, delivery unknown",
        "  control record invalid",
        "  outbox unreadable",
      ]);
    });
  });

  it("states a commit's progress and the push that shipped it", () => {
    const report = {
      ci: "success",
      deployment: null,
      projectId: "p",
      push: "b".repeat(40),
      sha: "a",
      state: "pushed",
    };
    expect(renderText("delivery show", JSON.stringify(report))).toBe(
      `p: a pushed\n  push ${"b".repeat(12)}: CI success, deployment none`,
    );
    const local = { ...report, ci: null, push: null, state: "merged" };
    expect(renderText("delivery show", JSON.stringify(local))).toBe("p: a merged");
  });

  it("prints each check problem with its subject, then one count line", () => {
    const [a, b] = [{ projectId: "a" }, { projectId: "b" }];
    const problems = [
      { code: "schedule-shared", message: "shared" },
      { code: "w", message: "w", subject: "a" },
      { code: "x", message: "x", subject: "b" },
      { code: "y", message: "y", path: "/b", subject: "b" },
    ];
    const gone = { code: "gone", message: "gone", path: "/c", subject: "c" };
    const ofA = { code: "v", message: "v", subject: "a" };
    const warning = { code: "z", message: "z", subject: "b" };
    const text = (result: object) =>
      renderText("check", JSON.stringify({ ...result, workspace: "/srv/ws" }));
    expect(text({ projects: [a, b], problems, warnings: [gone, ofA, warning] })).toBe(
      [
        "4 problems, 3 warnings in 2 projects of ws",
        "error: /srv/ws: shared (schedule-shared)",
        "warning: /c: gone (gone)",
        "error: a: w (w)",
        "warning: a: v (v)",
        "error: b: x (x)",
        "error: /b: y (y)",
        "warning: b: z (z)",
      ].join("\n"),
    );
    expect(text({ projects: [a], problems: [], warnings: [] })).toBe("No problems in a of ws");
    expect(text({ projects: [{ projectId: "ws" }], problems: [], warnings: [] })).toBe(
      "No problems in ws",
    );
    expect(text({ projects: [b], problems: [], warnings: [warning] })).toBe(
      "No problems, 1 warning in b of ws\nwarning: b: z (z)",
    );
  });

  it("states whether a start started the runner, with its warnings", () => {
    const result = { pid: 42, schema: 2, started: true, warnings: [], workspace: "/srv/ws" };
    const text = (fields: object) =>
      renderText("runner start", JSON.stringify({ ...result, ...fields }));
    expect(text({})).toBe("started the runner of ws, pid 42");
    const warnings = [{ code: "notify-different", message: "other" }];
    expect(text({ started: false, warnings })).toBe(
      "the runner of ws already runs, pid 42\nwarning: /srv/ws: other (notify-different)",
    );
  });

  it("states a stop, and nothing of a failed stop", () => {
    const result = { pid: 42, problems: [], schema: 2, stopped: true, workspace: "/srv/ws" };
    const text = (fields: object) =>
      renderText("runner stop", `${JSON.stringify({ ...result, ...fields })}\n`);
    expect(text({})).toBe("stopped the runner of ws, pid 42\n");
    expect(text({ pid: null })).toBe("the runner of ws was not running\n");
    expect(text({ stopped: false })).toBe("");
  });

  it("states a request, a pause, a resume and a recheck in one sentence", () => {
    const about = { projectId: "a", schema: 1, workspace: "/srv/ws" };
    const text = (command: Parameters<typeof renderText>[0], fields: object) =>
      renderText(command, JSON.stringify({ ...about, ...fields }));
    expect(text("delivery ship", { head: "abc", state: "pending" })).toBe(
      "a of ws: requested delivery of abc, pending",
    );
    expect(text("delivery pause", { reason: "hold\nuntil Monday", state: "paused" })).toBe(
      "a of ws: delivery paused: hold\n  until Monday",
    );
    expect(text("delivery resume", { reason: "resumed", state: "enabled" })).toBe(
      "a of ws: delivery resumed",
    );
    expect(text("delivery recheck", { reason: "no", sha: "abc", state: "unchanged" })).toBe(
      "a of ws: CI recheck of abc, unchanged",
    );
  });

  it("passes other text through, and all text of a command that prints no result", () => {
    expect(renderText("delivery ship", "not json\n[1]\n")).toBe("not json\n[1]\n");
    expect(renderText("runner run", '{"a":1}\n')).toBe('{"a":1}\n');
  });
});
