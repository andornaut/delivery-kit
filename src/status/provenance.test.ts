import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { PACKAGE } from "../compatibility.ts";
import { holdLock } from "../lib/lock.ts";
import { recordIdentity } from "../state/identity.ts";
import { busPaths } from "../state/paths.ts";
import { loadedIdentity } from "../state/pin.ts";
import { makeFixture } from "../testing/fixtures.ts";
import { runnerReport } from "./status.ts";

const SOURCE = "a".repeat(40);
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const unknownComparison = { cli_sha256: "unknown", source_commit: "unknown", version: "unknown" };
const unknownEvidence = { cli_sha256: null, source_commit: null, version: null };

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
  it("compares the startup digest with the package on disk across package replacement", async () => {
    const test = fixture();
    try {
      let out = "";
      let err = "";
      const code = await main(
        {
          cwd: test.root,
          entry: test.cli,
          env: {},
          err: (text) => (err += text),
          out: (text) => (out += text),
        },
        ["status"],
      );
      expect({ code, err }).toEqual({ code: 0, err: "" });
      const original = { cli_sha256: digest("build A"), source_commit: SOURCE, version: "3.0.1" };
      expect(JSON.parse(out).runner.provenance).toEqual({
        archive: { reason: "no_independent_verification", status: "unknown" },
        comparison: { cli_sha256: "match", source_commit: "match", version: "match" },
        installed: original,
        resident: original,
        resident_status: "attested",
      });
      const before = readFileSync(test.paths.identity, "utf8");
      install(test.root, "3.0.1", "build B");
      expect(test.report().provenance).toMatchObject({
        comparison: { cli_sha256: "different", source_commit: "match", version: "match" },
        installed: { cli_sha256: digest("build B") },
        resident: original,
      });
      install(test.root, "3.1.0", "build B", "b".repeat(40));
      expect(test.report().provenance).toMatchObject({
        comparison: { cli_sha256: "different", source_commit: "different", version: "different" },
        resident: original,
      });
      expect(readFileSync(test.paths.identity, "utf8")).toBe(before);
    } finally {
      test.release();
    }
  });

  it.each([undefined, "not-a-digest"])(
    "does not reconstruct missing or invalid startup evidence (%s) from runner.json or installed bytes",
    (startupDigest) => {
      const test = fixture();
      try {
        const identity = JSON.parse(readFileSync(test.paths.identity, "utf8"));
        identity.cli_sha256 = startupDigest;
        writeFileSync(test.paths.identity, JSON.stringify(identity));
        writeFileSync(
          test.paths.runnerJson,
          JSON.stringify({ cliSha256: digest("build A"), version: "3.0.1" }),
        );
        expect(test.report()).toMatchObject({
          identity_status: "current",
          provenance: {
            comparison: unknownComparison,
            installed: { cli_sha256: digest("build A") },
            resident: unknownEvidence,
            resident_status: "unknown",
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
        provenance: { comparison: { cli_sha256: "match" }, resident_status: "attested" },
        status: "running",
      });
      test.loop.release();
      expect(test.report()).toMatchObject({
        loop_lock_held: false,
        provenance: { comparison: unknownComparison, resident_status: "unknown" },
        runner_lock_held: true,
      });
      writeFileSync(test.paths.runnerLock, "other-token\n");
      expect(test.report()).toMatchObject({
        identity_status: "unattested",
        provenance: { resident_status: "unknown" },
      });
      test.release();
      expect(test.report()).toMatchObject({
        identity_status: "stale",
        provenance: { comparison: unknownComparison, resident_status: "unknown" },
        status: "not running",
      });
    } finally {
      test.release();
    }
  });

  it("does not treat package metadata as verified archive evidence", () => {
    const test = fixture();
    try {
      writeFileSync(join(test.tool, "SOURCE_COMMIT"), "not-a-commit");
      writeFileSync(
        join(test.tool, "package.json"),
        JSON.stringify({ name: "wrong-package", version: "3.0.1" }),
      );
      expect(test.report().provenance).toMatchObject({
        archive: { reason: "no_independent_verification", status: "unknown" },
        comparison: { cli_sha256: "match", source_commit: "unknown", version: "unknown" },
        installed: { source_commit: null, version: null },
      });
      expect(runnerReport(test.paths, undefined).provenance).toMatchObject({
        comparison: unknownComparison,
        installed: unknownEvidence,
      });
      expect(test.report().provenance.resident.source_commit).toBe(SOURCE);
    } finally {
      test.release();
    }
  });
});
