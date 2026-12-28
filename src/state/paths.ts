// The bus state directory layout. File names and encodings are persisted project
// state.
import { join } from "node:path";

export interface BusPaths {
  readonly dir: string;
  readonly runnerLock: string;
  /** Serializes scheduled and requested deliveries: gate, push and deploy staging. */
  readonly deliveryLock: string;
  /** One file per main SHA whose gate failed; no scheduled delivery gates it while its file exists. */
  readonly gateFailedDir: string;
  readonly activeDelivery: string;
  /** Desired delivery state and token-bound runner activities. */
  readonly deliveryControl: string;
  /** Serializes delivery-control.json updates. */
  readonly controlLock: string;
  readonly lastPush: string;
  readonly lastPushSha: string;
  /** The push a delivery is about to make, until its outcome is recorded. */
  readonly pushIntent: string;
  readonly lastDeploy: string;
  readonly lastDeploySha: string;
  readonly lastDeploySkippedSha: string;
  readonly deployPending: string;
  readonly deployDir: string;
  readonly ciDir: string;
  readonly requestsDir: string;
  readonly requestsLock: string;
  /** Pending Coordination Kit messages, one body file per message key. */
  readonly outboxDir: string;
  /** Messages Coordination Kit refused for good, kept for operator review. */
  readonly outboxParkedDir: string;
  /** The last SHA the runner saw complete: the base of the next deploy event's work range. */
  readonly lastCompleteSha: string;
  readonly gateLogsDir: string;
  /** The runner record: identity, token and loaded package. */
  readonly runnerJson: string;
  readonly runnerLog: string;
  /** The `--notify` addresses of the last `runner start`, one per line, for a start by systemd. */
  readonly runnerNotify: string;
  /** The stdout and stderr of a runner that `runner start` or systemd started. */
  readonly runnerOut: string;
}

export function busPaths(dir: string): BusPaths {
  const at = (name: string): string => join(dir, name);
  return {
    activeDelivery: at("active-delivery"),
    ciDir: at("ci"),
    controlLock: at("control.lock"),
    deliveryControl: at("delivery-control.json"),
    deliveryLock: at("delivery.lock"),
    deployDir: at("deploy"),
    deployPending: at("deploy-pending"),
    dir,
    gateFailedDir: at("gate-failed"),
    gateLogsDir: at("gate-logs"),
    lastCompleteSha: at("last-complete.sha"),
    lastDeploy: at("last-deploy"),
    lastDeploySha: at("last-deploy.sha"),
    lastDeploySkippedSha: at("last-deploy-skipped.sha"),
    lastPush: at("last-push"),
    lastPushSha: at("last-push.sha"),
    outboxDir: at("outbox"),
    outboxParkedDir: join(dir, "outbox", "parked"),
    pushIntent: at("push-intent.json"),
    requestsDir: at("requests"),
    requestsLock: join(dir, "requests", "requests.lock"),
    runnerJson: at("runner.json"),
    runnerLock: at("runner.lock"),
    runnerLog: at("runner.log"),
    runnerNotify: at("runner-notify"),
    runnerOut: at("runner.out"),
  };
}

/** The detached worktree in which the gate runs on `sha`. */
export function gateWorktreeDir(paths: BusPaths, sha: string): string {
  return join(paths.dir, `gate-${sha}`);
}

/** The name of a gate worktree in the bus directory. */
export const GATE_WORKTREE_NAME = /^gate-[0-9a-f]{40}$/u;

export function gateFailedFile(paths: BusPaths, sha: string): string {
  return join(paths.gateFailedDir, sha);
}

export function ciStatusFile(paths: BusPaths, sha: string): string {
  return join(paths.ciDir, `${sha}.status`);
}
