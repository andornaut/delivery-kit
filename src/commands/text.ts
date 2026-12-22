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

function statusText(report: Fields): string[] {
  const runner = fields(report.runner);
  const lines = [`runner: ${word(runner.status)}, ${runner.idle === true ? "idle" : "busy"}`];
  for (const app of list(report.apps).map(fields)) {
    const desired = fields(fields(app.control).desired);
    lines.push(
      `${word(app.appId)}: ${word(app.status)}, delivery ${word(desired.state)}, mode ${word(app.deliveryMode)}, ` +
        `${app.idle === true ? "idle" : "busy"}, ${loadLimit(app.loadLimit, app.loadLimitSource)}`,
    );
    if (desired.state === "paused") {
      lines.push(item("  ", "paused", desired.reason));
    }
    // The configured default matters only until the app has a control record.
    if (desired.state === undefined && typeof app.initialEnabled === "boolean") {
      lines.push(`  initial delivery ${app.initialEnabled ? "enabled" : "paused"}`);
    }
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
  lines.push(...list(result.problems).map((found) => item("", "problem", problem(found))));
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
      ...problems.map((found) => item("  ", "problem", problem(found))),
    );
  }
  return lines;
}

function stopText(result: Fields): string[] {
  return [
    `${result.stopped === true ? "stopped" : "not stopped"}, method ${word(result.method)}, ` +
      `pid ${word(result.pid, "none")}, locks ${result.locksFree === true ? "free" : "held"}`,
    ...list(result.problems).map((found) => item("", "problem", problem(found))),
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

/** One `key: value` line per field, with nested objects flattened to dotted keys. */
export function keyValueText(object: Fields): string[] {
  return flattened("", object);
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
