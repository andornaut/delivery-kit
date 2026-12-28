import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { fileLog, journalAttached, journalLog, logText } from "./log.ts";

function withFile(use: (fd: number, path: string) => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "log-")), "out");
  const fd = openSync(path, "a");
  try {
    use(fd, path);
  } finally {
    closeSync(fd);
  }
}

const NOW = new Date(Date.UTC(2026, 11, 28, 7, 0, 0));

it("prints a log line to stderr when the log cannot be written", () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    fileLog("/missing/runner.log", "demo")("a line", "error");
    expect(stderr.mock.calls).toEqual([
      [
        expect.stringMatching(
          /^\/missing\/runner\.log not written \(ENOENT.*\): \S+ error demo: a line$/u,
        ),
      ],
    ]);
  } finally {
    stderr.mockRestore();
  }
});

it("writes each line to a file after its local time and level", () => {
  vi.stubEnv("TZ", "America/Toronto");
  try {
    withFile((_fd, path) => {
      const log = fileLog(path, "demo", () => NOW);
      log("failed:\nat a.ts:1", "error");
      log("not sent", "warning");
      log("pushed");
      log("nothing new", "debug");
      fileLog(path, undefined, () => NOW)("stopped");
      expect(readFileSync(path, "utf8").split("\n")).toEqual([
        "2026-12-28T02:00:00-05:00 error demo: failed:\\nat a.ts:1",
        "2026-12-28T02:00:00-05:00 warning demo: not sent",
        "2026-12-28T02:00:00-05:00 info demo: pushed",
        "2026-12-28T02:00:00-05:00 debug demo: nothing new",
        "2026-12-28T02:00:00-05:00 info stopped",
        "",
      ]);
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("writes each line as one journal entry with its priority and project", () => {
  withFile((fd, path) => {
    const log = journalLog("demo", fd);
    log("failed:\n    at a.ts:1", "error");
    log("not sent", "warning");
    log("pushed");
    log("nothing new", "debug");
    journalLog(undefined, fd)("stopped");
    expect(readFileSync(path, "utf8").split("\n")).toEqual([
      "<3>demo: failed:\\n    at a.ts:1",
      "<4>demo: not sent",
      "<6>demo: pushed",
      "<7>demo: nothing new",
      "<6>stopped",
      "",
    ]);
  });
});

it("shortens commits, and no path, ref or message ID", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const id = "a".repeat(64);
  expect(logText(`pushed ${sha}: ${sha}, ${sha}.`)).toBe(
    "pushed 0123456789ab: 0123456789ab, 0123456789ab.",
  );
  const whole = `/bus/gate-${sha} ci/${sha}.status ${sha}.status refs/tags/x/${sha} ${id}:demo`;
  expect(logText(whole)).toBe(whole);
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
