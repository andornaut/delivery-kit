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

function exactRun(run, identity, path, workflowId) {
  return (
    run.event === "push" &&
    run.head_branch === identity.branch &&
    run.head_sha === identity.sha &&
    run.repository?.id === identity.repositoryId &&
    run.head_repository?.id === identity.repositoryId &&
    run.workflow_id === workflowId &&
    workflowPath(run.path, path, identity.branch)
  );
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

/** The admitted commit's ci.requiredNames: the one definition of its required jobs. */
export async function requiredNames(get, sha) {
  const file = await get("contents/delivery-kit.json?ref=" + sha);
  invariant(
    file.type === "file" &&
      file.path === "delivery-kit.json" &&
      file.encoding === "base64" &&
      typeof file.content === "string" &&
      positive(file.size) &&
      file.size <= 64 * 1024,
    "The admitted commit must carry a readable delivery-kit.json",
  );
  const bytes = Buffer.from(file.content, "base64");
  invariant(bytes.length === file.size, "Incomplete delivery-kit.json");
  const config = JSON.parse(bytes.toString("utf8"));
  const ci = config?.ci;
  const names = object(ci) ? ci.requiredNames : undefined;
  invariant(
    Array.isArray(names) &&
      names.length > 0 &&
      names.length <= 100 &&
      names.every((name) => typeof name === "string" && name.trim() === name && name.length > 0) &&
      new Set(names).size === names.length,
    "The admitted commit's delivery-kit.json must list distinct ci.requiredNames",
  );
  return names;
}

/**
 * The workflow file of each required name: the newest exact-commit push run of each workflow
 * other than the delivery caller holds the name in one of its last ten attempts. A name that no
 * run holds yet is missing; a name that runs of two workflows hold is refused.
 */
export async function requiredChecks(get, identity, names) {
  const query = new URLSearchParams({
    branch: identity.branch,
    event: "push",
    head_sha: identity.sha,
    per_page: "100",
  });
  const newest = new Map();
  for (const run of rows(await get("actions/runs?" + query), "workflow_runs")) {
    const workflow = /^\.github\/workflows\/([a-zA-Z0-9_-]+\.ya?ml)(?:@|$)/u.exec(run.path)?.[1];
    const path = ".github/workflows/" + workflow;
    if (workflow === undefined || path === callerPath || path === callablePath) {
      continue;
    }
    const prior = newest.get(workflow);
    invariant(
      exactRun(run, identity, path, run.workflow_id) &&
        positive(run.workflow_id) &&
        positive(run.id) &&
        positive(run.run_number) &&
        positive(run.run_attempt) &&
        (prior === undefined ||
          (prior.workflow_id === run.workflow_id && prior.run_number !== run.run_number)),
      "GitHub returned ambiguous workflow run identities",
    );
    if (prior === undefined || run.run_number > prior.run_number) {
      newest.set(workflow, run);
    }
  }
  const owners = new Map();
  for (const [workflow, run] of [...newest].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const held = new Set();
    for (let attempt = run.run_attempt; attempt > Math.max(0, run.run_attempt - 10); attempt--) {
      for (const job of await attemptJobs(get, run, attempt)) {
        held.add(job.name);
      }
    }
    for (const name of names.filter((required) => held.has(required))) {
      invariant(
        !owners.has(name),
        "Required name " +
          JSON.stringify(name) +
          " is a job of both " +
          owners.get(name) +
          " and " +
          workflow,
      );
      owners.set(name, workflow);
    }
  }
  const checks = [];
  for (const name of names.filter((required) => owners.has(required))) {
    const workflow = owners.get(name);
    const check = checks.find((entry) => entry.workflow === workflow);
    if (check === undefined) {
      checks.push({ workflow, jobs: [name] });
    } else {
      check.jobs.push(name);
    }
  }
  return { checks, missing: names.filter((name) => !owners.has(name)) };
}

async function newestRun(get, identity, workflow) {
  const query = new URLSearchParams({
    branch: identity.branch,
    event: "push",
    head_sha: identity.sha,
    per_page: "100",
  });
  const data = await get("actions/workflows/" + workflow.id + "/runs?" + query);
  const runs = rows(data, "workflow_runs");
  invariant(
    runs.every(
      (run) =>
        exactRun(run, identity, workflow.path, workflow.id) &&
        positive(run.id) &&
        positive(run.run_number) &&
        positive(run.run_attempt) &&
        positive(run.check_suite_id),
    ) && new Set(runs.map((run) => run.run_number)).size === runs.length,
    "GitHub returned ambiguous workflow run identities",
  );
  return runs.sort((a, b) => b.run_number - a.run_number)[0];
}

async function requiredWorkflow(get, filename) {
  const workflow = await get("actions/workflows/" + filename);
  invariant(
    positive(workflow.id) && workflow.path === ".github/workflows/" + filename,
    "Required GitHub workflow identity does not match: " + filename,
  );
  return workflow;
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

async function preflightJobNames(get, identity, check) {
  const path = ".github/workflows/" + check.workflow;
  const source = await get("contents/" + path + "?ref=" + identity.sha);
  invariant(
    source.type === "file" && source.path === path,
    "Expected a required workflow file at the admitted commit: " + check.workflow,
  );

  // A producer can start before another workflow's registration, run or jobs are visible.
  // A failed or unfinished run need not have scheduled every job.
  try {
    const workflow = await requiredWorkflow(get, check.workflow);
    const run = await newestRun(get, identity, workflow);
    if (run?.status !== "completed" || run.conclusion !== "success") {
      return false;
    }
    const remaining = new Set(check.jobs);
    const ambiguous = [];
    for (let attempt = run.run_attempt; attempt > Math.max(0, run.run_attempt - 10); attempt--) {
      const jobs = await attemptJobs(get, run, attempt);
      if (jobs.length === 0 || jobs.some((job) => job.status !== "completed")) {
        return false;
      }
      invariant(
        jobs.every((job) => job.run_id === run.id && job.head_sha === identity.sha),
        "Preflight observed jobs outside the exact required workflow run: " + check.workflow,
      );
      for (const name of remaining) {
        const matches = jobs.filter((job) => job.name === name).length;
        if (matches > 1) {
          ambiguous.push(name);
        }
        if (matches > 0) {
          remaining.delete(name);
        }
      }
      if (remaining.size === 0) {
        break;
      }
    }

    const current = await newestRun(get, identity, workflow);
    if (
      current?.id !== run.id ||
      current.run_attempt !== run.run_attempt ||
      current.status !== "completed" ||
      current.conclusion !== "success"
    ) {
      return false;
    }
    invariant(
      remaining.size === 0 && ambiguous.length === 0,
      "Required names missing or ambiguous in the latest completed run of " +
        check.workflow +
        ": " +
        [...remaining, ...ambiguous].map((name) => JSON.stringify(name)).join(", "),
    );
    return true;
  } catch (error) {
    if (error.status === 404) {
      return false;
    }
    throw error;
  }
}

/** The required names whose job-name validation waits for the protected deploy. */
export async function preflightRequiredChecks(get, identity) {
  const names = await requiredNames(get, identity.sha);
  const { checks, missing } = await requiredChecks(get, identity, names);
  const deferred = [...missing];
  for (const check of checks) {
    if (!(await preflightJobNames(get, identity, check))) {
      deferred.push(...check.jobs);
    }
  }
  return names.filter((name) => deferred.includes(name));
}

async function docsOnly(get, identity) {
  const { before, forced, sha } = identity;
  if (forced !== "false" || !shaPattern.test(before) || /^0+$/u.test(before) || before === sha) {
    return false;
  }
  const diff = await get("compare/" + before + "..." + sha + "?per_page=1");
  // The Compare API caps the first page's file list at 300. At the cap the
  // list could omit paths, so it cannot prove a docs-only change.
  return (
    diff.status === "ahead" &&
    diff.base_commit?.sha === before &&
    diff.merge_base_commit?.sha === before &&
    Array.isArray(diff.files) &&
    diff.files.length > 0 &&
    diff.files.length < 300 &&
    diff.files.every(
      (file) =>
        typeof file.filename === "string" &&
        file.filename.startsWith("docs/") &&
        (file.previous_filename === undefined || file.previous_filename.startsWith("docs/")),
    )
  );
}

async function verifyJobs(get, identity, run, { jobs: names }) {
  const remaining = new Set(names);
  // GitHub omits successful jobs from a failed-jobs-only rerun. For each name use
  // its latest occurrence in this run, without falling back past a failing occurrence.
  for (let attempt = run.run_attempt; attempt > Math.max(0, run.run_attempt - 10); attempt--) {
    const jobs = await attemptJobs(get, run, attempt);
    for (const name of remaining) {
      const matching = jobs.filter((job) => job.name === name);
      if (matching.length === 0) {
        continue;
      }
      const [job] = matching;
      const checkId = /\/check-runs\/([1-9][0-9]*)$/u.exec(job.check_run_url ?? "")?.[1];
      const docsSkip = job.conclusion === "skipped" && (await docsOnly(get, identity));
      invariant(
        matching.length === 1 &&
          job.run_id === run.id &&
          job.head_sha === identity.sha &&
          job.status === "completed" &&
          (job.conclusion === "success" || docsSkip) &&
          checkId !== undefined,
        "Required GitHub job failed or has ambiguous identity: " + name,
      );
      const check = await get("check-runs/" + checkId);
      invariant(
        check.id === Number(checkId) &&
          check.name === name &&
          check.head_sha === identity.sha &&
          check.status === "completed" &&
          check.conclusion === job.conclusion &&
          check.app?.slug === "github-actions" &&
          check.check_suite?.id === run.check_suite_id,
        "Required check did not come from the expected GitHub Actions run: " + name,
      );
      remaining.delete(name);
    }
    if (remaining.size === 0) {
      return;
    }
  }
  throw new Error("Required jobs are missing: " + [...remaining].join(", "));
}

export async function checksPassed(get, identity, checks) {
  const verified = [];
  for (const check of checks) {
    const workflow = await requiredWorkflow(get, check.workflow);
    const run = await newestRun(get, identity, workflow);
    if (run === undefined || run.status !== "completed") {
      return false;
    }
    invariant(
      run.conclusion === "success",
      "Newest required GitHub workflow failed: " + check.workflow,
    );
    await verifyJobs(get, identity, run, check);
    verified.push({ run, workflow });
  }
  const stillCurrent = await Promise.all(
    verified.map(async ({ run, workflow }) => {
      const current = await newestRun(get, identity, workflow);
      return current?.id === run.id && current.run_attempt === run.run_attempt;
    }),
  );
  return stillCurrent.every(Boolean);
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
  invariant(workerNamePattern.test(workerName ?? ""), "Invalid worker_name input");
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

function inputPaths({ output }) {
  const names = [relativePath(output), manifestName];
  invariant(
    names.every((name) => /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/u.test(name)) &&
      names[0] !== manifestName &&
      !names[0].startsWith(manifestName + "/"),
    "Artifact inputs must be distinct paths without glob characters",
  );
  return names;
}

export function pack(source, identity, inputs) {
  const [outputName] = inputPaths(inputs);
  const output = beneath(source, outputName);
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

function inspectArtifact(artifact, inputs) {
  const paths = inputPaths(inputs);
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
  inspectArtifact(artifact, inputs);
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
  const output = beneath(artifact, inputs.output);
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

function githubGet(env) {
  return async (path) => {
    const response = await fetch(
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
    if (!response.ok) {
      const error = new Error("GitHub API returned " + response.status + " for " + path);
      error.status = response.status;
      throw error;
    }
    return response.json();
  };
}

async function main(command, env) {
  const identity = {
    actor: env.GITHUB_ACTOR_ID,
    before: env.PUSH_BEFORE,
    attempt: number(env.GITHUB_RUN_ATTEMPT),
    callerRef: env.GITHUB_WORKFLOW_REF,
    callableCommit: env.CALLABLE_SHA,
    callablePath: env.CALLABLE_PATH,
    callableRepository: env.CALLABLE_REPOSITORY,
    event: env.GITHUB_EVENT_NAME,
    forced: env.PUSH_FORCED,
    ref: env.GITHUB_REF,
    repo: env.GITHUB_REPOSITORY,
    repositoryId: number(env.GITHUB_REPOSITORY_ID),
    runId: number(env.GITHUB_RUN_ID),
    sha: env.GITHUB_SHA,
  };
  const get = githubGet(env);
  const artifact = join(env.RUNNER_TEMP, "delivery-artifact");
  const inputs = { output: env.BUILD_OUTPUT, worker: env.WORKER_NAME };
  const cwd = join(env.RUNNER_TEMP, "delivery-cwd");
  if (["admit", "preflight", "checks", "artifact"].includes(command)) {
    identity.branch = await defaultBranch(get);
  }
  switch (command) {
    case "admit":
      await verifyAdmission(get, { ...identity, actorId: number(env.ADMISSION_ACTOR_ID) });
      break;
    case "preflight": {
      const deferred = await preflightRequiredChecks(get, identity);
      console.log(
        deferred.length === 0
          ? "Observed every ci.requiredNames job in completed exact-commit workflow runs."
          : "Job-name validation deferred to the protected deploy for: " +
              deferred.map((name) => JSON.stringify(name)).join(", "),
      );
      break;
    }
    case "checks": {
      const admitted = { ...identity, actorId: number(env.ADMISSION_ACTOR_ID) };
      const names = await requiredNames(get, identity.sha);
      const deadline = Date.now() + 30 * 60_000;
      let missing;
      do {
        await verifyAdmission(get, admitted);
        const required = await requiredChecks(get, identity, names);
        missing = required.missing;
        if (missing.length === 0 && (await checksPassed(get, identity, required.checks))) {
          await verifyAdmission(get, admitted);
          return;
        }
        await pause(30_000);
      } while (Date.now() < deadline);
      throw new Error(
        "Timed out waiting for required GitHub checks" +
          (missing.length === 0
            ? ""
            : "; no exact-commit push run has " +
              missing.map((name) => JSON.stringify(name)).join(", ")),
      );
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
