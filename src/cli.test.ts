import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createRegistry,
  type Registry,
} from "../tests/contract/node_modules/@andornaut/coordination-kit/dist/registry.js";
import {
  appLayout,
  loadLayout,
} from "../tests/contract/node_modules/@andornaut/coordination-kit/dist/shared.js";
import { main, USAGE } from "./cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "./lib/cli.ts";
import { makeFixture, projectConfig, registryInput, writeFixtureJson } from "./testing/fixtures.ts";

const CHECK_CONFIG_HINT = "Hint: Run delivery-kit check-config --help for accepted syntax.\n";

async function run(
  root: string,
  ...argv: string[]
): Promise<{ code: number; out: string; err: string }> {
  return invoke("--root", root, ...argv);
}

async function invoke(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: "/nonexistent", env: {}, err: (text) => (err += text), out: (text) => (out += text) },
    argv,
  );
  return { code, err, out };
}

function withRegistry(root: string): void {
  createRegistry(
    () => new Date("2026-11-26T00:00:00Z"),
    loadLayout(root),
    registryInput() as unknown as Omit<Registry, "revision" | "updatedAt">,
  );
}

describe("check-config", () => {
  it("accepts coordination-kit.json and every app before a registry exists", async () => {
    const { root } = makeFixture();
    const result = await run(root, "check-config");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(result.out).toContain(
      "archies-dog-walks, chibis-way-home; coordinated delivery adapter",
    );
  });

  it("checks hosted Delivery Kit workflow and action pins against the installed source", async () => {
    const { base, root } = makeFixture();
    const app = join(base, "chibis-way-home");
    const workflow = join(app, ".github/workflows/test.yml");
    const installed = join(app, "node_modules/@andornaut/delivery-kit");
    mkdirSync(join(app, ".github/workflows"), { recursive: true });
    mkdirSync(installed, { recursive: true });
    const source = "a".repeat(40);
    writeFileSync(join(installed, "SOURCE_COMMIT"), source);
    const configure = (action: string) =>
      writeFileSync(
        workflow,
        [
          "jobs:",
          "  delivery:",
          `    uses: andornaut/delivery-kit/.github/workflows/cloudflare-delivery.yml@${source}`,
          "  test:",
          "    steps:",
          `      - uses: 'andornaut/delivery-kit/.github/actions/delivery-admission@${action}'`,
          "      # uses: andornaut/delivery-kit/.github/actions/delivery-admission@ignored",
        ].join("\n"),
      );
    configure("v12.2.0");
    const refused = await run(root, "check-config", "--app", "chibis-way-home");
    expect(refused.code).toBe(EXIT_INVALID);
    expect(refused.err).toContain(`v12.2.0 must match installed source ${source}`);
    configure(source);
    expect((await run(root, "check-config", "--app", "chibis-way-home")).code).toBe(EXIT_OK);
  });

  it("rejects a non-main Cloudflare branch and supports it when deployment is disabled", async () => {
    const { base, root } = makeFixture();
    const path = join(base, "chibis-way-home/delivery-kit.json");
    const config = {
      ...projectConfig("Chibi"),
      git: { github: "owner/game", main: "release", remote: "origin" },
    };
    writeFixtureJson(path, config);
    const result = await run(root, "check-config", "--app", "chibis-way-home");
    expect(result).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(result.err).toContain(
      `${path}: /git/main: hosted Cloudflare delivery requires refs/heads/main`,
    );

    writeFixtureJson(path, { ...config, deploy: { mode: "none" } });
    expect(await run(root, "check-config", "--app", "chibis-way-home")).toMatchObject({
      code: EXIT_OK,
      err: "",
    });
  });

  it("resolves addressed role names against the registry", async () => {
    const { base, root } = makeFixture();
    withRegistry(root);
    expect((await run(root, "check-config")).out).toContain("coordinated delivery adapter");
    const config = projectConfig("Chibi");
    (config.reports as Record<string, unknown>).workerParents = [
      "game-coordinator",
      "chibis-way-home/tech",
    ];
    writeFixtureJson(join(base, "chibis-way-home/delivery-kit.json"), config);
    const result = await run(root, "check-config");
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.err).toContain("no registered role named chibis-way-home/tech");
  });

  it("validates .coordination-kit/route.json and names the exact edit for a schema 1 route", async () => {
    const { root } = makeFixture();
    withRegistry(root);
    const layout = loadLayout(root);
    mkdirSync(layout.varDir, { recursive: true });
    const route = {
      host: "archies-dog-walks",
      state: "active",
      targets: ["archies-dog-walks/tech"],
    };
    writeFixtureJson(layout.routeFile, { ...route, schema: 2 });
    expect((await run(root, "check-config")).code).toBe(EXIT_OK);
    writeFixtureJson(layout.routeFile, { ...route, monitor: "game-coordinator", schema: 1 });
    const legacy = await run(root, "check-config");
    expect(legacy.code).toBe(EXIT_INVALID);
    expect(legacy.err).toContain(
      '.coordination-kit/route.json: review route schema 1 is not supported: remove "monitor" and set "schema" to 2',
    );
    writeFixtureJson(layout.routeFile, { ...route, schema: 2, targets: ["game-coordinator"] });
    expect((await run(root, "check-config")).err).toContain(
      "active route targets must not include the recipient game-coordinator",
    );
  });

  it("accepts a game config without reports.project", async () => {
    const { base, root } = makeFixture();
    withRegistry(root);
    const config = projectConfig("Chibi");
    const reports = config.reports as Record<string, unknown>;
    delete reports.project;
    writeFixtureJson(join(base, "chibis-way-home/delivery-kit.json"), config);
    expect(await run(root, "check-config")).toMatchObject({ code: EXIT_OK, err: "" });
  });

  it("names the canonical workspace file for a mismatched reports.project", async () => {
    const { base, root } = makeFixture();
    writeFixtureJson(join(base, "chibis-way-home/delivery-kit.json"), projectConfig("Archie"));
    const result = await run(root, "check-config");
    expect(result).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(result.err).toContain(
      "/reports/project must be Chibi, the name in coordination-kit.json",
    );
  });

  it("refuses the old workspace config path", async () => {
    const { root } = makeFixture();
    renameSync(join(root, "coordination-kit.json"), join(root, "config.json"));
    const result = await run(root, "check-config");
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.err).toContain("configure coordinated delivery in coordination-kit.json");
  });

  it("limits checks to the selected app", async () => {
    const { base, root } = makeFixture();
    writeFixtureJson(join(base, "chibis-way-home/delivery-kit.json"), projectConfig("Archie"));
    expect(await run(root, "check-config", "--app=archies-dog-walks")).toMatchObject({
      code: EXIT_OK,
      err: "",
    });
    expect(await run(root, "check-config", "--app", "nope")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unknown app: nope\n${CHECK_CONFIG_HINT}`,
      out: "",
    });
  });
});

describe("app selection", () => {
  it("identifies app status through either supported form", async () => {
    const { root } = makeFixture();
    const neutral = await run(root, "status", "--app", "archies-dog-walks");
    expect(neutral).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(neutral.out)).toMatchObject({
      appId: "archies-dog-walks",
    });
    expect(await run(root, "status", "--scope=app:archies-dog-walks")).toEqual(neutral);
    expect(await run(root, "status", "--scope", "archies-dog-walks")).toEqual(neutral);
    expect(await run(root, "status")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("select an app with --app or --scope"),
      out: "",
    });
    const invalidScopes = [
      ["--scope", "kit:archies-dog-walks"],
      ["--scope", "app:"],
      ["--scope", "archies-dog-walks", "--app", "archies-dog-walks"],
      ["--scope", "archies-dog-walks", "--scope=chibis-way-home"],
    ];
    await Promise.all(
      invalidScopes.map(async (args) => {
        expect(await run(root, "status", ...args)).toMatchObject({
          code: EXIT_USAGE,
          err: expect.stringContaining("Hint: Run delivery-kit status --help"),
          out: "",
        });
      }),
    );
  });

  it("keeps the app selector required for mutations in single-app workspaces", async () => {
    const root = join(makeFixture().base, "archies-dog-walks");
    writeFixtureJson(join(root, "delivery-workspace.json"), {
      schema: 1,
      timezone: "UTC",
      apps: { "archies-dog-walks": { name: "Archie", path: "." } },
    });
    const usage = { code: EXIT_USAGE, out: "" };
    expect(await run(root, "request", "--id", "retry")).toMatchObject(usage);
    expect(await run(root, "runner", "run")).toMatchObject(usage);
    expect(await run(root, "runner", "stop")).toMatchObject(usage);
  });

  it.each([
    {
      diagnostic: "Unknown option '--game'",
      selectors: ["--app", "archies-dog-walks", "--game=archies-dog-walks"],
    },
    {
      diagnostic: "--app is given more than once",
      selectors: ["--app=archies-dog-walks", "--app", "chibis-way-home"],
    },
    {
      diagnostic: "Unknown option '--game'",
      selectors: ["--game", "archies-dog-walks"],
    },
  ])(
    "rejects ambiguous selectors without creating delivery state ($diagnostic)",
    async ({ diagnostic, selectors }) => {
      const { root } = makeFixture();
      withRegistry(root);
      const layout = loadLayout(root);
      const result = await run(
        root,
        "control",
        ...selectors,
        "--state",
        "paused",
        "--reason",
        "test",
        "--requester",
        "game-coordinator",
      );
      expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err).toContain(diagnostic);
      for (const game of Object.keys(layout.config.apps)) {
        expect(existsSync(appLayout(layout, game).busDir)).toBe(false);
      }
      expect(await run(root, "check-config", ...selectors)).toEqual({
        code: EXIT_USAGE,
        err: `delivery-kit: ${diagnostic}\n${CHECK_CONFIG_HINT}`,
        out: "",
      });
    },
  );
});

describe("dispatcher", () => {
  it("shows syntax help for invalid runner arguments and only the cause for a startup failure", async () => {
    const { root } = makeFixture();
    const args = ["run", "--app", "archies-dog-walks"];
    const syntax = await run(root, ...args, "--unknown");
    expect(syntax.code).toBe(EXIT_USAGE);
    expect(syntax.err).toContain("Hint: Run delivery-kit run --help");

    const { busDir } = appLayout(loadLayout(root), "archies-dog-walks");
    mkdirSync(join(busDir, "runner.lock"), { recursive: true });
    const failure = await run(root, ...args);
    expect(failure).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(failure.err).toContain("runner.lock");
    expect(failure.err).not.toContain("--help");
    expect(await run(root, "runner", ...args)).toEqual(failure);
    expect(await invoke("runner", "run", "--help")).toMatchObject({
      code: EXIT_OK,
      out: expect.stringContaining("usage: delivery-kit runner run --app ID"),
    });
  });

  it("prints help for the named command without loading configuration", async () => {
    expect(await invoke("check-config", "--help")).toMatchObject({
      code: EXIT_OK,
      err: "",
      out: expect.stringContaining(
        "validate the workspace configuration, optional registry and route",
      ),
    });
    expect(await invoke("runner", "stop", "--help")).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "usage: delivery-kit runner stop --app ID [--timeout SECONDS]",
        "",
        "wait until the app's runner is idle and drained, then stop it",
        "",
        "The default timeout is 900 seconds.",
        "",
      ].join("\n"),
    });
    expect(await invoke("help", "runner", "stop")).toEqual(
      await invoke("runner", "stop", "--help"),
    );
    const group = await invoke("runner", "--help");
    expect(group).toMatchObject({ code: EXIT_OK, err: "" });
    expect(group.out).toContain("runner start --app ID");
    expect(group.out).toContain("runner stop --app ID");
    expect(group.out).toContain("runner run --app ID");
    expect(group.out).not.toContain("App operations:");
    expect(await invoke("help", "runner")).toEqual(group);
    expect(await invoke("runner", "stop", "--", "--help")).toMatchObject({
      code: EXIT_USAGE,
      out: "",
    });
  });

  it("accepts an inline root before the terminator and leaves later tokens alone", async () => {
    const { root } = makeFixture();
    const configured = await run(root, "check-config");
    expect(configured.code).toBe(EXIT_OK);
    expect(await invoke("check-config", `--root=${root}`)).toEqual(configured);
    expect(await run(root, "check-config", "--", "--root=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("Hint: Run delivery-kit check-config --help"),
      out: "",
    });
    expect(await run(root, "check-config", "--root=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--root is given more than once"),
      out: "",
    });
    expect(await invoke("check-config", "--root=")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--root needs a directory"),
      out: "",
    });
  });

  it("advertises app operations and rejects unknown commands", async () => {
    const { root } = makeFixture();
    const help = await run(root, "--help");
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toContain("App operations:");
    expect(help.out).toContain("control --app ID --state enabled|paused --reason TEXT");
    expect(help.out).toContain("status [--app ID] [--resources]");
    expect(help.out).toContain("check-config [--app ID]");
    expect(help.out).not.toContain("--game");
    expect(help.out).not.toContain("moved to coordination-kit");
    expect(await run(root, "scheduled-once")).toMatchObject({ code: EXIT_USAGE });
    expect((await run(root, "check-config", "--unknown")).code).toBe(EXIT_USAGE);
  });

  it.each(["channel", "constructor"])(
    "prints standard usage for an invalid command %s",
    async (command) => {
      const { root } = makeFixture();
      expect(await run(root, command)).toEqual({
        code: EXIT_USAGE,
        err: `${USAGE}Hint: Run delivery-kit --help for available commands.\n`,
        out: "",
      });
    },
  );

  it("rejects status --harness as an unknown option", async () => {
    const { root } = makeFixture();
    const result = await run(root, "status", "--app", "archies-dog-walks", "--harness", "codex");
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain("Unknown option '--harness'");
    expect(result.err).toContain("usage: delivery-kit status [--app ID] [--resources]");
  });
});
