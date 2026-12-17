// Runner-side bus events: the lines the resident appends to bus/events.jsonl, the runner.started
// identity, rotation after an external consumer's cursor reaches the end, torn-line repair, status
// that never waits for a consumer, refusal of an unmigrated 6.0 outbox, and a resident that never
// starts Coordination Kit. Consumption belongs to the external consumer; these cases write the
// cursor as that consumer would.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect } from "vitest";

import { cli, execute, impl, type Resident, startRunner, startRunnerAt } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, EXIT_REFUSED, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { type Workspace, writeJson } from "../lib/workspace.ts";

/** A game whose only departure (minute 05) is never reached. */
function idle(ws: Workspace): void {
  ws.config.schedule = { departures: ["05"], timezone: "America/Toronto" };
  ws.config.git = { main: "main", remote: "origin", github: "" };
}

function types(ws: Workspace): string[] {
  return ws.events().map((event) => String(event.type));
}

function start(ws: Workspace, speed = 30): Resident {
  ws.setClock(at(59, 58), speed);
  return startRunner(ws);
}

/** A synthetic event line, as the runner writes it. */
function line(ws: Workspace, type: string, key: string, detail = "Fixture bus: seeded"): string {
  const id = createHash("sha256").update(`${ws.game}\n${type}\n${key}`).digest("hex");
  return `${JSON.stringify({
    schema: 1,
    id,
    appId: ws.game,
    kind: "runner",
    type,
    key,
    at: "2026-11-18T21:30:00Z",
    sha: null,
    status: null,
    detail,
    work: null,
  })}\n`;
}

/** Record a cursor at the end of events.jsonl, as an external consumer writes it. */
function consumeAll(ws: Workspace): void {
  const text = ws.read("events.jsonl");
  const lines = text.split("\n").slice(0, -1);
  const { dev, ino } = statSync(ws.path("events.jsonl"));
  ws.write(
    "events.cursor",
    JSON.stringify({
      schema: 1,
      file: "events.jsonl",
      offset: Buffer.byteLength(text),
      lines: lines.length,
      lastId: (JSON.parse(lines.at(-1)!) as { id: string }).id,
      firstId: (JSON.parse(lines[0]!) as { id: string }).id,
      inode: ino,
      dev,
      at: "2026-11-18T21:30:00Z",
    }),
  );
}

async function status(ws: Workspace): Promise<Record<string, unknown>> {
  const result = await cli(ws, ["status"]);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

/** Install Coordination Kit entry points a resident could find: the workspace package and PATH. */
function trapCoordinationKit(ws: Workspace): string {
  const marker = join(ws.root, "coordination-kit-called");
  const entry = join(ws.workspaceRoot, "node_modules/@andornaut/coordination-kit/dist/cli.js");
  mkdirSync(dirname(entry), { recursive: true });
  writeJson(join(dirname(dirname(entry)), "package.json"), {
    name: "@andornaut/coordination-kit",
    type: "module",
    version: "18.0.0",
  });
  writeFileSync(
    entry,
    `import { appendFileSync } from "node:fs";\n` +
      `appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`,
  );
  const bin = join(ws.fakeBin, "coordination-kit");
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${marker}'\n`);
  chmodSync(bin, 0o755);
  return marker;
}

suite("events", () => {
  const workspace = workspaces();

  contract("runner.started carries the runner token and the Delivery Kit identity", async () => {
    const ws = workspace();
    idle(ws);
    const runner = start(ws);
    try {
      await runner.until(() => types(ws).includes("runner.started"));
    } finally {
      await runner.stop();
    }
    const event = ws.events().find((row) => row.type === "runner.started")!;
    const identity = ws.readJson("runner.identity.json");
    expect([event.appId, event.kind, event.key, event.status, event.sha]).toEqual([
      ws.game,
      "runner",
      identity.token,
      null,
      null,
    ]);
    expect(JSON.parse(String(event.detail))).toEqual({
      cliSha256: identity.cli_sha256,
      deliveryKitVersion: identity.version,
      token: identity.token,
    });
  });

  contract("the resident never starts Coordination Kit and drain needs no consumer", async () => {
    const ws = workspace();
    idle(ws);
    ws.config.schedule = { departures: ["00", "01"], timezone: "America/Toronto" };
    ws.config.reports = { scheduledTicks: true };
    impl.offer(ws, []);
    writeJson(join(ws.workspaceRoot, "coordination-kit.json"), { schema: 1, review: "on" });
    const marker = trapCoordinationKit(ws);
    // Hold the clock until the runner is armed so slow startup cannot skip the 00 slot.
    const runner = await startRunnerAt(ws, at(59, 58), 30);
    try {
      await runner.until(
        () => ws.events().filter((event) => event.type === "scheduled-status").length >= 2,
      );
    } finally {
      await runner.stop();
    }
    expect(existsSync(marker)).toBe(false);
    expect(runner.output().stdout).not.toMatch(/coordinator CLI|scheduled review|event ingest/u);
    expect(ws.exists("events.cursor")).toBe(false);
    const report = await status(ws);
    expect(report).toMatchObject({
      drained: true,
      events: { cursorOffset: null, drained: false, size: statSync(ws.path("events.jsonl")).size },
      reporter_blockers: [],
    });
    for (const field of ["coordination_kit", "coordinator_cli", "observer_adoption"]) {
      expect(report).not.toHaveProperty(field);
    }
  });

  contract("a consumed log over 1 MiB rotates before the next append", async () => {
    const ws = workspace();
    idle(ws);
    const filler = "x".repeat(900);
    let seeded = "";
    for (let index = 0; seeded.length <= 1024 * 1024; index += 1) {
      seeded += line(ws, "attempt", `seed-${index}`, filler);
    }
    ws.write("events.jsonl", seeded);
    consumeAll(ws);
    const runner = start(ws);
    try {
      await runner.until(() => types(ws).includes("runner.started"));
    } finally {
      await runner.stop();
    }
    expect(runner.output().stdout).toMatch(
      /bus: rotated events\.jsonl \(\d+ bytes, ingested\) to events\.\d+\.jsonl/u,
    );
    expect(types(ws)).toEqual(["runner.started"]);
    const rotated = ws.list().filter((name) => /^events\.\d+\.jsonl$/u.test(name));
    expect(rotated).toHaveLength(1);
    expect(ws.read(rotated[0]!)).toBe(seeded);
    // The rotated log awaits its consumer without holding back local drain.
    const report = await status(ws);
    expect(report.drained).toBe(true);
    expect(report.events).toMatchObject({ drained: false, rotated });
  });

  contract("startup terminates a torn tail and keeps historical JSONL", async () => {
    const ws = workspace();
    idle(ws);
    const whole = line(ws, "resident-identity-changed", "before-crash");
    ws.write("events.imported-1800000000/archived.json", "{}\n");
    ws.write("events.jsonl", `${whole}{"schema":1,"id":"ab`);
    const runner = start(ws);
    try {
      await runner.until(() => types(ws).includes("runner.started"));
    } finally {
      await runner.stop();
    }
    expect(runner.output().stdout).toContain(
      "bus: terminated a torn last line in events.jsonl; ingest quarantines it",
    );
    expect(ws.read("events.jsonl").startsWith(`${whole}{"schema":1,"id":"ab\n`)).toBe(true);
    expect(types(ws)).toEqual(["resident-identity-changed", "runner.started"]);
    expect(ws.exists("events.quarantine.jsonl")).toBe(false);
    expect((await status(ws)).drained).toBe(true);
    expect(ws.read("events.imported-1800000000/archived.json")).toBe("{}\n");
  });

  contract("both startup paths refuse an unmigrated outbox before writing bus state", async () => {
    const ws = workspace();
    idle(ws);
    const outbox = '{"kind":"attempt","key":"old","message":"pending","sent":false}\n';
    const torn = '{"schema":1,"id":"ab';
    ws.write("events/pending.json", outbox);
    ws.write("events.jsonl", torn);
    const sha = "c".repeat(40);
    const deploy = `${sha}\n${ws.path(`gate-${sha}`)}\n`;
    ws.write("deploy-pending", deploy);
    const before = ws.list();

    const run = await execute(impl.run(ws));
    const start = await cli(ws, ["runner", "start"]);
    expect(run).toMatchObject({ code: EXIT_REFUSED, stdout: "" });
    expect(start).toMatchObject({ code: EXIT_INVALID, stdout: "" });
    for (const result of [run, start]) {
      expect(result.stderr).toContain(ws.path("events"));
      expect(result.stderr).toContain("Delivery Kit 6.1.2 with Coordination Kit >=2.0.1 <3.0.0");
    }
    expect(ws.list()).toEqual(before);
    expect(ws.list("events")).toEqual(["pending.json"]);
    expect(ws.read("events/pending.json")).toBe(outbox);
    expect(ws.read("events.jsonl")).toBe(torn);
    expect(ws.read("deploy-pending")).toBe(deploy);
  });
});
