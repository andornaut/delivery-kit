import { readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { makeApp } from "../testing/app.ts";
import { eventId, messageKey } from "./events.ts";
import {
  enqueueMessage,
  outboxFile,
  parkedCauseFile,
  parkedCount,
  parkMessage,
  pendingCount,
  type PendingMessage,
  pendingMessages,
  removeMessage,
} from "./outbox.ts";
import { busPaths } from "./paths.ts";

const ID = eventId("app", "push", "a".repeat(40));

describe("the message outbox", () => {
  it("writes each key once, keeping the first body, without temporary files", () => {
    const paths = busPaths(makeApp().app.busDir);
    expect(pendingCount(paths)).toBe(0);
    const key = messageKey(ID, "games-workspace/game-coordinator");
    expect(enqueueMessage(paths, key, "first\n")).toBe(true);
    expect(enqueueMessage(paths, key, "second\n")).toBe(false);
    expect(readFileSync(outboxFile(paths, key), "utf8")).toBe("first\n");
    expect(readdirSync(paths.outboxDir)).toEqual([`${key}.txt`]);
    expect(pendingMessages(paths)).toEqual([
      { file: outboxFile(paths, key), fyi: false, key, to: "games-workspace/game-coordinator" },
    ]);
    expect(() => enqueueMessage(paths, "not-a-key", "x")).toThrow(/not a message key/u);
  });

  it("lists pending messages oldest first and ignores other names", () => {
    const paths = busPaths(makeApp().app.busDir);
    const newer = messageKey(ID, "app");
    const older = messageKey(ID, "games-workspace");
    enqueueMessage(paths, newer, "{}\n");
    enqueueMessage(paths, older, "{}\n");
    utimesSync(outboxFile(paths, older), 1, 1);
    writeFileSync(`${paths.outboxDir}/.${newer}.txt.1.tmp`, "");
    writeFileSync(`${paths.outboxDir}/notes.txt`, "");
    expect(pendingMessages(paths).map((message) => message.key)).toEqual([older, newer]);
    const [first] = pendingMessages(paths) as [PendingMessage];
    removeMessage(first);
    removeMessage(first);
    expect(pendingCount(paths)).toBe(1);
  });

  it("parks a refused message unchanged beside its cause and never queues its key again", () => {
    const paths = busPaths(makeApp().app.busDir);
    expect(parkedCount(paths)).toBe(0);
    const refused = messageKey(ID, "games-workspace/missing");
    const usage = messageKey(ID, "games-workspace");
    const kept = messageKey(ID, "app");
    enqueueMessage(paths, refused, '{"type":"push"}\n');
    enqueueMessage(paths, usage, "{}\n");
    enqueueMessage(paths, kept, "{}\n");
    const at = "2026-12-17T00:00:00Z";
    const pending = (key: string) =>
      pendingMessages(paths).find((message) => message.key === key) as PendingMessage;
    parkMessage(paths, pending(refused), {
      at,
      error: "recipient-unregistered",
      exit: 3,
      stderr: null,
    });
    parkMessage(paths, pending(usage), { at, error: null, exit: 2, stderr: "usage: bad --to" });
    expect(readFileSync(`${paths.outboxParkedDir}/${refused}.txt`, "utf8")).toBe(
      '{"type":"push"}\n',
    );
    expect(JSON.parse(readFileSync(parkedCauseFile(paths, refused), "utf8"))).toEqual({
      error: "recipient-unregistered",
      exit: 3,
      key: refused,
      parkedAt: at,
      schema: 1,
      stderr: null,
      to: "games-workspace/missing",
    });
    expect(JSON.parse(readFileSync(parkedCauseFile(paths, usage), "utf8"))).toMatchObject({
      error: null,
      exit: 2,
      stderr: "usage: bad --to",
    });
    expect(readdirSync(paths.outboxDir).sort()).toEqual([`${kept}.txt`, "parked"]);
    expect(pendingMessages(paths).map((message) => message.key)).toEqual([kept]);
    expect([pendingCount(paths), parkedCount(paths)]).toEqual([1, 2]);
    expect(enqueueMessage(paths, refused, "second\n")).toBe(false);
    expect(pendingCount(paths)).toBe(1);
  });

  it("marks an information-only message by its file name and queues its key once", () => {
    const paths = busPaths(makeApp().app.busDir);
    const key = messageKey(ID, "app");
    expect(enqueueMessage(paths, key, "quiet\n", true)).toBe(true);
    expect(enqueueMessage(paths, key, "loud\n")).toBe(false);
    const file = `${paths.outboxDir}/${key}.fyi`;
    expect(pendingMessages(paths)).toEqual([{ file, fyi: true, key, to: "app" }]);
    const [message] = pendingMessages(paths) as [PendingMessage];
    parkMessage(paths, message, { at: "x", error: null, exit: 2, stderr: null });
    expect([pendingCount(paths), parkedCount(paths)]).toEqual([0, 1]);
    expect(readFileSync(`${paths.outboxParkedDir}/${key}.fyi`, "utf8")).toBe("quiet\n");
    expect(enqueueMessage(paths, key, "loud\n")).toBe(false);
  });

  it("still sends a message that Delivery Kit 28.0.0 left pending", () => {
    const paths = busPaths(makeApp().app.busDir);
    const key = messageKey(ID, "app");
    enqueueMessage(paths, messageKey(ID, "other"), "x\n");
    const file = `${paths.outboxDir}/${key}.json`;
    writeFileSync(file, "{}\n");
    expect(pendingMessages(paths)).toContainEqual({ file, fyi: false, key, to: "app" });
    expect(enqueueMessage(paths, key, "again\n")).toBe(false);
  });
});
