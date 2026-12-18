import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { distSha256, SOURCE_DIGEST, SOURCE_VERSION } from "./compatibility.ts";

describe("distSha256", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("hashes the bytes of the running bundle, and reports zeros from source", () => {
    const dir = mkdtempSync(join(tmpdir(), "dk-dist-"));
    made.push(dir);
    const entry = join(dir, "cli.js");
    writeFileSync(entry, "bundle bytes\n");
    expect(distSha256("1.2.3", entry)).toBe(
      createHash("sha256").update("bundle bytes\n").digest("hex"),
    );
    expect(distSha256(SOURCE_VERSION, entry)).toBe(SOURCE_DIGEST);
    expect(distSha256("1.2.3", undefined)).toBe(SOURCE_DIGEST);
    expect(SOURCE_DIGEST).toMatch(/^0{64}$/u);
    expect(() => distSha256("1.2.3", join(dir, "missing.js"))).toThrow(/ENOENT/u);
  });
});
