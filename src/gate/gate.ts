// The isolated gate for one integrated tree.
//
// One container per departure, named deterministically and labelled with its app, runs as uid
// 19001 in the checkout's group. The scratch worktree, checked out at the local main HEAD SHA
// the departure gates, is bound read-only; the container copies it into its own /tmp/work and
// verifies that the copy's tree is the commit's tree, so the gate never writes the checkout and
// runs on the exact commit.
// The install step runs with network access. When it passes and the commit's package-lock.json
// lists optional packages, the container must hold each one npm installs on its platform
// (optional-packages.ts). The container is then disconnected from every network, and the gate
// steps run. The host copies the gate logs out with docker cp; build outputs stay in the
// container, since production deploys are built in CI. The container is removed, also after a
// failure or timeout. The npm cache lives in the app's named volume.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

import { type Exec, type ExecResult, Interrupted } from "../lib/exec.ts";
import type { GateStep, ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { ForbiddenTrackedPath } from "../source-identity.ts";
import {
  checkoutMount,
  diagnostic,
  docker,
  npmCacheArgs,
  npmVolume,
  userArgs,
} from "./container.ts";
import {
  captureGateIdentity,
  GATE_GIT_ENV,
  GATE_WORK,
  type GateIdentity,
  releaseGateIdentity,
} from "./identity.ts";
import {
  effectiveOmit,
  expectedOptionalPackages,
  hasOptionalPackages,
  NO_NODE,
  parseInstallPlatform,
  platformScript,
  presenceScript,
  skippedOptionalReason,
} from "./optional-packages.ts";
import {
  copyGateLogs,
  GATE_LOGS,
  GATE_SOURCE,
  stageGateSource,
  verifyGateSource,
} from "./workspace.ts";

/** What a gate needs from the runner: its child processes, log, app and gate settings. */
interface GateContext {
  readonly exec: Exec;
  readonly log: (line: string) => void;
  readonly app: { readonly id: string };
  readonly config: Pick<ProjectConfig, "gate" | "resources">;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The step log name: a two-digit index and the step name with unsafe characters replaced. */
export function stepLogName(index: number, name: string): string {
  return `${String(index).padStart(2, "0")}-${name.replace(/[^A-Za-z0-9_.-]/g, "_")}.log`;
}

export const GATE_LABEL = "delivery-kit-gate";
/** An upper bound for install and for the gate steps; the container is removed after it. */
const GATE_TIMEOUT_SECONDS = 4 * 3600;

/** One `sh -c` script running every step in order, logging each to GATE_LOGS. */
export function gateScript(steps: readonly GateStep[]): string {
  const lines = ["set -e", GATE_GIT_ENV, `cd ${GATE_WORK}`];
  steps.forEach((step, index) => {
    const log = shellQuote(`${GATE_LOGS}/${stepLogName(index + 1, step.name)}`);
    lines.push(
      `printf "%s " ${shellQuote(step.name)}; { ${step.run}; } >${log} 2>&1 || ` +
        `{ echo FAIL; tail -30 ${log}; exit 1; }; echo ok`,
    );
  });
  return `${lines.join("\n")}\n`;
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

/** The deterministic container name of one departure's gate, keyed by its short HEAD SHA. */
function gateContainerName(app: string, departure: string): string {
  return `delivery-kit-gate-${app}-${departure}`;
}

function createArgs(
  context: GateContext,
  name: string,
  input: GateInput,
  identity: GateIdentity,
): string[] {
  const { app, config } = context;
  return [
    "create",
    "--name",
    name,
    "--label",
    `${GATE_LABEL}=${app.id}`,
    "--cpus",
    String(config.resources.cpus),
    "--memory",
    `${config.resources.memoryMiB}m`,
    ...userArgs(),
    ...checkoutMount(identity.copied, GATE_SOURCE),
    "-e",
    `WORKERS_CI_COMMIT_SHA=${input.sha}`,
    ...npmCacheArgs(npmVolume(app.id)),
    config.gate.image,
    "sleep",
    "infinity",
  ];
}

/**
 * Remove every gate container left for this app, for example by a stopped runner. Called
 * under departure.lock, so no gate of this app is running.
 */
async function removeLeftoverGates(context: GateContext): Promise<string[]> {
  const listed = await docker(context.exec, [
    "ps",
    "--all",
    "--filter",
    `label=${GATE_LABEL}=${context.app.id}`,
    "--format",
    "{{.Names}}",
  ]);
  const names = listed.status === 0 ? listed.stdout.split("\n").filter((name) => name !== "") : [];
  for (const name of names) {
    // eslint-disable-next-line no-await-in-loop
    await docker(context.exec, ["rm", "--force", name]);
  }
  return names;
}

interface GateInput {
  /** The scratch worktree the gate copies the commit from. */
  readonly work: string;
  readonly sha: string;
  /** This attempt's gate-logs directory on the host. */
  readonly logs: string;
  /** The short departure SHA that names the gate container. */
  readonly departure: string;
  /** Production deploys are built in CI. Skip the gate's build step and run only checks. */
  readonly checksOnly?: boolean;
  /** Called with the verified snapshot commit before gate execution. */
  readonly onCaptured?: (sha: string) => void;
}

/**
 * A `step` failure is install or a gate step exiting non-zero inside the running container: the
 * departure records gate-failed for the SHA. An `infrastructure` failure (Docker, the image, the
 * container, its network, an install that could not reach the registry or skipped a locked
 * optional package, a copy or the fingerprint check) records nothing, so the next
 * departure gates the same SHA again. A `refused` failure is source admission refusing a forbidden
 * tracked path before any container: the departure records gate-failed for the SHA.
 */
type GateOutcome =
  | { readonly ok: true; readonly output: string }
  | {
      readonly ok: false;
      readonly failure: "step";
      readonly stage: "full-gate" | "install";
      readonly reason: string;
    }
  | { readonly ok: false; readonly failure: "infrastructure"; readonly reason: string }
  | {
      readonly ok: false;
      readonly failure: "refused";
      readonly path: string;
      readonly reason: string;
    };

/** `docker exec` exits 125 when Docker itself fails, before or around the command. */
const DOCKER_EXEC_ERROR = 125;

function failed(stage: "full-gate" | "install", reason: string): GateOutcome {
  return { failure: "step", ok: false, reason, stage };
}

function blockedGate(reason: string): GateOutcome {
  return { failure: "infrastructure", ok: false, reason };
}

function timedOut(result: ExecResult): boolean {
  return result.status === null;
}

/** npm's codes for a registry or network fault: HTTP 5xx, DNS, refused, reset or timed-out sockets. */
const NETWORK_ERROR =
  /\bnpm (?:ERR!|error) code (?:E5\d\d|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|ESOCKETTIMEDOUT)\b/;

/** The install log's text, or "" when it cannot be read. */
function installLogText(log: string): string {
  try {
    return readFileSync(log, "utf8");
  } catch {
    return "";
  }
}

/** The install step's exit status and the text of its log. */
interface InstallResult {
  readonly status: number | null;
  readonly logText: string;
}

/**
 * The outcome an install step decides, or undefined when it passed. A Docker failure or a network
 * fault in the log, which a later departure may not meet, is an infrastructure failure; any other
 * non-zero exit or a timeout is an install step failure. `log` names the log in each reason.
 */
export function installOutcome(log: string, install: InstallResult): GateOutcome | undefined {
  const expired = install.status === null;
  if (install.status === DOCKER_EXEC_ERROR) {
    return blockedGate(`docker exec of the install step failed; see ${log}`);
  }
  if (install.status !== 0 && !expired && NETWORK_ERROR.test(install.logText)) {
    return blockedGate(`install could not reach the registry; see ${log}`);
  }
  if (install.status !== 0) {
    return failed("install", `install ${expired ? "TIMED OUT" : "FAIL"}; see ${log}`);
  }
  return undefined;
}

/** The checkout's package-lock.json, parsed, or undefined when it has none or it is not JSON. */
function readLock(root: string): unknown {
  try {
    return JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * After a passing install, the reason the gate container lacks an optional package that the
 * commit's package-lock.json lists for the container's platform, or undefined. `log` names the
 * install log.
 */
async function optionalPackagesProblem(
  context: GateContext,
  name: string,
  log: string,
  identity: GateIdentity,
): Promise<string | undefined> {
  const lock = readLock(identity.copied);
  if (!hasOptionalPackages(lock)) {
    return undefined;
  }
  const probe = await docker(context.exec, ["exec", name, "sh", "-c", platformScript(GATE_WORK)]);
  if (probe.status === NO_NODE) {
    return (
      `the gate image ${context.config.gate.image} has no node; ` +
      "checking the optional packages in package-lock.json needs it"
    );
  }
  const probed = probe.status === 0 ? parseInstallPlatform(probe.stdout) : undefined;
  if (probed === undefined) {
    return `reading the gate container's platform failed: ${diagnostic(probe)}`;
  }
  const platform = { ...probed, omit: effectiveOmit(probed.omit, context.config.gate.install) };
  const expected = expectedOptionalPackages(platform, lock);
  if (expected.length === 0) {
    return undefined;
  }
  const listed = await docker(context.exec, [
    "exec",
    name,
    "sh",
    "-c",
    presenceScript(GATE_WORK),
    "sh",
    ...expected,
  ]);
  if (listed.status !== 0) {
    return `listing the installed optional packages failed: ${diagnostic(listed)}`;
  }
  const present = listed.stdout.split("\n").filter((line) => line !== "");
  return skippedOptionalReason(log, platform, expected, present);
}

/** Whether the gate container may exist: false before `docker create` and after it fails. */
interface GateContainer {
  mayExist: boolean;
}

async function gate(
  context: GateContext,
  container: GateContainer,
  name: string,
  input: GateInput,
  identity: GateIdentity,
): Promise<GateOutcome> {
  const { gate: settings } = context.config;
  const steps =
    input.checksOnly === true
      ? settings.steps.filter(({ name }) => name !== "build")
      : settings.steps;
  if (input.checksOnly === true && steps.length === 0) {
    return blockedGate("configure at least one local check before the CI build");
  }
  const timeoutMs = GATE_TIMEOUT_SECONDS * 1000;
  container.mayExist = true;
  const created = await docker(context.exec, createArgs(context, name, input, identity));
  if (created.status !== 0) {
    // A create that exited with a status made no container; one killed by a signal may have.
    container.mayExist = created.status === null;
    return blockedGate(`docker create of the gate container failed: ${diagnostic(created)}`);
  }
  const started = await docker(context.exec, ["start", name]);
  if (started.status !== 0) {
    return blockedGate(`docker start of the gate container failed: ${diagnostic(started)}`);
  }
  const copyProblem = await stageGateSource(context.exec, settings.image, name, identity);
  if (copyProblem !== undefined) {
    return blockedGate(copyProblem);
  }
  if (settings.install !== "") {
    const log = join(input.logs, "install.log");
    const install = await docker(
      context.exec,
      ["exec", name, "sh", "-c", `${GATE_GIT_ENV} && cd ${GATE_WORK} && ${settings.install}`],
      log,
      timeoutMs,
    );
    const outcome = installOutcome(log, {
      logText: install.status === 0 ? "" : installLogText(log),
      status: install.status,
    });
    if (outcome !== undefined) {
      return outcome;
    }
    const skipped = await optionalPackagesProblem(context, name, log, identity);
    if (skipped !== undefined) {
      return blockedGate(skipped);
    }
  }
  // Every gate step runs without network: disconnect, then confirm only loopback remains.
  const detached = await docker(context.exec, ["network", "disconnect", "bridge", name]);
  if (detached.status !== 0) {
    return blockedGate(`docker network disconnect failed: ${diagnostic(detached)}`);
  }
  const offline = await docker(context.exec, [
    "exec",
    name,
    "sh",
    "-c",
    'test "$(ls /sys/class/net)" = lo',
  ]);
  if (offline.status !== 0) {
    return blockedGate("gate container still has a network interface; gate not run");
  }
  const identityProblem = await verifyGateSource(context.exec, name, identity);
  if (identityProblem !== undefined) {
    return blockedGate(identityProblem);
  }
  const result = await docker(
    context.exec,
    ["exec", name, "sh", "-c", gateScript(steps)],
    undefined,
    timeoutMs,
  );
  if (result.status === DOCKER_EXEC_ERROR) {
    return blockedGate(`docker exec of the gate steps failed: ${diagnostic(result)}`);
  }
  if (result.status !== 0) {
    const detail = timedOut(result) ? "gate TIMED OUT" : `${result.stdout}${result.stderr}`.trim();
    return failed("full-gate", detail);
  }
  return { ok: true, output: result.stdout };
}

/** A check after a passing gate: the reason to discard it, or undefined to keep it. */
type GateVerify = () => Promise<string | undefined>;

/** The verification that keeps every passing gate. */
export const noVerification: GateVerify = () => Promise.resolve(undefined);

/**
 * Run install then the offline gate in one departure container, copy results out and remove it.
 * `verify` runs after a passing gate and returns a reason to discard it.
 */
export async function runGate(
  context: GateContext,
  verify: GateVerify,
  input: GateInput,
): Promise<GateOutcome> {
  await removeLeftoverGates(context);
  const name = gateContainerName(context.app.id, input.departure);
  let outcome: GateOutcome = blockedGate("gate did not start");
  let identity: GateIdentity | undefined;
  const container: GateContainer = { mayExist: false };
  try {
    // Complete source-only admission precedes any source-bound image or entrypoint.
    identity = await captureGateIdentity(context.exec, input);
    input.onCaptured?.(identity.manifest.commit);
    outcome = await gate(context, container, name, input, identity);
    if (outcome.ok) {
      const problem = await verify();
      if (problem !== undefined) {
        outcome = blockedGate(problem);
      }
    }
    // Logs are copied out whatever the outcome.
    const copyProblem = await copyGateLogs(context.exec, name, input.logs);
    if (copyProblem !== undefined) {
      context.log(`gate logs not copied to ${input.logs}: ${copyProblem}`);
    }
  } catch (error) {
    if (error instanceof Interrupted) {
      throw error;
    }
    if (error instanceof ForbiddenTrackedPath) {
      outcome = { failure: "refused", ok: false, path: error.path, reason: error.message };
    } else if (outcome.ok || outcome.failure === "infrastructure") {
      // A step failure stays one; anything thrown around it (a docker cp, a git read) is not.
      outcome = blockedGate(errorMessage(error));
    }
  } finally {
    const removed = await docker(context.exec, ["rm", "--force", name]);
    if (identity !== undefined) {
      // A container that was never created holds no mount of the stage.
      let absent = !container.mayExist || removed.status === 0;
      if (!absent) {
        const listed = await docker(context.exec, [
          "ps",
          "--all",
          "--filter",
          `name=${name}`,
          "--format",
          "{{.Names}}",
        ]);
        absent = listed.status === 0 && !listed.stdout.split("\n").includes(name);
      }
      if (absent) {
        releaseGateIdentity(identity);
      } else {
        context.log(`gate removal failed; approved source stage retained at ${identity.directory}`);
        if (outcome.ok) {
          outcome = blockedGate("gate container removal failed; approved source stage retained");
        }
      }
    }
  }
  return outcome;
}
