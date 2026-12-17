import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main, USAGE } from "./cli.ts";
import { commandUsage } from "./commands/spec.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "./lib/cli.ts";
import { installFakeCoordinationKit } from "./testing/coordination.ts";
import { makeFixture, projectConfig, writeFixtureJson } from "./testing/fixtures.ts";

const APP = "archies-dog-walks";
const CHECK_HINT = "Hint: Run delivery-kit check --help for accepted syntax.\n";

async function invokeWith(
  io: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
  ...argv: string[]
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await main(
    {
      cwd: io.cwd ?? "/nonexistent",
      env: io.env ?? {},
      err: (text) => (err += text),
      out: (text) => (out += text),
    },
    argv,
  );
  return { code, err, out };
}

const invoke = (...argv: string[]) => invokeWith({}, ...argv);
const run = (root: string, ...argv: string[]) => invoke("--root", root, ...argv);

describe("check", () => {
  it("validates the app's delivery-kit.json and prints its paths", async () => {
    const { repos, root } = makeFixture();
    const repo = repos[APP];
    const result = await run(root, "check", APP);
    const config = join(repo, "delivery-kit.json");
    const state = join(repo, ".delivery-kit", "bus");
    expect(result).toEqual({
      code: EXIT_OK,
      err: "",
      out:
        `{"schema": 1, "appId": "${APP}", "config": "${config}", "ok": true, "problems": [], ` +
        `"repo": "${repo}", "state": "${state}"}\n`,
    });
    expect(existsSync(join(repo, ".delivery-kit"))).toBe(false);
  });

  it("checks hosted Delivery Kit workflow and action pins against the installed source", async () => {
    const { repos, root } = makeFixture();
    const app = repos["chibis-way-home"];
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
    const refused = await run(root, "check", "chibis-way-home");
    expect(refused.code).toBe(EXIT_INVALID);
    expect(refused.err).toContain(`v12.2.0 must match installed source ${source}`);
    configure(source);
    expect((await run(root, "check", "chibis-way-home")).code).toBe(EXIT_OK);
  });

  it("rejects a non-main Cloudflare branch and supports it when deployment is disabled", async () => {
    const { repos, root } = makeFixture();
    const path = join(repos["chibis-way-home"], "delivery-kit.json");
    const config = {
      ...projectConfig("chibis-way-home"),
      git: { github: "owner/game", main: "release", remote: "origin" },
    };
    writeFixtureJson(path, config);
    const result = await run(root, "check", "chibis-way-home");
    const problem = `${path}: /git/main: hosted Cloudflare delivery requires refs/heads/main`;
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.err).toBe(`delivery-kit: ${problem}\n`);
    expect(JSON.parse(result.out)).toMatchObject({
      appId: "chibis-way-home",
      ok: false,
      problems: [problem],
    });

    writeFixtureJson(path, { ...config, deploy: { mode: "none" } });
    expect(await run(root, "check", "chibis-way-home")).toMatchObject({ code: EXIT_OK, err: "" });
  });

  it("reports a delivery-kit.json that names another app", async () => {
    const { repos, root } = makeFixture();
    const path = join(repos[APP], "delivery-kit.json");
    writeFixtureJson(path, projectConfig("chibis-way-home"));
    const problem = `${path}: /app: is chibis-way-home, not the addressed app ${APP}`;
    const result = await run(root, "check", APP);
    expect(result).toMatchObject({ code: EXIT_INVALID, err: `delivery-kit: ${problem}\n` });
    expect(JSON.parse(result.out)).toMatchObject({ appId: APP, ok: false, problems: [problem] });
    expect(await run(root, "status", APP)).toEqual({
      code: EXIT_INVALID,
      err: `delivery-kit: ${problem}\n`,
      out: "",
    });
  });

  it.each(["project", "recipient", "workerParents"])(
    "rejects the removed reports.%s key",
    async (key) => {
      const { repos, root } = makeFixture();
      const config = projectConfig();
      (config.reports as Record<string, unknown>)[key] = key === "workerParents" ? [] : "Chibi";
      writeFixtureJson(join(repos[APP], "delivery-kit.json"), config);
      const result = await run(root, "check", APP);
      expect(result.code).toBe(EXIT_INVALID);
      expect(result.err).toContain(`/reports/${key}`);
      expect(JSON.parse(result.out)).toMatchObject({
        appId: APP,
        ok: false,
        problems: [expect.stringContaining(`/reports/${key}`)],
      });
    },
  );

  it("exits 1 without a configuration, naming where to create one", async () => {
    const { repos, root } = makeFixture();
    rmSync(join(repos[APP], "delivery-kit.json"));
    const result = await run(root, "check", APP);
    expect(result).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(result.err).toContain(`no ${join(repos[APP], "delivery-kit.json")}`);
  });
});

describe("app resolution", () => {
  it("requires exactly one APP and rejects the removed selectors without creating state", async () => {
    const { repos, root } = makeFixture();
    const commands = ["status", "check", "deliver", "pause", "resume", "start", "stop", "run"];
    for (const command of commands) {
      // eslint-disable-next-line no-await-in-loop
      const missing = await run(root, command);
      expect(missing, command).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(missing.err, command).toContain(`${command} requires APP`);
    }
    expect(await run(root, "check", APP, "chibis-way-home")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unexpected argument: chibis-way-home\n${commandUsage("check")}\n${CHECK_HINT}`,
      out: "",
    });
    for (const selector of ["--app", "--game", "--repo", "--state", "--config"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, "pause", APP, selector, "x", "--reason", "test")).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringContaining(`Unknown option '${selector}'`),
        out: "",
      });
    }
    expect(await run(root, "status", "Archie")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("APP Archie: must be an app ID"),
    });
    expect(existsSync(join(repos[APP], ".delivery-kit"))).toBe(false);
  });

  it("refuses an unknown app or one without a path as a JSON line", async () => {
    const { repos, root } = makeFixture();
    installFakeCoordinationKit(root, { [APP]: repos[APP], pathless: null });
    expect(await run(root, "status", "unknown")).toEqual({
      code: EXIT_REFUSED,
      err: '{"app": "unknown", "error": "unknown-app"}\n',
      out: "",
    });
    expect(await run(root, "check", "pathless")).toEqual({
      code: EXIT_REFUSED,
      err: '{"app": "pathless", "error": "app-path-missing"}\n',
      out: "",
    });
    rmSync(join(root, "coordination-kit.json"));
    expect(await run(root, "status", APP)).toEqual({
      code: EXIT_REFUSED,
      err: `{"app": "${APP}", "error": "config-missing"}\n`,
      out: "",
    });
  });

  it("exits 1 without a supported Coordination Kit", async () => {
    const { repos, root } = makeFixture();
    installFakeCoordinationKit(root, { [APP]: repos[APP] }, { version: "21.0.0" });
    expect(await run(root, "status", APP)).toEqual({
      code: EXIT_INVALID,
      err: "delivery-kit: Coordination Kit 21.0.0 is outside >=20.0.0 <21.0.0\n",
      out: "",
    });
    const empty = makeFixture().base;
    const missing = await run(empty, "status", APP);
    expect(missing).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(missing.err).toContain("Coordination Kit is not installed");
  });

  it("finds the root from --root, else COORDINATION_KIT_ROOT, else the working directory", async () => {
    const { root } = makeFixture();
    const expected = await run(root, "status", APP);
    expect(expected.code).toBe(EXIT_OK);
    expect(await invoke("status", APP, `--root=${root}`)).toEqual(expected);
    expect(await invokeWith({ env: { COORDINATION_KIT_ROOT: root } }, "status", APP)).toEqual(
      expected,
    );
    expect(await invokeWith({ cwd: root }, "status", APP)).toEqual(expected);
    expect(
      await invokeWith({ cwd: root, env: { COORDINATION_KIT_ROOT: "" } }, "status", APP),
    ).toEqual(expected);
    expect(await run(root, "status", APP, "--root=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--root is given more than once"),
    });
    expect(await run(root, "status", APP, "--", "--root=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("unexpected argument: --root=unused"),
    });
  });

  it("validates --notify addresses on the runner commands only", async () => {
    const { root } = makeFixture();
    for (const address of ["Games", "a/b/c", "a.b"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, "run", APP, "--notify", address)).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringContaining(`--notify ${address}: must be APP or APP/ROLE`),
      });
    }
    expect(await run(root, "status", APP, "--notify", "games-workspace")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("Unknown option '--notify'"),
    });
  });
});

describe("dispatcher", () => {
  it("shows syntax help for invalid runner arguments and only the cause for a startup failure", async () => {
    const { repos, root } = makeFixture();
    const syntax = await run(root, "run", APP, "--unknown");
    expect(syntax.code).toBe(EXIT_USAGE);
    expect(syntax.err).toContain("Hint: Run delivery-kit run --help");

    mkdirSync(join(repos[APP], ".delivery-kit", "bus", "runner.lock"), { recursive: true });
    const failure = await run(root, "run", APP);
    expect(failure).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(failure.err).toContain("runner.lock");
    expect(failure.err).not.toContain("--help");
    expect(await run(root, "runner", "run", APP)).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(await invoke("status", APP, "--resources")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("Unknown option '--resources'"),
    });
  });

  it("prints help for the named command without loading configuration", async () => {
    expect(await invoke("check", "--help")).toMatchObject({
      code: EXIT_OK,
      err: "",
      out: expect.stringContaining("validate the app's delivery-kit.json and hosted workflow pins"),
    });
    expect(await invoke("stop", "--help")).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "usage: delivery-kit stop APP [--timeout SECONDS]",
        "",
        "wait until the app's runner is idle and drained, then stop it",
        "",
        "The default timeout is 900 seconds.",
        "",
      ].join("\n"),
    });
    expect(await invoke("help", "stop")).toEqual(await invoke("stop", "--help"));
    for (const removed of ["runner", "apps", "control", "request", "check-config"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke("help", removed), removed).toEqual(await invoke("--help"));
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke(removed, "--help"), removed).toMatchObject({ code: EXIT_USAGE, out: "" });
    }
    // After the terminator, --help is the APP positional, not a help request.
    expect(await invoke("stop", "--", "--help")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("APP --help: must be an app ID"),
      out: "",
    });
  });

  it("advertises the commands and rejects unknown commands", async () => {
    const help = await invoke("--help");
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toContain("App operations:");
    for (const form of [
      "status APP",
      "check APP",
      "deliver APP --key KEY",
      "pause APP --reason TEXT",
      "resume APP [--reason TEXT]",
      "start APP [--notify ADDR]...",
      "stop APP [--timeout SECONDS]",
      "run APP [--notify ADDR]...",
    ]) {
      expect(help.out).toContain(`  ${form}\n`);
    }
    for (const removed of ["--app", "--game", "--repo", "--state", "DELIVERY_KIT_ROOT"]) {
      expect(help.out, removed).not.toContain(removed);
    }
    expect(help.out).not.toMatch(/departure|\bslot|\blane|workspace/u);
    expect(await invoke("scheduled-once")).toMatchObject({ code: EXIT_USAGE });
    expect((await invoke("check", APP, "--unknown")).code).toBe(EXIT_USAGE);
  });

  it.each(["channel", "constructor", "apps"])(
    "prints standard usage for an invalid command %s",
    async (command) => {
      expect(await invoke(command)).toEqual({
        code: EXIT_USAGE,
        err: `${USAGE}Hint: Run delivery-kit --help for available commands.\n`,
        out: "",
      });
    },
  );

  it("prints the version as text or, with --json, as one JSON line", async () => {
    const text = await invoke("--version");
    expect(text).toMatchObject({ code: EXIT_OK, err: "" });
    expect(await invoke("--version", "--json")).toEqual({
      code: EXIT_OK,
      err: "",
      out: `{"version": "${text.out.trim()}"}\n`,
    });
    expect(await invoke("--version", "--yaml")).toMatchObject({ code: EXIT_USAGE, out: "" });
  });
});

describe("status", () => {
  it("prints the app's status with absolute paths and creates no state", async () => {
    const { repos, root } = makeFixture();
    const repo = repos[APP];
    const result = await run(root, "status", APP);
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(result.out.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.out)).toMatchObject({
      appId: APP,
      config: join(repo, "delivery-kit.json"),
      identity: null,
      loop_lock_held: false,
      repo,
      runner_lock_held: false,
      state: join(repo, ".delivery-kit", "bus"),
      status: "not running",
    });
    expect(existsSync(join(repo, ".delivery-kit"))).toBe(false);
  });

  it("exits 1 for an invalid app configuration", async () => {
    const { repos, root } = makeFixture();
    writeFixtureJson(join(repos[APP], "delivery-kit.json"), { schema: 1 });
    const result = await run(root, "status", APP);
    expect(result).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(result.err).toContain("delivery-kit.json is invalid");
  });

  it("rejects --harness as an unknown option", async () => {
    const result = await run(makeFixture().root, "status", APP, "--harness", "codex");
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain("Unknown option '--harness'");
    expect(result.err).toContain("usage: delivery-kit status APP");
  });
});
