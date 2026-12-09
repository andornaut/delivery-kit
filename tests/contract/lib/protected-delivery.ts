import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SHA, type Workspace, writeJson } from "./workspace.ts";

const WORKFLOW = ".github/workflows/delivery-artifact.yml";
const RUN_ID = 420;
const JOB_ID = 421;
const BUILD = "Protected delivery / Build delivery artifact";
const DEPLOY = "Protected delivery / Deploy to Cloudflare";

export function admissionRef(sha: string): string {
  return `refs/tags/delivery-kit-admitted/${sha}`;
}

/** Exercise the actual Git push against a bare repository in the fixture's scratch tree. */
export function attachRemote(ws: Workspace): void {
  const bare = join(ws.root, "origin.git");
  ws.git("init", "--bare", "--quiet", bare);
  ws.git("remote", "add", "origin", bare);
  ws.git("push", "origin", "HEAD:refs/heads/main");
  ws.updateControl((control) => {
    control.git = { real: true };
  });
}

export function commitWorkflow(ws: Workspace): string {
  // The fake GitHub simulator supplies results for this versioned workflow.
  const sha = ws.commit("fixture protected workflow", { [WORKFLOW]: "name: Fixture\non: push\n" });
  ws.updateControl((control) => {
    control.sha = sha;
  });
  return sha;
}

export function serveDeployment(
  ws: Workspace,
  sha: string,
  state: "absent" | "waiting" | "failure" | "success" = "success",
  attempt = 2,
) {
  const slug = ws.config.git?.github;
  const repository = { full_name: slug, id: 42 };
  const run = {
    conclusion: state === "waiting" ? null : state,
    event: "push",
    head_branch: "main",
    head_repository: repository,
    head_sha: sha,
    id: RUN_ID,
    path: WORKFLOW,
    repository,
    run_attempt: attempt,
    run_number: 71,
    status: state === "waiting" ? "in_progress" : "completed",
  };
  const build = {
    conclusion: "success",
    head_sha: sha,
    id: JOB_ID - 1,
    name: BUILD,
    run_attempt: attempt,
    run_id: RUN_ID,
    status: "completed",
  };
  const deployment = {
    ...build,
    conclusion: run.conclusion,
    id: JOB_ID,
    name: DEPLOY,
    status: run.status,
  };
  const actions = `repos/${slug}/actions`;
  const jobsPath = `${actions}/runs/${RUN_ID}/attempts/${attempt}/jobs`;
  const runs = state === "absent" ? [] : [run];
  writeJson(join(ws.fakeDir, "github-actions.json"), {
    [`${actions}/workflows/delivery-artifact.yml/runs`]: {
      total_count: runs.length,
      workflow_runs: runs,
    },
    [jobsPath]: { jobs: [build, deployment], total_count: 2 },
  });
  ws.updateControl((control) => {
    control.gh = {
      checks: {
        [sha]: [{ conclusion: "success", id: 1, name: "Test", status: "completed" }],
      },
    };
  });
  return {
    jobsPath,
    receipt: { attempt, jobId: JOB_ID, runId: RUN_ID, state },
  };
}

/** A pending local upload record from an earlier release, with the inputs it references. */
export function seedLegacyPending(ws: Workspace, format: "sealed" | "worktree"): string {
  const digest = "a".repeat(64);
  const root = format === "sealed" ? ws.path("deploy", "payloads", digest) : ws.path(`gate-${SHA}`);
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "dist", "index.html"), "retained legacy assets");
  ws.write(
    "deploy-pending",
    format === "worktree"
      ? `${SHA}\n${root}\n`
      : JSON.stringify({ attempt: "legacy", digest, schema: 1, sha: SHA }),
  );
  ws.write(`ci/${SHA}.status`, "success\n");
  ws.remoteHead = SHA;
  return root;
}
