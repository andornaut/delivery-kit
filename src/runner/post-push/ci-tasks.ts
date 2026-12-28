import { readPending } from "../../state/deployment-receipts.ts";
import type { BusContext } from "../context.ts";
import { beginDeliveryWork, endDeliveryWork, updateDeliveryWork } from "../session.ts";
import { unfinishedCi, watchCi } from "./ci.ts";
import { recheckCi } from "./ci-recheck.ts";
import { deployAfterCi, observeHostedDeployment, supersedeAfterCi } from "./deploy.ts";

/** In-runner CI watches, at most one per SHA. Aborted watches resume in the next runner. */
export class CiTasks {
  readonly #running = new Map<string, Promise<unknown>>();
  readonly #activities = new Map<string, string | undefined>();
  readonly #signal: AbortSignal;
  #observation: Promise<void> | undefined;
  #recheck: Promise<void> | undefined;

  constructor(signal: AbortSignal) {
    this.#signal = signal;
  }

  /** Resume the persisted watches before the runner admits a delivery. */
  resume(context: BusContext): void {
    for (const sha of unfinishedCi(context.paths)) {
      this.start(context, sha);
    }
  }

  start(context: BusContext, sha: string): void {
    if (this.#running.has(sha) || this.#signal.aborted) {
      return;
    }
    // startCi is called only for a recorded push or a persisted unfinished CI watch.
    this.#activities.set(sha, beginDeliveryWork(context, "checking", sha, true));
    // The deployment of a pushed SHA runs once its CI passes.
    const task = watchCi(context, sha, { signal: this.#signal })
      .then(async (result) => {
        const activity = this.#activities.get(sha);
        if (result === "success") {
          await deployAfterCi(context, sha);
        } else if (result === "superseded") {
          await supersedeAfterCi(context, sha);
        } else if (result !== "busy" && activity !== undefined) {
          updateDeliveryWork(context, activity, "failed", sha);
        }
      })
      .catch((error: unknown) => {
        const activity = this.#activities.get(sha);
        if (activity !== undefined && !this.#signal.aborted) {
          updateDeliveryWork(context, activity, "failed", sha);
        }
        context.log(`bus: CI watch ${sha} failed: ${String(error)}`, "error");
      })
      .finally(() => {
        const activity = this.#activities.get(sha);
        if (activity !== undefined) {
          endDeliveryWork(context, activity);
        }
        this.#running.delete(sha);
        this.#activities.delete(sha);
      });
    this.#running.set(sha, task);
  }

  /** Attach observations once an operator repairs control that blocked the claim. */
  refresh(context: BusContext): void {
    for (const [sha, activity] of this.#activities) {
      if (activity === undefined) {
        this.#activities.set(sha, beginDeliveryWork(context, "checking", sha, true));
      }
    }
  }

  /** Reconcile a hosted deployment on the existing observer cadence. */
  observeDeployment(context: BusContext): void {
    if (this.#observation !== undefined || this.#signal.aborted) {
      return;
    }
    try {
      const pending = readPending(context.paths);
      if (pending === undefined) {
        return;
      }
      this.#observation = observeHostedDeployment(context, pending.sha)
        .catch((error: unknown) =>
          context.log(`bus: hosted deployment observation deferred: ${String(error)}`, "warning"),
        )
        .finally(() => {
          this.#observation = undefined;
        });
    } catch (error) {
      context.log(`bus: hosted deployment state unreadable: ${String(error)}`, "error");
    }
  }

  /** Perform a pending `delivery recheck` request on the observer cadence, one at a time. */
  recheck(context: BusContext): void {
    if (this.#recheck !== undefined || this.#signal.aborted) {
      return;
    }
    this.#recheck = recheckCi(context, { signal: this.#signal })
      .catch((error: unknown) =>
        context.log(`bus: CI recheck deferred: ${String(error)}`, "warning"),
      )
      .finally(() => {
        this.#recheck = undefined;
      });
  }

  async drain(): Promise<void> {
    await Promise.all([...this.#running.values(), this.#observation, this.#recheck]);
  }

  get idle(): boolean {
    return (
      this.#running.size === 0 && this.#observation === undefined && this.#recheck === undefined
    );
  }
}
