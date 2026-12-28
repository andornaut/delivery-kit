import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import type { ProjectLocation } from "../lib/project.ts";
import { busPaths } from "../state/paths.ts";
import { lockHeld } from "../status/locks.ts";
import { makeProject, manualClock, recordingLog, testContext } from "../testing/project.ts";
import { until } from "../testing/wait.ts";
import { RootStopped, runRoot } from "./root.ts";

it("hosts each loadable project, logs one that is not, and refuses a second root runner", async () => {
  const test = makeProject();
  const cliPath = join(test.base, "cli.js");
  writeFileSync(cliPath, "loaded build");
  const paths = busPaths(join(test.root, ".delivery-kit"));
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
  const running = runRoot(
    { cliPath, log, notify: ["games-workspace"], signal: controller.signal },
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
    `info started ${JSON.parse(readFileSync(paths.runnerJson, "utf8")).version}: ` +
      `projects ${test.project.id}, broken`,
  );
  expect(lines).toContainEqual(
    expect.stringMatching(/^error broken: not started: .*delivery-kit\.json: \/gate: is required/u),
  );
  await expect(
    runRoot({ cliPath, log, signal: controller.signal }, paths, [], () => testContext(test)),
  ).rejects.toThrow("a runner is already active for this Coordination Kit root");
  controller.abort("SIGTERM");
  await running;
  expect(lines.slice(-2)).toEqual(["info stopping: SIGTERM", "info stopped"]);
  expect(context.lines.at(-1)).toBe("info stopped");
  expect([lockHeld(paths.runnerLock), lockHeld(project.runnerLock)]).toEqual([false, false]);
});

it("stops with every project's cause once no project runner is left", async () => {
  const test = makeProject();
  const paths = busPaths(join(test.root, ".delivery-kit"));
  const missing: ProjectLocation = {
    config: join(test.base, "missing", "delivery-kit.json"),
    id: "missing",
    repo: join(test.base, "missing"),
    sharedWith: [],
    state: join(paths.dir, "projects", "missing", "bus"),
  };
  const lines: string[] = [];
  const log = (id?: string) => recordingLog(lines, id);
  const options = { log, signal: new AbortController().signal };
  const stopped = runRoot(options, paths, [missing], () => testContext(test));
  await expect(stopped).rejects.toThrow(/^no delivery project is running: missing: /u);
  expect(lines).toEqual([
    expect.stringMatching(/^info started \S+: projects missing$/u),
    expect.stringMatching(/^error missing: not started: /u),
    "error stopped: no delivery project is running",
  ]);
  await expect(runRoot(options, paths, [], () => testContext(test))).rejects.toThrow(
    new RootStopped([]),
  );
  expect(lockHeld(paths.runnerLock)).toBe(false);
});
