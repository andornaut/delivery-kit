// The identity of a Delivery Kit package: its version, the sha256 of its dist/cli.js and its
// SOURCE_COMMIT. The root runner records the loaded package in runner.json at startup; status
// compares it with the package on disk. There is one Delivery Kit per Coordination Kit root, so
// projects pin no Delivery Kit of their own.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { PACKAGE } from "../compatibility.ts";
import { fileSha256, readTrimmed } from "../lib/files.ts";
import { SHA_PATTERN } from "../lib/values.ts";

export interface PinIdentity {
  readonly version: string | null;
  readonly sourceCommit: string | null;
  readonly cliSha256: string | null;
}

/** Source metadata is a claim, not independent archive verification. */
function sourceCommit(toolRoot: string): string | null {
  const value = readTrimmed(join(toolRoot, "SOURCE_COMMIT"));
  return value !== undefined && SHA_PATTERN.test(value) ? value : null;
}

/**
 * The commits whose hosted workflow code equals this package's, from HOSTED_COMMITS; empty when the
 * file is missing or holds anything but commits.
 */
export function hostedCommits(toolRoot: string): ReadonlySet<string> {
  const commits = (readTrimmed(join(toolRoot, "HOSTED_COMMITS")) ?? "").split("\n");
  return new Set(commits.every((commit) => SHA_PATTERN.test(commit)) ? commits : []);
}

function packageVersion(toolRoot: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(toolRoot, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const { name, version } = manifest;
    return name === PACKAGE && typeof version === "string" && version.trim() !== ""
      ? version
      : null;
  } catch {
    return null;
  }
}

/** The package at `toolRoot` as it is on disk now. */
export function packageIdentity(toolRoot: string): PinIdentity {
  return {
    cliSha256: fileSha256(join(toolRoot, "dist", "cli.js")),
    sourceCommit: sourceCommit(toolRoot),
    version: packageVersion(toolRoot),
  };
}

/** The package directory of a `dist/cli.js`. */
export function toolRootOf(cliPath: string): string {
  return dirname(dirname(cliPath));
}

/** The running code: its embedded version, startup bundle digest and metadata. */
export function loadedIdentity(version: string, cliPath: string): PinIdentity {
  return {
    cliSha256: fileSha256(cliPath),
    sourceCommit: sourceCommit(toolRootOf(cliPath)),
    version,
  };
}
