import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { fileLog, journalAttached, journalLog } from "./log.ts";

function withFile(use: (fd: number, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "log-")), "out");
  const fd = openSync(path, "a");
  try {
    use(fd, path);
  } finally {
    closeSync(fd);
  }
}

it("prints a log line to stderr when the log cannot be written", () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    // Every write to /dev/full fails as on a full disk.
    fileLog("/dev/full")("bus: a line");
    expect(stderr.mock.calls).toEqual([[expect.stringMatching(/ENOSPC.*: bus: a line$/u)]]);
  } finally {
    stderr.mockRestore();
  }
});

it("writes no level to a file", () => {
  withFile((_fd, path) => {
    fileLog(path)("bus: a line", "error");
    expect(readFileSync(path, "utf8")).toBe("bus: a line\n");
  });
});

it("writes each line as one journal entry with its level and project", () => {
  withFile((fd, path) => {
    journalLog("demo", fd)("bus: failed: Error\n    at a.ts:1", "error");
    journalLog("demo", fd)("bus: retrying", "warning");
    journalLog(undefined, fd)("bus: started");
    expect(readFileSync(path, "utf8")).toBe(
      "<3>demo: bus: failed: Error\\n    at a.ts:1\n<4>demo: bus: retrying\n<6>bus: started\n",
    );
  });
});

it("uses the journal only when the output is the stream that systemd names", () => {
  withFile((fd) => {
    const { dev, ino } = fstatSync(fd);
    expect(journalAttached({ JOURNAL_STREAM: `${dev}:${ino}` }, fd)).toBe(true);
    // Inherited by a process whose output was redirected.
    expect(journalAttached({ JOURNAL_STREAM: `${dev}:${ino + 1}` }, fd)).toBe(false);
    expect(journalAttached({}, fd)).toBe(false);
  });
});
