// The bus state directory layout. File names and encodings are persisted app
// state.
import { join } from "node:path";

export interface BusPaths {
  readonly dir: string;
  readonly loopLock: string;
  readonly runnerLock: string;
  /** Serializes scheduled and requested departures: gate, push and deploy staging. */
  readonly departureLock: string;
  /** One file per main SHA whose gate failed; that SHA is never gated again. */
  readonly gateFailedDir: string;
  readonly activeDeparture: string;
  /** Desired delivery state and token-bound runner activities. */
  readonly deliveryControl: string;
  /** Serializes delivery-control.json updates. */
  readonly controlLock: string;
  readonly lastPush: string;
  readonly lastPushSha: string;
  /** The push a departure is about to make, until its outcome is recorded. */
  readonly pushIntent: string;
  readonly lastDeploy: string;
  readonly lastDeploySha: string;
  readonly lastDeploySkippedSha: string;
  /** The last pushed SHA whose deployment `deploy.mode` `none` disabled. */
  readonly lastDeployDisabledSha: string;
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
  /** The stdout and stderr of a runner that `start` spawned. */
  readonly runnerOut: string;
}

export function busPaths(dir: string): BusPaths {
  const at = (name: string): string => join(dir, name);
  return {
    activeDeparture: at("active-departure"),
    ciDir: at("ci"),
    controlLock: at("control.lock"),
    deliveryControl: at("delivery-control.json"),
    departureLock: at("departure.lock"),
    deployDir: at("deploy"),
    deployPending: at("deploy-pending"),
    dir,
    gateFailedDir: at("gate-failed"),
    gateLogsDir: at("gate-logs"),
    lastCompleteSha: at("last-complete.sha"),
    lastDeploy: at("last-deploy"),
    lastDeployDisabledSha: at("last-deploy-disabled.sha"),
    lastDeploySha: at("last-deploy.sha"),
    lastDeploySkippedSha: at("last-deploy-skipped.sha"),
    lastPush: at("last-push"),
    lastPushSha: at("last-push.sha"),
    loopLock: at("loop.lock"),
    outboxDir: at("outbox"),
    outboxParkedDir: join(dir, "outbox", "parked"),
    pushIntent: at("push-intent.json"),
    requestsDir: at("requests"),
    requestsLock: join(dir, "requests", "requests.lock"),
    runnerJson: at("runner.json"),
    runnerLock: at("runner.lock"),
    runnerLog: at("runner.log"),
    runnerOut: at("runner.out"),
  };
}

export function gateFailedFile(paths: BusPaths, sha: string): string {
  return join(paths.gateFailedDir, sha);
}

export function ciStatusFile(paths: BusPaths, sha: string): string {
  return join(paths.ciDir, `${sha}.status`);
}
