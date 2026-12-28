import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CI_EVENTS } from "../runner/post-push/ci.ts";
import {
  EVENT_TYPES,
  eventId,
  eventLevel,
  type EventType,
  formatLine,
  LINE_LIMIT,
  makeEvent,
  messageAddress,
  messageKey,
  messageText,
  type RunnerEvent,
  startedDetail,
  TRUNCATED,
  workStatus,
} from "./events.ts";

const PROJECT = "archies-dog-walks";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const FIELDS = { projectId: PROJECT, at: "x", sha: null, work: null };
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
 * outcomes and runner_started.
 */
function emittedTypes(): string[] {
  const types = new Set<string>(["runner_started", ...Object.values(CI_EVENTS)]);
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

  it("assigns the current event families and statuses", () => {
    expect(EVENT_TYPES.ci_success).toMatchObject({ kind: "ci", status: "ok" });
    expect(EVENT_TYPES.gate_failed).toMatchObject({ kind: "gate", status: "failed" });
    expect(EVENT_TYPES.gate_passed).toMatchObject({ kind: "gate", status: "ok" });
    expect(EVENT_TYPES.gate_skipped).toMatchObject({ kind: "gate", status: "skipped" });
    expect(EVENT_TYPES.ci_timeout).toMatchObject({ kind: "ci", status: "timeout" });
    expect(EVENT_TYPES.ci_superseded).toMatchObject({ kind: "ci", status: "skipped" });
  });

  it("sends failures that need action to all, other results to the project and logs the rest", () => {
    const failed = new Set<string | null>(["blocked", "failed", "timeout"]);
    const audiences = Object.entries(EVENT_TYPES).map(([type, { status, to }]) => ({
      status,
      to,
      type,
    }));
    for (const { status, to, type } of audiences) {
      expect(to === "all", type).toBe(failed.has(status));
    }
    expect(audiences.filter(({ to }) => to === "project").map(({ type }) => type)).toEqual([
      "ci_superseded",
      "deploy_skipped",
      "deploy_success",
      "deploy_superseded",
      "request_rejected",
    ]);
  });
});

function parse(line: string): RunnerEvent {
  return JSON.parse(line) as RunnerEvent;
}

it("logs a failed event as an error and a blocked one as a warning", () => {
  expect(eventLevel("gate_failed")).toBe("error");
  expect(eventLevel("ci_timeout")).toBe("error");
  expect(eventLevel("fetch_blocked")).toBe("warning");
  expect(eventLevel("push")).toBeUndefined();
  expect(eventLevel("runner_started")).toBeUndefined();
});

describe("message bodies", () => {
  it("derives the ID from project ID, type and key", () => {
    expect(eventId(PROJECT, "push", SHA)).toBe(
      createHash("sha256").update(`${PROJECT}\npush\n${SHA}`).digest("hex"),
    );
    expect(eventId(PROJECT, "push", SHA)).not.toBe(eventId(PROJECT, "ci_success", SHA));
  });

  it("writes every field in the documented order", () => {
    const event = makeEvent(
      { projectId: PROJECT, at: "2026-11-18T21:30:00Z", detail: "pushed", sha: SHA, work: null },
      "push",
      SHA,
    );
    expect(parse(formatLine(event))).toEqual({
      projectId: PROJECT,
      at: "2026-11-18T21:30:00Z",
      detail: "pushed",
      id: eventId(PROJECT, "push", SHA),
      key: SHA,
      kind: "push",
      schema: 1,
      sha: SHA,
      status: "ok",
      type: "push",
      work: null,
    });
    expect(Object.keys(event)).toEqual([
      "schema",
      "id",
      "projectId",
      "kind",
      "type",
      "key",
      "at",
      "sha",
      "status",
      "detail",
      "work",
    ]);
  });

  it("keeps a short line whole and newline-terminated", () => {
    const event = makeEvent({ ...FIELDS, detail: "short" }, "attempt_captured", "k");
    const line = formatLine(event);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(parse(line).detail).toBe("short");
  });

  it("cuts a long detail below the line limit", () => {
    const detail = `${"é".repeat(3000)}${"\u{1F600}".repeat(500)}`;
    const line = formatLine(makeEvent({ ...FIELDS, detail }, "attempt_captured", "k"));
    expect(Buffer.byteLength(line, "utf8")).toBeLessThan(LINE_LIMIT);
    expect(Buffer.byteLength(line, "utf8")).toBeGreaterThan(LINE_LIMIT - 16);
    const parsed = parse(line);
    expect(parsed.detail.endsWith(TRUNCATED)).toBe(true);
    expect(detail.startsWith(parsed.detail.slice(0, -TRUNCATED.length))).toBe(true);
  });

  it("refuses a line that cannot fit even without its detail", () => {
    const event = makeEvent({ ...FIELDS, detail: "d" }, "attempt_captured", "k".repeat(LINE_LIMIT));
    expect(() => formatLine(event)).toThrow(/exceeds 4096 bytes/u);
  });
});

describe("message text", () => {
  const event = (type: EventType, key: string, detail: string, work?: string[]) =>
    makeEvent({ ...FIELDS, detail, sha: key === SHA ? SHA : null, work: work ?? null }, type, key);

  it("states a result, the work it completes and that it needs no action", () => {
    const done = event("deploy_success", SHA, "Run 1 succeeded.", ["at-0001", "at-0002"]);
    expect(messageText("deploy_success", done)).toBe(
      [
        `${PROJECT}: delivered ${SHA.slice(0, 12)}: CI passed, deployed.`,
        "Run 1 succeeded.",
        "Work done: at-0001, at-0002.",
        "No action needed.",
        "",
      ].join("\n"),
    );
    expect(messageText("deploy_skipped", event("deploy_skipped", SHA, "d", []))).not.toContain(
      "Work done",
    );
  });

  it("states a failure and its detail, and never that it needs no action", () => {
    const failed = event("gate_failed", SHA, "Step 1 failed; a fix is required.");
    expect(messageText("gate_failed", failed)).toBe(
      `${PROJECT}: the gate failed; nothing was pushed.\nStep 1 failed; a fix is required.\n`,
    );
  });

  it("names the command that requests the new commit after a rejected request", () => {
    const rejected = event("request_rejected", SHA, "main moved.");
    expect(messageText("request_rejected", rejected)).toBe(
      `${PROJECT}: the request for ${SHA.slice(0, 12)} was dropped because the branch moved; ` +
        `run \`delivery ship ${PROJECT}\` again for the new commit.\nmain moved.\n`,
    );
  });

  it("has a text for exactly the events that are sent", () => {
    for (const [type, { to }] of Object.entries(EVENT_TYPES) as [EventType, { to: string }][]) {
      const text = messageText(type, event(type, SHA, "detail"));
      expect(text === undefined, type).toBe(to === "log");
      expect(text ?? "", type).not.toContain("COMMIT");
      expect(text ?? "", type).not.toContain("PROJECT");
      expect(text?.includes("No action needed.") ?? false, type).toBe(
        to === "project" && type !== "request_rejected",
      );
    }
  });

  it("cuts a long detail and keeps the lines around it", () => {
    const text = messageText("deploy_skipped", event("deploy_skipped", SHA, "é".repeat(4000)));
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

describe("work files and runner_started", () => {
  it("reads the front matter status of a work file", () => {
    expect(workStatus("---\nid: dk-0001\nstatus: done\n---\n\nBody\n")).toBe("done");
    expect(workStatus('---\nstatus: "done"\n---\n')).toBe("done");
    expect(workStatus("---\nid: dk-0001\n---\nstatus: done\n")).toBeUndefined();
    expect(workStatus("status: done\n")).toBeUndefined();
  });

  it("serializes runner_started with the three Delivery Kit identity fields", () => {
    expect(
      JSON.parse(
        startedDetail({ cliSha256: "c".repeat(64), deliveryKitVersion: "6.1.0", token: "1:2:3" }),
      ),
    ).toEqual({ cliSha256: "c".repeat(64), deliveryKitVersion: "6.1.0", token: "1:2:3" });
  });
});
