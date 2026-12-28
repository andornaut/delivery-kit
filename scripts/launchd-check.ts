// Run the built runner as a launchd agent of the current user: install, start, crash, stop and a
// start that fails, with the fake Coordination Kit. Only for a disposable GitHub macOS runner, since
// it writes to ~/Library/LaunchAgents and loads the agent.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { installFakeCoordinationKit } from "../src/testing/coordination.ts";
import { makeProject, PROJECT } from "../src/testing/project.ts";

if (process.platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true") {
  throw new Error("this check installs a launchd agent and runs only on a GitHub macOS runner");
}

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** launchd waits 30 s before it starts a runner that ended again. */
const RESTART_WAIT_MS = 90_000;

const { base, repo, workspace } = makeProject((config) => {
  delete config.cron;
  delete config.deploy;
});
installFakeCoordinationKit(workspace, { [PROJECT]: repo });
const kit = join(workspace, "node_modules", "@andornaut", "delivery-kit");
symlinkSync(KIT, kit);

const cli = (...args: string[]) =>
  spawnSync(process.execPath, [join(kit, "dist", "cli.js"), "--workspace", workspace, ...args], {
    encoding: "utf8",
  });

function json(...args: string[]): Record<string, unknown> {
  const { status, stderr, stdout } = cli("--format", "json", ...args);
  assert.equal(status, 0, `${args.join(" ")}: ${stderr}${stdout}`);
  return JSON.parse(stdout) as Record<string, unknown>;
}

interface Runner {
  readonly identity: { readonly pid: number } | null;
  readonly status: string;
  readonly service: string | null;
  readonly serviceOutdated: boolean | null;
}
const runner = () => json("status").runner as Runner;

const printed = cli("runner", "service");
assert.equal(printed.status, 0, printed.stderr);
const draft = join(base, "agent.plist");
writeFileSync(draft, printed.stdout);
execFileSync("plutil", ["-lint", draft], { stdio: "inherit" });
const label = execFileSync("plutil", ["-extract", "Label", "raw", draft], {
  encoding: "utf8",
}).trim();
const agents = join(homedir(), "Library", "LaunchAgents");
const plist = join(agents, `${label}.plist`);
const service = `gui/${String(process.getuid?.())}/${label}`;
const loaded = () => spawnSync("launchctl", ["print", service], { stdio: "ignore" }).status;

function step(name: string): void {
  console.log(`launchd: ${name}`);
}

function assertUnloaded(): void {
  assert.equal(loaded(), 113, "the agent is still loaded, or launchctl has another exit status");
}

function start(): number {
  const result = json("runner", "start");
  assert.deepEqual([result.method, result.started], ["spawn", true]);
  const { identity, status, service: name } = runner();
  assert.deepEqual([identity?.pid, status, name], [result.pid, "running", label]);
  return result.pid as number;
}

mkdirSync(agents, { recursive: true });
writeFileSync(plist, printed.stdout);
try {
  step("start");
  assertUnloaded();
  assert.equal(runner().serviceOutdated, false);
  const first = start();

  step("start again after a crash");
  process.kill(first, "SIGKILL");
  const deadline = Date.now() + RESTART_WAIT_MS;
  let next = runner();
  while (next.status !== "running" || next.identity?.pid === first) {
    assert.ok(Date.now() < deadline, "launchd did not start the runner again");
    await sleep(1000);
    next = runner();
  }
  assert.equal(next.service, label);

  step("stop");
  const stopped = json("runner", "stop");
  assert.deepEqual([stopped.method, stopped.pid], ["signal", next.identity?.pid]);
  assertUnloaded();

  step("start right after a stop, then stop while launchd waits to start it again");
  process.kill(start(), "SIGKILL");
  assert.equal(json("runner", "stop").method, "none");
  assertUnloaded();

  step("a start that fails");
  execFileSync("plutil", ["-replace", "ProgramArguments.0", "-string", "/usr/bin/false", plist]);
  execFileSync("plutil", ["-replace", "ExitTimeOut", "-integer", "90", plist]);
  assert.equal(runner().serviceOutdated, true);
  const failed = cli("runner", "start");
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /exited during startup; see .*runner\.out/u);
  assertUnloaded();
  step("passed");
} catch (error) {
  for (const name of ["runner.out", "runner.log"]) {
    const file = join(workspace, ".delivery-kit", name);
    console.error(`${name}:\n${existsSync(file) ? readFileSync(file, "utf8") : "missing"}`);
  }
  throw error;
} finally {
  spawnSync("launchctl", ["bootout", service], { stdio: "ignore" });
  rmSync(plist, { force: true });
  rmSync(base, { force: true, recursive: true });
}
