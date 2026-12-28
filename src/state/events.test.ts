import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { logText } from "../lib/log.ts";
import { CI_EVENTS } from "../runner/post-push/ci.ts";
import {
  EVENT_TYPES,
  type EventCase,
  eventId,
  eventLevel,
  eventLine,
  type EventType,
  LINE_LIMIT,
  messageAddress,
  messageKey,
  messageText,
  TRUNCATED,
  workStatus,
} from "./events.ts";

const PROJECT = "archies-dog-walks";
const SHA = "0123456789abcdef0123456789abcdef01234567";
/** The cases with a log line of their own; the record names every one of them. */
const CASES = Object.keys({
  "non-fast-forward": true,
  prepare: true,
  recovered: true,
  refused: true,
  requests: true,
} satisfies Record<EventCase, true>);
const SRC = fileURLToPath(new URL("..", import.meta.url));

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return sources(path);
    }
    return entry.name.endsWith(".ts") && !entry.name.includes(".test") ? [path] : [];
  });
}

/**
 * Every event type the source emits: literal emit() types, what blocked() reports, the CI watch
 * outcomes.
 */
function emittedTypes(): string[] {
  const types = new Set<string>(Object.values(CI_EVENTS));
  for (const path of sources(SRC)) {
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(/events\.emit\(\s*"([^"]+)"/gu)) {
      types.add(match[1] as string);
    }
    for (const match of text.matchAll(/blocked\(\s*context,\s*attempt,\s*"([^"]+)"/gu)) {
      types.add(match[1] as string);
    }
    // gated-push.ts picks one of two types for a gate that did not pass.
    for (const match of text.matchAll(/\["(gate_[a-z]+)", `/gu)) {
      types.add(match[1] as string);
    }
  }
  return [...types].sort();
}

describe("the event type table", () => {
  it("maps exactly the types the runner emits", () => {
    const emitted = emittedTypes();
    expect(emitted).toContain("gate_failed");
    expect(emitted).toContain("ci_success");
    expect(emitted).toContain("gate_passed");
    expect(Object.keys(EVENT_TYPES).sort()).toEqual(emitted);
  });

  it("sends each failure to all, each other result to the project and logs the rest", () => {
    const types = (to: string) =>
      Object.entries(EVENT_TYPES).flatMap(([type, audience]) => (audience === to ? [type] : []));
    expect(types("all")).toEqual([
      "ci_failure",
      "ci_timeout",
      "ci_unauthenticated",
      "delivery_error",
      "deploy_failure",
      "fetch_blocked",
      "gate_blocked",
      "gate_failed",
      "main_blocked",
      "push_blocked",
    ]);
    expect(types("project")).toEqual([
      "ci_superseded",
      "deploy_skipped",
      "deploy_success",
      "deploy_superseded",
      "request_rejected",
    ]);
  });
});

describe("log lines", () => {
  it("gives each event the level that says whether someone has to act", () => {
    const entries = [...Object.keys(EVENT_TYPES), ...CASES] as (EventCase | EventType)[];
    const at = (level: string) => entries.filter((entry) => eventLevel(entry) === level);
    expect(at("error")).toEqual([
      "ci_failure",
      "ci_unauthenticated",
      "deploy_failure",
      "gate_failed",
      "main_blocked",
      "non-fast-forward",
      "prepare",
      "refused",
    ]);
    expect(at("warning")).toEqual([
      "ci_timeout",
      "delivery_error",
      "fetch_blocked",
      "gate_blocked",
      "push_blocked",
      "requests",
    ]);
    expect(at("debug")).toEqual(["attempt_captured"]);
  });

  it("states what happened, its cause, what comes next and the type", () => {
    const cause = "step 1 (make typecheck) exited 1; log /bus/1.log";
    expect(eventLine("the next delivery", "gate_failed", SHA, { cause })).toBe(
      `gate failed for ${SHA}: ${cause} (gate_failed)`,
    );
    expect(eventLine("the next delivery", "push_blocked", SHA, { cause: "denied" })).toBe(
      `push failed for ${SHA}: denied; the next delivery tries again (push_blocked)`,
    );
    expect(eventLine("`delivery ship demo`", "ci_timeout", SHA, {})).toBe(
      `CI result unknown for ${SHA}; \`delivery ship demo\` resumes the watch (ci_timeout)`,
    );
    expect(
      eventLine("the next delivery", "push", SHA, { case: "recovered", next: "CI pending" }),
    ).toBe(`recovered the push of ${SHA}; CI pending (push)`);
    expect(eventLine("the next delivery", "ci_success", SHA, {})).toBe(
      `CI passed for ${SHA} (ci_success)`,
    );
  });

  it("cuts a long cause and keeps the rest of the line", () => {
    const cause = `${"é".repeat(3000)}${"\u{1F600}".repeat(500)}`;
    const line = eventLine("the next delivery", "push_blocked", SHA, { cause });
    expect(Buffer.byteLength(line, "utf8")).toBeLessThan(LINE_LIMIT);
    expect(Buffer.byteLength(line, "utf8")).toBeGreaterThan(LINE_LIMIT - 16);
    expect(line.endsWith(`${TRUNCATED}; the next delivery tries again (push_blocked)`)).toBe(true);
    const kept = line.slice(line.indexOf(": ") + 2, line.indexOf(TRUNCATED));
    expect(cause.startsWith(kept)).toBe(true);
    const escaped = eventLine("the next delivery", "push_blocked", SHA, {
      cause: "a\n".repeat(2000),
    });
    expect(Buffer.byteLength(logText(escaped), "utf8")).toBeLessThan(LINE_LIMIT);
  });
});

describe("event IDs", () => {
  it("derives the ID from project ID, type and key", () => {
    expect(eventId(PROJECT, "push", SHA)).toBe(
      createHash("sha256").update(`${PROJECT}\npush\n${SHA}`).digest("hex"),
    );
    expect(eventId(PROJECT, "push", SHA)).not.toBe(eventId(PROJECT, "ci_success", SHA));
  });
});

describe("message text", () => {
  const event = (type: EventType, sha: string, detail: string, work: string[] | null = null) => ({
    detail,
    projectId: PROJECT,
    sha,
    type,
    work,
  });

  it("states a result, the work it completes and that it needs no action", () => {
    const done = event("deploy_success", SHA, "Run 1 succeeded.", ["at-0001", "at-0002"]);
    expect(messageText(done)).toBe(
      [
        `${PROJECT}: delivered ${SHA.slice(0, 12)}: CI passed, deployed.`,
        "Run 1 succeeded.",
        "Work done: at-0001, at-0002.",
        "No action needed.",
        "",
      ].join("\n"),
    );
    expect(messageText(event("deploy_skipped", SHA, "d", []))).not.toContain("Work done");
  });

  it("states a failure and its detail, and never that it needs no action", () => {
    const failed = event("gate_failed", SHA, "Step 1 failed; a fix is required.");
    expect(messageText(failed)).toBe(
      `${PROJECT}: the gate failed; nothing was pushed.\nStep 1 failed; a fix is required.\n`,
    );
  });

  it("names the command that requests the new commit after a rejected request", () => {
    const rejected = event("request_rejected", SHA, "main moved.");
    expect(messageText(rejected)).toBe(
      `${PROJECT}: the request for ${SHA.slice(0, 12)} was dropped because the branch moved; ` +
        `run \`delivery ship ${PROJECT}\` again for the new commit.\nmain moved.\n`,
    );
  });

  it("has a text for exactly the events that are sent", () => {
    for (const [type, to] of Object.entries(EVENT_TYPES) as [EventType, string][]) {
      const text = messageText(event(type, SHA, "detail"));
      expect(text === undefined, type).toBe(to === "log");
      expect(text ?? "", type).not.toContain("COMMIT");
      expect(text ?? "", type).not.toContain("PROJECT");
      expect(text?.includes("No action needed.") ?? false, type).toBe(
        to === "project" && type !== "request_rejected",
      );
    }
  });

  it("cuts a long detail and keeps the lines around it", () => {
    const text = messageText(event("deploy_skipped", SHA, "é".repeat(4000)));
    expect(Buffer.byteLength(text ?? "", "utf8")).toBeLessThan(LINE_LIMIT);
    expect(text).toMatch(/ \[truncated\]\nNo action needed\.\n$/u);
  });
});

describe("message keys", () => {
  const id = eventId(PROJECT, "push", SHA);

  it("gives each recipient its own key within the Coordination Kit key charset", () => {
    const project = messageKey(id, PROJECT);
    const role = messageKey(id, "games-workspace/game-coordinator");
    expect(project).toBe(`${id}:${PROJECT}`);
    expect(role).toBe(`${id}:games-workspace.game-coordinator`);
    for (const key of [project, role, messageKey(id, `${"a".repeat(64)}/${"b".repeat(64)}`)]) {
      expect(key).toMatch(/^[A-Za-z0-9._:-]{1,256}$/u);
    }
  });

  it("reads the recipient back from a key and rejects any other name", () => {
    expect(messageAddress(messageKey(id, PROJECT))).toBe(PROJECT);
    expect(messageAddress(messageKey(id, "games-workspace/game_coordinator"))).toBe(
      "games-workspace/game_coordinator",
    );
    for (const key of [
      `${id}`,
      `${id}:`,
      `${id}:a.b.c`,
      `${id.slice(1)}:project`,
      `${id}:Project`,
    ]) {
      expect(messageAddress(key)).toBeUndefined();
    }
  });
});

describe("work files", () => {
  it("reads the front matter status of a work file", () => {
    expect(workStatus("---\nid: dk-0001\nstatus: done\n---\n\nBody\n")).toBe("done");
    expect(workStatus('---\nstatus: "done"\n---\n')).toBe("done");
    expect(workStatus("---\nid: dk-0001\n---\nstatus: done\n")).toBeUndefined();
    expect(workStatus("status: done\n")).toBeUndefined();
  });
});
