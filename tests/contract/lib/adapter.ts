// Command lines for the built CLI: `node dist/cli.js COMMAND [APP] [options]` from the Coordination
// Kit root, whose fake Coordination Kit lists the app's checkout. App commands get the fixture app;
// `run`, `start` and `stop` act on the root runner, and `run` and `start` also get the case's
// --notify options.
//
// Test hooks the CLI honours (environment overrides, never configuration):
// - DELIVERY_KIT_TEST_CLOCK: JSON file {epoch, realStartMs, speed}, plus optional
//   `clock-offsets` lines in the same directory; virtual seconds = epoch + sum(offsets) +
//   (Date.now() - realStartMs) * speed / 1000. Timers scale by the same speed.
// - PATH supplies fake git and gh; gate commands run with the real sh.
// - DELIVERY_KIT_TEST_LOADAVG: 0, so the host load never blocks a delivery.
// - DELIVERY_KIT_TEST_CPUS: the CPU count an omitted loadLimit doubles, ws.hostCpus (4 by default).
// - TZ is America/Toronto, the system time zone of scheduled minutes and log stamps.
// - The app checkout holds only what the case commits plus delivery-kit.json; Delivery Kit runs
//   from the built bundle, the root's one installation.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { KIT_ROOT, SHA, type Workspace, writeJson } from "./workspace.ts";

const CLI = join(KIT_ROOT, "dist", "cli.js");

export interface Command {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /**
   * A log file the command writes instead of stdout (the runner's runner.log). A resident started
   * from it replays the file's new content as stdout and stderr data.
   */
  logFile?: string;
}

export interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * The case's configuration as delivery-kit.json. Fields a case sets, including deliberately
 * invalid values, pass through unchanged.
 */
export function deliveryConfig(ws: Workspace): Record<string, unknown> {
  const c = structuredClone(ws.config) as Record<string, Record<string, unknown>>;
  // Cases spell "no exclusions" as an empty pattern; the configuration omits the field.
  if (c.deploy?.skipPattern === "") delete c.deploy.skipPattern;
  return c;
}

/** The top-level commands that take the fixture app as APP; the runner commands take none. */
const APP_COMMANDS = new Set(["check", "status"]);

/**
 * A command with the app's configuration and state context. The fixture app follows `status`,
 * `check` and each `delivery` verb.
 */
export function appCommand(ws: Workspace, words: string[]): Command {
  writeJson(ws.configFile, deliveryConfig(ws));
  const noun = words[0] === "delivery" || words[0] === "runner";
  const command = words.slice(0, noun ? 2 : 1);
  const rest = words.slice(command.length);
  const runner =
    words[0] === "runner" && ["run", "start"].includes(words[1] ?? "") ? ws.runnerOptions : [];
  const app = APP_COMMANDS.has(words[0] ?? "") || words[0] === "delivery" ? [ws.app] : [];
  return {
    argv: [process.execPath, CLI, "--format", "json", ...command, ...app, ...rest, ...runner],
    cwd: ws.coordinationRoot,
    env: {
      ...ws.baseEnv(),
      DELIVERY_KIT_TEST_CPUS: String(ws.hostCpus),
      DELIVERY_KIT_TEST_LOADAVG: "0",
    },
  };
}

/** A command line without configuration or state context. */
export function bareCommand(ws: Workspace, words: string[]): Command {
  return { argv: [process.execPath, CLI, ...words], cwd: ws.coordinationRoot, env: ws.baseEnv() };
}

/** The foreground root runner, whose output is its runner.log. */
export function runCommand(ws: Workspace): Command {
  return { ...appCommand(ws, ["runner", "run"]), logFile: join(ws.state, "runner.log") };
}

/**
 * Make new work available to the next delivery: local main moves to the scripted commit (an empty
 * list leaves nothing new).
 */
export function offer(ws: Workspace, branches: string[]): void {
  ws.updateControl((c) => {
    c.git = { ...c.git, localMain: branches.length ? (c.sha ?? SHA) : ws.remoteHead };
  });
}

export function execute(
  command: Command,
  options: { input?: string; timeoutMs?: number } = {},
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.argv[0]!, command.argv.slice(1), {
      cwd: command.cwd,
      env: command.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    // A command that should exit gets a generous ceiling; only a hung command reaches it.
    const timer = setTimeout(
      () => child.kill("SIGKILL"),
      Math.max(options.timeoutMs ?? 0, WAIT_CEILING_MS),
    );
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    // A command may exit before reading its input.
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });
}

/** Run an app command. */
export function cli(
  ws: Workspace,
  words: string[],
  options?: { input?: string; timeoutMs?: number },
): Promise<Result> {
  return execute(appCommand(ws, words), options);
}

export interface Resident {
  readonly child: ChildProcessWithoutNullStreams;
  readonly done: Promise<Result>;
  /** Poll until the predicate holds; throws with the runner output on timeout. */
  until(predicate: () => boolean, timeoutMs?: number): Promise<void>;
  /** SIGTERM the runner's process group, then SIGKILL stragglers. */
  stop(): Promise<Result>;
  /** Signal only the group leader, leaving detached children (CI watchers, flushers) running. */
  terminateLeader(): Promise<Result>;
  /** Output captured so far. */
  output(): { stdout: string; stderr: string };
}

/** Start a long-running command (the resident runner) in its own group. */
export function start(command: Command): Resident {
  const child = spawn(command.argv[0]!, command.argv.slice(1), {
    cwd: command.cwd,
    env: command.env,
    detached: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  // Replay only what this run appends: an earlier run's log already belongs to that run.
  let offset = command.logFile && existsSync(command.logFile) ? statSync(command.logFile).size : 0;
  const tail = () => {
    if (!command.logFile || !existsSync(command.logFile)) return;
    const content = readFileSync(command.logFile);
    if (content.length > offset) {
      // The runner writes one log; cases see it on both streams.
      child.stdout.emit("data", content.subarray(offset));
      child.stderr.emit("data", content.subarray(offset));
      offset = content.length;
    }
  };
  const tailer = command.logFile ? setInterval(tail, 50) : undefined;
  const done = new Promise<Result>((resolve) =>
    child.on("close", (code, signal) => {
      if (tailer) clearInterval(tailer);
      tail();
      resolve({ code, signal, stdout, stderr });
    }),
  );
  let finished = false;
  void done.then(() => (finished = true));
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      // Group already gone.
    }
  };
  return {
    child,
    done,
    async until(predicate, timeoutMs = WAIT_CEILING_MS) {
      const deadline = Date.now() + Math.max(timeoutMs, WAIT_CEILING_MS);
      while (!predicate()) {
        if (finished || Date.now() > deadline) {
          throw new Error(
            `${finished ? "resident exited" : "timed out"} before condition\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          );
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    output: () => ({ stdout, stderr }),
    async terminateLeader() {
      // `exit`, not `close`: surviving children may still hold the output pipes.
      const exited = new Promise<Result>((resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr })),
      );
      child.kill("SIGTERM");
      return exited;
    },
    async stop() {
      signalGroup("SIGTERM");
      const timer = setTimeout(() => signalGroup("SIGKILL"), 5_000);
      const result = await done;
      clearTimeout(timer);
      // Detached reporters share the group; never leave them running after a case.
      signalGroup("SIGKILL");
      return result;
    },
  };
}

export interface Runner extends Resident {
  /**
   * Resolve once the runner is armed: its observer has taken its starting clock reading and its
   * first sleep has begun, so a later clock change reaches the observer at its next wakeup.
   */
  armed(): Promise<void>;
}

/**
 * Start the resident runner. It re-reads its clock file on every clock reading. The app runner
 * starts its observer, whose first pass reads the clock and begins its sleep, before the
 * departure loop; the loop logs its schedule or one-off mode after its own first clock reading. That line,
 * replayed from this run's runner.log, is the armed signal.
 */
export function startRunner(ws: Workspace): Runner {
  const runner = start(runCommand(ws));
  return {
    ...runner,
    async armed() {
      await runner.until(() => /bus: (scheduled |one-off only)/u.test(runner.output().stdout));
    },
  };
}

/**
 * Start the resident runner with the virtual clock held at `epoch` until it is armed, then run
 * the clock from `epoch` at `speed`. Process startup consumes no virtual time, so the observer's
 * first reading is exactly `epoch` and its first wakeup is at the start of the next virtual
 * minute, however slowly the host starts the runner.
 */
export async function startRunnerAt(ws: Workspace, epoch: number, speed = 60): Promise<Runner> {
  ws.holdClock(epoch);
  const runner = startRunner(ws);
  try {
    await runner.armed();
  } catch (error) {
    await runner.stop();
    throw error;
  }
  ws.setClock(epoch, speed);
  return runner;
}

/** The least real time any condition wait allows; virtual-time conditions usually end sooner. */
export const WAIT_CEILING_MS = 120_000;
