// The default text rendering of a command's JSON stdout: a short summary for status, check,
// delivery show and runner stop, and `key: value` lines for the other commands' objects.
// Lines that are not a JSON object pass through unchanged.
import { stamp, systemTimeZone } from "../lib/time.ts";
import type { Command } from "./spec.ts";

type Fields = Readonly<Record<string, unknown>>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fields(value: unknown): Fields {
  return isFields(value) ? value : {};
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

/** `label: text` with continuation lines indented under the label. */
function item(indent: string, label: string, text: unknown): string {
  return `${indent}${label}: ${word(text).replaceAll("\n", `\n${indent}  `)}`;
}

/** A problem object as its subject, path and message. */
function problem(value: unknown): string {
  const { message, path, subject } = fields(value);
  return [subject, path, message]
    .filter((part) => typeof part === "string")
    .map((part) => word(part))
    .join(": ");
}

function loadLimit(limit: unknown, source: unknown): string {
  return typeof limit === "number" ? `load limit ${limit} (${word(source)})` : "load limit unknown";
}

/** The lines for a running runner whose identity is not current or that holds one lock of two. */
function attestationText(report: Fields): string[] {
  const lines: string[] = [];
  const identity = report.identityStatus;
  // A stopped runner's identity is stale or absent by design. An unreadable one is reported for
  // the root runner in either state and is an idle blocker of an app.
  const known = typeof identity === "string" && identity !== "unreadable";
  if (report.status === "running" && known && identity !== "current") {
    lines.push(`  identity ${identity}`);
  }
  const { loopLockHeld: loop, runnerLockHeld: runner } = report;
  if (typeof loop === "boolean" && typeof runner === "boolean" && loop !== runner) {
    const held = (lock: boolean) => (lock ? "held" : "free");
    lines.push(`  runner.lock ${held(runner)}, loop.lock ${held(loop)}`);
  }
  return lines;
}

/** A package's version and the start of its CLI digest. */
function build(evidence: Fields): string {
  return `${word(evidence.version)} (${word(evidence.cliSha256).slice(0, 12)})`;
}

function runnerText(runner: Fields): string[] {
  const notify = list(runner.notify).map((address) => word(address));
  const recipients = notify.length === 0 ? "" : `, notify ${notify.join(", ")}`;
  const idle = runner.idle === true ? "idle" : "not idle";
  const lines = [`runner: ${word(runner.status)}, ${idle}${recipients}`];
  if (runner.identityStatus === "unreadable") {
    lines.push("  identity unreadable");
  }
  lines.push(...attestationText(runner));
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

function statusText(report: Fields): string[] {
  const lines = runnerText(fields(report.runner));
  const apps = list(report.apps).map(fields);
  if (apps.length === 0) {
    lines.push("no delivery apps");
  }
  for (const app of apps) {
    const control = fields(app.control);
    const desired = fields(control.desired);
    lines.push(
      `${word(app.appId)}: ${word(app.status)}, delivery ${word(desired.state)}, mode ${word(app.deliveryMode)}, ` +
        `${app.idle === true ? "idle" : "not idle"}, ${loadLimit(app.loadLimit, app.loadLimitSource)}`,
    );
    if (desired.state === "paused") {
      lines.push(item("  ", "paused", desired.reason));
    }
    if (control.mismatchReason === "control_invalid") {
      lines.push("  control record invalid");
    } else if (desired.state === undefined && typeof app.initialEnabled === "boolean") {
      // The configured default matters only until the app has a control record.
      lines.push(`  initial delivery ${app.initialEnabled ? "enabled" : "paused"}`);
    }
    lines.push(...attestationText(app));
    if (app.configStatus === "changed") {
      lines.push("  configuration changed; replace the runner to apply it");
    }
    const delivery = fields(app.delivery);
    if (typeof delivery.pushSha === "string") {
      lines.push(
        `  last push ${delivery.pushSha.slice(0, 12)}: CI ${word(delivery.ci)}, ` +
          `deployment ${word(delivery.deployment, "none")}`,
      );
    }
    if (typeof app.nextDelivery === "string") {
      const at = stamp(systemTimeZone(), Date.parse(app.nextDelivery) / 1000);
      lines.push(`  next delivery ${at}`);
    }
    if (app.outboxPending === null || app.outboxParked === null) {
      lines.push("  outbox unreadable");
    }
    if (typeof app.outboxParked === "number" && app.outboxParked > 0) {
      lines.push(`  ${count(app.outboxParked, "message")} refused and parked in outbox/parked/`);
    }
    lines.push(
      ...list(app.idleBlockers).map((blocker) => item("  ", "blocker", blocker)),
      ...list(app.problems).map((found) => item("  ", "problem", problem(found))),
    );
  }
  return lines;
}

function checkText(result: Fields): string[] {
  const apps = list(result.apps).map(fields);
  const total =
    list(result.problems).length + apps.reduce((sum, app) => sum + list(app.problems).length, 0);
  const lines = [`check: ${result.ok === true ? "ok" : count(total, "problem")}`];
  // The problems themselves are on stderr.
  const root = list(result.problems).length;
  if (root > 0) {
    lines.push(`root: ${count(root, "problem")}`);
  }
  for (const app of apps) {
    const problems = list(app.problems);
    const outcome = problems.length === 0 ? "ok" : count(problems.length, "problem");
    const limit = loadLimit(app.loadLimit, app.loadLimitSource);
    const initial =
      typeof app.initialEnabled === "boolean"
        ? app.initialEnabled
          ? "enabled"
          : "paused"
        : "unknown";
    lines.push(
      `${word(app.appId)}: ${outcome}, mode ${word(app.deliveryMode)}, initial ${initial}, ${limit}`,
    );
  }
  return lines;
}

function stopText(result: Fields): string[] {
  // The cause of a failed stop, with any problems, is on stderr.
  const found = list(result.problems).length;
  const problems = found === 0 ? "" : `, ${count(found, "problem")}`;
  return [
    `${result.stopped === true ? "stopped" : "not stopped"}, method ${word(result.method)}, ` +
      `pid ${word(result.pid, "none")}, locks ${result.locksFree === true ? "free" : "held"}${problems}`,
  ];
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
    isFields(value) && Object.keys(value).length > 0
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

const RENDERERS: Partial<Record<Command, (object: Fields) => string[]>> = {
  check: checkText,
  "delivery show": showText,
  "runner stop": stopText,
  status: statusText,
};

function parsedObject(line: string): Fields | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isFields(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Render each JSON object line of a command's stdout as text. */
export function renderText(command: Command, text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const object = parsedObject(line);
      if (object === undefined) {
        return line;
      }
      return (RENDERERS[command] ?? keyValueText)(object).join("\n");
    })
    .join("\n");
}
