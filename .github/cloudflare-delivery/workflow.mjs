import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const callerPath = ".github/workflows/delivery-artifact.yml";
const callablePath = ".github/workflows/cloudflare-delivery.yml";
const callerBuildName = "Protected delivery / Build delivery artifact";
const manifestName = "delivery-kit-manifest.json";
const shaPattern = /^[0-9a-f]{40}$/u;
const directoryLimit = 100_000;
const bytesLimit = 2 * 1024 ** 3;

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

function workflowPath(actual, expected) {
  return [expected, expected + "@main", expected + "@refs/heads/main"].includes(actual);
}

function exactRun(run, identity, path, workflowId) {
  return (
    run.event === "push" &&
    run.head_branch === "main" &&
    run.head_sha === identity.sha &&
    run.repository?.id === identity.repositoryId &&
    run.head_repository?.id === identity.repositoryId &&
    run.workflow_id === workflowId &&
    workflowPath(run.path, path)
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

export async function verifyAdmission(get, identity) {
  const { actorId, callableCommit, callableRepository, ref, repo, runId, sha } = identity;
  invariant(
    identity.event === "push" &&
      ref === "refs/heads/main" &&
      identity.callerRef === repo + "/" + callerPath + "@refs/heads/main" &&
      identity.callablePath === callablePath &&
      Number(identity.actor) === actorId &&
      shaPattern.test(sha) &&
      shaPattern.test(callableCommit),
    "Expected an exact main push by the authorized delivery actor through the canonical caller",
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
    const [main, tag] = await Promise.all([
      get("git/ref/heads/main"),
      get("git/ref/tags/delivery-kit-admitted/" + sha),
    ]);
    invariant(
      main.ref === "refs/heads/main" && main.object?.type === "commit" && main.object?.sha === sha,
      "The admitted commit is no longer current main",
    );
    invariant(
      tag.ref === "refs/tags/delivery-kit-admitted/" + sha &&
        tag.object?.type === "commit" &&
        tag.object?.sha === sha,
      "The exact lightweight admission tag is required",
    );
  } catch (error) {
    if (error.status === 404) {
      throw new Error("The exact main ref and admission tag must be visible", { cause: error });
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
      run.head_branch === "main" &&
      run.head_sha === identity.sha,
    "The immutable artifact does not match this repository, run, attempt and commit",
  );
}

export function requiredChecks(text) {
  const checks = JSON.parse(text);
  invariant(
    Array.isArray(checks) && checks.length > 0 && checks.length <= 10,
    "Required check workflows are missing",
  );
  const files = new Set();
  for (const check of checks) {
    invariant(
      object(check) &&
        Object.keys(check).length === 2 &&
        typeof check.workflow === "string" &&
        /^[a-zA-Z0-9_-]+\.ya?ml$/u.test(check.workflow) &&
        ![callerPath, callablePath].includes(".github/workflows/" + check.workflow) &&
        !files.has(check.workflow) &&
        Array.isArray(check.jobs) &&
        check.jobs.length > 0 &&
        check.jobs.length <= 20 &&
        check.jobs.every(
          (job) => typeof job === "string" && job.trim() === job && job.length > 0,
        ) &&
        new Set(check.jobs).size === check.jobs.length,
      "Required checks must name distinct independent workflow files and jobs",
    );
    files.add(check.workflow);
  }
  return checks;
}

export async function verifyRequiredCheckCoverage(get, sha, checks) {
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
  const required = config?.ci?.requiredNames;
  const jobs = checks.flatMap(({ jobs }) => jobs);
  invariant(
    Array.isArray(required) &&
      required.length > 0 &&
      required.every((name) => typeof name === "string" && name.length > 0) &&
      required.length === jobs.length &&
      new Set(required).size === required.length &&
      new Set(jobs).size === jobs.length &&
      required.every((name) => jobs.includes(name)),
    "The callable's required jobs must exactly match ci.requiredNames in delivery-kit.json",
  );
}

async function newestRun(get, identity, workflow) {
  const query = new URLSearchParams({
    branch: "main",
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

async function attemptJobs(get, run, attempt) {
  return rows(
    await get("actions/runs/" + run.id + "/attempts/" + attempt + "/jobs?per_page=100"),
    "jobs",
  );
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

export async function preflightRequiredChecks(get, identity, checks) {
  await verifyRequiredCheckCoverage(get, identity.sha, checks);
  const deferred = [];
  for (const check of checks) {
    if (!(await preflightJobNames(get, identity, check))) {
      deferred.push(check.workflow);
    }
  }
  return deferred;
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

async function verifyJobs(get, identity, run, { jobs: names, workflow }) {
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
      const docsSkip =
        job.conclusion === "skipped" &&
        workflow === "test.yml" &&
        name === "Test" &&
        names.includes("Changes") &&
        (await docsOnly(get, identity));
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

function inspectAssets(directory) {
  let entries = 0;
  let bytes = 0;
  function visit(path) {
    invariant(lstatSync(path).isDirectory(), "Deploy output must be a real directory");
    for (const name of readdirSync(path)) {
      entries++;
      relativePath(name);
      invariant(
        entries <= directoryLimit &&
          !/^(?:\.git|\.github|\.wrangler|\.npmrc|\.env(?:\..*)?|\.dev\.vars(?:\..*)?|node_modules|tsconfig\.json|jsconfig\.json)$/iu.test(
            name,
          ),
        "Deploy output contains unsupported files",
      );
      const child = join(path, name);
      const stat = lstatSync(child);
      if (stat.isDirectory()) {
        visit(child);
      } else {
        bytes += plainFile(child, bytesLimit).size;
        invariant(bytes <= bytesLimit, "Deploy output exceeds the size limit");
      }
    }
  }
  visit(directory);
  invariant(entries > 0, "Deploy output is empty");
}

function inputPaths({ config, output }) {
  const names = [relativePath(output), relativePath(config), manifestName];
  invariant(
    names.every((name) => /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/u.test(name)) &&
      names.every((name, index) =>
        names.every(
          (other, otherIndex) =>
            index === otherIndex || (name !== other && !other.startsWith(name + "/")),
        ),
      ),
    "Artifact inputs must be distinct paths without glob characters",
  );
  return names;
}

export function pack(source, identity, inputs) {
  const [outputName, configName] = inputPaths(inputs);
  const output = beneath(source, outputName);
  const config = beneath(source, configName);
  const manifest = join(source, manifestName);
  plainFile(config, 64 * 1024);
  inspectAssets(output);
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
  return [output, config, manifest];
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

// Only options used by the supported asset and prebuilt JS Worker deployments are accepted.
const configKeys = new Set([
  "$schema",
  "account_id",
  "assets",
  "compatibility_date",
  "compatibility_flags",
  "main",
  "name",
  "observability",
  "preview_urls",
  "routes",
  "workers_dev",
]);
const assetKeys = new Set([
  "binding",
  "directory",
  "html_handling",
  "not_found_handling",
  "run_worker_first",
]);

export function deployConfig(value, artifact, inputs) {
  invariant(
    object(value) &&
      Object.keys(value).every((key) => configKeys.has(key)) &&
      typeof value.name === "string" &&
      /^[a-z0-9][a-z0-9-]*$/u.test(value.name) &&
      typeof value.account_id === "string" &&
      /^[a-f0-9]{32}$/u.test(value.account_id) &&
      object(value.assets) &&
      Object.keys(value.assets).every((key) => assetKeys.has(key)),
    "Unsupported Wrangler deployment config",
  );
  const configDir = posix.dirname(relativePath(inputs.config));
  const output = relativePath(inputs.output);
  const assets = posix.join(configDir, relativePath(value.assets.directory));
  invariant(
    assets === output,
    "Wrangler assets.directory must identify the declared deploy output",
  );
  const config = { ...value };
  delete config.$schema;
  if (config.main !== undefined) {
    const entry = posix.join(configDir, relativePath(config.main));
    invariant(
      entry.startsWith(output + "/") && /\.(?:mjs|js)$/u.test(entry),
      "Worker entry must be prebuilt JS inside the deploy output",
    );
    const suffix = entry.slice(output.length + 1);
    plainFile(beneath(beneath(artifact, output), suffix), bytesLimit);
    config.main = "assets/" + suffix;
  }
  return { ...config, assets: { ...config.assets, directory: "./assets" } };
}

function validateConfigKeys(node) {
  if (node.type === "object") {
    const keys = node.children.map((property) => property.children[0].value);
    invariant(
      new Set(keys).size === keys.length &&
        keys.every((key) => !["__proto__", "constructor", "prototype"].includes(key)),
      "Unexpected duplicate or reserved Wrangler config key",
    );
  }
  for (const child of node.children ?? []) {
    validateConfigKeys(child);
  }
}

export async function prepare(artifact, cwd, identity, inputs) {
  inspectArtifact(artifact, inputs);
  const manifestPath = join(artifact, manifestName);
  const configPath = beneath(artifact, inputs.config);
  const output = beneath(artifact, inputs.output);
  plainFile(manifestPath, 4096);
  plainFile(configPath, 64 * 1024);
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
  inspectAssets(output);
  const { getNodeValue, parseTree } = await import("jsonc-parser");
  const errors = [];
  const tree = parseTree(readFileSync(configPath, "utf8"), errors, { allowTrailingComma: true });
  invariant(tree !== undefined && errors.length === 0, "Invalid Wrangler JSONC config");
  validateConfigKeys(tree);
  const config = deployConfig(getNodeValue(tree), artifact, inputs);
  mkdirSync(cwd, { mode: 0o700 });
  renameSync(output, join(cwd, "assets"));
  writeFileSync(join(cwd, "wrangler.json"), JSON.stringify(config), { mode: 0o600 });
}

function githubGet(env) {
  return async (path) => {
    const response = await fetch(
      env.GITHUB_API_URL + "/repos/" + env.GITHUB_REPOSITORY + "/" + path,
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
  const inputs = { config: env.WRANGLER_CONFIG, output: env.OUTPUT_DIRECTORY };
  switch (command) {
    case "admit":
      await verifyAdmission(get, { ...identity, actorId: number(env.ADMISSION_ACTOR_ID) });
      break;
    case "preflight": {
      const deferred = await preflightRequiredChecks(
        get,
        identity,
        requiredChecks(env.REQUIRED_CHECKS),
      );
      console.log("Required-check coverage matches the admitted commit's delivery-kit.json.");
      console.log(
        deferred.length === 0
          ? "Observed all required job names in completed exact-commit workflow runs."
          : "Job-name validation deferred to the protected deploy for: " + deferred.join(", "),
      );
      break;
    }
    case "checks": {
      const admitted = { ...identity, actorId: number(env.ADMISSION_ACTOR_ID) };
      const checks = requiredChecks(env.REQUIRED_CHECKS);
      await verifyRequiredCheckCoverage(get, identity.sha, checks);
      const deadline = Date.now() + 30 * 60_000;
      do {
        await verifyAdmission(get, admitted);
        if (await checksPassed(get, identity, checks)) {
          await verifyAdmission(get, admitted);
          return;
        }
        await pause(30_000);
      } while (Date.now() < deadline);
      throw new Error("Timed out waiting for required GitHub checks");
    }
    case "artifact":
      await verifyArtifact(get, identity, {
        attempt: number(env.BUILD_ATTEMPT),
        digest: env.ARTIFACT_DIGEST,
        id: number(env.ARTIFACT_ID),
      });
      break;
    case "pack": {
      const paths = pack(join(env.GITHUB_WORKSPACE, "game"), identity, inputs);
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
      await prepare(
        artifact,
        join(env.RUNNER_TEMP, "delivery-cwd"),
        {
          ...identity,
          buildAttempt: number(env.BUILD_ATTEMPT),
        },
        inputs,
      );
      break;
    default:
      throw new Error("Unknown Cloudflare delivery workflow action");
  }
}

if (import.meta.main) {
  await main(process.argv[2], process.env);
}
