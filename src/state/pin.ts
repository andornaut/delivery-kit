// The identity of a Delivery Kit package: its version, the sha256 of its dist/cli.js and its
// SOURCE_COMMIT. The root runner records the loaded package in runner.json at startup; status
// compares it with the package on disk. There is one Delivery Kit per Coordination Kit root, so
// apps pin no Delivery Kit of their own.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { PACKAGE } from "../compatibility.ts";
import { writeJsonDurable } from "../lib/durable.ts";
import { fileSha256, readTrimmed } from "../lib/files.ts";

export interface PinIdentity {
  readonly version: string | null;
  readonly sourceCommit: string | null;
  readonly cliSha256: string | null;
}

/** Source metadata is a claim, not independent archive verification. */
function sourceCommit(toolRoot: string): string | null {
  const value = readTrimmed(join(toolRoot, "SOURCE_COMMIT"));
  return value !== undefined && /^[a-f0-9]{40}$/.test(value) ? value : null;
}

function packageVersion(toolRoot: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(toolRoot, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const { name, version } = manifest;
    return (name === undefined || name === PACKAGE) &&
      typeof version === "string" &&
      version.trim() !== ""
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

/** Write runner.json: the loaded identity, the retired compatibility fields and this process. */
export function recordPin(
  file: string,
  run: { readonly cliPath: string; readonly pid: number; readonly startedAt: number },
  loaded: PinIdentity,
): void {
  writeJsonDurable(
    file,
    {
      cliPath: run.cliPath,
      cliSha256: loaded.cliSha256,
      coordinationKitVersion: null,
      integrity: null,
      pid: run.pid,
      schema: 1,
      startedAt: new Date(run.startedAt * 1000).toISOString(),
      version: loaded.version,
    },
    { mode: 0o644 },
  );
}
