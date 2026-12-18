// Source admission for the gate worktree: the exact commit's tracked files and nothing else, with
// no forbidden tracked path, before any gate command runs.
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { assertNotInterrupted, type Exec, git } from "../lib/exec.ts";
import { snapshotSourceIdentity, type SourceIdentityEntry } from "../source-identity.ts";

/**
 * Names/modes only. An unapproved directory is rejected without traversing its contents. Errors
 * name the offending path as a JSON string, since an untracked name may hold control characters.
 */
function sourceOnly(
  root: string,
  entries: readonly Pick<SourceIdentityEntry, "path" | "type">[],
): void {
  if (!lstatSync(root).isDirectory() || realpathSync(root) !== resolve(root)) {
    throw new Error("gate source must be a real directory without symbolic ancestry");
  }
  const approved = new Map(entries.map((entry) => [entry.path, entry]));
  const seen = new Set<string>();
  function walk(directory: string, prefix: string): void {
    for (const name of readdirSync(directory)) {
      const relative = `${prefix}${name}`;
      if (relative === ".git") {
        continue;
      }
      const entry = approved.get(relative);
      if (entry === undefined) {
        throw new Error(
          `gate source contains a path outside the approved tracked inventory: ${JSON.stringify(relative)}`,
        );
      }
      const path = join(directory, name);
      const stat = lstatSync(path);
      if (
        (entry.type === "tree" && !stat.isDirectory()) ||
        (entry.type === "blob" && !stat.isFile())
      ) {
        throw new Error(
          `gate source contains an unsupported filesystem entry: ${JSON.stringify(relative)}`,
        );
      }
      seen.add(relative);
      if (entry.type === "tree") {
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
 * Verify that the gate worktree `work` holds exactly the tracked tree of commit `sha` at HEAD,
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
      args: ["-C", input.work, "ls-tree", "-r", "-z", "--name-only", input.sha],
      command: "git",
    }),
  );
  if (inventory.status !== 0) {
    throw new Error("gate source tracked inventory unavailable");
  }
  const approvedPaths = inventory.stdout.split("\0").filter(Boolean);
  const entries = new Map<string, Pick<SourceIdentityEntry, "path" | "type">>();
  for (const path of approvedPaths) {
    entries.set(path, { path, type: "blob" });
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index++) {
      const directory = parts.slice(0, index).join("/");
      entries.set(directory, { path: directory, type: "tree" });
    }
  }
  // Reject untracked and ignored entries before the snapshot reads Git status.
  sourceOnly(input.work, [...entries.values()]);
  const scratch = mkdtempSync(join(tmpdir(), "delivery-gate-identity-"));
  try {
    const manifest = snapshotSourceIdentity(
      { artifactDir: join(scratch, "artifact"), sourceRoot: input.work },
      { approvedPaths, expectedCommit: input.sha },
    );
    sourceOnly(input.work, manifest.entries);
    if ((await git(exec, input.work, ["rev-parse", "HEAD"])) !== input.sha) {
      throw new Error("gate source HEAD changed during admission");
    }
    return manifest.commit;
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}
