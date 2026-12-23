// Scratch Coordination Kit roots and app checkouts for tests. Every fixture lives under a fresh
// temporary directory.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONFIG_FILE, type DeliveryApp, kitStateDir, loadApp } from "../lib/app.ts";
import { installFakeCoordinationKit } from "./coordination.ts";

/** The CPU count fixtures load configurations with, in place of the host's. */
export const FIXTURE_CPUS = 4;

/** The fixture apps by ID, with the display names their Coordination Kit reports. */
export const FIXTURE_APPS = { "archies-dog-walks": "Archie", "chibis-way-home": "Chibi" } as const;
export type FixtureApp = keyof typeof FIXTURE_APPS;

export function projectConfig(app: FixtureApp = "archies-dog-walks"): Record<string, unknown> {
  return {
    ci: { pollSeconds: 60, timeoutSeconds: 1800 },
    // Distinct minutes: apps of one root must not share a scheduled minute.
    cron: app === "archies-dog-walks" ? "0 * * * *" : "30 * * * *",
    deploy: { mode: "cloudflare", skipPattern: "\\.md$" },
    // Commands that pass in a fixture checkout with a README.md.
    gate: ["test -f README.md", "echo checked"],
    loadLimit: 24,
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
  /** The Coordination Kit root, listing every fixture app. */
  readonly root: string;
  /** Each fixture app's checkout, holding its delivery-kit.json. */
  readonly repos: Readonly<Record<FixtureApp, string>>;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * A scratch tree: base/workspace as the Coordination Kit root with a fake Coordination Kit, and
 * base/<app>/delivery-kit.json in a Git checkout for each fixture app.
 */
export function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "delivery-kit-")));
  const root = join(base, "workspace");
  mkdirSync(root);
  const repos = {} as Record<FixtureApp, string>;
  for (const app of Object.keys(FIXTURE_APPS) as FixtureApp[]) {
    repos[app] = join(base, app);
    mkdirSync(repos[app]);
    initCheckout(repos[app]);
    writeJson(join(repos[app], "delivery-kit.json"), projectConfig(app));
  }
  installFakeCoordinationKit(root, repos, { names: FIXTURE_APPS });
  return { base, repos, root };
}

/**
 * A fixture app of the Coordination Kit `root`, with its bus in
 * `<root>/.delivery-kit/apps/<app>/bus`.
 */
export function fixtureApp(
  root: string,
  repo: string,
  app: FixtureApp = "archies-dog-walks",
): DeliveryApp {
  const state = join(kitStateDir({ root }), "apps", app, "bus");
  return loadApp(FIXTURE_CPUS, {
    config: join(repo, CONFIG_FILE),
    id: app,
    name: FIXTURE_APPS[app],
    repo,
    sharedWith: [],
    state,
  }).app;
}

export function writeFixtureJson(path: string, value: unknown): void {
  writeJson(path, value);
}
