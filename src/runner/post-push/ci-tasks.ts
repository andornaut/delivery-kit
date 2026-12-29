import { Interrupted } from "../../lib/exec.ts";
import { errorMessage } from "../../lib/values.ts";
import { readPending } from "../../state/deployment-receipts.ts";
import type { BusContext } from "../context.ts";
import { beginDeliveryWork, endDeliveryWork, updateDeliveryWork } from "../session.ts";
import { unfinishedCi, watchCi } from "./ci.ts";
import { recheckCi } from "./ci-recheck.ts";
import { deployAfterCi, NEXT_MINUTE, observeHostedDeployment, supersedeAfterCi } from "./deploy.ts";

interface Watch {
  activity: string | undefined;
  readonly task: Promise<void>;
}

/** In-runner CI watches, at most one per SHA. Aborted watches resume in the next runner. */
export class CiTasks {
  readonly #running = new Map<string, Watch>();
  readonly #signal: AbortSignal;
  #observation: Promise<void> | undefined;
  #recheck: Promise<void> | undefined;

  constructor(signal: AbortSignal) {
    this.#signal = signal;
  }

  /** Whether `error` is only the shutdown, which leaves the work to the next runner. */
  #stopped(error: unknown): boolean {
    return this.#signal.aborted && error instanceof Interrupted;
  }

  /** Log a failure in `run` of what the observer does again at its next minute. */
  #deferred(context: BusContext, run: string, what: string, error: unknown): void {
    if (!this.#stopped(error)) {
      const cause = errorMessage(error);
      context.log(`${what}: ${cause}; ${NEXT_MINUTE}`, context.repeats.level(run, cause));
    }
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
    const initial = beginDeliveryWork(context, "checking", sha, true);
    // The deployment of a pushed SHA runs once its CI passes.
    const task = watchCi(context, sha, { signal: this.#signal })
      .then(async (result) => {
        const { activity } = watch;
        if (result === "success") {
          await deployAfterCi(context, sha);
        } else if (result === "superseded") {
          await supersedeAfterCi(context, sha);
        } else if (result !== "busy" && activity !== undefined) {
          updateDeliveryWork(context, activity, "failed", sha);
        }
      })
      .catch((error: unknown) => {
        const { activity } = watch;
        if (activity !== undefined && !this.#signal.aborted) {
          updateDeliveryWork(context, activity, "failed", sha);
        }
        if (this.#stopped(error)) {
          return;
        }
        context.log(`CI and deployment of ${sha} not followed: ${errorMessage(error)}`, "error");
      })
      .finally(() => {
        if (watch.activity !== undefined) {
          endDeliveryWork(context, watch.activity);
        }
        this.#running.delete(sha);
      });
    const watch: Watch = { activity: initial, task };
    this.#running.set(sha, watch);
  }

  /** Attach observations once an operator repairs control that blocked the claim. */
  refresh(context: BusContext): void {
    for (const [sha, watch] of this.#running) {
      watch.activity ??= beginDeliveryWork(context, "checking", sha, true);
    }
  }

  /** Reconcile a hosted deployment on the existing observer cadence. */
  observeDeployment(context: BusContext): void {
    if (this.#observation !== undefined || this.#signal.aborted) {
      return;
    }
    try {
      const pending = readPending(context.paths);
      context.repeats.end("pending", "reading the pending deployment");
      if (pending === undefined) {
        return;
      }
      this.#observation = observeHostedDeployment(context, pending.sha)
        .then(() => context.repeats.end("outcome", "recording the deployment"))
        .catch((error: unknown) =>
          this.#deferred(context, "outcome", `deployment of ${pending.sha} not recorded`, error),
        )
        .finally(() => {
          this.#observation = undefined;
        });
    } catch (error) {
      const cause = errorMessage(error);
      context.log(
        `pending deployment unreadable: ${cause}`,
        context.repeats.level("pending", cause, "error"),
      );
    }
  }

  /** Perform a pending `delivery recheck` request on the observer cadence, one at a time. */
  recheck(context: BusContext): void {
    if (this.#recheck !== undefined || this.#signal.aborted) {
      return;
    }
    this.#recheck = recheckCi(context, { signal: this.#signal })
      .then(() => context.repeats.end("recheck", "the CI recheck"))
      .catch((error: unknown) => this.#deferred(context, "recheck", "CI recheck deferred", error))
      .finally(() => {
        this.#recheck = undefined;
      });
  }

  async drain(): Promise<void> {
    const watches = Array.from(this.#running.values(), ({ task }) => task);
    await Promise.all([...watches, this.#observation, this.#recheck]);
  }
}
