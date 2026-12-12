// The package pin: the identity of the loaded and the installed delivery-kit. At startup the
// runner records the loaded version, the former coordination-kit bundle field, the game lockfile's
// integrity for the package and the sha256 of the loaded dist/cli.js in runner.json. At each
// departure it compares them with the installed copy; on a mismatch it logs, emits one
// deduplicated pin-mismatch event and finishes on the loaded code.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { PACKAGE } from "../compatibility.ts";
import { writeJsonDurable } from "../lib/durable.ts";
import { fileSha256, readTrimmed } from "../lib/files.ts";
import { isRecord, SHA_PATTERN } from "../lib/values.ts";

export interface PinIdentity {
  readonly version: string | null;
  readonly integrity: string | null;
  readonly sourceCommit: string | null;
  readonly cliSha256: string | null;
}

function jsonField(path: string, pick: (value: Record<string, unknown>) => unknown): string | null {
  try {
    const value = pick(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
    return typeof value === "string" && value.trim() !== "" ? value : null;
  } catch {
    return null;
  }
}

/** Source metadata is a claim, not independent archive verification. */
function sourceCommit(toolRoot: string): string | null {
  const value = readTrimmed(join(toolRoot, "SOURCE_COMMIT"));
  return value !== undefined && /^[a-f0-9]{40}$/.test(value) ? value : null;
}

function lockIntegrity(repo: string): string | null {
  return jsonField(join(repo, "package-lock.json"), (lock) => {
    const packages = lock.packages as Record<string, Record<string, unknown>> | undefined;
    return packages?.[`node_modules/${PACKAGE}`]?.integrity;
  });
}

interface Installation {
  readonly cliPath: string;
  readonly archive: boolean;
  readonly identity: PinIdentity;
}

/** Resolve the workspace archive selection, or the existing app-local npm installation. */
export function deliveryInstallation(workspace: string, repo: string): Installation {
  const manifestPath = join(workspace, "tool-pins.json");
  if (lstatSync(manifestPath, { throwIfNoEntry: false }) !== undefined) {
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!isRecord(manifest) || manifest.schema !== 1 || !isRecord(manifest.packages)) {
      throw new Error(`${manifestPath}: invalid tool pin manifest`);
    }
    const pin = manifest.packages[PACKAGE];
    if (pin !== undefined) {
      if (
        !isRecord(pin) ||
        Object.keys(pin).sort().join(",") !== "archive,sha256,sourceCommit,version" ||
        typeof pin.version !== "string" ||
        !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(pin.version) ||
        pin.archive !== `delivery-kit-${pin.version}.tgz` ||
        typeof pin.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(pin.sha256) ||
        typeof pin.sourceCommit !== "string" ||
        !SHA_PATTERN.test(pin.sourceCommit)
      ) {
        throw new Error(`${manifestPath}: invalid Delivery Kit archive pin`);
      }
      const scope = join(realpathSync(workspace), "node_modules", "@andornaut");
      const release = join(scope, ".ck-tools", "delivery-kit", pin.sha256);
      const installed = join(release, "package");
      const cliPath = join(installed, "dist", "cli.js");
      const cliSha256 = fileSha256(cliPath);
      if (
        realpathSync(join(scope, "delivery-kit")) !== installed ||
        realpathSync(cliPath) !== cliPath ||
        fileSha256(join(release, "archive.tgz")) !== pin.sha256 ||
        cliSha256 === null ||
        sourceCommit(installed) !== pin.sourceCommit ||
        jsonField(join(installed, "package.json"), (pkg) =>
          pkg.name === PACKAGE ? pkg.version : null,
        ) !== pin.version
      ) {
        throw new Error(`${manifestPath}: installed Delivery Kit does not match its archive pin`);
      }
      return {
        archive: true,
        cliPath,
        identity: {
          cliSha256,
          integrity: `sha256-${pin.sha256}`,
          sourceCommit: pin.sourceCommit,
          version: pin.version,
        },
      };
    }
  }
  const installed = join(repo, "node_modules", PACKAGE);
  if (
    lstatSync(installed, { throwIfNoEntry: false })?.isSymbolicLink() &&
    /^\.ck-tools\/delivery-kit\/[a-f0-9]{64}\/package$/.test(readlinkSync(installed))
  ) {
    throw new Error(`${manifestPath}: the archive installation has no Delivery Kit pin`);
  }
  const cliPath = join(installed, "dist", "cli.js");
  return {
    archive: false,
    cliPath,
    identity: {
      cliSha256: fileSha256(cliPath),
      integrity: lockIntegrity(repo),
      sourceCommit: sourceCommit(installed),
      version: jsonField(join(installed, "package.json"), (manifest) =>
        manifest.name === undefined || manifest.name === PACKAGE ? manifest.version : null,
      ),
    },
  };
}

export function installedIdentity(repo: string, workspace = repo): PinIdentity {
  return deliveryInstallation(workspace, repo).identity;
}

/** The running code: its embedded version, startup bundle digest and metadata. */
export function loadedIdentity(repo: string, version: string, cliPath: string): PinIdentity {
  return {
    cliSha256: fileSha256(cliPath),
    integrity: lockIntegrity(repo),
    sourceCommit: sourceCommit(dirname(dirname(cliPath))),
    version,
  };
}

/** Write runner.json: the loaded identity, the compatibility field and this process. */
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
      integrity: loaded.integrity,
      pid: run.pid,
      schema: 1,
      startedAt: new Date(run.startedAt * 1000).toISOString(),
      version: loaded.version,
    },
    { mode: 0o644 },
  );
}

function describe(identity: PinIdentity): string {
  return `${identity.version ?? "missing"} (cli ${identity.cliSha256?.slice(0, 12) ?? "missing"}, integrity ${
    identity.integrity ?? "missing"
  })`;
}

interface PinMismatch {
  /** The sha256 of the loaded and installed descriptions: the pin-mismatch event key. */
  readonly key: string;
  readonly logLine: string;
  readonly detail: string;
}

/**
 * The mismatch between the loaded and the installed package, or undefined when the version, the
 * bundle digest and the lockfile integrity all agree.
 */
export function pinMismatch(loaded: PinIdentity, installed: PinIdentity): PinMismatch | undefined {
  if (
    loaded.version === installed.version &&
    loaded.cliSha256 === installed.cliSha256 &&
    loaded.integrity === installed.integrity
  ) {
    return undefined;
  }
  const pair = `loaded ${describe(loaded)}, installed ${describe(installed)}`;
  return {
    detail: [
      `Runner pin mismatch: ${pair};`,
      "the runner finishes on the loaded code until a controlled idle replacement.",
    ].join(" "),
    key: createHash("sha256")
      .update(`${describe(loaded)} -> ${describe(installed)}`)
      .digest("hex"),
    logLine: `bus: pin mismatch: ${pair}; finishing on the loaded code`,
  };
}
