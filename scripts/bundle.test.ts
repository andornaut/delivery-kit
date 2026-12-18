// Static checks on the bundles built before the unit suite, and the packed file list.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { packagedDocs } from "./docs-check.ts";
import { BUNDLES, nodeImports } from "./package-check.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const METADATA = ["LICENSE", "SOURCE_COMMIT", "package.json", ...packagedDocs(root)];

beforeAll(() => {
  for (const bundle of BUNDLES) {
    if (!existsSync(join(root, bundle))) {
      throw new Error(`${bundle} is missing; run npm run build before running units`);
    }
  }
});

describe("dist/cli.js", () => {
  it("is an executable Node script that reports the package version", () => {
    const cli = join(root, "dist/cli.js");
    expect(readFileSync(cli, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version: string;
    };
    expect(execFileSync(cli, ["--version"], { encoding: "utf8" })).toBe(`${version}\n`);
    const digest = createHash("sha256").update(readFileSync(cli)).digest("hex");
    expect(execFileSync(cli, ["--version", "--json"], { encoding: "utf8" })).toBe(
      `{"schema": 1, "version": "${version}", "distSha256": "${digest}"}\n`,
    );
    const run = spawnSync(cli, ["deliver"], { encoding: "utf8" });
    expect([run.status, run.stderr]).toEqual([
      2,
      ["delivery-kit: deliver requires APP", "Hint: run delivery-kit deliver --help", ""].join(
        "\n",
      ),
    ]);
  });
});

describe("bundles", () => {
  it("no longer bundle the review and event delivery or the 6.0 event outbox writer", () => {
    const text = readFileSync(join(root, "dist/cli.js"), "utf8");
    for (const name of [
      "deliverScheduledReview",
      "flushEventsWith",
      "spoolReviewBrief",
      "recordEvent",
      "enqueueEvent",
    ]) {
      expect(text, name).not.toContain(`function ${name}(`);
    }
  });

  it("refuses a bundle that imports anything but node: builtins", () => {
    const fixture = mkdtempSync(join(tmpdir(), "bundle-imports-"));
    const good = join(fixture, "good.js");
    writeFileSync(
      good,
      'import { a } from "node:fs";\nimport "node:path";\nimport { b } from "node:fs";\n',
    );
    expect(nodeImports(good)).toEqual(["node:fs", "node:path"]);
    for (const text of [
      'import x from "vite";\n',
      'const m = await import("./x.js");\n',
      "plain\n",
    ]) {
      const bad = join(fixture, "bad.js");
      writeFileSync(bad, text);
      expect(() => nodeImports(bad), text).toThrow("must import only node: builtins");
    }
  });
});
describe("packed package", () => {
  it("contains exactly the bundles, their declarations and metadata", () => {
    const [pack] = JSON.parse(
      execFileSync("npm", ["pack", "--dry-run", "--json", "--offline", "--ignore-scripts"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ) as [{ files: { path: string }[] }];
    const files = pack.files.map((file) => file.path).sort();
    const dist = files.filter((path) => path.startsWith("dist/"));
    expect(files.filter((path) => !path.startsWith("dist/") && !METADATA.includes(path))).toEqual(
      [],
    );
    expect(METADATA.filter((path) => path.startsWith("docs/") && !files.includes(path))).toEqual(
      [],
    );
    expect(files.filter((path) => path.startsWith("docs/work/"))).toEqual([]);
    expect(dist.filter((path) => !path.startsWith("dist/types/"))).toEqual([
      "dist/cli.js",
      "dist/source-identity.d.ts",
      "dist/source-identity.js",
    ]);
    expect(
      dist.filter((path) => path.startsWith("dist/types/") && !path.endsWith(".d.ts")),
    ).toEqual([]);
    expect(readdirSync(join(root, "dist")).sort()).toEqual([
      "cli.js",
      "source-identity.d.ts",
      "source-identity.js",
      "types",
    ]);
  });
});
