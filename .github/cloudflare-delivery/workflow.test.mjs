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
  admissionOrSupersession,
  buildOutput,
  cfDeploy,
  defaultBranch,
  pack,
  prepare,
  pushRunsPassed,
  pushRunsState,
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
  assert.equal(deploy.if, "${{ needs.build.outputs.superseded == '' }}");
});

test("a superseded delivery skips the rest of its job, the deploy job and the deploy step", () => {
  const { build, deploy } = parse(
    readFileSync(new URL("../workflows/cloudflare-delivery.yml", import.meta.url), "utf8"),
  ).jobs;
  const gate = "${{ env.DELIVERY_SUPERSEDED == '' }}";
  assert.equal(
    build.outputs.superseded,
    "${{ steps.admission.outputs.superseded || steps.preflight.outputs.superseded }}",
  );
  for (const steps of [build.steps, deploy.steps]) {
    const admission = steps.findIndex(({ id }) => id === "admission");
    assert.ok(admission > 0 && steps[admission].run.endsWith("workflow.mjs admit"));
    assert.ok(steps.slice(0, admission + 1).every((step) => step.if === undefined));
    const gated = steps.slice(admission + 1, -1);
    assert.ok(gated.length > 0 && gated.every((step) => step.if === gate));
  }
  assert.equal(build.steps.at(-1).if, gate);
  const checks = deploy.steps.find(({ id }) => id === "checks");
  assert.ok(checks.run.endsWith("workflow.mjs checks"));
  // Only an explicit pass of the checks runs the credential-bearing step.
  assert.equal(deploy.steps.at(-1).name, "Deploy the validated Build Output");
  assert.equal(deploy.steps.at(-1).if, "${{ steps.checks.outputs.state == 'passed' }}");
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

const runsQuery = "runs?branch=main&event=push&head_sha=" + sha + "&per_page=100";
const repositoryRuns = "actions/" + runsQuery;
const created = Date.parse("2026-01-01T00:00:00Z");
const later = created + 10 * 60_000;
const caller = run({
  created_at: new Date(created).toISOString(),
  id: 70,
  path: callerPath + "@refs/heads/main",
  workflow_id: 10,
});
const attributions = run({
  check_suite_id: 33,
  id: 80,
  path: ".github/workflows/ai-attributions.yml",
  run_number: 5,
  workflow_id: 9,
});
let nextCheck = 100;

function job(name, { conclusion = "success", runId = 72, status = "completed" } = {}) {
  const id = nextCheck++;
  return {
    check_run_url: "https://api.example.invalid/check-runs/" + id,
    conclusion,
    head_sha: sha,
    name,
    run_id: runId,
    status,
  };
}

function jobsQuery(runId, attempt = 1) {
  return "actions/runs/" + runId + "/attempts/" + attempt + "/jobs?per_page=100";
}

/** Runs, and each listed attempt's jobs by "<run>" or "<run>/<attempt>", with their checks. */
function pushFacts(runs, attempts = {}) {
  const facts = new Map([[repositoryRuns, { total_count: runs.length, workflow_runs: runs }]]);
  for (const [key, jobs] of Object.entries(attempts)) {
    const [runId, attempt] = key.split("/").map(Number);
    const suite = runs.find(({ id }) => id === runId)?.check_suite_id;
    facts.set(jobsQuery(runId, attempt), { jobs, total_count: jobs.length });
    for (const { check_run_url: url, conclusion, name, status } of jobs) {
      const id = Number(url.split("/").at(-1));
      facts.set("check-runs/" + id, {
        app: { slug: "github-actions" },
        check_suite: { id: suite },
        conclusion,
        head_sha: sha,
        id,
        name,
        status,
      });
    }
  }
  return facts;
}

function greenFacts(overrides = {}) {
  return pushFacts(
    [run({ id: 71, run_number: 2, conclusion: "failure" }), run(), attributions, caller],
    {
      72: [job("Lint"), job("Test", { conclusion: "skipped" })],
      80: [job("AI attributions", { runId: 80 })],
      ...overrides,
    },
  );
}

test("every other newest push run must pass with each job passed or skipped", async () => {
  // The caller's own run and the older failed test.yml run have no job lookups to make.
  const facts = greenFacts();
  assert.deepEqual((await pushRunsPassed(api(facts), identity, later)).waiting, []);
  const unchecked = new Map([...facts].filter(([path]) => !path.startsWith("check-runs/")));
  assert.equal((await pushRunsState(api(unchecked), identity, later)).passed, true);

  const failedJob = greenFacts({
    80: [job("AI attributions", { conclusion: "failure", runId: 80 })],
  });
  for (const check of [pushRunsState, pushRunsPassed]) {
    await assert.rejects(
      check(api(failedJob), identity, later),
      /ai-attributions.yml \/ AI attributions did not pass: failure/u,
    );
  }
  const cancelled = greenFacts({ 80: [job("Tidy", { conclusion: "cancelled", runId: 80 })] });
  await assert.rejects(pushRunsState(api(cancelled), identity, later), /Tidy did not pass/u);
  const failedRun = pushFacts([run(), { ...attributions, conclusion: "startup_failure" }], {
    72: [job("Test")],
  });
  await assert.rejects(
    pushRunsState(api(failedRun), identity, later),
    /ai-attributions.yml concluded startup_failure/u,
  );
});

test("queued and running push runs are waited for, newest run first", async () => {
  const running = { ...attributions, conclusion: null, status: "in_progress" };
  const facts = pushFacts([run(), running, caller], { 72: [job("Test")] });
  const { passed, waiting } = await pushRunsPassed(api(facts), identity, later);
  assert.deepEqual({ passed, waiting }, { passed: false, waiting: ["ai-attributions.yml"] });
  const newer = run({ conclusion: null, id: 73, run_number: 4, status: "queued" });
  const superseded = pushFacts([run(), newer], {});
  assert.deepEqual((await pushRunsState(api(superseded), identity, later)).waiting, ["test.yml"]);
});

const laterSha = "e".repeat(40);
const testRuns = "actions/workflows/8/runs?branch=main&event=push&per_page=100";
const comparison = "compare/" + sha + "..." + laterSha + "?per_page=1";

/** The admitted commit's test.yml run cancelled, a newer test.yml run, and their comparison. */
function cancelledFacts({
  compare = "ahead",
  conclusion = "cancelled",
  jobs = [job("Test", { conclusion: "cancelled" })],
  newer = {},
} = {}) {
  const facts = pushFacts([run({ conclusion }), caller], { 72: jobs });
  const next = run({
    conclusion: null,
    head_sha: laterSha,
    id: 90,
    run_number: 4,
    status: "queued",
    ...newer,
  });
  facts.set(testRuns, { total_count: 2, workflow_runs: [next, run({ conclusion })] });
  if (compare !== null) {
    facts.set(comparison, { behind_by: 0, merge_base_commit: { sha }, status: compare });
  }
  return facts;
}

test("a push run that a later push cancelled supersedes the delivery", async () => {
  for (const check of [pushRunsState, pushRunsPassed]) {
    const state = await check(api(cancelledFacts()), identity, later);
    assert.deepEqual([state.passed, state.superseded], [false, laterSha]);
  }
  // A run that its cancelled jobs failed is superseded too.
  const failedByCancel = cancelledFacts({
    conclusion: "failure",
    jobs: [job("Lint"), job("Test", { conclusion: "cancelled" })],
  });
  assert.equal((await pushRunsState(api(failedByCancel), identity, later)).superseded, laterSha);
});

test("a cancelled push run without a newer run on a descendant commit fails", async () => {
  const cases = [
    [
      "no newer run",
      () => {
        const facts = cancelledFacts();
        facts.set(testRuns, { total_count: 1, workflow_runs: [run({ conclusion: "cancelled" })] });
        return facts;
      },
      /test.yml concluded cancelled; not superseded: no newer push run of test.yml on main/u,
    ],
    [
      "an unrelated commit",
      () => cancelledFacts({ compare: "diverged" }),
      /which does not descend from/u,
    ],
    [
      "another branch",
      () => cancelledFacts({ newer: { head_branch: "feature" } }),
      /no newer push run/u,
    ],
    ["another workflow", () => cancelledFacts({ newer: { workflow_id: 9 } }), /no newer push run/u],
    ["an older run", () => cancelledFacts({ newer: { run_number: 2 } }), /no newer push run/u],
    // A failed comparison fails closed.
    [
      "an ancestry lookup failure",
      () => cancelledFacts({ compare: null }),
      /not superseded: Unexpected GitHub lookup compare/u,
    ],
  ];
  for (const [title, facts, pattern] of cases) {
    await assert.rejects(pushRunsState(api(facts()), identity, later), pattern, title);
  }
  // A run that failed otherwise fails without a supersession lookup.
  const failed = cancelledFacts({ jobs: [job("Test", { conclusion: "failure" })] });
  failed.delete(testRuns);
  await assert.rejects(
    pushRunsState(api(failed), identity, later),
    /^Error: Push workflow test.yml concluded cancelled$/u,
  );
});

test("a moved branch supersedes admission only once the commit's runs were cancelled", async () => {
  const marker = "tags/delivery-kit-admitted/" + sha;
  const admission = (facts) => {
    facts.set("actions/runs/70", run({ id: 70, path: callerPath, run_attempt: 2, workflow_id: 6 }));
    facts.set("actions/workflows/delivery-artifact.yml", { id: 6, path: callerPath });
    facts.set("git/ref/heads/main", ref("heads/main", laterSha));
    facts.set("git/ref/" + marker, ref(marker));
    return facts;
  };
  const moved = admission(cancelledFacts());
  assert.deepEqual(await admissionOrSupersession(api(moved), identity), { superseded: laterSha });
  // While the commit's runs are still incomplete, the moved branch waits.
  const running = admission(pushFacts([run({ conclusion: null, status: "in_progress" }), caller]));
  const waiting = await admissionOrSupersession(api(running), identity);
  assert.deepEqual(waiting.waiting, ["test.yml"]);
  assert.match(waiting.error.message, /no longer the head of main/u);
  // Passed runs, or a cancellation without supersession, leave the moved branch a failure.
  const passed = admission(pushFacts([run(), caller], { 72: [job("Test")] }));
  await assert.rejects(admissionOrSupersession(api(passed), identity), /no longer the head/u);
  const unrelated = admission(cancelledFacts({ compare: "diverged" }));
  await assert.rejects(admissionOrSupersession(api(unrelated), identity), /no longer the head/u);
  // Any other admission failure is not a supersession.
  moved.set("git/ref/heads/main", ref("heads/main"));
  assert.deepEqual(await admissionOrSupersession(api(moved), identity), { admitted: true });
  await assert.rejects(admissionOrSupersession(api(moved), { ...identity, actor: "7" }), /actor/u);
});

test("a commit with no other push runs passes once the settle time has elapsed", async () => {
  const facts = pushFacts([caller]);
  for (const [at, passed] of [
    [created + 60_000, false],
    [created + 2 * 60_000, true],
  ]) {
    assert.equal((await pushRunsPassed(api(facts), identity, at)).passed, passed);
  }
  // Without this delivery's own run there is no creation time to settle from.
  assert.equal((await pushRunsState(api(pushFacts([])), identity, later)).passed, false);
});

test("push runs, jobs and checks bind to the exact commit and GitHub Actions suite", async () => {
  const foreign = pushFacts([run({ head_sha: before })]);
  await assert.rejects(pushRunsState(api(foreign), identity, later), /ambiguous/u);
  const stray = greenFacts({ 80: [job("AI attributions", { runId: 81 })] });
  await assert.rejects(pushRunsState(api(stray), identity, later), /outside the exact/u);

  const facts = greenFacts();
  const [path, check] = [...facts].find(([key]) => key.startsWith("check-runs/"));
  facts.set(path, { ...check, app: { slug: "other-app" } });
  await assert.rejects(pushRunsPassed(api(facts), identity, later), /GitHub Actions/u);
  facts.set(path, { ...check, check_suite: { id: 99 } });
  await assert.rejects(pushRunsPassed(api(facts), identity, later), /GitHub Actions/u);
});

test("a failed-jobs-only rerun keeps the earlier attempt's other jobs", async () => {
  const retried = run({ run_attempt: 2 });
  const rerun = (lint) =>
    pushFacts([retried], {
      "72/2": [job("Test")],
      "72/1": [job("Lint", { conclusion: lint }), job("Test", { conclusion: "failure" })],
    });
  assert.equal((await pushRunsPassed(api(rerun("success")), identity, later)).passed, true);
  await assert.rejects(
    pushRunsState(api(rerun("failure")), identity, later),
    /test.yml \/ Lint did not pass/u,
  );
});

test("a run that changes during verification is checked again", async () => {
  const facts = greenFacts();
  let listings = 0;
  const get = async (url) => {
    if (url === repositoryRuns && ++listings === 2) {
      const retry = run({ conclusion: null, run_attempt: 2, status: "in_progress" });
      return { total_count: 2, workflow_runs: [retry, attributions] };
    }
    return api(facts)(url);
  };
  assert.equal((await pushRunsPassed(get, identity, later)).passed, false);
});

test("an attempt with more than 100 jobs is read page by page and must add up", async () => {
  const query = jobsQuery(80);
  const many = Array.from({ length: 250 }, (_, index) => job("Matrix " + index, { runId: 80 }));
  const paged = (pages, total = many.length) => {
    const facts = pushFacts([run(), attributions], { 72: [job("Test")] });
    pages.forEach((jobs, index) => {
      facts.set(index === 0 ? query : query + "&page=" + (index + 1), { jobs, total_count: total });
    });
    return facts;
  };
  const pages = [many.slice(0, 100), many.slice(100, 200), many.slice(200)];
  assert.equal((await pushRunsState(api(paged(pages)), identity, later)).passed, true);
  const failing = [...many.slice(0, 249), { ...many[249], conclusion: "failure" }];
  await assert.rejects(
    pushRunsState(
      api(paged([failing.slice(0, 100), failing.slice(100, 200), failing.slice(200)])),
      identity,
      later,
    ),
    /Matrix 249 did not pass/u,
  );
  for (const facts of [
    paged([pages[0], pages[1].slice(1), pages[2]]),
    paged([pages[0], pages[1], []]),
    paged(pages, 251),
    paged(pages).set(query + "&page=2", { jobs: pages[1], total_count: 251 }),
    paged([pages[0]], 1001),
  ]) {
    await assert.rejects(
      pushRunsState(api(facts), identity, later),
      /Incomplete GitHub response for jobs/u,
    );
  }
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
