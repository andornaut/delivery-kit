// An app's committed delivery-kit.json: its delivery settings. It holds project values only: no
// app ID, conversation IDs, absolute paths or secret material. The app ID and display name come
// from Coordination Kit, by the app path that holds the file, and the Git settings from the
// checkout.
import type { GitSettings } from "./checkout.ts";
import { parseCron } from "./cron.ts";
import { readJson } from "./durable.ts";
import {
  checkEnum,
  checkInteger,
  checkNonEmptyArray,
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
  readonly cron?: string;
  /** Whether a missing desired control record initializes enabled. */
  readonly enabled: boolean;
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

export type DeliveryMode = "scheduled" | "one-off";

/** The configured delivery mode; independent of runtime pause control. */
export function deliveryMode(settings: Pick<ProjectSettings, "cron">): DeliveryMode {
  return settings.cron === undefined ? "one-off" : "scheduled";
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

function checkGate(issues: Issues, value: unknown): void {
  if (checkNonEmptyArray(issues, "/gate", value)) {
    value.forEach((command, index) => checkCommand(issues, `/gate/${index}`, command));
  }
}

function checkLoadLimit(issues: Issues, value: unknown): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
    issues.add("/loadLimit", "must be a number above 0");
  }
}

function checkCi(issues: Issues, value: unknown): void {
  if (
    !checkObject(
      issues,
      "/ci",
      { optional: ["pollSeconds", "timeoutSeconds"], required: [] },
      value,
    )
  ) {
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
  checkEnum(issues, "/deploy/mode", ["cloudflare"], value.mode);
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

const SECTIONS = ["schema", "gate"];

function checkShape(issues: Issues, value: unknown): value is Json {
  const shape = { optional: ["ci", "cron", "deploy", "enabled", "loadLimit"], required: SECTIONS };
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
    if (present("enabled") && typeof value.enabled !== "boolean") {
      issues.add("/enabled", "must be a boolean");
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
    enabled: settings.enabled ?? true,
    loadLimit: configured ?? defaultLoadLimit(cpuCount),
    loadLimitSource: configured === undefined ? "default" : "configured",
  } as ProjectSettings;
}

export function loadProjectConfig(cpuCount: number, path: string): ProjectSettings {
  return validateProjectConfig(cpuCount, readJson(path), path);
}
