import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Interrupted } from "./exec.ts";
import { holdLock, holdLockAsync } from "./lock.ts";

afterEach(() => vi.unstubAllEnvs());

/** A lock path, with `script` as the flock command. */
function withFlock(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  writeFileSync(join(dir, "flock"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(dir, "flock"), 0o755);
  vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
  return join(dir, "lock");
}

// macOS runs no flock command.
describe.skipIf(process.platform === "darwin")("a flock command that ends without the lock", () => {
  it.each(["TERM", "INT"])("is an interruption after SIG%s to the process group", async (name) => {
    const path = withFlock(`kill -${name} $$`);
    expect(() => holdLock(path)).toThrow(Interrupted);
    await expect(holdLockAsync(path)).rejects.toThrow(Interrupted);
  });

  it("is a failure with its cause otherwise", async () => {
    const path = withFlock("echo broken >&2; exit 71");
    expect(() => holdLock(path)).toThrow("flock failed (broken)");
    await expect(holdLockAsync(path)).rejects.toThrow("flock failed (broken)");
  });
});
