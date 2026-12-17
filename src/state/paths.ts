// The bus state directory layout. File names and encodings are persisted app
// state.
import { lstatSync } from "node:fs";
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
  /** The unmigrated 6.0 event outbox. Its presence blocks startup. */
  readonly legacyOutbox: string;
  /** The last SHA the runner saw complete: the base of the next deploy event's work range. */
  readonly lastCompleteSha: string;
  readonly gateLogsDir: string;
  /**
   * The 15.x identity record, read only beside a 15.x runner.json.
   * CLEANUP (added 2026-12-17): remove once every root runs Delivery Kit 16.
   */
  readonly legacyIdentity: string;
  /** The runner record: identity, token and loaded package. */
  readonly runnerJson: string;
  readonly resourcesLog: string;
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
    legacyIdentity: at("runner.identity.json"),
    legacyOutbox: at("events"),
    loopLock: at("loop.lock"),
    outboxDir: at("outbox"),
    outboxParkedDir: join(dir, "outbox", "parked"),
    pushIntent: at("push-intent.json"),
    requestsDir: at("requests"),
    requestsLock: join(dir, "requests", "requests.lock"),
    resourcesLog: at("resources.log"),
    runnerJson: at("runner.json"),
    runnerLock: at("runner.lock"),
    runnerLog: at("runner.log"),
    runnerOut: at("runner.out"),
  };
}

/** Check the old outbox path without following symlinks or reading its contents. */
export function legacyOutboxIssue(paths: BusPaths):
  | {
      readonly blocker: "events_legacy_outbox" | "events_legacy_outbox_unreadable";
      readonly detail: string;
    }
  | undefined {
  try {
    if (lstatSync(paths.legacyOutbox, { throwIfNoEntry: false }) === undefined) {
      return undefined;
    }
  } catch (error) {
    return {
      blocker: "events_legacy_outbox_unreadable",
      detail: `cannot check the legacy event outbox at ${paths.legacyOutbox} (${String(error)})`,
    };
  }
  return {
    blocker: "events_legacy_outbox",
    detail:
      `legacy event outbox at ${paths.legacyOutbox}. Run Delivery Kit 6.1.2 with Coordination Kit ` +
      ">=2.0.1 <3.0.0 to import and drain it before starting this version",
  };
}

export function gateFailedFile(paths: BusPaths, sha: string): string {
  return join(paths.gateFailedDir, sha);
}

export function ciStatusFile(paths: BusPaths, sha: string): string {
  return join(paths.ciDir, `${sha}.status`);
}
