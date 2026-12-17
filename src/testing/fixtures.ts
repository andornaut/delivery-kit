// Scratch delivery workspaces for tests. Every fixture lives under a fresh temporary directory.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function workspaceConfig(): Record<string, unknown> {
  return {
    appStateRoot: "var",
    apps: {
      "archies-dog-walks": { name: "Archie", path: "../archies-dog-walks" },
      "chibis-way-home": { name: "Chibi", path: "../chibis-way-home" },
    },
    schema: 1,
    timezone: "America/Toronto",
  };
}

export function projectConfig(): Record<string, unknown> {
  return {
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
    reports: { scheduledTicks: true },
    resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
    schedule: { departures: ["00"], timezone: "America/Toronto" },
    schema: 1,
  };
}

interface Fixture {
  /** The delivery workspace root. */
  readonly root: string;
  readonly base: string;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** A scratch tree: base/workspace with delivery-workspace.json and base/<app>/delivery-kit.json. */
export function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "delivery-kit-"));
  const root = join(base, "workspace");
  mkdirSync(root);
  writeJson(join(root, "delivery-workspace.json"), workspaceConfig());
  for (const game of ["archies-dog-walks", "chibis-way-home"]) {
    mkdirSync(join(base, game));
    writeJson(join(base, game, "delivery-kit.json"), projectConfig());
  }
  return { base, root };
}

export function writeFixtureJson(path: string, value: unknown): void {
  writeJson(path, value);
}
