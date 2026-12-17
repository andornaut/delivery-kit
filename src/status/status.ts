// The read-only singleton, idle and drain report. The report never reads /proc: the singleton
// test is a non-blocking flock on the same lock files.
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { errnoCode, fileSha256, readText, readTrimmed } from "../lib/files.ts";
import { unfinishedCiWatches } from "../state/ci.ts";
import { ControlInvalid, ControlMissing, readDeliveryControl } from "../state/control.ts";
import { deploymentReceipts } from "../state/deployment-receipts.ts";
import { readIdentity } from "../state/identity.ts";
import { parkedCount, pendingCount } from "../state/outbox.ts";
import { type BusPaths, ciStatusFile, legacyOutboxIssue } from "../state/paths.ts";
import { parseRequestReceipt } from "../state/request-receipts.ts";
import { lockHeld } from "./locks.ts";
import { type ProvenanceReport, provenanceReport } from "./provenance.ts";

/** The directory's names ending in `suffix`; [] when it does not exist, null when unreadable. */
function jsonFiles(directory: string, suffix: string): string[] | null {
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith(suffix))
      .sort();
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? [] : null;
  }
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
  readonly deployment_receipt_blockers: readonly string[];
  readonly idle: boolean;
  readonly idle_blockers: string[];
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
  readonly desired_state: "enabled" | "paused" | "unknown";
  readonly desired_status: "valid" | "missing" | "invalid";
  readonly draining: boolean;
  readonly migration_required: boolean;
  readonly mismatch: boolean | null;
  readonly mismatch_reason: MismatchReason | null;
  readonly observed: Omit<NonNullable<ControlRecord["observed"]>, "runnerToken"> | null;
  readonly observed_status: "current" | "stale" | "unattested" | "missing" | "invalid";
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

/** What the control report compares the control record with. */
interface ControlAttestation {
  readonly identity: Record<string, unknown> | null;
  readonly identityStatus: IdentityStatus;
  readonly loopHeld: boolean;
  readonly running: boolean;
  /** The token runner.lock holds. */
  readonly lockToken: string | undefined;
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
  attestation: ControlAttestation,
  control: ControlRecord | "invalid" | "missing",
): ControlReport {
  const { identity, identityStatus: status, lockToken, loopHeld, running } = attestation;
  if (control === "missing" || control === "invalid") {
    const missing = control === "missing";
    return {
      desired: null,
      desired_state: "unknown",
      desired_status: missing ? "missing" : "invalid",
      draining: false,
      migration_required: !missing,
      mismatch: null,
      mismatch_reason: missing ? "control_missing" : "control_invalid",
      observed: null,
      observed_status: missing ? (running ? "unattested" : "missing") : "invalid",
    };
  }
  const { desired, observed } = control;
  const common = {
    desired: {
      reason: desired.reason,
      requester: desired.requester,
      revision: desired.revision,
      state: desired.state,
      updatedAt: desired.updatedAt,
    },
    desired_state: desired.state,
    desired_status: "valid",
    migration_required: false,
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
      mismatch_reason: running ? "observation_unattested" : "observation_missing",
      observed_status: running ? "unattested" : "missing",
    };
  }
  const token = identity?.token;
  const matches = typeof token === "string" && token !== "" && observed.runnerToken === token;
  // A stopped observation remains provable after shutdown, while idle and active observations
  // require a current singleton. The lock's retained token binds the shutdown to that identity.
  const stopped =
    !running && !loopHeld && observed.state === "stopped" && matches && token === lockToken;
  const live = running && loopHeld && status === "current" && matches;
  if (!live && !stopped) {
    return {
      ...common,
      draining: false,
      mismatch: null,
      mismatch_reason: "observation_unattested",
      observed_status:
        running && loopHeld && status === "current" && !matches ? "stale" : "unattested",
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
    mismatch_reason: mismatch ? "desired_enabled_observed_stopped" : null,
    observed_status: "current",
  };
}

/** The `--notify` addresses a runner record lists, or null when it lists none. */
function recordedNotify(identity: Record<string, unknown>): string[] | null {
  const { notify } = identity;
  return Array.isArray(notify) && notify.every((address) => typeof address === "string")
    ? (notify as string[])
    : null;
}

/**
 * The root runner's singleton and identity report, with its provenance against `toolRoot` and
 * the `--notify` addresses of a current runner.
 */
export function runnerReport(
  paths: BusPaths,
  toolRoot: string | undefined,
): {
  readonly identity: { readonly pid: number | null } | null;
  readonly identity_status: IdentityStatus;
  readonly loop_lock_held: boolean;
  readonly notify: readonly string[] | null;
  readonly provenance: ProvenanceReport;
  readonly runner_lock_held: boolean;
  readonly status: "not running" | "running";
} {
  const running = lockHeld(paths.runnerLock);
  const read = readIdentity(paths);
  const identity = read === "unreadable" ? null : read;
  const status = identityStatus(running, readTrimmed(paths.runnerLock), read);
  const loopHeld = lockHeld(paths.loopLock);
  return {
    identity:
      identity === null ? null : { pid: typeof identity.pid === "number" ? identity.pid : null },
    identity_status: status,
    loop_lock_held: loopHeld,
    notify: status === "current" && identity !== null ? recordedNotify(identity) : null,
    provenance: provenanceReport(toolRoot, { identity, identityStatus: status, loopHeld }),
    runner_lock_held: running,
    status: running ? "running" : "not running",
  };
}

/**
 * The app status report, read only from its bus. The last push needs a CI record, because every
 * app watches CI.
 */
export function statusReport(paths: BusPaths): StatusReport {
  const running = lockHeld(paths.runnerLock);
  const read = readIdentity(paths);
  const identity = read === "unreadable" ? null : read;
  const lockToken = readTrimmed(paths.runnerLock);
  const status = identityStatus(running, lockToken, read);
  const blockers: string[] = [];
  if (read === "unreadable") {
    blockers.push("identity_unreadable");
  }
  if (readTrimmed(paths.activeDeparture)) {
    blockers.push("active_delivery");
  }
  const deployment = deploymentReceipts(paths);
  if (deployment.pending) {
    blockers.push("deploy_retry_pending");
  }
  blockers.push(...deployment.blockers);
  const ci = jsonFiles(paths.ciDir, ".status");
  if (ci === null) {
    blockers.push("ci_dir_unreadable");
  }
  for (const sha of unfinishedCiWatches((name) => readTrimmed(join(paths.ciDir, name)), ci ?? [])) {
    blockers.push(`ci_watch:${sha}`);
  }
  const pushed = readTrimmed(paths.lastPushSha);
  if (pushed && readText(ciStatusFile(paths, pushed)) === undefined) {
    blockers.push(`ci_watch_unrecorded:${pushed}`);
  }
  const requests = jsonFiles(paths.requestsDir, ".json");
  if (requests === null) {
    blockers.push("requests_dir_unreadable");
  }
  for (const name of requests ?? []) {
    const stem = name.slice(0, -".json".length);
    // A readable receipt is named by its key; an unreadable one by its file stem.
    let value: string;
    let label = stem;
    try {
      const record = parseRequestReceipt(readText(join(paths.requestsDir, name)) ?? "", stem);
      value = record.state;
      label = record.key;
    } catch {
      value = "unreadable";
    }
    if (value === "pending" || value === "started" || value === "unreadable") {
      blockers.push(`request_${value}:${label}`);
    }
  }
  const legacy = legacyOutboxIssue(paths);
  if (legacy !== undefined) {
    blockers.push(legacy.blocker);
  }
  const gateFailed = jsonFiles(paths.gateFailedDir, "");
  if (gateFailed === null) {
    blockers.push("gate_failed_dir_unreadable");
  }
  const config = status === "current" && identity !== null ? configStatus(identity) : null;
  const loopHeld = lockHeld(paths.loopLock);
  return {
    config_status: config,
    control: controlReport(
      { identity, identityStatus: status, lockToken, loopHeld, running },
      readControl(paths),
    ),
    deployment_receipt_blockers: deployment.blockers,
    gate_failed: gateFailed ?? [],
    identity:
      identity === null ? null : { pid: typeof identity.pid === "number" ? identity.pid : null },
    identity_status: status,
    idle: blockers.length === 0,
    idle_blockers: blockers,
    loop_lock_held: loopHeld,
    outbox_parked: parkedCount(paths),
    outbox_pending: pendingCount(paths),
    runner_lock_held: running,
    status: running ? "running" : "not running",
  };
}
