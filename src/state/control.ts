// Desired control and token-bound runner activities share one short atomic update lock.
import { readJsonIfExists, writeJsonDurable } from "../lib/durable.ts";
import { withLock } from "../lib/lock.ts";
import { compareText, errorMessage, isRecord, SHA_PATTERN } from "../lib/values.ts";
import { busPaths } from "./paths.ts";

type DesiredDeliveryState = "enabled" | "paused";
type DeliveryActivityState = "checking" | "deploying" | "failed";
type ObservedDeliveryState = DeliveryActivityState | "stopped" | "idle";

export interface ControlStore {
  readonly dir: string;
  readonly now?: () => string;
}

interface DesiredDeliveryInput {
  readonly state: DesiredDeliveryState;
  readonly reason: string;
}

interface DeliveryActivity {
  readonly state: DeliveryActivityState;
  readonly sha: string | null;
  readonly updatedAt: string;
}

interface DeliveryActivityInput {
  readonly id: string;
  readonly state: DeliveryActivityState;
  readonly sha: string | null;
}

interface DeliveryObservation extends Omit<DeliveryActivity, "state"> {
  readonly state: ObservedDeliveryState;
  readonly runnerToken: string;
}

interface DeliveryControl {
  readonly schema: 1;
  readonly revision: number;
  readonly desired: DesiredDeliveryInput & {
    readonly updatedAt: string;
    readonly revision: number;
  };
  readonly observed: DeliveryObservation | null;
  readonly activities: Readonly<Record<string, DeliveryActivity>>;
  readonly lastFailure?: DeliveryObservation | null;
}

export class ControlMissing extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path}: delivery control is missing; run delivery pause or delivery resume`);
    this.name = "ControlMissing";
    this.path = path;
  }
}

export class ControlInvalid extends Error {
  readonly path: string;

  /** `cause` is the read or parse failure, when there was one. */
  constructor(path: string, options?: { readonly cause: unknown }) {
    const reason =
      options === undefined ? "" : ` (${errorMessage(options.cause).replace(`${path}: `, "")})`;
    super(
      `${path}: delivery control is invalid or unreadable${reason}; repair it, or delete it and run ` +
        "delivery pause or delivery resume",
      options,
    );
    this.name = "ControlInvalid";
    this.path = path;
  }
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 4096;
}

function timestamp(value: unknown): boolean {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function revision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** Whether `value` has exactly the `required` keys, plus any of the `optional` ones. */
function keys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const names = Object.keys(value);
  return (
    required.every((name) => Object.hasOwn(value, name)) &&
    names.every((name) => required.includes(name) || optional.includes(name))
  );
}

const ACTIVITY_KEYS = ["sha", "state", "updatedAt"];
const OBSERVATION_KEYS = [...ACTIVITY_KEYS, "runnerToken"];

/** An activity, or with `observed` an observation, which adds `runnerToken`. */
function activity(value: unknown, observed = false): boolean {
  return (
    isRecord(value) &&
    keys(value, observed ? OBSERVATION_KEYS : ACTIVITY_KEYS) &&
    (value.sha === null || (typeof value.sha === "string" && SHA_PATTERN.test(value.sha))) &&
    timestamp(value.updatedAt) &&
    (value.state === "checking" ||
      value.state === "deploying" ||
      value.state === "failed" ||
      (observed && (value.state === "idle" || value.state === "stopped")))
  );
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(value);
}

function selected(
  activities: Readonly<Record<string, DeliveryActivity>>,
): DeliveryActivity | undefined {
  const priority = { checking: 1, deploying: 0, failed: 2 };
  const first = Object.entries(activities).sort(
    ([a, left], [b, right]) => priority[left.state] - priority[right.state] || compareText(a, b),
  )[0];
  return first?.[1];
}

function validateDeliveryControl(store: ControlStore, value: unknown): DeliveryControl {
  const invalid = (): never => {
    throw new ControlInvalid(busPaths(store.dir).deliveryControl);
  };
  if (
    !isRecord(value) ||
    !keys(value, ["activities", "desired", "observed", "revision", "schema"], ["lastFailure"]) ||
    value.schema !== 1 ||
    !revision(value.revision) ||
    !isRecord(value.desired) ||
    !keys(value.desired, ["reason", "revision", "state", "updatedAt"]) ||
    !revision(value.desired.revision) ||
    value.desired.revision > value.revision ||
    !timestamp(value.desired.updatedAt) ||
    !text(value.desired.reason) ||
    (value.desired.state !== "enabled" && value.desired.state !== "paused") ||
    !isRecord(value.activities)
  ) {
    return invalid();
  }
  if (
    value.observed !== null &&
    (!isRecord(value.observed) ||
      !activity(value.observed, true) ||
      !identifier(value.observed.runnerToken))
  ) {
    return invalid();
  }
  for (const [id, item] of Object.entries(value.activities)) {
    if (!identifier(id) || !activity(item)) {
      return invalid();
    }
  }
  const control = value as unknown as DeliveryControl;
  if (
    control.lastFailure != null &&
    (!activity(control.lastFailure, true) ||
      control.lastFailure.state !== "failed" ||
      !identifier(control.lastFailure.runnerToken) ||
      control.lastFailure.runnerToken !== control.observed?.runnerToken)
  ) {
    return invalid();
  }
  const active = selected(control.activities);
  if (
    active !== undefined &&
    (control.observed === null ||
      control.observed.state !== active.state ||
      control.observed.sha !== active.sha)
  ) {
    return invalid();
  }
  if (
    active === undefined &&
    (control.observed?.state === "checking" || control.observed?.state === "deploying")
  ) {
    return invalid();
  }
  return control;
}

/** Atomic rename permits read-only snapshots without creating a file or taking a lock. */
export function readDeliveryControl(store: ControlStore): DeliveryControl {
  const path = busPaths(store.dir).deliveryControl;
  let value: unknown;
  try {
    value = readJsonIfExists(path);
  } catch (error) {
    throw new ControlInvalid(path, { cause: error });
  }
  if (value === undefined) {
    throw new ControlMissing(path);
  }
  return validateDeliveryControl(store, value);
}

/** The record, or undefined when there is none. An invalid or unreadable one throws. */
function readIfPresent(store: ControlStore): DeliveryControl | undefined {
  try {
    return readDeliveryControl(store);
  } catch (error) {
    if (error instanceof ControlMissing) {
      return undefined;
    }
    throw error;
  }
}

function now(store: ControlStore): string {
  return store.now?.() ?? new Date().toISOString();
}

function persist(store: ControlStore, next: DeliveryControl): DeliveryControl {
  const valid = validateDeliveryControl(store, next);
  writeJsonDurable(busPaths(store.dir).deliveryControl, valid);
  return valid;
}

function locked<T>(store: ControlStore, action: () => T): T {
  return withLock(busPaths(store.dir).controlLock, action, { timeoutSeconds: 30 });
}

/** The operator CLI alone calls this. Missing state is initialized, corrupt state is preserved. */
export function setDesiredDelivery(
  store: ControlStore,
  input: DesiredDeliveryInput,
): DeliveryControl {
  return locked(store, () => {
    const current = readIfPresent(store);
    const nextRevision = (current?.revision ?? 0) + 1;
    return persist(store, {
      activities: current?.activities ?? {},
      desired: {
        reason: input.reason,
        revision: nextRevision,
        state: input.state,
        updatedAt: now(store),
      },
      lastFailure: current?.lastFailure ?? null,
      observed: current?.observed ?? null,
      revision: nextRevision,
      schema: 1,
    });
  });
}

/** The current record, or the configured initial desired state. Invalid state is preserved. */
function readOrInitialize(store: ControlStore, initiallyEnabled: boolean): DeliveryControl {
  const current = readIfPresent(store);
  if (current !== undefined) {
    return current;
  }
  return {
    activities: {},
    desired: {
      reason: initiallyEnabled
        ? "enabled on first claim"
        : "paused on first claim by configuration",
      revision: 1,
      state: initiallyEnabled ? "enabled" : "paused",
      updatedAt: now(store),
    },
    lastFailure: null,
    observed: null,
    revision: 1,
    schema: 1,
  };
}

/**
 * Caller must hold the resident singleton lock and use a fresh token for each incarnation. A
 * missing record uses the configured initial state; an invalid or unreadable one fails closed.
 */
export function claimDeliveryRunner(
  store: ControlStore,
  runnerToken: string,
  initiallyEnabled = true,
): DeliveryControl {
  return locked(store, () => {
    const current = readOrInitialize(store, initiallyEnabled);
    // Reclaiming the same incarnation must not erase already admitted work.
    if (current.observed?.runnerToken === runnerToken) {
      return current;
    }
    return persist(store, {
      ...current,
      activities: {},
      lastFailure: null,
      observed: { runnerToken, sha: null, state: "idle", updatedAt: now(store) },
      revision: current.revision + 1,
    });
  });
}

function mutateRunner(
  store: ControlStore,
  runnerToken: string,
  change: (current: DeliveryControl) => DeliveryControl | undefined,
): boolean {
  return locked(store, () => {
    const current = readDeliveryControl(store);
    if (current.observed?.runnerToken !== runnerToken) {
      return false;
    }
    const next = change(current);
    if (next === undefined) {
      return false;
    }
    persist(store, { ...next, revision: current.revision + 1 });
    return true;
  });
}

function withActivities(
  store: ControlStore,
  current: DeliveryControl,
  activities: Readonly<Record<string, DeliveryActivity>>,
): DeliveryControl {
  const active = selected(activities) ?? current.lastFailure ?? undefined;
  return {
    ...current,
    activities,
    observed: {
      runnerToken: current.observed?.runnerToken ?? "",
      sha: active?.sha ?? null,
      state: active?.state ?? "idle",
      updatedAt: now(store),
    },
  };
}

function start(
  store: ControlStore,
  runnerToken: string,
  resumed: boolean,
  input: DeliveryActivityInput,
): boolean {
  return mutateRunner(store, runnerToken, (current) => {
    if (
      (!resumed && current.desired.state !== "enabled") ||
      Object.hasOwn(current.activities, input.id) ||
      input.state === "failed"
    ) {
      return undefined;
    }
    return withActivities(
      store,
      { ...current, lastFailure: resumed ? (current.lastFailure ?? null) : null },
      {
        ...current.activities,
        [input.id]: { sha: input.sha, state: input.state, updatedAt: now(store) },
      },
    );
  });
}

/** The desired check and persisted admission linearize under control.lock. */
export function beginDeliveryActivity(
  store: ControlStore,
  runnerToken: string,
  input: DeliveryActivityInput,
): boolean {
  return start(store, runnerToken, false, input);
}

/** Trusted runner caller must prove this work was already persisted as unfinished CI/deploy. */
export function resumeDeliveryActivity(
  store: ControlStore,
  runnerToken: string,
  input: DeliveryActivityInput,
): boolean {
  return start(store, runnerToken, true, input);
}

/** Admitted work can progress after pause without seeking a new admission. */
export function updateDeliveryActivity(
  store: ControlStore,
  runnerToken: string,
  input: DeliveryActivityInput,
): boolean {
  return mutateRunner(store, runnerToken, (current) => {
    if (!Object.hasOwn(current.activities, input.id)) {
      return undefined;
    }
    const item = { sha: input.sha, state: input.state, updatedAt: now(store) };
    const lastFailure =
      input.state === "failed" ? { ...item, runnerToken } : (current.lastFailure ?? null);
    return withActivities(
      store,
      { ...current, lastFailure },
      {
        ...current.activities,
        [input.id]: item,
      },
    );
  });
}

export function endDeliveryActivity(store: ControlStore, runnerToken: string, id: string): boolean {
  return mutateRunner(store, runnerToken, (current) => {
    const ended = Object.hasOwn(current.activities, id) ? current.activities[id] : undefined;
    if (ended === undefined) {
      return undefined;
    }
    const activities = Object.fromEntries(
      Object.entries(current.activities).filter(([key]) => key !== id),
    );
    return withActivities(store, current, activities);
  });
}

export function setObservedDelivery(
  store: ControlStore,
  runnerToken: string,
  input: { readonly state: "stopped" | "failed"; readonly sha: string | null },
): boolean {
  return mutateRunner(store, runnerToken, (current) => {
    if (Object.keys(current.activities).length > 0) {
      return undefined;
    }
    return {
      ...current,
      lastFailure:
        input.state === "failed"
          ? { ...input, runnerToken, updatedAt: now(store) }
          : (current.lastFailure ?? null),
      observed: { ...input, runnerToken, updatedAt: now(store) },
    };
  });
}
