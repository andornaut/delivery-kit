import { readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { makeGame } from "../testing/game.ts";
import { eventId, messageKey } from "./events.ts";
import {
  enqueueMessage,
  outboxFile,
  pendingCount,
  pendingMessages,
  removeMessage,
} from "./outbox.ts";
import { busPaths } from "./paths.ts";

const ID = eventId("app", "push", "a".repeat(40));

describe("the message outbox", () => {
  it("writes each key once, keeping the first body, without temporary files", () => {
    const paths = busPaths(makeGame().game.busDir);
    expect(pendingCount(paths)).toBe(0);
    const key = messageKey(ID, "games-workspace/game-coordinator");
    expect(enqueueMessage(paths, key, "first\n")).toBe(true);
    expect(enqueueMessage(paths, key, "second\n")).toBe(false);
    expect(readFileSync(outboxFile(paths, key), "utf8")).toBe("first\n");
    expect(readdirSync(paths.outboxDir)).toEqual([`${key}.json`]);
    expect(pendingMessages(paths)).toEqual([
      { file: outboxFile(paths, key), key, to: "games-workspace/game-coordinator" },
    ]);
    expect(() => enqueueMessage(paths, "not-a-key", "x")).toThrow(/not a message key/u);
  });

  it("lists pending messages oldest first and ignores other names", () => {
    const paths = busPaths(makeGame().game.busDir);
    const newer = messageKey(ID, "app");
    const older = messageKey(ID, "games-workspace");
    enqueueMessage(paths, newer, "{}\n");
    enqueueMessage(paths, older, "{}\n");
    utimesSync(outboxFile(paths, older), 1, 1);
    writeFileSync(`${paths.outboxDir}/.${newer}.json.1.tmp`, "");
    writeFileSync(`${paths.outboxDir}/notes.txt`, "");
    expect(pendingMessages(paths).map((message) => message.key)).toEqual([older, newer]);
    removeMessage(paths, older);
    removeMessage(paths, older);
    expect(pendingCount(paths)).toBe(1);
  });
});
