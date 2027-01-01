import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { COORDINATION_KIT_CLI } from "../lib/coordination.ts";
import { eventId, messageKey } from "../state/events.ts";
import {
  enqueueMessage,
  outboxFile,
  parkedCauseFile,
  parkedCount,
  pendingCount,
  type PendingMessage,
  pendingMessages,
} from "../state/outbox.ts";
import { busPaths } from "../state/paths.ts";
import { makeProject, manualClock, PROJECT, recordingLog, TEST_KIT } from "../testing/project.ts";
import { until } from "../testing/wait.ts";
import {
  cliSend,
  DeliveryMessages,
  RETRY_MIN_SECONDS,
  type Send,
  type SendOutcome,
  sendOutcome,
} from "./messages.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const SESSION = { CLAUDE_CODE_SESSION_ID: "session", CODEX_THREAD_ID: "thread" };

/** The fake CLI module; it finds its control and call log at the workspace. */
const FAKE_CLI = [
  'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
  'const workspace = new URL("../../../../", import.meta.url);',
  'const control = JSON.parse(readFileSync(new URL("fake.json", workspace), "utf8"));',
  "const args = process.argv.slice(2);",
  'if (args.includes("--version")) {',
  '  console.log(JSON.stringify({ interface: control.interface, version: "0.1.0" }));',
  "  process.exit(control.versionExit);",
  "}",
  'const at = args.indexOf("--body-file");',
  'const body = at === -1 ? null : readFileSync(args[at + 1], "utf8");',
  "const call = JSON.stringify({ args, body, env: process.env });",
  'appendFileSync(new URL("calls.jsonl", workspace), call + "\\n");',
  "if (control.exit !== 0) {",
  '  process.stderr.write(control.stderr ?? "refused\\n");',
  "  process.exit(control.exit);",
  "}",
  'if (args.includes("slow:k")) {',
  '  for (let i = 0; i < 1000 && !existsSync(new URL("release", workspace)); i += 1)',
  "    await new Promise((resolve) => setTimeout(resolve, 10));",
  '  writeFileSync(new URL("finished", workspace), "");',
  "}",
  'const duplicate = args.some((arg) => arg.startsWith("dup:"));',
  "console.log(JSON.stringify({ schema: 1, duplicate }));",
  "",
].join("\n");

/**
 * A workspace with a fake Coordination Kit CLI module that records each call's argv,
 * environment and body file to calls.jsonl.
 */
function fakeWorkspace(
  options: { exit?: number; interface?: number; stderr?: string; versionExit?: number } = {},
): string {
  const workspace = mkdtempSync(join(tmpdir(), "delivery-kit-ck-"));
  writeFileSync(join(workspace, "coordination-kit.json"), "{}\n");
  const cli = join(workspace, COORDINATION_KIT_CLI);
  mkdirSync(dirname(cli), { recursive: true });
  const control = { exit: 0, interface: 6, versionExit: 0, ...options };
  writeFileSync(join(workspace, "fake.json"), JSON.stringify(control));
  writeFileSync(cli, FAKE_CLI);
  return workspace;
}

function calls(
  workspace: string,
): { args: string[]; body: string | null; env: NodeJS.ProcessEnv }[] {
  const path = join(workspace, "calls.jsonl");
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as never)
    : [];
}

describe("cliSend", () => {
  const message = (
    workspace: string,
    key: string,
    to = "games-workspace/game-coordinator",
  ): PendingMessage => {
    const file = join(workspace, "body.json");
    writeFileSync(file, '{"type":"push"}\n');
    return { file, fyi: false, key, to };
  };
  const sendArgs = (workspace: string, to: string, key: string): string[] => [
    "--workspace",
    workspace,
    "msg",
    "send",
    "--from",
    "delivery-kit",
    "--to",
    to,
    "--key",
    key,
    "--body-file",
    join(workspace, "body.json"),
    "--format",
    "json",
  ];

  it("sends to the address as written, without session environment", async () => {
    const workspace = fakeWorkspace();
    const send = cliSend({ cli: join(workspace, COORDINATION_KIT_CLI), env: SESSION, workspace });
    const signal = new AbortController().signal;
    expect(await send(message(workspace, "k1"), signal)).toBe("stored");
    expect(await send(message(workspace, "dup:k1"), signal)).toBe("duplicate");
    const [call] = calls(workspace);
    expect(call?.args).toEqual(sendArgs(workspace, "games-workspace/game-coordinator", "k1"));
    expect(call?.body).toBe('{"type":"push"}\n');
    // macOS adds a variable of its own.
    expect(Object.keys(call?.env ?? SESSION).filter((name) => name in SESSION)).toEqual([]);
  });

  it("sends an information-only message with --fyi", async () => {
    const workspace = fakeWorkspace();
    const send = cliSend({ cli: join(workspace, COORDINATION_KIT_CLI), env: {}, workspace });
    const quiet = { ...message(workspace, "k1", "demo"), fyi: true };
    expect(await send(quiet, new AbortController().signal)).toBe("stored");
    expect(calls(workspace)[0]?.args).toEqual([...sendArgs(workspace, "demo", "k1"), "--fyi"]);
  });

  it("stops waiting for a send at shutdown and leaves the child to finish", async () => {
    const workspace = fakeWorkspace();
    const send = cliSend({ cli: join(workspace, COORDINATION_KIT_CLI), env: {}, workspace });
    const stop = new AbortController();
    const outcome = send(message(workspace, "slow:k"), stop.signal);
    await until(() => calls(workspace).length === 1);
    stop.abort();
    expect(await outcome).toBe("interrupted");
    writeFileSync(join(workspace, "release"), "");
    await until(() => existsSync(join(workspace, "finished")));
  });

  it("kills a send that takes a minute, and reports it as failed", async () => {
    const workspace = fakeWorkspace();
    const send = cliSend({ cli: join(workspace, COORDINATION_KIT_CLI), env: {}, workspace });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const outcome = send(message(workspace, "slow:k"), new AbortController().signal);
      vi.advanceTimersByTime(60_000);
      expect(await outcome).toEqual({ failed: "exit SIGKILL" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [{ interface: 7 }, /has interface 7, not 6/u],
    [{ versionExit: 1 }, /version check exited 1/u],
  ])("retries a refusal by a Coordination Kit it does not support (%j)", async (kit, cause) => {
    const workspace = fakeWorkspace({ exit: 2, ...kit });
    const send = cliSend({ cli: join(workspace, COORDINATION_KIT_CLI), env: {}, workspace });
    expect(await send(message(workspace, "k1"), new AbortController().signal)).toEqual({
      failed: expect.stringMatching(cause),
    });
  });

  it("reports a refusal with its error code", async () => {
    const stderr = '{"error":"recipient-unknown"}\n';
    const workspace = fakeWorkspace({ exit: 3, stderr });
    const send = cliSend({ cli: join(workspace, COORDINATION_KIT_CLI), env: {}, workspace });
    expect(await send(message(workspace, "k1"), new AbortController().signal)).toEqual({
      refused: { error: "recipient-unknown", exit: 3, stderr: null },
    });
  });
});

describe("sendOutcome", () => {
  const ended = (
    status: number | null,
    stderr = "",
    stdout = "",
    signal: NodeJS.Signals | null = null,
  ): SendOutcome => sendOutcome({ signal, status, stderr, stdout });

  it("treats exit 0 as stored, or a duplicate when stdout says so", () => {
    expect(ended(0, "", '{"schema":1,"duplicate":false}\n')).toBe("stored");
    expect(ended(0, "", '{"schema":1,"duplicate":true}\n')).toBe("duplicate");
    expect(ended(0, "", "not json")).toBe("stored");
    expect(ended(0, "", "null")).toBe("stored");
  });

  it("treats exit 1, any other exit and a signal as transient", () => {
    expect(ended(1, "store busy\nmore\n")).toEqual({ failed: "exit 1: store busy" });
    expect(ended(4)).toEqual({ failed: "exit 4" });
    expect(ended(null, "", "", "SIGKILL")).toEqual({ failed: "exit SIGKILL" });
  });

  it("treats a usage error as permanent with a bounded printable stderr excerpt", () => {
    expect(ended(2, "error: unknown option '--x'\nusage: msg send\n")).toEqual({
      refused: { error: null, exit: 2, stderr: "error: unknown option '--x'" },
    });
    const long = ended(2, `bad\u0007${"x".repeat(500)}`);
    expect(long).toEqual({ refused: { error: null, exit: 2, stderr: `bad?${"x".repeat(196)}` } });
    expect(ended(2)).toEqual({ refused: { error: null, exit: 2, stderr: null } });
    expect(ended(2, '{"error":"id-conflict"}\n')).toMatchObject({ refused: { error: null } });
  });

  it("treats a refusal as permanent with its JSON error code", () => {
    for (const error of ["recipient-unknown", "id-conflict", "body-too-large", "body-secret"]) {
      expect(ended(3, `${JSON.stringify({ error })}\n`)).toEqual({
        refused: { error, exit: 3, stderr: null },
      });
    }
    expect(ended(3, 'warning: x\n{"error":"id-conflict"}\n')).toEqual({
      refused: { error: "id-conflict", exit: 3, stderr: null },
    });
  });

  it("keeps a refusal permanent when its stderr has no error code", () => {
    expect(ended(3, "refused\n")).toEqual({
      refused: { error: null, exit: 3, stderr: "refused" },
    });
    expect(ended(3, '{"error":"Not A Code"}\n')).toEqual({
      refused: { error: null, exit: 3, stderr: '{"error":"Not A Code"}' },
    });
    expect(ended(3, '{"error":7}')).toMatchObject({ refused: { error: null, exit: 3 } });
  });
});

interface Harness {
  readonly messages: (options?: { signal?: AbortSignal }) => DeliveryMessages;
  readonly lines: string[];
  readonly sent: PendingMessage[];
  readonly paths: ReturnType<typeof busPaths>;
  readonly outcomes: (SendOutcome | Promise<SendOutcome>)[];
  readonly clock: ReturnType<typeof manualClock>;
}

function harness(notify: readonly string[] = ["games-workspace"]): Harness {
  const test = makeProject();
  const lines: string[] = [];
  const sent: PendingMessage[] = [];
  const outcomes: (SendOutcome | Promise<SendOutcome>)[] = [];
  const paths = busPaths(test.project.busDir);
  const clock = manualClock(1_800_000_000);
  const send: Send = async (message) => {
    sent.push(message);
    return (await outcomes.shift()) ?? "stored";
  };
  return {
    clock,
    lines,
    messages: (options = {}) =>
      new DeliveryMessages({
        projectId: PROJECT,
        clock,
        env: {},
        log: recordingLog(lines),
        nextDelivery: "the next delivery",
        notify,
        paths,
        repo: test.repo,
        kit: TEST_KIT,
        send: () => send,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
    outcomes,
    paths,
    sent,
  };
}

describe("DeliveryMessages", () => {
  it("records a failure once per recipient and sends each from the outbox", async () => {
    const h = harness(["games-workspace", PROJECT, "games-workspace/game-coordinator"]);
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.open();
    expect(messages.emit("ci_failure", SHA, "pushed")).toBe(true);
    expect(messages.emit("ci_failure", SHA, "pushed again")).toBe(false);
    await until(() => h.sent.length === 3 && pendingMessages(h.paths).length === 0);
    stop.abort();
    await messages.delivering;
    const id = eventId(PROJECT, "ci_failure", SHA);
    expect(h.sent.map(({ key, to }) => [key, to])).toEqual([
      [messageKey(id, PROJECT), PROJECT],
      [messageKey(id, "games-workspace"), "games-workspace"],
      [messageKey(id, "games-workspace/game-coordinator"), "games-workspace/game-coordinator"],
    ]);
    expect(h.lines).toEqual([
      `error CI failed for ${SHA.slice(0, 12)} (ci_failure)`,
      ...h.sent.map(({ key, to }) => `debug message ${key} to ${to} sent`),
    ]);
  });

  it("sends a final result to the project alone and only logs progress", () => {
    const h = harness(["games-workspace"]);
    const messages = h.messages();
    for (const type of ["push", "gate_passed", "ci_success"] as const) {
      expect(messages.emit(type, SHA, "progress")).toBe(true);
    }
    expect(pendingMessages(h.paths)).toEqual([]);
    expect(h.lines).toEqual([
      `info pushed ${SHA.slice(0, 12)} (push)`,
      `info gate passed for ${SHA.slice(0, 12)} (gate_passed)`,
      `info CI passed for ${SHA.slice(0, 12)} (ci_success)`,
    ]);
    messages.emit("deploy_skipped", SHA, "skipped");
    expect(pendingMessages(h.paths).map(({ fyi, to }) => [fyi, to])).toEqual([[true, PROJECT]]);
    messages.emit("ci_failure", SHA, "failed");
    expect(
      pendingMessages(h.paths)
        .filter(({ fyi }) => !fyi)
        .map(({ to }) => to)
        .sort(),
    ).toEqual([PROJECT, "games-workspace"].sort());
  });

  it("sends a failure given the project audience to the project alone, without a wake", () => {
    const h = harness(["games-workspace"]);
    h.messages().emit("fetch_blocked", "1", "unreadable", { audience: "project" });
    expect(pendingMessages(h.paths).map(({ fyi, to }) => [fyi, to])).toEqual([[true, PROJECT]]);
  });

  it("retries a failed send with bounded backoff and treats a duplicate as stored", async () => {
    const h = harness([]);
    h.outcomes.push({ failed: "exit 1: busy" }, { failed: "exit 1: busy" }, "duplicate");
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.emit("deploy_success", SHA, "green");
    await until(() => h.sent.length === 3 && pendingMessages(h.paths).length === 0);
    stop.abort();
    await messages.delivering;
    const key = messageKey(eventId(PROJECT, "deploy_success", SHA), PROJECT);
    expect(h.sent.map((message) => message.key)).toEqual([key, key, key]);
    expect(h.lines.slice(1)).toEqual([
      `warning message ${key} to ${PROJECT} not sent: exit 1: busy; next try in 5 s`,
      `debug message ${key} to ${PROJECT} not sent: exit 1: busy; next try in 10 s`,
      `info sending message ${key} to ${PROJECT} works again after 2 failures`,
      `debug message ${key} to ${PROJECT} already stored`,
    ]);
    expect(h.clock.time).toBeGreaterThanOrEqual(1_800_000_000 + RETRY_MIN_SECONDS * 3);
  });

  it("parks a refused message once and keeps delivering the others", async () => {
    const h = harness(["games-workspace/missing", "games-workspace"]);
    const id = eventId(PROJECT, "ci_failure", SHA);
    const keys = [PROJECT, "games-workspace/missing", "games-workspace"].map((to) =>
      messageKey(id, to),
    );
    const [delivered, refused, usage] = keys as [string, string, string];
    keys.forEach((key, index) => {
      enqueueMessage(h.paths, key, '{"type":"ci_failure"}\n');
      utimesSync(outboxFile(h.paths, key), index + 1, index + 1);
    });
    h.outcomes.push(
      "stored",
      { refused: { error: "recipient-unknown", exit: 3, stderr: null } },
      { refused: { error: null, exit: 2, stderr: "usage: msg send" } },
    );
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.open();
    await until(() => h.sent.length === 3 && pendingMessages(h.paths).length === 0);
    // A new event wakes the loop to rescan the outbox; parked messages are not sent again.
    messages.emit("deploy_success", SHA, "green");
    await until(() => h.sent.length === 4 && pendingMessages(h.paths).length === 0);
    stop.abort();
    await messages.delivering;
    expect(h.sent.filter((message) => message.key === refused)).toHaveLength(1);
    expect(h.sent.filter((message) => message.key === usage)).toHaveLength(1);
    expect([pendingCount(h.paths), parkedCount(h.paths)]).toEqual([0, 2]);
    expect(readFileSync(`${h.paths.outboxParkedDir}/${refused}.txt`, "utf8")).toBe(
      '{"type":"ci_failure"}\n',
    );
    expect(JSON.parse(readFileSync(parkedCauseFile(h.paths, refused), "utf8"))).toEqual({
      error: "recipient-unknown",
      exit: 3,
      key: refused,
      parkedAt: "2027-01-15T08:00:00Z",
      schema: 1,
      stderr: null,
      to: "games-workspace/missing",
    });
    expect(h.lines).toEqual(
      expect.arrayContaining([
        `debug message ${delivered} to ${PROJECT} sent`,
        `error message ${refused} to games-workspace/missing parked: recipient-unknown`,
        `error message ${usage} to games-workspace parked: exit 2`,
      ]),
    );
    expect(h.lines.some((line) => line.includes("next try"))).toBe(false);
    // A parked key is never queued again; a delivered one can be.
    messages.emit("ci_failure", SHA, "pushed");
    expect(pendingMessages(h.paths).map((message) => message.key)).toEqual([delivered]);
  });

  it("caps the backoff", async () => {
    const h = harness([]);
    for (let index = 0; index < 8; index += 1) {
      h.outcomes.push({ failed: "exit 1" });
    }
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.emit("ci_failure", SHA, "pushed");
    await until(() => h.sent.length === 9);
    stop.abort();
    await messages.delivering;
    const waits = h.lines.flatMap((line) => / next try in (.*)$/u.exec(line)?.[1] ?? []);
    expect(waits).toEqual(["5 s", "10 s", "20 s", "40 s", "80 s", "3 min", "5 min", "5 min"]);
  });

  it("sends an event that is recorded during another send, and each once", async () => {
    const h = harness([]);
    let finish: (outcome: SendOutcome) => void = () => undefined;
    h.outcomes.push(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.emit("ci_failure", SHA, "pushed");
    await until(() => h.sent.length === 1);
    messages.emit("deploy_success", SHA, "green");
    finish("stored");
    await until(() => pendingMessages(h.paths).length === 0);
    stop.abort();
    await messages.delivering;
    expect(h.sent.map(({ key }) => key)).toEqual(
      (["ci_failure", "deploy_success"] as const).map((type) =>
        messageKey(eventId(PROJECT, type, SHA), PROJECT),
      ),
    );
  });

  it("goes on sending after the outbox could not be read", async () => {
    const h = harness([]);
    writeFileSync(h.paths.outboxDir, "");
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.open();
    await until(() => h.lines.some((line) => line.startsWith("warning outbox unreadable: ")));
    rmSync(h.paths.outboxDir);
    messages.emit("ci_failure", SHA, "pushed");
    await until(() => h.sent.length === 1 && pendingMessages(h.paths).length === 0);
    stop.abort();
    await messages.delivering;
  });

  it("goes on sending after a sent message could not be removed", async () => {
    const h = harness([]);
    const stuck = messageKey(eventId(PROJECT, "ci_failure", SHA), PROJECT);
    // A directory with the name of a message cannot be unlinked.
    mkdirSync(outboxFile(h.paths, stuck), { recursive: true });
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.open();
    await until(() => h.lines.some((line) => line.includes("not removed from the outbox")));
    messages.emit("deploy_success", SHA, "green");
    await until(() => pendingMessages(h.paths).length === 1 && h.sent.length === 3);
    stop.abort();
    await messages.delivering;
    expect(pendingMessages(h.paths).map(({ key }) => key)).toEqual([stuck]);
  });

  it("tries a refused message again when it could not be parked", async () => {
    const h = harness([]);
    const key = messageKey(eventId(PROJECT, "ci_failure", SHA), PROJECT);
    enqueueMessage(h.paths, key, "CI failed\n");
    writeFileSync(h.paths.outboxParkedDir, "");
    h.outcomes.push({ refused: { error: "recipient-unknown", exit: 3, stderr: null } });
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.open();
    await until(() => pendingMessages(h.paths).length === 0);
    stop.abort();
    await messages.delivering;
    expect(h.sent.map((message) => message.key)).toEqual([key, key]);
    expect(h.lines[0]).toMatch(
      /^warning message \S+ to \S+ refused with recipient-unknown but not parked: .*; next try in 5 s$/u,
    );
  });

  it("records an event again after its enqueue failed", () => {
    const h = harness(["games-workspace"]);
    const messages = h.messages();
    mkdirSync(dirname(h.paths.outboxDir), { recursive: true });
    // A file where the outbox directory belongs fails every enqueue.
    writeFileSync(h.paths.outboxDir, "");
    expect(messages.emit("ci_failure", SHA, "pushed")).toBe(false);
    expect(messages.emit("ci_failure", SHA, "pushed")).toBe(false);
    rmSync(h.paths.outboxDir);
    expect(messages.emit("ci_failure", SHA, "pushed")).toBe(true);
    expect(h.lines).toEqual([
      `error CI failed for ${SHA.slice(0, 12)} (ci_failure)`,
      expect.stringMatching(/^error message about ci_failure not queued: /u),
      expect.stringMatching(/^debug message about ci_failure not queued: /u),
      "info queuing the message about ci_failure works again after 2 failures",
    ]);
    const id = eventId(PROJECT, "ci_failure", SHA);
    expect(
      pendingMessages(h.paths)
        .map((message) => message.key)
        .sort(),
    ).toEqual([messageKey(id, PROJECT), messageKey(id, "games-workspace")].sort());
    expect(messages.emit("ci_failure", SHA, "pushed")).toBe(false);
  });

  it("resumes a message written before a crash and sends it once", async () => {
    const h = harness([]);
    // A runner without a send loop stops between writing the outbox and sending.
    h.messages().emit("ci_failure", SHA, "pushed");
    const key = messageKey(eventId(PROJECT, "ci_failure", SHA), PROJECT);
    expect(pendingMessages(h.paths).map((message) => message.key)).toEqual([key]);
    const body = readFileSync(pendingMessages(h.paths)[0]?.file ?? "", "utf8");
    const stop = new AbortController();
    const restarted = h.messages({ signal: stop.signal });
    restarted.open();
    await until(() => pendingMessages(h.paths).length === 0);
    stop.abort();
    await restarted.delivering;
    expect(h.sent.map((message) => message.key)).toEqual([key]);
    expect(body).toBe(`${PROJECT}: CI failed for ${SHA.slice(0, 12)}.\npushed\n`);
  });

  it("stops at shutdown during a send and keeps the message pending", async () => {
    const h = harness([]);
    const stop = new AbortController();
    h.outcomes.push(
      new Promise((resolve) => {
        stop.signal.addEventListener("abort", () => resolve("interrupted"));
      }),
    );
    const messages = h.messages({ signal: stop.signal });
    messages.emit("ci_failure", SHA, "pushed");
    await until(() => h.sent.length === 1);
    stop.abort();
    await messages.delivering;
    expect(pendingMessages(h.paths)).toHaveLength(1);
    expect(h.lines.some((line) => line.includes(" message "))).toBe(false);
  });
});
