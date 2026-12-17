// Node adapter: `node dist/cli.js <command> <app> [options]` from the Coordination Kit root, whose
// fake Coordination Kit lists the app's checkout. `run` and `start` also get the case's --notify
// options. Cases are skipped until dist/cli.js exists.
//
// Test hooks the Node implementation honours (environment overrides, never configuration):
// - DELIVERY_KIT_TEST_CLOCK: JSON file {epoch, realStartMs, speed}, plus optional
//   `clock-offsets` lines in the same directory; virtual seconds = epoch + sum(offsets) +
//   (Date.now() - realStartMs) * speed / 1000. Timers scale by the same speed.
// - PATH supplies fake git, docker, gh and claude.
// - DELIVERY_KIT_TEST_LOADAVG: a decimal load reading. ws.hostLoad "ignore" sets it to 0;
//   "real" leaves it unset, so the host's load applies.
// - XDG_DATA_HOME is the fixture's data directory, the base of the external root.
// - The built package is installed into the game's node_modules with a package-lock entry, so
//   the pin guard sees the installed identity equal to the loaded one. A shared-repository
//   (external) fixture installs nothing into the checkout.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Command, Implementation } from "./implementation.ts";
import { KIT_ROOT, SHA, type Workspace, writeJson } from "./workspace.ts";

const CLI = join(KIT_ROOT, "dist", "cli.js");

/**
 * Complete the 1.0 required fields a case leaves out with neutral defaults. Fields a case sets,
 * including deliberately invalid values, pass through unchanged.
 */
export function nodeConfig(ws: Workspace): Record<string, unknown> {
  const c = structuredClone(ws.config) as Record<string, Record<string, unknown>>;
  const identity = c as Record<string, unknown>;
  identity.app ??= ws.game;
  identity.name ??= "Fixture";
  const fill = (section: string, defaults: Record<string, unknown>) => {
    c[section] = { ...defaults, ...(c[section] ?? {}) };
    for (const key of Object.keys(c[section]!))
      if (c[section]![key] === undefined) delete c[section]![key];
  };
  fill("ci", { requiredNames: ["Test"], pollSeconds: 60, timeoutSeconds: 1800 });
  fill("reports", { scheduledTicks: false });
  // Cases spell "no exclusions" as an empty pattern; the configuration omits the field.
  if (c.deploy?.skipPattern === "") delete c.deploy.skipPattern;
  // A slug is required and CI is always watched; an empty slug becomes the fixture slug.
  if (c.git?.github === "") c.git.github = "fixture/game";
  return c;
}

const PACKAGE = "@andornaut/delivery-kit";

/** Install the built bundle as the game's pinned package, once per workspace. */
function installPackage(ws: Workspace): void {
  const installed = join(ws.repo, "node_modules", PACKAGE);
  if (existsSync(join(installed, "dist", "cli.js"))) return;
  const manifest = JSON.parse(readFileSync(join(KIT_ROOT, "package.json"), "utf8")) as {
    version: string;
  };
  mkdirSync(join(installed, "dist"), { recursive: true });
  copyFileSync(CLI, join(installed, "dist", "cli.js"));
  writeJson(join(installed, "package.json"), {
    name: PACKAGE,
    type: "module",
    version: manifest.version,
  });
  const integrity = `sha512-${createHash("sha512").update(readFileSync(CLI)).digest("base64")}`;
  writeJson(join(ws.repo, "package-lock.json"), {
    lockfileVersion: 3,
    name: ws.game,
    packages: {
      "": { devDependencies: { [PACKAGE]: manifest.version }, name: ws.game },
      [`node_modules/${PACKAGE}`]: { dev: true, integrity, version: manifest.version },
    },
  });
}

function env(ws: Workspace): Record<string, string> {
  const base: Record<string, string> = ws.baseEnv();
  if (ws.hostLoad === "ignore") base.DELIVERY_KIT_TEST_LOADAVG = "0";
  return base;
}

function command(ws: Workspace, words: string[]): Command {
  writeJson(ws.configFile, nodeConfig(ws));
  if (!ws.external) installPackage(ws);
  const [verb = "", ...rest] = words;
  const runner = verb === "run" || verb === "start" ? ws.runnerOptions : [];
  return {
    argv: [process.execPath, CLI, verb, ws.game, ...rest, ...runner],
    cwd: ws.coordinationRoot,
    env: env(ws),
  };
}

export const nodeImplementation: Implementation = {
  name: "node",
  available: existsSync(CLI) ? true : "dist/cli.js is not built; Node cases are pending",
  help: (ws, word) => ({
    argv: [process.execPath, CLI, word],
    cwd: ws.coordinationRoot,
    env: ws.baseEnv(),
  }),
  command,
  bare: (ws, words) => ({
    argv: [process.execPath, CLI, ...words],
    cwd: ws.coordinationRoot,
    env: ws.baseEnv(),
  }),
  offer: (ws, branches) =>
    ws.updateControl((c) => {
      c.git = { ...c.git, localMain: branches.length ? (c.sha ?? SHA) : ws.remoteHead };
    }),
  check: (ws) => command(ws, ["check"]),
  status: (ws) => command(ws, ["status"]),
  deliver: (ws, key) => command(ws, ["deliver", "--key", key]),
  run: (ws) => ({ ...command(ws, ["run"]), logFile: join(ws.state, "runner.log") }),
};
