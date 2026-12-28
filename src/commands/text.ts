// The default text rendering of a command's JSON stdout: a short report for status, check,
// delivery show and runner stop, and `key: value` lines for the other commands' objects. The text
// of a failed action holds only what was done; its cause is on stderr. Lines that are not a JSON
// object pass through unchanged.
import { type Problem, problemLine } from "../lib/problems.ts";
import { stamp, systemTimeZone } from "../lib/time.ts";
import { isRecord } from "../lib/values.ts";
import type { Command } from "./spec.ts";

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown): Fields {
  return isRecord(value) ? value : {};
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function word(value: unknown, absent = "unknown"): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : absent;
}

function count(total: number, noun: string): string {
  return `${total} ${noun}${total === 1 ? "" : "s"}`;
}

/** The time since the ISO time `since` in its largest whole unit, such as `3 h`. */
function elapsed(since: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 60_000));
  const hours = Math.floor(minutes / 60);
  if (hours === 0) {
    return `${minutes} min`;
  }
  return hours < 48 ? `${hours} h` : count(Math.floor(hours / 24), "day");
}

/** `label: text` with continuation lines indented under the label. */
function item(indent: string, label: string, text: unknown): string {
  return `${indent}${label}: ${word(text).replaceAll("\n", `\n${indent}  `)}`;
}

/** One line per problem, each project's own naming the project when it has no path. */
function problemLines(root: string, report: Fields, project?: string): string[] {
  return (["error", "warning"] as const).flatMap((level) =>
    list(level === "error" ? report.problems : report.warnings).map((found) =>
      problemLine(level, project ?? root, found as Problem),
    ),
  );
}

/** The line for a runner whose identity is unreadable, or running and not current. */
function identityText(report: Fields): string[] {
  const identity = report.identityStatus;
  // A stopped runner's identity is stale or absent by design.
  const exceptional =
    identity === "unreadable" || (report.status === "running" && identity !== "current");
  return exceptional ? [`  identity ${word(identity)}`] : [];
}

/** A package's version and the start of its CLI digest. */
function build(evidence: Fields): string {
  return `${word(evidence.version)} (${word(evidence.cliSha256).slice(0, 12)})`;
}

function runnerText(runner: Fields, root: string): string[] {
  const notify = list(runner.notify).map((address) => word(address));
  const recipients = notify.length === 0 ? "" : `, notify ${notify.join(", ")}`;
  const idle = runner.idle === true ? "idle" : "not idle";
  const service = typeof runner.service === "string" ? `, service ${runner.service}` : "";
  const lines = [`runner: ${word(runner.status)}, ${idle}${recipients}${service}`];
  lines.push(...identityText(runner), ...problemLines(root, runner).map((line) => `  ${line}`));
  if (runner.serviceOutdated === true) {
    const file = word(runner.serviceFile);
    const manager = file.endsWith(".plist") ? "launchd" : "systemd";
    const guide = `see "Run under ${manager}" in the getting started guide`;
    lines.push(`  ${file} differs from what this release prints; write it again: ${guide}`);
  }
  const provenance = fields(runner.provenance);
  const installed = fields(provenance.installed);
  const resident = fields(provenance.resident);
  if (
    provenance.residentStatus === "attested" &&
    typeof installed.cliSha256 === "string" &&
    installed.cliSha256 !== resident.cliSha256
  ) {
    lines.push(
      `  runs ${build(resident)}, installed is ${build(installed)}; replace the runner to apply it`,
    );
  }
  return lines;
}

/** Why the runner skips the local HEAD of the delivered branch. */
const SKIPPED: Readonly<Record<string, string>> = {
  "gate-failed":
    "the gate failed for the local HEAD; merge a fix, or gate it again with delivery ship",
  pushed: "the local HEAD is already pushed",
};

function statusText(report: Fields, root: string): string[] {
  const lines = runnerText(fields(report.runner), root);
  const projects = list(report.projects).map(fields);
  if (projects.length === 0) {
    lines.push("no delivery projects");
  }
  for (const project of projects) {
    const control = fields(project.control);
    const desired = fields(control.desired);
    lines.push(
      `${word(project.projectId)}: ${word(project.status)}, delivery ${word(desired.state)}, ` +
        `mode ${word(project.deliveryMode)}, ${project.idle === true ? "idle" : "not idle"}`,
    );
    if (desired.state === "paused") {
      lines.push(item("  ", "paused", desired.reason));
    }
    if (control.mismatchReason === "control_invalid") {
      lines.push("  control record invalid");
    } else if (control.mismatchReason === "control_missing" && project.status === "running") {
      lines.push("  if control stays missing, run delivery pause or delivery resume");
    } else if (desired.state === undefined && typeof project.initialEnabled === "boolean") {
      // The configured default matters only until the project has a control record.
      lines.push(`  initial delivery ${project.initialEnabled ? "enabled" : "paused"}`);
    }
    if (project.configStatus === "changed") {
      lines.push("  configuration changed; replace the runner to apply it");
    }
    const delivery = fields(project.delivery);
    if (typeof delivery.pushSha === "string") {
      const since = delivery.deploymentPendingSince;
      const waited = typeof since === "string" ? ` for ${elapsed(since)}` : "";
      const failed = delivery.deployment === "failure" ? "; retry it in GitHub or fix forward" : "";
      lines.push(
        `  last push ${delivery.pushSha.slice(0, 12)}: CI ${word(delivery.ci)}, ` +
          `deployment ${word(delivery.deployment, "none")}${waited}${failed}`,
      );
    }
    const observed = fields(control.observed);
    // A failed gate has its own line below.
    if (observed.state === "failed" && project.headSkipped !== "gate-failed") {
      const commit = typeof observed.sha === "string" ? ` of ${observed.sha.slice(0, 12)}` : "";
      lines.push(`  last delivery${commit} failed; the runner log has the cause`);
    }
    for (const sha of list(project.pausedRequests)) {
      lines.push(`  delivery request of ${word(sha).slice(0, 12)} waits for delivery resume`);
    }
    const skipped = SKIPPED[word(project.headSkipped)];
    if (skipped !== undefined) {
      lines.push(`  nothing to deliver: ${skipped}`);
    }
    if (typeof project.nextDelivery === "string") {
      const at = stamp(systemTimeZone(), Date.parse(project.nextDelivery) / 1000);
      lines.push(`  next delivery ${at}`);
    }
    if (project.outboxPending === null || project.outboxParked === null) {
      lines.push("  outbox unreadable");
    }
    if (typeof project.outboxParked === "number" && project.outboxParked > 0) {
      lines.push(
        `  ${count(project.outboxParked, "message")} refused and parked in outbox/parked/`,
      );
    }
    lines.push(
      ...list(project.idleBlockers).map((blocker) => item("  ", "blocker", blocker)),
      ...problemLines(root, project, word(project.projectId)).map((line) => `  ${line}`),
    );
  }
  return lines;
}

function checkText(result: Fields, root: string): string[] {
  const projects = list(result.projects).map(fields);
  const total = (key: "problems" | "warnings") =>
    [result, ...projects].reduce((sum, holder) => sum + list(holder[key]).length, 0);
  const problems = total("problems");
  const warnings = total("warnings");
  return [
    ...problemLines(root, result),
    ...projects.flatMap((project) => problemLines(root, project, word(project.projectId))),
    (problems === 0 ? "No problems" : count(problems, "problem")) +
      (warnings === 0 ? "" : `, ${count(warnings, "warning")}`) +
      (problems + warnings === 0 ? ` in ${count(projects.length, "project")}` : ""),
  ];
}

function stopText(result: Fields): string[] {
  const pid = word(result.pid, "none");
  if (result.stopped === true) {
    return [`stopped, method ${word(result.method)}, pid ${pid}`];
  }
  return result.method === "signal" ? [`sent SIGTERM to PID ${pid}`] : [];
}

/** The recheck request; a reason, which only a failure has, is on stderr. */
function recheckText(record: Fields): string[] {
  return keyValueText(
    Object.fromEntries(Object.entries(record).filter(([key]) => key !== "reason")),
  );
}

function showText(report: Fields): string[] {
  const lines = [`${word(report.sha)}: ${word(report.state)}`];
  if (typeof report.push === "string") {
    lines.push(
      `  push ${report.push.slice(0, 12)}: CI ${word(report.ci)}, ` +
        `deployment ${word(report.deployment, "none")}`,
    );
  }
  return lines;
}

function scalar(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value.length === 0 ? "none" : value.join(", ");
  }
  return JSON.stringify(value) ?? "null";
}

function flattened(prefix: string, object: Fields): string[] {
  return Object.entries(object).flatMap(([key, value]) =>
    isRecord(value) && Object.keys(value).length > 0
      ? flattened(`${prefix}${key}.`, value)
      : [`${prefix}${key}: ${scalar(value)}`],
  );
}

/**
 * One `key: value` line per field, with nested objects flattened to dotted keys and without the
 * top-level `schema`.
 */
function keyValueText(object: Fields): string[] {
  const rest = Object.entries(object).filter(([key]) => key !== "schema");
  return flattened("", Object.fromEntries(rest));
}

const RENDERERS: Partial<Record<Command, (object: Fields, root: string) => string[]>> = {
  check: checkText,
  "delivery recheck": recheckText,
  "delivery show": showText,
  "runner stop": stopText,
  status: statusText,
};

function parsedObject(line: string): Fields | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Render each JSON object line of the stdout of a command on `root` as text. */
export function renderText(command: Command, root: string, text: string): string {
  return text
    .split("\n")
    .flatMap((line) => {
      const object = parsedObject(line);
      return object === undefined ? [line] : (RENDERERS[command] ?? keyValueText)(object, root);
    })
    .join("\n");
}
