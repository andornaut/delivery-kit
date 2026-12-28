import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type Exec, type ExecResult, type ExecSpec, spawnExec } from "../../lib/exec.ts";
import { writeLines } from "../../lib/files.ts";
import { readPending } from "../../state/deployment-receipts.ts";
import { pendingMessages } from "../../state/outbox.ts";
import { writePushIntent } from "../../state/push-intent.ts";
import {
  commitFile,
  fakeExec,
  githubDeployment,
  gitSync,
  hostGate,
  makeProject,
  manualClock,
  mergeFastForward,
  recordingEvents,
  testContext,
  type TestProject,
} from "../../testing/project.ts";
import { deployAfterCi } from "../post-push/deploy.ts";
import { admissionRef } from "../post-push/remote-deploy.ts";
import { bindDeliveryRunner } from "../session.ts";
import { remoteMain } from "../trunk.ts";
import { deliver } from "./deliver.ts";
import { captureRequest, claimRequest, finishRequest, requestStore } from "./requests.ts";

function originMain(test: TestProject): string {
  return gitSync(test.origin, "rev-parse", "main");
}

type Config = Parameters<NonNullable<Parameters<typeof makeProject>[0]>>[0];

const FIRST_STEP = "test -f README.md";

/** A fixture project that deploys through Cloudflare with `deploys`, or has no `deploy`. */
function setup(deploys = false) {
  const test = makeProject((config) => {
    if (deploys) {
      delete config.deploy!.skipPattern;
    } else {
      delete config.deploy;
    }
  });
  const events = recordingEvents();
  const started: string[] = [];
  const failGate = { value: false };
  /** A gate command that leaves an untracked file, so verification discards the gate. */
  const strayFile = { value: false };
  const github = { sha: "", conclusion: "success" };
  const gate = hostGate((spec) => {
    if (failGate.value) {
      return { status: 1, stderr: "", stdout: "" };
    }
    if (strayFile.value && spec.cwd !== undefined) {
      writeFileSync(join(spec.cwd, "stray.txt"), "left behind\n");
    }
    return undefined;
  });
  const exec = fakeExec((spec) =>
    spec.command === "gh"
      ? githubDeployment(spec, test.config.git.github, github.sha, github.conclusion)
      : gate(spec),
  );
  const context = testContext(test, {
    events,
    exec,
    startCi: (sha) => started.push(sha),
  });
  const kinds = (): string[] => events.list.map(([kind]) => kind);
  /** Gate runs: calls of the first gate command. */
  const gates = (): number =>
    exec.calls.filter((call) => call.command === "sh" && call.args[1] === FIRST_STEP).length;
  return { context, gates, events, exec, failGate, github, kinds, started, strayFile, test };
}

function ciStatus(test: TestProject, sha: string, value: string): void {
  const directory = join(test.project.busDir, "ci");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${sha}.status`), `${value}\n`);
}

describe("trunk-based deliveries", () => {
  it("gates a Cloudflare deployment on a delivered branch other than main", async () => {
    const { context, events, gates, test } = setup(true);
    const head = mergeFastForward(test, "feature");
    gitSync(test.project.repo, "branch", "release", head);

    await deliver({
      ...context,
      config: { ...context.config, git: { ...context.config.git, main: "release" } },
    });
    expect(gates()).toBe(1);
    expect(events.list.map(([kind]) => kind)).not.toContain("gate_blocked");
  });

  it.each([
    [
      "deployment pending",
      "a project with deploy",
      (config: Config) => delete config.deploy!.skipPattern,
    ],
    ["no deployment", "a project without deploy", (config: Config) => delete config.deploy],
    ["no deployment", "a range that skipPattern matches", () => true],
  ])("reports %s in the push of %s", async (outcome, _case, configure) => {
    const test = makeProject((config) => {
      configure(config);
    });
    mergeFastForward(test, "feature", "notes.md");
    const events = recordingEvents();
    const context = testContext(test, { events, exec: fakeExec(hostGate()) });
    expect(await deliver(context)).toBe(0);
    expect(events.list.find(([kind]) => kind === "push")?.[2]).toMatch(
      new RegExp(`full gate passed; CI pending; ${outcome}\\.$`, "u"),
    );
  });

  it("gates and pushes a fast-forward main HEAD, then watches its CI", async () => {
    const { context, events, exec, kinds, started, test } = setup();
    const head = mergeFastForward(test, "feature");
    const capturesAtGate: (typeof events.list)[number][] = [];
    expect(
      await deliver({
        ...context,
        exec: (spec) => {
          if (spec.command === "sh" && spec.args[1] === FIRST_STEP) {
            capturesAtGate.push(...events.list.filter(([kind]) => kind === "attempt_captured"));
          }
          return exec(spec);
        },
      }),
    ).toBe(0);
    expect(originMain(test)).toBe(head);
    expect(readFileSync(context.paths.lastPushSha, "utf8")).toBe(`${head}\n`);
    expect(started).toEqual([head]);
    expect(kinds()).toEqual(["attempt_captured", "gate_passed", "push"]);
    expect(capturesAtGate).toEqual([
      [
        "attempt_captured",
        String(context.clock.now()),
        expect.stringContaining("verified gate snapshot"),
        head,
      ],
    ]);
    // Each gate command ran in order with sh -c in the exact-commit worktree.
    const work = join(test.project.busDir, `gate-${head}`);
    expect(
      exec.calls.filter((call) => call.command === "sh").map((call) => [call.args, call.cwd]),
    ).toEqual(context.config.gate.map((command) => [["-c", command], work]));
    expect(context.lines.filter((line) => line.endsWith(" passed"))).toEqual([
      "debug step 1 (test -f README.md) passed",
      "debug step 2 (echo checked) passed",
    ]);
    // The gate worktree was detached at HEAD and is gone after a push with no deployment.
    expect(existsSync(join(test.project.busDir, `gate-${head}`))).toBe(false);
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
    events.emit = (type, key, message, about) => {
      if (type === "gate_passed") {
        remoteAtGate.push(originMain(test));
      }
      return record(type, key, message, about);
    };
    expect(await deliver(context)).toBe(0);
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

  it("does not deliver a HEAD that already equals the remote main", async () => {
    const { context, events, gates } = setup();
    expect(await deliver(context)).toBe(0);
    expect(gates()).toBe(0);
    expect(events.list).toEqual([]);
    expect(context.lines).toEqual(["debug nothing new on main"]);
  });

  it("records a failed gate, never re-gates it by schedule and delivers the fix merged next", async () => {
    const { context, events, failGate, gates, kinds, test } = setup();
    const before = originMain(test);
    const broken = mergeFastForward(test, "broken");
    failGate.value = true;
    expect(await deliver(context)).toBe(1);
    expect(originMain(test)).toBe(before);
    expect(readFileSync(join(test.project.busDir, "gate-failed", broken), "utf8")).toMatch(
      /\ngate\nstep 1 \(test -f README\.md\) exited 1\n$/u,
    );
    expect(kinds()).toContain("gate_failed");
    const report = events.list.find(([kind]) => kind === "gate_failed")?.[2] ?? "";
    expect(report).toContain(
      `the gate failed for main ${broken}: step 1 (test -f README.md) exited 1; main stays ` +
        "unpushed and no scheduled delivery gates this SHA again",
    );
    expect(report).toMatch(
      /a fix merged on main is required, or, .*`delivery-kit delivery ship archies-dog-walks` gates/u,
    );
    expect(report).not.toContain("operator fix");
    failGate.value = false;
    expect(await deliver(context)).toBe(0);
    expect(gates()).toBe(1);
    const fixed = mergeFastForward(test, "fix");
    expect(await deliver(context)).toBe(0);
    expect(originMain(test)).toBe(fixed);
    expect(gitSync(test.repo, "merge-base", "--is-ancestor", broken, fixed)).toBe("");
  });

  it("gates and delivers a commit again on request after its gate failed", async () => {
    const { context, failGate, gates, test } = setup();
    const head = mergeFastForward(test, "feature");
    failGate.value = true;
    expect(await deliver(context)).toBe(1);
    failGate.value = false;
    const store = requestStore(context);
    await captureRequest(store);
    expect(await deliver(context, { requested: await claimRequest(store) })).toBe(0);
    expect(gates()).toBe(2);
    expect(originMain(test)).toBe(head);
  });

  it("discards a gate that changes the worktree, records nothing and gates again next time", async () => {
    const { context, events, gates, strayFile, test } = setup();
    const head = mergeFastForward(test, "feature");
    strayFile.value = true;
    expect(await deliver(context)).toBe(1);
    expect(existsSync(join(test.project.busDir, "gate-failed"))).toBe(false);
    expect(events.list.at(-1)).toEqual([
      "gate_blocked",
      expect.any(String),
      expect.stringMatching(/gate discarded: files changed during checks: stray\.txt; main /u),
      head,
    ]);
    expect(events.list.at(-1)?.[2]).toMatch(/the next delivery gates it again\.$/);
    strayFile.value = false;
    expect(await deliver(context)).toBe(0);
    expect(gates()).toBe(2);
    expect(originMain(test)).toBe(head);
  });

  it("emits no capture when gate snapshot verification fails", async () => {
    const { context, exec, gates, kinds, test } = setup();
    const head = mergeFastForward(test, "feature");
    const work = join(test.project.busDir, `gate-${head}`);
    expect(
      await deliver({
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
    expect(kinds()).toEqual(["gate_blocked"]);
    expect(gates()).toBe(0);
  });

  it("reports a non-fast-forward rejection and pushes nothing", async () => {
    const { context, events, test } = setup();
    // Someone else advanced the remote main with a commit this checkout does not have.
    const other = join(test.base, "other");
    execFileSync("git", ["clone", "-q", test.origin, other]);
    commitFile(other, "elsewhere.txt", "elsewhere\n");
    gitSync(other, "push", "-q", "origin", "main");
    const remote = originMain(test);
    const head = mergeFastForward(test, "feature");
    expect(await deliver(context)).toBe(1);
    expect(originMain(test)).toBe(remote);
    expect(events.list.at(-1)).toEqual([
      "push_blocked",
      expect.any(String),
      expect.stringContaining("non-fast-forward"),
      head,
    ]);
    expect(events.list.at(-1)?.[2]).toMatch(
      /merging the remote main into local main is required\.$/,
    );
    expect(existsSync(join(test.project.busDir, "gate-failed"))).toBe(false);
  });

  it("delivers a fix merged after red CI, with no repair approval", async () => {
    const { context, started, test } = setup();
    const red = mergeFastForward(test, "red");
    expect(await deliver(context)).toBe(0);
    ciStatus(test, red, "failure");
    const fix = mergeFastForward(test, "fix");
    expect(await deliver(context)).toBe(0);
    expect(originMain(test)).toBe(fix);
    expect(started).toEqual([red, fix]);
  });

  it("delivers the current HEAD for a request and rejects one whose HEAD moved", async () => {
    const { context, events, kinds, test } = setup();
    const head = mergeFastForward(test, "feature");
    const receipt = await captureRequest(requestStore(context));
    expect(receipt).toBe(`{"head":"${head}","state":"pending"}\n`);
    expect(await deliver(context, { requested: head })).toBe(0);
    expect(originMain(test)).toBe(head);
    const completed = ["attempt_captured", "gate_passed", "push"];
    expect(kinds()).toEqual(completed);
    await expect(captureRequest(requestStore(context))).rejects.toThrow("nothing new to deliver");
    const next = mergeFastForward(test, "next");
    await captureRequest(requestStore(context));
    const later = mergeFastForward(test, "later");
    expect(await deliver(context, { requested: next })).toBe(1);
    expect(kinds()).toEqual([...completed, "request_rejected"]);
    expect(events.list.at(-1)).toEqual([
      "request_rejected",
      `request-${next}-${context.clock.now()}`,
      expect.stringContaining(`main moved from ${next} to ${later} since the request.`),
      next,
    ]);
    expect(
      JSON.parse(readFileSync(join(test.project.busDir, "requests", `${next}.json`), "utf8")),
    ).toMatchObject({
      reason: "main moved since the request",
      state: "rejected",
    });
  });

  it("tells the project of each rejected request without waking it", async () => {
    const test = makeProject();
    const requested = mergeFastForward(test, "feature");
    mergeFastForward(test, "later");
    const clock = manualClock(1_800_000_000);
    const { paths } = testContext(test);
    mkdirSync(paths.requestsDir, { recursive: true });
    for (const count of [1, 2]) {
      const context = testContext(test, { clock, events: "log" });
      writeFileSync(
        join(paths.requestsDir, `${requested}.json`),
        JSON.stringify({ head: requested, state: "started" }),
      );
      // eslint-disable-next-line no-await-in-loop
      expect(await deliver(context, { requested })).toBe(1);
      clock.time += 5;
      const messages = pendingMessages(paths);
      expect(messages.map(({ fyi, to }) => [fyi, to])).toEqual(
        Array.from({ length: count }, () => [true, test.project.id]),
      );
      expect(readFileSync(messages[0]!.file, "utf8")).toContain(
        `run \`delivery ship ${test.project.id}\` again`,
      );
    }
  });

  it("reports each attempt at a requested commit in a message of its own", async () => {
    const test = makeProject((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const clock = manualClock(1_800_000_000);
    const stray = { value: true };
    const gate = hostGate((spec) => {
      if (stray.value && spec.cwd !== undefined) {
        writeFileSync(join(spec.cwd, "stray.txt"), "left behind\n");
      }
      return undefined;
    });
    const serve = async (): Promise<number> => {
      // A new context has no memory of sent events, as after a restart: only the keys differ.
      const context = testContext(test, { clock, events: "log", exec: fakeExec(gate) });
      const store = requestStore(context);
      expect(JSON.parse(await captureRequest(store))).toEqual({ head, state: "pending" });
      expect(await claimRequest(store)).toBe(head);
      const result = await deliver(context, { requested: head });
      await finishRequest(store, head, result);
      clock.time += 5;
      return result;
    };
    const { paths } = testContext(test);
    expect(await serve()).toBe(1);
    const first = pendingMessages(paths).map(({ key }) => key);
    expect(first).toHaveLength(1);
    expect(await serve()).toBe(1);
    const both = pendingMessages(paths).map(({ key }) => key);
    expect(both).toHaveLength(2);
    expect(both).toContain(first[0]);
    stray.value = false;
    expect(await serve()).toBe(0);
    expect(originMain(test)).toBe(head);
    await expect(captureRequest(requestStore(testContext(test)))).rejects.toThrow(
      "nothing new to deliver",
    );
  });

  it.each(["requested", "scheduled"] as const)(
    "selects the correct SHA for a %s delivery when main advances during deployment retry",
    async (kind) => {
      const { context, events, exec, started, test } = setup(true);
      const first = mergeFastForward(test, "first");
      expect(await deliver(context)).toBe(0);
      ciStatus(test, first, "success");

      const head = mergeFastForward(test, "feature");
      const options = kind === "requested" ? { requested: head } : {};
      if (options.requested !== undefined) {
        const store = requestStore(context);
        await captureRequest(store);
        expect(await claimRequest(store)).toBe(options.requested);
      }
      const mainReads: string[] = [];
      const result = await deliver(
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
      expect(events.list.filter(([event]) => event === "attempt_captured").at(-1)).toEqual([
        "attempt_captured",
        kind === "requested" ? `request-${head}-${context.clock.now()}` : expect.any(String),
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
    await captureRequest(store);
    expect(await claimRequest(store)).toBe(head);
    const receipt = join(context.paths.requestsDir, `${head}.json`);
    const claimed = readFileSync(receipt, "utf8");

    const result = await deliver(
      {
        ...context,
        exec: (spec) =>
          spec.command === "git" && spec.args.includes("refs/heads/main^{commit}")
            ? Promise.resolve({ status: 128, stderr: "fatal: unable to read ref", stdout: "" })
            : exec(spec),
      },
      { requested: head },
    );

    expect(result).toBe(1);
    expect(readFileSync(receipt, "utf8")).toBe(claimed);
    expect(originMain(test)).toBe(before);
    expect(started).toEqual([]);
    expect(events.list).toEqual([
      [
        "main_blocked",
        `request-${head}-${context.clock.now()}`,
        expect.stringContaining("local main is unreadable"),
      ],
    ]);
    await finishRequest(store, head, result);
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({
      delivery_exit: 1,
      head,
      state: "finished",
    });
  });
});

function mergeDocs(test: TestProject, name: string): string {
  mkdirSync(join(test.repo, "docs"), { recursive: true });
  return mergeFastForward(test, name, `docs/${name}.md`);
}

describe("docs-only deliveries", () => {
  it("pushes a range under docs/ without a gate, watches CI and never deploys", async () => {
    const { context, events, exec, gates, kinds, started, test } = setup(true);
    mergeDocs(test, "guide");
    const head = mergeDocs(test, "notes");
    const capturesAtPush: (typeof events.list)[number][] = [];
    expect(
      await deliver({
        ...context,
        exec: (spec) => {
          if (spec.command === "git" && spec.args.includes("push")) {
            capturesAtPush.push(...events.list.filter(([kind]) => kind === "attempt_captured"));
          }
          return exec(spec);
        },
      }),
    ).toBe(0);
    expect(gates()).toBe(0);
    expect(originMain(test)).toBe(head);
    expect(readFileSync(context.paths.lastPushSha, "utf8")).toBe(`${head}\n`);
    expect(started).toEqual([head]);
    expect(kinds()).toEqual(["attempt_captured", "gate_skipped", "push"]);
    expect(capturesAtPush).toEqual([
      [
        "attempt_captured",
        String(context.clock.now()),
        expect.stringContaining("docs-only pinned push"),
        head,
      ],
    ]);
    const push = events.list.find(([kind]) => kind === "push")?.[2] ?? "";
    expect(push).toContain("docs-only range, gate skipped; CI pending; no deployment.");
    expect(readFileSync(context.paths.lastDeploySkippedSha, "utf8")).toBe(`${head}\n`);
    expect(gitSync(test.origin, "tag", "--list", "delivery-kit-admitted/*")).toBe("");
    expect(existsSync(context.paths.deployPending)).toBe(false);
    expect(existsSync(join(test.project.busDir, `gate-${head}`))).toBe(false);
    ciStatus(test, head, "success");
    await deployAfterCi(context, head);
    expect(existsSync(context.paths.lastDeploySha)).toBe(false);
  });

  it("gates a range that also changes a path outside docs/", async () => {
    const { context, gates, kinds, test } = setup();
    mergeDocs(test, "guide");
    const head = mergeFastForward(test, "feature");
    expect(await deliver(context)).toBe(0);
    expect(gates()).toBe(1);
    expect(originMain(test)).toBe(head);
    expect(kinds()).not.toContain("gate_skipped");
  });

  it("gates a docs-only range while an earlier deployment is pending, superseding it", async () => {
    const { context, gates, kinds, test } = setup(true);
    const feature = mergeFastForward(test, "feature");
    expect(await deliver(context)).toBe(0);
    expect(readFileSync(context.paths.deployPending, "utf8")).toContain(feature);
    const head = mergeDocs(test, "guide");
    expect(await deliver(context)).toBe(0);
    expect(gates()).toBe(2);
    expect(kinds()).not.toContain("gate_skipped");
    expect(readPending(context.paths)?.sha).toBe(head);
  });
});

describe("deployment after CI", () => {
  it("stages the CI build without running the local build", async () => {
    const { context, exec, test } = setup(true);
    const head = mergeFastForward(test, "feature");
    expect(await deliver(context)).toBe(0);
    expect(originMain(test)).toBe(head);
    expect(gitSync(test.origin, "rev-parse", admissionRef(head))).toBe(head);
    expect(readPending(context.paths)).toEqual({
      attempt: expect.any(String),
      schema: 2,
      sha: head,
    });
    expect(exec.calls.some((call) => call.command === "gh")).toBe(false);
    expect(existsSync(join(context.paths.dir, `gate-${head}`))).toBe(false);
  });

  it("runs every gate command for a Cloudflare delivery, a build included", async () => {
    const { context, exec, test } = setup(true);
    mergeFastForward(test, "feature");
    const gate = ["echo build", "echo test"];
    expect(await deliver({ ...context, config: { ...context.config, gate } })).toBe(0);
    expect(exec.calls.filter((call) => call.command === "sh").map((call) => call.args[1])).toEqual(
      gate,
    );
  });

  it("retains a pushed deployment while GitHub has not reported a matching run", async () => {
    const { context, kinds, test } = setup(true);
    const head = mergeFastForward(test, "feature");
    expect(await deliver(context)).toBe(0);
    ciStatus(test, head, "success");
    await deployAfterCi(context, head);
    expect(readPending(context.paths)).toMatchObject({ schema: 2, sha: head });
    expect(kinds()).not.toContain("deploy_failure");
    expect(kinds()).not.toContain("deploy_success");
  });

  it("binds the terminal outcome to the exact GitHub run attempt and deployment job", async () => {
    const { context, github, kinds, test } = setup(true);
    const head = mergeFastForward(test, "feature");
    expect(await deliver(context)).toBe(0);
    ciStatus(test, head, "success");
    github.sha = "a".repeat(40);
    await deployAfterCi(context, head);
    expect(readPending(context.paths)?.sha).toBe(head);
    github.sha = head;
    await deployAfterCi(context, head);
    expect(kinds()).toContain("deploy_success");
    expect(existsSync(context.paths.deployPending)).toBe(false);
    expect(readFileSync(context.paths.lastDeploySha, "utf8").trim()).toBe(head);
    const receipt = readFileSync(join(context.paths.deployDir, `${head}.completed`), "utf8");
    expect(JSON.parse(receipt)).toMatchObject({
      remote: { attempt: 2, jobId: 1234, runId: 789, state: "success" },
      sha: head,
    });
  });

  it("rejects an atomic delivery when its exact admission ref already points elsewhere", async () => {
    const { context, test } = setup(true);
    const before = originMain(test);
    const head = mergeFastForward(test, "feature");
    gitSync(test.origin, "tag", admissionRef(head).slice("refs/tags/".length), before);
    expect(await deliver(context)).toBe(1);
    expect(originMain(test)).toBe(before);
    expect(gitSync(test.origin, "rev-parse", admissionRef(head))).toBe(before);
    expect(readPending(context.paths)).toBeUndefined();
  });

  it("blocks missing producers and supersedes an older hosted deployment", async () => {
    const { context, test } = setup(true);
    const first = mergeFastForward(test, "first");
    expect(await deliver(context)).toBe(0);
    gitSync(test.repo, "rm", ".github/workflows/delivery-artifact.yml");
    const second = commitFile(test.repo, "second.txt", "second");
    expect(await deliver(context)).toBe(1);
    expect(originMain(test)).toBe(first);
    expect(existsSync(join(context.paths.dir, `gate-${second}`))).toBe(false);
    expect(existsSync(join(context.paths.gateLogsDir, `gate-${second.slice(0, 12)}`))).toBe(true);
    expect(readPending(context.paths)?.sha).toBe(first);
    mkdirSync(join(test.repo, ".github/workflows"), { recursive: true });
    commitFile(test.repo, ".github/workflows/delivery-artifact.yml", "name: Producer\n");
    const third = gitSync(test.repo, "rev-parse", "HEAD");
    expect(await deliver(context)).toBe(0);
    expect(existsSync(join(context.paths.deployDir, `${first}.superseded`))).toBe(true);
    expect(readPending(context.paths)?.sha).toBe(third);
  });
});

describe("shutdown", () => {
  function interruptible(test: TestProject, when: (spec: ExecSpec) => boolean, result: ExecResult) {
    const events = recordingEvents();
    const base = fakeExec(hostGate());
    const exec: Exec = (spec) => (when(spec) ? Promise.resolve(result) : base(spec));
    return { context: testContext(test, { events, exec }), events };
  }
  const killed: ExecResult = { signal: "SIGTERM", status: null, stderr: "", stdout: "" };

  it("ends quietly when a signal kills ls-remote, naming shutdown only during one", async () => {
    const test = makeProject();
    mergeFastForward(test, "feature");
    const { context, events } = interruptible(
      test,
      (spec) => spec.args.includes("ls-remote"),
      killed,
    );
    const shutdown = new AbortController();
    shutdown.abort();
    expect(await deliver(context, { signal: shutdown.signal })).toBe(1);
    expect(events.list).toEqual([]);
    expect(context.lines.at(-1)).toContain("info delivery stopped by the shutdown: ");
    expect(await deliver(context, { signal: new AbortController().signal })).toBe(1);
    expect(events.list).toEqual([]);
    expect(context.lines.at(-1)).toContain(
      "warning delivery stopped by a signal from outside the runner: ",
    );
  });

  it("still reports a genuine ls-remote failure", async () => {
    const test = makeProject();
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
    expect(await deliver(context)).toBe(1);
    expect(events.list.map(([kind]) => kind)).toEqual(["fetch_blocked"]);
  });

  it("reads no remote with nothing new, unless a push intent is left to settle", async () => {
    const test = makeProject();
    const head = mergeFastForward(test, "feature");
    const { context, events } = interruptible(test, (spec) => spec.args.includes("ls-remote"), {
      status: 128,
      stderr: "fatal: unable to access remote",
      stdout: "",
    });
    writeLines(context.paths.lastPushSha, head);
    expect(await deliver(context)).toBe(0);
    expect(events.list).toEqual([]);
    expect(context.lines.at(-1)).toBe("debug nothing new on main");

    writePushIntent(context.paths, { deploy: false, gated: false, key: "1", sha: head });
    expect(await deliver(context)).toBe(1);
    expect(events.list.map(([kind]) => kind)).toEqual(["fetch_blocked"]);
  });

  it("blocks a timed-out ls-remote before capturing an attempt, gating, or pushing", async () => {
    const { context, events, exec, gates, test } = setup();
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

    expect(await deliver({ ...context, exec: trackedExec }, { signal: shutdown.signal })).toBe(1);
    expect(calls.filter((spec) => spec.args.includes("ls-remote"))).toEqual([
      expect.objectContaining({
        command: "git",
        processGroup: true,
        signal: shutdown.signal,
        timeoutMs: 25_000,
      }),
    ]);
    expect(events.list.map(([kind]) => kind)).toEqual(["fetch_blocked"]);
    expect(events.list[0]?.[2]).toContain(timedOut.stderr);
    expect(gates()).toBe(0);
    expect(calls.some((spec) => spec.command === "git" && spec.args.includes("push"))).toBe(false);
    expect(originMain(test)).toBe(before);
  });

  it("records no gate failure when the shutdown signal stops the gate", async () => {
    const test = makeProject();
    const head = mergeFastForward(test, "feature");
    const gate = (spec: ExecSpec): boolean => spec.command === "sh";
    const { context, events } = interruptible(test, gate, killed);
    expect(await deliver(context)).toBe(1);
    expect(existsSync(join(test.project.busDir, "gate-failed", head))).toBe(false);
    expect(existsSync(join(test.project.busDir, `gate-${head}`))).toBe(false);
    expect(gitSync(test.repo, "worktree", "list", "--porcelain")).not.toContain("gate-");
    expect(events.list.map(([kind]) => kind)).toEqual(["attempt_captured"]);
    expect(originMain(test)).not.toBe(head);
  });
});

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

describe("unexpected delivery errors", () => {
  it("reports delivery_error for the attempt and gates the same SHA at the next delivery", async () => {
    const { context, events, exec, test } = setup();
    const head = mergeFastForward(test, "feature");
    const failing: Exec = (spec) =>
      spec.command === "git" && spec.args.includes("worktree") && spec.args.includes("add")
        ? Promise.reject(new Error("no space left on device"))
        : exec(spec);
    expect(await deliver({ ...context, exec: failing })).toBe(1);
    expect(events.list.at(-1)).toEqual([
      "delivery_error",
      String(context.clock.now()),
      expect.stringContaining("no space left on device"),
      head,
    ]);
    expect(events.list.at(-1)?.[2]).toMatch(/the next delivery retries it/);
    expect(existsSync(join(test.project.busDir, "gate-failed"))).toBe(false);
    expect(await deliver(context)).toBe(0);
    expect(originMain(test)).toBe(head);
  });

  it("removes the gate worktree after an unexpected error during the gate", async () => {
    const { context, events, exec, test } = setup();
    const head = mergeFastForward(test, "feature");
    const failing: Exec = (spec) =>
      spec.command === "git" && spec.args.includes("--porcelain=v1")
        ? Promise.reject(new Error("status unavailable"))
        : exec(spec);
    expect(await deliver({ ...context, exec: failing })).toBe(1);
    expect(events.list.at(-1)?.[2]).toContain("status unavailable");
    expect(existsSync(join(test.project.busDir, `gate-${head}`))).toBe(false);
    expect(gitSync(test.repo, "worktree", "list", "--porcelain")).not.toContain("gate-");
  });
});

describe("a gate that a crash ended", () => {
  it("removes the worktree it left, also once main has moved", async () => {
    const { context, test } = setup();
    const old = mergeFastForward(test, "feature");
    const left = join(test.project.busDir, `gate-${old}`);
    gitSync(test.repo, "worktree", "add", "-q", "--detach", left, old);
    const head = mergeFastForward(test, "next");
    expect(await deliver(context)).toBe(0);
    expect(originMain(test)).toBe(head);
    expect(existsSync(left)).toBe(false);
    expect(gitSync(test.repo, "worktree", "list", "--porcelain")).not.toContain("gate-");
  });
});

describe("forbidden tracked paths", () => {
  it("records the refusal against its SHA, names the path and waits for main to move", async () => {
    const { context, events, gates, test } = setup();
    const before = originMain(test);
    const head = mergeFastForward(test, "settings", ".env");
    expect(await deliver(context)).toBe(1);
    expect(gates()).toBe(0);
    expect(originMain(test)).toBe(before);
    expect(readFileSync(join(test.project.busDir, "gate-failed", head), "utf8")).toContain(
      "forbidden tracked path: .env",
    );
    expect(events.list.at(-1)?.[0]).toBe("gate_blocked");
    expect(events.list.at(-1)?.[2]).toContain("forbidden tracked path: .env");
    expect(events.list.at(-1)?.[2]).toMatch(/a fix merged on main is required\.$/);
    const count = events.list.length;
    expect(await deliver(context)).toBe(0);
    expect(gates()).toBe(0);
    expect(events.list.slice(count)).toEqual([]);
  });
});

describe("push intent", () => {
  const intent = (test: TestProject): string => join(test.project.busDir, "push-intent.json");

  it("records a push that landed before an interrupted delivery recorded it", async () => {
    const { context, events, exec, kinds, started, test } = setup();
    const head = mergeFastForward(test, "feature");
    const interrupted: Exec = async (spec) => {
      const result = await exec(spec);
      return spec.command === "git" && spec.args.includes("push")
        ? { signal: "SIGTERM", status: null, stderr: "", stdout: "" }
        : result;
    };
    expect(await deliver({ ...context, exec: interrupted })).toBe(1);
    expect(originMain(test)).toBe(head);
    expect(existsSync(join(test.project.busDir, `gate-${head}`))).toBe(false);
    expect(existsSync(context.paths.lastPushSha)).toBe(false);
    expect(kinds()).not.toContain("push");
    expect(existsSync(intent(test))).toBe(true);

    expect(await deliver(context)).toBe(0);
    expect(readFileSync(context.paths.lastPushSha, "utf8")).toBe(`${head}\n`);
    expect(events.list.filter(([kind]) => kind === "push")).toEqual([
      ["push", head, expect.stringContaining(head)],
    ]);
    expect(readFileSync(context.paths.lastDeploySkippedSha, "utf8")).toBe(`${head}\n`);
    expect(started).toEqual([head]);
    expect(existsSync(intent(test))).toBe(false);
  });

  it("reports a timed-out push that landed, then records it without gating again", async () => {
    const { context, events, exec, gates, started, test } = setup();
    const head = mergeFastForward(test, "feature");
    const shutdown = new AbortController();
    const pushes: ExecSpec[] = [];
    const timedOut: Exec = async (spec) => {
      const result = await exec(spec);
      if (spec.command !== "git" || !spec.args.includes("push")) {
        return result;
      }
      pushes.push(spec);
      return { signal: "SIGKILL", status: null, stderr: "", stdout: "", timedOut: true };
    };
    expect(await deliver({ ...context, exec: timedOut }, { signal: shutdown.signal })).toBe(1);
    expect(pushes).toEqual([
      expect.objectContaining({ processGroup: true, signal: shutdown.signal, timeoutMs: 600_000 }),
    ]);
    expect(originMain(test)).toBe(head);
    expect(events.list.filter(([kind]) => kind === "push_blocked")).toEqual([
      [
        "push_blocked",
        expect.any(String),
        expect.stringContaining(
          `push of main ${head} timed out after 10 minutes and was stopped; the next delivery ` +
            "records it if it landed; otherwise the next delivery retries it",
        ),
        head,
      ],
    ]);
    expect(existsSync(context.paths.lastPushSha)).toBe(false);
    expect(existsSync(intent(test))).toBe(true);

    expect(await deliver(context)).toBe(0);
    expect(readFileSync(context.paths.lastPushSha, "utf8")).toBe(`${head}\n`);
    expect(events.list.filter(([kind]) => kind === "push")).toHaveLength(1);
    expect(started).toEqual([head]);
    expect(gates()).toBe(1);
    expect(existsSync(intent(test))).toBe(false);
  });

  it("discards an intent whose SHA the remote main does not hold", async () => {
    const { context, kinds, started, test } = setup();
    writeFileSync(
      intent(test),
      `${JSON.stringify({ deploy: true, gated: true, key: "1", schema: 1, sha: "b".repeat(40) })}\n`,
    );
    expect(await deliver(context)).toBe(0);
    expect(existsSync(intent(test))).toBe(false);
    expect(kinds()).not.toContain("push");
    expect(started).toEqual([]);
  });
});
