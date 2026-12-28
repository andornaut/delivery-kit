// Scratch workspaces and project checkouts for tests. Every fixture lives under a fresh
// temporary directory.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONFIG_FILE, type DeliveryProject, kitStateDir, loadProject } from "../lib/project.ts";
import { installFakeCoordinationKit } from "./coordination.ts";

/** The IDs of the fixture projects. */
const FIXTURE_PROJECTS = ["archies-dog-walks", "chibis-way-home"] as const;
type FixtureProject = (typeof FIXTURE_PROJECTS)[number];

export function projectConfig(
  project: FixtureProject = "archies-dog-walks",
): Record<string, unknown> {
  return {
    ci: { pollSeconds: 60, timeoutSeconds: 1800 },
    // Distinct minutes: projects of one workspace must not share a scheduled minute.
    cron: project === "archies-dog-walks" ? "0 * * * *" : "30 * * * *",
    deploy: { mode: "cloudflare", skipPattern: "\\.md$" },
    // Commands that pass in a fixture checkout with a README.md.
    gate: ["test -f README.md", "echo checked"],
    schema: 1,
  };
}

/** The GitHub repository each fixture checkout's remote names. */
export const FIXTURE_GITHUB = "owner/game";
export const FIXTURE_GITHUB_URL = `https://github.com/${FIXTURE_GITHUB}.git`;

/**
 * Make `repo` a Git checkout whose one remote, origin, names `url` and has the HEAD `main`.
 * The remote HEAD may name a branch the checkout has not fetched.
 */
export function initCheckout(repo: string, url = FIXTURE_GITHUB_URL, main = "main"): void {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: ["ignore", "ignore", "pipe"] });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", url);
  git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${main}`);
}

interface Fixture {
  readonly base: string;
  /** The workspace, listing every fixture project. */
  readonly workspace: string;
  /** Each fixture project's checkout, holding its delivery-kit.json. */
  readonly repos: Readonly<Record<FixtureProject, string>>;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * A scratch tree: base/workspace as the workspace with a fake Coordination Kit, and
 * base/<project>/delivery-kit.json in a Git checkout for each fixture project.
 */
export function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "delivery-kit-")));
  const workspace = join(base, "workspace");
  mkdirSync(workspace);
  const repos = {} as Record<FixtureProject, string>;
  for (const project of FIXTURE_PROJECTS) {
    repos[project] = join(base, project);
    mkdirSync(repos[project]);
    initCheckout(repos[project]);
    writeJson(join(repos[project], "delivery-kit.json"), projectConfig(project));
  }
  installFakeCoordinationKit(workspace, repos);
  return { base, repos, workspace };
}

/**
 * A fixture project of the Coordination Kit `workspace`, with its bus in
 * `<workspace>/.delivery-kit/projects/<project>/bus`.
 */
export function fixtureProject(
  workspace: string,
  repo: string,
  project: FixtureProject = "archies-dog-walks",
): DeliveryProject {
  const state = join(kitStateDir({ workspace }), "projects", project, "bus");
  return loadProject({
    config: join(repo, CONFIG_FILE),
    id: project,
    repo,
    sharedWith: [],
    state,
  }).project;
}

export function writeFixtureJson(path: string, value: unknown): void {
  writeJson(path, value);
}
