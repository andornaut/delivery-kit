import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type ExecResult, type ExecSpec, spawnExec } from "../../lib/exec.ts";
import { writeLines } from "../../lib/files.ts";
import { pendingMessages } from "../../state/outbox.ts";
import {
  commitFile,
  fakeExec,
  gitSync,
  hostGate,
  makeProject,
  manualClock,
  mergeFastForward,
  testContext,
} from "../../testing/project.ts";
import { bindDeliveryRunner } from "../session.ts";
import { remoteMain } from "../trunk.ts";
import { deliver } from "./deliver.ts";
import { captureRequest, claimRequest, requestStore } from "./requests.ts";

describe("the wake of a repeated failure", () => {
  const failure = (stderr: string): ExecResult => ({ status: 128, stderr, stdout: "" });
  const gitCall = (spec: ExecSpec, name: string): boolean =>
    spec.command === "git" && spec.args.includes(name);

  /** Hourly deliveries of a project whose next child results `fault` replaces; an Error rejects. */
  function hourly(deploys = false) {
    const test = makeProject((config) => {
      if (deploys) {
        delete config.deploy!.skipPattern;
      } else {
        delete config.deploy;
      }
    });
    mergeFastForward(test, "feature");
    const clock = manualClock(1_800_000_000);
    const base = fakeExec(hostGate());
    const child: { fault: (spec: ExecSpec) => Error | ExecResult | undefined } = {
      fault: () => undefined,
    };
    const context = testContext(test, {
      clock,
      events: "log",
      exec: (spec) => {
        const result = child.fault(spec);
        if (result instanceof Error) {
          return Promise.reject(result);
        }
        return result === undefined ? base(spec) : Promise.resolve(result);
      },
    });
    /** The next delivery's report: whether its message wakes, or "none" without a message. */
    const next = async (): Promise<"none" | "quiet" | "wake"> => {
      clock.time += 3600;
      const queued = new Set(pendingMessages(context.paths).map(({ key }) => key));
      await deliver(context);
      const added = pendingMessages(context.paths).filter(({ key }) => !queued.has(key));
      expect(added.length).toBeLessThanOrEqual(1);
      return added[0] === undefined ? "none" : added[0].fyi ? "quiet" : "wake";
    };
    return { child, context, next, test };
  }

  it.each([
    ["main_blocked", (spec: ExecSpec) => gitCall(spec, "rev-parse")],
    ["fetch_blocked", (spec: ExecSpec) => gitCall(spec, "ls-remote")],
    ["push_blocked", (spec: ExecSpec) => gitCall(spec, "push")],
  ])("wakes once for %s, logs each repeat and wakes again after a success", async (type, fails) => {
    const { child, context, next, test } = hourly();
    const fault = (spec: ExecSpec) => (fails(spec) ? failure("fatal: unavailable") : undefined);
    child.fault = fault;
    expect(await next()).toBe("wake");
    expect(await next()).toBe("quiet");
    mergeFastForward(test, "second");
    expect(await next()).toBe("quiet");
    const failures = () => context.lines.filter((line) => line.endsWith(` (${type})`));
    const first = type === "main_blocked" ? "error" : "warning";
    expect(failures().map((line) => line.split(" ")[0])).toEqual([first, "debug", "debug"]);

    child.fault = () => undefined;
    expect(await next()).toBe("none");
    expect(context.lines).toContainEqual(
      expect.stringMatching(/^info .* works again after 3 failures$/u),
    );
    mergeFastForward(test, "third");
    child.fault = fault;
    expect(await next()).toBe("wake");
    expect(failures().at(-1)).toMatch(new RegExp(`^${first} `, "u"));
  });

  it("ends a remote outage at any successful read of the remote branch", async () => {
    const { child, context, next } = hourly();
    const fault = (spec: ExecSpec) => (gitCall(spec, "ls-remote") ? failure("down") : undefined);
    child.fault = fault;
    expect(await next()).toBe("wake");
    child.fault = () => undefined;
    await remoteMain(context);
    child.fault = fault;
    expect(await next()).toBe("wake");
  });

  it("wakes for each commit whose gate cannot run, and after a gate of the commit passed", async () => {
    const { child, next, test } = hourly();
    const noGate = (spec: ExecSpec) =>
      spec.command === "sh" ? new Error("no container image") : undefined;
    child.fault = noGate;
    expect(await next()).toBe("wake");
    expect(await next()).toBe("quiet");
    mergeFastForward(test, "second");
    expect(await next()).toBe("wake");
    expect(await next()).toBe("quiet");
    // The gate passes and the push fails, so the same commit is gated again.
    child.fault = (spec) => (gitCall(spec, "push") ? failure("denied") : undefined);
    expect(await next()).toBe("wake");
    child.fault = noGate;
    expect(await next()).toBe("wake");
  });

  it("wakes for a failed and a refused gate that follow a gate that could not run", async () => {
    const { child, next, test } = hourly();
    child.fault = (spec) => (spec.command === "sh" ? new Error("no container image") : undefined);
    expect(await next()).toBe("wake");
    child.fault = (spec) =>
      spec.command === "sh" ? { status: 1, stderr: "", stdout: "" } : undefined;
    expect(await next()).toBe("wake");
    mergeFastForward(test, "second");
    expect(await next()).toBe("wake");
    mergeFastForward(test, "settings", ".env");
    expect(await next()).toBe("wake");
  });

  it("wakes when the gate of a requested commit fails again", async () => {
    const { child, context, next } = hourly();
    child.fault = (spec) =>
      spec.command === "sh" ? { status: 1, stderr: "", stdout: "" } : undefined;
    expect(await next()).toBe("wake");
    expect(await next()).toBe("none");
    await captureRequest(requestStore(context));
    expect(await next()).toBe("wake");
  });

  it("wakes when the deployment cannot be prepared for a commit whose gate could not run", async () => {
    const { child, next, test } = hourly(true);
    gitSync(test.repo, "rm", "-q", ".github/workflows/delivery-artifact.yml");
    commitFile(test.repo, "second.txt", "second\n");
    child.fault = (spec) => (spec.command === "sh" ? new Error("no container image") : undefined);
    expect(await next()).toBe("wake");
    child.fault = () => undefined;
    expect(await next()).toBe("wake");
    expect(await next()).toBe("quiet");
  });

  it("wakes again when a deployment that was prepared for a commit cannot be prepared", async () => {
    const { child, next } = hourly(true);
    const denied = (spec: ExecSpec) => (gitCall(spec, "push") ? failure("denied") : undefined);
    child.fault = denied;
    expect(await next()).toBe("wake");
    /** Preparing over the earlier intent reads the remote branch after the gate. */
    const unprepared = () => {
      let gated = false;
      return (spec: ExecSpec) => {
        gated ||= spec.command === "sh";
        return gated && gitCall(spec, "ls-remote") ? failure("down") : undefined;
      };
    };
    child.fault = unprepared();
    expect(await next()).toBe("wake");
    child.fault = unprepared();
    expect(await next()).toBe("quiet");
    child.fault = denied;
    expect(await next()).toBe("quiet");
    child.fault = unprepared();
    expect(await next()).toBe("wake");
  });

  it("wakes for a diverged remote during failing pushes, and for the next divergence", async () => {
    const { child, context, next, test } = hourly();
    const other = join(test.base, "other");
    execFileSync("git", ["clone", "-q", test.origin, other]);
    /** Push a commit from elsewhere that the project checkout knows and does not contain. */
    const diverge = (name: string): void => {
      gitSync(other, "pull", "-q", "--ff-only");
      commitFile(other, name, "elsewhere\n");
      gitSync(other, "push", "-q", "origin", "main");
      gitSync(test.repo, "fetch", "-q", "origin");
    };
    child.fault = (spec) => (gitCall(spec, "push") ? failure("denied") : undefined);
    expect(await next()).toBe("wake");
    diverge("one.txt");
    expect(await next()).toBe("wake");
    expect(context.lines.at(-1)).toMatch(
      /^error [0-9a-f]{12} not pushed: .*; merge the remote branch into the local one \(push_blocked\)$/u,
    );
    expect(await next()).toBe("quiet");
    gitSync(test.repo, "merge", "-q", "--no-edit", "origin/main");
    expect(await next()).toBe("quiet");
    diverge("two.txt");
    expect(await next()).toBe("wake");
  });

  it("keeps an unexpected error quiet until a push, not until a run with nothing new", async () => {
    const { child, context, next } = hourly();
    const fault = (spec: ExecSpec) =>
      gitCall(spec, "worktree") && spec.args.includes("add") ? new Error("disk full") : undefined;
    child.fault = fault;
    expect(await next()).toBe("wake");
    const head = gitSync(context.project.repo, "rev-parse", "main");
    writeLines(context.paths.lastPushSha, head);
    expect(await next()).toBe("none");
    rmSync(context.paths.lastPushSha);
    expect(await next()).toBe("quiet");
    child.fault = () => undefined;
    expect(await next()).toBe("none");
    commitFile(context.project.repo, "second.txt", "second\n");
    child.fault = fault;
    expect(await next()).toBe("wake");
  });

  it("wakes at the next failure when the first message could not be queued", async () => {
    const { child, context, next } = hourly();
    child.fault = (spec) => (gitCall(spec, "ls-remote") ? failure("down") : undefined);
    writeFileSync(context.paths.outboxDir, "");
    await deliver(context);
    expect(context.lines.at(-1)).toMatch(/^error message about fetch_blocked not queued: /u);
    rmSync(context.paths.outboxDir);
    expect(await next()).toBe("wake");
  });

  it("logs why a gate failed, was refused or gave no result, at the level it needs", async () => {
    const { child, context, next, test } = hourly();
    const events = () =>
      context.lines.filter((line) => / \(gate_(?:blocked|failed)\)$/u.test(line));
    const short = () => gitSync(test.repo, "rev-parse", "main").slice(0, 12);
    child.fault = (spec) => (spec.command === "sh" ? new Error("no container image") : undefined);
    await next();
    expect(events().at(-1)).toBe(
      `warning gate gave no result for ${short()}: no container image; ` +
        "the next delivery gates it again (gate_blocked)",
    );
    child.fault = (spec) =>
      spec.command === "sh" ? { status: 1, stderr: "", stdout: "" } : undefined;
    await next();
    const log = String.raw`\S+/gate-logs/gate-${short()}/attempt\.\w+/1\.log`;
    expect(events().at(-1)).toMatch(
      new RegExp(
        String.raw`^error gate failed for ${short()}: step 1 \(.*\) exited 1; log ${log} \(gate_failed\)$`,
        "u",
      ),
    );
    mergeFastForward(test, "settings", ".env");
    await next();
    expect(events().at(-1)).toMatch(
      new RegExp(
        `^error gate refused ${short()}: .*\\.env; a fix merged on main is required `,
        "u",
      ),
    );
    expect(events()).toHaveLength(3);
  });

  it("logs the diagnostic of a failed push, and an error's stack after its line", async () => {
    const { child, context, next } = hourly();
    child.fault = (spec) =>
      gitCall(spec, "push") ? failure("remote: denied\nfatal: no") : undefined;
    await next();
    expect(context.lines.at(-1)).toMatch(
      /^warning push failed for [0-9a-f]{12}: remote: denied\\nfatal: no; .* \(push_blocked\)$/u,
    );
    child.fault = (spec) =>
      gitCall(spec, "worktree") && spec.args.includes("add") ? new Error("disk full") : undefined;
    await next();
    expect(context.lines.slice(-2)).toEqual([
      "warning delivery stopped on an unexpected error: disk full; the next delivery tries again (delivery_error)",
      expect.stringMatching(/^debug Error: disk full\\n {4}at /u),
    ]);
  });

  it("names the command that tries again when the project has no schedule", async () => {
    const test = makeProject((config) => {
      delete config.cron;
    });
    mergeFastForward(test, "feature");
    const exec = (spec: ExecSpec) =>
      gitCall(spec, "ls-remote") ? Promise.resolve(failure("down")) : spawnExec(spec);
    const context = testContext(test, { events: "log", exec });
    const store = requestStore(context);
    await captureRequest(store);
    expect(await deliver(context, { requested: await claimRequest(store) })).toBe(1);
    const ship = "`delivery ship archies-dog-walks`";
    expect(context.lines.at(-1)).toContain(`; ${ship} tries again (fetch_blocked)`);
    expect(readFileSync(pendingMessages(context.paths)[0]!.file, "utf8")).toContain(
      `${ship} retries it`,
    );
  });

  it("wakes again after a runner restart", async () => {
    const { child, context, next } = hourly();
    child.fault = (spec) => (gitCall(spec, "ls-remote") ? failure("down") : undefined);
    expect(await next()).toBe("wake");
    bindDeliveryRunner(context);
    expect(await next()).toBe("wake");
  });
});
