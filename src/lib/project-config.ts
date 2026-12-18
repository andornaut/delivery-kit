// An app's committed delivery-kit.json: its delivery settings. It holds project values only: no
// app ID, conversation IDs, absolute paths or secret material. The app ID and display name come
// from Coordination Kit, by the app path that holds the file, and the Git settings from the
// checkout.
import type { GitSettings } from "./checkout.ts";
import { parseCron } from "./cron.ts";
import { readJson } from "./durable.ts";
import {
  checkArray,
  checkEnum,
  checkInteger,
  checkObject,
  checkString,
  Issues,
  type Json,
} from "./validate.ts";
import { isRecord } from "./values.ts";

export type LoadLimitSource = "configured" | "default";

/** The settings delivery-kit.json holds. */
export interface ProjectSettings {
  readonly schema: 1;
  /** A 5-field cron expression of scheduled deliveries, in system local time. */
  readonly cron: string;
  /** The gate commands, each run in order with `sh -c` in the exact-commit worktree. */
  readonly gate: readonly string[];
  /**
   * Deliveries start only below this one-minute load: the configured value, or twice the CPU
   * count when delivery-kit.json omits it.
   */
  readonly loadLimit: number;
  /** Whether `loadLimit` is set in delivery-kit.json (`configured`) or derived (`default`). */
  readonly loadLimitSource: LoadLimitSource;
  /** The CI watch settings; the whole section may be omitted. */
  readonly ci: {
    /** Default 60. */
    readonly pollSeconds: number;
    /** Default 1800. */
    readonly timeoutSeconds: number;
  };
  /** The deployment route; without it, Delivery Kit does not deploy. */
  readonly deploy?: { readonly mode: "cloudflare"; readonly skipPattern?: string };
}

/** An app's delivery settings with the Git settings of its checkout. */
export interface ProjectConfig extends ProjectSettings {
  readonly git: GitSettings;
}

/** The one-minute load limit of an app that omits `loadLimit`: twice the CPU count. */
function defaultLoadLimit(cpuCount: number): number {
  return 2 * cpuCount;
}

/** The CI watch settings an app may omit. */
const CI_DEFAULTS = { pollSeconds: 60, timeoutSeconds: 1800 } as const;

/** An app ID: lowercase letters, digits and hyphens, 1 to 64 characters. */
export const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
// An inline assignment of secret-like material in a command, such as `TOKEN=x npm ci`.
const INLINE_SECRET_PATTERN =
  /(^|\s)[A-Za-z_]*(SECRET|TOKEN|PASSW|API_?KEY|CREDENTIAL)[A-Za-z_]*=/i;

function checkCommand(issues: Issues, at: string, value: unknown): void {
  if (checkString(issues, at, null, value) && INLINE_SECRET_PATTERN.test(value)) {
    issues.add(
      at,
      "must not assign secret-like values; use the operator's existing authentication",
    );
  }
}

function checkCron(issues: Issues, value: unknown): void {
  if (checkString(issues, "/cron", null, value)) {
    try {
      parseCron(value);
    } catch (error) {
      issues.add("/cron", error instanceof Error ? error.message : String(error));
    }
  }
}

const GATE_POINTER =
  'replaced by an array of commands in Delivery Kit 17, such as ["make lint", "make test"]; ' +
  "image, install and step names are gone";

function checkGate(issues: Issues, value: unknown): void {
  if (isRecord(value)) {
    issues.add("/gate", GATE_POINTER);
    return;
  }
  if (checkArray(issues, "/gate", { nonEmpty: true }, value)) {
    value.forEach((command, index) => checkCommand(issues, `/gate/${index}`, command));
  }
}

function checkLoadLimit(issues: Issues, value: unknown): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
    issues.add("/loadLimit", "must be a number above 0; use pause to hold deliveries");
  }
}

function checkCi(issues: Issues, value: unknown): void {
  const optional = ["pollSeconds", "timeoutSeconds"];
  // The removed key gets a pointer instead of an unknown-key report.
  if (isRecord(value) && Object.hasOwn(value, "requiredNames")) {
    issues.add(
      "/ci/requiredNames",
      "removed; every push workflow run on the commit must pass; remove ci.requiredNames",
    );
    optional.push("requiredNames");
  }
  if (!checkObject(issues, "/ci", { optional, required: [] }, value)) {
    return;
  }
  if (value.pollSeconds !== undefined) {
    checkInteger(issues, "/ci/pollSeconds", { max: 3600, min: 1 }, value.pollSeconds);
  }
  if (value.timeoutSeconds !== undefined) {
    checkInteger(issues, "/ci/timeoutSeconds", { max: 86400, min: 1 }, value.timeoutSeconds);
  }
}

function checkDeploy(issues: Issues, value: unknown): void {
  if (!checkObject(issues, "/deploy", { optional: ["skipPattern"], required: ["mode"] }, value)) {
    return;
  }
  if (value.mode === "none") {
    issues.add("/deploy/mode", '"none" is refused; remove deploy for no deployment');
  } else {
    checkEnum(issues, "/deploy/mode", ["cloudflare"], value.mode);
  }
  if (
    value.skipPattern !== undefined &&
    checkString(issues, "/deploy/skipPattern", null, value.skipPattern)
  ) {
    try {
      new RegExp(value.skipPattern);
    } catch {
      issues.add("/deploy/skipPattern", "must be a valid regular expression");
    }
  }
}

const SECTIONS = ["schema", "cron", "gate"];

/** Whether an object value holds any of `keys`. */
function holds(value: unknown, keys: readonly string[]): boolean {
  return isRecord(value) && keys.some((key) => Object.hasOwn(value, key));
}

/** The cron expression equivalent to a removed `minutes` or `departures` list, as a hint. */
function cronHint(value: unknown): string {
  if (!holds(value, ["departures", "minutes"])) {
    return "";
  }
  const record = value as Json;
  const minutes = record.minutes ?? record.departures;
  const valid =
    Array.isArray(minutes) &&
    minutes.length > 0 &&
    minutes.every((minute) => typeof minute === "string" && /^[0-5][0-9]$/u.test(minute));
  const list = valid ? (minutes as string[]) : ["00"];
  const cron = `${list.map(Number).join(",")} * * * *`;
  return `; ${JSON.stringify(list)} becomes ${JSON.stringify(cron)}`;
}

/** Refused top-level keys, with the pointer each refused value gets. */
const REMOVED: Readonly<Record<string, (value: unknown) => string>> = {
  app: () =>
    "refused; Delivery Kit takes the app from Coordination Kit role list by the directory " +
    "holding this file",
  git: () => "removed in Delivery Kit 17; derived from the checkout's Git remote",
  name: () => "removed in Delivery Kit 17; set the display name in Coordination Kit apps.<id>.name",
  profile: () =>
    `removed in Delivery Kit 17; ci.pollSeconds (${CI_DEFAULTS.pollSeconds}), ci.timeoutSeconds ` +
    `(${CI_DEFAULTS.timeoutSeconds}) and loadLimit (twice the CPU count) default when omitted`,
  reports: () => "removed in Delivery Kit 17 with scheduled ticks; read delivery state with status",
  resources: (value) =>
    `replaced by top-level loadLimit in Delivery Kit 17${
      holds(value, ["cpus", "memoryMiB"])
        ? "; cpus and memoryMiB are removed with the gate container, and the gate commands provide " +
          "any isolation"
        : ""
    }`,
  schedule: (value) => `replaced by top-level cron in Delivery Kit 17${cronHint(value)}`,
};

function checkShape(issues: Issues, value: unknown): value is Json {
  const shape = { optional: ["ci", "deploy", "loadLimit"], required: SECTIONS };
  // A refused key gets a pointer instead of an unknown-key report.
  for (const [key, pointer] of Object.entries(REMOVED)) {
    if (isRecord(value) && Object.hasOwn(value, key)) {
      issues.add(`/${key}`, pointer(value[key]));
      shape.optional.push(key);
    }
  }
  if (!checkObject(issues, "", shape, value)) {
    return false;
  }
  if (value.schema !== 1) {
    issues.add("/schema", "must be 1");
  }
  return true;
}

/**
 * Validate every section of the delivery configuration. An omitted `loadLimit` becomes twice
 * `cpuCount`.
 */
export function validateProjectConfig(
  cpuCount: number,
  value: unknown,
  subject = "delivery-kit.json",
): ProjectSettings {
  const issues = new Issues();
  checkShape(issues, value);
  // Check every section present, so a missing section does not hide problems in the others.
  if (isRecord(value)) {
    const present = (key: string) => Object.hasOwn(value, key);
    if (present("cron")) {
      checkCron(issues, value.cron);
    }
    if (present("gate")) {
      checkGate(issues, value.gate);
    }
    checkLoadLimit(issues, value.loadLimit);
    if (present("ci")) {
      checkCi(issues, value.ci);
    }
    if (present("deploy")) {
      checkDeploy(issues, value.deploy);
    }
  }
  issues.throwIfAny(subject);
  const settings = value as Json;
  const configured = settings.loadLimit as number | undefined;
  return {
    ...settings,
    ci: { ...CI_DEFAULTS, ...(settings.ci as Json | undefined) },
    loadLimit: configured ?? defaultLoadLimit(cpuCount),
    loadLimitSource: configured === undefined ? "default" : "configured",
  } as ProjectSettings;
}

export function loadProjectConfig(cpuCount: number, path: string): ProjectSettings {
  return validateProjectConfig(cpuCount, readJson(path), path);
}
