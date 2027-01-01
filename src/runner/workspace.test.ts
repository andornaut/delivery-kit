import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { holdLock, lockHeld } from "../lib/lock.ts";
import type { ProjectLocation } from "../lib/project.ts";
import { busPaths } from "../state/paths.ts";
import { makeProject, manualClock, recordingLog, testContext } from "../testing/project.ts";
import { until } from "../testing/wait.ts";
import { runWorkspace, WorkspaceStopped } from "./workspace.ts";

it("hosts each loadable project, logs one that is not, and refuses a second workspace runner", async () => {
  const test = makeProject();
  const cliPath = join(test.base, "cli.js");
  writeFileSync(cliPath, "loaded build");
  const paths = busPaths(join(test.workspace, ".delivery-kit"));
  const good: ProjectLocation = {
    config: test.project.configFile,
    id: test.project.id,
    repo: test.repo,
    sharedWith: [],
    state: test.project.busDir,
  };
  const brokenRepo = join(test.base, "broken");
  mkdirSync(brokenRepo);
  writeFileSync(join(brokenRepo, "delivery-kit.json"), '{"schema": 1}\n');
  const broken: ProjectLocation = {
    config: join(brokenRepo, "delivery-kit.json"),
    id: "broken",
    repo: brokenRepo,
    sharedWith: [],
    state: join(paths.dir, "projects", "broken", "bus"),
  };
  const lines: string[] = [];
  const log = (id?: string) => recordingLog(lines, id);
  const controller = new AbortController();
  const clock = manualClock(Date.UTC(2026, 10, 4, 3, 15, 0) / 1000);
  const context = testContext(test, { clock });
  const running = runWorkspace(
    {
      cliPath,
      log,
      notify: ["games-workspace"],
      signal: controller.signal,
      workspace: test.workspace,
    },
    paths,
    [good, broken],
    () => context,
  );
  const project = busPaths(test.project.busDir);
  await until(() => lockHeld(project.runnerLock));
  expect(lockHeld(paths.runnerLock)).toBe(true);
  expect(JSON.parse(readFileSync(paths.runnerJson, "utf8"))).toMatchObject({
    config: null,
    notify: ["games-workspace"],
    pid: process.pid,
    state_dir: paths.dir,
  });
  expect(lines[0]).toBe(
    `info started ${JSON.parse(readFileSync(paths.runnerJson, "utf8")).version} for workspace: ` +
      `projects ${test.project.id}, broken`,
  );
  expect(lines).toContainEqual(
    expect.stringMatching(/^error broken: not started: .*delivery-kit\.json: \/gate: is required/u),
  );
  await expect(
    runWorkspace({ cliPath, log, signal: controller.signal, workspace: "/w" }, paths, [], () =>
      testContext(test),
    ),
  ).rejects.toThrow("a runner is already active");
  controller.abort("SIGTERM");
  await running;
  expect(lines.slice(-2)).toEqual(["info stopping: SIGTERM", "info stopped"]);
  expect(context.lines.at(-1)).toBe("info stopped");
  expect([lockHeld(paths.runnerLock), lockHeld(project.runnerLock)]).toEqual([false, false]);
});

it("keeps the other projects running when one project's runner fails", async () => {
  const [good, other] = [makeProject(), makeProject()];
  const paths = busPaths(join(good.workspace, ".delivery-kit"));
  const location = (test: typeof good, id: string): ProjectLocation => ({
    config: test.project.configFile,
    id,
    repo: test.repo,
    sharedWith: [],
    state: test.project.busDir,
  });
  const holder = holdLock(busPaths(other.project.busDir).runnerLock);
  const lines: string[] = [];
  const controller = new AbortController();
  const contexts = { good: testContext(good), other: testContext(other) };
  const running = runWorkspace(
    {
      log: (id) => recordingLog(lines, id),
      signal: controller.signal,
      workspace: good.workspace,
    },
    paths,
    [location(good, "good"), location(other, "other")],
    (project) => contexts[project.id as keyof typeof contexts],
  );
  try {
    await until(() => lines.includes("error other: not started: a runner is already active"));
    await until(() => contexts.good.lines.some((line) => line.startsWith("info started: ")));
    expect(lockHeld(paths.runnerLock)).toBe(true);
  } finally {
    controller.abort("SIGTERM");
    await running;
    holder.release();
  }
  expect(contexts.good.lines.at(-1)).toBe("info stopped");
});

it("stops with every project's cause once no project runner is left", async () => {
  const test = makeProject();
  const paths = busPaths(join(test.workspace, ".delivery-kit"));
  const missing: ProjectLocation = {
    config: join(test.base, "missing", "delivery-kit.json"),
    id: "missing",
    repo: join(test.base, "missing"),
    sharedWith: [],
    state: join(paths.dir, "projects", "missing", "bus"),
  };
  const lines: string[] = [];
  const log = (id?: string) => recordingLog(lines, id);
  const options = { log, signal: new AbortController().signal, workspace: test.workspace };
  const stopped = runWorkspace(options, paths, [missing], () => testContext(test));
  await expect(stopped).rejects.toThrow(/^no delivery project is running: missing: /u);
  expect(lines).toEqual([
    expect.stringMatching(/^info started \S+ for workspace: projects missing$/u),
    expect.stringMatching(/^error missing: not started: /u),
    "error stopped: no delivery project is running",
  ]);
  await expect(runWorkspace(options, paths, [], () => testContext(test))).rejects.toThrow(
    new WorkspaceStopped([]),
  );
  expect(lockHeld(paths.runnerLock)).toBe(false);
});
