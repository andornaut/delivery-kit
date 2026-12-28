import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { spawnExec } from "../lib/exec.ts";
import { commitFile, gitSync, makeProject, recordingLog } from "../testing/project.ts";
import { changedPaths, docsOnly, removeWorktree } from "./trunk.ts";

describe("docsOnly", () => {
  it("accepts only a known, non-empty range under docs/", () => {
    expect(docsOnly(["docs/reference/runner.md", "docs/guides/upgrading.md"])).toBe(true);
    expect(docsOnly(["docs/reference/runner.md", "README.md"])).toBe(false);
    expect(docsOnly(["docsite/index.md"])).toBe(false);
    expect(docsOnly(["src/docs/notes.md"])).toBe(false);
    expect(docsOnly([])).toBe(false);
    expect(docsOnly(undefined)).toBe(false);
  });
});

describe("changedPaths", () => {
  it("keeps accented names and embedded newlines intact in a docs-only range", async () => {
    const { project } = makeProject();
    const from = gitSync(project.repo, "rev-parse", "HEAD");
    mkdirSync(join(project.repo, "docs"));
    commitFile(project.repo, "docs/résumé.md", "summary\n");
    const to = commitFile(project.repo, "docs/two\nlines.md", "guide\n");
    const paths = await changedPaths(spawnExec, project.repo, from, to);
    expect(paths).toEqual(["docs/résumé.md", "docs/two\nlines.md"]);
    expect(docsOnly(paths)).toBe(true);
  });

  it("lists both sides of a rename and leaves an unknown range undefined", async () => {
    const { project } = makeProject();
    const from = gitSync(project.repo, "rev-parse", "HEAD");
    mkdirSync(join(project.repo, "docs"));
    gitSync(project.repo, "mv", "README.md", "docs/README.md");
    gitSync(project.repo, "-c", "core.hooksPath=/dev/null", "commit", "--no-verify", "-qm", "move");
    const to = commitFile(project.repo, "docs/guide.md", "guide\n");
    const paths = await changedPaths(spawnExec, project.repo, from, to);
    expect(paths?.sort()).toEqual(["README.md", "docs/README.md", "docs/guide.md"]);
    expect(docsOnly(paths)).toBe(false);
    expect(await changedPaths(spawnExec, project.repo, undefined, to)).toBeUndefined();
    expect(await changedPaths(spawnExec, project.repo, "f".repeat(40), to)).toBeUndefined();
  });
});

describe("removeWorktree", () => {
  it("logs a directory that stays and says nothing for an absent path", async () => {
    const { project } = makeProject();
    const lines: string[] = [];
    const context = { project, exec: spawnExec, log: recordingLog(lines) };
    const work = join(project.repo, "..", "gate-left");
    await removeWorktree(context, work);
    expect(lines).toEqual([]);
    // A directory Git does not know as a worktree cannot be removed.
    mkdirSync(work);
    await removeWorktree(context, work);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`warning gate worktree ${work} not removed: `);
    expect(lines[0]).toContain("is not a working tree");
  });
});
