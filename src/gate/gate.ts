// The gate for one integrated tree: the app's `gate` commands, run in order on the host.
//
// The departure checks out the local main HEAD SHA it gates in a detached scratch worktree.
// Source admission (identity.ts) first refuses a forbidden tracked path or any entry outside the
// commit's tree. Each command then runs with `sh -c` in that worktree, in its own process group,
// with its output in `<n>.log` of the attempt's gate-logs directory. The first nonzero exit fails
// the gate. Delivery Kit adds no isolation: the commands, for example Make targets that run the
// app's own container, provide any the app needs.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

import { assertNotInterrupted, type Exec, type ExecResult, Interrupted } from "../lib/exec.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { ForbiddenTrackedPath } from "../source-identity.ts";
import { checkGateSource } from "./identity.ts";

/** What a gate needs from the runner: its child processes, gate commands and shutdown signal. */
interface GateContext {
  readonly exec: Exec;
  readonly config: Pick<ProjectConfig, "gate">;
  readonly signal?: AbortSignal;
}

/** An upper bound for each gate command; its process group is stopped after it. */
const STEP_TIMEOUT_SECONDS = 4 * 3600;
/**
 * Seconds between SIGTERM and SIGKILL when a step's process group is stopped by its timeout or
 * the runner's shutdown; well within the 150 seconds `stop` waits for the runner.
 */
const STOP_GRACE_SECONDS = 30;
/** The most characters of a command that a failure names. */
const COMMAND_LABEL_LIMIT = 120;

/** A command as a failure names it: at most COMMAND_LABEL_LIMIT characters. */
export function commandLabel(command: string): string {
  return command.length <= COMMAND_LABEL_LIMIT
    ? command
    : `${command.slice(0, COMMAND_LABEL_LIMIT - 3)}...`;
}

/**
 * Digest of Git status plus the content of every file it reports, tracked and untracked, never
 * ignored stores. Compared before and after the gate.
 */
export async function treeFingerprint(exec: Exec, work: string): Promise<string> {
  // Untrimmed: a porcelain row may begin with a space.
  const status = await exec({
    args: ["-C", work, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    command: "git",
  });
  if (status.status !== 0) {
    throw new Error(`git status failed in ${work}: ${status.stderr.trim()}`);
  }
  const raw = status.stdout;
  const rows = raw.split("\0");
  const names: string[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] ?? "";
    if (row === "") {
      continue;
    }
    names.push(row.slice(3));
    if (/[RC]/.test(row.slice(0, 2))) {
      index += 1;
      names.push(rows[index] ?? "");
    }
  }
  const digest = createHash("sha256").update(raw);
  for (const name of names) {
    const path = join(work, name);
    digest.update(`\0${name}\0`);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        digest.update(`link:${readlinkSync(path)}`);
      } else if (stat.isFile()) {
        digest.update(readFileSync(path));
      } else {
        digest.update("missing");
      }
    } catch {
      digest.update("missing");
    }
  }
  return digest.digest("hex");
}

interface GateInput {
  /** The detached scratch worktree of the commit; every command runs in it. */
  readonly work: string;
  readonly sha: string;
  /** This attempt's gate-logs directory on the host. */
  readonly logs: string;
  /** Called with the verified commit before the first command runs. */
  readonly onCaptured?: (sha: string) => void;
}

/**
 * A `step` failure is a gate command that exited non-zero, timed out or ended by a signal: the
 * departure records gate-failed for the SHA. An `infrastructure` failure (a source admission
 * mismatch, a command that could not start, or a failed verification) records nothing, so the
 * next departure gates the same SHA again. A `refused` failure is source admission refusing a
 * forbidden tracked path before any command: the departure records gate-failed for the SHA.
 */
type GateOutcome =
  | { readonly ok: true; readonly output: string }
  | {
      readonly ok: false;
      readonly failure: "step";
      readonly stage: "full-gate";
      /** `step N (command) exited 1`, naming the 1-based step and its command. */
      readonly reason: string;
      readonly log: string;
    }
  | { readonly ok: false; readonly failure: "infrastructure"; readonly reason: string }
  | {
      readonly ok: false;
      readonly failure: "refused";
      readonly path: string;
      readonly reason: string;
    };

function blockedGate(reason: string): GateOutcome {
  return { failure: "infrastructure", ok: false, reason };
}

/** How a command that did not exit 0 ended. */
function ending(result: ExecResult): string {
  if (result.status !== null) {
    return `exited ${result.status}`;
  }
  // Any other SIGKILL, such as the kernel's out-of-memory killer, is reported as the signal.
  return result.timedOut === true
    ? `timed out after ${STEP_TIMEOUT_SECONDS / 3600} hours`
    : `ended by ${result.signal ?? "an unknown cause"}`;
}

/** Run each command in order; the first that does not exit 0 decides the outcome. */
async function runSteps(context: GateContext, input: GateInput): Promise<GateOutcome> {
  const passed: string[] = [];
  for (const [index, command] of context.config.gate.entries()) {
    const step = index + 1;
    const label = `step ${step} (${commandLabel(command)})`;
    const log = join(input.logs, `${step}.log`);
    const result = assertNotInterrupted(
      `gate ${label}`,
      // Steps run in order by design.
      // eslint-disable-next-line no-await-in-loop
      await context.exec({
        args: ["-c", command],
        command: "sh",
        cwd: input.work,
        logFile: log,
        processGroup: true,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
        killGraceMs: STOP_GRACE_SECONDS * 1000,
        timeoutMs: STEP_TIMEOUT_SECONDS * 1000,
      }),
    );
    if (result.status === null && result.signal === null) {
      return blockedGate(`gate ${label} could not start: ${result.stderr.trim()}`);
    }
    if (result.status !== 0) {
      return {
        failure: "step",
        log,
        ok: false,
        reason: `${label} ${ending(result)}`,
        stage: "full-gate",
      };
    }
    passed.push(`${label} passed`);
  }
  return { ok: true, output: passed.join("\n") };
}

/** A check after a passing gate: the reason to discard it, or undefined to keep it. */
type GateVerify = () => Promise<string | undefined>;

/** The verification that keeps every passing gate. */
export const noVerification: GateVerify = () => Promise.resolve(undefined);

/**
 * Admit the worktree's source, then run the gate commands in it. `verify` runs after a passing
 * gate and returns a reason to discard it.
 */
export async function runGate(
  context: GateContext,
  verify: GateVerify,
  input: GateInput,
): Promise<GateOutcome> {
  try {
    // Admission runs even without a listener: optional call arguments are not evaluated.
    const captured = await checkGateSource(context.exec, input);
    input.onCaptured?.(captured);
    const outcome = await runSteps(context, input);
    if (outcome.ok) {
      const problem = await verify();
      if (problem !== undefined) {
        return blockedGate(problem);
      }
    }
    return outcome;
  } catch (error) {
    if (error instanceof Interrupted) {
      throw error;
    }
    if (error instanceof ForbiddenTrackedPath) {
      return { failure: "refused", ok: false, path: error.path, reason: error.message };
    }
    return blockedGate(errorMessage(error));
  }
}
