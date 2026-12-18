import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import type { AppLocation } from "../lib/app.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { readDeliveryControl } from "../state/control.ts";
import { busPaths } from "../state/paths.ts";
import { receiptStem } from "../state/request-receipts.ts";
import { lockHeld } from "../status/locks.ts";
import { makeApp, manualClock, testContext } from "../testing/app.ts";
import { RootStopped, runRoot } from "./root.ts";

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 2000 && !condition(); attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

it("hosts each loadable app, logs one that is not, and refuses a second root runner", async () => {
  const test = makeApp();
  const cliPath = join(test.base, "cli.js");
  writeFileSync(cliPath, "loaded build");
  const paths = busPaths(join(test.root, ".delivery-kit"));
  const good: AppLocation = {
    config: test.app.configFile,
    id: test.app.id,
    name: test.app.name,
    repo: test.repo,
    sharedWith: [],
    state: test.app.busDir,
  };
  const brokenRepo = join(test.base, "broken");
  mkdirSync(brokenRepo);
  writeFileSync(join(brokenRepo, "delivery-kit.json"), '{"schema": 1}\n');
  const broken: AppLocation = {
    config: join(brokenRepo, "delivery-kit.json"),
    id: "broken",
    name: "broken",
    repo: brokenRepo,
    sharedWith: [],
    state: join(paths.dir, "apps", "broken", "bus"),
  };
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const controller = new AbortController();
  const clock = manualClock(Date.UTC(2026, 10, 4, 3, 15, 0) / 1000);
  const running = runRoot(
    { cliPath, log, notify: ["games-workspace"], signal: controller.signal },
    paths,
    [good, broken],
    () => testContext(test, { clock }),
  );
  const app = busPaths(test.app.busDir);
  await until(() => lockHeld(app.loopLock));
  expect([lockHeld(paths.runnerLock), lockHeld(paths.loopLock), lockHeld(app.runnerLock)]).toEqual([
    true,
    true,
    true,
  ]);
  expect(JSON.parse(readFileSync(paths.runnerJson, "utf8"))).toMatchObject({
    config: null,
    notify: ["games-workspace"],
    pid: process.pid,
    state_dir: paths.dir,
  });
  expect(lines[0]).toBe(
    `bus: root runner ${JSON.parse(readFileSync(paths.runnerJson, "utf8")).version} started; ` +
      `delivery apps: ${test.app.id}, broken`,
  );
  expect(lines[1]).toMatch(/^bus: broken: not started: .*delivery-kit\.json is invalid/u);
  await expect(
    runRoot({ cliPath, log, signal: controller.signal }, paths, [], () => testContext(test)),
  ).rejects.toThrow("a runner is already active for this Coordination Kit root");
  controller.abort();
  await running;
  expect(lines.at(-1)).toBe(`bus: ${test.app.id}: stopped`);
  expect([lockHeld(paths.runnerLock), lockHeld(app.runnerLock)]).toEqual([false, false]);
});

it("stops with every app's cause once no app runner is left", async () => {
  const test = makeApp();
  const paths = busPaths(join(test.root, ".delivery-kit"));
  const missing: AppLocation = {
    config: join(test.base, "missing", "delivery-kit.json"),
    id: "missing",
    name: "missing",
    repo: join(test.base, "missing"),
    sharedWith: [],
    state: join(paths.dir, "apps", "missing", "bus"),
  };
  const options = { log: () => undefined, signal: new AbortController().signal };
  const stopped = runRoot(options, paths, [missing], () => testContext(test));
  await expect(stopped).rejects.toThrow(/^no delivery app is running: missing: /u);
  await expect(stopped).rejects.toMatchObject({ refused: false });
  await expect(runRoot(options, paths, [], () => testContext(test))).rejects.toThrow(
    new RootStopped([]),
  );
  expect(lockHeld(paths.runnerLock)).toBe(false);
});

it("loads an app without loadLimit with twice the CPU count it reads at load", async () => {
  const test = makeApp((config) => {
    delete (config as Record<string, unknown>).loadLimit;
  });
  const paths = busPaths(join(test.root, ".delivery-kit"));
  const cliPath = join(test.base, "cli.js");
  writeFileSync(cliPath, "loaded build");
  const location: AppLocation = {
    config: test.app.configFile,
    id: test.app.id,
    name: test.app.name,
    repo: test.repo,
    sharedWith: [],
    state: test.app.busDir,
  };
  const loaded: ProjectConfig[] = [];
  const controller = new AbortController();
  const running = runRoot(
    { cliPath, cpus: () => 3, log: () => undefined, signal: controller.signal },
    paths,
    [location],
    (_app, config) => {
      loaded.push(config);
      return testContext(test);
    },
  );
  await until(() => lockHeld(busPaths(test.app.busDir).loopLock));
  controller.abort();
  await running;
  expect(loaded).toMatchObject([{ loadLimit: 6, loadLimitSource: "default" }]);
});

// CLEANUP (added 2026-12-17): remove once every Delivery Kit root has started an 18.x runner, which
// rewrites older control and request records before its app runners start.
it("rewrites older control and request records before an app runner claims the bus", async () => {
  const test = makeApp();
  const paths = busPaths(join(test.root, ".delivery-kit"));
  const app = busPaths(test.app.busDir);
  mkdirSync(app.requestsDir, { recursive: true });
  const updatedAt = "2026-11-01T08:00:00.000Z";
  writeFileSync(
    app.deliveryControl,
    JSON.stringify({
      activities: {},
      desired: { reason: "on", requester: "operator", revision: 1, state: "enabled", updatedAt },
      lastFailure: null,
      observed: { runnerToken: "token-1", sha: null, state: "stopped", updatedAt },
      revision: 2,
      schema: 1,
    }),
  );
  const cliPath = join(test.base, "cli.js");
  writeFileSync(cliPath, "loaded build");
  const legacy = join(app.requestsDir, "oneoff-1.json");
  writeFileSync(legacy, `{"head": "${"a".repeat(40)}", "id": "oneoff-1", "state": "started"}\n`);
  const lines: string[] = [];
  const controller = new AbortController();
  const location: AppLocation = {
    config: test.app.configFile,
    id: test.app.id,
    name: test.app.name,
    repo: test.repo,
    sharedWith: [],
    state: test.app.busDir,
  };
  const running = runRoot(
    { cliPath, log: (line) => lines.push(line), signal: controller.signal },
    paths,
    [location],
    () => testContext(test),
  );
  await until(() => lockHeld(app.loopLock));
  controller.abort();
  await running;
  expect(lines).toEqual(
    expect.arrayContaining([
      `bus: ${test.app.id}: migrated ${app.deliveryControl}`,
      `bus: ${test.app.id}: migrated ${legacy}`,
    ]),
  );
  expect(readDeliveryControl({ dir: test.app.busDir }).desired.requester).toBeNull();
  expect(existsSync(legacy)).toBe(false);
  expect(existsSync(join(app.requestsDir, `${receiptStem("oneoff-1")}.json`))).toBe(true);
});
