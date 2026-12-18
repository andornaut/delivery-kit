import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main, USAGE } from "./cli.ts";
import { commandUsage } from "./commands/spec.ts";
import { SOURCE_DIGEST, VERSION } from "./compatibility.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "./lib/cli.ts";
import { installFakeCoordinationKit } from "./testing/coordination.ts";
import { makeFixture, projectConfig, writeFixtureJson } from "./testing/fixtures.ts";

const APP = "archies-dog-walks";
const CHIBI = "chibis-way-home";
const CHECK_HINT = "Hint: run delivery-kit check --help\n";
const COMMANDS_HINT = "Hint: run delivery-kit --help\n";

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
      loadLimit: 24,
      loadLimitSource: "configured",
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

  it("accepts a Cloudflare app whose remote HEAD names a branch other than main", async () => {
    const { repos, root } = makeFixture();
    execFileSync("git", [
      "-C",
      repos[CHIBI],
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/release",
    ]);
    const result = await run(root, "check", CHIBI);
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      apps: [{ appId: CHIBI, problems: [] }],
      ok: true,
    });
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

  it("refuses an app key in delivery-kit.json with a pointer to role list", async () => {
    const { repos, root } = makeFixture();
    const path = join(repos[APP], "delivery-kit.json");
    writeFixtureJson(path, { ...projectConfig(), app: APP });
    const problem =
      `${path} is invalid:\n  /app: refused; Delivery Kit takes the app from Coordination Kit ` +
      "role list by the directory holding this file";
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
    expect(await run(root, "check", APP, "Chibi")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: APP Chibi: must be an app ID\n${CHECK_HINT}`,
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
      err: expect.stringContaining("APP --root=unused: must be an app ID"),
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
    expect(syntax.err).toMatch(/^delivery-kit: [^\n]*\nHint: run delivery-kit run --help\n$/u);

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
        err: `delivery-kit: unknown help topic: ${removed}\n${COMMANDS_HINT}`,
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

  it("prints help for -h or --help anywhere before --, and for help WORDS", async () => {
    const general = { code: EXIT_OK, err: "", out: USAGE };
    for (const argv of [["-h"], ["--help"], ["help"], ["help", "-h"], ["--version", "-h"]]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke(...argv), argv.join(" ")).toEqual(general);
    }
    const stop = await invoke("help", "stop");
    expect(stop).toMatchObject({ code: EXIT_OK, err: "" });
    expect(stop.out.startsWith(`${commandUsage("stop")}\n`)).toBe(true);
    for (const argv of [
      ["stop", "-h"],
      ["-h", "stop"],
      ["stop", "--timeout", "0", "--help"],
      ["--root", "/nonexistent", "stop", "--bogus", "-h"],
      ["--format", "yaml", "stop", "-h"],
      ["help", "stop", "--help"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke(...argv), argv.join(" ")).toEqual(stop);
    }
    expect((await invoke("status", APP, CHIBI, "-h")).out).toContain(commandUsage("status"));
    expect(await invoke("bogus", "-h")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unknown command: bogus\n${COMMANDS_HINT}`,
      out: "",
    });
  });

  it("reports a usage error on one line with a one-line hint and no usage", async () => {
    const { root } = makeFixture();
    for (const [argv, hint] of [
      [[], COMMANDS_HINT],
      [["--root"], COMMANDS_HINT],
      [["status", "--root", "a", "--root", "b"], "Hint: run delivery-kit status --help\n"],
      [["check", "--format", "yaml"], CHECK_HINT],
      [["check", APP, "--unknown"], CHECK_HINT],
      [["deliver", APP], "Hint: run delivery-kit deliver --help\n"],
      [["stop", "--timeout", "0"], "Hint: run delivery-kit stop --help\n"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(root, ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_USAGE, out: "" });
      const lines = result.err.split("\n");
      expect(lines, argv.join(" ")).toHaveLength(3);
      expect(lines[0], argv.join(" ")).toMatch(/^delivery-kit: \S/u);
      expect(`${lines[1]}\n`, argv.join(" ")).toBe(hint);
    }
    expect((await invoke("--format", "yaml", "check")).err).toBe(
      `delivery-kit: --format must be json or text, not yaml\n${CHECK_HINT}`,
    );
    expect((await invoke("--format", "--root", root, "check")).err).toBe(
      `delivery-kit: --format needs json or text\n${CHECK_HINT}`,
    );
    expect((await invoke("--format=text", "--format", "json", "check")).err).toBe(
      `delivery-kit: --format is given more than once\n${CHECK_HINT}`,
    );
  });

  it("advertises the commands and rejects unknown commands", async () => {
    const help = await invoke("--help");
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toContain("App operations:");
    for (const form of [
      "status [APP...]",
      "check [APP...]",
      "deliver APP --key KEY",
      "pause APP --reason TEXT",
      "resume APP [--reason TEXT]",
      "start [--notify ADDRESS]...",
      "stop [--timeout SECONDS]",
      "run [--notify ADDRESS]...",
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
        err: `delivery-kit: unknown command: ${command}\n${COMMANDS_HINT}`,
        out: "",
      });
    },
  );

  it("prints the version as text or, with --json, as one JSON line", async () => {
    expect(await invoke("--version")).toEqual({ code: EXIT_OK, err: "", out: `${VERSION}\n` });
    const identity = (digest: string) =>
      `{"schema": 1, "version": "${VERSION}", "distSha256": "${digest}"}\n`;
    // Without an entry no bundle runs, so the digest is 64 zeros.
    expect(await invoke("--version", "--json")).toEqual({
      code: EXIT_OK,
      err: "",
      out: identity(SOURCE_DIGEST),
    });
    const { base } = makeFixture();
    const entry = join(base, "cli.js");
    writeFileSync(entry, "bundle\n");
    expect(await invokeWith({ entry }, "--version", "--json")).toEqual({
      code: EXIT_OK,
      err: "",
      out: identity(createHash("sha256").update("bundle\n").digest("hex")),
    });
    const missing = await invokeWith({ entry: join(base, "missing.js") }, "--version", "--json");
    expect(missing).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(missing.err).toMatch(/^delivery-kit: .*ENOENT/u);
    expect(await invoke("--version", "--yaml")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unexpected argument: --yaml\n${COMMANDS_HINT}`,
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
    expect(result.err).toMatch(
      /^delivery-kit: Unknown option '--harness'[^\n]*\nHint: run delivery-kit status --help\n$/u,
    );
  });
});

describe("several apps", () => {
  it("reports the named apps once each in app ID order", async () => {
    const { root } = makeFixture();
    const ids = async (...argv: string[]) => {
      const result = await run(root, ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_OK, err: "" });
      return (JSON.parse(result.out) as { apps: { appId: string }[] }).apps.map(
        ({ appId }) => appId,
      );
    };
    for (const command of ["status", "check"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await ids(command, CHIBI, APP, CHIBI), command).toEqual([APP, CHIBI]);
      // eslint-disable-next-line no-await-in-loop
      expect(await ids(command, CHIBI, CHIBI), command).toEqual([CHIBI]);
      // eslint-disable-next-line no-await-in-loop
      expect(await ids(command), command).toEqual([APP, CHIBI]);
    }
  });

  it("refuses the first named app that does not resolve", async () => {
    const { repos, root } = makeFixture();
    installFakeCoordinationKit(root, { [APP]: repos[APP], [CHIBI]: repos[CHIBI], pathless: null });
    for (const command of ["status", "check"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, command, APP, "unknown", "pathless"), command).toEqual({
        code: EXIT_REFUSED,
        err: '{"app": "unknown", "error": "unknown-app"}\n',
        out: "",
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, command, "pathless", APP), command).toEqual({
        code: EXIT_REFUSED,
        err: '{"app": "pathless", "error": "app-path-missing"}\n',
        out: "",
      });
    }
    rmSync(join(repos[CHIBI], "delivery-kit.json"));
    const missing = await run(root, "check", APP, CHIBI);
    expect(missing).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(missing.err).toContain(`${CHIBI} is not a delivery app`);
    rmSync(join(root, "coordination-kit.json"));
    // A root refusal names the app only when one is given.
    expect(await run(root, "status", APP, CHIBI)).toEqual({
      code: EXIT_REFUSED,
      err: '{"error": "config-missing"}\n',
      out: "",
    });
  });

  it("reports a shared minute when it involves any named app", async () => {
    const { repos, root } = makeFixture();
    writeFixtureJson(join(repos[CHIBI], "delivery-kit.json"), {
      ...projectConfig(CHIBI),
      cron: "0,30 9 * * 1-5",
    });
    const problems = async (...apps: string[]) =>
      JSON.parse((await run(root, "check", ...apps)).out).problems as string[];
    expect(await problems(APP, CHIBI)).toHaveLength(1);
    expect(await problems(CHIBI)).toHaveLength(1);
  });
});

describe("text format", () => {
  it("renders status, check and stop briefly and other output as key: value lines", async () => {
    const { repos, root } = makeFixture();
    const text = (...argv: string[]) => run(root, "--format", "text", ...argv);
    expect(await text("status", CHIBI)).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "runner: not running, idle",
        `${CHIBI}: not running, delivery unknown, idle, load limit 24 (configured)`,
        "",
      ].join("\n"),
    });
    expect(await text("check")).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "check: ok",
        `${APP}: ok, load limit 24 (configured)`,
        `${CHIBI}: ok, load limit 24 (configured)`,
        "",
      ].join("\n"),
    });
    expect(await text("stop")).toEqual({
      code: EXIT_OK,
      err: "",
      out: "stopped, method none, pid none, locks free\n",
    });
    const paused = await run(root, "pause", APP, "--reason", "hold", "--format=text");
    expect(paused).toMatchObject({ code: EXIT_OK, err: "" });
    expect(paused.out).toContain("state: paused\n");
    expect(paused.out).toContain("reason: hold\n");
    expect(paused.out).toContain("requester: null\n");
    writeFixtureJson(join(repos[APP], "delivery-kit.json"), { ...projectConfig(APP), schema: 2 });
    const invalid = await text("check", APP);
    expect(invalid.code).toBe(EXIT_INVALID);
    expect(invalid.out).toMatch(
      new RegExp(`^check: 1 problem\n${APP}: 1 problem, load limit unknown\n  problem: `, "u"),
    );
    expect(await run(root, "--format", "json", "check", CHIBI)).toEqual(
      await run(root, "check", CHIBI),
    );
  });
});
