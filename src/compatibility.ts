// Delivery Kit package identity: its name, the embedded version and the running bundle's digest.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

export const PACKAGE = "@andornaut/delivery-kit";

/** The CLI of the Delivery Kit that `workspace` pins, in its own `node_modules`. */
export const pinnedCliPath = (workspace: string): string =>
  join(workspace, "node_modules", PACKAGE, "dist", "cli.js");

declare const __DK_VERSION__: string;
/** The version a CLI run from source reports; builds embed the package version. */
export const SOURCE_VERSION = "0.0.0-source";
/** The delivery-kit version the build embedded; source runs report SOURCE_VERSION. */
export const VERSION = typeof __DK_VERSION__ === "string" ? __DK_VERSION__ : SOURCE_VERSION;
/** The distSha256 a CLI run from source reports, since no bundle runs: 64 zeros. */
export const SOURCE_DIGEST = "0".repeat(64);

/**
 * The sha256 of the bytes of the running CLI bundle, `entry` (dist/cli.js, through any symlink),
 * or SOURCE_DIGEST when run from source or without an entry. Throws when the entry is unreadable.
 */
export function distSha256(version: string, entry: string | undefined): string {
  if (entry === undefined || entry === "" || version === SOURCE_VERSION) {
    return SOURCE_DIGEST;
  }
  return createHash("sha256").update(readFileSync(entry)).digest("hex");
}

/**
 * The CLI that `workspace` pins, when it is another copy than `entry`, the one that runs. That copy is the
 * version of the workspace. Undefined without one.
 */
export function otherPinnedCli(entry: string | undefined, workspace: string): string | undefined {
  try {
    const pinned = realpathSync.native(pinnedCliPath(workspace));
    return entry !== undefined && pinned === realpathSync.native(entry) ? undefined : pinned;
  } catch {
    return undefined;
  }
}
