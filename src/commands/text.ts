// The --format text rendering of a command's JSON stdout, for people: a short summary for status,
// check and runner stop, and `key: value` lines for the other commands' objects. Lines that are not a JSON
// object pass through unchanged.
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

function loadLimit(limit: unknown, source: unknown): string {
  return typeof limit === "number" ? `load limit ${limit} (${word(source)})` : "load limit unknown";
}

function statusText(report: Fields): string[] {
  const runner = fields(report.runner);
  const lines = [`runner: ${word(runner.status)}, ${runner.idle === true ? "idle" : "busy"}`];
  for (const app of list(report.apps).map(fields)) {
    const control = fields(app.control);
    lines.push(
      `${word(app.appId)}: ${word(app.status)}, delivery ${word(control.desired_state)}, ` +
        `${app.idle === true ? "idle" : "busy"}, ${loadLimit(app.load_limit, app.load_limit_source)}`,
    );
    const delivery = fields(app.delivery);
    if (typeof delivery.push_sha === "string") {
      lines.push(
        `  last push ${delivery.push_sha.slice(0, 12)}: CI ${word(delivery.ci)}, ` +
          `deployment ${word(delivery.deployment, "none")}`,
      );
    }
    lines.push(
      ...list(app.idle_blockers).map((blocker) => item("  ", "blocker", blocker)),
      ...list(app.problems).map((problem) => item("  ", "problem", problem)),
    );
  }
  return lines;
}

function checkText(result: Fields): string[] {
  const apps = list(result.apps).map(fields);
  const total =
    list(result.problems).length + apps.reduce((sum, app) => sum + list(app.problems).length, 0);
  const lines = [`check: ${result.ok === true ? "ok" : count(total, "problem")}`];
  lines.push(...list(result.problems).map((problem) => item("", "problem", problem)));
  for (const app of apps) {
    const problems = list(app.problems);
    const outcome = problems.length === 0 ? "ok" : count(problems.length, "problem");
    lines.push(
      `${word(app.appId)}: ${outcome}, ${loadLimit(app.loadLimit, app.loadLimitSource)}`,
      ...problems.map((problem) => item("  ", "problem", problem)),
    );
  }
  return lines;
}

function stopText(result: Fields): string[] {
  return [
    `${result.stopped === true ? "stopped" : "not stopped"}, method ${word(result.method)}, ` +
      `pid ${word(result.pid, "none")}, locks ${result.locksFree === true ? "free" : "held"}`,
    ...list(result.deployment_receipt_blockers).map((blocker) => item("", "blocker", blocker)),
  ];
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
