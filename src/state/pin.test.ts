import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { deliveryInstallation, pinMismatch } from "./pin.ts";

const LOADED = {
  cliSha256: "a".repeat(64),
  integrity: "sha512-loaded",
  sourceCommit: "c".repeat(40),
  version: "8.3.0",
};

it("resolves the app checkout's archive pin and refuses an altered archive", () => {
  const repo = mkdtempSync(join(tmpdir(), "delivery-archive-pin-"));
  try {
    const archive = "selected archive";
    const sha256 = createHash("sha256").update(archive).digest("hex");
    const scope = join(repo, "node_modules", "@andornaut");
    const selection = join(".ck-tools", "delivery-kit", sha256, "package");
    const installed = join(scope, selection);
    const cliPath = join(installed, "dist", "cli.js");
    const archivePath = join(installed, "..", "archive.tgz");
    mkdirSync(join(installed, "dist"), { recursive: true });
    symlinkSync(selection, join(scope, "delivery-kit"));
    writeFileSync(archivePath, archive);
    writeFileSync(cliPath, "export {};\n");
    writeFileSync(join(installed, "SOURCE_COMMIT"), `${LOADED.sourceCommit}\n`);
    writeFileSync(
      join(installed, "package.json"),
      JSON.stringify({ name: "@andornaut/delivery-kit", version: LOADED.version }),
    );
    writeFileSync(
      join(repo, "tool-pins.json"),
      JSON.stringify({
        packages: {
          "@andornaut/delivery-kit": {
            archive: `delivery-kit-${LOADED.version}.tgz`,
            sha256,
            sourceCommit: LOADED.sourceCommit,
            version: LOADED.version,
          },
        },
        schema: 1,
      }),
    );

    const selectionResult = deliveryInstallation(repo);
    expect(selectionResult).toMatchObject({
      archive: true,
      cliPath,
      identity: { integrity: `sha256-${sha256}`, sourceCommit: LOADED.sourceCommit },
    });
    writeFileSync(archivePath, "altered archive");
    expect(() => deliveryInstallation(repo)).toThrow("does not match its archive pin");
    rmSync(join(repo, "tool-pins.json"));
    expect(() => deliveryInstallation(repo)).toThrow("has no Delivery Kit pin");
  } finally {
    rmSync(repo, { force: true, recursive: true });
  }
});

describe("pinMismatch", () => {
  it("accepts an installation with the same version, bundle digest and integrity", () => {
    expect(pinMismatch(LOADED, { ...LOADED })).toBeUndefined();
    // The source commit is metadata, not part of the pin.
    expect(pinMismatch(LOADED, { ...LOADED, sourceCommit: null })).toBeUndefined();
  });

  it.each([{ version: "8.4.0" }, { cliSha256: "b".repeat(64) }, { integrity: null }])(
    "reports %j as a mismatch",
    (change) => {
      expect(pinMismatch(LOADED, { ...LOADED, ...change })).toBeDefined();
    },
  );

  it("describes both sides and keys the event by their descriptions", () => {
    const installed = { ...LOADED, cliSha256: null, integrity: null, version: "8.4.0" };
    const loaded = `8.3.0 (cli ${"a".repeat(12)}, integrity sha512-loaded)`;
    const other = "8.4.0 (cli missing, integrity missing)";
    expect(pinMismatch(LOADED, installed)).toEqual({
      detail:
        `Runner pin mismatch: loaded ${loaded}, installed ${other}; the runner finishes on the ` +
        "loaded code until a controlled idle replacement.",
      key: createHash("sha256").update(`${loaded} -> ${other}`).digest("hex"),
      logLine: `bus: pin mismatch: loaded ${loaded}, installed ${other}; finishing on the loaded code`,
    });
  });
});
