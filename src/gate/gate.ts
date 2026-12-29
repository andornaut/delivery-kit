// Gate commands run on the host in a detached worktree of the captured commit.
// Projects that require isolation must provide it in their gate commands.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

import {
  assertNotInterrupted,
  type Exec,
  type ExecResult,
  rethrowInterrupted,
} from "../lib/exec.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { ForbiddenTrackedPath } from "../lib/tracked-paths.ts";
import { errorMessage } from "../lib/values.ts";
import { checkGateSource } from "./identity.ts";

interface GateContext {
  readonly exec: Exec;
  readonly config: Pick<ProjectConfig, "gate">;
  readonly signal?: AbortSignal;
}

/** An upper bound for each gate command; its process group is stopped after it. */
const STEP_TIMEOUT_SECONDS = 4 * 3600;
/**
 * Seconds between SIGTERM and SIGKILL when a step's process group is stopped by its timeout or
 * the runner's shutdown; well within the 150 seconds `runner stop` waits for the runner.
 */
const STOP_GRACE_SECONDS = 30;
const COMMAND_LABEL_LIMIT = 120;

function commandLabel(command: string): string {
  return command.length <= COMMAND_LABEL_LIMIT
    ? command
    : `${command.slice(0, COMMAND_LABEL_LIMIT - 3)}...`;
}

/** A digest of the file or symbolic link at `path`; `missing` for anything else. */
function contentDigest(path: string): string {
  try {
    const stat = lstatSync(path);
    const content = stat.isSymbolicLink()
      ? `link:${readlinkSync(path)}`
      : stat.isFile()
        ? readFileSync(path)
        : undefined;
    return content === undefined ? "missing" : createHash("sha256").update(content).digest("hex");
  } catch {
    return "missing";
  }
}

/** Compare both status and content: a modified file can change again without a new status. */
export async function treeFingerprint(
  exec: Exec,
  work: string,
): Promise<ReadonlyMap<string, string>> {
  // Untrimmed: a porcelain row may begin with a space.
  const status = await exec({
    args: ["-C", work, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    command: "git",
  });
  if (status.status !== 0) {
    throw new Error(`git status failed in ${work}: ${status.stderr.trim()}`);
  }
  const rows = status.stdout.split("\0");
  const files = new Map<string, string>();
  const add = (code: string, name: string): void => {
    files.set(name, `${code} ${contentDigest(join(work, name))}`);
  };
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] ?? "";
    if (row === "") {
      continue;
    }
    const code = row.slice(0, 2);
    add(code, row.slice(3));
    if (/[RC]/.test(code)) {
      index += 1;
      add(code, rows[index] ?? "");
    }
  }
  return files;
}

const CHANGED_LIMIT = 5;

/** The files that differ between two fingerprints as text, or undefined when none does. */
export function changedFiles(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string | undefined {
  const names = [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => before.get(name) !== after.get(name))
    .sort();
  const rest = names.length - CHANGED_LIMIT;
  const shown = names.slice(0, CHANGED_LIMIT).join(", ");
  return names.length === 0 ? undefined : `${shown}${rest > 0 ? ` and ${String(rest)} more` : ""}`;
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
 * A failed step or a forbidden path blocks scheduled retries of this SHA. Infrastructure
 * failures leave it eligible for another gate. SIGINT and SIGTERM interrupt the delivery
 * instead of producing a gate outcome.
 */
type GateOutcome =
  | { readonly ok: true; readonly output: string }
  | {
      readonly ok: false;
      readonly failure: "step";
      /** `step N (command) exited 1`, naming the 1-based step and its command. */
      readonly reason: string;
      readonly log: string;
    }
  | { readonly ok: false; readonly failure: "infrastructure"; readonly reason: string }
  | { readonly ok: false; readonly failure: "refused"; readonly reason: string };

function blockedGate(reason: string): GateOutcome {
  return { failure: "infrastructure", ok: false, reason };
}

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
      };
    }
    passed.push(`${label} passed`);
  }
  return { ok: true, output: passed.join("\n") };
}

/** A check after a passing gate: the reason to discard it, or undefined to keep it. */
type GateVerify = () => Promise<string | undefined>;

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
    rethrowInterrupted(error);
    if (error instanceof ForbiddenTrackedPath) {
      return { failure: "refused", ok: false, reason: error.message };
    }
    return blockedGate(errorMessage(error));
  }
}
