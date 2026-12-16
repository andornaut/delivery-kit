// Scratch game-coordinator trees for tests. Every fixture lives under a fresh temporary directory.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CLAUDE_TECH = "00000000-0000-4000-8000-000000000001";
export const CODEX_TECH = "00000000-0000-4000-8000-000000000002";
export const CLAUDE_COORDINATOR = "00000000-0000-4000-8000-000000000003";

function coordinatorConfig(): Record<string, unknown> {
  return {
    appStateRoot: "var",
    apps: {
      "archies-dog-walks": {
        name: "Archie",
        path: "../archies-dog-walks",
        roles: ["archies-dog-walks/art", "archies-dog-walks/gameplay", "archies-dog-walks/tech"],
      },
      "chibis-way-home": {
        name: "Chibi",
        path: "../chibis-way-home",
        roles: ["chibis-way-home/art", "chibis-way-home/gameplay", "chibis-way-home/tech"],
      },
    },
    kits: { "art-kit": { path: "../art-kit" }, "delivery-kit": { path: "../delivery-kit" } },
    permissions: {},
    schema: 1,
    sharedRoles: ["game-coordinator", "art-kit", "delivery-kit", "game-kit"],
    timezone: "America/Toronto",
    wakeMinutes: [20, 50],
  };
}

export function projectConfig(project: string): Record<string, unknown> {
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
    reports: {
      project,
      recipient: "game-coordinator",
      scheduledTicks: true,
      workerParents: ["game-coordinator"],
    },
    resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
    schedule: { departures: ["00"], timezone: "America/Toronto" },
    schema: 1,
  };
}

export function registryInput(): Record<string, unknown> {
  return {
    harness: "claude",
    host: { nativeProjectId: "project-1", root: "." },
    operations: {
      "archies-dog-walks": { activation: { marker: "adopt-1" }, busOwner: "game-coordinator" },
    },
    roles: {
      "archies-dog-walks/tech": {
        activation: { checkpoint: "var/handoffs/tech.json", marker: "tech-1" },
        branch: "claude-tech",
        conversations: { claude: CLAUDE_TECH, codex: CODEX_TECH },
        ownership: "active",
        phase: "active",
        worktree: "../archies-dog-walks/.worktrees/tech",
      },
      "game-coordinator": {
        conversations: { claude: CLAUDE_COORDINATOR },
        ownership: "active",
        worktree: ".",
      },
    },
    schema: 1,
    transfers: [],
  };
}

interface Fixture {
  /** The game-coordinator root. */
  readonly root: string;
  readonly base: string;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** A scratch tree: base/game-coordinator with coordination-kit.json and base/<game>/delivery-kit.json per game. */
export function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "delivery-kit-"));
  const root = join(base, "game-coordinator");
  mkdirSync(root);
  writeJson(join(root, "coordination-kit.json"), coordinatorConfig());
  const fixture = new URL("../../tests/contract/lib/delivery-fixture.mjs", import.meta.url);
  writeFileSync(
    join(root, "fixture-delivery-adapter.mjs"),
    `process.env.DELIVERY_FIXTURE_AUTH = "implicit";\n` +
      `await import(${JSON.stringify(fileURLToPath(fixture))});\n`,
  );
  writeJson(join(root, "delivery-adapter.json"), {
    path: "fixture-delivery-adapter.mjs",
    schema: 1,
  });
  for (const [game, project] of [
    ["archies-dog-walks", "Archie"],
    ["chibis-way-home", "Chibi"],
  ] as const) {
    mkdirSync(join(base, game));
    writeJson(join(base, game, "delivery-kit.json"), projectConfig(project));
  }
  return { base, root };
}

export function writeFixtureJson(path: string, value: unknown): void {
  writeJson(path, value);
}
