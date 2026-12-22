import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PACKAGE } from "../compatibility.ts";
import { holdLock } from "../lib/lock.ts";
import { recordIdentity } from "../state/identity.ts";
import { busPaths } from "../state/paths.ts";
import { loadedIdentity } from "../state/pin.ts";
import { invokeWith } from "../testing/cli.ts";
import { makeFixture } from "../testing/fixtures.ts";
import { runnerReport } from "./status.ts";

const SOURCE = "a".repeat(40);
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const unknownEvidence = { cliSha256: null, sourceCommit: null, version: null };

/** Install a Delivery Kit package at the root; returns its dist/cli.js. */
function install(root: string, version = "3.0.1", cli = "build A", source = SOURCE): string {
  const tool = join(root, "node_modules", PACKAGE);
  mkdirSync(join(tool, "dist"), { recursive: true });
  writeFileSync(join(tool, "package.json"), JSON.stringify({ name: PACKAGE, version }));
  writeFileSync(join(tool, "SOURCE_COMMIT"), source);
  writeFileSync(join(tool, "dist", "cli.js"), cli);
  return join(tool, "dist", "cli.js");
}

/** A root runner holding both root locks with an identity recorded from the installed package. */
function fixture() {
  const { root } = makeFixture();
  const paths = busPaths(join(root, ".delivery-kit"));
  mkdirSync(paths.dir, { recursive: true });
  const cli = install(root);
  const tool = join(root, "node_modules", PACKAGE);
  const loaded = loadedIdentity("3.0.1", cli);
  const runner = holdLock(paths.runnerLock);
  const loop = holdLock(paths.loopLock);
  const identity = recordIdentity(paths, {
    cliPath: cli,
    cliSha256: loaded.cliSha256,
    config: null,
    pid: 42,
    sourceCommit: loaded.sourceCommit,
    toolRoot: tool,
    version: loaded.version ?? "",
  });
  return {
    cli,
    identity,
    loop,
    paths,
    release: () => {
      loop.release();
      runner.release();
    },
    report: () => runnerReport(paths, tool),
    root,
    tool,
  };
}

describe("root runner provenance", () => {
  it("reports the startup evidence beside the package on disk across package replacement", async () => {
    const test = fixture();
    try {
      const { code, err, out } = await invokeWith(
        { cwd: test.root, entry: test.cli },
        "status",
        "--format=json",
      );
      expect({ code, err }).toEqual({ code: 0, err: "" });
      const original = { cliSha256: digest("build A"), sourceCommit: SOURCE, version: "3.0.1" };
      expect(JSON.parse(out).runner.provenance).toEqual({
        installed: original,
        resident: original,
        residentStatus: "attested",
      });
      const before = readFileSync(test.paths.runnerJson, "utf8");
      install(test.root, "3.1.0", "build B", "b".repeat(40));
      expect(test.report().provenance).toEqual({
        installed: { cliSha256: digest("build B"), sourceCommit: "b".repeat(40), version: "3.1.0" },
        resident: original,
        residentStatus: "attested",
      });
      expect(readFileSync(test.paths.runnerJson, "utf8")).toBe(before);
    } finally {
      test.release();
    }
  });

  it.each([undefined, "not-a-digest"])(
    "does not reconstruct missing or invalid startup evidence (%s) from installed bytes",
    (startupDigest) => {
      const test = fixture();
      try {
        const identity = JSON.parse(readFileSync(test.paths.runnerJson, "utf8"));
        identity.cli_sha256 = startupDigest;
        writeFileSync(test.paths.runnerJson, JSON.stringify(identity));
        expect(test.report()).toMatchObject({
          identityStatus: "current",
          provenance: {
            installed: { cliSha256: digest("build A") },
            resident: unknownEvidence,
            residentStatus: "unknown",
          },
        });
      } finally {
        test.release();
      }
    },
  );

  it("attests the resident only with both locks held under its identity token", () => {
    const test = fixture();
    try {
      expect(test.report()).toMatchObject({
        identity: { pid: 42 },
        provenance: { residentStatus: "attested" },
        status: "running",
      });
      test.loop.release();
      expect(test.report()).toMatchObject({
        loopLockHeld: false,
        provenance: { resident: unknownEvidence, residentStatus: "unknown" },
        runnerLockHeld: true,
      });
      writeFileSync(test.paths.runnerLock, "other-token\n");
      expect(test.report()).toMatchObject({
        identityStatus: "unattested",
        provenance: { residentStatus: "unknown" },
      });
      test.release();
      expect(test.report()).toMatchObject({
        identityStatus: "stale",
        provenance: { residentStatus: "unknown" },
        status: "not running",
      });
    } finally {
      test.release();
    }
  });

  it("reports unverifiable package metadata as unknown", () => {
    const test = fixture();
    try {
      writeFileSync(join(test.tool, "SOURCE_COMMIT"), "not-a-commit");
      writeFileSync(
        join(test.tool, "package.json"),
        JSON.stringify({ name: "wrong-package", version: "3.0.1" }),
      );
      expect(test.report().provenance.installed).toMatchObject({
        sourceCommit: null,
        version: null,
      });
      writeFileSync(join(test.tool, "package.json"), JSON.stringify({ version: "3.0.1" }));
      expect(test.report().provenance.installed).toMatchObject({ version: null });
      expect(runnerReport(test.paths, undefined).provenance.installed).toEqual(unknownEvidence);
    } finally {
      test.release();
    }
  });
});
