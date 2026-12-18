import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  buildOutput,
  cfDeploy,
  checksPassed,
  defaultBranch,
  pack,
  preflightRequiredChecks,
  prepare,
  requiredChecks,
  requiredNames,
  runCf,
  verifyAdmission,
  verifyArtifact,
} from "./workflow.mjs";

const sha = "a".repeat(40);
const before = "b".repeat(40);
const callableCommit = "c".repeat(40);
const repo = "org/game";
const callerPath = ".github/workflows/delivery-artifact.yml";
const callablePath = ".github/workflows/cloudflare-delivery.yml";
const workflowPath = ".github/workflows/test.yml";
const manifestName = "delivery-kit-manifest.json";
const identity = {
  actor: "9",
  actorId: 9,
  attempt: 2,
  before,
  branch: "main",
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

test("checks actor, reusable workflow commit, the branch head and the lightweight marker", async () => {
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
  await assert.rejects(verifyAdmission(api(facts), identity), /no longer the head of main/u);
});

test("admission follows the repository's default branch", async () => {
  assert.equal(await defaultBranch(api(new Map([["", { default_branch: "trunk" }]]))), "trunk");
  for (const branch of [undefined, "", "../main", "-x"]) {
    await assert.rejects(
      defaultBranch(api(new Map([["", { default_branch: branch }]]))),
      /default branch/u,
    );
  }
  const marker = "tags/delivery-kit-admitted/" + sha;
  const trunk = {
    ...identity,
    branch: "trunk",
    callerRef: repo + "/" + callerPath + "@refs/heads/trunk",
    ref: "refs/heads/trunk",
  };
  const caller = { id: 70, path: callerPath, run_attempt: 2, workflow_id: 6 };
  const facts = new Map([
    ["actions/runs/70", run({ ...caller, head_branch: "trunk" })],
    ["actions/workflows/delivery-artifact.yml", { id: 6, path: callerPath }],
    ["git/ref/heads/trunk", ref("heads/trunk")],
    ["git/ref/" + marker, ref(marker)],
  ]);
  await verifyAdmission(api(facts), trunk);
  // A push to another branch, or a run of it, is not the delivered branch.
  await assert.rejects(
    verifyAdmission(api(facts), { ...trunk, ref: "refs/heads/main" }),
    /default-branch push/u,
  );
  facts.set("actions/runs/70", run(caller));
  await assert.rejects(verifyAdmission(api(facts), trunk), /workflow and actor/u);
});

test("the hosted build preflights after admission and before build setup", () => {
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
  const admit = build.steps.findIndex(({ run }) => run?.endsWith("workflow.mjs admit"));
  const preflight = build.steps.findIndex(({ run }) => run?.endsWith("workflow.mjs preflight"));
  const docker = build.steps.findIndex(({ uses }) => uses?.endsWith("/setup-delivery-docker"));
  const compile = build.steps.findIndex(({ name }) => name === "Build the admitted commit");
  assert.ok(admit >= 0 && admit < preflight && preflight < docker && docker < compile);
  assert.deepEqual(build.steps[preflight].env, { GH_TOKEN: "${{ github.token }}" });
  assert.deepEqual(build.permissions, { contents: "read", actions: "read" });
  assert.ok(deploy.steps.some(({ run }) => run?.endsWith("workflow.mjs checks")));
  assert.equal(deploy.if, undefined);
});

test("package CI and reusable build resolve one pinned Docker composite from their checkouts", () => {
  const readYaml = (relativePath) =>
    parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
  const checkoutAction = /^actions\/checkout@/u;
  const path = ".github/actions/setup-delivery-docker";
  const ci = readYaml("../workflows/ci.yml");
  assert.ok(Object.hasOwn(ci.on, "pull_request"));
  assert.equal(ci.jobs["hosted-producer"].uses, "./" + callablePath);
  const pkg = ci.jobs.package.steps;
  const packageSetup = pkg.findIndex(({ uses }) => uses === "./" + path);
  assert.ok(packageSetup > 0 && checkoutAction.test(pkg[0].uses));
  assert.match(pkg[packageSetup + 1].run, /docker build --network none --resource memory=512m/u);

  const build = readYaml("../workflows/cloudflare-delivery.yml").jobs.build.steps;
  const checkout = build[0];
  assert.match(checkout.uses, checkoutAction);
  assert.equal(checkout.with.repository, "${{ job.workflow_repository }}");
  assert.equal(checkout.with.ref, "${{ job.workflow_sha }}");
  assert.ok(checkout.with["sparse-checkout"].split("\n").includes(path));
  assert.ok(build.some(({ uses }) => uses === "./" + checkout.with.path + "/" + path));

  const { runs } = readYaml("../actions/setup-delivery-docker/action.yml");
  assert.equal(runs.using, "composite");
  assert.deepEqual(
    runs.steps.map(({ uses, with: options }) => [uses, options]),
    [
      [
        "docker/setup-docker-action@3f1ab1ab0e29231562e4db4ca600c1a49653bac6",
        { version: "v29.10.2" },
      ],
      [
        "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069",
        { version: "v0.39.1", driver: "docker" },
      ],
    ],
  );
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

const names = ["Changes", "Lint", "Test"];
const checks = [{ workflow: "test.yml", jobs: names }];
const runsQuery = "runs?branch=main&event=push&head_sha=" + sha + "&per_page=100";
const workflowRuns = "actions/workflows/8/" + runsQuery;
const repositoryRuns = "actions/" + runsQuery;

function checkFacts({
  conclusion = "success",
  files = [{ filename: "docs/example.md" }],
  runs = [run()],
} = {}) {
  const facts = new Map([
    ["actions/workflows/test.yml", { id: 8, path: workflowPath }],
    [workflowRuns, { total_count: runs.length, workflow_runs: runs }],
    [repositoryRuns, { total_count: runs.length, workflow_runs: runs }],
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

const configQuery = "contents/delivery-kit.json?ref=" + sha;
const workflowSourceQuery = "contents/" + workflowPath + "?ref=" + sha;
const firstAttemptQuery = "actions/runs/72/attempts/1/jobs?per_page=100";

function deliveryConfigFile(value) {
  const config = JSON.stringify(value);
  return {
    type: "file",
    path: "delivery-kit.json",
    encoding: "base64",
    content: Buffer.from(config).toString("base64"),
    size: Buffer.byteLength(config),
  };
}

function requiredNamesFile(requiredNames) {
  return deliveryConfigFile({ ci: { requiredNames } });
}

test("reads the admitted commit's explicit, distinct ci.requiredNames", async () => {
  const read = (config) =>
    requiredNames(api(new Map([[configQuery, deliveryConfigFile(config)]])), sha);
  assert.deepEqual(await read({ ci: { requiredNames: ["Lint", "Test"] } }), ["Lint", "Test"]);
  for (const config of [
    { profile: "standard-ci" },
    { ci: null },
    { ci: { requiredNames: null } },
    { ci: { requiredNames: [] } },
    { ci: { requiredNames: ["Test", "Test"] } },
    { ci: { requiredNames: [" Test"] } },
    {},
  ]) {
    await assert.rejects(read(config), /must list distinct ci.requiredNames/u);
  }
});

function job(name, runId = 72) {
  return { conclusion: "success", head_sha: sha, name, run_id: runId, status: "completed" };
}

function discoveryFacts(runs, jobs) {
  const facts = new Map([[repositoryRuns, { total_count: runs.length, workflow_runs: runs }]]);
  for (const [runId, names] of Object.entries(jobs)) {
    const listed = names.map((name) => job(name, Number(runId)));
    facts.set("actions/runs/" + runId + "/attempts/1/jobs?per_page=100", {
      jobs: listed,
      total_count: listed.length,
    });
  }
  return facts;
}

const attributions = run({
  id: 80,
  path: ".github/workflows/ai-attributions.yml",
  run_number: 5,
  workflow_id: 9,
});
const caller = run({ id: 90, path: callerPath + "@refs/heads/main", workflow_id: 10 });

test("each required name maps to the one workflow whose newest exact-commit run holds it", async () => {
  const older = run({ id: 71, run_number: 2 });
  const facts = discoveryFacts([older, run(), attributions, caller], {
    71: ["Old"],
    72: names,
    80: ["AI attributions"],
  });
  assert.deepEqual(
    await requiredChecks(api(facts), identity, ["AI attributions", ...names, "Old", "Missing"]),
    {
      checks: [
        { workflow: "ai-attributions.yml", jobs: ["AI attributions"] },
        { workflow: "test.yml", jobs: names },
      ],
      missing: ["Old", "Missing"],
    },
  );
  const twice = discoveryFacts([run(), attributions], { 72: names, 80: ["Lint"] });
  await assert.rejects(
    requiredChecks(api(twice), identity, names),
    /"Lint" is a job of both ai-attributions.yml and test.yml/u,
  );
  const foreign = discoveryFacts([run({ head_sha: before })], { 72: names });
  await assert.rejects(requiredChecks(api(foreign), identity, names), /ambiguous/u);
});

test("an attempt with more than 100 jobs is read page by page and must add up", async () => {
  const query = "actions/runs/80/attempts/1/jobs?per_page=100";
  const many = Array.from({ length: 249 }, (_, index) => job("Matrix " + index, 80));
  many.push(job("AI attributions", 80));
  const paged = (pages, total = many.length) => {
    const facts = discoveryFacts([run(), attributions], { 72: names });
    pages.forEach((jobs, index) => {
      facts.set(index === 0 ? query : query + "&page=" + (index + 1), { jobs, total_count: total });
    });
    return facts;
  };
  const required = ["AI attributions", ...names];
  const pages = [many.slice(0, 100), many.slice(100, 200), many.slice(200)];
  assert.deepEqual(await requiredChecks(api(paged(pages)), identity, required), {
    checks: [
      { workflow: "ai-attributions.yml", jobs: ["AI attributions"] },
      { workflow: "test.yml", jobs: names },
    ],
    missing: [],
  });
  for (const facts of [
    paged([pages[0], pages[1].slice(1), pages[2]]),
    paged([pages[0], pages[1], []]),
    paged(pages, 251),
    paged(pages).set(query + "&page=2", { jobs: pages[1], total_count: 251 }),
    paged([pages[0]], 1001),
  ]) {
    await assert.rejects(
      requiredChecks(api(facts), identity, required),
      /Incomplete GitHub response for jobs/u,
    );
  }
});

function preflightFacts(options) {
  const facts = checkFacts(options);
  facts.set(configQuery, requiredNamesFile(names));
  facts.set(workflowSourceQuery, { type: "file", path: workflowPath });
  return facts;
}

test("producer rejects a missing config and the wrong exact-commit workflow file", async () => {
  const facts = preflightFacts();
  facts.set(configQuery, deliveryConfigFile({ profile: "standard-ci" }));
  await assert.rejects(preflightRequiredChecks(api(facts), identity), /ci.requiredNames/u);
  facts.set(configQuery, requiredNamesFile(names));
  facts.set(workflowSourceQuery, { type: "dir", path: workflowPath });
  await assert.rejects(preflightRequiredChecks(api(facts), identity), /workflow file/u);
});

test("producer validates stable completed job names without checking conclusions or check suites", async () => {
  const facts = preflightFacts({ conclusion: "skipped" });
  for (const path of facts.keys()) {
    if (path.startsWith("check-runs/") || path.startsWith("compare/")) {
      facts.delete(path);
    }
  }
  assert.deepEqual(await preflightRequiredChecks(api(facts), identity), []);
  const { jobs } = facts.get(firstAttemptQuery);
  facts.set(firstAttemptQuery, {
    jobs: jobs.map((job) => (job.name === "Test" ? { ...job, name: "Typo" } : job)),
    total_count: jobs.length,
  });
  // No run holds Test yet, so its validation waits for the protected deploy.
  assert.deepEqual(await preflightRequiredChecks(api(facts), identity), ["Test"]);
  facts.set(firstAttemptQuery, { jobs: [...jobs, jobs[2]], total_count: jobs.length + 1 });
  await assert.rejects(
    preflightRequiredChecks(api(facts), identity),
    /missing or ambiguous.*"Test"/u,
  );
});

test("producer defers runs and jobs still being created", async () => {
  for (const runs of [[], [run({ status: "in_progress" })], [run({ conclusion: "failure" })]]) {
    const facts = preflightFacts({ runs });
    assert.deepEqual(await preflightRequiredChecks(api(facts), identity), names);
  }
  const facts = preflightFacts();
  facts.set(firstAttemptQuery, { jobs: [], total_count: 0 });
  assert.deepEqual(await preflightRequiredChecks(api(facts), identity), names);
  facts.set(firstAttemptQuery, preflightFacts().get(firstAttemptQuery));
  const get = async (url) => {
    if (url === "actions/workflows/test.yml") {
      throw Object.assign(new Error("Workflow registration is not visible yet"), { status: 404 });
    }
    return api(facts)(url);
  };
  assert.deepEqual(await preflightRequiredChecks(get, identity), names);
});

test("producer folds names within a partial retry and defers if the run changes during probing", async () => {
  const facts = preflightFacts({ runs: [run({ run_attempt: 2 })] });
  const { jobs } = facts.get(firstAttemptQuery);
  const retryQuery = "actions/runs/72/attempts/2/jobs?per_page=100";
  facts.set(retryQuery, { jobs: [jobs[2]], total_count: 1 });
  facts.set(firstAttemptQuery, { jobs: jobs.slice(0, 2), total_count: 2 });
  assert.deepEqual(await preflightRequiredChecks(api(facts), identity), []);

  facts.set(retryQuery, { jobs: [{ ...jobs[2], name: "Typo" }], total_count: 1 });
  const get = async (url) => {
    if (url === retryQuery) {
      const retry = run({ run_attempt: 3, status: "in_progress" });
      facts.set(workflowRuns, { total_count: 1, workflow_runs: [retry] });
    }
    return api(facts)(url);
  };
  assert.deepEqual(await preflightRequiredChecks(get, identity), names);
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

test("a required job can skip only on the same bounded docs-only push diff", async () => {
  const facts = checkFacts({ conclusion: "skipped" });
  assert.equal(await checksPassed(api(facts), identity, checks), true);
  const testOnly = [{ workflow: "test.yml", jobs: ["Test"] }];
  assert.equal(await checksPassed(api(facts), identity, testOnly), true);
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

const accountId = "0123456789abcdef0123456789abcdef";
const outputPath = "pages/.cloudflare/output/v1";
const inputs = { output: outputPath, worker: "game" };
const producing = { ...identity, buildAttempt: 2 };

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value));
}

function editJson(path, edit) {
  writeJson(path, edit(JSON.parse(readFileSync(path, "utf8"))));
}

// Mirrors the Build Output layouts that @cloudflare/vite-plugin writes for the games.
function buildFixture(t, { worker = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "delivery-output-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const output = join(root, outputPath);
  const defaultWorker = join(output, "workers/default");
  mkdirSync(join(defaultWorker, "assets/images"), { recursive: true });
  writeFileSync(join(defaultWorker, "assets/index.html"), "<!doctype html>\n");
  writeFileSync(join(defaultWorker, "assets/.game-kit"), "hidden asset");
  writeFileSync(join(defaultWorker, "assets/images/tile.png"), "png");
  writeJson(join(output, "config.json"), {
    producer: { name: "@cloudflare/vite-plugin", version: "2.0.1" },
    settings: { accountId },
    buildContext: { isPreview: false, mode: "production" },
  });
  const config = {
    name: "game",
    compatibilityDate: "2026-11-10",
    domains: ["game.example.com"],
    observability: { enabled: true, logs: { enabled: true }, traces: { enabled: true } },
    workersDev: false,
    previewUrls: false,
  };
  if (worker) {
    mkdirSync(join(defaultWorker, "bundle"));
    writeFileSync(join(defaultWorker, "bundle/index.js"), "export default { fetch() {} };\n");
    config.env = { ASSETS: { type: "assets" } };
    config.manifest = { type: "partial", mainModule: "index.js", modules: {} };
  }
  writeJson(join(defaultWorker, "worker.config.json"), config);
  return { output, root, rootConfig: join(output, "config.json"), worker: defaultWorker };
}

test("an assets-only Build Output packs and stages alone with its hidden assets", (t) => {
  const { output, root } = buildFixture(t);
  const inode = statSync(output).ino;
  assert.deepEqual(pack(root, identity, inputs), [output, join(root, manifestName)]);
  const cwd = join(root, "protected");
  prepare(root, cwd, producing, inputs);
  const staged = join(cwd, ".cloudflare/output/v1");
  assert.equal(statSync(staged).ino, inode);
  assert.deepEqual(readdirSync(cwd), [".cloudflare"]);
  assert.deepEqual(readdirSync(join(cwd, ".cloudflare")), ["output"]);
  assert.deepEqual(readdirSync(join(cwd, ".cloudflare/output")), ["v1"]);
  assert.equal(existsSync(join(staged, "workers/default/assets/.game-kit")), true);
  assert.equal(existsSync(output), false);
});

test("a Worker with an ASSETS binding and a partial manifest is accepted", (t) => {
  const { root, worker } = buildFixture(t, { worker: true });
  writeFileSync(join(worker, "bundle/index.js.map"), "{}");
  pack(root, identity, inputs);
  prepare(root, join(root, "protected"), producing, inputs);
  const complete = buildFixture(t, { worker: true });
  editJson(join(complete.worker, "worker.config.json"), (config) => ({
    ...config,
    manifest: {
      type: "complete",
      mainModule: "index.js",
      modules: { "index.js": { type: "esm" } },
    },
  }));
  buildOutput(complete.output, "game");
});

const rejections = [
  [
    "an unknown config.json key",
    (f) => editJson(f.rootConfig, (c) => ({ ...c, extra: 1 })),
    /config\.json keys/u,
  ],
  [
    "a preview build",
    (f) => editJson(f.rootConfig, (c) => ({ ...c, buildContext: { isPreview: true } })),
    /production build/u,
  ],
  [
    "a non-production mode",
    (f) =>
      editJson(f.rootConfig, (c) => ({
        ...c,
        buildContext: { isPreview: false, mode: "staging" },
      })),
    /production build/u,
  ],
  [
    "a missing accountId",
    (f) => editJson(f.rootConfig, (c) => ({ ...c, settings: {} })),
    /accountId/u,
  ],
  [
    "an invalid accountId",
    (f) =>
      editJson(f.rootConfig, (c) => ({ ...c, settings: { accountId: accountId.toUpperCase() } })),
    /accountId/u,
  ],
  [
    "another compliance region",
    (f) =>
      editJson(f.rootConfig, (c) => ({
        ...c,
        settings: { accountId, complianceRegion: "fedramp-high" },
      })),
    /accountId/u,
  ],
  [
    "an unknown Worker config key",
    (f) => editJson(join(f.worker, "worker.config.json"), (c) => ({ ...c, exports: {} })),
    /Worker config keys/u,
  ],
  [
    "a Worker named after the Vite root",
    (f) => editJson(join(f.worker, "worker.config.json"), (c) => ({ ...c, name: "pages" })),
    /Worker name must be game/u,
  ],
  [
    "another binding type",
    (f) =>
      editJson(join(f.worker, "worker.config.json"), (c) => ({
        ...c,
        env: { ASSETS: { type: "assets" }, KV: { type: "kv" } },
      })),
    /Only assets bindings/u,
  ],
  [
    "a mainModule outside bundle/",
    (f) =>
      editJson(join(f.worker, "worker.config.json"), (c) => ({
        ...c,
        manifest: { ...c.manifest, mainModule: "../assets/index.js" },
      })),
    /mainModule/u,
  ],
  [
    "a manifest module that is not in bundle/",
    (f) =>
      editJson(join(f.worker, "worker.config.json"), (c) => ({
        ...c,
        manifest: { ...c.manifest, modules: { "extra.wasm": { type: "wasm" } } },
      })),
    /manifest modules/u,
  ],
  [
    "a non-module bundle file",
    (f) => writeFileSync(join(f.worker, "bundle/data.wasm"), "x"),
    /only ES modules/u,
  ],
  [
    "a bundle without a manifest",
    (f) =>
      editJson(join(f.worker, "worker.config.json"), (c) => {
        delete c.manifest;
        return c;
      }),
    /appear together/u,
  ],
  [
    "a symlink",
    (f) => symlinkSync("../worker.config.json", join(f.worker, "assets/link")),
    /regular/u,
  ],
  [
    "a .env file in the assets",
    (f) => writeFileSync(join(f.worker, "assets/.env"), "X=1"),
    /unsupported files/u,
  ],
  [
    "a .env file beside the configs",
    (f) => writeFileSync(join(f.output, ".env.production"), "X=1"),
    /Unexpected Build Output entries/u,
  ],
  [
    "an unexpected top-level entry",
    (f) => mkdirSync(join(f.output, "containers")),
    /Unexpected Build Output entries/u,
  ],
  [
    "a second Worker",
    (f) => mkdirSync(join(f.output, "workers/other")),
    /Unexpected Build Output entries/u,
  ],
];

for (const [name, mutate, message] of rejections) {
  test("the build rejects " + name, (t) => {
    const fixture = buildFixture(t, { worker: true });
    mutate(fixture);
    assert.throws(() => pack(fixture.root, identity, inputs), message);
    assert.equal(existsSync(join(fixture.root, manifestName)), false);
  });
}

test("the protected job re-validates the artifact before staging it", (t) => {
  for (const [, mutate, message] of rejections.filter(([name]) =>
    /\.env|named after/u.test(name),
  )) {
    const fixture = buildFixture(t, { worker: true });
    pack(fixture.root, identity, inputs);
    mutate(fixture);
    const cwd = join(fixture.root, "protected");
    assert.throws(() => prepare(fixture.root, cwd, producing, inputs), message);
    assert.equal(existsSync(cwd), false);
  }
  assert.throws(() => buildOutput(buildFixture(t).output, "Game"), /worker_name/u);
});

test("unexpected artifact files and unmatched attempts fail before staging", (t) => {
  const { root } = buildFixture(t);
  const cwd = join(root, "protected");
  pack(root, identity, inputs);
  assert.throws(() => prepare(root, cwd, { ...producing, buildAttempt: 1 }, inputs), /attempt/u);
  writeFileSync(join(root, "pages/.env"), "X=1");
  assert.throws(() => prepare(root, cwd, producing, inputs), /Unexpected files/u);
  assert.equal(existsSync(cwd), false);
});

const forbiddenFlags =
  /^--(?:force|temporary-account|worker|secrets-file|dispatch-namespace)\b|^-f$/u;

test("cf deploys the prebuilt output with an allowlisted environment and no override flags", () => {
  const env = {
    CLOUDFLARE_ACCESS_CLIENT_ID: "access",
    CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
    CLOUDFLARE_API_TOKEN: "token",
    CLOUDFLARE_CI_MATCH_WORKER_TAG: "tag",
    CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: "other",
    CLOUDFLARE_ZONE_ID: "zone",
    GITHUB_SHA: sha,
    PATH: "/usr/bin",
    WRANGLER_API_ENVIRONMENT: "staging",
  };
  const deploy = cfDeploy(env, { dryRun: false, home: "/tmp/home" });
  assert.match(deploy.args[0], /\/node_modules\/cf\/bin\/cf$/u);
  assert.deepEqual(deploy.args.slice(1), [
    "deploy",
    "--prebuilt",
    "--provision=false",
    "--tag",
    sha,
    "--message",
    "Delivery Kit " + sha.slice(0, 12),
  ]);
  assert.deepEqual(deploy.env, {
    CF_SEND_TELEMETRY: "false",
    CLOUDFLARE_API_TOKEN: "token",
    HOME: "/tmp/home",
    PATH: "/usr/bin",
  });
  const dryRun = cfDeploy(env, { dryRun: true, home: "/tmp/home" });
  assert.deepEqual(dryRun.args, [...deploy.args, "--dry-run"]);
  assert.deepEqual(Object.keys(dryRun.env).sort(), ["CF_SEND_TELEMETRY", "HOME", "PATH"]);
  for (const arg of dryRun.args) {
    assert.doesNotMatch(arg, forbiddenFlags);
  }
  assert.throws(
    () => cfDeploy({ ...env, CLOUDFLARE_API_TOKEN: "" }, { dryRun: false, home: "/tmp/home" }),
    /empty/u,
  );
});

test("callers name the Build Output and Worker, and only the deploy step holds the token", () => {
  const read = (path) => parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const workflow = read("../workflows/cloudflare-delivery.yml");
  const { inputs: declared } = workflow.on.workflow_call;
  assert.deepEqual(Object.keys(declared).sort(), [
    "admission_actor_id",
    "build_command",
    "build_output",
    "worker_name",
  ]);
  assert.equal(declared.build_output.default, ".cloudflare/output/v1");
  assert.equal(declared.worker_name.required, true);
  const caller = read("../../examples/cloudflare-delivery/.github/workflows/delivery-artifact.yml");
  const selfTest = read("../workflows/ci.yml").jobs["hosted-producer"];
  for (const job of [caller.jobs["protected-delivery"], selfTest]) {
    assert.match(job.with.worker_name, /^[a-z0-9-]+$/u);
  }
  const { build, deploy } = workflow.jobs;
  const pack = build.steps.find(({ id }) => id === "pack");
  assert.deepEqual(pack.env, {
    BUILD_OUTPUT: "${{ inputs.build_output }}",
    WORKER_NAME: "${{ inputs.worker_name }}",
  });
  const runs = deploy.steps.map(({ run }) => run ?? "");
  const stage = runs.findIndex((run) => run.endsWith("workflow.mjs prepare"));
  const dryRun = runs.findIndex((run) => run.endsWith("workflow.mjs dry-run"));
  const checks = runs.findIndex((run) => run.endsWith("workflow.mjs checks"));
  assert.ok(stage >= 0 && stage < dryRun && dryRun < checks && checks < runs.length - 1);
  assert.equal(deploy.steps[dryRun].env, undefined);
  assert.match(runs.at(-1), /workflow\.mjs" deploy\n$/u);
  assert.doesNotMatch(JSON.stringify(workflow), /wrangler/iu);
});

test("the pinned cf accepts the staged output and ignores inherited overrides", (t) => {
  for (const worker of [false, true]) {
    const { root } = buildFixture(t, { worker });
    const cwd = join(root, "protected");
    pack(root, identity, inputs);
    prepare(root, cwd, producing, inputs);
    const env = {
      CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
      CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: "other",
      GITHUB_SHA: sha,
      PATH: process.env.PATH,
      RUNNER_TEMP: root,
    };
    const result = runCf(env, cwd, { dryRun: true, output: "pipe" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /--dry-run: exiting now/u);
    assert.doesNotMatch(result.stderr, /other|0{32}/u);
    writeFileSync(join(cwd, ".env"), "X=1");
    assert.throws(() => runCf(env, cwd, { dryRun: true, output: "pipe" }), /only the staged/u);
  }
});
