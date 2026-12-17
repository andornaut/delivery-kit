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
  checkBoolean,
  checkEnum,
  checkInteger,
  checkName,
  checkObject,
  checkString,
  Issues,
  type Json,
} from "./validate.ts";
import { isRecord } from "./values.ts";

export interface GateStep {
  readonly name: string;
  readonly run: string;
}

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
  /**
   * Any image and any install command: a Node-only image with `npm ci` is as valid as any other.
   * An empty install skips the install step; empty steps run a gate with no checks.
   */
  readonly gate: {
    readonly image: string;
    readonly install: string;
    readonly steps: readonly GateStep[];
  };
  readonly resources: {
    readonly cpus: number;
    /** Required gate memory limit in MiB, from 6 through 8192. */
    readonly memoryMiB: number;
    /** Deliveries start only below this one-minute load; 0 holds every delivery. */
    readonly loadLimit: number;
  };
  readonly ci: {
    readonly requiredNames: readonly string[];
    readonly pollSeconds: number;
    readonly timeoutSeconds: number;
  };
  readonly deploy: { readonly mode: DeployMode; readonly skipPattern?: string };
  readonly reports: {
    readonly scheduledTicks: boolean;
  };
}

/** An app's delivery settings with the Git settings of its checkout. */
export interface ProjectConfig extends ProjectSettings {
  readonly git: GitSettings;
}

/** Configuration ceilings for gate execution and one-minute load admission. */
const RESOURCE_LIMITS = { cpus: 4, loadLimit: 30, memoryMiB: 8192 } as const;

/** An app ID: lowercase letters, digits and hyphens, 1 to 64 characters. */
export const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const STEP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const CHECK_NAME_PATTERN = /^[^|]{1,128}$/;
const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/;
// An inline assignment of secret-like material in a command, such as `TOKEN=x npm ci`.
const INLINE_SECRET_PATTERN =
  /(^|\s)[A-Za-z_]*(SECRET|TOKEN|PASSW|API_?KEY|CREDENTIAL)[A-Za-z_]*=/i;

function checkCommand(issues: Issues, at: string, value: unknown, allowEmpty = false): void {
  if (allowEmpty && value === "") {
    return;
  }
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

function checkGate(issues: Issues, value: unknown): void {
  if (!checkObject(issues, "/gate", { required: ["image", "install", "steps"] }, value)) {
    return;
  }
  checkName(issues, "/gate/image", IMAGE_PATTERN, value.image);
  checkCommand(issues, "/gate/install", value.install, true);
  if (!checkArray(issues, "/gate/steps", {}, value.steps)) {
    return;
  }
  const names = new Set<string>();
  value.steps.forEach((step, index) => {
    const at = `/gate/steps/${index}`;
    if (checkObject(issues, at, { required: ["name", "run"] }, step)) {
      if (checkString(issues, `${at}/name`, STEP_NAME_PATTERN, step.name)) {
        if (names.has(step.name)) {
          issues.add(`${at}/name`, "duplicates an earlier step name");
        }
        names.add(step.name);
      }
      checkCommand(issues, `${at}/run`, step.run);
    }
  });
}

function checkResources(issues: Issues, value: unknown): void {
  if (!checkObject(issues, "/resources", { required: ["cpus", "loadLimit", "memoryMiB"] }, value)) {
    return;
  }
  checkInteger(issues, "/resources/cpus", { max: RESOURCE_LIMITS.cpus, min: 1 }, value.cpus);
  checkInteger(
    issues,
    "/resources/memoryMiB",
    { max: RESOURCE_LIMITS.memoryMiB, min: 6 },
    value.memoryMiB,
  );
  const load = value.loadLimit;
  if (
    typeof load !== "number" ||
    !Number.isFinite(load) ||
    load < 0 ||
    load > RESOURCE_LIMITS.loadLimit
  ) {
    issues.add(
      "/resources/loadLimit",
      `must be a number from 0 through ${RESOURCE_LIMITS.loadLimit}`,
    );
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

function checkReports(issues: Issues, value: unknown): void {
  if (checkObject(issues, "/reports", { required: ["scheduledTicks"] }, value)) {
    checkBoolean(issues, "/reports/scheduledTicks", value.scheduledTicks);
  }
}

const SECTIONS = ["schema", "app", "schedule", "gate", "deploy", "reports"];
/** Top-level keys Delivery Kit 17 removed, with where each value now comes from. */
const REMOVED: Readonly<Record<string, string>> = {
  git: "removed in Delivery Kit 17; derived from the checkout's Git remote",
  name: "removed in Delivery Kit 17; set the display name in Coordination Kit apps.<id>.name",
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
    checkReports(issues, config.reports);
  }
  issues.throwIfAny(subject);
  return resolved as ProjectSettings;
}

export function loadProjectConfig(path: string): ProjectSettings {
  return validateProjectConfig(readJson(path), path);
}
