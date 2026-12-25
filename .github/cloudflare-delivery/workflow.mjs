import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const callerPath = ".github/workflows/delivery-artifact.yml";
const callablePath = ".github/workflows/cloudflare-delivery.yml";
const callerBuildName = "Protected delivery / Build delivery artifact";
const manifestName = "delivery-kit-manifest.json";
const shaPattern = /^[0-9a-f]{40}$/u;
const branchPattern = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,128}$/u;
const directoryLimit = 100_000;
const bytesLimit = 2 * 1024 ** 3;
const jobPagesLimit = 10;
// How long after this delivery's run is created a commit without other push runs passes.
const settleMs = 2 * 60_000;
const passing = new Set(["skipped", "success"]);

function invariant(ok, message) {
  if (!ok) {
    throw new Error(message);
  }
}

function object(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function number(value) {
  const result = Number(value);
  invariant(/^[1-9][0-9]*$/u.test(value ?? "") && positive(result), "Invalid GitHub identity");
  return result;
}

function workflowPath(actual, expected, branch) {
  return [expected, expected + "@" + branch, expected + "@refs/heads/" + branch].includes(actual);
}

/** A push run of `path` on the delivered branch in this repository, for any commit. */
function branchRun(run, identity, path, workflowId) {
  return (
    run.event === "push" &&
    run.head_branch === identity.branch &&
    run.repository?.id === identity.repositoryId &&
    run.head_repository?.id === identity.repositoryId &&
    run.workflow_id === workflowId &&
    workflowPath(run.path, path, identity.branch)
  );
}

function exactRun(run, identity, path, workflowId) {
  return branchRun(run, identity, path, workflowId) && run.head_sha === identity.sha;
}

function rows(result, field) {
  const data = result[field];
  invariant(
    Array.isArray(data) && data.length <= 100 && data.length === result.total_count,
    "Incomplete GitHub response for " + field,
  );
  return data;
}

/** The repository's current default branch, which Delivery Kit delivers. */
export async function defaultBranch(get) {
  const { default_branch: branch } = await get("");
  invariant(
    typeof branch === "string" && branchPattern.test(branch),
    "GitHub returned no usable default branch",
  );
  return branch;
}

export async function verifyAdmission(get, identity) {
  const { actorId, branch, callableCommit, callableRepository, ref, repo, runId, sha } = identity;
  invariant(
    identity.event === "push" &&
      branchPattern.test(branch ?? "") &&
      ref === "refs/heads/" + branch &&
      identity.callerRef === repo + "/" + callerPath + "@refs/heads/" + branch &&
      identity.callablePath === callablePath &&
      Number(identity.actor) === actorId &&
      shaPattern.test(sha) &&
      shaPattern.test(callableCommit),
    "Expected an exact default-branch push by the authorized delivery actor through the canonical caller",
  );
  const [run, workflow] = await Promise.all([
    get("actions/runs/" + runId),
    get("actions/workflows/delivery-artifact.yml"),
  ]);
  invariant(
    run.id === runId &&
      run.run_attempt === identity.attempt &&
      workflow.path === callerPath &&
      positive(workflow.id) &&
      exactRun(run, identity, callerPath, workflow.id) &&
      run.actor?.id === actorId &&
      run.referenced_workflows?.some(
        (item) =>
          typeof item.path === "string" &&
          item.path.startsWith(callableRepository + "/" + callablePath + "@") &&
          item.sha === callableCommit,
      ),
    "GitHub run identity does not match the authorized workflow and actor",
  );
  try {
    const [head, tag] = await Promise.all([
      get("git/ref/heads/" + branch),
      get("git/ref/tags/delivery-kit-admitted/" + sha),
    ]);
    const moved = head.object?.sha !== sha && shaPattern.test(head.object?.sha ?? "");
    if (head.ref === ref && head.object?.type === "commit" && moved) {
      // A later push moved the branch; supersession decides whether that ends this delivery.
      throw Object.assign(new Error("The admitted commit is no longer the head of " + branch), {
        headMoved: true,
      });
    }
    invariant(
      head.ref === ref && head.object?.type === "commit" && head.object?.sha === sha,
      "The admitted commit is no longer the head of " + branch,
    );
    invariant(
      tag.ref === "refs/tags/delivery-kit-admitted/" + sha &&
        tag.object?.type === "commit" &&
        tag.object?.sha === sha,
      "The exact lightweight admission tag is required",
    );
  } catch (error) {
    if (error.status === 404) {
      throw new Error("The exact branch ref and admission tag must be visible", { cause: error });
    }
    throw error;
  }
}

export async function verifyArtifact(get, identity, { attempt, digest, id }) {
  invariant(
    positive(attempt) &&
      attempt <= identity.attempt &&
      positive(id) &&
      /^[0-9a-f]{64}$/u.test(digest),
    "Invalid immutable artifact identity",
  );
  const [artifact, jobsResponse] = await Promise.all([
    get("actions/artifacts/" + id),
    get("actions/runs/" + identity.runId + "/attempts/" + attempt + "/jobs?per_page=100"),
  ]);
  const build = rows(jobsResponse, "jobs").filter((job) => job.name === callerBuildName);
  invariant(
    build.length === 1 &&
      build[0].head_sha === identity.sha &&
      build[0].run_id === identity.runId &&
      build[0].status === "completed" &&
      build[0].conclusion === "success",
    "The artifact must come from the successful build in its producing attempt",
  );
  const run = artifact.workflow_run;
  invariant(
    artifact.id === id &&
      artifact.name === ["delivery-kit", identity.runId, attempt].join("-") &&
      artifact.digest === "sha256:" + digest &&
      artifact.expired === false &&
      positive(artifact.size_in_bytes) &&
      artifact.size_in_bytes <= bytesLimit &&
      run?.id === identity.runId &&
      run.repository_id === identity.repositoryId &&
      run.head_repository_id === identity.repositoryId &&
      run.head_branch === identity.branch &&
      run.head_sha === identity.sha,
    "The immutable artifact does not match this repository, run, attempt and commit",
  );
}

/**
 * The newest exact-commit push run of each workflow file in this repository, other than the
 * delivery caller and the callable workflow, sorted by file. `caller` is this delivery's own run
 * when GitHub lists it.
 */
async function pushRuns(get, identity) {
  const query = new URLSearchParams({
    branch: identity.branch,
    event: "push",
    head_sha: identity.sha,
    per_page: "100",
  });
  const newest = new Map();
  let caller;
  for (const run of rows(await get("actions/runs?" + query), "workflow_runs")) {
    const workflow = /^\.github\/workflows\/([a-zA-Z0-9_-]+\.ya?ml)(?:@|$)/u.exec(run.path)?.[1];
    const path = ".github/workflows/" + workflow;
    if (workflow === undefined || path === callablePath) {
      continue;
    }
    if (path === callerPath) {
      if (run.id === identity.runId && exactRun(run, identity, path, run.workflow_id)) {
        caller = run;
      }
      continue;
    }
    const prior = newest.get(workflow);
    invariant(
      exactRun(run, identity, path, run.workflow_id) &&
        positive(run.workflow_id) &&
        positive(run.id) &&
        positive(run.run_number) &&
        positive(run.run_attempt) &&
        positive(run.check_suite_id) &&
        (prior === undefined ||
          (prior.workflow_id === run.workflow_id && prior.run_number !== run.run_number)),
      "GitHub returned ambiguous workflow run identities",
    );
    if (prior === undefined || run.run_number > prior.run_number) {
      newest.set(workflow, run);
    }
  }
  const runs = [...newest]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([workflow, run]) => ({ run, workflow }));
  return { caller, runs };
}

/**
 * The newest occurrence of each job name across the run's last ten attempts. A failed-jobs-only
 * rerun lists only the jobs it reran, so earlier attempts supply the rest.
 */
async function latestJobs(get, identity, { run, workflow }) {
  const latest = [];
  const seen = new Set();
  for (let attempt = run.run_attempt; attempt > Math.max(0, run.run_attempt - 10); attempt--) {
    const jobs = await attemptJobs(get, run, attempt);
    invariant(
      jobs.every(
        (job) =>
          job.run_id === run.id && job.head_sha === identity.sha && typeof job.name === "string",
      ),
      "GitHub returned jobs outside the exact workflow run: " + workflow,
    );
    latest.push(...jobs.filter((job) => !seen.has(job.name)));
    for (const job of jobs) {
      seen.add(job.name);
    }
  }
  return latest;
}

/** Why a completed run did not pass, or undefined when it passed. */
function runFailure({ jobs, run, workflow }) {
  if (!passing.has(run.conclusion)) {
    return "Push workflow " + workflow + " concluded " + String(run.conclusion);
  }
  const job = jobs.find((item) => item.status !== "completed" || !passing.has(item.conclusion));
  return job === undefined
    ? undefined
    : "Push workflow job " + workflow + " / " + job.name + " did not pass: " + job.conclusion;
}

/**
 * Whether cancellation alone stopped a completed run that did not pass: every job that did not
 * pass was cancelled, and the run concluded cancelled, or failed through those cancelled jobs.
 */
function cancelledOnly({ jobs, run }) {
  const failing = jobs.filter((job) => job.status !== "completed" || !passing.has(job.conclusion));
  return (
    failing.every((job) => job.conclusion === "cancelled") &&
    (run.conclusion === "cancelled" ||
      (failing.length > 0 && (run.conclusion === "failure" || passing.has(run.conclusion))))
  );
}

/**
 * The newest push run of `run`'s workflow on the delivered branch that is newer than `run` and
 * for another commit, from GitHub's first page of that workflow's push runs.
 */
async function newerRun(get, identity, { run, workflow }) {
  const query = new URLSearchParams({ branch: identity.branch, event: "push", per_page: "100" });
  const result = await get("actions/workflows/" + run.workflow_id + "/runs?" + query);
  invariant(
    Array.isArray(result.workflow_runs) && result.workflow_runs.length <= 100,
    "Incomplete GitHub response for workflow_runs",
  );
  let newest;
  for (const other of result.workflow_runs) {
    if (
      object(other) &&
      branchRun(other, identity, ".github/workflows/" + workflow, run.workflow_id) &&
      positive(other.run_number) &&
      other.run_number > run.run_number &&
      shaPattern.test(other.head_sha ?? "") &&
      other.head_sha !== identity.sha &&
      (newest === undefined || other.run_number > newest.run_number)
    ) {
      newest = other;
    }
  }
  return newest;
}

/** Whether `descendant` is a later commit that contains `ancestor`. */
async function descends(get, ancestor, descendant) {
  const comparison = await get("compare/" + ancestor + "..." + descendant + "?per_page=1");
  return (
    comparison.status === "ahead" &&
    comparison.behind_by === 0 &&
    comparison.merge_base_commit?.sha === ancestor
  );
}

/**
 * The later commit that supersedes every cancelled run: each run's workflow has a newer push run
 * on the delivered branch for a commit that descends from the admitted one. Otherwise throws the
 * first run's failure with the reason, also when a lookup fails.
 */
async function supersedingCommit(get, identity, cancelled) {
  let by;
  for (const entry of cancelled) {
    try {
      const newer = await newerRun(get, identity, entry);
      invariant(
        newer !== undefined,
        "no newer push run of " + entry.workflow + " on " + identity.branch,
      );
      invariant(
        await descends(get, identity.sha, newer.head_sha),
        "the newer " +
          entry.workflow +
          " push run is for " +
          newer.head_sha +
          ", which does not descend from " +
          identity.sha,
      );
      by ??= newer.head_sha;
    } catch (error) {
      throw new Error(runFailure(entry) + "; not superseded: " + error.message, { cause: error });
    }
  }
  return by;
}

/**
 * Whether every other push run on the admitted commit has passed. Each newest run must complete
 * with every job passed or skipped; a queued or running one is waited for. A run that a later
 * push cancelled supersedes the delivery (see supersedingCommit), and any other result throws.
 * With no other run listed, the commit passes settleMs after this delivery's run was created.
 */
export async function pushRunsState(get, identity, now = Date.now()) {
  const { caller, runs } = await pushRuns(get, identity);
  if (runs.length === 0) {
    const created = Date.parse(caller?.created_at ?? "");
    const settled = Number.isFinite(created) && now - created >= settleMs;
    return {
      passed: settled,
      runs,
      waiting: settled ? [] : ["other push workflow runs to appear"],
    };
  }
  const waiting = [];
  const cancelled = [];
  for (const entry of runs) {
    const { run, workflow } = entry;
    if (run.status !== "completed") {
      waiting.push(workflow);
      continue;
    }
    // Only a cancelled run, or one that its cancelled jobs failed, can be superseded.
    invariant(
      passing.has(run.conclusion) || ["cancelled", "failure"].includes(run.conclusion),
      "Push workflow " + workflow + " concluded " + String(run.conclusion),
    );
    entry.jobs = await latestJobs(get, identity, entry);
    const failure = runFailure(entry);
    if (failure !== undefined) {
      invariant(cancelledOnly(entry), failure);
      cancelled.push(entry);
    }
  }
  if (cancelled.length > 0) {
    const superseded = await supersedingCommit(get, identity, cancelled);
    return { passed: false, runs, superseded, waiting: [] };
  }
  return { passed: waiting.length === 0, runs, waiting };
}

/**
 * pushRunsState, with each job of a passing commit bound to its GitHub Actions check in its run's
 * check suite, and the newest runs listed again to confirm that none changed meanwhile.
 */
export async function pushRunsPassed(get, identity, now = Date.now()) {
  const state = await pushRunsState(get, identity, now);
  if (!state.passed) {
    return state;
  }
  for (const { jobs, run, workflow } of state.runs) {
    for (const job of jobs) {
      const label = workflow + " / " + job.name;
      const checkId = /\/check-runs\/([1-9][0-9]*)$/u.exec(job.check_run_url ?? "")?.[1];
      invariant(checkId !== undefined, "GitHub job has no check run: " + label);
      const check = await get("check-runs/" + checkId);
      invariant(
        check.id === Number(checkId) &&
          check.name === job.name &&
          check.head_sha === identity.sha &&
          check.status === "completed" &&
          check.conclusion === job.conclusion &&
          check.app?.slug === "github-actions" &&
          check.check_suite?.id === run.check_suite_id,
        "Check did not come from the expected GitHub Actions run: " + label,
      );
    }
  }
  const { runs } = await pushRuns(get, identity);
  const unchanged =
    runs.length === state.runs.length &&
    runs.every(
      ({ run, workflow }, index) =>
        workflow === state.runs[index].workflow &&
        run.id === state.runs[index].run.id &&
        run.run_attempt === state.runs[index].run.run_attempt &&
        run.status === "completed",
    );
  return unchanged ? state : { passed: false, runs, waiting: ["runs that changed while verified"] };
}

/**
 * Every job of one run attempt, read 100 per page. Each page must agree on total_count, every
 * page but the last must be full, and the pages must add up to total_count. Attempts with more
 * than jobPagesLimit pages are refused.
 */
async function attemptJobs(get, run, attempt) {
  const base = "actions/runs/" + run.id + "/attempts/" + attempt + "/jobs?per_page=100";
  const jobs = [];
  let total;
  for (let page = 1; total === undefined || jobs.length < total; page++) {
    const result = await get(page === 1 ? base : base + "&page=" + page);
    const data = result.jobs;
    total ??= result.total_count;
    invariant(
      Number.isSafeInteger(total) &&
        total >= 0 &&
        total <= jobPagesLimit * 100 &&
        result.total_count === total &&
        Array.isArray(data) &&
        data.length <= 100 &&
        (data.length === 100 || jobs.length + data.length === total),
      "Incomplete GitHub response for jobs",
    );
    jobs.push(...data);
  }
  invariant(jobs.length === total, "Incomplete GitHub response for jobs");
  return jobs;
}

function relativePath(value) {
  invariant(typeof value === "string", "Expected a relative deploy input path");
  const path = value.replace(/^\.\//u, "");
  invariant(
    !path.includes("\\") &&
      !path.includes(":") &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
      Array.from(path).every((c) => c.charCodeAt(0) >= 32),
    "Deploy paths must stay within the caller's build output",
  );
  return path;
}

function beneath(root, path) {
  let current = root;
  for (const part of relativePath(path).split("/")) {
    current = join(current, part);
    invariant(!lstatSync(current).isSymbolicLink(), "Deploy input paths cannot contain links");
  }
  return current;
}

function plainFile(path, limit) {
  const stat = lstatSync(path);
  invariant(
    stat.isFile() && stat.nlink === 1 && stat.size <= limit,
    "Expected a bounded, regular deploy input file",
  );
  return stat;
}

// The Build Output v1 tree written by @cloudflare/vite-plugin: config.json and one default
// Worker with optional static assets and an optional prebuilt module bundle.
const stagedOutput = ".cloudflare/output/v1";
const deniedName =
  /^(?:\.git|\.github|\.cloudflare|\.wrangler|\.npmrc|\.env.*|\.dev\.vars.*|node_modules|tsconfig\.json|jsconfig\.json)$/iu;
const moduleTypes = { ".js": "esm", ".map": "sourcemap", ".mjs": "esm" };
const workerNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

function shape(value, allowed, required = []) {
  return (
    object(value) &&
    Object.keys(value).every((key) => allowed.includes(key)) &&
    required.every((key) => Object.hasOwn(value, key))
  );
}

function optional(value, test) {
  return value === undefined || test(value);
}

function boolean(value) {
  return typeof value === "boolean";
}

function strings(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function moduleType(path) {
  return moduleTypes[posix.extname(path)];
}

function inspectTree(directory, budget, kind) {
  const files = [];
  function visit(path, prefix) {
    invariant(lstatSync(path).isDirectory(), "Build Output " + kind + " must be a real directory");
    for (const name of readdirSync(path)) {
      budget.entries++;
      relativePath(name);
      invariant(
        budget.entries <= directoryLimit && !deniedName.test(name),
        "Build Output " + kind + " contains unsupported files",
      );
      const child = join(path, name);
      if (lstatSync(child).isDirectory()) {
        visit(child, prefix + name + "/");
      } else {
        budget.bytes += plainFile(child, bytesLimit).size;
        invariant(budget.bytes <= bytesLimit, "Build Output exceeds the size limit");
        files.push(prefix + name);
      }
    }
  }
  visit(directory, "");
  invariant(files.length > 0, "Build Output " + kind + " is empty");
  return files;
}

function entries(directory, allowed, required) {
  invariant(lstatSync(directory).isDirectory(), "Build Output directories must be real");
  const names = readdirSync(directory);
  invariant(
    names.every((name) => allowed.includes(name)) && required.every((name) => names.includes(name)),
    "Unexpected Build Output entries in " + posix.basename(directory),
  );
  return names;
}

function readJson(path) {
  plainFile(path, 64 * 1024);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error("Invalid Build Output JSON in " + posix.basename(path), { cause: error });
  }
}

export function rootConfig(value) {
  invariant(
    shape(value, ["buildContext", "producer", "settings"], ["buildContext", "settings"]),
    "Unsupported Build Output config.json keys",
  );
  invariant(
    optional(
      value.producer,
      (producer) =>
        shape(producer, ["name", "version"], ["name", "version"]) &&
        typeof producer.name === "string" &&
        typeof producer.version === "string",
    ),
    "Unsupported Build Output producer",
  );
  const { buildContext, settings } = value;
  invariant(
    shape(settings, ["accountId", "complianceRegion"], ["accountId"]) &&
      typeof settings.accountId === "string" &&
      /^[a-f0-9]{32}$/u.test(settings.accountId) &&
      [undefined, "public"].includes(settings.complianceRegion),
    "The Build Output must set one Cloudflare accountId in the public region",
  );
  invariant(
    shape(buildContext, ["isPreview", "mode"], ["isPreview"]) &&
      buildContext.isPreview === false &&
      [undefined, "production"].includes(buildContext.mode),
    "The Build Output must be a production build, not a preview",
  );
}

function assetsSettings(value) {
  return (
    shape(value, ["basePath", "htmlHandling", "notFoundHandling", "runWorkerFirst"]) &&
    optional(value.basePath, (path) => typeof path === "string" && path.startsWith("/")) &&
    optional(value.htmlHandling, (handling) =>
      ["auto-trailing-slash", "drop-trailing-slash", "force-trailing-slash", "none"].includes(
        handling,
      ),
    ) &&
    optional(value.notFoundHandling, (handling) =>
      ["single-page-application", "404-page", "none"].includes(handling),
    ) &&
    optional(value.runWorkerFirst, (first) => boolean(first) || strings(first))
  );
}

function domain(value) {
  return typeof value === "string"
    ? hostnamePattern.test(value)
    : shape(
        value,
        ["hostname", "previews", "production"],
        ["hostname", "previews", "production"],
      ) &&
        hostnamePattern.test(value.hostname) &&
        boolean(value.production) &&
        boolean(value.previews) &&
        (value.production || value.previews);
}

function sampling(value) {
  return typeof value === "number" && value >= 0 && value <= 1;
}

function observability(value) {
  const sink = (keys) => (item) =>
    shape(item, keys) &&
    optional(item.enabled, boolean) &&
    optional(item.headSamplingRate, sampling) &&
    optional(item.invocationLogs, boolean) &&
    optional(item.persist, boolean) &&
    optional(item.destinations, strings);
  return (
    shape(value, [
      "enabled",
      "headSamplingRate",
      "issues",
      "logs",
      "redactQueryString",
      "traces",
    ]) &&
    optional(value.enabled, boolean) &&
    optional(value.headSamplingRate, sampling) &&
    optional(value.redactQueryString, boolean) &&
    optional(
      value.issues,
      (issues) => shape(issues, ["enabled"]) && optional(issues.enabled, boolean),
    ) &&
    optional(
      value.logs,
      sink(["destinations", "enabled", "headSamplingRate", "invocationLogs", "persist"]),
    ) &&
    optional(value.traces, sink(["destinations", "enabled", "headSamplingRate", "persist"]))
  );
}

const workerKeys = [
  "assets",
  "compatibilityDate",
  "domains",
  "env",
  "manifest",
  "name",
  "observability",
  "previewUrls",
  "workersDev",
];

export function workerConfig(value, workerName, bundle) {
  invariant(
    shape(value, workerKeys, ["compatibilityDate", "name"]),
    "Unsupported Worker config keys",
  );
  invariant(value.name === workerName, "The Build Output Worker name must be " + workerName);
  invariant(
    typeof value.compatibilityDate === "string" &&
      /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(value.compatibilityDate),
    "The Worker compatibilityDate must be YYYY-MM-DD",
  );
  invariant(
    optional(value.assets, assetsSettings) &&
      optional(value.domains, (domains) => Array.isArray(domains) && domains.every(domain)) &&
      optional(value.observability, observability) &&
      optional(value.workersDev, boolean) &&
      optional(value.previewUrls, boolean),
    "Unsupported Worker assets, domains, observability or URL settings",
  );
  invariant(
    optional(
      value.env,
      (env) =>
        object(env) &&
        Object.entries(env).every(
          ([name, binding]) =>
            /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) &&
            shape(binding, ["type"], ["type"]) &&
            binding.type === "assets",
        ),
    ),
    "Only assets bindings are supported",
  );
  const { manifest } = value;
  invariant(
    (manifest === undefined) === (bundle === undefined),
    "A Worker bundle and its manifest must appear together",
  );
  if (manifest === undefined) {
    return;
  }
  invariant(
    shape(manifest, ["mainModule", "modules", "type"], ["mainModule", "modules", "type"]) &&
      ["complete", "partial"].includes(manifest.type) &&
      object(manifest.modules),
    "Unsupported Worker manifest",
  );
  invariant(
    typeof manifest.mainModule === "string" &&
      bundle.includes(manifest.mainModule) &&
      moduleType(manifest.mainModule) === "esm" &&
      Object.hasOwn(manifest.modules, manifest.mainModule) === (manifest.type === "complete"),
    "The Worker mainModule must be an ES module inside bundle/",
  );
  invariant(
    Object.entries(manifest.modules).every(
      ([path, module]) =>
        bundle.includes(path) &&
        shape(module, ["type"], ["type"]) &&
        module.type === moduleType(path),
    ),
    "Worker manifest modules must be ES modules or source maps inside bundle/",
  );
}

/** Validates a Build Output version directory before it is packed or deployed. */
export function buildOutput(directory, workerName) {
  invariant(
    workerNamePattern.test(workerName ?? ""),
    "Invalid Worker name: pass worker_name when the repository name is not a valid one",
  );
  entries(directory, ["config.json", "workers"], ["config.json", "workers"]);
  rootConfig(readJson(join(directory, "config.json")));
  entries(join(directory, "workers"), ["default"], ["default"]);
  const worker = join(directory, "workers/default");
  const names = entries(worker, ["assets", "bundle", "worker.config.json"], ["worker.config.json"]);
  invariant(
    names.includes("assets") || names.includes("bundle"),
    "The Build Output Worker has neither assets nor a bundle",
  );
  const budget = { bytes: 0, entries: 0 };
  if (names.includes("assets")) {
    inspectTree(join(worker, "assets"), budget, "assets");
  }
  let bundle;
  if (names.includes("bundle")) {
    bundle = inspectTree(join(worker, "bundle"), budget, "bundle");
    invariant(
      bundle.every((path) => moduleType(path) !== undefined),
      "The Worker bundle may contain only ES modules and source maps",
    );
  }
  workerConfig(readJson(join(worker, "worker.config.json")), workerName, bundle);
}

/** The artifact's paths: the Build Output and the manifest, both relative to the checkout root. */
const artifactPaths = [stagedOutput, manifestName];

export function pack(source, identity, inputs) {
  const output = beneath(source, stagedOutput);
  buildOutput(output, inputs.worker);
  const manifest = join(source, manifestName);
  writeFileSync(
    manifest,
    JSON.stringify({
      attempt: identity.attempt,
      run: identity.runId,
      schema: 1,
      sha: identity.sha,
    }),
    { flag: "wx" },
  );
  // The manifest at checkout root gives upload-artifact an unambiguous common ancestor.
  return [output, manifest];
}

function inspectArtifact(artifact) {
  const paths = artifactPaths;
  function visit(dir, prefix) {
    invariant(lstatSync(dir).isDirectory(), "Expected a real artifact directory");
    for (const name of readdirSync(dir)) {
      const path = prefix + name;
      if (!paths.includes(path)) {
        invariant(
          paths.some((expected) => expected.startsWith(path + "/")),
          "Unexpected files in the delivery artifact",
        );
        visit(join(dir, name), path + "/");
      }
    }
  }
  visit(artifact, "");
}

/** Re-validates the downloaded Build Output and moves it into an otherwise empty directory. */
export function prepare(artifact, cwd, identity, inputs) {
  inspectArtifact(artifact);
  const manifestPath = join(artifact, manifestName);
  plainFile(manifestPath, 4096);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  invariant(
    object(manifest) &&
      Object.keys(manifest).length === 4 &&
      manifest.schema === 1 &&
      manifest.sha === identity.sha &&
      manifest.run === identity.runId &&
      manifest.attempt === identity.buildAttempt,
    "Delivery payload does not match the expected commit, run and build attempt",
  );
  const output = beneath(artifact, stagedOutput);
  buildOutput(output, inputs.worker);
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(join(cwd, posix.dirname(stagedOutput)), { recursive: true });
  renameSync(output, join(cwd, stagedOutput));
}

function staged(cwd) {
  let path = cwd;
  for (const name of stagedOutput.split("/")) {
    invariant(
      lstatSync(path).isDirectory() && readdirSync(path).join("\0") === name,
      "The deploy directory must hold only the staged Build Output",
    );
    path = join(path, name);
  }
}

const cfEntry = fileURLToPath(new URL("node_modules/cf/bin/cf", import.meta.url));

/**
 * The exact cf command and environment. The child receives no inherited variables, so
 * account, Worker name, tag-match, API environment and Access overrides cannot apply.
 */
export function cfDeploy(env, { dryRun, home }) {
  invariant(
    shaPattern.test(env.GITHUB_SHA ?? "") && typeof env.PATH === "string" && env.PATH !== "",
    "Deploy needs the admitted commit and PATH",
  );
  const args = [
    cfEntry,
    "deploy",
    "--prebuilt",
    "--provision=false",
    "--tag",
    env.GITHUB_SHA,
    "--message",
    "Delivery Kit " + env.GITHUB_SHA.slice(0, 12),
  ];
  const childEnv = { CF_SEND_TELEMETRY: "false", HOME: home, PATH: env.PATH };
  if (dryRun) {
    args.push("--dry-run");
  } else {
    invariant(
      typeof env.CLOUDFLARE_API_TOKEN === "string" && env.CLOUDFLARE_API_TOKEN !== "",
      "CLOUDFLARE_API_TOKEN is empty",
    );
    childEnv.CLOUDFLARE_API_TOKEN = env.CLOUDFLARE_API_TOKEN;
  }
  return { args, env: childEnv };
}

/** Runs cf from the staged directory with stdin closed and returns its exit status. */
export function runCf(env, cwd, { dryRun, output = "inherit" }) {
  staged(cwd);
  const home = mkdtempSync(join(env.RUNNER_TEMP, "delivery-home-"));
  const command = cfDeploy(env, { dryRun, home });
  const result = spawnSync(process.execPath, command.args, {
    cwd,
    encoding: "utf8",
    env: command.env,
    stdio: ["ignore", output, output],
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return result;
}

/** Waits before the second and third attempt of a GitHub read. */
const GITHUB_RETRY_MS = [2_000, 5_000];

/**
 * A GET of a repository API path. A 5xx status, a network error or the per-request timeout is
 * retried twice; any other failure, including 403 and 404, throws at once.
 */
export function githubGet(env, { fetch = globalThis.fetch, sleep = pause } = {}) {
  return async (path) => {
    for (let attempt = 0; ; attempt += 1) {
      let response;
      try {
        response = await fetch(
          env.GITHUB_API_URL + "/repos/" + env.GITHUB_REPOSITORY + (path === "" ? "" : "/" + path),
          {
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: "Bearer " + env.GH_TOKEN,
              "X-GitHub-Api-Version": "2022-11-28",
            },
            redirect: "error",
            signal: AbortSignal.timeout(25_000),
          },
        );
      } catch (error) {
        if (attempt >= GITHUB_RETRY_MS.length) {
          throw error;
        }
        await sleep(GITHUB_RETRY_MS[attempt]);
        continue;
      }
      if (response.ok) {
        return response.json();
      }
      if (response.status < 500 || attempt >= GITHUB_RETRY_MS.length) {
        const error = new Error("GitHub API returned " + response.status + " for " + path);
        error.status = response.status;
        throw error;
      }
      await sleep(GITHUB_RETRY_MS[attempt]);
    }
  };
}

/**
 * `{admitted: true}` once admission holds. After a later push moved the branch: `{superseded}`
 * with the later commit once it cancelled the admitted commit's push runs, or `{error, waiting}`
 * while some of those runs are still incomplete. Any other admission failure throws.
 */
export async function admissionOrSupersession(get, admitted) {
  try {
    await verifyAdmission(get, admitted);
    return { admitted: true };
  } catch (error) {
    if (error.headMoved !== true) {
      throw error;
    }
    let state;
    try {
      state = await pushRunsState(get, admitted);
    } catch {
      throw error;
    }
    if (state.superseded !== undefined) {
      return { superseded: state.superseded };
    }
    if (state.passed || state.waiting.length === 0) {
      throw error;
    }
    return { error, waiting: state.waiting };
  }
}

/** End this job without deploying: the later commit's delivery decides. */
function supersede(env, sha, later) {
  invariant(shaPattern.test(later), "Invalid superseding commit");
  console.log(
    "::notice title=Delivery superseded::A later push to " +
      later +
      " cancelled the push runs of " +
      sha +
      ". This delivery ends without deploying; the later commit's delivery decides.",
  );
  appendFileSync(env.GITHUB_OUTPUT, "superseded=" + later + "\n");
  appendFileSync(env.GITHUB_ENV, "DELIVERY_SUPERSEDED=" + later + "\n");
}

async function main(command, env) {
  const identity = {
    actor: env.GITHUB_ACTOR_ID,
    attempt: number(env.GITHUB_RUN_ATTEMPT),
    callerRef: env.GITHUB_WORKFLOW_REF,
    callableCommit: env.CALLABLE_SHA,
    callablePath: env.CALLABLE_PATH,
    callableRepository: env.CALLABLE_REPOSITORY,
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    repo: env.GITHUB_REPOSITORY,
    repositoryId: number(env.GITHUB_REPOSITORY_ID),
    runId: number(env.GITHUB_RUN_ID),
    sha: env.GITHUB_SHA,
  };
  const get = githubGet(env);
  const artifact = join(env.RUNNER_TEMP, "delivery-artifact");
  const inputs = { worker: env.WORKER_NAME };
  const cwd = join(env.RUNNER_TEMP, "delivery-cwd");
  if (["admit", "checks", "artifact"].includes(command)) {
    identity.branch = await defaultBranch(get);
  }
  switch (command) {
    case "admit": {
      const admission = await admissionOrSupersession(get, {
        ...identity,
        actorId: number(env.ADMISSION_ACTOR_ID),
      });
      if (admission.superseded !== undefined) {
        supersede(env, identity.sha, admission.superseded);
      } else if (admission.error !== undefined) {
        throw admission.error;
      }
      break;
    }
    case "checks": {
      const admitted = { ...identity, actorId: number(env.ADMISSION_ACTOR_ID) };
      const deadline = Date.now() + 30 * 60_000;
      let waiting;
      do {
        // While a later push's cancellations are still landing, the moved branch waits.
        const admission = await admissionOrSupersession(get, admitted);
        const result = admission.admitted ? await pushRunsPassed(get, identity) : admission;
        if (result.superseded !== undefined) {
          supersede(env, identity.sha, result.superseded);
          return;
        }
        if (result.passed) {
          await verifyAdmission(get, admitted);
          appendFileSync(env.GITHUB_OUTPUT, "state=passed\n");
          return;
        }
        waiting = result.waiting;
        await pause(30_000);
      } while (Date.now() < deadline);
      throw new Error("Timed out waiting for " + waiting.join(", "));
    }
    case "artifact":
      await verifyArtifact(get, identity, {
        attempt: number(env.BUILD_ATTEMPT),
        digest: env.ARTIFACT_DIGEST,
        id: number(env.ARTIFACT_ID),
      });
      break;
    case "pack": {
      const paths = pack(join(env.GITHUB_WORKSPACE, "app"), identity, inputs);
      invariant(
        paths.every((path) => isAbsolute(path) && /^[a-zA-Z0-9_./-]+$/u.test(path)),
        "Artifact checkout paths cannot contain glob characters",
      );
      appendFileSync(
        env.GITHUB_OUTPUT,
        ["paths<<ARTIFACT_PATHS", ...paths, "ARTIFACT_PATHS", ""].join("\n"),
      );
      break;
    }
    case "prepare":
      prepare(artifact, cwd, { ...identity, buildAttempt: number(env.BUILD_ATTEMPT) }, inputs);
      break;
    case "dry-run":
      process.exitCode = runCf(env, cwd, { dryRun: true }).status ?? 1;
      break;
    case "deploy":
      process.exitCode = runCf(env, cwd, { dryRun: false }).status ?? 1;
      break;
    default:
      throw new Error("Unknown Cloudflare delivery workflow action");
  }
}

if (import.meta.main) {
  await main(process.argv[2], process.env);
}
