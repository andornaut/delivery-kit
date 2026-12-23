// Delivery events as Coordination Kit messages: the logged runner.started identity, failures sent
// to the app and `--notify` recipients with `--default-crew` on each bare `APP` and per-recipient
// keys, retries without duplicates, resumption of pending messages, a stop that never waits for a
// send, options that `start` passes to the detached runner and no session environment in the
// child. The fake Coordination Kit CLI sits at the coordination root's node_modules path.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { cli, offer, type Resident, startRunner, startRunnerAt } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { type Workspace, writeJson } from "../lib/workspace.ts";

/** An app whose only departure (minute 05) is never reached. */
function idle(ws: Workspace): void {
  ws.config.cron = "5 * * * *";
}

function types(ws: Workspace): string[] {
  return ws.events().map((event) => String(event.type));
}

function start(ws: Workspace, speed = 30): Resident {
  ws.setClock(at(59, 58), speed);
  return startRunner(ws);
}

function eventId(ws: Workspace, type: string, key: string): string {
  return createHash("sha256").update(`${ws.app}\n${type}\n${key}`).digest("hex");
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
  return (JSON.parse(result.stdout) as { apps: Record<string, unknown>[] }).apps[0]!;
}

/** The `--notify` addresses the root runner recorded at its start. */
function rootNotify(ws: Workspace): unknown {
  const file = join(ws.coordinationRoot, ".delivery-kit", "runner.json");
  return (JSON.parse(readFileSync(file, "utf8")) as { notify: unknown }).notify;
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
    const identity = ws.readJson("runner.json");
    expect([event.appId, event.kind, event.key, event.status, event.sha]).toEqual([
      ws.app,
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

  contract("each failure reaches the app and every --notify address once per key", async () => {
    const ws = workspace();
    ws.config.cron = "0 * * * *";
    ws.config.gate = ["exit 4"];
    offer(ws, ["bus/test-input"]);
    // The app's own ID and a repeated address add no second send.
    ws.notify(["games-workspace", ws.app, "games-workspace/game-coordinator", "games-workspace"]);
    ws.installCoordinationKit();
    ws.env = { ...ws.env, CLAUDE_CODE_SESSION_ID: "session", CODEX_THREAD_ID: "thread" };
    const recipients = [ws.app, "games-workspace", "games-workspace/game-coordinator"];
    const runner = await startRunnerAt(ws, at(59, 58), 30);
    let expected: string[] = [];
    try {
      await runner.until(() => types(ws).includes("blocked-full-gate"));
      const { id } = ws.events().find((event) => event.type === "blocked-full-gate")!;
      expected = recipients.map((address) => key(String(id), address));
      await runner.until(
        () =>
          expected.every((name) => name in ws.coordinationKitStore()) &&
          ws.list("outbox").length === 0,
      );
    } finally {
      await runner.stop();
    }
    // The start, the attempt and its capture are logged only.
    expect(types(ws)).toEqual(expect.arrayContaining(["runner.started", "attempt-captured"]));
    const store = ws.coordinationKitStore();
    expect(Object.keys(store).sort()).toEqual([...expected].sort());
    for (const name of expected) {
      expect(store[name]).toEqual({
        from: "delivery-kit",
        to: name.split(":")[1]!.replace(".", "/"),
      });
    }
    const calls = ws.coordinationKitCalls();
    expect(calls[0]!.args).toEqual(["--root", ws.coordinationRoot, "--version", "--json"]);
    expect(calls[1]!.args).toEqual([
      "--root",
      ws.coordinationRoot,
      "crew",
      "list",
      "--format",
      "json",
    ]);
    expect(calls.filter((call) => call.args.includes("--version"))).toHaveLength(1);
    for (const call of calls) expect(call.session).toEqual([]);
    const failure = ws.events().find((event) => event.type === "blocked-full-gate")!;
    const failureSends = sends(ws).filter((call) =>
      option(call.args, "--key")?.startsWith(String(failure.id)),
    );
    expect(failureSends.map((call) => call.args.slice(2, 6))).toEqual(
      recipients.map(() => ["msg", "send", "--from", "delivery-kit"]),
    );
    // Sends follow outbox order; the startup line below shows the recipient order.
    expect(failureSends.map((call) => option(call.args, "--to")).sort()).toEqual(
      [...recipients].sort(),
    );
    const failureId = eventId(ws, "blocked-full-gate", String(failure.key));
    expect(failureSends.map((call) => option(call.args, "--key")).sort()).toEqual(
      recipients.map((address) => key(failureId, address)).sort(),
    );
    const defaultCrew = failureSends.filter((call) => call.args.includes("--default-crew"));
    expect(defaultCrew.map((call) => option(call.args, "--to")).sort()).toEqual(
      [ws.app, "games-workspace"].sort(),
    );
    for (const call of failureSends) {
      const to = option(call.args, "--to")!;
      expect(call.args.slice(6)).toEqual([
        "--to",
        to,
        ...(to.includes("/") ? [] : ["--default-crew"]),
        "--key",
        option(call.args, "--key"),
        "--body-file",
        option(call.args, "--body-file"),
        "--format",
        "json",
      ]);
      expect(call.body).toBe(
        `${ws.app}: the gate failed; nothing was pushed.\n${String(failure.detail)}\n`,
      );
    }
    expect(runner.output().stdout).toContain(
      `bus: Coordination Kit 29.0.0 messaging on; failures go to ${recipients.join(", ")}`,
    );
    expect(ws.list("outbox")).toEqual([]);
    expect(await status(ws)).toMatchObject({ idle: true, outboxPending: 0 });
  });

  contract("a failed or interrupted send is retried without a duplicate message", async () => {
    const ws = workspace();
    idle(ws);
    ws.installCoordinationKit({ fail: 3 });
    // An earlier runner stopped after writing two messages: one Coordination Kit already
    // stored before the runner could remove it, and one it never sent.
    const stored = key(eventId(ws, "ci_failure", "a".repeat(40)), ws.app);
    const unsent = key(eventId(ws, "deploy_success", "a".repeat(40)), ws.app);
    ws.write(`outbox/${stored}.json`, '{"type":"ci_failure"}\n');
    ws.write(`outbox/${unsent}.fyi`, "delivered\n");
    writeJson(join(ws.fakeDir, "coordination-kit-store.json"), {
      [stored]: { from: "delivery-kit", to: ws.app },
    });
    expect((await status(ws)).outboxPending).toBe(2);
    const runner = start(ws);
    try {
      await runner.until(
        () => ws.list("outbox").length === 0 && unsent in ws.coordinationKitStore(),
      );
    } finally {
      await runner.stop();
    }
    expect(Object.keys(ws.coordinationKitStore()).sort()).toEqual([stored, unsent].sort());
    const output = runner.output().stdout;
    expect(output).toMatch(
      /not sent \(exit 1: fake coordination-kit: store busy\); retrying in 5 s/u,
    );
    expect(output).toContain(`bus: message ${stored} to ${ws.app} already stored`);
    expect(output).toContain(`bus: message ${unsent} to ${ws.app} sent`);
    expect(
      sends(ws)
        .filter((call) => option(call.args, "--key") === unsent)
        .at(-1)?.body,
    ).toBe("delivered\n");
    const quiet = sends(ws).filter((call) => call.args.includes("--fyi"));
    expect(new Set(quiet.map((call) => option(call.args, "--key")))).toEqual(new Set([unsent]));
  });

  contract(
    "stop never waits for a send, the next start resumes it, and start passes its options",
    async () => {
      const ws = workspace();
      ws.config = {
        schema: 1,
        cron: "0 * * * *",
        gate: ["true"],
        loadLimit: 24,
      };
      ws.setClock(at(1), 1);
      ws.installCoordinationKit({ hang: 300 });
      ws.notify(["games-workspace"]);
      // An earlier runner left two messages.
      const pending = [ws.app, "games-workspace"].map((to) =>
        key(eventId(ws, "ci_failure", "a".repeat(40)), to),
      );
      for (const name of pending) ws.write(`outbox/${name}.txt`, "CI failed\n");
      const pids = (): number[] => ws.coordinationKitCalls().map((call) => call.pid);
      try {
        const started = await cli(ws, ["runner", "start"]);
        expect(started.code, started.stderr).toBe(0);
        const deadline = Date.now() + 60_000;
        while (sends(ws).length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(sends(ws)).toHaveLength(1);
        const before = Date.now();
        const stopped = await cli(ws, ["runner", "stop", "--timeout", "2m"]);
        expect(stopped.code, stopped.stdout + stopped.stderr).toBe(0);
        expect(JSON.parse(stopped.stdout)).toMatchObject({ locksFree: true, stopped: true });
        expect(Date.now() - before).toBeLessThan(60_000);
        expect(ws.coordinationKitStore()).toEqual({});
        expect(await status(ws)).toMatchObject({ idle: true, outboxPending: 2 });
        for (const pid of pids()) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }

        ws.coordinationKit({});
        const again = await cli(ws, ["runner", "start"]);
        expect(again.code, again.stderr).toBe(0);
        const resumed = Date.now() + 60_000;
        while (
          (Object.keys(ws.coordinationKitStore()).length < 2 || ws.list("outbox").length > 0) &&
          Date.now() < resumed
        ) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const final = await cli(ws, ["runner", "stop", "--timeout", "2m"]);
        expect(final.code, final.stdout + final.stderr).toBe(0);
      } finally {
        for (const pid of pids()) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
        if (ws.exists("runner.json")) {
          try {
            process.kill(Number(ws.readJson("runner.json").pid), "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      const started = ws.events().filter((event) => event.type === "runner.started");
      expect(started).toHaveLength(2);
      // The detached runners received --root and --notify from start.
      expect(rootNotify(ws)).toEqual(["games-workspace"]);
      expect(Object.keys(ws.coordinationKitStore()).sort()).toEqual([...pending].sort());
      for (const call of ws.coordinationKitCalls()) {
        expect(call.args.slice(0, 2)).toEqual(["--root", ws.coordinationRoot]);
      }
      expect(ws.list("outbox")).toEqual([]);
    },
  );
});
