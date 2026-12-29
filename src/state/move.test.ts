import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { endMove, moveState, stateToMove } from "./move.ts";

const BUS = ".delivery-kit/projects/p/bus";
const SENT = new Date("2026-01-02T03:04:05Z");

const otherFilesystem = () => {
  throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
};

/** Two folders, the first with a state that has a log, a link, a private file and a gate worktree. */
function folders() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dk-move-")));
  const [from, to] = [join(base, "from"), join(base, "to")];
  mkdirSync(join(from, BUS, `gate-${"a".repeat(40)}`), { recursive: true });
  mkdirSync(join(from, BUS, "gate-logs"));
  mkdirSync(to);
  const record = join(from, BUS, "push-intent.json");
  writeFileSync(record, "{}\n");
  chmodSync(record, 0o600);
  utimesSync(record, SENT, SENT);
  symlinkSync("push-intent.json", join(from, BUS, "link"));
  return { from, to };
}

function expectMoved(from: string, to: string): void {
  expect(readdirSync(from)).toEqual([]);
  expect(readdirSync(to)).toEqual([".delivery-kit"]);
  expect(readdirSync(join(to, ".delivery-kit")).sort()).toEqual(["projects", "runner.lock"]);
  expect(readdirSync(join(to, BUS)).sort()).toEqual(["gate-logs", "link", "push-intent.json"]);
  expect(readFileSync(join(to, BUS, "link"), "utf8")).toBe("{}\n");
  const { mode, mtime } = statSync(join(to, BUS, "push-intent.json"));
  expect({ mode: mode & 0o777, mtime }).toEqual({ mode: 0o600, mtime: SENT });
}

/** What the command does after its checks. */
function move(from: string, to: string, rename?: () => void): boolean {
  const found = stateToMove(from, to);
  if (found) {
    moveState(from, to, rename);
  }
  endMove(from, to);
  return found;
}

it.each([
  ["renames", undefined],
  ["copies across filesystems", otherFilesystem],
])("%s the state without the gate worktrees", (_, rename) => {
  const { from, to } = folders();
  expect(move(from, to, rename)).toBe(true);
  expectMoved(from, to);
  expect(move(from, to, rename)).toBe(false);
  expectMoved(from, to);
});

it("starts an interrupted copy again", () => {
  const { from, to } = folders();
  mkdirSync(join(to, ".arriving-delivery-kit", "half"), { recursive: true });
  expect(move(from, to, otherFilesystem)).toBe(true);
  expectMoved(from, to);
});

it("deletes what is left of the old state after a complete copy, and keeps the new one", () => {
  const { from, to } = folders();
  moveState(from, to, otherFilesystem);
  // As if the deletion had been interrupted.
  mkdirSync(join(from, BUS), { recursive: true });
  writeFileSync(join(from, BUS, "last-push"), "old\n");
  expect(stateToMove(from, to)).toBe(true);
  expect(move(from, to)).toBe(true);
  expectMoved(from, to);
});

it("forgets the origin when only that was left to do", () => {
  const { from, to } = folders();
  moveState(from, to, otherFilesystem);
  expect(existsSync(join(to, ".delivery-kit", "moved-from"))).toBe(true);
  expect(move(from, to)).toBe(false);
  expectMoved(from, to);
});

it("keeps the old state when the move fails", () => {
  const { from, to } = folders();
  const fail = () => {
    throw new Error("disk error");
  };
  expect(() => move(from, to, fail)).toThrow("disk error");
  expect(existsSync(join(from, BUS, "push-intent.json"))).toBe(true);
  expect(readdirSync(to)).toEqual([]);
});
