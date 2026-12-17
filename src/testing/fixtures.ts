// Scratch Coordination Kit roots and app checkouts for tests. Every fixture lives under a fresh
// temporary directory.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONFIG_FILE, type DeliveryApp, kitStateDir, loadApp } from "../lib/app.ts";
import { installFakeCoordinationKit } from "./coordination.ts";

/** The fixture apps by ID, with their display names. */
export const FIXTURE_APPS = { "archies-dog-walks": "Archie", "chibis-way-home": "Chibi" } as const;
export type FixtureApp = keyof typeof FIXTURE_APPS;

export function projectConfig(app: FixtureApp = "archies-dog-walks"): Record<string, unknown> {
  return {
    app,
    ci: { pollSeconds: 60, requiredNames: ["Lint", "Test"], timeoutSeconds: 1800 },
    deploy: { mode: "cloudflare", skipPattern: "\\.md$" },
    gate: {
      image: "node:24.21.0",
      install: "npm ci",
      steps: [
        { name: "lint", run: "npm run lint" },
        { name: "test", run: "npm test -- --maxWorkers=4" },
      ],
    },
    git: { github: "owner/game", main: "main", remote: "origin" },
    name: FIXTURE_APPS[app],
    reports: { scheduledTicks: true },
    resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
    // Distinct minutes: apps of one root must not share a scheduled minute.
    schedule: { minutes: [app === "archies-dog-walks" ? "00" : "30"] },
    schema: 1,
  };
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
 * base/<app>/delivery-kit.json for each fixture app.
 */
export function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "delivery-kit-")));
  const root = join(base, "workspace");
  mkdirSync(root);
  const repos = {} as Record<FixtureApp, string>;
  for (const app of Object.keys(FIXTURE_APPS) as FixtureApp[]) {
    repos[app] = join(base, app);
    mkdirSync(repos[app]);
    writeJson(join(repos[app], "delivery-kit.json"), projectConfig(app));
  }
  installFakeCoordinationKit(root, repos);
  return { base, repos, root };
}

/** A fixture app of the Coordination Kit `root`, with its bus in `<root>/.delivery-kit`. */
export function fixtureApp(
  root: string,
  repo: string,
  app: FixtureApp = "archies-dog-walks",
): DeliveryApp {
  const state = join(kitStateDir({ root }), "apps", app, "bus");
  return loadApp({ config: join(repo, CONFIG_FILE), id: app, repo, state }).app;
}

export function writeFixtureJson(path: string, value: unknown): void {
  writeJson(path, value);
}
