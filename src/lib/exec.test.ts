import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { assertNotInterrupted, Interrupted, spawnExec } from "./exec.ts";
import { errnoCode } from "./values.ts";

const TRANSPORT_LIFETIME_MS = 6_000;

// The transport keeps the same stdout pipe open even if only the Git wrapper dies.
const FAKE_GIT = `#!${process.execPath}
const { spawn } = require("node:child_process");
const { renameSync, writeFileSync } = require("node:fs");

if (process.argv[2] === "transport") {
  console.log("transport ready");
  writeFileSync("transport.pid.tmp", String(process.pid));
  renameSync("transport.pid.tmp", "transport.pid");
  setTimeout(() => console.log("transport survived"), ${TRANSPORT_LIFETIME_MS});
} else if (process.argv.slice(2).join(" ") === "ls-remote origin refs/heads/main") {
  spawn(process.execPath, [__filename, "transport"], { stdio: "inherit" });
} else {
  process.exitCode = 2;
}
`;

async function withGitTransport(
  test: (cwd: string, pidFile: string) => Promise<void>,
): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "exec-git-"));
  try {
    writeFileSync(join(cwd, "git"), FAKE_GIT, { mode: 0o700 });
    vi.stubEnv("PATH", `${cwd}${delimiter}${process.env.PATH ?? ""}`);
    await test(cwd, join(cwd, "transport.pid"));
  } finally {
    vi.unstubAllEnvs();
    rmSync(cwd, { force: true, recursive: true });
  }
}

function transportStopped(pidFile: string): boolean {
  const pid = readFileSync(pidFile, "utf8").trim();
  try {
    if (process.platform === "darwin") {
      return !process.kill(Number(pid), 0);
    }
    // A fixture descendant can remain a zombie until the container reaps it.
    return /^State:\s+Z\b/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch (error) {
    if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ESRCH") {
      return true;
    }
    throw error;
  }
}

describe("spawnExec process groups", () => {
  const args = ["ls-remote", "origin", "refs/heads/main"];

  it("kills Git and its transport on timeout without reporting a shutdown", async () => {
    await withGitTransport(async (cwd, pidFile) => {
      const result = await spawnExec({
        args,
        command: "git",
        cwd,
        processGroup: true,
        timeoutMs: 2_000,
      });
      expect(result).toMatchObject({ signal: "SIGKILL", status: null, timedOut: true });
      expect(result.stderr).toMatch(/timed out|timeout/i);
      expect(result.stdout).toContain("transport ready");
      expect(result.stdout).not.toContain("transport survived");
      await vi.waitFor(() => expect(transportStopped(pidFile)).toBe(true), { timeout: 1_000 });
      expect(assertNotInterrupted("git ls-remote", result)).toBe(result);
    });
  }, 10_000);

  it("terminates Git and its transport on abort and reports a shutdown", async () => {
    await withGitTransport(async (cwd, pidFile) => {
      const abort = new AbortController();
      const pending = spawnExec({
        args,
        command: "git",
        cwd,
        processGroup: true,
        signal: abort.signal,
        timeoutMs: 8_000,
      });
      try {
        await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 3_000 });
      } finally {
        abort.abort();
      }
      const result = await pending;
      expect(result).toMatchObject({ signal: "SIGTERM", status: null });
      expect(result.timedOut).toBeUndefined();
      expect(result.stderr).not.toMatch(/timed out|timeout/i);
      expect(result.stdout).not.toContain("transport survived");
      await vi.waitFor(() => expect(transportStopped(pidFile)).toBe(true), { timeout: 1_000 });
      expect(() => assertNotInterrupted("git ls-remote", result)).toThrow(Interrupted);
    });
  }, 10_000);

  it("reports a SIGKILL from outside before the timeout as not timed out", async () => {
    const result = await spawnExec({
      args: ["-c", "kill -KILL $$"],
      command: "sh",
      processGroup: true,
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ signal: "SIGKILL", status: null });
    expect(result.timedOut).toBeUndefined();
  });
});

describe("spawnExec grace periods", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("sends SIGTERM first on shutdown and returns once the group has exited", async () => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = spawnExec({
      args: ["-c", 'trap "echo stopping; exit 0" TERM; echo ready; while :; do sleep 0.05; done'],
      command: "sh",
      killGraceMs: 5_000,
      processGroup: true,
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 300);
    const result = await pending;
    expect(result).toMatchObject({ signal: "SIGTERM", status: null });
    expect(result.stdout).toBe("ready\nstopping\n");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 10_000);

  it("sends SIGKILL after the grace period to a process that ignores SIGTERM", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "exec-grace-"));
    try {
      const pidFile = join(cwd, "transport.pid");
      const started = Date.now();
      // The leader exits on SIGTERM; its background child ignores it and holds no output pipe.
      const result = await spawnExec({
        args: [
          "-c",
          '(trap "" TERM; exec sleep 30) >/dev/null 2>&1 & echo $! > transport.pid; wait',
        ],
        command: "sh",
        cwd,
        killGraceMs: 1_000,
        processGroup: true,
        timeoutMs: 300,
      });
      expect(result).toMatchObject({ signal: "SIGKILL", status: null, timedOut: true });
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_300);
      await vi.waitFor(() => expect(transportStopped(pidFile)).toBe(true), { timeout: 1_000 });
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  }, 10_000);

  it("stops the group when the process that runs it is killed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "exec-orphan-"));
    try {
      const pids = ["leader.pid", "stubborn.pid"].map((name) => join(cwd, name));
      const gate =
        '(trap "" TERM; exec sleep 30) & echo $! > stubborn.pid; echo $$ > leader.pid; wait; sleep 30';
      const spec = { args: ["-c", gate], command: "sh", cwd, killGraceMs: 300, processGroup: true };
      const module = JSON.stringify(new URL("./exec.ts", import.meta.url).href);
      const runner = spawn(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `import { spawnExec } from ${module}; await spawnExec(${JSON.stringify(spec)});`,
        ],
        { stdio: "ignore" },
      );
      const written = (file: string) => existsSync(file) && readFileSync(file, "utf8") !== "";
      await vi.waitFor(() => expect(pids.every(written)).toBe(true), { timeout: 5_000 });
      expect(pids.map(transportStopped)).toEqual([false, false]);
      runner.kill("SIGKILL");
      await vi.waitFor(() => expect(pids.map(transportStopped)).toEqual([true, true]), {
        timeout: 3_000,
      });
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  }, 10_000);

  it("leaves what a finished command started, and gives the command no extra descriptor", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "exec-left-"));
    try {
      const result = await spawnExec({
        args: [
          "-c",
          '(sleep 0.5; echo done > left) >/dev/null 2>&1 & (: <&3) 2>/dev/null && echo open; echo "$# $0"',
        ],
        command: "sh",
        cwd,
        killGraceMs: 300,
        processGroup: true,
      });
      expect(result).toMatchObject({ status: 0, stdout: "0 sh\n" });
      await vi.waitFor(() => expect(existsSync(join(cwd, "left"))).toBe(true), { timeout: 5_000 });
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  }, 10_000);

  /** Have process groups report processes, as one in uninterruptible sleep would, while `lingers`. */
  function groupLingers(lingers: (sinceKillMs: number) => boolean): { polls: number } {
    const kill = process.kill.bind(process);
    const counted = { polls: 0 };
    let killedAt: number | undefined;
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0 && signal === 0) {
        counted.polls += killedAt === undefined ? 0 : 1;
        if (killedAt === undefined || lingers(Date.now() - killedAt)) {
          return true;
        }
      }
      if (pid < 0 && signal === "SIGKILL") {
        killedAt = Date.now();
        try {
          kill(pid, signal);
        } catch {
          // The real group has exited, which macOS reports as EPERM until Node has reaped it.
        }
        return true;
      }
      return kill(pid, signal);
    });
    return counted;
  }

  const stubborn = {
    args: ["-c", "sleep 30"],
    command: "sh",
    killGraceMs: 300,
    processGroup: true,
    timeoutMs: 200,
  };

  it("returns after SIGKILL only once the group has exited", async () => {
    let exited = false;
    groupLingers((sinceKillMs) => {
      exited = sinceKillMs >= 700;
      return !exited;
    });
    const result = await spawnExec(stubborn);
    expect(result).toMatchObject({ signal: "SIGKILL", status: null, timedOut: true });
    expect(exited).toBe(true);
  }, 10_000);

  it("returns 5 s after SIGKILL when processes remain in the group", async () => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "Date", "setTimeout"] });
    const counted = groupLingers(() => true);
    const pending = spawnExec(stubborn);
    await vi.advanceTimersByTimeAsync(200 + 300 + 5_000);
    // The command's exit, which the result waits for too, is not on the fake clock.
    await expect(pending).resolves.toMatchObject({ signal: "SIGKILL", timedOut: true });
    expect(counted.polls).toBe(50);
  });
});

it("kills a command without a group at its timeout and reports it as timed out", async () => {
  const result = await spawnExec({ args: ["-c", "exec sleep 30"], command: "sh", timeoutMs: 300 });
  expect(result).toMatchObject({ signal: "SIGKILL", status: null, timedOut: true });
});

describe("spawnExec allowed children", () => {
  it("runs sh for the gate commands and refuses docker", async () => {
    await expect(spawnExec({ args: ["-c", "echo gate"], command: "sh" })).resolves.toMatchObject({
      status: 0,
      stdout: "gate\n",
    });
    await expect(spawnExec({ args: ["ps"], command: "docker" })).rejects.toThrow(
      "refusing to spawn docker: not an allowed bus child process",
    );
  });
});
