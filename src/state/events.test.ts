import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CI_EVENTS } from "../runner/post-push/ci.ts";
import {
  EVENT_TYPES,
  eventId,
  formatLine,
  LINE_LIMIT,
  makeEvent,
  messageAddress,
  messageKey,
  type RunnerEvent,
  startedDetail,
  TRUNCATED,
  workStatus,
} from "./events.ts";

const APP = "archies-dog-walks";
const SHA = "0123456789abcdef0123456789abcdef01234567";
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
 * Every event type the source emits: literal emit() types, blocked stages, the CI watch outcomes
 * and runner.started.
 */
function emittedTypes(): string[] {
  const types = new Set<string>(["runner.started", ...Object.values(CI_EVENTS)]);
  for (const path of sources(SRC)) {
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(/events\.emit\(\s*"([^"]+)"/gu)) {
      types.add(match[1] as string);
    }
    for (const match of text.matchAll(/blocked\(\s*context,\s*attempt,\s*"([^"]+)"/gu)) {
      types.add(`blocked-${match[1] as string}`);
    }
  }
  const gate = readFileSync(join(SRC, "gate", "gate.ts"), "utf8");
  const stages = /readonly stage: ("[^;]+");/u.exec(gate)?.[1] ?? "";
  for (const match of stages.matchAll(/"([^"]+)"/gu)) {
    types.add(`blocked-${match[1] as string}`);
  }
  return [...types].sort();
}

describe("the event type table", () => {
  it("maps exactly the types the runner emits", () => {
    const emitted = emittedTypes();
    expect(emitted).toContain("blocked-full-gate");
    expect(emitted).toContain("ci_success");
    expect(emitted).toContain("gate_passed");
    expect(Object.keys(EVENT_TYPES).sort()).toEqual(emitted);
  });

  it("assigns the current event families and statuses", () => {
    expect(EVENT_TYPES.ci_success).toMatchObject({ kind: "ci", status: "ok" });
    expect(EVENT_TYPES["blocked-full-gate"]).toMatchObject({ kind: "gate", status: "failed" });
    expect(EVENT_TYPES.gate_passed).toMatchObject({ kind: "gate", status: "ok" });
    expect(EVENT_TYPES.gate_skipped).toMatchObject({ kind: "gate", status: "skipped" });
    expect(EVENT_TYPES.ci_timeout).toMatchObject({ kind: "ci", status: "timeout" });
    expect(EVENT_TYPES.ci_superseded).toMatchObject({ kind: "ci", status: "skipped" });
  });

  it("sends every failure to all, only final results to the app and logs the rest", () => {
    const failed = new Set<string | null>(["blocked", "failed", "timeout"]);
    const audiences = Object.entries(EVENT_TYPES).map(([type, { status, to }]) => ({
      status,
      to,
      type,
    }));
    for (const { status, to, type } of audiences) {
      expect(to === "all", type).toBe(failed.has(status));
    }
    expect(audiences.filter(({ to }) => to === "app").map(({ type }) => type)).toEqual([
      "ci_superseded",
      "deploy_skipped",
      "deploy_success",
      "deploy_superseded",
    ]);
  });
});

function parse(line: string): RunnerEvent {
  return JSON.parse(line) as RunnerEvent;
}

describe("message bodies", () => {
  it("derives the ID from app ID, type and key", () => {
    expect(eventId(APP, "push", SHA)).toBe(
      createHash("sha256").update(`${APP}\npush\n${SHA}`).digest("hex"),
    );
    expect(eventId(APP, "push", SHA)).not.toBe(eventId(APP, "ci_success", SHA));
  });

  it("writes every field and sets sha only for a commit key", () => {
    const event = makeEvent(
      { appId: APP, at: "2026-11-18T21:30:00Z", detail: "pushed" },
      "push",
      SHA,
    );
    expect(parse(formatLine(event))).toEqual({
      appId: APP,
      at: "2026-11-18T21:30:00Z",
      detail: "pushed",
      id: eventId(APP, "push", SHA),
      key: SHA,
      kind: "push",
      schema: 1,
      sha: SHA,
      status: "ok",
      type: "push",
      work: null,
    });
    const started = makeEvent({ appId: APP, at: "x", detail: "" }, "runner.started", "token");
    expect(started.sha).toBeNull();
    expect(Object.keys(event)).toEqual([
      "schema",
      "id",
      "appId",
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
    const event = makeEvent({ appId: APP, at: "x", detail: "short" }, "attempt", "k");
    const line = formatLine(event);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(parse(line).detail).toBe("short");
  });

  it("cuts a long detail below the line limit", () => {
    const detail = `${"é".repeat(3000)}${"\u{1F600}".repeat(500)}`;
    const line = formatLine(makeEvent({ appId: APP, at: "x", detail }, "attempt", "k"));
    expect(Buffer.byteLength(line, "utf8")).toBeLessThan(LINE_LIMIT);
    expect(Buffer.byteLength(line, "utf8")).toBeGreaterThan(LINE_LIMIT - 16);
    const parsed = parse(line);
    expect(parsed.detail.endsWith(TRUNCATED)).toBe(true);
    expect(detail.startsWith(parsed.detail.slice(0, -TRUNCATED.length))).toBe(true);
  });

  it("refuses a line that cannot fit even without its detail", () => {
    const event = makeEvent(
      { appId: APP, at: "x", detail: "d" },
      "attempt",
      "k".repeat(LINE_LIMIT),
    );
    expect(() => formatLine(event)).toThrow(/exceeds 4096 bytes/u);
  });
});

describe("message keys", () => {
  const id = eventId(APP, "push", SHA);

  it("gives each recipient its own key within the Coordination Kit key charset", () => {
    const app = messageKey(id, APP);
    const crew = messageKey(id, "games-workspace/game-coordinator");
    expect(app).toBe(`${id}:${APP}`);
    expect(crew).toBe(`${id}:games-workspace.game-coordinator`);
    for (const key of [app, crew, messageKey(id, `${"a".repeat(64)}/${"b".repeat(64)}`)]) {
      expect(key).toMatch(/^[A-Za-z0-9._:-]{1,256}$/u);
    }
  });

  it("reads the recipient back from a key and rejects any other name", () => {
    expect(messageAddress(messageKey(id, APP))).toBe(APP);
    expect(messageAddress(messageKey(id, "games-workspace/game-coordinator"))).toBe(
      "games-workspace/game-coordinator",
    );
    for (const key of [`${id}`, `${id}:`, `${id}:a.b.c`, `${id.slice(1)}:app`, `${id}:App`]) {
      expect(messageAddress(key)).toBeUndefined();
    }
  });
});

describe("work files and runner.started", () => {
  it("reads the front matter status of a work file", () => {
    expect(workStatus("---\nid: dk-0001\nstatus: done\n---\n\nBody\n")).toBe("done");
    expect(workStatus('---\nstatus: "done"\n---\n')).toBe("done");
    expect(workStatus("---\nid: dk-0001\n---\nstatus: done\n")).toBeUndefined();
    expect(workStatus("status: done\n")).toBeUndefined();
  });

  it("serializes runner.started with the three Delivery Kit identity fields", () => {
    expect(
      JSON.parse(
        startedDetail({ cliSha256: "c".repeat(64), deliveryKitVersion: "6.1.0", token: "1:2:3" }),
      ),
    ).toEqual({ cliSha256: "c".repeat(64), deliveryKitVersion: "6.1.0", token: "1:2:3" });
  });
});
