// Delivery events as Coordination Kit messages: the runner.started identity, sends to the top-level
// and per-app `notify` recipients with per-recipient keys and no implicit app recipient, retries
// without duplicates, resumption of pending messages, parking of a refused recipient's message, no
// sends without coordination-kit.json, a supported version or any recipient, a stop that never
// waits for a send, no session environment in the child, and refusal of an unmigrated 6.0 outbox. The fake Coordination Kit CLI sits at the workspace's
// node_modules path.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { cli, execute, impl, type Resident, startRunner, startRunnerAt } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, EXIT_REFUSED, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { type Workspace, writeJson } from "../lib/workspace.ts";

/** A game whose only departure (minute 05) is never reached. */
function idle(ws: Workspace): void {
  ws.config.schedule = { minutes: ["05"], timezone: "America/Toronto" };
  ws.config.git = { main: "main", remote: "origin", github: "" };
}

function types(ws: Workspace): string[] {
  return ws.events().map((event) => String(event.type));
}

function start(ws: Workspace, speed = 30): Resident {
  ws.setClock(at(59, 58), speed);
  return startRunner(ws);
}

function eventId(ws: Workspace, type: string, key: string): string {
  return createHash("sha256").update(`${ws.game}\n${type}\n${key}`).digest("hex");
}

/** The key the runner sends an event to `address` under. */
function key(id: string, address: string): string {
  return `${id}:${address.replace("/", ".")}`;
}

function sends(ws: Workspace) {
  return ws.coordinationKitCalls().filter((call) => call.args.includes("send"));
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

async function status(ws: Workspace): Promise<Record<string, unknown>> {
  const result = await cli(ws, ["status"]);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

/** Set the top-level and this app's recipients in delivery-workspace.json. */
function notify(ws: Workspace, top: string[], app: string[] = []): void {
  const path = join(ws.workspaceRoot, "delivery-workspace.json");
  const catalog = JSON.parse(readFileSync(path, "utf8"));
  catalog.notify = top;
  catalog.apps[ws.game].notify = app;
  writeJson(path, catalog);
}

/** The app's Tech role address. */
function tech(ws: Workspace): string {
  return `${ws.game}/tech`;
}

suite("messages", () => {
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

  contract("each event reaches top-level then app notify addresses once per key", async () => {
    const ws = workspace();
    idle(ws);
    ws.config.schedule = { minutes: ["00"], timezone: "America/Toronto" };
    ws.config.reports = { scheduledTicks: true };
    impl.offer(ws, []);
    notify(
      ws,
      ["games-workspace", "games-workspace/game-coordinator"],
      [tech(ws), "games-workspace"],
    );
    ws.installCoordinationKit();
    ws.env = { ...ws.env, CLAUDE_CODE_SESSION_ID: "session", CODEX_THREAD_ID: "thread" };
    const recipients = ["games-workspace", "games-workspace/game-coordinator", tech(ws)];
    const runner = await startRunnerAt(ws, at(59, 58), 30);
    let expected: string[] = [];
    try {
      await runner.until(() => types(ws).includes("scheduled-delivery-status"));
      const ids = ws.events().map((event) => String(event.id));
      expected = ids.flatMap((id) => recipients.map((address) => key(id, address)));
      await runner.until(
        () =>
          expected.every((name) => name in ws.coordinationKitStore()) &&
          ws.list("outbox").length === 0,
      );
    } finally {
      await runner.stop();
    }
    const store = ws.coordinationKitStore();
    for (const name of expected) {
      expect(store[name]).toEqual({
        from: "delivery-kit",
        to: name.split(":")[1]!.replace(".", "/"),
      });
    }
    const calls = ws.coordinationKitCalls();
    expect(calls[0]!.args).toEqual(["--root", ws.workspaceRoot, "--version", "--json"]);
    expect(calls.filter((call) => call.args.includes("--version"))).toHaveLength(1);
    for (const call of calls) expect(call.session).toEqual([]);
    const tick = ws.events().find((event) => event.type === "scheduled-delivery-status")!;
    const tickSends = sends(ws).filter((call) =>
      option(call.args, "--key")?.startsWith(String(tick.id)),
    );
    expect(tickSends.map((call) => call.args.slice(2, 6))).toEqual(
      recipients.map(() => ["msg", "send", "--from", "delivery-kit"]),
    );
    // Sends follow outbox order; the startup line below shows the recipient order.
    expect(tickSends.map((call) => option(call.args, "--to")).sort()).toEqual(
      [...recipients].sort(),
    );
    const tickId = eventId(ws, "scheduled-delivery-status", String(tick.key));
    expect(tickSends.map((call) => option(call.args, "--key")).sort()).toEqual(
      recipients.map((address) => key(tickId, address)).sort(),
    );
    for (const call of tickSends) {
      expect(call.args).not.toContain("--intent");
      expect(JSON.parse(call.body!)).toEqual(tick);
    }
    expect(runner.output().stdout).toContain(
      `bus: Coordination Kit 20.0.0 messaging on; recipients ${recipients.join(", ")}`,
    );
    expect(ws.list("outbox")).toEqual([]);
    expect(await status(ws)).toMatchObject({ drained: true, outbox_pending: 0 });
  });

  contract("a failed or interrupted send is retried without a duplicate message", async () => {
    const ws = workspace();
    idle(ws);
    notify(ws, [], [tech(ws)]);
    ws.installCoordinationKit({ fail: 3 });
    // An earlier runner stopped after writing two messages: one Coordination Kit already
    // stored before the runner could remove it, and one it never sent.
    const stored = key(eventId(ws, "push", "a".repeat(40)), tech(ws));
    const unsent = key(eventId(ws, "ci_success", "a".repeat(40)), tech(ws));
    ws.write(`outbox/${stored}.json`, '{"type":"push"}\n');
    ws.write(`outbox/${unsent}.json`, '{"type":"ci_success"}\n');
    writeJson(join(ws.fakeDir, "coordination-kit-store.json"), {
      [stored]: { from: "delivery-kit", to: tech(ws) },
    });
    expect((await status(ws)).outbox_pending).toBe(2);
    const runner = start(ws);
    let started = "";
    try {
      await runner.until(() => types(ws).includes("runner.started"));
      started = key(
        String(ws.events().find((event) => event.type === "runner.started")!.id),
        tech(ws),
      );
      await runner.until(
        () => ws.list("outbox").length === 0 && started in ws.coordinationKitStore(),
      );
    } finally {
      await runner.stop();
    }
    expect(Object.keys(ws.coordinationKitStore()).sort()).toEqual([started, stored, unsent].sort());
    const output = runner.output().stdout;
    expect(output).toMatch(
      /not sent \(exit 1: fake coordination-kit: store busy\); retrying in 5 s/u,
    );
    expect(output).toContain(`bus: message ${stored} to ${tech(ws)} already stored`);
    expect(output).toContain(`bus: message ${unsent} to ${tech(ws)} sent`);
    expect(
      sends(ws)
        .filter((call) => option(call.args, "--key") === unsent)
        .at(-1)?.body,
    ).toBe('{"type":"ci_success"}\n');
  });

  contract(
    "a refused recipient's message is parked once while the others are delivered",
    async () => {
      const ws = workspace();
      idle(ws);
      const missing = "games-workspace/missing";
      notify(ws, [missing], [tech(ws)]);
      ws.installCoordinationKit({ refuse: { [missing]: "unknown-recipient" } });
      const runner = start(ws);
      let delivered = "";
      let refused = "";
      try {
        await runner.until(() => types(ws).includes("runner.started"));
        const id = String(ws.events().find((event) => event.type === "runner.started")!.id);
        delivered = key(id, tech(ws));
        refused = key(id, missing);
        await runner.until(
          () =>
            delivered in ws.coordinationKitStore() &&
            ws.list("outbox").join() === "parked" &&
            ws.list("outbox", "parked").includes(`${refused}.json`),
        );
      } finally {
        await runner.stop();
      }
      const refusedSends = sends(ws).filter((call) => option(call.args, "--key") === refused);
      expect(refusedSends).toHaveLength(1);
      expect(Object.keys(ws.coordinationKitStore())).toEqual([delivered]);
      expect(ws.list("outbox")).toEqual(["parked"]);
      expect(ws.list("outbox", "parked")).toEqual([`${refused}.cause`, `${refused}.json`]);
      expect(ws.read("outbox", "parked", `${refused}.json`)).toBe(refusedSends[0]!.body);
      expect(ws.readJson("outbox", "parked", `${refused}.cause`)).toMatchObject({
        error: "unknown-recipient",
        exit: 3,
        key: refused,
        stderr: null,
        to: missing,
      });
      const output = runner.output().stdout;
      expect(output).toContain(`bus: message ${delivered} to ${tech(ws)} sent`);
      expect(
        output.split(`bus: message ${refused} to ${missing} parked: unknown-recipient`),
      ).toHaveLength(2);
      expect(output).not.toContain(`bus: message ${refused} to ${missing} not sent`);
      expect(await status(ws)).toMatchObject({
        drained: true,
        outbox_parked: 1,
        outbox_pending: 0,
      });
    },
  );

  contract.each([
    {
      case: "without coordination-kit.json",
      version: "20.0.0",
      config: false,
      reason: "coordination-kit.json absent",
    },
    {
      case: "with Coordination Kit 19",
      version: "19.0.0",
      config: true,
      reason: "version 19.0.0 is outside >=20.0.0 <21.0.0",
    },
  ])("nothing is sent $case and each event is logged", async ({ config, reason, version }) => {
    const ws = workspace();
    idle(ws);
    ws.config.schedule = { minutes: ["00"], timezone: "America/Toronto" };
    ws.config.reports = { scheduledTicks: true };
    impl.offer(ws, []);
    ws.installCoordinationKit({ version }, config);
    const runner = await startRunnerAt(ws, at(59, 58), 30);
    try {
      await runner.until(() => types(ws).includes("scheduled-delivery-status"));
    } finally {
      await runner.stop();
    }
    const output = runner.output().stdout;
    const off = `bus: Coordination Kit messaging off (${reason}); events are logged only`;
    expect(output.split(off)).toHaveLength(2);
    expect(output).toMatch(
      /^bus: event not sent: \{"schema":1,.*"type":"scheduled-delivery-status"/mu,
    );
    expect(output).not.toMatch(/^bus: event \{/mu);
    expect(sends(ws)).toEqual([]);
    expect(ws.coordinationKitCalls()).toHaveLength(config ? 1 : 0);
    expect(ws.exists("outbox")).toBe(false);
    expect(ws.exists("events.jsonl")).toBe(false);
    const report = await status(ws);
    expect(report).toMatchObject({ drained: true, outbox_pending: 0, reporter_blockers: [] });
    for (const field of ["events", "coordination_kit", "coordinator_cli", "observer_adoption"]) {
      expect(report).not.toHaveProperty(field);
    }
  });

  contract("an app with no notify recipients logs each event and fails check", async () => {
    const ws = workspace();
    idle(ws);
    ws.config.schedule = { minutes: ["00"], timezone: "America/Toronto" };
    ws.config.reports = { scheduledTicks: true };
    impl.offer(ws, []);
    ws.installCoordinationKit();
    const runner = await startRunnerAt(ws, at(59, 58), 30);
    try {
      await runner.until(() => types(ws).includes("scheduled-delivery-status"));
    } finally {
      await runner.stop();
    }
    const output = runner.output().stdout;
    expect(output).toContain(
      "bus: Coordination Kit 20.0.0 messaging on; recipients none; events are logged only",
    );
    expect(output).toMatch(
      /^bus: event not sent: \{"schema":1,.*"type":"scheduled-delivery-status"/mu,
    );
    expect(sends(ws)).toEqual([]);
    expect(ws.list("outbox")).toEqual([]);
    expect(await status(ws)).toMatchObject({ drained: true, outbox_pending: 0 });
    const problem = `${join(ws.workspaceRoot, "delivery-workspace.json")}: /apps/${ws.game}/notify: no notify recipients; events are logged only`;
    const check = await execute(impl.check(ws));
    expect(check.code).toBe(EXIT_INVALID);
    expect(JSON.parse(check.stdout)).toMatchObject({
      apps: [{ appId: ws.game, problems: [problem] }],
      ok: false,
    });
    notify(ws, [], [tech(ws)]);
    const fixed = await execute(impl.check(ws));
    expect(fixed.code, fixed.stderr).toBe(0);
  });

  contract("stop never waits for a send, and the next start resumes it", async () => {
    const ws = workspace();
    ws.config = {
      schema: 1,
      git: { main: "main", remote: "origin", github: "" },
      schedule: { minutes: ["00"], timezone: "UTC" },
      gate: { image: "unused", install: "", steps: [] },
      resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
      deploy: { mode: "none", skipPattern: "" },
      reports: {},
    };
    ws.setClock(at(1), 1);
    notify(ws, [], [tech(ws)]);
    ws.installCoordinationKit({ hang: 300 });
    const pids = (): number[] => ws.coordinationKitCalls().map((call) => call.pid);
    try {
      const started = await cli(ws, ["start"]);
      expect(started.code, started.stderr).toBe(0);
      const deadline = Date.now() + 60_000;
      while (sends(ws).length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(sends(ws)).toHaveLength(1);
      const before = Date.now();
      const stopped = await cli(ws, ["stop", "--timeout", "120"]);
      expect(stopped.code, stopped.stdout + stopped.stderr).toBe(0);
      expect(JSON.parse(stopped.stdout)).toMatchObject({ locksFree: true, stopped: true });
      expect(Date.now() - before).toBeLessThan(60_000);
      expect(ws.coordinationKitStore()).toEqual({});
      expect(await status(ws)).toMatchObject({ drained: true, outbox_pending: 1 });
      for (const pid of pids()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }

      ws.coordinationKit({});
      const again = await cli(ws, ["start"]);
      expect(again.code, again.stderr).toBe(0);
      const resumed = Date.now() + 60_000;
      while (Object.keys(ws.coordinationKitStore()).length < 2 && Date.now() < resumed) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const final = await cli(ws, ["stop", "--timeout", "120"]);
      expect(final.code, final.stdout + final.stderr).toBe(0);
    } finally {
      for (const pid of pids()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      if (ws.exists("runner.identity.json")) {
        try {
          process.kill(Number(ws.readJson("runner.identity.json").pid), "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
    const started = ws.events().filter((event) => event.type === "runner.started");
    expect(started).toHaveLength(2);
    expect(Object.keys(ws.coordinationKitStore()).sort()).toEqual(
      started.map((event) => key(String(event.id), tech(ws))).sort(),
    );
    expect(ws.list("outbox")).toEqual([]);
  });

  contract("both startup paths refuse an unmigrated outbox before writing bus state", async () => {
    const ws = workspace();
    idle(ws);
    const outbox = '{"kind":"attempt","key":"old","message":"pending","sent":false}\n';
    ws.write("events/pending.json", outbox);
    const sha = "c".repeat(40);
    const deploy = `${sha}\n${ws.path(`gate-${sha}`)}\n`;
    ws.write("deploy-pending", deploy);
    const before = ws.list();

    const run = await execute(impl.run(ws));
    const start = await cli(ws, ["start"]);
    expect(run).toMatchObject({ code: EXIT_REFUSED, stdout: "" });
    expect(start).toMatchObject({ code: EXIT_INVALID, stdout: "" });
    for (const result of [run, start]) {
      expect(result.stderr).toContain(ws.path("events"));
      expect(result.stderr).toContain("Delivery Kit 6.1.2 with Coordination Kit >=2.0.1 <3.0.0");
    }
    expect(ws.list()).toEqual(before);
    expect(ws.list("events")).toEqual(["pending.json"]);
    expect(ws.read("events/pending.json")).toBe(outbox);
    expect(ws.read("deploy-pending")).toBe(deploy);
  });
});
