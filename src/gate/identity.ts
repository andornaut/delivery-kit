// Source admission for the gate worktree: the exact commit's tracked entries and nothing else,
// with no forbidden tracked path, before any gate command runs. Tracked symbolic links and
// gitlinks are admitted as they are.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { assertNotInterrupted, type Exec, git } from "../lib/exec.ts";
import { forbiddenPath } from "../lib/tracked-paths.ts";
import { ForbiddenTrackedPath } from "../source-identity.ts";

/** What the worktree must hold at a tracked path. A gitlink is a directory left untraversed. */
type TrackedKind = "file" | "gitlink" | "link" | "tree";

/** The commit's tracked entries by path, with every ancestor directory as a tree. */
function trackedEntries(listing: string): Map<string, TrackedKind> {
  const entries = new Map<string, TrackedKind>();
  for (const line of listing.split("\0").filter(Boolean)) {
    const mode = line.slice(0, line.indexOf(" "));
    const path = line.slice(line.indexOf("\t") + 1);
    entries.set(path, mode === "120000" ? "link" : mode === "160000" ? "gitlink" : "file");
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index++) {
      entries.set(parts.slice(0, index).join("/"), "tree");
    }
  }
  return entries;
}

function matches(kind: TrackedKind, path: string): boolean {
  const stat = lstatSync(path);
  if (kind === "file") {
    return stat.isFile();
  }
  return kind === "link" ? stat.isSymbolicLink() : stat.isDirectory();
}

/**
 * Names and modes only: links are never followed, and gitlinks and unapproved directories are
 * not traversed. Errors name the offending path as a JSON string, since an untracked name may
 * hold control characters.
 */
function sourceOnly(root: string, approved: ReadonlyMap<string, TrackedKind>): void {
  if (!lstatSync(root).isDirectory() || realpathSync(root) !== resolve(root)) {
    throw new Error("gate source must be a real directory without symbolic ancestry");
  }
  const seen = new Set<string>();
  function walk(directory: string, prefix: string): void {
    for (const name of readdirSync(directory)) {
      const relative = `${prefix}${name}`;
      if (relative === ".git") {
        continue;
      }
      const kind = approved.get(relative);
      if (kind === undefined) {
        throw new Error(
          `gate source contains a path outside the approved tracked inventory: ${JSON.stringify(relative)}`,
        );
      }
      const path = join(directory, name);
      if (!matches(kind, path)) {
        throw new Error(
          `gate source contains an unsupported filesystem entry: ${JSON.stringify(relative)}`,
        );
      }
      seen.add(relative);
      if (kind === "tree") {
        walk(path, `${relative}/`);
      }
    }
  }
  walk(root, "");
  const missing = [...approved.keys()].filter((path) => !seen.has(path));
  if (missing.length > 0) {
    const more = missing.length > 1 ? ` and ${missing.length - 1} more` : "";
    throw new Error(
      "gate source does not contain the complete approved tracked inventory: " +
        `${JSON.stringify(missing[0])}${more} missing`,
    );
  }
}

/**
 * Verify that the gate worktree `work` holds exactly the tracked entries of commit `sha` at HEAD,
 * with no untracked or ignored entry and no forbidden tracked path, and return the verified
 * commit. A forbidden path throws ForbiddenTrackedPath; any other mismatch throws an Error.
 */
export async function checkGateSource(
  exec: Exec,
  input: { readonly work: string; readonly sha: string },
): Promise<string> {
  const inventory = assertNotInterrupted(
    "git ls-tree",
    await exec({
      args: ["-C", input.work, "ls-tree", "-r", "-z", "--full-tree", input.sha],
      command: "git",
    }),
  );
  if (inventory.status !== 0) {
    throw new Error("gate source tracked inventory unavailable");
  }
  const entries = trackedEntries(inventory.stdout);
  // Each leaf path holds its ancestors' names, so a forbidden directory name is still refused.
  const leaves = [...entries].filter(([, kind]) => kind !== "tree").map(([path]) => path);
  const forbidden = forbiddenPath(leaves);
  if (forbidden !== undefined) {
    throw new ForbiddenTrackedPath(forbidden);
  }
  if ((await git(exec, input.work, ["rev-parse", "HEAD"])) !== input.sha) {
    throw new Error("gate source HEAD is not the gated commit");
  }
  sourceOnly(input.work, entries);
  return input.sha;
}
