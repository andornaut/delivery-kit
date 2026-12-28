// Fake external tools for contract cases. Each PATH entry is a shell wrapper that runs
// `node fake-tool.mjs <tool> ...args`. Behaviour is read from DK_FAKE_DIR/control.json on
// every invocation, so a case can change it while a resident runner keeps running.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , tool, ...args] = process.argv;
// Public identity helpers deliberately discard harness environment variables.
if (tool === "git" && args[0] === "--no-replace-objects" && args.includes("--git-dir"))
  passthrough("/usr/bin/git", args);
const dir = process.env.DK_FAKE_DIR;
if (!dir) {
  process.stderr.write("fake tool: DK_FAKE_DIR is required\n");
  process.exit(97);
}
const control = readJson(join(dir, "control.json"), {});
const identity = readJson(join(dir, "identity.json"), {});
const sha = control.sha ?? identity.sha;
const BASE = "b".repeat(40);
const remoteHeadFile = join(dir, "remote-head");
const remoteAdmissionFile = join(dir, "remote-admission.json");

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function log(extra = {}) {
  appendFileSync(
    join(dir, "calls.jsonl"),
    JSON.stringify({ tool, args, cwd: process.cwd(), ...extra }) + "\n",
  );
}

function remoteHead() {
  return existsSync(remoteHeadFile) ? readFileSync(remoteHeadFile, "utf8").trim() : BASE;
}

function realBinary(name) {
  for (const prefix of ["/usr/bin", "/bin", "/usr/local/bin"]) {
    const path = join(prefix, name);
    if (existsSync(path)) return path;
  }
  return name;
}

function passthrough(binary, argv) {
  const result = spawnSync(binary, argv, { stdio: "inherit" });
  process.exit(result.status ?? 1);
}

function git() {
  const behaviour = control.git ?? {};
  let rest = args;
  while (rest[0] === "-C" || rest[0] === "-c") rest = rest.slice(2);
  const [command] = rest;
  log();
  if (behaviour.real) passthrough(realBinary("git"), args);
  const last = rest.at(-1) ?? "";
  const out = (text) => process.stdout.write(text);
  switch (command) {
    case "rev-parse":
      if (
        behaviour.localMain &&
        ["main", "refs/heads/main", "refs/heads/main^{commit}"].includes(last)
      ) {
        out(`${behaviour.localMain}\n`);
      } else if (last.startsWith("origin/") || last.startsWith("refs/remotes/"))
        out(`${remoteHead()}\n`);
      else passthrough("/usr/bin/git", args);
      return 0;
    case "check-ignore":
    case "config":
    case "ls-files":
    case "ls-tree":
    case "remote":
    case "symbolic-ref":
      passthrough("/usr/bin/git", args);
      break;
    case "ls-remote": {
      const requested = rest.filter((arg) => arg.startsWith("refs/"));
      const refs = { "refs/heads/main": remoteHead(), ...readJson(remoteAdmissionFile, {}) };
      const matching = Object.entries(refs).filter(
        ([ref]) => requested.length === 0 || requested.includes(ref),
      );
      for (const [ref, head] of matching) out(`${head}\t${ref}\n`);
      return matching.length === 0 && rest.includes("--exit-code") ? 2 : 0;
    }
    case "merge-base":
      // Whether a commit is on the remote-tracking branch.
      if (last.startsWith("refs/remotes/")) return rest.at(-2) === remoteHead() ? 0 : 1;
      out(`${BASE}\n`);
      return 0;
    case "diff": {
      const separator = rest.includes("-z") ? "\0" : "\n";
      const files = behaviour.files ?? "src/example.ts";
      out(files.replaceAll("\n", separator) + separator);
      return 0;
    }
    case "log":
      out(`${sha} fixture\n`);
      return 0;
    case "worktree":
      passthrough("/usr/bin/git", args);
      break;
    case "push": {
      const refs = readJson(remoteAdmissionFile, {});
      for (const refspec of rest) {
        const [source, target] = refspec.split(":");
        if (target?.startsWith("refs/tags/delivery-kit-admitted/")) refs[target] = source;
      }
      writeFileSync(remoteAdmissionFile, JSON.stringify(refs));
      writeFileSync(remoteHeadFile, sha);
      return 0;
    }
    default:
      return 0;
  }
}

/**
 * A scripted CI run ({id, name, status, conclusion, jobs?}) as a push workflow run of `commit`
 * on main in `repository`. A run without jobs has one job named after it.
 */
function pushRun(repository, commit, run) {
  return {
    conclusion: run.conclusion,
    event: "push",
    head_branch: "main",
    head_sha: commit,
    id: run.id,
    name: run.name,
    path: `.github/workflows/${run.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}.yml`,
    repository: { full_name: repository },
    run_attempt: 1,
    status: run.status,
    workflow_id: run.id,
  };
}

/** The scripted CI responses: push runs by commit, and each run's jobs. */
function ciResponse(behaviour, path, query) {
  const repository = /^repos\/([^/]+\/[^/]+)\//u.exec(path)?.[1] ?? "";
  if (path === `repos/${repository}/actions/runs`) {
    const commit = query.get("head_sha") ?? "";
    const runs = behaviour.checks?.[commit] ?? behaviour.default ?? [];
    return {
      total_count: runs.length,
      workflow_runs: runs.map((run) => pushRun(repository, commit, run)),
    };
  }
  const id = Number(/\/actions\/runs\/(\d+)\/attempts\/1\/jobs$/u.exec(path)?.[1]);
  const scripted = [...Object.values(behaviour.checks ?? {}), behaviour.default ?? []].flat();
  const run = scripted.find((candidate) => candidate.id === id);
  if (run === undefined) return undefined;
  const jobs = run.jobs ?? [{ conclusion: run.conclusion, name: run.name, status: run.status }];
  return { jobs, total_count: jobs.length };
}

function gh() {
  const behaviour = control.gh ?? {};
  log();
  const endpoint = args.find((arg) => /^\/?repos\//u.test(arg)) ?? "";
  const [path, search] = endpoint.replace(/^\//u, "").split("?");
  const response =
    readJson(join(dir, "github-actions.json"), {})[path] ??
    ciResponse(behaviour, path, new URLSearchParams(search ?? ""));
  if (response === undefined) {
    process.stderr.write(`fake gh: no fixture for ${endpoint}\n`);
    return 1;
  }
  process.stdout.write(JSON.stringify(response) + "\n");
  return 0;
}

const handlers = {
  gh,
  git,
};
const handler = handlers[tool];
if (!handler) {
  process.stderr.write(`fake tool: unknown ${tool}\n`);
  process.exit(98);
}
process.exit(handler());
