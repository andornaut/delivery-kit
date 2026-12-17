import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { Exec, ExecResult, ExecSpec } from "../../lib/exec.ts";
import { readPending } from "../../state/deployment-receipts.ts";
import { receiptStem } from "../../state/request-receipts.ts";
import {
  commitFile,
  type ContextParts,
  fakeExec,
  gateDocker,
  githubDeployment,
  gitSync,
  makeApp,
  manualClock,
  mergeFastForward,
  recordingEvents,
  type TestApp,
  testContext,
} from "../../testing/app.ts";
import { readSlotState, slotDetail } from "../observation/scheduled-status.ts";
import { deployAfterCi } from "../post-push/deploy.ts";
import { admissionRef } from "../post-push/remote-deploy.ts";
import { depart, LOAD_RECHECK_SECONDS, LOAD_WAIT_SECONDS } from "./depart.ts";
import { captureRequest, claimRequest, finishRequest, requestStore } from "./requests.ts";

function originMain(test: TestApp): string {
  return gitSync(test.origin, "rev-parse", "main");
}

function setup(
  mode: "none" | "cloudflare" = "none",
  parts: Pick<ContextParts, "clock" | "load"> = {},
) {
  const test = makeApp((config) => {
    (config.deploy as Record<string, unknown>).mode = mode;
    delete (config.deploy as Record<string, unknown>).skipPattern;
    if (mode === "cloudflare" && Array.isArray(config.gate?.steps)) {
      config.gate.steps.push({ name: "build", run: "npm run build" });
    }
  });
  const events = recordingEvents();
  const started: string[] = [];
  const failGate = { value: false };
  const dockerDown = { value: false };
  const github = { sha: "", conclusion: "success" };
  const exec = fakeExec((spec) => {
    if (spec.command === "gh") {
      return githubDeployment(spec, test.config.git.github, github.sha, github.conclusion);
    }
    if (dockerDown.value && spec.command === "docker" && spec.args[0] === "create") {
      return { status: 1, stderr: "Cannot connect to the Docker daemon\n", stdout: "" };
    }
    return gateDocker({
      gate: () =>
        failGate.value
          ? { status: 1, stderr: "", stdout: "lint FAIL\n" }
          : { status: 0, stderr: "", stdout: "lint ok\n" },
    })(spec);
  });
  const context = testContext(test, {
    ...parts,
    events,
    exec,
    startCi: (sha) => started.push(sha),
  });
  const kinds = (): string[] => events.list.map(([kind]) => kind);
  const creates = (): number => exec.calls.filter((call) => call.args[0] === "create").length;
  return { context, creates, dockerDown, events, exec, failGate, github, kinds, started, test };
}

function ciStatus(test: TestApp, sha: string, value: string): void {
  const directory = join(test.app.busDir, "ci");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${sha}.status`), `${value}\n`);
}

describe("slotDetail", () => {
  // 22:10 EST.
  const slot = Date.UTC(2026, 10, 4, 3, 10, 0) / 1000;
  const own = "this delivery is checking main; any attempt is reported separately.";
  const earlier =
    "a delivery is still checking or finishing; this observer starts no new push or deployment; " +
    "attempt outcomes are reported separately.";
  const pending = "deployment is pending; its retry and outcome are reported separately.";
  const idle = "no delivery is currently active; main is delivered when it has a new commit.";

  it.each([
    ["started at the slot start", `${slot}\n`, own],
    ["started during the slot", `${slot + 1}\n`, own],
    ["started before the slot", `${slot - 1}\n`, earlier],
    ["recorded an unparseable epoch", "not-an-epoch\n", earlier],
  ])("reports a departure that %s", (_name, active, detail) => {
    expect(slotDetail({ activeDeparture: active, deployPending: "a".repeat(40) }, slot)).toBe(
      detail,
    );
  });

  it("reports a pending deployment when no departure is active", () => {
    expect(slotDetail({ activeDeparture: "", deployPending: "a".repeat(40) }, slot)).toBe(pending);
    expect(slotDetail({ activeDeparture: undefined, deployPending: "x" }, slot)).toBe(pending);
  });

  it("reports an idle runner", () => {
    expect(slotDetail({ activeDeparture: "", deployPending: "" }, slot)).toBe(idle);
    expect(slotDetail({ activeDeparture: undefined, deployPending: undefined }, slot)).toBe(idle);
  });

  it("reads the departure files as they are, unreadable ones as undefined", () => {
    const context = testContext(makeApp());
    writeFileSync(context.paths.activeDeparture, `${slot}\n`);
    expect(readSlotState(context.paths)).toEqual({
      activeDeparture: `${slot}\n`,
      deployPending: undefined,
    });
  });
});

describe("trunk-based departures", () => {
  it("blocks a Cloudflare deployment on another branch before creating its gate", async () => {
    const { context, creates, events, test } = setup("cloudflare");
    const previous = originMain(test);
    const head = mergeFastForward(test, "feature");
    gitSync(test.app.repo, "branch", "release", head);

    expect(
      await depart({
        ...context,
        config: { ...context.config, git: { ...context.config.git, main: "release" } },
      }),
    ).toBe(1);
    expect(creates()).toBe(0);
    expect(originMain(test)).toBe(previous);
    expect(events.list.find(([kind]) => kind === "blocked-gate")?.[2]).toContain(
      "hosted Cloudflare delivery requires refs/heads/main",
    );
  });

  it("gates and pushes a fast-forward main HEAD, then watches its CI", async () => {
    const { context, events, exec, kinds, started, test } = setup();
    const head = mergeFastForward(test, "feature");
    const capturesAtCreate: (typeof events.list)[number][] = [];
    expect(
      await depart({
        ...context,
        exec: (spec) => {
          if (spec.command === "docker" && spec.args[0] === "create") {
            capturesAtCreate.push(...events.list.filter(([kind]) => kind === "attempt-captured"));
          }
          return exec(spec);
        },
      }),
    ).toBe(0);
    expect(originMain(test)).toBe(head);
    expect(readFileSync(context.paths.lastPushSha, "utf8")).toBe(`${head}\n`);
    expect(started).toEqual([head]);
    expect(kinds()).toEqual([
      "scheduled-delivery-status",
      "attempt",
      "attempt-captured",
      "gate_passed",
      "push",
      "deploy_disabled",
    ]);
    expect(capturesAtCreate).toEqual([
      [
        "attempt-captured",
        events.list.find(([kind]) => kind === "attempt")?.[1],
        expect.stringContaining("verified gate snapshot"),
        head,
      ],
    ]);
    const create = exec.calls.find((call) => call.args[0] === "create")?.args ?? [];
    expect(create[2]).toBe(`delivery-kit-gate-archies-dog-walks-${head.slice(0, 12)}`);
    expect(create).toContainEqual(
      expect.stringMatching(
        /type=bind,src=.*delivery-gate-identity-.*\/copied,dst=\/src,readonly/u,
      ),
    );
    expect(create).not.toContain(
      `type=bind,src=${join(test.app.busDir, `gate-${head}`)},dst=/src,readonly`,
    );
    expect(exec.calls.at(-1)?.args).toEqual(["rm", "--force", create[2]]);
    // The gate worktree was detached at HEAD and is gone after a push with no deployment.
    expect(existsSync(join(test.app.busDir, `gate-${head}`))).toBe(false);
    expect(gitSync(test.repo, "worktree", "list", "--porcelain")).not.toContain("gate-");
    expect(gitSync(test.repo, "rev-parse", "HEAD")).toBe(head);
    expect(gitSync(test.repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
  });

  it("appends exactly one gate_passed for a passed gate, before the push", async () => {
    const { context, events, test } = setup();
    const before = originMain(test);
    const head = mergeFastForward(test, "feature");
    const remoteAtGate: string[] = [];
    const record = events.emit.bind(events);
    events.emit = (type, key, message, sha) => {
      if (type === "gate_passed") {
        remoteAtGate.push(originMain(test));
      }
      record(type, key, message, sha);
    };
    expect(await depart(context)).toBe(0);
    expect(events.list.filter(([kind]) => kind === "gate_passed")).toEqual([
      ["gate_passed", head, `Gate passed for ${head}.`],
    ]);
    // Appended while the remote main was still the previous commit: before the push.
    expect(remoteAtGate).toEqual([before]);
    expect(originMain(test)).toBe(head);
    expect(events.list.map(([kind]) => kind).indexOf("gate_passed")).toBeLessThan(
      events.list.map(([kind]) => kind).indexOf("push"),
    );
  });

  it("does not depart a HEAD that already equals the remote main", async () => {
    const { context, creates, events } = setup();
    expect(await depart(context)).toBe(0);
    expect(creates()).toBe(0);
    expect(events.list.map(([kind, , message]) => [kind, message])).toEqual([
      ["scheduled-delivery-status", expect.stringContaining("nothing new on main; no delivery.")],
    ]);
  });

  it("records a failed gate, never re-gates it and departs the fix merged next", async () => {
    const { context, creates, events, failGate, kinds, test } = setup();
    const before = originMain(test);
    const broken = mergeFastForward(test, "broken");
    failGate.value = true;
    expect(await depart(context)).toBe(1);
    expect(originMain(test)).toBe(before);
    expect(readFileSync(join(test.app.busDir, "gate-failed", broken), "utf8")).toContain(
      "full-gate",
    );
    expect(kinds()).toContain("blocked-full-gate");
    const report = events.list.find(([kind]) => kind === "blocked-full-gate")?.[2] ?? "";
    expect(report).toContain("a fix merged on main is required");
    expect(report).not.toContain("operator fix");
    failGate.value = false;
    expect(await depart(context)).toBe(0);
    expect(creates()).toBe(1);
    const fixed = mergeFastForward(test, "fix");
    expect(await depart(context)).toBe(0);
    expect(originMain(test)).toBe(fixed);
    expect(gitSync(test.repo, "merge-base", "--is-ancestor", broken, fixed)).toBe("");
  });

  it("reports an unavailable Docker as blocked-gate, records nothing and gates again next time", async () => {
    const { context, creates, dockerDown, events, test } = setup();
    const head = mergeFastForward(test, "feature");
    dockerDown.value = true;
    expect(await depart(context)).toBe(1);
    expect(existsSync(join(test.app.busDir, "gate-failed"))).toBe(false);
    expect(events.list.at(-1)).toEqual([
      "blocked-gate",
      expect.any(String),
      expect.stringContaining("Cannot connect to the Docker daemon"),
    ]);
    expect(events.list.at(-1)?.[2]).toMatch(/the next delivery gates it again\.$/);
    dockerDown.value = false;
    expect(await depart(context)).toBe(0);
    expect(creates()).toBe(2);
    expect(originMain(test)).toBe(head);
  });

  it("emits no capture when gate snapshot verification fails", async () => {
    const { context, creates, exec, kinds, test } = setup();
    const head = mergeFastForward(test, "feature");
    const work = join(test.app.busDir, `gate-${head}`);
    expect(
      await depart({
        ...context,
        exec: (spec) =>
          spec.command === "git" &&
          spec.args[1] === work &&
          spec.args[2] === "rev-parse" &&
          spec.args[3] === "HEAD"
            ? Promise.resolve({ status: 0, stderr: "", stdout: `${"0".repeat(40)}\n` })
            : exec(spec),
      }),
    ).toBe(1);
    expect(kinds()).toEqual(["scheduled-delivery-status", "attempt", "blocked-gate"]);
    expect(creates()).toBe(0);
  });

  it("reports a non-fast-forward rejection and pushes nothing", async () => {
    const { context, events, test } = setup();
    // Someone else advanced the remote main with a commit this checkout does not have.
    const other = join(test.base, "other");
    execFileSync("git", ["clone", "-q", test.origin, other]);
    commitFile(other, "elsewhere.txt", "elsewhere\n");
    gitSync(other, "push", "-q", "origin", "main");
    const remote = originMain(test);
    mergeFastForward(test, "feature");
    expect(await depart(context)).toBe(1);
    expect(originMain(test)).toBe(remote);
    expect(events.list.at(-1)).toEqual([
      "blocked-push",
      expect.any(String),
      expect.stringContaining("non-fast-forward"),
    ]);
    expect(events.list.at(-1)?.[2]).toMatch(
      /merging the remote main into local main is required\.$/,
    );
    expect(existsSync(join(test.app.busDir, "gate-failed"))).toBe(false);
  });

  it("departs a fix merged after red CI, with no repair approval", async () => {
    const { context, started, test } = setup();
    const red = mergeFastForward(test, "red");
    expect(await depart(context)).toBe(0);
    ciStatus(test, red, "failure");
    const fix = mergeFastForward(test, "fix");
    expect(await depart(context)).toBe(0);
    expect(originMain(test)).toBe(fix);
    expect(started).toEqual([red, fix]);
  });

  it("departs the current HEAD for a request and rejects one whose HEAD moved", async () => {
    const { context, kinds, test } = setup();
    const head = mergeFastForward(test, "feature");
    const receipt = await captureRequest(requestStore(context), "r1");
    expect(receipt).toBe(`{"head": "${head}", "key": "r1", "state": "pending"}\n`);
    expect(await depart(context, { requestKey: "r1" })).toBe(0);
    expect(originMain(test)).toBe(head);
    const completed = ["attempt", "attempt-captured", "gate_passed", "push", "deploy_disabled"];
    expect(kinds()).toEqual(completed);
    await expect(captureRequest(requestStore(context), "r2")).rejects.toThrow(
      "nothing new to deliver",
    );
    mergeFastForward(test, "next");
    await captureRequest(requestStore(context), "r3");
    mergeFastForward(test, "later");
    expect(await depart(context, { requestKey: "r3" })).toBe(1);
    expect(kinds()).toEqual(completed);
    expect(
      JSON.parse(
        readFileSync(join(test.app.busDir, "requests", `${receiptStem("r3")}.json`), "utf8"),
      ),
    ).toMatchObject({
      reason: "main moved since the request",
      state: "rejected",
    });
  });

  it.each(["requested", "scheduled"] as const)(
    "selects the correct SHA for a %s departure when main advances during deployment retry",
    async (kind) => {
      const { context, events, exec, started, test } = setup("cloudflare");
      const first = mergeFastForward(test, "first");
      expect(await depart(context)).toBe(0);
      ciStatus(test, first, "success");

      const head = mergeFastForward(test, "feature");
      const options = kind === "requested" ? { requestKey: "r1" } : {};
      if (options.requestKey !== undefined) {
        const store = requestStore(context);
        await captureRequest(store, options.requestKey);
        expect(await claimRequest(store)).toBe(options.requestKey);
      }
      const mainReads: string[] = [];
      const result = await depart(
        {
          ...context,
          exec: async (spec) => {
            const result = await exec(spec);
            if (spec.command === "gh") {
              mergeFastForward(test, "later");
            }
            if (spec.command === "git" && spec.args.includes("refs/heads/main^{commit}")) {
              mainReads.push(result.stdout.trim());
            }
            return result;
          },
        },
        options,
      );

      const later = gitSync(test.repo, "rev-parse", "main");
      expect(later).not.toBe(head);
      const expected = kind === "requested" ? head : later;
      expect(result).toBe(0);
      expect(mainReads).toEqual([expected]);
      expect(originMain(test)).toBe(expected);
      expect(events.list.filter(([event]) => event === "attempt-captured").at(-1)).toEqual([
        "attempt-captured",
        kind === "requested" ? "request-r1" : expect.any(String),
        expect.stringContaining(`verified gate snapshot for main ${expected}`),
        expected,
      ]);
      expect(started).toEqual([first, expected]);
    },
  );

  it("blocks an unreadable main for a claimed request without marking the receipt stale", async () => {
    const { context, events, exec, started, test } = setup();
    const before = originMain(test);
    const head = mergeFastForward(test, "feature");
    const store = requestStore(context);
    await captureRequest(store, "r1");
    expect(await claimRequest(store)).toBe("r1");
    const receipt = join(context.paths.requestsDir, `${receiptStem("r1")}.json`);
    const claimed = readFileSync(receipt, "utf8");

    const result = await depart(
      {
        ...context,
        exec: (spec) =>
          spec.command === "git" && spec.args.includes("refs/heads/main^{commit}")
            ? Promise.resolve({ status: 128, stderr: "fatal: unable to read ref", stdout: "" })
            : exec(spec),
      },
      { requestKey: "r1" },
    );

    expect(result).toBe(1);
    expect(readFileSync(receipt, "utf8")).toBe(claimed);
    expect(originMain(test)).toBe(before);
    expect(started).toEqual([]);
    expect(events.list).toEqual([
      ["blocked-main", "request-r1", expect.stringContaining("local main is unreadable")],
    ]);
    await finishRequest(store, "r1", result);
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({
      completion: "delivery flow only; consult exact-commit CI and deployment state",
      delivery_exit: 1,
      head,
      key: "r1",
      state: "finished",
    });
  });
});

function mergeDocs(test: TestApp, name: string): string {
  mkdirSync(join(test.repo, "docs"), { recursive: true });
  return mergeFastForward(test, name, `docs/${name}.md`);
}

describe("docs-only departures", () => {
  it("pushes a range under docs/ without a gate, watches CI and never deploys", async () => {
    const { context, creates, events, exec, kinds, started, test } = setup("cloudflare");
    mergeDocs(test, "guide");
    const head = mergeDocs(test, "notes");
    const capturesAtPush: (typeof events.list)[number][] = [];
    expect(
      await depart({
        ...context,
        exec: (spec) => {
          if (spec.command === "git" && spec.args.includes("push")) {
            capturesAtPush.push(...events.list.filter(([kind]) => kind === "attempt-captured"));
          }
          return exec(spec);
        },
      }),
    ).toBe(0);
    expect(creates()).toBe(0);
    expect(originMain(test)).toBe(head);
    expect(readFileSync(context.paths.lastPushSha, "utf8")).toBe(`${head}\n`);
    expect(started).toEqual([head]);
    expect(kinds()).toEqual([
      "scheduled-delivery-status",
      "attempt",
      "attempt-captured",
      "gate_skipped",
      "push",
      "deploy_skipped",
    ]);
    expect(capturesAtPush).toEqual([
      [
        "attempt-captured",
        events.list.find(([kind]) => kind === "attempt")?.[1],
        expect.stringContaining("docs-only pinned push"),
        head,
      ],
    ]);
    const push = events.list.find(([kind]) => kind === "push")?.[2] ?? "";
    expect(push).toContain("docs-only range, gate skipped; CI pending; no deployment.");
    expect(readFileSync(context.paths.lastDeploySkippedSha, "utf8")).toBe(`${head}\n`);
    expect(gitSync(test.origin, "tag", "--list", "delivery-kit-admitted/*")).toBe("");
    expect(existsSync(context.paths.deployPending)).toBe(false);
    expect(existsSync(join(test.app.busDir, `gate-${head}`))).toBe(false);
    ciStatus(test, head, "success");
    expect(await deployAfterCi(context, head)).toBe(false);
  });

  it("gates a range that also changes a path outside docs/", async () => {
    const { context, creates, kinds, test } = setup();
    mergeDocs(test, "guide");
    const head = mergeFastForward(test, "feature");
    expect(await depart(context)).toBe(0);
    expect(creates()).toBe(1);
    expect(originMain(test)).toBe(head);
    expect(kinds()).not.toContain("gate_skipped");
  });

  it("gates a docs-only range while an earlier deployment is pending, superseding it", async () => {
    const { context, creates, kinds, test } = setup("cloudflare");
    const feature = mergeFastForward(test, "feature");
    expect(await depart(context)).toBe(0);
    expect(readFileSync(context.paths.deployPending, "utf8")).toContain(feature);
    const head = mergeDocs(test, "guide");
    expect(await depart(context)).toBe(0);
    expect(creates()).toBe(2);
    expect(kinds()).not.toContain("gate_skipped");
    expect(readPending(context.paths)?.sha).toBe(head);
  });
});

describe("departures at high load", () => {
  // 03:00 America/Toronto: the fixture's scheduled departure slot. The fixture loadLimit is 24.
  const SLOT = 1_800_000_000;

  it("re-checks the load every minute and departs once it falls within the window", async () => {
    const clock = manualClock(SLOT);
    const checks: number[] = [];
    const load = (): number => {
      checks.push(clock.time - SLOT);
      return clock.time < SLOT + 5 * 60 ? 30 : 1;
    };
    const { context, creates, kinds, started, test } = setup("none", { clock, load });
    const head = mergeFastForward(test, "feature");
    expect(await depart(context)).toBe(0);
    expect(checks).toEqual([0, 60, 120, 180, 240, 300]);
    expect(originMain(test)).toBe(head);
    expect(creates()).toBe(1);
    expect(started).toEqual([head]);
    expect(kinds()).toEqual([
      "scheduled-delivery-status",
      "attempt",
      "attempt-captured",
      "gate_passed",
      "push",
      "deploy_disabled",
    ]);
    expect(context.lines).toContain(
      "2027-01-15 03:00 EST bus: load at or above 24; re-checking every 60 seconds until " +
        "2027-01-15 03:15 EST",
    );
  });

  it("skips the slot, main retained, when the load stays high for the whole window", async () => {
    const clock = manualClock(SLOT);
    let checks = 0;
    const load = (): number => {
      checks += 1;
      return 30;
    };
    const { context, creates, events, kinds, test } = setup("none", { clock, load });
    const before = originMain(test);
    mergeFastForward(test, "feature");
    expect(await depart(context)).toBe(1);
    expect(clock.time).toBe(SLOT + LOAD_WAIT_SECONDS);
    expect(checks).toBe(LOAD_WAIT_SECONDS / LOAD_RECHECK_SECONDS + 1);
    expect(originMain(test)).toBe(before);
    expect(creates()).toBe(0);
    expect(kinds()).toEqual(["scheduled-delivery-status", "attempt", "blocked-load"]);
    expect(context.lines).toContain(
      "2027-01-15 03:00 EST bus: blocked at load: load at or above 24; main retained",
    );
    const report = events.list.at(-1)?.[2] ?? "";
    expect(report).toContain("blocked at load: load at or above 24; main retained");
    expect(report).toContain("this clears by itself");
    expect(report).not.toContain("operator fix");
  });

  it("stops a load wait on shutdown without a blocked report", async () => {
    const clock = manualClock(SLOT);
    const shutdown = new AbortController();
    const load = (): number => {
      if (clock.time >= SLOT + 2 * 60) {
        shutdown.abort();
      }
      return 30;
    };
    const { context, creates, kinds, test } = setup("none", { clock, load });
    const before = originMain(test);
    mergeFastForward(test, "feature");
    expect(await depart(context, { signal: shutdown.signal })).toBe(1);
    expect(clock.time).toBe(SLOT + 2 * 60);
    expect(originMain(test)).toBe(before);
    expect(creates()).toBe(0);
    expect(kinds()).toEqual(["scheduled-delivery-status", "attempt"]);
    expect(context.lines).toContain(
      "2027-01-15 03:00 EST bus: delivery stopped by shutdown " +
        "(the load wait was stopped by a shutdown signal)",
    );
  });
});

describe("deployment after CI", () => {
  it("stages the CI build without running the local build", async () => {
    const { context, exec, test } = setup("cloudflare");
    const head = mergeFastForward(test, "feature");
    expect(await depart(context)).toBe(0);
    expect(originMain(test)).toBe(head);
    expect(gitSync(test.origin, "rev-parse", admissionRef(head))).toBe(head);
    expect(readPending(context.paths)).toEqual({
      attempt: expect.any(String),
      schema: 2,
      sha: head,
    });
    expect(exec.calls.some((call) => call.command === "gh")).toBe(false);
    expect(exec.calls.some((call) => call.args.at(-1)?.includes("npm run build"))).toBe(false);
    expect(existsSync(join(context.paths.dir, `gate-${head}`))).toBe(false);
  });

  it("retains a pushed deployment while GitHub has not reported a matching run", async () => {
    const { context, kinds, test } = setup("cloudflare");
    const head = mergeFastForward(test, "feature");
    expect(await depart(context)).toBe(0);
    ciStatus(test, head, "success");
    expect(await deployAfterCi(context, head)).toBe(false);
    expect(readPending(context.paths)).toMatchObject({ schema: 2, sha: head });
    expect(kinds()).not.toContain("deploy_failure");
    expect(kinds()).not.toContain("deploy_success");
  });

  it("binds the terminal outcome to the exact GitHub run attempt and deployment job", async () => {
    const { context, github, kinds, test } = setup("cloudflare");
    const head = mergeFastForward(test, "feature");
    expect(await depart(context)).toBe(0);
    ciStatus(test, head, "success");
    github.sha = "a".repeat(40);
    expect(await deployAfterCi(context, head)).toBe(false);
    expect(readPending(context.paths)?.sha).toBe(head);
    github.sha = head;
    expect(await deployAfterCi(context, head)).toBe(true);
    expect(kinds()).toContain("deploy_success");
    expect(existsSync(context.paths.deployPending)).toBe(false);
    expect(readFileSync(context.paths.lastDeploySha, "utf8").trim()).toBe(head);
    const receipt = readFileSync(join(context.paths.deployDir, `${head}.completed`), "utf8");
    expect(JSON.parse(receipt)).toMatchObject({
      remote: { attempt: 2, jobId: 1234, runId: 789, state: "success" },
      sha: head,
    });
  });

  it("rejects an atomic departure when its exact admission ref already points elsewhere", async () => {
    const { context, test } = setup("cloudflare");
    const before = originMain(test);
    const head = mergeFastForward(test, "feature");
    gitSync(test.origin, "tag", admissionRef(head).slice("refs/tags/".length), before);
    expect(await depart(context)).toBe(1);
    expect(originMain(test)).toBe(before);
    expect(gitSync(test.origin, "rev-parse", admissionRef(head))).toBe(before);
    expect(readPending(context.paths)).toBeUndefined();
  });

  it("blocks missing producers and supersedes an older hosted deployment", async () => {
    const { context, test } = setup("cloudflare");
    const first = mergeFastForward(test, "first");
    expect(await depart(context)).toBe(0);
    gitSync(test.repo, "rm", ".github/workflows/delivery-artifact.yml");
    const second = commitFile(test.repo, "second.txt", "second");
    expect(await depart(context)).toBe(1);
    expect(originMain(test)).toBe(first);
    expect(existsSync(join(context.paths.dir, `gate-${second}`))).toBe(false);
    expect(existsSync(join(context.paths.gateLogsDir, `gate-${second.slice(0, 12)}`))).toBe(true);
    expect(readPending(context.paths)?.sha).toBe(first);
    mkdirSync(join(test.repo, ".github/workflows"), { recursive: true });
    commitFile(test.repo, ".github/workflows/delivery-artifact.yml", "name: Producer\n");
    const third = gitSync(test.repo, "rev-parse", "HEAD");
    expect(await depart(context)).toBe(0);
    expect(existsSync(join(context.paths.deployDir, `${first}.superseded`))).toBe(true);
    expect(readPending(context.paths)?.sha).toBe(third);
  });
});

describe("shutdown", () => {
  function interruptible(test: TestApp, when: (spec: ExecSpec) => boolean, result: ExecResult) {
    const events = recordingEvents();
    const base = fakeExec(gateDocker());
    const exec: Exec = (spec) => (when(spec) ? Promise.resolve(result) : base(spec));
    return { context: testContext(test, { events, exec }), events };
  }
  const killed: ExecResult = { signal: "SIGTERM", status: null, stderr: "", stdout: "" };

  it("ends quietly when the shutdown signal kills ls-remote", async () => {
    const test = makeApp();
    mergeFastForward(test, "feature");
    const { context, events } = interruptible(
      test,
      (spec) => spec.args.includes("ls-remote"),
      killed,
    );
    expect(await depart(context)).toBe(1);
    expect(events.list).toEqual([]);
    expect(context.lines.at(-1)).toContain("delivery stopped by shutdown");
  });

  it("still reports a genuine ls-remote failure", async () => {
    const test = makeApp();
    mergeFastForward(test, "feature");
    const failure: ExecResult = {
      status: 128,
      stderr: "fatal: unable to access remote",
      stdout: "",
    };
    const { context, events } = interruptible(
      test,
      (spec) => spec.args.includes("ls-remote"),
      failure,
    );
    expect(await depart(context)).toBe(1);
    expect(events.list.map(([kind]) => kind)).toEqual(["blocked-fetch"]);
  });

  it("blocks a timed-out ls-remote before capturing an attempt, gating, or pushing", async () => {
    const { context, creates, events, exec, test } = setup();
    const before = originMain(test);
    mergeFastForward(test, "feature");
    const shutdown = new AbortController();
    const calls: ExecSpec[] = [];
    const timedOut: ExecResult = {
      signal: "SIGKILL",
      status: null,
      stderr: "git ls-remote timed out after 25000 ms",
      stdout: "",
    };
    const trackedExec: Exec = (spec) => {
      calls.push(spec);
      return spec.args.includes("ls-remote") ? Promise.resolve(timedOut) : exec(spec);
    };

    expect(await depart({ ...context, exec: trackedExec }, { signal: shutdown.signal })).toBe(1);
    expect(calls.filter((spec) => spec.args.includes("ls-remote"))).toEqual([
      expect.objectContaining({
        command: "git",
        processGroup: true,
        signal: shutdown.signal,
        timeoutMs: 25_000,
      }),
    ]);
    expect(events.list.map(([kind]) => kind)).toEqual(["blocked-fetch"]);
    expect(events.list[0]?.[2]).toContain(timedOut.stderr);
    expect(creates()).toBe(0);
    expect(calls.some((spec) => spec.command === "git" && spec.args.includes("push"))).toBe(false);
    expect(originMain(test)).toBe(before);
  });

  it("records no gate failure when the shutdown signal stops the gate", async () => {
    const test = makeApp();
    const head = mergeFastForward(test, "feature");
    const gate = (spec: ExecSpec): boolean => spec.args.at(-1)?.startsWith("set -e") === true;
    const { context, events } = interruptible(test, gate, killed);
    expect(await depart(context)).toBe(1);
    expect(existsSync(join(test.app.busDir, "gate-failed", head))).toBe(false);
    expect(events.list.map(([kind]) => kind)).toEqual([
      "scheduled-delivery-status",
      "attempt",
      "attempt-captured",
    ]);
    expect(originMain(test)).not.toBe(head);
  });
});

describe("unexpected departure errors", () => {
  it("reports blocked-departure for the attempt and gates the same SHA at the next delivery", async () => {
    const { context, events, exec, test } = setup();
    const head = mergeFastForward(test, "feature");
    const failing: Exec = (spec) =>
      spec.command === "git" && spec.args.includes("worktree") && spec.args.includes("add")
        ? Promise.reject(new Error("no space left on device"))
        : exec(spec);
    expect(await depart({ ...context, exec: failing })).toBe(1);
    const attempt = events.list.find(([kind]) => kind === "attempt")?.[1];
    expect(events.list.at(-1)).toEqual([
      "blocked-departure",
      attempt,
      expect.stringContaining("no space left on device"),
    ]);
    expect(events.list.at(-1)?.[2]).toMatch(/the next delivery retries it/);
    expect(existsSync(join(test.app.busDir, "gate-failed"))).toBe(false);
    expect(await depart(context)).toBe(0);
    expect(originMain(test)).toBe(head);
  });
});

describe("forbidden tracked paths", () => {
  it("records the refusal against its SHA, names the path and waits for main to move", async () => {
    const { context, creates, events, test } = setup();
    const before = originMain(test);
    const head = mergeFastForward(test, "settings", ".env");
    expect(await depart(context)).toBe(1);
    expect(creates()).toBe(0);
    expect(originMain(test)).toBe(before);
    expect(readFileSync(join(test.app.busDir, "gate-failed", head), "utf8")).toContain(
      "forbidden tracked path: .env",
    );
    expect(events.list.at(-1)?.[0]).toBe("blocked-gate");
    expect(events.list.at(-1)?.[2]).toContain("forbidden tracked path: .env");
    expect(events.list.at(-1)?.[2]).toMatch(/a fix merged on main is required\.$/);
    const count = events.list.length;
    expect(await depart(context)).toBe(0);
    expect(creates()).toBe(0);
    expect(
      events.list.slice(count).filter(([kind]) => kind !== "scheduled-delivery-status"),
    ).toEqual([]);
  });
});

describe("push intent", () => {
  const intent = (test: TestApp): string => join(test.app.busDir, "push-intent.json");

  it("records a push that landed before an interrupted departure recorded it", async () => {
    const { context, events, exec, kinds, started, test } = setup();
    const head = mergeFastForward(test, "feature");
    const interrupted: Exec = async (spec) => {
      const result = await exec(spec);
      return spec.command === "git" && spec.args.includes("push")
        ? { signal: "SIGTERM", status: null, stderr: "", stdout: "" }
        : result;
    };
    expect(await depart({ ...context, exec: interrupted })).toBe(1);
    expect(originMain(test)).toBe(head);
    expect(existsSync(context.paths.lastPushSha)).toBe(false);
    expect(kinds()).not.toContain("push");
    expect(existsSync(intent(test))).toBe(true);

    expect(await depart(context)).toBe(0);
    expect(readFileSync(context.paths.lastPushSha, "utf8")).toBe(`${head}\n`);
    expect(events.list.filter(([kind]) => kind === "push")).toEqual([
      ["push", head, expect.stringContaining(head)],
    ]);
    expect(kinds()).toContain("deploy_disabled");
    expect(started).toEqual([head]);
    expect(existsSync(intent(test))).toBe(false);
  });

  it("discards an intent whose SHA the remote main does not hold", async () => {
    const { context, kinds, started, test } = setup();
    writeFileSync(
      intent(test),
      `${JSON.stringify({ deploy: true, gated: true, key: "1", schema: 1, sha: "b".repeat(40) })}\n`,
    );
    expect(await depart(context)).toBe(0);
    expect(existsSync(intent(test))).toBe(false);
    expect(kinds()).not.toContain("push");
    expect(started).toEqual([]);
  });
});
