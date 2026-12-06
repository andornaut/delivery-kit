import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import {
  checksPassed,
  pack,
  prepare,
  requiredChecks,
  verifyAdmission,
  verifyRequiredCheckCoverage,
  verifyArtifact,
} from "./workflow.mjs";

const sha = "a".repeat(40);
const before = "b".repeat(40);
const callableCommit = "c".repeat(40);
const repo = "org/game";
const callerPath = ".github/workflows/delivery-artifact.yml";
const callablePath = ".github/workflows/cloudflare-delivery.yml";
const workflowPath = ".github/workflows/test.yml";
const identity = {
  actor: "9",
  actorId: 9,
  attempt: 2,
  before,
  callableCommit,
  callablePath,
  callableRepository: "org/kit",
  callerRef: repo + "/" + callerPath + "@refs/heads/main",
  event: "push",
  forced: "false",
  ref: "refs/heads/main",
  repo,
  repositoryId: 4,
  runId: 70,
  sha,
};

function api(entries) {
  return async (url) => {
    const result = entries.get(url);
    assert.notEqual(result, undefined, "Unexpected GitHub lookup " + url);
    return result;
  };
}

function run(overrides = {}) {
  return {
    actor: { id: 9 },
    check_suite_id: 32,
    conclusion: "success",
    event: "push",
    head_branch: "main",
    head_repository: { id: 4 },
    head_sha: sha,
    id: 72,
    path: workflowPath + "@main",
    referenced_workflows: [
      { path: "org/kit/" + callablePath + "@" + callableCommit, sha: callableCommit },
    ],
    repository: { id: 4 },
    run_attempt: 1,
    run_number: 3,
    status: "completed",
    workflow_id: 8,
    ...overrides,
  };
}

function ref(path, value = sha, type = "commit") {
  return { object: { sha: value, type }, ref: "refs/" + path };
}

test("checks actor, reusable workflow commit, current main and the lightweight marker", async () => {
  const marker = "tags/delivery-kit-admitted/" + sha;
  const path = "git/ref/" + marker;
  const facts = new Map([
    ["actions/runs/70", run({ id: 70, path: callerPath, run_attempt: 2, workflow_id: 6 })],
    ["actions/workflows/delivery-artifact.yml", { id: 6, path: callerPath }],
    ["git/ref/heads/main", ref("heads/main")],
    [path, ref(marker)],
  ]);
  await verifyAdmission(api(facts), identity);
  await assert.rejects(verifyAdmission(api(facts), { ...identity, actor: "7" }), /actor/u);
  await assert.rejects(
    verifyAdmission(api(facts), { ...identity, callableCommit: "d".repeat(40) }),
    /workflow and actor/u,
  );
  facts.set(path, ref(marker, sha, "tag"));
  await assert.rejects(verifyAdmission(api(facts), identity), /lightweight/u);
  facts.set(path, ref(marker));
  facts.set("git/ref/heads/main", ref("heads/main", before));
  await assert.rejects(verifyAdmission(api(facts), identity), /no longer current main/u);
});

test("the hosted build and production job depend on admission eligibility", () => {
  const workflow = readFileSync(
    new URL("../workflows/cloudflare-delivery.yml", import.meta.url),
    "utf8",
  );
  const { build, deploy, eligibility } = parse(workflow).jobs;
  assert.equal(eligibility.outputs.state, "${{ steps.marker.outputs.state }}");
  assert.equal(
    eligibility.steps.find(({ id }) => id === "marker").uses,
    "./kit/.github/actions/delivery-admission",
  );
  assert.equal(build.needs, "eligibility");
  assert.equal(build.if, "${{ needs.eligibility.outputs.state == 'admitted' }}");
  assert.equal(deploy.needs, "build");
  assert.equal(build.environment, undefined);
  const docker = build.steps.findIndex(({ uses }) =>
    uses?.startsWith("docker/setup-docker-action@"),
  );
  const buildx = build.steps.findIndex(({ uses }) =>
    uses?.startsWith("docker/setup-buildx-action@"),
  );
  const compile = build.steps.findIndex(({ name }) => name === "Build the admitted commit");
  assert.ok(docker >= 0 && docker < buildx && buildx < compile);
  assert.deepEqual(build.steps[docker].with, { version: "v29.9.3" });
  assert.deepEqual(build.steps[buildx].with, { version: "v0.38.2", driver: "docker" });
  assert.equal(deploy.if, undefined);
});

test("callers declare the production secret binding and only upload receives it", () => {
  const workflow = parse(
    readFileSync(new URL("../workflows/cloudflare-delivery.yml", import.meta.url), "utf8"),
  );
  const caller = parse(
    readFileSync(
      new URL(
        "../../examples/cloudflare-delivery/.github/workflows/delivery-artifact.yml",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const selfTest = parse(readFileSync(new URL("../workflows/ci.yml", import.meta.url), "utf8"))
    .jobs["hosted-producer"];
  assert.deepEqual(Object.keys(workflow.on.workflow_call.secrets), ["CLOUDFLARE_API_TOKEN"]);
  assert.equal(workflow.on.workflow_call.secrets.CLOUDFLARE_API_TOKEN.required, true);
  assert.deepEqual(caller.jobs["protected-delivery"].secrets, {
    CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
  });
  assert.deepEqual(selfTest.secrets, { CLOUDFLARE_API_TOKEN: "${{ '' }}" });
  assert.equal(workflow.jobs.deploy.environment, "production");
  assert.equal(workflow.env?.CLOUDFLARE_API_TOKEN, undefined);

  const upload = workflow.jobs.deploy.steps.at(-1);
  assert.deepEqual(upload.env, { CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}" });
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.equal(job.env?.CLOUDFLARE_API_TOKEN, undefined);
    const steps = id === "deploy" ? job.steps.slice(0, -1) : job.steps;
    for (const step of steps) {
      assert.equal(step.env?.CLOUDFLARE_API_TOKEN, undefined);
    }
  }
  const missing = spawnSync("bash", ["-e", "-c", upload.run], { encoding: "utf8", env: {} });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /::error::CLOUDFLARE_API_TOKEN is empty.*production environment/u);
});

test("a deploy retry consumes the successful prior attempt in its own run", async () => {
  const digest = "d".repeat(64);
  const artifact = {
    digest: "sha256:" + digest,
    expired: false,
    id: 14,
    name: "delivery-kit-70-1",
    size_in_bytes: 5000,
    workflow_run: {
      head_branch: "main",
      head_repository_id: 4,
      head_sha: sha,
      id: 70,
      repository_id: 4,
    },
  };
  const facts = new Map([
    ["actions/artifacts/14", artifact],
    [
      "actions/runs/70/attempts/1/jobs?per_page=100",
      {
        jobs: [
          {
            conclusion: "success",
            head_sha: sha,
            name: "Protected delivery / Build delivery artifact",
            run_id: 70,
            status: "completed",
          },
        ],
        total_count: 1,
      },
    ],
  ]);
  await verifyArtifact(api(facts), identity, { attempt: 1, digest, id: 14 });
  await assert.rejects(
    verifyArtifact(api(facts), identity, { attempt: 1, digest: "0".repeat(64), id: 14 }),
    /immutable/u,
  );
  artifact.workflow_run.id = 71;
  await assert.rejects(
    verifyArtifact(api(facts), identity, { attempt: 1, digest, id: 14 }),
    /immutable/u,
  );
});

const checks = requiredChecks('[{"workflow":"test.yml","jobs":["Changes","Lint","Test"]}]');
const workflowRuns =
  "actions/workflows/8/runs?branch=main&event=push&head_sha=" + sha + "&per_page=100";

function checkFacts({
  conclusion = "success",
  files = [{ filename: "docs/example.md" }],
  runs = [run()],
} = {}) {
  const facts = new Map([
    ["actions/workflows/test.yml", { id: 8, path: workflowPath }],
    [workflowRuns, { total_count: runs.length, workflow_runs: runs }],
    [
      "compare/" + before + "..." + sha + "?per_page=1",
      {
        base_commit: { sha: before },
        files,
        merge_base_commit: { sha: before },
        status: "ahead",
      },
    ],
  ]);
  const names = ["Changes", "Lint", "Test"];
  const jobs = names.map((name, index) => {
    const id = 50 + index;
    const result = name === "Test" ? conclusion : "success";
    facts.set("check-runs/" + id, {
      app: { slug: "github-actions" },
      check_suite: { id: 32 },
      conclusion: result,
      head_sha: sha,
      id,
      name,
      status: "completed",
    });
    return {
      check_run_url: "https://api.example.invalid/check-runs/" + id,
      conclusion: result,
      head_sha: sha,
      name,
      run_id: 72,
      status: "completed",
    };
  });
  facts.set("actions/runs/72/attempts/1/jobs?per_page=100", { jobs, total_count: jobs.length });
  return facts;
}

test("requires coverage of the admitted commit's exact required CI names", async () => {
  const config = JSON.stringify({ ci: { requiredNames: ["Lint", "Test"] } });
  const path = "contents/delivery-kit.json?ref=" + identity.sha;
  const file = {
    type: "file",
    path: "delivery-kit.json",
    encoding: "base64",
    content: Buffer.from(config).toString("base64"),
    size: Buffer.byteLength(config),
  };
  const get = api(new Map([[path, file]]));
  await verifyRequiredCheckCoverage(get, identity.sha, [
    { workflow: "test.yml", jobs: ["Test", "Lint"] },
  ]);
  await assert.rejects(
    verifyRequiredCheckCoverage(get, identity.sha, [{ workflow: "test.yml", jobs: ["Test"] }]),
    /must exactly match/u,
  );
});

test("a newer pending or failed run takes precedence over an older success", async () => {
  await assert.equal(await checksPassed(api(checkFacts()), identity, checks), true);
  const newer = run({ id: 73, run_number: 4, status: "in_progress" });
  assert.equal(
    await checksPassed(api(checkFacts({ runs: [run(), newer] })), identity, checks),
    false,
  );
  await assert.rejects(
    checksPassed(
      api(checkFacts({ runs: [run(), { ...newer, conclusion: "failure", status: "completed" }] })),
      identity,
      checks,
    ),
    /Newest required/u,
  );
});

test("required jobs bind to the verified workflow, exact commit and GitHub Actions suite", async () => {
  const facts = checkFacts();
  const check = facts.get("check-runs/52");
  facts.set("check-runs/52", { ...check, app: { slug: "other-app" } });
  await assert.rejects(checksPassed(api(facts), identity, checks), /GitHub Actions/u);
  facts.set("check-runs/52", { ...check, check_suite: { id: 99 } });
  await assert.rejects(checksPassed(api(facts), identity, checks), /GitHub Actions/u);
  assert.throws(
    () => requiredChecks('[{"workflow":"delivery-artifact.yml","jobs":["Deploy to Cloudflare"]}]'),
    /independent/u,
  );
});

test("a successful required job can survive a same-run partial retry", async () => {
  const facts = checkFacts({ runs: [run({ run_attempt: 2 })] });
  const earlier = facts.get("actions/runs/72/attempts/1/jobs?per_page=100");
  facts.set("actions/runs/72/attempts/2/jobs?per_page=100", {
    jobs: earlier.jobs.filter((job) => job.name === "Test"),
    total_count: 1,
  });
  assert.equal(await checksPassed(api(facts), identity, checks), true);
});

test("only Test can skip, and only on the same bounded docs-only push diff", async () => {
  const facts = checkFacts({ conclusion: "skipped" });
  assert.equal(await checksPassed(api(facts), identity, checks), true);
  await assert.rejects(
    checksPassed(api(facts), { ...identity, forced: "true" }, checks),
    /Required GitHub job/u,
  );
  const rename = [{ filename: "docs/new.md", previous_filename: "src/old.ts" }];
  await assert.rejects(
    checksPassed(api(checkFacts({ conclusion: "skipped", files: rename })), identity, checks),
    /Required GitHub job/u,
  );
});

function buildFixture(t, config = {}) {
  const root = mkdtempSync(join(tmpdir(), "delivery-output-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, "dist/.worker"), { recursive: true });
  writeFileSync(join(root, "dist/.assetsignore"), ".worker/\n");
  writeFileSync(join(root, "dist/.game-kit"), "hidden asset");
  writeFileSync(join(root, "dist/.worker/index.mjs"), "export default { fetch() {} };\n");
  writeFileSync(
    join(root, "wrangler.jsonc"),
    "// source configuration\n" +
      JSON.stringify({
        account_id: "a".repeat(32),
        assets: { directory: "./dist" },
        name: "game",
        ...config,
      }),
  );
  return root;
}

const inputs = { config: "wrangler.jsonc", output: "dist" };
const producing = { ...identity, buildAttempt: 2 };

test("the three source paths preserve hidden assets and prepare moves validated bytes", async (t) => {
  const root = buildFixture(t, { main: "./dist/.worker/index.mjs" });
  const input = join(root, "dist");
  const inode = statSync(input).ino;
  assert.deepEqual(pack(root, identity, inputs), [
    input,
    join(root, "wrangler.jsonc"),
    join(root, "delivery-kit-manifest.json"),
  ]);
  const cwd = join(root, "protected");
  await prepare(root, cwd, producing, inputs);
  assert.equal(statSync(join(cwd, "assets")).ino, inode);
  for (const file of [".assetsignore", ".game-kit", ".worker/index.mjs"]) {
    assert.equal(existsSync(join(cwd, "assets", file)), true);
  }
  const config = JSON.parse(readFileSync(join(cwd, "wrangler.json"), "utf8"));
  assert.equal(config.main, "assets/.worker/index.mjs");
  assert.equal(config.assets.directory, "./assets");
  assert.equal(existsSync(input), false);
});

test("accepts an assets-only config without inventing a Worker entry", async (t) => {
  const root = buildFixture(t);
  const cwd = join(root, "protected");
  rmSync(join(root, "dist/.worker"), { recursive: true });
  pack(root, identity, inputs);
  await prepare(root, cwd, producing, inputs);
  const config = JSON.parse(readFileSync(join(cwd, "wrangler.json"), "utf8"));
  assert.equal(config.main, undefined);
  assert.equal(config.assets.directory, "./assets");
});

test("protected preparation rejects executable config and paths outside the build", async (t) => {
  for (const config of [
    { build: { command: "throw" } },
    { containers: [] },
    { assets: { directory: "../outside" } },
    { main: "./outside.js" },
  ]) {
    const root = buildFixture(t, config);
    const cwd = join(root, "protected");
    pack(root, identity, inputs);
    await assert.rejects(prepare(root, cwd, producing, inputs), /config|path|entry/u);
    assert.equal(existsSync(cwd), false);
  }
});

test("rejects reserved and duplicate keys during JSONC decoding", async (t) => {
  for (const key of ['"__proto__":{},', '"name":"first",']) {
    const root = buildFixture(t);
    const config = join(root, "wrangler.jsonc");
    writeFileSync(config, readFileSync(config, "utf8").replace("{", "{" + key));
    pack(root, identity, inputs);
    await assert.rejects(prepare(root, join(root, "protected"), producing, inputs), /reserved/u);
  }
});

test("links, alternate config metadata and unmatched attempts fail before prepare", async (t) => {
  const root = buildFixture(t);
  const cwd = join(root, "protected");
  const link = join(root, "dist/link");
  symlinkSync("../wrangler.jsonc", link);
  assert.throws(() => pack(root, identity, inputs), /regular/u);
  rmSync(link);
  pack(root, identity, inputs);
  await assert.rejects(prepare(root, cwd, { ...producing, buildAttempt: 1 }, inputs), /attempt/u);
  mkdirSync(join(root, ".wrangler"));
  await assert.rejects(prepare(root, cwd, producing, inputs), /Unexpected files/u);
  assert.equal(existsSync(cwd), false);
});
