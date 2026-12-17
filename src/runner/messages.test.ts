import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { eventId, messageKey } from "../state/events.ts";
import { enqueueMessage, type PendingMessage, pendingMessages } from "../state/outbox.ts";
import { busPaths } from "../state/paths.ts";
import { GAME, makeGame, manualClock } from "../testing/game.ts";
import {
  childEnv,
  cliSend,
  COORDINATION_KIT_CLI,
  DeliveryMessages,
  detectCoordinationKit,
  type Messaging,
  RETRY_MAX_SECONDS,
  RETRY_MIN_SECONDS,
  type Send,
  type SendOutcome,
  supportedVersion,
} from "./messages.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const SESSION = { CLAUDE_CODE_SESSION_ID: "session", CODEX_THREAD_ID: "thread" };

/** The fake CLI module; it finds its control and call log at the workspace root. */
const FAKE_CLI = [
  'import { appendFileSync, readFileSync } from "node:fs";',
  'const root = new URL("../../../../", import.meta.url);',
  'const control = JSON.parse(readFileSync(new URL("fake.json", root), "utf8"));',
  "const args = process.argv.slice(2);",
  'const at = args.indexOf("--body-file");',
  'const body = at === -1 ? null : readFileSync(args[at + 1], "utf8");',
  "const call = JSON.stringify({ args, body, env: process.env });",
  'appendFileSync(new URL("calls.jsonl", root), call + "\\n");',
  "if (control.exit !== 0) {",
  '  process.stderr.write("refused\\n");',
  "  process.exit(control.exit);",
  "}",
  'if (args.includes("slow:k")) await new Promise((resolve) => setTimeout(resolve, 5000));',
  'const duplicate = args.some((arg) => arg.startsWith("dup:"));',
  'const version = args.includes("--version");',
  "const report = version ? { distSha256: '0', version: control.version } : { duplicate };",
  "console.log(JSON.stringify({ schema: 1, ...report }));",
  "",
].join("\n");

/**
 * A workspace root with a fake Coordination Kit CLI module that reports `version` and records
 * each call's argv, environment and body file to calls.jsonl.
 */
function fakeRoot(version: string, options: { config?: boolean; exit?: number } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "delivery-kit-ck-"));
  if (options.config !== false) {
    writeFileSync(join(root, "coordination-kit.json"), "{}\n");
  }
  const cli = join(root, COORDINATION_KIT_CLI);
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(join(root, "fake.json"), JSON.stringify({ exit: options.exit ?? 0, version }));
  writeFileSync(cli, FAKE_CLI);
  return root;
}

function calls(root: string): { args: string[]; body: string | null; env: NodeJS.ProcessEnv }[] {
  const path = join(root, "calls.jsonl");
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as never)
    : [];
}

describe("Coordination Kit detection", () => {
  it("strips session identity from the child environment only", () => {
    expect(childEnv({ ...SESSION, HOME: "/h", PATH: "/bin" })).toEqual({
      HOME: "/h",
      PATH: "/bin",
    });
  });

  it("accepts only 20.x releases", () => {
    for (const version of ["20.0.0", "20.3.11"]) {
      expect(supportedVersion(version)).toBe(true);
    }
    for (const version of ["19.0.0", "21.0.0", "20.0.0-rc.1", "20.0", "v20.0.0", "120.0.0"]) {
      expect(supportedVersion(version)).toBe(false);
    }
  });

  it("is off without coordination-kit.json or the installed CLI", () => {
    const root = fakeRoot("20.0.0", { config: false });
    expect(detectCoordinationKit({}, root)).toEqual({ off: "coordination-kit.json absent" });
    const empty = mkdtempSync(join(tmpdir(), "delivery-kit-ck-"));
    writeFileSync(join(empty, "coordination-kit.json"), "{}\n");
    expect(detectCoordinationKit({}, empty)).toEqual({ off: `${COORDINATION_KIT_CLI} absent` });
    expect(calls(root)).toEqual([]);
  });

  it("checks the version once with --root and no session environment", () => {
    const root = fakeRoot("20.1.0");
    expect(detectCoordinationKit({ ...process.env, ...SESSION }, root)).toEqual({
      cli: join(root, COORDINATION_KIT_CLI),
      version: "20.1.0",
    });
    const [call] = calls(root);
    expect(call?.args).toEqual(["--root", root, "--version", "--json"]);
    expect(call?.env).not.toHaveProperty("CLAUDE_CODE_SESSION_ID");
    expect(call?.env).not.toHaveProperty("CODEX_THREAD_ID");
  });

  it("is off for an unsupported or failed version check", () => {
    expect(detectCoordinationKit({}, fakeRoot("19.0.0"))).toEqual({
      off: "version 19.0.0 is outside >=20.0.0 <21.0.0",
    });
    expect(detectCoordinationKit({}, fakeRoot("20.0.0", { exit: 3 }))).toEqual({
      off: "version check exited 3: refused",
    });
  });
});

describe("cliSend", () => {
  const message = (root: string, key: string): PendingMessage => {
    const file = join(root, "body.json");
    writeFileSync(file, '{"type":"push"}\n');
    return { file, key, to: "games-workspace/game-coordinator" };
  };

  it("sends from delivery-kit with the key and body file, without session environment", async () => {
    const root = fakeRoot("20.0.0");
    const send = cliSend({ cli: join(root, COORDINATION_KIT_CLI), env: SESSION, root });
    const signal = new AbortController().signal;
    expect(await send(message(root, "k1"), signal)).toBe("stored");
    expect(await send(message(root, "dup:k1"), signal)).toBe("duplicate");
    const [call] = calls(root);
    expect(call?.args).toEqual([
      "--root",
      root,
      "msg",
      "send",
      "--from",
      "delivery-kit",
      "--to",
      "games-workspace/game-coordinator",
      "--key",
      "k1",
      "--body-file",
      join(root, "body.json"),
    ]);
    expect(call?.body).toBe('{"type":"push"}\n');
    expect(call?.env).toEqual({});
  });

  it("stops waiting for a send at shutdown and leaves the child to finish", async () => {
    const root = fakeRoot("20.0.0");
    const send = cliSend({ cli: join(root, COORDINATION_KIT_CLI), env: {}, root });
    const stop = new AbortController();
    const started = Date.now();
    const outcome = send(message(root, "slow:k"), stop.signal);
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    stop.abort();
    expect(await outcome).toBe("interrupted");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("reports a failed send with its exit status and first stderr line", async () => {
    const root = fakeRoot("20.0.0", { exit: 1 });
    const send = cliSend({ cli: join(root, COORDINATION_KIT_CLI), env: {}, root });
    expect(await send(message(root, "k1"), new AbortController().signal)).toEqual({
      failed: "exit 1: refused",
    });
  });
});

interface Harness {
  readonly messages: (options?: { signal?: AbortSignal; on?: boolean }) => DeliveryMessages;
  readonly lines: string[];
  readonly sent: PendingMessage[];
  readonly paths: ReturnType<typeof busPaths>;
  readonly outcomes: (SendOutcome | Promise<SendOutcome>)[];
  readonly clock: ReturnType<typeof manualClock>;
}

function harness(notify: readonly string[] = ["games-workspace"]): Harness {
  const test = makeGame();
  const lines: string[] = [];
  const sent: PendingMessage[] = [];
  const outcomes: (SendOutcome | Promise<SendOutcome>)[] = [];
  const paths = busPaths(test.game.busDir);
  const clock = manualClock(1_800_000_000);
  const send: Send = async (message) => {
    sent.push(message);
    return (await outcomes.shift()) ?? "stored";
  };
  const on: Messaging = { cli: "/fake/cli.js", version: "20.0.0" };
  return {
    clock,
    lines,
    messages: (options = {}) =>
      new DeliveryMessages({
        appId: GAME,
        clock,
        detect: () => (options.on === false ? { off: "coordination-kit.json absent" } : on),
        env: {},
        log: (line) => lines.push(line),
        notify,
        paths,
        repo: test.repo,
        root: test.layout.root,
        send: () => send,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
    outcomes,
    paths,
    sent,
  };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let tries = 0; !predicate(); tries += 1) {
    if (tries > 2000) {
      throw new Error("condition not reached");
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

describe("DeliveryMessages", () => {
  it("records one message per recipient and sends each from the outbox", async () => {
    const h = harness(["games-workspace", GAME, "games-workspace/game-coordinator"]);
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.open();
    expect(messages.emit("push", SHA, "pushed")).toBe(true);
    expect(messages.emit("push", SHA, "pushed again")).toBe(false);
    await until(() => h.sent.length === 3 && pendingMessages(h.paths).length === 0);
    stop.abort();
    await messages.delivering;
    const id = eventId(GAME, "push", SHA);
    expect(h.sent.map(({ key, to }) => [key, to])).toEqual([
      [messageKey(id, GAME), GAME],
      [messageKey(id, "games-workspace"), "games-workspace"],
      [messageKey(id, "games-workspace/game-coordinator"), "games-workspace/game-coordinator"],
    ]);
    const recipients = `${GAME}, games-workspace, games-workspace/game-coordinator`;
    expect(h.lines[0]).toBe(`bus: Coordination Kit 20.0.0 messaging on; recipients ${recipients}`);
    expect(h.lines.filter((line) => line.startsWith("bus: event {"))).toHaveLength(1);
    expect(h.lines).toContain(`bus: message ${messageKey(id, GAME)} to ${GAME} sent`);
  });

  it("retries a failed send with bounded backoff and treats a duplicate as stored", async () => {
    const h = harness([]);
    h.outcomes.push({ failed: "exit 1: busy" }, { failed: "exit 1: busy" }, "duplicate");
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.emit("ci_success", SHA, "green");
    await until(() => h.sent.length === 3 && pendingMessages(h.paths).length === 0);
    stop.abort();
    await messages.delivering;
    const key = messageKey(eventId(GAME, "ci_success", SHA), GAME);
    expect(h.sent.map((message) => message.key)).toEqual([key, key, key]);
    expect(h.lines).toEqual(
      expect.arrayContaining([
        `bus: message ${key} to ${GAME} not sent (exit 1: busy); retrying in ${String(RETRY_MIN_SECONDS)} s`,
        `bus: message ${key} to ${GAME} not sent (exit 1: busy); retrying in ${String(RETRY_MIN_SECONDS * 2)} s`,
        `bus: message ${key} to ${GAME} already stored`,
      ]),
    );
    expect(h.clock.time).toBeGreaterThanOrEqual(1_800_000_000 + RETRY_MIN_SECONDS * 3);
  });

  it("caps the backoff", async () => {
    const h = harness([]);
    for (let index = 0; index < 8; index += 1) {
      h.outcomes.push({ failed: "exit 1" });
    }
    const stop = new AbortController();
    const messages = h.messages({ signal: stop.signal });
    messages.emit("push", SHA, "pushed");
    await until(() => h.sent.length === 9);
    stop.abort();
    await messages.delivering;
    expect(
      h.lines.filter((line) => line.endsWith(`retrying in ${String(RETRY_MAX_SECONDS)} s`)),
    ).not.toHaveLength(0);
    expect(h.lines.some((line) => / retrying in (?:[4-9]\d\d|\d{4,}) s$/u.test(line))).toBe(false);
  });

  it("resumes a message written before a crash and sends it once", async () => {
    const h = harness([]);
    // A runner without a send loop stops between writing the outbox and sending.
    h.messages().emit("push", SHA, "pushed");
    const key = messageKey(eventId(GAME, "push", SHA), GAME);
    expect(pendingMessages(h.paths).map((message) => message.key)).toEqual([key]);
    const body = readFileSync(pendingMessages(h.paths)[0]?.file ?? "", "utf8");
    const stop = new AbortController();
    const restarted = h.messages({ signal: stop.signal });
    restarted.open();
    await until(() => pendingMessages(h.paths).length === 0);
    stop.abort();
    await restarted.delivering;
    expect(h.sent.map((message) => message.key)).toEqual([key]);
    expect(JSON.parse(body)).toMatchObject({ appId: GAME, sha: SHA, type: "push" });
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
    messages.emit("push", SHA, "pushed");
    await until(() => h.sent.length === 1);
    stop.abort();
    await messages.delivering;
    expect(pendingMessages(h.paths)).toHaveLength(1);
    expect(h.lines.some((line) => line.startsWith("bus: message "))).toBe(false);
  });

  it("logs each event and sends nothing while messaging is off", () => {
    const h = harness();
    const id = eventId(GAME, "push", SHA);
    enqueueMessage(h.paths, messageKey(id, GAME), "{}\n");
    const messages = h.messages({ on: false, signal: new AbortController().signal });
    messages.emit("push", SHA, "pushed");
    expect(h.lines[0]).toBe(
      "bus: Coordination Kit messaging off (coordination-kit.json absent); events are logged only",
    );
    expect(h.lines[1]).toBe("bus: 1 pending messages stay in the outbox until messaging is on");
    expect(h.lines[2]).toMatch(/^bus: event not sent: \{"schema":1,/u);
    expect(pendingMessages(h.paths)).toHaveLength(1);
    expect(h.sent).toEqual([]);
    expect(messages.delivering).toBeUndefined();
  });
});
