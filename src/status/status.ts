// The read-only singleton, idle and drain report. The report never reads /proc: the singleton
// test is a non-blocking flock on the same lock file.
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { VERSION } from "../compatibility.ts";
import { fileSha256, readRecord, readText, readTrimmed } from "../lib/files.ts";
import { lockHeld } from "../lib/lock.ts";
import { type Problem, Refusal } from "../lib/problems.ts";
import { errnoCode } from "../lib/values.ts";
import { unfinishedCiWatches } from "../state/ci.ts";
import { ControlInvalid, ControlMissing, readDeliveryControl } from "../state/control.ts";
import { deploymentReceipts } from "../state/deployment-receipts.ts";
import {
  readIdentity,
  recordedNotify,
  recordedProtocol,
  RUNNER_PROTOCOL,
} from "../state/identity.ts";
import { parkedCount, pendingCount } from "../state/outbox.ts";
import { type BusPaths, ciStatusFile } from "../state/paths.ts";
import { readPushIntent } from "../state/push-intent.ts";
import { parseRequestReceipt } from "../state/request-receipts.ts";
import { type ProvenanceReport, provenanceReport } from "./provenance.ts";

/** The directory's names ending in `suffix`; [] when it does not exist, null when unreadable. */
function namesEnding(directory: string, suffix: string): string[] | null {
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith(suffix))
      .sort();
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? [] : null;
  }
}

/** The commit of a push intent that no running delivery holds; an unusable one names none. */
function interruptedPush(paths: BusPaths, delivering: boolean): string | null {
  const intent = delivering ? undefined : readPushIntent(paths);
  return typeof intent === "object" ? intent.sha : null;
}

/**
 * Whether the configuration file still matches what the running runner loaded at startup:
 * `loaded`, `changed` (the runner keeps the loaded copy until it restarts) or `unknown`.
 */
function configStatus(identity: Record<string, unknown>): "changed" | "loaded" | "unknown" {
  const { config, config_sha256: loaded } = identity;
  if (typeof config !== "string" || typeof loaded !== "string") {
    return "unknown";
  }
  const onDisk = fileSha256(config);
  if (onDisk === null) {
    return "unknown";
  }
  return onDisk === loaded ? "loaded" : "changed";
}

interface StatusReport {
  readonly configStatus: "changed" | "loaded" | "unknown" | null;
  readonly control: ControlReport;
  readonly idle: boolean;
  readonly idleBlockers: string[];
  /** The commit of a push that was interrupted before its result was recorded, else null. */
  readonly interruptedPush: string | null;
  /** The message counts; null when the outbox cannot be read. */
  readonly outboxParked: number | null;
  /** The commits of delivery requests that wait until the project is resumed. */
  readonly pausedRequests: readonly string[];
  readonly outboxPending: number | null;
  readonly status: "not running" | "running";
  readonly [key: string]: unknown;
}

type ControlRecord = ReturnType<typeof readDeliveryControl>;
type MismatchReason =
  | "control_missing"
  | "control_invalid"
  | "observation_missing"
  | "observation_unattested"
  | "desired_enabled_observed_stopped";

interface ControlReport {
  readonly desired: ControlRecord["desired"] | null;
  readonly draining: boolean;
  readonly mismatch: boolean | null;
  readonly mismatchReason: MismatchReason | null;
  readonly observed: Omit<NonNullable<ControlRecord["observed"]>, "runnerToken"> | null;
  readonly observedStatus: "current" | "stale" | "unattested" | "missing" | "invalid";
}

type IdentityStatus = "absent" | "current" | "stale" | "unattested" | "unreadable";

/**
 * How far runner.json attests the running runner: `current` when runner.lock is held
 * and holds the identity's token, `unattested` when it is held with another token, `stale` when
 * it is free, and `absent` or `unreadable` for the file itself.
 */
export function identityStatus(
  running: boolean,
  lockToken: string | undefined,
  read: Record<string, unknown> | "unreadable" | null,
): IdentityStatus {
  if (read === "unreadable") {
    return "unreadable";
  }
  if (read === null) {
    return "absent";
  }
  if (!running) {
    return "stale";
  }
  return typeof read.token === "string" && read.token !== "" && read.token === lockToken
    ? "current"
    : "unattested";
}

/** What status reports of runner.json: only its PID, or null without a readable record. */
function reportedIdentity(
  identity: Record<string, unknown> | null,
): { readonly pid: number | null } | null {
  return identity === null ? null : { pid: typeof identity.pid === "number" ? identity.pid : null };
}

/** A runner's lock and identity record, as the reports compare them. */
interface Attestation {
  readonly identity: Record<string, unknown> | null;
  readonly identityStatus: IdentityStatus;
  readonly running: boolean;
  /** The token runner.lock holds. */
  readonly lockToken: string | undefined;
}

/** Read the lock and runner.json of the runner whose state is in `paths`. */
function readAttestation(paths: BusPaths): Attestation {
  const running = lockHeld(paths.runnerLock);
  const read = readIdentity(paths);
  const lockToken = readTrimmed(paths.runnerLock);
  return {
    identity: read === "unreadable" ? null : read,
    identityStatus: identityStatus(running, lockToken, read),
    lockToken,
    running,
  };
}

/** delivery-control.json, or which way it is unusable. */
function readControl(paths: BusPaths): ControlRecord | "invalid" | "missing" {
  try {
    return readDeliveryControl({ dir: paths.dir });
  } catch (error) {
    if (error instanceof ControlMissing) {
      return "missing";
    }
    if (error instanceof ControlInvalid) {
      return "invalid";
    }
    throw error;
  }
}

/** Compare persisted intent with an observation attested by the singleton's identity token. */
export function controlReport(
  attestation: Attestation,
  control: ControlRecord | "invalid" | "missing",
): ControlReport {
  const { identity, identityStatus: status, lockToken, running } = attestation;
  if (control === "missing" || control === "invalid") {
    const missing = control === "missing";
    return {
      desired: null,
      draining: false,
      mismatch: null,
      mismatchReason: missing ? "control_missing" : "control_invalid",
      observed: null,
      observedStatus: missing ? (running ? "unattested" : "missing") : "invalid",
    };
  }
  const { desired, observed } = control;
  const common = {
    desired: {
      reason: desired.reason,
      revision: desired.revision,
      state: desired.state,
      updatedAt: desired.updatedAt,
    },
    observed:
      observed === null
        ? null
        : { sha: observed.sha, state: observed.state, updatedAt: observed.updatedAt },
  } as const;
  if (observed === null) {
    return {
      ...common,
      draining: false,
      mismatch: null,
      mismatchReason: running ? "observation_unattested" : "observation_missing",
      observedStatus: running ? "unattested" : "missing",
    };
  }
  const token = identity?.token;
  const matches = typeof token === "string" && token !== "" && observed.runnerToken === token;
  // A stopped observation remains provable after shutdown, while idle and active observations
  // require a current singleton. The lock's retained token binds the shutdown to that identity.
  const stopped = !running && observed.state === "stopped" && matches && token === lockToken;
  const current = running && status === "current";
  const live = current && matches;
  if (!live && !stopped) {
    return {
      ...common,
      draining: false,
      mismatch: null,
      mismatchReason: "observation_unattested",
      observedStatus: current && !matches ? "stale" : "unattested",
    };
  }
  const active =
    Object.keys(control.activities).length > 0 ||
    observed.state === "checking" ||
    observed.state === "deploying";
  const mismatch = desired.state === "enabled" && observed.state === "stopped";
  return {
    ...common,
    draining: desired.state === "paused" && active,
    mismatch,
    mismatchReason: mismatch ? "desired_enabled_observed_stopped" : null,
    observedStatus: "current",
  };
}

/** The problem of a running runner that speaks another protocol than this Delivery Kit. */
function protocolProblems(resident: Record<string, unknown>): Problem[] {
  const protocol = recordedProtocol(resident);
  if (protocol === RUNNER_PROTOCOL) {
    return [];
  }
  const version = typeof resident.version === "string" ? resident.version : "of unknown version";
  return [
    {
      code: "runner-incompatible",
      message:
        `the running runner ${version} uses runner protocol ${String(protocol ?? "unknown")}, and this ` +
        `Delivery Kit ${VERSION} uses ${String(RUNNER_PROTOCOL)}; run runner stop, then runner start`,
    },
  ];
}

/** Refuse a command that exchanges files with a running runner of another protocol. */
export function assertRunnerProtocol(paths: BusPaths): void {
  const { identity, identityStatus: status } = readAttestation(paths);
  const [problem] = status === "current" && identity !== null ? protocolProblems(identity) : [];
  if (problem !== undefined) {
    throw new Refusal(problem.code, problem.message);
  }
}

/**
 * The workspace runner's singleton and identity report, with its provenance against `toolRoot` and
 * the `--notify` addresses and protocol of a current runner.
 */
export function runnerReport(
  paths: BusPaths,
  toolRoot: string | undefined,
): {
  readonly identity: { readonly pid: number | null } | null;
  readonly identityStatus: IdentityStatus;
  readonly notify: readonly string[] | null;
  readonly problems: readonly Problem[];
  readonly protocol: { readonly installed: number; readonly resident: number | null };
  readonly provenance: ProvenanceReport;
  readonly runnerLockHeld: boolean;
  readonly status: "not running" | "running";
} {
  const attestation = readAttestation(paths);
  const { identity, identityStatus: status, running } = attestation;
  const resident = status === "current" ? identity : null;
  return {
    identity: reportedIdentity(identity),
    identityStatus: status,
    notify: resident && recordedNotify(resident),
    problems: resident === null ? [] : protocolProblems(resident),
    protocol: { installed: RUNNER_PROTOCOL, resident: resident && recordedProtocol(resident) },
    provenance: provenanceReport(toolRoot, attestation),
    runnerLockHeld: running,
    status: running ? "running" : "not running",
  };
}

/** The idle blockers of the last push and the CI watches, and of each unreadable record of them. */
function pushBlockers(paths: BusPaths): string[] {
  const blockers: string[] = [];
  /** The record's text, undefined when absent, null when unreadable. */
  const read = (kind: "ci_status" | "last_push", file: string): string | null | undefined => {
    try {
      return readRecord(file);
    } catch (error) {
      blockers.push(`${kind}_unreadable: ${file} (${errnoCode(error) ?? "read failed"})`);
      return null;
    }
  };
  read("last_push", paths.lastPush);
  const pushed = read("last_push", paths.lastPushSha);
  const names = namesEnding(paths.ciDir, ".status");
  if (names === null) {
    return [...blockers, "ci_dir_unreadable"];
  }
  const files = new Set(names.map((name) => join(paths.ciDir, name)));
  if (pushed) {
    files.add(ciStatusFile(paths, pushed));
  }
  const records = new Map([...files].map((file) => [file, read("ci_status", file)]));
  for (const sha of unfinishedCiWatches(
    (name) => records.get(join(paths.ciDir, name)) ?? undefined,
    names,
  )) {
    blockers.push(`ci_watch:${sha}`);
  }
  if (pushed && records.get(ciStatusFile(paths, pushed)) === undefined) {
    blockers.push(`ci_watch_unrecorded:${pushed}`);
  }
  return blockers;
}

/**
 * The project status report, read only from its bus. The last push needs a CI record, because every
 * project watches CI. The project runner runs in the workspace runner's process, whose report holds the
 * identity.
 */
export function statusReport(paths: BusPaths): StatusReport {
  const attestation = readAttestation(paths);
  const { identity, identityStatus: status, running } = attestation;
  const blockers: string[] = [];
  if (status === "unreadable") {
    blockers.push("identity_unreadable");
  }
  if (readTrimmed(paths.activeDelivery)) {
    blockers.push("active_delivery");
  }
  const deployment = deploymentReceipts(paths);
  if (deployment.pending) {
    blockers.push("deploy_pending");
  }
  blockers.push(...deployment.blockers);
  blockers.push(...pushBlockers(paths));
  const requests = namesEnding(paths.requestsDir, ".json");
  if (requests === null) {
    blockers.push("requests_dir_unreadable");
  }
  const control = readControl(paths);
  // A paused project starts no request, and a pending one is kept, so it cannot hold up a stop.
  const paused = typeof control === "object" && control.desired.state === "paused";
  const pausedRequests: string[] = [];
  for (const name of requests ?? []) {
    const stem = name.slice(0, -".json".length);
    let value: string;
    try {
      value = parseRequestReceipt(readText(join(paths.requestsDir, name)) ?? "", stem).state;
    } catch {
      value = "unreadable";
    }
    if (value === "pending" && paused) {
      pausedRequests.push(stem);
    } else if (value === "pending" || value === "started" || value === "unreadable") {
      blockers.push(`request_${value}:${stem}`);
    }
  }
  if (namesEnding(paths.gateFailedDir, "") === null) {
    blockers.push("gate_failed_dir_unreadable");
  }
  const config = status === "current" && identity !== null ? configStatus(identity) : null;
  return {
    configStatus: config,
    control: controlReport(attestation, control),
    idle: blockers.length === 0,
    idleBlockers: blockers,
    interruptedPush: interruptedPush(paths, running && blockers.includes("active_delivery")),
    outboxParked: parkedCount(paths),
    outboxPending: pendingCount(paths),
    pausedRequests,
    status: running ? "running" : "not running",
  };
}
