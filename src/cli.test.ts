import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main, USAGE } from "./cli.ts";
import { commandUsage } from "./commands/spec.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "./lib/cli.ts";
import { installFakeCoordinationKit } from "./testing/coordination.ts";
import { makeFixture, projectConfig, writeFixtureJson } from "./testing/fixtures.ts";

const APP = "archies-dog-walks";
const CHIBI = "chibis-way-home";
const CHECK_HINT = "Hint: Run delivery-kit check --help for accepted syntax.\n";
const COMMANDS_HINT = "Hint: Run delivery-kit --help for available commands.\n";

async function invokeWith(
  io: { readonly cwd?: string; readonly entry?: string; readonly env?: NodeJS.ProcessEnv },
  ...argv: string[]
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await main(
    {
      cwd: io.cwd ?? "/nonexistent",
      ...(io.entry === undefined ? {} : { entry: io.entry }),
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
  it("validates every delivery app and names each configuration", async () => {
    const { repos, root } = makeFixture();
    const entry = (app: string) => ({
      appId: app,
      config: join(repos[app as keyof typeof repos], "delivery-kit.json"),
      problems: [],
    });
    const result = await run(root, "check");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(result.out.startsWith('{"schema": 1, ')).toBe(true);
    expect(JSON.parse(result.out)).toEqual({
      apps: [entry(APP), entry(CHIBI)],
      ok: true,
      problems: [],
      schema: 1,
    });
    expect(JSON.parse((await run(root, "check", APP)).out).apps).toEqual([entry(APP)]);
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
  });

  it("reports a root that lists no delivery apps as a root problem", async () => {
    const { repos, root } = makeFixture();
    for (const repo of Object.values(repos)) {
      rmSync(join(repo, "delivery-kit.json"));
    }
    const problem = `${root} lists no delivery apps: no listed app checkout holds delivery-kit.json`;
    const result = await run(root, "check");
    expect(result).toMatchObject({ code: EXIT_INVALID, err: `delivery-kit: ${problem}\n` });
    expect(JSON.parse(result.out)).toEqual({ apps: [], ok: false, problems: [problem], schema: 1 });
  });

  it("reports a scheduled minute of the week two apps share as a root problem", async () => {
    const { repos, root } = makeFixture();
    writeFixtureJson(join(repos[CHIBI], "delivery-kit.json"), {
      ...projectConfig(CHIBI),
      cron: "0,30 9 * * 1-5",
    });
    const problem = `schedule minute Mon 09:00 of the week is used by ${APP}, ${CHIBI} (5 shared minutes of the week)`;
    const result = await run(root, "check");
    expect(result).toMatchObject({ code: EXIT_INVALID, err: `delivery-kit: ${problem}\n` });
    expect(JSON.parse(result.out)).toMatchObject({ ok: false, problems: [problem] });
    expect(JSON.parse((await run(root, "check", CHIBI)).out).problems).toEqual([problem]);
  });

  it("checks hosted Delivery Kit workflow and action pins against the running source", async () => {
    const { base, repos, root } = makeFixture();
    const app = repos[CHIBI];
    const workflow = join(app, ".github/workflows/test.yml");
    const tool = join(base, "tool");
    mkdirSync(join(tool, "dist"), { recursive: true });
    mkdirSync(join(app, ".github/workflows"), { recursive: true });
    const source = "a".repeat(40);
    writeFileSync(join(tool, "SOURCE_COMMIT"), source);
    writeFileSync(join(tool, "dist", "cli.js"), "");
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
    const check = () =>
      invokeWith({ entry: join(tool, "dist", "cli.js") }, "--root", root, "check", CHIBI);
    configure("v12.2.0");
    const refused = await check();
    expect(refused.code).toBe(EXIT_INVALID);
    expect(refused.err).toContain(`v12.2.0 must match installed source ${source}`);
    configure(source);
    expect((await check()).code).toBe(EXIT_OK);
    expect((await run(root, "check", CHIBI)).err).toContain(
      "the running Delivery Kit has no exact SOURCE_COMMIT",
    );
  });

  it("rejects a non-main Cloudflare branch and supports it when deployment is disabled", async () => {
    const { repos, root } = makeFixture();
    const path = join(repos[CHIBI], "delivery-kit.json");
    const config = projectConfig(CHIBI);
    execFileSync("git", [
      "-C",
      repos[CHIBI],
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/release",
    ]);
    const result = await run(root, "check", CHIBI);
    const problem = `${repos[CHIBI]}: remote HEAD release: hosted Cloudflare delivery requires refs/heads/main`;
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.err).toBe(`delivery-kit: ${problem}\n`);
    expect(JSON.parse(result.out)).toMatchObject({
      apps: [{ appId: CHIBI, problems: [problem] }],
      ok: false,
    });

    writeFixtureJson(path, { ...config, deploy: { mode: "none" } });
    expect(await run(root, "check", CHIBI)).toMatchObject({ code: EXIT_OK, err: "" });
  });

  it("points the removed name and git keys to their sources", async () => {
    const { repos, root } = makeFixture();
    const path = join(repos[APP], "delivery-kit.json");
    writeFixtureJson(path, {
      ...projectConfig(APP),
      git: { github: "owner/game", main: "main", remote: "origin" },
      name: "Archie",
    });
    const result = await run(root, "check", APP);
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.err).toContain(
      "/git: removed in Delivery Kit 17; derived from the checkout's Git",
    );
    expect(result.err).toContain("/name: removed in Delivery Kit 17; set the display name in");
    expect(result.err).toContain("Coordination Kit apps.<id>.name");
  });

  it("reports the Git settings a checkout cannot supply alongside its configuration", async () => {
    const { repos, root } = makeFixture();
    const repo = repos[APP];
    execFileSync("git", ["-C", repo, "remote", "add", "upstream", "https://github.com/o/n.git"]);
    const several = `${repo}: has Git remotes origin, upstream; delivery needs exactly one remote`;
    const result = await run(root, "check", APP);
    expect(result).toMatchObject({ code: EXIT_INVALID, err: `delivery-kit: ${several}\n` });
    expect(JSON.parse(result.out)).toMatchObject({ apps: [{ appId: APP, problems: [several] }] });
    expect(await run(root, "deliver", APP, "--key", "k")).toEqual({
      code: EXIT_INVALID,
      err: `delivery-kit: ${several}\n`,
      out: "",
    });
    // pause does not load the configuration, so it still holds deliveries.
    expect((await run(root, "pause", APP, "--reason", "x")).code).toBe(EXIT_OK);
    writeFixtureJson(join(repo, "delivery-kit.json"), { ...projectConfig(APP), schema: 2 });
    expect(JSON.parse((await run(root, "check", APP)).out).apps[0].problems).toEqual([
      expect.stringContaining("/schema: must be 1"),
      several,
    ]);
  });

  it("reports a delivery-kit.json that names another app", async () => {
    const { repos, root } = makeFixture();
    const path = join(repos[APP], "delivery-kit.json");
    writeFixtureJson(path, { ...projectConfig(CHIBI), cron: "10 * * * *" });
    const problem = `${path}: /app: is ${CHIBI}, not the listed app ${APP}`;
    const result = await run(root, "check", APP);
    expect(result).toMatchObject({ code: EXIT_INVALID, err: `delivery-kit: ${problem}\n` });
    expect(JSON.parse(result.out)).toMatchObject({ apps: [{ appId: APP, problems: [problem] }] });
    expect(await run(root, "deliver", APP, "--key", "k")).toEqual({
      code: EXIT_INVALID,
      err: `delivery-kit: ${problem}\n`,
      out: "",
    });
    // pause does not load the configuration, so it still holds deliveries.
    expect((await run(root, "pause", APP, "--reason", "x")).code).toBe(EXIT_OK);
  });

  it("rejects the removed reports key with a pointer to status", async () => {
    const { repos, root } = makeFixture();
    const path = join(repos[APP], "delivery-kit.json");
    writeFixtureJson(path, { ...projectConfig(), reports: { scheduledTicks: true } });
    const problem =
      `${path} is invalid:\n  /reports: removed in Delivery Kit 17 with scheduled ticks; ` +
      "read delivery state with status";
    const result = await run(root, "check", APP);
    expect(result.code).toBe(EXIT_INVALID);
    expect(JSON.parse(result.out)).toMatchObject({ apps: [{ appId: APP, problems: [problem] }] });
  });

  it("ignores listed apps without delivery-kit.json unless named", async () => {
    const { repos, root } = makeFixture();
    rmSync(join(repos[APP], "delivery-kit.json"));
    expect(JSON.parse((await run(root, "check")).out).apps).toMatchObject([{ appId: CHIBI }]);
    const named = await run(root, "check", APP);
    expect(named).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(named.err).toContain(
      `${APP} is not a delivery app: ${join(repos[APP], "delivery-kit.json")} is missing`,
    );
  });
});

describe("app resolution", () => {
  it("requires APP only on the app commands and refuses one on the runner commands", async () => {
    const { root } = makeFixture();
    for (const command of ["deliver", "pause", "resume"]) {
      // eslint-disable-next-line no-await-in-loop
      const missing = await run(root, command);
      expect(missing, command).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(missing.err, command).toContain(`${command} requires APP`);
    }
    for (const command of ["start", "stop", "run"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, command, APP), command).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringContaining(`unexpected argument: ${APP}`),
      });
    }
    expect(await run(root, "check", APP, CHIBI)).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unexpected argument: ${CHIBI}\n${commandUsage("check")}\n${CHECK_HINT}`,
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
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
  });

  it("rejects a missing or invalid option as a usage error before resolving the root", async () => {
    const outside = makeFixture().base;
    for (const argv of [
      ["deliver", APP],
      ["deliver", APP, "--key", "not a key"],
      ["deliver", APP, "--key="],
      ["pause", APP],
      ["pause", APP, "--reason", " "],
      ["resume", APP, "--reason="],
      ["stop", "--timeout", "0"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(outside, ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err, argv.join(" ")).not.toContain("Coordination Kit");
    }
    expect((await run(outside, "deliver", APP)).err).toContain("deliver requires --key");
    expect((await run(outside, "pause", APP)).err).toContain("pause requires --reason");
    expect((await run(outside, "deliver", APP, "--key", "a/b")).err).toContain(
      "--key must be 1 to 256 characters",
    );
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
    expect(await run(root, "status")).toEqual({
      code: EXIT_REFUSED,
      err: '{"error": "config-missing"}\n',
      out: "",
    });
  });

  it("exits 1 without a supported Coordination Kit", async () => {
    const { repos, root } = makeFixture();
    installFakeCoordinationKit(root, { [APP]: repos[APP] }, { version: "21.0.0" });
    expect(await run(root, "status", APP)).toEqual({
      code: EXIT_INVALID,
      err: "delivery-kit: Coordination Kit 21.0.0 is outside >=20.3.0 <21.0.0\n",
      out: "",
    });
    const empty = makeFixture().base;
    const missing = await run(empty, "status");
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
      expect(await run(root, "run", "--notify", address)).toMatchObject({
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
  it("shows syntax help for invalid runner arguments and exits 1 with only the cause for a runtime error", async () => {
    const { root } = makeFixture();
    const syntax = await run(root, "run", "--unknown");
    expect(syntax.code).toBe(EXIT_USAGE);
    expect(syntax.err).toContain("Hint: Run delivery-kit run --help");

    mkdirSync(join(root, ".delivery-kit", "runner.lock"), { recursive: true });
    const failure = await run(root, "run");
    expect(failure).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(failure.err).toContain("runner.lock");
    expect(failure.err).not.toContain("--help");
    expect(failure.err).not.toContain("usage:");
    expect(await run(root, "runner", "run")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("delivery-kit: unknown command: runner\n"),
      out: "",
    });
    expect(await invoke("status", APP, "--resources")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("Unknown option '--resources'"),
    });
  });

  it("prints help for the named command without loading configuration", async () => {
    expect(await invoke("check", "--help")).toMatchObject({
      code: EXIT_OK,
      err: "",
      out: expect.stringContaining("validate delivery-kit.json and hosted workflow pins"),
    });
    expect(await invoke("stop", "--help")).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "usage: delivery-kit stop [--timeout SECONDS]",
        "",
        "wait until every app is idle, then stop the root runner",
        "",
        "The default timeout is 900 seconds.",
        "",
      ].join("\n"),
    });
    expect(await invoke("help", "stop")).toEqual(await invoke("stop", "--help"));
    expect(await invoke("help")).toEqual(await invoke("--help"));
    expect(await invoke("help", "stop", "extra")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("delivery-kit: help takes one COMMAND, not: stop extra\n"),
      out: "",
    });
    for (const removed of ["runner", "apps", "control", "request", "check-config"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke("help", removed), removed).toEqual({
        code: EXIT_USAGE,
        err: `delivery-kit: unknown help topic: ${removed}\n${USAGE}${COMMANDS_HINT}`,
        out: "",
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke(removed, "--help"), removed).toMatchObject({ code: EXIT_USAGE, out: "" });
    }
    // After the terminator, --help is the APP positional, not a help request.
    expect(await invoke("status", "--", "--help")).toMatchObject({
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
      "status [APP]",
      "check [APP]",
      "deliver APP --key KEY",
      "pause APP --reason TEXT",
      "resume APP [--reason TEXT]",
      "start [--notify ADDR]...",
      "stop [--timeout SECONDS]",
      "run [--notify ADDR]...",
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
        err: `delivery-kit: unknown command: ${command}\n${USAGE}${COMMANDS_HINT}`,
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
    expect(await invoke("--version", "--yaml")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unexpected argument: --yaml\n${USAGE}Hint: Use --version or --version --json.\n`,
      out: "",
    });
    expect((await invoke("--version", "--json", "extra")).err).toMatch(
      /^delivery-kit: unexpected argument: extra\n/u,
    );
  });
});

describe("status", () => {
  it("prints the root runner and every delivery app with absolute paths and creates no state", async () => {
    const { repos, root } = makeFixture();
    const state = (app: string) => join(root, ".delivery-kit", "apps", app, "bus");
    const result = await run(root, "status");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(result.out.trimEnd().split("\n")).toHaveLength(1);
    expect(result.out.startsWith('{"schema": 1, ')).toBe(true);
    const report = JSON.parse(result.out);
    expect(report.runner).not.toHaveProperty("drained");
    expect(report.runner).toMatchObject({
      idle: true,
      identity: null,
      loop_lock_held: false,
      runner_lock_held: false,
      state: join(root, ".delivery-kit"),
      status: "not running",
    });
    expect(report.apps).toMatchObject([
      {
        appId: APP,
        config: join(repos[APP], "delivery-kit.json"),
        identity: null,
        problems: [],
        repo: repos[APP],
        state: state(APP),
        status: "not running",
      },
      { appId: CHIBI, state: state(CHIBI) },
    ]);
    expect(JSON.parse((await run(root, "status", CHIBI)).out).apps).toMatchObject([
      { appId: CHIBI },
    ]);
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
  });

  it("reports an invalid app configuration as a problem of that app", async () => {
    const { repos, root } = makeFixture();
    writeFixtureJson(join(repos[APP], "delivery-kit.json"), { schema: 1 });
    const result = await run(root, "status");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    const [archie, chibi] = JSON.parse(result.out).apps;
    expect(archie.problems).toEqual([expect.stringContaining("delivery-kit.json is invalid")]);
    expect(chibi.problems).toEqual([]);
  });

  it("rejects --harness as an unknown option", async () => {
    const result = await run(makeFixture().root, "status", APP, "--harness", "codex");
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain("Unknown option '--harness'");
    expect(result.err).toContain("usage: delivery-kit status [APP]");
  });
});
