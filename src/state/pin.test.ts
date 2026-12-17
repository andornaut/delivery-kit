import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { loadedIdentity, packageIdentity, recordPin, toolRootOf } from "./pin.ts";

function install(version: string, source: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "delivery-kit-package-"));
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "cli.js"), "export {};\n");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "@andornaut/delivery-kit", version }),
  );
  if (source !== null) {
    writeFileSync(join(root, "SOURCE_COMMIT"), `${source}\n`);
  }
  return root;
}

it("reads a package's version, CLI digest and source commit from disk", () => {
  const source = "c".repeat(40);
  const root = install("15.0.0", source);
  const cli = join(root, "dist", "cli.js");
  expect(toolRootOf(cli)).toBe(root);
  const identity = packageIdentity(root);
  expect(identity).toEqual({
    cliSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    sourceCommit: source,
    version: "15.0.0",
  });
  expect(loadedIdentity("15.0.0", cli)).toEqual(identity);
  expect(packageIdentity(install("15.0.0", "not a sha"))).toMatchObject({ sourceCommit: null });
  expect(packageIdentity(join(root, "missing"))).toEqual({
    cliSha256: null,
    sourceCommit: null,
    version: null,
  });
});

it("records runner.json with the retired integrity field null", () => {
  const root = install("15.0.0", null);
  const file = join(root, "runner.json");
  recordPin(
    file,
    { cliPath: "/cli.js", pid: 42, startedAt: 1_800_000_000 },
    {
      cliSha256: "a".repeat(64),
      sourceCommit: null,
      version: "15.0.0",
    },
  );
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    cliPath: "/cli.js",
    cliSha256: "a".repeat(64),
    coordinationKitVersion: null,
    integrity: null,
    pid: 42,
    schema: 1,
    startedAt: "2027-01-15T08:00:00.000Z",
    version: "15.0.0",
  });
});
