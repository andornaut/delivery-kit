import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { packagedDocs } from "./docs-check.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helper = join(root, "scripts/release-package.mjs");
const fixtureCommit = `${"1".repeat(40)}\n`;

function fixture(omitGuide?: string) {
  const base = mkdtempSync(join(tmpdir(), "release-package-"));
  const source = join(base, "source");
  const output = join(base, "output");
  const staging = join(base, "staging");
  mkdirSync(source);
  mkdirSync(output);
  for (const path of ["VERSION", "package.json", "README.md", "LICENSE", "dist"]) {
    cpSync(join(root, path), join(source, path), { recursive: true });
  }
  writeFileSync(join(source, "SOURCE_COMMIT"), fixtureCommit);
  writeFileSync(join(source, "HOSTED_COMMITS"), `${"2".repeat(40)}\n${fixtureCommit}`);
  const omitted = omitGuide === undefined ? undefined : join(root, omitGuide);
  cpSync(join(root, "docs"), join(source, "docs"), {
    recursive: true,
    filter: (path) => path !== omitted,
  });
  return {
    base,
    output,
    source,
    staging,
    version: readFileSync(join(source, "VERSION"), "utf8").trim(),
  };
}

describe("actual release package", () => {
  it("ships the README and packaged docs unchanged from the real staging and npm pack helper", () => {
    const test = fixture();
    execFileSync(process.execPath, [helper, test.staging, test.output], {
      cwd: test.source,
      stdio: "pipe",
    });
    const archive = join(test.output, `delivery-kit-${test.version}.tgz`);
    const extracted = join(test.base, "extracted");
    mkdirSync(extracted);
    execFileSync("tar", ["-xzf", archive, "-C", extracted]);
    const pkg = join(extracted, "package");
    for (const doc of packagedDocs(root)) {
      expect(readFileSync(join(pkg, doc))).toEqual(readFileSync(join(root, doc)));
    }
    expect(existsSync(join(pkg, "adapters"))).toBe(false);
    expect(existsSync(join(pkg, "docs", "work"))).toBe(false);
    expect(readFileSync(join(pkg, "SOURCE_COMMIT"), "utf8")).toBe(fixtureCommit);
    expect(readFileSync(join(pkg, "HOSTED_COMMITS"), "utf8")).toBe(
      `${"2".repeat(40)}\n${fixtureCommit}`,
    );
    const checked = execFileSync("sha256sum", ["--check", "SHA256SUMS"], {
      cwd: test.output,
      encoding: "utf8",
    });
    expect(checked).toBe(`delivery-kit-${test.version}.tgz: OK\nSOURCE_COMMIT: OK\n`);
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      const manifest = JSON.parse((await import('node:fs')).readFileSync('package.json', 'utf8'));
      if ('devDependencies' in manifest || 'dependencies' in manifest) process.exit(1);
    `,
      ],
      { cwd: pkg, stdio: "pipe" },
    );
  });

  it.each([
    ["another version", "VERSION", "0.0.1\n", "differs from VERSION 0.0.1"],
    ["no exact source commit", "SOURCE_COMMIT", "main\n", "must hold one exact commit"],
    ["another hosted commit", "HOSTED_COMMITS", `${"2".repeat(40)}\n`, "end with SOURCE_COMMIT"],
  ])("refuses a source with %s before emitting any release artifact", (_, file, text, message) => {
    const test = fixture();
    writeFileSync(join(test.source, file), text);
    const result = spawnSync(process.execPath, [helper, test.staging, test.output], {
      cwd: test.source,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(readdirSync(test.output)).toEqual([]);
  });

  it("refuses a missing required guide before emitting any release artifact", () => {
    const test = fixture("docs/reference/commands.md");
    const result = spawnSync(process.execPath, [helper, test.staging, test.output], {
      cwd: test.source,
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("docs/reference/commands.md");
    expect(existsSync(join(test.output, `delivery-kit-${test.version}.tgz`))).toBe(false);
    expect(readdirSync(test.output)).toEqual([]);
  });
});
