// Delivery events as Coordination Kit messages: the runner's start line and recorded identity, failures sent
// to the project and `--notify` recipients with per-recipient keys, retries without duplicates, resumption of pending messages, a stop that never waits for a
// send, options that `start` passes to the detached runner and no session environment in the
// child. The fake Coordination Kit CLI sits at the workspace's node_modules path.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { cli, offer, type Runner, startRunner, startRunnerAt } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { KIT_ROOT, SHA, type Workspace, writeJson } from "../lib/workspace.ts";

/** A project whose only delivery (minute 05) is never reached. */
function idle(ws: Workspace): void {
  ws.config.cron = "5 * * * *";
}

function types(ws: Workspace): string[] {
  return ws.events().map((event) => event.type);
}

function start(ws: Workspace, speed = 30): Runner {
  ws.setClock(at(59, 58), speed);
  return startRunner(ws);
}

function eventId(ws: Workspace, type: string, key: string): string {
  return createHash("sha256").update(`${ws.project}\n${type}\n${key}`).digest("hex");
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
  return (JSON.parse(result.stdout) as { projects: Record<string, unknown>[] }).projects[0]!;
}

/** The `--notify` addresses the workspace runner recorded at its start. */
function rootNotify(ws: Workspace): unknown {
  const file = join(ws.coordinationRoot, ".delivery-kit", "runner.json");
  return (JSON.parse(readFileSync(file, "utf8")) as { notify: unknown }).notify;
}

suite("messages", () => {
  const workspace = workspaces();

  contract("one line tells a start, and runner.json identifies the runner", async () => {
    const ws = workspace();
    idle(ws);
    ws.notify(["games-workspace"]);
    const runner = start(ws);
    try {
      await runner.armed();
    } finally {
      await runner.stop();
    }
    expect(ws.logLines()).toEqual([
      {
        level: "info",
        text: expect.stringMatching(
          /^started: next delivery \d{4}-\d\d-\d\d \d\d:05 E[DS]T, deployment cloudflare, failures go to \S+, games-workspace$/u,
        ),
      },
      { level: "info", text: "stopped" },
    ]);
    const identity = ws.readJson("runner.json");
    expect(identity).toMatchObject({
      cli_sha256: createHash("sha256")
        .update(readFileSync(join(KIT_ROOT, "dist", "cli.js")))
        .digest("hex"),
      version: readFileSync(join(KIT_ROOT, "VERSION"), "utf8").trim(),
    });
    expect(ws.read("runner.lock").trim()).toBe(identity.token);
  });

  contract("each failure reaches the project and every --notify address once per key", async () => {
    const ws = workspace();
    ws.config.cron = "0 * * * *";
    ws.config.gate = ["exit 4"];
    offer(ws, ["bus/test-input"]);
    // The project's own ID and a repeated address add no second send.
    ws.notify([
      "games-workspace",
      ws.project,
      "games-workspace/game-coordinator",
      "games-workspace",
    ]);
    ws.installCoordinationKit();
    ws.env = { ...ws.env, CLAUDE_CODE_SESSION_ID: "session", CODEX_THREAD_ID: "thread" };
    const recipients = [ws.project, "games-workspace", "games-workspace/game-coordinator"];
    const runner = await startRunnerAt(ws, at(59, 58), 30);
    let expected: string[];
    try {
      await runner.until(() => types(ws).includes("gate_failed"));
      await runner.until(
        () => recipients.length === sends(ws).length && ws.list("outbox").length === 0,
      );
      // The event's key is the second its delivery started, within the minutes that this case runs.
      const ids = Array.from({ length: 180 }, (_, second) =>
        eventId(ws, "gate_failed", String(at(59, 58) + second)),
      );
      const id = Object.keys(ws.coordinationKitStore())[0]!.split(":")[0]!;
      expect(ids).toContain(id);
      expected = recipients.map((address) => key(id, address));
    } finally {
      await runner.stop();
    }
    // The capture is logged only.
    expect(types(ws)).toEqual(["attempt_captured", "gate_failed"]);
    const store = ws.coordinationKitStore();
    expect(Object.keys(store).sort()).toEqual([...expected].sort());
    for (const name of expected) {
      expect(store[name]).toEqual({
        from: "delivery-kit",
        to: name.split(":")[1]!.replace(".", "/"),
      });
    }
    const calls = ws.coordinationKitCalls();
    expect(calls[0]!.args).toEqual([
      "--workspace",
      ws.coordinationRoot,
      "--version",
      "--format",
      "json",
    ]);
    expect(calls[1]!.args).toEqual([
      "--workspace",
      ws.coordinationRoot,
      "session",
      "list",
      "--format",
      "json",
    ]);
    expect(calls.filter((call) => call.args.includes("--version"))).toHaveLength(1);
    for (const call of calls) expect(call.session).toEqual([]);
    const failureSends = sends(ws);
    expect(failureSends.map((call) => call.args.slice(2, 6))).toEqual(
      recipients.map(() => ["msg", "send", "--from", "delivery-kit"]),
    );
    // Sends follow outbox order; the start line below shows the recipient order.
    expect(failureSends.map((call) => option(call.args, "--to")).sort()).toEqual(
      [...recipients].sort(),
    );
    expect(failureSends.map((call) => option(call.args, "--key")).sort()).toEqual(
      [...expected].sort(),
    );
    for (const call of failureSends) {
      const to = option(call.args, "--to")!;
      expect(call.args.slice(6)).toEqual([
        "--to",
        to,
        "--key",
        option(call.args, "--key"),
        "--body-file",
        option(call.args, "--body-file"),
        "--format",
        "json",
      ]);
      const [headline, detail, ...rest] = call.body!.split("\n");
      expect(headline).toBe(`${ws.project}: the gate failed; nothing was pushed.`);
      expect(detail).toMatch(
        new RegExp(
          String.raw`^\S+ \S+ E[DS]T the gate failed for main ${SHA}: step 1 \(exit 4\) exited 4; .* gates it again\.$`,
          "u",
        ),
      );
      expect(rest).toEqual([""]);
    }
    expect(ws.logLines()[0]?.text).toMatch(
      new RegExp(`, failures go to ${recipients.join(", ")}$`, "u"),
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
    const stored = key(eventId(ws, "ci_failure", "a".repeat(40)), ws.project);
    const unsent = key(eventId(ws, "deploy_success", "a".repeat(40)), ws.project);
    ws.write(`outbox/${stored}.txt`, "CI failed\n");
    ws.write(`outbox/${unsent}.fyi`, "delivered\n");
    writeJson(join(ws.fakeDir, "coordination-kit-store.json"), {
      [stored]: { from: "delivery-kit", to: ws.project },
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
    const lines = ws.logLines();
    expect(lines).toContainEqual({
      level: "warning",
      text: expect.stringMatching(
        /^message \S+ to \S+ not sent: exit 1: fake coordination-kit: store busy; next try in 5 s$/u,
      ),
    });
    expect(lines).toContainEqual({
      level: "info",
      text: expect.stringMatching(
        /^sending message \S+ to \S+ works again after [123] failures?$/u,
      ),
    });
    const debug = (text: string) => ({ level: "debug", text });
    expect(lines).toContainEqual(debug(`message ${stored} to ${ws.project} already stored`));
    expect(lines).toContainEqual(debug(`message ${unsent} to ${ws.project} sent`));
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
      };
      ws.setClock(at(1), 1);
      ws.installCoordinationKit({ hang: 300 });
      ws.notify(["games-workspace"]);
      // An earlier runner left two messages.
      const pending = [ws.project, "games-workspace"].map((to) =>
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
        expect(JSON.parse(stopped.stdout)).toMatchObject({ stopped: true });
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
      const started = ws.logLines().filter(({ text }) => text.startsWith("started: "));
      expect(started).toHaveLength(2);
      // The detached runners received --workspace and --notify from start.
      expect(rootNotify(ws)).toEqual(["games-workspace"]);
      expect(Object.keys(ws.coordinationKitStore()).sort()).toEqual([...pending].sort());
      const sent = ws.coordinationKitCalls().filter(({ args }) => args.includes("send"));
      expect(sent).not.toEqual([]);
      for (const call of sent) {
        expect(call.args.slice(0, 2)).toEqual(["--workspace", ws.coordinationRoot]);
      }
      expect(ws.list("outbox")).toEqual([]);
    },
  );
});
