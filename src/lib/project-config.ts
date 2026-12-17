// An app's committed delivery-kit.json: its ID and delivery settings. It holds project values only:
// no conversation IDs, absolute paths or secret material. The display name comes from Coordination
// Kit and the Git settings from the checkout.
// The pinned callable uses this same profile without installing the CLI.
// eslint-disable-next-line delivery-kit/source-layers
import standardCiProfile from "../../.github/cloudflare-delivery/profile.json" with { type: "json" };
import type { GitSettings } from "./checkout.ts";
import { parseCron } from "./cron.ts";
import { readJson } from "./durable.ts";
import {
  checkArray,
  checkEnum,
  checkInteger,
  checkName,
  checkObject,
  checkString,
  Issues,
  type Json,
} from "./validate.ts";
import { isRecord } from "./values.ts";

type DeployMode = "cloudflare" | "none";

/** The settings delivery-kit.json holds. */
export interface ProjectSettings {
  readonly schema: 1;
  /** The app ID: its Coordination Kit address and event `appId`. */
  readonly app: string;
  readonly schedule: {
    /** A 5-field cron expression of scheduled deliveries, in system local time. */
    readonly cron: string;
  };
  /** The gate commands, each run in order with `sh -c` in the exact-commit worktree. */
  readonly gate: readonly string[];
  readonly resources: {
    /** Deliveries start only below this one-minute load; 0 holds every delivery. */
    readonly loadLimit: number;
  };
  readonly ci: {
    readonly requiredNames: readonly string[];
    readonly pollSeconds: number;
    readonly timeoutSeconds: number;
  };
  readonly deploy: { readonly mode: DeployMode; readonly skipPattern?: string };
}

/** An app's delivery settings with the Git settings of its checkout. */
export interface ProjectConfig extends ProjectSettings {
  readonly git: GitSettings;
}

/** The highest one-minute load limit. */
const MAX_LOAD_LIMIT = 30;

/** An app ID: lowercase letters, digits and hyphens, 1 to 64 characters. */
export const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const CHECK_NAME_PATTERN = /^[^|]{1,128}$/;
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

/** Schedule keys Delivery Kit removed, with what replaces each. */
const CRON_POINTER = `replaced by schedule.cron in Delivery Kit 17; ["00"] becomes "0 * * * *"`;
const REMOVED_SCHEDULE: Readonly<Record<string, string>> = {
  departures: CRON_POINTER,
  minutes: CRON_POINTER,
  timezone: "removed in Delivery Kit 15; scheduled minutes use the system time zone",
};

function checkSchedule(issues: Issues, value: unknown): void {
  // A removed key gets a pointer instead of an unknown-key report.
  const removed = Object.keys(REMOVED_SCHEDULE).filter(
    (key) => isRecord(value) && Object.hasOwn(value, key),
  );
  for (const key of removed) {
    issues.add(`/schedule/${key}`, REMOVED_SCHEDULE[key] as string);
  }
  if (checkObject(issues, "/schedule", { optional: removed, required: ["cron"] }, value)) {
    if (checkString(issues, "/schedule/cron", null, value.cron)) {
      try {
        parseCron(value.cron);
      } catch (error) {
        issues.add("/schedule/cron", error instanceof Error ? error.message : String(error));
      }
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

const CONTAINER_POINTER =
  "removed in Delivery Kit 17 with the gate container; the gate commands provide any isolation";

function checkResources(issues: Issues, value: unknown): void {
  // A removed key gets a pointer instead of an unknown-key report.
  const removed = ["cpus", "memoryMiB"].filter(
    (key) => isRecord(value) && Object.hasOwn(value, key),
  );
  for (const key of removed) {
    issues.add(`/resources/${key}`, CONTAINER_POINTER);
  }
  if (!checkObject(issues, "/resources", { optional: removed, required: ["loadLimit"] }, value)) {
    return;
  }
  const load = value.loadLimit;
  if (typeof load !== "number" || !Number.isFinite(load) || load < 0 || load > MAX_LOAD_LIMIT) {
    issues.add("/resources/loadLimit", `must be a number from 0 through ${MAX_LOAD_LIMIT}`);
  }
}

function checkCi(issues: Issues, value: unknown): void {
  if (
    !checkObject(
      issues,
      "/ci",
      { required: ["requiredNames", "pollSeconds", "timeoutSeconds"] },
      value,
    )
  ) {
    return;
  }
  if (
    checkArray(issues, "/ci/requiredNames", { nonEmpty: true, unique: true }, value.requiredNames)
  ) {
    value.requiredNames.forEach((name, index) =>
      checkName(issues, `/ci/requiredNames/${index}`, CHECK_NAME_PATTERN, name),
    );
  }
  checkInteger(issues, "/ci/pollSeconds", { max: 3600, min: 1 }, value.pollSeconds);
  checkInteger(issues, "/ci/timeoutSeconds", { max: 86400, min: 1 }, value.timeoutSeconds);
}

function checkDeploy(issues: Issues, value: unknown): void {
  if (!checkObject(issues, "/deploy", { optional: ["skipPattern"], required: ["mode"] }, value)) {
    return;
  }
  checkEnum(issues, "/deploy/mode", ["cloudflare", "none"], value.mode);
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

const SECTIONS = ["schema", "app", "schedule", "gate", "deploy"];
/** Top-level keys Delivery Kit 17 removed, with where each value now comes from. */
const REMOVED: Readonly<Record<string, string>> = {
  git: "removed in Delivery Kit 17; derived from the checkout's Git remote",
  name: "removed in Delivery Kit 17; set the display name in Coordination Kit apps.<id>.name",
  reports: "removed in Delivery Kit 17 with scheduled ticks; read delivery state with status",
};
const PROFILE = standardCiProfile.name;

function applyProfile(value: Json): Json {
  const { ci, resources, ...config } = value;
  return {
    ...config,
    ci:
      ci === undefined || isRecord(ci)
        ? {
            ...standardCiProfile.ci,
            ...ci,
          }
        : ci,
    resources:
      resources === undefined || isRecord(resources)
        ? { ...standardCiProfile.resources, ...resources }
        : resources,
  };
}

function checkShape(issues: Issues, value: unknown): value is Json {
  const usesProfile = isRecord(value) && value.profile === PROFILE;
  const settings = ["ci", "resources"];
  const shape = usesProfile
    ? { optional: ["profile", ...settings], required: SECTIONS }
    : { optional: ["profile"], required: [...SECTIONS, ...settings] };
  if (isRecord(value) && Object.hasOwn(value, "profile")) {
    checkEnum(issues, "/profile", [PROFILE], value.profile);
  }
  // A removed key gets a pointer instead of an unknown-key report.
  const removed = Object.keys(REMOVED).filter(
    (key) => isRecord(value) && Object.hasOwn(value, key),
  );
  for (const key of removed) {
    issues.add(`/${key}`, REMOVED[key] as string);
  }
  shape.optional.push(...removed);
  if (!checkObject(issues, "", shape, value)) {
    return false;
  }
  if (value.schema !== 1) {
    issues.add("/schema", "must be 1");
  }
  return true;
}

/** Validate every section of the delivery configuration. */
export function validateProjectConfig(
  value: unknown,
  subject = "delivery-kit.json",
): ProjectSettings {
  const issues = new Issues();
  let resolved = value;
  if (checkShape(issues, value)) {
    const config = value.profile === PROFILE ? applyProfile(value) : value;
    resolved = config;
    checkName(issues, "/app", APP_ID, config.app);
    checkSchedule(issues, config.schedule);
    checkGate(issues, config.gate);
    checkResources(issues, config.resources);
    checkCi(issues, config.ci);
    checkDeploy(issues, config.deploy);
  }
  issues.throwIfAny(subject);
  return resolved as ProjectSettings;
}

export function loadProjectConfig(path: string): ProjectSettings {
  return validateProjectConfig(readJson(path), path);
}
