import { mkdirSync, rmSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "../lib/cli.ts";
import { writeLines } from "../lib/files.ts";
import { outcomeFile } from "../state/deployment-receipts.ts";
import { busPaths, ciStatusFile, gateFailedFile } from "../state/paths.ts";
import { runAt as run } from "../testing/cli.ts";
import { fixtureProject, makeFixture } from "../testing/fixtures.ts";
import { commitFile, gitSync, PROJECT } from "../testing/project.ts";

/** A fixture project with three commits on main, in order. */
function fixture() {
  const { repos, workspace } = makeFixture();
  const repo = repos[PROJECT];
  const paths = busPaths(fixtureProject(workspace, repo).busDir);
  mkdirSync(paths.ciDir, { recursive: true });
  mkdirSync(paths.deployDir, { recursive: true });
  mkdirSync(paths.gateFailedDir, { recursive: true });
  const commits = ["1", "2", "3"].map((text) => commitFile(repo, "a.txt", text));
  const show = async (commit: string): Promise<Record<string, unknown>> => {
    const result = await run(workspace, "delivery", "show", PROJECT, commit);
    expect(result, result.err).toMatchObject({ code: EXIT_OK, err: "" });
    return JSON.parse(result.out) as Record<string, unknown>;
  };
  return { commits: commits as [string, string, string], paths, repo, workspace, show };
}

describe("delivery show", () => {
  it("tells an unmerged commit from a merged and a pushed one without records", async () => {
    const { commits, repo, show, workspace } = fixture();
    const [first, second, third] = commits;
    gitSync(repo, "checkout", "-qb", "feature");
    const feature = commitFile(repo, "b.txt", "x");
    const nothing = { workspace, ci: null, deployment: null, push: null, schema: 1 };
    expect(await show("feature")).toEqual({
      ...nothing,
      projectId: PROJECT,
      sha: feature,
      state: "unmerged",
    });
    // A push made without Delivery Kit moves only the remote-tracking branch.
    gitSync(repo, "update-ref", "refs/remotes/origin/main", first);
    expect(await show(first)).toMatchObject({ ...nothing, state: "pushed" });
    // Without REV, the local HEAD of main, whichever branch is checked out.
    const head = await run(workspace, "delivery", "show", PROJECT);
    expect(head).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(head.out)).toMatchObject({ sha: third, state: "merged" });
    expect(await show(second.slice(0, 10))).toMatchObject({
      ...nothing,
      sha: second,
      state: "merged",
    });
  });

  it("reports a merged commit whose gate failed until a later push contains it", async () => {
    const { commits, paths, show } = fixture();
    const [, second, third] = commits;
    writeLines(gateFailedFile(paths, second), "gate");
    expect(await show(second)).toMatchObject({ push: null, state: "gate-failed" });
    expect(await show(third)).toMatchObject({ state: "merged" });
    writeLines(paths.lastPushSha, third);
    expect(await show(second)).toMatchObject({ push: third, state: "pushed" });
  });

  it("reports the first push containing the commit whose CI passed, else the last", async () => {
    const { commits, paths, show } = fixture();
    const [first, second, third] = commits;
    writeLines(paths.lastPushSha, third);
    writeLines(ciStatusFile(paths, second), "failure");
    writeLines(ciStatusFile(paths, third), "running");
    expect(await show(first)).toMatchObject({ ci: "running", push: third, state: "pushed" });
    writeLines(ciStatusFile(paths, third), "success");
    expect(await show(first)).toMatchObject({ ci: "success", push: third });
    writeLines(ciStatusFile(paths, second), "success");
    writeLines(outcomeFile(paths, second, "skipped"), "");
    expect(await show(first)).toMatchObject({
      ci: "success",
      deployment: "skipped",
      push: second,
      state: "pushed",
    });
  });

  it("reports a commit as deployed once a deployed commit contains it", async () => {
    const { commits, paths, show } = fixture();
    const [first, second, third] = commits;
    writeLines(paths.lastPushSha, third);
    writeLines(paths.lastDeploySha, second);
    writeLines(ciStatusFile(paths, second), "success");
    writeLines(ciStatusFile(paths, third), "running");
    const deployed = { ci: "success", deployment: "success", push: second, state: "deployed" };
    expect(await show(first)).toMatchObject(deployed);
    expect(await show(third)).toMatchObject({ ci: "running", deployment: null, state: "pushed" });
  });

  it("exits 1 for an unreadable push or CI record instead of reporting the commit as unpushed", async () => {
    const { commits, paths, workspace } = fixture();
    const [first, , third] = commits;
    const status = ciStatusFile(paths, third);
    mkdirSync(status);
    writeLines(paths.lastPushSha, third);
    const refused = { code: EXIT_INVALID, out: "" };
    const show = () => run(workspace, "delivery", "show", PROJECT, first);
    expect(await show()).toMatchObject({ ...refused, err: expect.stringContaining("EISDIR") });
    rmSync(status, { recursive: true });
    rmSync(paths.lastPushSha);
    mkdirSync(paths.lastPushSha);
    expect(await show()).toMatchObject({ ...refused, err: expect.stringContaining("EISDIR") });
  });

  it("refuses a revision that names no commit or could be an option", async () => {
    const { repo, workspace } = fixture();
    expect(await run(workspace, "delivery", "show", PROJECT, "missing")).toEqual({
      code: EXIT_INVALID,
      err: `delivery-kit: REV names no commit in ${repo}\n`,
      out: "",
    });
    for (const argv of [["--", "-x"], [""], ["a b"], ["main", "extra"]]) {
      // eslint-disable-next-line no-await-in-loop
      const refused = await run(workspace, "delivery", "show", PROJECT, ...argv);
      expect(refused, argv.join()).toMatchObject({ code: EXIT_USAGE, out: "" });
    }
  });
});
