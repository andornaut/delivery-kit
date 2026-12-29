// Test fixtures for the bus: a scratch project that is a real Git checkout with a bare origin, fake
// gate commands and gh children, recorded events and a manual clock.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Clock } from "../lib/clock.ts";
import { type Exec, type ExecResult, type ExecSpec, spawnExec } from "../lib/exec.ts";
import { type Log, logText } from "../lib/log.ts";
import { CONFIG_FILE, type DeliveryProject, loadProject } from "../lib/project.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { type BusContext, busContext, type Events } from "../runner/context.ts";
import { DELIVERY_WORKFLOW_PATH } from "../runner/hosted-workflow.ts";
import type { EventAbout } from "../runner/messages.ts";
import { DELIVERY_JOB, DEPLOY_STEP } from "../runner/post-push/remote-deploy.ts";
import { bindDeliveryRunner } from "../runner/session.ts";
import { setDesiredDelivery } from "../state/control.ts";
import { TEST_KIT_VERSION } from "./coordination.ts";
import { FIXTURE_GITHUB_URL, fixtureProject, makeFixture, projectConfig } from "./fixtures.ts";

export const PROJECT = "archies-dog-walks";

/** A Coordination Kit for contexts that never send: they have no send loop. */
export const TEST_KIT = {
  cli: "/nonexistent/cli.js",
  version: TEST_KIT_VERSION,
  workspace: "/nonexistent",
};

// Commits in fixtures need an identity; children inherit it from the environment.
Object.assign(process.env, {
  GIT_AUTHOR_EMAIL: "bus@example.invalid",
  GIT_AUTHOR_NAME: "Bus Test",
  GIT_COMMITTER_EMAIL: "bus@example.invalid",
  GIT_COMMITTER_NAME: "Bus Test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});

export function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function commitFile(
  cwd: string,
  name: string,
  content: string,
  message = `change ${name}`,
): string {
  writeFileSync(join(cwd, name), content);
  gitSync(cwd, "add", "--", name);
  gitSync(cwd, "-c", "core.hooksPath=/dev/null", "commit", "--no-verify", "-qm", message);
  return gitSync(cwd, "rev-parse", "HEAD");
}

interface RecordedEvents extends Events {
  readonly list: [string, string, string, string?][];
  opens: number;
}

export function recordingEvents(): RecordedEvents {
  const list: RecordedEvents["list"] = [];
  const events = {
    emit(type: string, key: string, message: string, { sha }: EventAbout = {}) {
      list.push(sha === undefined ? [type, key, message] : [type, key, message, sha]);
      return true;
    },
    list,
    open() {
      events.opens += 1;
    },
    opens: 0,
  };
  return events;
}

interface ManualClock extends Clock {
  time: number;
}

/** A clock whose sleep advances time immediately and yields to the event loop. */
export function manualClock(start: number): ManualClock {
  const clock = {
    now: () => clock.time,
    sleep: async (seconds: number, signal?: AbortSignal) => {
      if (signal?.aborted !== true) {
        clock.time += Math.max(1, Math.ceil(seconds));
      }
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    },
    time: start,
  };
  return clock;
}

type FakeChild = (spec: ExecSpec) => ExecResult | Promise<ExecResult>;

export const ok = (stdout = ""): ExecResult => ({ status: 0, stderr: "", stdout });

/** The hosted deployment's two exact metadata endpoints. An empty SHA has no run yet. */
export function githubDeployment(
  spec: ExecSpec,
  repository: string,
  sha: string,
  conclusion = "success",
): ExecResult {
  const endpoint = spec.args.at(-1) ?? "";
  if (endpoint.includes("/attempts/2/jobs")) {
    return ok(
      JSON.stringify({
        jobs: [
          {
            conclusion,
            head_sha: sha,
            id: 1234,
            name: DELIVERY_JOB,
            run_id: 789,
            status: "completed",
            steps: [{ conclusion, name: DEPLOY_STEP, status: "completed" }],
          },
        ],
        total_count: 1,
      }),
    );
  }
  const repo = { full_name: repository, id: 871 };
  const run = {
    conclusion,
    event: "push",
    head_branch: "main",
    head_repository: repo,
    head_sha: sha,
    id: 789,
    path: DELIVERY_WORKFLOW_PATH,
    repository: repo,
    run_attempt: 2,
    run_number: 4,
    status: "completed",
  };
  return ok(
    JSON.stringify(
      sha === "" ? { total_count: 0, workflow_runs: [] } : { total_count: 1, workflow_runs: [run] },
    ),
  );
}

/** Real git; gate commands (sh) and gh go to `fake`, which records every call. */
export function fakeExec(fake: FakeChild): Exec & { calls: ExecSpec[] } {
  const calls: ExecSpec[] = [];
  const exec = (async (spec: ExecSpec) => {
    if (spec.command === "git") {
      return spawnExec(spec);
    }
    calls.push(spec);
    return fake(spec);
  }) as Exec & { calls: ExecSpec[] };
  exec.calls = calls;
  return exec;
}

/**
 * Gate commands that run for real with sh in the gate worktree, unless `step` returns a result
 * for one; any other child succeeds with no output.
 */
export function hostGate(step: (spec: ExecSpec) => ExecResult | undefined = () => undefined) {
  return (spec: ExecSpec): ExecResult | Promise<ExecResult> =>
    spec.command === "sh" ? (step(spec) ?? spawnExec(spec)) : ok();
}

export interface TestProject {
  readonly base: string;
  /** The workspace, listing the project. */
  readonly workspace: string;
  readonly project: DeliveryProject;
  readonly config: ProjectConfig;
  readonly origin: string;
  /** The project checkout the bus integrates in. */
  readonly repo: string;
}

export function makeProject(
  overrides: (config: Record<string, Record<string, unknown>>) => void = () => undefined,
): TestProject {
  const { base, repos, workspace } = makeFixture();
  const config = projectConfig() as Record<string, Record<string, unknown>>;
  overrides(config);
  const project = fixtureProject(workspace, repos[PROJECT]);
  writeFileSync(project.configFile, `${JSON.stringify(config, null, 2)}\n`);
  const origin = join(base, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  gitSync(project.repo, "add", "--", "delivery-kit.json");
  if (config.deploy !== undefined) {
    const workflows = join(project.repo, ".github/workflows");
    mkdirSync(workflows, { recursive: true });
    writeFileSync(join(workflows, "delivery-artifact.yml"), "name: Fixture producer\n");
    gitSync(project.repo, "add", "--", ".github/workflows/delivery-artifact.yml");
  }
  commitFile(project.repo, "README.md", "game\n", "initial");
  // The remote names its GitHub repository; Git reaches it at the scratch bare origin.
  gitSync(project.repo, "config", `url.${origin}.insteadOf`, FIXTURE_GITHUB_URL);
  gitSync(project.repo, "push", "-q", "origin", "main");
  gitSync(project.repo, "fetch", "-q", "origin");
  mkdirSync(project.busDir, { recursive: true });
  setDesiredDelivery(
    { dir: project.busDir },
    {
      reason: "explicit test fixture adoption",
      state: "enabled",
    },
  );
  const loaded = loadProject({
    config: join(project.repo, CONFIG_FILE),
    id: project.id,
    repo: project.repo,
    sharedWith: [],
    state: project.busDir,
  });
  return { base, config: loaded.config, origin, project, repo: project.repo, workspace };
}

/** A log that adds each line to `lines` as `LEVEL [PROJECT: ]MESSAGE`, with the text the log shows. */
export function recordingLog(lines: string[], project?: string): Log {
  const subject = project === undefined ? "" : `${project}: `;
  return (message, level = "info") => {
    lines.push(`${level} ${subject}${logText(message)}`);
  };
}

interface ContextParts {
  readonly exec?: Exec;
  readonly clock?: Clock;
  /** Defaults to recording events; "log" uses the runner's messages, logged to `lines`. */
  readonly events?: Events | "log";
  readonly startCi?: (sha: string) => void;
  /** Defaults to a workspace that lists the project. */
  readonly listed?: () => boolean;
}

export function testContext(
  test: TestProject,
  parts: ContextParts = {},
): BusContext & { lines: string[] } {
  const lines: string[] = [];
  const context = busContext(
    {
      clock: parts.clock ?? manualClock(1_800_000_000),
      ...(parts.events === "log" ? {} : { events: parts.events ?? recordingEvents() }),
      exec: parts.exec ?? fakeExec(() => ok()),
      listed: parts.listed ?? (() => true),
      log: recordingLog(lines),
      ...(parts.startCi === undefined ? {} : { startCi: parts.startCi }),
      // Unit expectations use America/Toronto stamps; the runner uses the system time zone.
      timezone: "America/Toronto",
    },
    { kit: TEST_KIT, notify: [] },
    test.project,
    test.config,
  );
  // A direct caller stands in for the runner, which binds its session after taking its locks.
  bindDeliveryRunner(context);
  return Object.assign(context, { lines });
}

/** Tech's merge: a feature branch with one commit, fast-forwarded into local main. */
export function mergeFastForward(
  test: TestProject,
  name: string,
  file = `${name.replace(/\W/g, "-")}.txt`,
): string {
  gitSync(test.repo, "checkout", "-q", "-b", name, "main");
  commitFile(test.repo, file, `${name}\n`);
  gitSync(test.repo, "checkout", "-q", "main");
  gitSync(test.repo, "merge", "-q", "--ff-only", name);
  return gitSync(test.repo, "rev-parse", "HEAD");
}

/** Tech's merge: a feature branch merged into a main that moved meanwhile, as a merge commit. */
export function mergeWithCommit(test: TestProject, name: string): string {
  gitSync(test.repo, "checkout", "-q", "-b", name, "main");
  commitFile(test.repo, `${name.replace(/\W/g, "-")}.txt`, `${name}\n`);
  gitSync(test.repo, "checkout", "-q", "main");
  commitFile(test.repo, `main-${name.replace(/\W/g, "-")}.txt`, "main\n");
  gitSync(test.repo, "-c", "core.hooksPath=/dev/null", "merge", "-q", "--no-ff", "--no-edit", name);
  return gitSync(test.repo, "rev-parse", "HEAD");
}
